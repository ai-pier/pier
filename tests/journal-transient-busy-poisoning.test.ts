import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { PGlite } from '@electric-sql/pglite';
import {
  PierError,
  type Adapter,
  type NativeSession,
  type Session,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import type { PierPluginServerHost } from '../packages/core/src/plugin.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { DeviceHub, remoteSession } from '../apps/daemon/src/device-hub.ts';
import { DeviceNode } from '../apps/daemon/src/device-node.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { computeDispatchDigest } from '../apps/daemon/src/storage/journal-logic.ts';
import { PostgresJournalStorage } from '../apps/daemon/src/storage/postgres-journal.ts';
import {
  POSTGRES_MIGRATIONS,
  postgresTables,
  runPostgresMigrations,
} from '../apps/daemon/src/storage/postgres-schema.ts';
import type { PgRunner } from '../apps/daemon/src/storage/postgres.ts';
import type {
  JournalDispatchScope,
  JournalStorage,
  SqlExecutor,
} from '../apps/daemon/src/storage/types.ts';
import { asJournalStorage } from '../apps/daemon/src/storage/sqlite.ts';
import {
  computeQueueRequestDigest,
  type StoredQueuedMessagePayload,
} from '../apps/daemon/src/session-queue-types.ts';
import { RecursiveDelegationEngine } from '../plugins/matters/src/engine.ts';
import { MattersStore } from '../plugins/matters/src/store.ts';

interface JournalHarness {
  journal: JournalStorage;
  readSetting(key: string): Promise<string | undefined>;
  seedLegacyFailedRow(input: {
    id: string;
    session: string;
    cwd: string;
    kind: 'message' | 'fork';
    digest: string;
    error: { code: string; message: string; status: number };
  }): Promise<void>;
  close(): Promise<void>;
}

async function createSqliteHarness(dir: string): Promise<JournalHarness> {
  const raw = new SendJournal(dir);
  const journal = asJournalStorage(raw);
  const inspectDb = new DatabaseSync(join(dir, 'pier.sqlite'));
  return {
    journal,
    async readSetting(key) {
      return journal.readSetting(key);
    },
    async seedLegacyFailedRow({ id, session, cwd, kind, digest, error }) {
      inspectDb
        .prepare(
          "INSERT INTO sends(id,session,cwd,kind,digest,state,result) VALUES(?,?,?,?,?,'failed',?)",
        )
        .run(id, session, cwd, kind, digest, JSON.stringify(error));
    },
    async close() {
      inspectDb.close();
      await journal.close();
    },
  };
}

async function createPostgresHarness(dir: string, schema: string): Promise<JournalHarness> {
  const db = new PGlite();
  const executor: SqlExecutor = {
    query: (sql, params) => db.query(sql, params as never[] | undefined),
  };
  const runner: PgRunner = {
    query: executor.query,
    async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
      await db.query('BEGIN');
      try {
        const value = await fn(executor);
        await db.query('COMMIT');
        return value;
      } catch (error) {
        await db.query('ROLLBACK');
        throw error;
      }
    },
    async withAdvisoryLock<T>(_key: string, fn: () => Promise<T>) {
      return { acquired: true as const, value: await fn() };
    },
    async ping() {
      return true;
    },
    async close() {
      await db.close();
    },
  };
  await runPostgresMigrations((fn) => runner.transaction(fn), schema, POSTGRES_MIGRATIONS);
  const tables = postgresTables(schema);
  const pgJournal = new PostgresJournalStorage(runner, tables, dir);
  await pgJournal.init();
  return {
    journal: pgJournal,
    async readSetting(key) {
      return pgJournal.readSetting(key);
    },
    async seedLegacyFailedRow({ id, session, cwd, kind, digest, error }) {
      await runner.query(
        `INSERT INTO ${tables.sends} (id, session, cwd, kind, digest, state, result, created)
         VALUES ($1, $2, $3, $4, $5, 'failed', $6, $7)`,
        [id, session, cwd, kind, digest, JSON.stringify(error), new Date().toISOString()],
      );
    },
    async close() {
      await pgJournal.close();
      await db.close();
    },
  };
}

async function runJournalTransientSuite(
  label: string,
  factory: () => Promise<JournalHarness>,
): Promise<void> {
  const h = await factory();
  try {
    const cwd = '/tmp/pier-journal-test';
    const session = 'agy.default.s-1';

    // 1. Transient pre-delivery rejections never persist failed rows or leak op-meta / mcp-session
    for (const [code, status] of [
      ['send_in_progress', 409],
      ['session_in_use', 409],
      ['device_offline', 503],
    ] as const) {
      const reqId = randomUUID();
      let calls = 0;
      const scope: JournalDispatchScope = {
        cwd,
        kind: 'message',
        settings: { permissionMode: 'default' },
      };
      await assert.rejects(
        h.journal.dispatch(
          session,
          `hello-${code}`,
          reqId,
          async () => {
            calls += 1;
            throw new PierError(code, `transient ${code}`, status);
          },
          scope,
        ),
        { code, status },
        `${label}: first dispatch must rethrow ${code}`,
      );
      assert.equal(calls, 1);
      assert.equal(
        await h.journal.hasOperation(reqId),
        false,
        `${label}: ${code} must not persist sends row`,
      );
      assert.equal(
        await h.readSetting('op-meta:' + reqId),
        undefined,
        `${label}: ${code} must clear op-meta`,
      );

      // Same requestId + same payload retries cleanly and succeeds
      const receipt = await h.journal.dispatch(
        session,
        `hello-${code}`,
        reqId,
        async () => {
          calls += 1;
          return { nativeId: 's-1', turnId: `turn-${code}` };
        },
        scope,
      );
      assert.equal(calls, 2);
      assert.deepEqual(receipt, { nativeId: 's-1', turnId: `turn-${code}` });
      assert.equal((await h.journal.operation(reqId)).state, 'completed');
    }

    // 1b. Creation with restrictedPluginId cleans up unbound mcp-session:<id> and in-memory index
    const createReqId = randomUUID();
    const createScope: JournalDispatchScope = {
      cwd,
      kind: 'message',
      creation: true,
      restrictedPluginId: 'matters',
    };
    await assert.rejects(
      h.journal.dispatch(
        'create:agy',
        'boot prompt',
        createReqId,
        async () => {
          throw new PierError('device_offline', 'offline', 503);
        },
        createScope,
      ),
      { code: 'device_offline', status: 503 },
    );
    assert.equal(await h.journal.hasOperation(createReqId), false);
    assert.equal(await h.readSetting('mcp-session:' + createReqId), undefined);
    assert.equal(
      h.journal.sessionCredentials.readCreatedSessionId('matters', createReqId),
      undefined,
    );

    // 2. Legacy poisoned failed(send_in_progress) row: operation() stays readable,
    //    tampered text or different session still throws 409 request_conflict,
    //    exact (session, digest) retry self-heals and delivers.
    const legacyId = randomUUID();
    const legacyScope: JournalDispatchScope = { cwd, kind: 'message' };
    const legacyText = 'legacy poisoned message';
    const legacyDigest = computeDispatchDigest(legacyText, legacyScope);
    await h.seedLegacyFailedRow({
      id: legacyId,
      session,
      cwd,
      kind: 'message',
      digest: legacyDigest,
      error: { code: 'send_in_progress', message: 'busy', status: 409 },
    });
    const beforeHeal = await h.journal.operation(legacyId);
    assert.equal(beforeHeal.state, 'failed');
    assert.equal(beforeHeal.error?.code, 'send_in_progress');

    await assert.rejects(
      h.journal.dispatch(
        session,
        'tampered message body',
        legacyId,
        async () => ({ nativeId: 's-1', turnId: 'never' }),
        legacyScope,
      ),
      { code: 'request_conflict', status: 409 },
    );
    await assert.rejects(
      h.journal.dispatch(
        'agy.default.other-session',
        legacyText,
        legacyId,
        async () => ({ nativeId: 'other-session', turnId: 'never' }),
        legacyScope,
      ),
      { code: 'request_conflict', status: 409 },
    );

    let healedCalls = 0;
    const healedReceipt = await h.journal.dispatch(
      session,
      legacyText,
      legacyId,
      async () => {
        healedCalls += 1;
        return { nativeId: 's-1', turnId: 'turn-healed' };
      },
      legacyScope,
    );
    assert.equal(healedCalls, 1);
    assert.deepEqual(healedReceipt, { nativeId: 's-1', turnId: 'turn-healed' });
    assert.equal((await h.journal.operation(legacyId)).state, 'completed');

    // 3. delivery_unknown and terminal failures stay persisted and are NEVER resent
    const unknownId = randomUUID();
    let unknownCalls = 0;
    await assert.rejects(
      h.journal.dispatch(
        session,
        'ambiguous send',
        unknownId,
        async () => {
          unknownCalls += 1;
          throw new Error('socket closed mid-write');
        },
        legacyScope,
      ),
      { code: 'delivery_unknown', status: 502 },
    );
    assert.equal((await h.journal.operation(unknownId)).state, 'unknown');
    await assert.rejects(
      h.journal.dispatch(
        session,
        'ambiguous send',
        unknownId,
        async () => {
          unknownCalls += 1;
          return { nativeId: 's-1', turnId: 'must-not-run' };
        },
        legacyScope,
      ),
      { code: 'delivery_unknown', status: 502 },
    );
    assert.equal(unknownCalls, 1, `${label}: delivery_unknown must never re-enter deliver()`);

    for (const [code, status] of [
      ['invalid_request', 400],
      ['session_not_found', 404],
    ] as const) {
      const termId = randomUUID();
      let termCalls = 0;
      await assert.rejects(
        h.journal.dispatch(
          session,
          `terminal-${code}`,
          termId,
          async () => {
            termCalls += 1;
            throw new PierError(code, `terminal ${code}`, status);
          },
          legacyScope,
        ),
        { code, status },
      );
      assert.equal((await h.journal.operation(termId)).state, 'failed');
      await assert.rejects(
        h.journal.dispatch(
          session,
          `terminal-${code}`,
          termId,
          async () => {
            termCalls += 1;
            return { nativeId: 's-1', turnId: 'must-not-run' };
          },
          legacyScope,
        ),
        { code, status },
      );
      assert.equal(termCalls, 1, `${label}: ${code} must stay terminal and never resend`);
    }
  } finally {
    await h.close();
  }
}

test('SQLite and Postgres SendJournal release transient pre-delivery claims and self-heal legacy poisoned rows', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-journal-transient-'));
  try {
    await runJournalTransientSuite('sqlite', () => createSqliteHarness(join(dir, 'sqlite')));
    await runJournalTransientSuite('postgres', () =>
      createPostgresHarness(join(dir, 'pg'), 'pier_transient_test'),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('SessionQueue drains FIFO without deadlocking when adapter throws send_in_progress inside deliver()', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-queue-transient-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const nativeId = 's-agy-1';
  let rejectBusyOnce = true;
  const delivered: string[] = [];
  const adapter: Adapter = {
    agent: 'claude',
    async list(): Promise<NativeSession[]> {
      return [
        {
          nativeId,
          title: 'Queue Session',
          cwd: dir,
          updatedAt: '2026-12-27T00:00:00.000Z',
          activity: { state: 'idle' },
        },
      ];
    },
    async lookup(id) {
      return {
        nativeId: id,
        title: 'Queue Session',
        cwd: dir,
        updatedAt: '2026-12-27T00:00:00.000Z',
        activity: { state: 'idle' },
      };
    },
    async read(id) {
      return {
        session: {
          nativeId: id,
          title: 'Queue Session',
          cwd: dir,
          updatedAt: '2026-12-27T00:00:00.000Z',
          activity: { state: 'idle' },
        },
        messages: [],
        access: { mode: 'reply' },
      };
    },
    async send(_id, text) {
      if (rejectBusyOnce) {
        rejectBusyOnce = false;
        throw new PierError('send_in_progress', '原会话仍在执行中', 409);
      }
      delivered.push(text);
      return { nativeId, turnId: `turn-${delivered.length}` };
    },
  };

  const journal = new SendJournal(join(dir, 'state'));
  const service = new PierService([{ adapter, source: 'native' }], () => true);
  const sessionId = (await service.list()).sessions[0]!.id;
  const server = buildServer({ service, journal });
  t.after(async () => {
    await server.close();
  });
  await server.ready();

  const makePayload = (text: string): StoredQueuedMessagePayload => ({
    text,
    isHumanSend: true,
    sender: { kind: 'user' },
    digest: computeQueueRequestDigest({ text }),
  });

  const req1 = randomUUID();
  const req2 = randomUUID();
  await journal.sessionQueue.enqueue({
    sessionId,
    requestId: req1,
    payload: makePayload('第一条消息'),
  });
  await journal.sessionQueue.enqueue({
    sessionId,
    requestId: req2,
    payload: makePayload('第二条消息'),
  });

  // Trigger drain via fresh server startup recovery or HTTP send; easiest: close and reopen server
  // so boot queue drain picks up both rows and hits send_in_progress on row 1, requeues, then delivers both!
  await server.close();
  const journal2 = new SendJournal(join(dir, 'state'));
  const service2 = new PierService([{ adapter, source: 'native' }], () => true);
  const server2 = buildServer({ service: service2, journal: journal2 });
  t.after(async () => {
    await server2.close();
  });
  await server2.ready();

  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline && delivered.length < 2) {
    await new Promise((r) => setTimeout(r, 40));
  }

  assert.deepEqual(delivered, ['第一条消息', '第二条消息']);
  assert.equal((await journal2.sessionQueue.findByRequestId(req1))?.status, 'delivered');
  assert.equal((await journal2.sessionQueue.findByRequestId(req2))?.status, 'delivered');
});

test('Federated remote send releases Hub operationRoute on transient send_in_progress without breaking delivery_unknown', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-fed-transient-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const nativeId = '00000000-0000-4000-8000-000000000099';
  let mode: 'busy' | 'unknown' | 'ok' = 'busy';
  const calls: string[] = [];

  const adapter: Adapter = {
    agent: 'codexlike',
    async list() {
      return [
        {
          nativeId,
          title: 'Fed Session',
          cwd: root,
          updatedAt: '2026-12-27T00:00:00.000Z',
          activity: { state: 'idle' },
        },
      ];
    },
    async lookup() {
      return {
        nativeId,
        title: 'Fed Session',
        cwd: root,
        updatedAt: '2026-12-27T00:00:00.000Z',
        activity: { state: 'idle' },
      };
    },
    async read() {
      return {
        session: {
          nativeId,
          title: 'Fed Session',
          cwd: root,
          updatedAt: '2026-12-27T00:00:00.000Z',
          activity: { state: 'idle' },
        },
        messages: [],
        access: { mode: 'reply' },
      };
    },
    async send(_id, text) {
      calls.push(text);
      if (mode === 'busy') throw new PierError('send_in_progress', 'busy', 409);
      if (mode === 'unknown') throw new Error('unexpected drop');
      return { nativeId, turnId: `turn-${calls.length}` };
    },
  };

  async function start(role: 'hub' | 'node') {
    const directory = join(root, role);
    const journal = new SendJournal(directory);
    const store = new DevicesStore(directory, role);
    const hub = new DeviceHub(store);
    const service = new FederatedService(
      role === 'node' ? [{ adapter, source: 'remote' }] : [],
      () => true,
      hub,
      journal,
    );
    const node = new DeviceNode(store, service, journal);
    const server = buildServer({ service, journal, hub, node });
    const url = await server.listen({ host: '127.0.0.1', port: 0 });
    await node.start();
    const client = new PierClient({ baseUrl: url, token: journal.token });
    return { journal, store, hub, server, client, url };
  }

  const center = await start('hub');
  const remote = await start('node');
  t.after(async () => {
    await remote.server.close();
    await center.server.close();
  });

  const invite = await center.client.deviceInvitation(center.url);
  await remote.client.joinDevice(invite.link);
  const deadline = Date.now() + 8_000;
  while (!center.hub.online(remote.store.id)) {
    assert.ok(Date.now() < deadline, 'node did not connect');
    await new Promise((r) => setTimeout(r, 25));
  }
  const localId = (await remote.client.list()).sessions[0]!.id;
  const remoteId = remoteSession(remote.store.id, localId);

  // 1. Transient send_in_progress leaves neither Hub route nor Node sends row
  const reqTransient = randomUUID();
  await assert.rejects(
    center.client.send(remoteId, 'payload v1', reqTransient, { queueIfBusy: false }),
    {
      code: 'send_in_progress',
      status: 409,
    },
  );
  assert.equal(center.store.operationRoute(reqTransient), undefined);
  assert.equal(remote.journal.hasOperation(reqTransient), false);

  // Retrying even with updated body under same requestId succeeds cleanly (no stale route conflict)
  mode = 'ok';
  const receipt = await center.client.send(remoteId, 'payload v2', reqTransient, {
    queueIfBusy: false,
  });
  assert.equal(receipt.turnId, 'turn-2');
  assert.ok(center.store.operationRoute(reqTransient));

  // 2. delivery_unknown preserves Hub route and Node sends row
  mode = 'unknown';
  const reqUnknown = randomUUID();
  await assert.rejects(center.client.send(remoteId, 'uncertain', reqUnknown), {
    code: 'delivery_unknown',
    status: 502,
  });
  assert.ok(center.store.operationRoute(reqUnknown));
  assert.equal(remote.journal.hasOperation(reqUnknown), true);
});

test('Matters callback backed by real SendJournal survives deliver() send_in_progress and updated child digest without request_conflict', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-matters-real-journal-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store = new MattersStore(join(dir, 'matters'));
  const journal = new SendJournal(join(dir, 'journal'));
  t.after(() => {
    store.close();
    journal.close();
  });

  const now = new Date().toISOString();
  let childTitle = 'Child Initial Title';
  let childReply = 'Initial summary v1';
  let failOnce = true;
  const seenRequestIds: string[] = [];
  const deliveredTexts: string[] = [];

  const supSession: Session = {
    id: 'agy.default.sup-1',
    nativeId: 'sup-1',
    agent: 'codex',
    cwd: dir,
    title: 'Supervisor',
    updatedAt: now,
    activity: { state: 'idle' },
  };
  const makeChildSession = (): Session => ({
    id: 'agy.default.child-1',
    nativeId: 'child-1',
    agent: 'codex',
    cwd: dir,
    title: childTitle,
    updatedAt: now,
    activity: { state: 'idle' },
  });

  const host: Partial<PierPluginServerHost> = {
    async listSessions() {
      return { sessions: [supSession, makeChildSession()], issues: [] };
    },
    async readSession(sessionId) {
      const session = sessionId === supSession.id ? supSession : makeChildSession();
      return {
        session,
        acceptsImages: false,
        access: { mode: 'reply' },
        messages: [{ id: 'm1', role: 'assistant', text: childReply, at: now }],
      };
    },
    async readOperation(requestId) {
      try {
        return journal.operation(requestId);
      } catch {
        return undefined;
      }
    },
    async sendSystemMessage(sessionId, text, requestId) {
      seenRequestIds.push(requestId);
      return journal.dispatch(
        sessionId,
        text,
        requestId,
        async () => {
          if (failOnce) {
            failOnce = false;
            throw new PierError('send_in_progress', '原会话正在处理另一次操作', 409);
          }
          deliveredTexts.push(text);
          return { nativeId: 'sup-1', turnId: 'sup-review-turn-1' };
        },
        { cwd: dir, kind: 'message' },
      );
    },
    emitPluginEvent() {},
    notifyWorkspaceChange() {},
    log() {},
  };

  const engine = new RecursiveDelegationEngine(store, host as PierPluginServerHost, {
    coalesceMs: 10,
    transientRetryBaseMs: 30,
    transientRetryMaxMs: 60,
    transientRetryLimit: 3,
  });
  t.after(() => engine.close());

  const matter = store.createMatter({ title: 'Real Journal Matter' });
  const delegation = store.createDelegation({
    matterId: matter.id,
    supervisorSessionId: supSession.id,
    childSessionId: 'agy.default.child-1',
    goal: 'Verify busy retry with updated envelope',
  });
  store.transitionDelegation(delegation.id, {
    status: 'reviewing',
    autoRounds: 1,
    lastChildActivity: 'idle',
    pendingCallback: true,
  });

  // Attempt 1 hits real SendJournal -> deliver() throws send_in_progress
  await engine.flushSupervisor(supSession.id);
  assert.equal(seenRequestIds.length, 1);
  assert.equal(store.getDelegation(delegation.id)?.status, 'reviewing');
  assert.equal(store.getDelegation(delegation.id)?.pendingCallback, true);
  assert.equal(journal.hasOperation(seenRequestIds[0]!), false);

  // Child title & reply legitimately change before retry
  childTitle = 'Child Updated Title';
  childReply = 'Updated final summary v2';

  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline && deliveredTexts.length < 1) {
    await new Promise((r) => setTimeout(r, 30));
  }

  assert.equal(deliveredTexts.length, 1);
  assert.equal(seenRequestIds.length, 2);
  assert.notEqual(seenRequestIds[0], seenRequestIds[1]);
  assert.match(deliveredTexts[0]!, /Child Updated Title/);
  assert.match(deliveredTexts[0]!, /Updated final summary v2/);
  const updated = store.getDelegation(delegation.id)!;
  assert.equal(updated.status, 'reviewing');
  assert.equal(updated.pendingCallback, false);
  assert.equal(updated.escalation, undefined);
});
