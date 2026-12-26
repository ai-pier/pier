import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import {
  PierError,
  type Adapter,
  type NativeSession,
  type Session,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import type { PierPluginServerHost } from '../packages/core/src/plugin.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { isProcessAlive } from '../apps/daemon/src/daemon-control.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { DeviceHub, remoteSession } from '../apps/daemon/src/device-hub.ts';
import { DeviceNode } from '../apps/daemon/src/device-node.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { executeRemoteOperationDispatch } from '../apps/daemon/src/federated-send.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import {
  inspectRuntimeBroker,
  RuntimeBrokerClient,
  stopRuntimeBroker,
} from '../apps/daemon/src/runtime-broker-client.ts';
import {
  openBrokerSocket,
  openOrLaunchBrokerSocket,
} from '../apps/daemon/src/runtime-broker-process.ts';
import {
  BrokerDetachedError,
  type BrokerExpectedRuntime,
} from '../apps/daemon/src/runtime-broker-protocol.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { computeDispatchDigest } from '../apps/daemon/src/storage/journal-logic.ts';
import { PostgresDevicesStorage } from '../apps/daemon/src/storage/postgres-devices.ts';
import { PostgresJournalStorage } from '../apps/daemon/src/storage/postgres-journal.ts';
import {
  POSTGRES_MIGRATIONS,
  postgresTables,
  runPostgresMigrations,
} from '../apps/daemon/src/storage/postgres-schema.ts';
import type { PgRunner } from '../apps/daemon/src/storage/postgres.ts';
import type {
  DevicesStorage,
  JournalDispatchScope,
  JournalStorage,
  SqlExecutor,
} from '../apps/daemon/src/storage/types.ts';
import {
  asDevicesStorage,
  asEventStorage,
  asJournalStorage,
} from '../apps/daemon/src/storage/sqlite.ts';
import {
  computeQueueRequestDigest,
  type StoredQueuedMessagePayload,
} from '../apps/daemon/src/session-queue-types.ts';
import { RecursiveDelegationEngine } from '../plugins/matters/src/engine.ts';
import { MattersStore } from '../plugins/matters/src/store.ts';

const brokerCliEntry = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));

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

test(
  'P1-1: Real RuntimeBroker + SessionQueue retries same requestId after transient send_in_progress with zero leaked broker operations',
  { skip: process.platform === 'win32', timeout: 60_000 },
  async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'pier-broker-transient-')));
    const state = join(root, 'state');
    await mkdir(state, { mode: 0o700 });
    const modPath = join(root, 'transient-rt.mjs');
    const logPath = join(root, 'send-log.json');
    const coreEntry = fileURLToPath(new URL('../packages/core/src/index.ts', import.meta.url));
    await writeFile(
      modPath,
      `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { PierError } from ${JSON.stringify(coreEntry)};
const root = ${JSON.stringify(root)};
const logPath = ${JSON.stringify(logPath)};
function readLog() {
  if (!existsSync(logPath)) return { calls: 0, delivered: [] };
  return JSON.parse(readFileSync(logPath, 'utf8'));
}
const makeSession = (nativeId) => ({
  nativeId,
  cwd: root,
  title: 'Broker Queue Session',
  updatedAt: new Date().toISOString(),
  activity: { state: 'idle' },
});
export default {
  protocolVersion: 1,
  hosting: 'broker',
  id: 'broker-transient-rt',
  label: 'Broker Transient Runtime',
  create() {
    return {
      source: root,
      adapter: {
        agent: 'broker-transient-rt',
        async list() { return [makeSession('s-broker-1')]; },
        async lookup(id) { return makeSession(id); },
        async read(id) {
          return { session: makeSession(id), access: { mode: 'reply' }, messages: [] };
        },
        async send(id, text, _images, _settings, context) {
          const state = readLog();
          state.calls += 1;
          if (state.calls === 1) {
            writeFileSync(logPath, JSON.stringify(state));
            throw new PierError('send_in_progress', '原会话仍在执行中', 409);
          }
          state.delivered.push({ text, requestId: context?.requestId });
          writeFileSync(logPath, JSON.stringify(state));
          return { nativeId: id, turnId: 'broker-turn-' + state.calls };
        },
      },
    };
  },
};
`,
    );
    await writeFile(join(state, 'runtimes.json'), JSON.stringify([{ module: modPath }]));
    const st = statSync(modPath);
    const expectedRuntimes: BrokerExpectedRuntime[] = [
      {
        id: 'broker-transient-rt',
        module: modPath,
        mtimeMs: st.mtimeMs,
        size: st.size,
        optionsJson: '{}',
      },
    ];

    const journal = new SendJournal(state);
    const events = new EventStore(state);
    const providers = new ProviderStore(state);
    const env = { PATH: process.env.PATH, HOME: root, PIER_STATE_DIR: state };
    const socket = await openOrLaunchBrokerSocket(brokerCliEntry, { stateDir: state, env });
    const client = new RuntimeBrokerClient(socket, {
      stateDir: state,
      env,
      journal: asJournalStorage(journal),
      events: asEventStorage(events),
      providers,
      servers: () => ({}),
      expectedRuntimes,
      relaunch: () => openOrLaunchBrokerSocket(brokerCliEntry, { stateDir: state, env }),
    });
    const pidFile = join(state, 'runtime-broker.pid');
    let server: ReturnType<typeof buildServer> | undefined;
    t.after(async () => {
      await server?.close().catch(() => undefined);
      await client.detachForShutdown().catch(() => undefined);
      await stopRuntimeBroker(state, { force: true }).catch(() => undefined);
      if (existsSync(pidFile)) {
        const pid = Number(readFileSync(pidFile, 'utf8'));
        if (isProcessAlive(pid)) {
          try {
            process.kill(pid, 'SIGTERM');
          } catch {
            /* already exited */
          }
        }
      }
      journal.close();
      events.close();
      await rm(root, { recursive: true, force: true });
    });

    await client.attach();
    const service = new PierService(client.bindings, () => true);
    const sessionId = (await service.list()).sessions[0]!.id;
    const reqId = randomUUID();
    await journal.sessionQueue.enqueue({
      sessionId,
      requestId: reqId,
      payload: {
        text: 'broker queued retry payload',
        isHumanSend: true,
        sender: { kind: 'user' },
        digest: computeQueueRequestDigest({ text: 'broker queued retry payload' }),
      },
    });

    server = buildServer({ service, journal, events });
    await server.ready();

    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const row = await journal.sessionQueue.findByRequestId(reqId);
      if (row?.status === 'delivered') break;
      await new Promise((r) => setTimeout(r, 40));
    }

    const finalRow = await journal.sessionQueue.findByRequestId(reqId);
    assert.equal(finalRow?.status, 'delivered');
    const log = JSON.parse(readFileSync(logPath, 'utf8')) as {
      calls: number;
      delivered: Array<{ text: string; requestId?: string }>;
    };
    assert.equal(log.calls, 2, 'adapter must be invoked twice via real RuntimeBroker');
    assert.deepEqual(log.delivered, [{ text: 'broker queued retry payload', requestId: reqId }]);
    const brokerStatus = await inspectRuntimeBroker(state);
    if (!brokerStatus.running) assert.fail('detached runtime broker must be running');
    assert.equal(brokerStatus.activeOperations, 0);
    assert.equal(brokerStatus.unsettledReceipts, 0);
  },
);

async function runConcurrentRouteRaceSuite(
  label: string,
  factory: () => Promise<{ store: DevicesStorage; close(): Promise<void> }>,
) {
  const { store, close } = await factory();
  try {
    const dev = '00000000-0000-4000-8000-0000000000aa';
    const sess = 'codex.default.s-1';
    const payload = { text: 'concurrent payload' };

    // Case 1: Concurrent A & B share requestId; B succeeds (confirm), late A busy MUST NOT delete route
    const idRace1 = randomUUID();
    await store.registerOperation(idRace1, dev, sess, 'message', payload, { provisional: true });
    await store.registerOperation(idRace1, dev, sess, 'message', payload, { provisional: true });
    assert.equal(await store.settleOperationRoute!(idRace1, dev, sess, 'confirm'), true);
    assert.equal(
      await store.settleOperationRoute!(idRace1, dev, sess, 'release_transient'),
      false,
      `${label}: late busy release must be atomically rejected after confirm`,
    );
    assert.ok(
      await store.operationRoute(idRace1),
      `${label}: confirmed route from B must survive late busy from A`,
    );

    // Case 2: Concurrent A & B; A fails busy while B is still in flight -> route kept until B also releases
    const idRace2 = randomUUID();
    await store.registerOperation(idRace2, dev, sess, 'message', payload, { provisional: true });
    await store.registerOperation(idRace2, dev, sess, 'message', payload, { provisional: true });
    assert.equal(
      await store.settleOperationRoute!(idRace2, dev, sess, 'release_transient'),
      false,
      `${label}: route must stay protected while another concurrent claimant is active`,
    );
    assert.ok(await store.operationRoute(idRace2));
    // Tampered payload C must still hit 409 request_conflict while B holds the route
    await assert.rejects(
      store.registerOperation(
        idRace2,
        dev,
        sess,
        'message',
        { text: 'tampered' },
        { provisional: true },
      ),
      { code: 'request_conflict', status: 409 },
    );
    // Once last active unconfirmed claimant B also fails busy, route is atomically deleted
    assert.equal(
      await store.settleOperationRoute!(idRace2, dev, sess, 'release_transient'),
      true,
      `${label}: last unconfirmed claimant releasing transient error deletes route`,
    );
    assert.equal(await store.operationRoute(idRace2), undefined);

    // Case 3: End-to-end executeRemoteOperationDispatch concurrent A (late busy) & B (accepted)
    const idRace3 = randomUUID();
    let releaseA!: () => void;
    let callCount = 0;
    const fakeHub = {
      store,
      async call(
        _device: string,
        _method: string,
        _params: object,
        register?: () => Promise<void>,
      ) {
        await register?.();
        callCount += 1;
        if (callCount === 1) {
          await new Promise<void>((r) => {
            releaseA = r;
          });
          throw new PierError('send_in_progress', 'late busy from A', 409);
        }
        return { nativeId: 's-1', turnId: 'b-accepted' };
      },
    } as unknown as DeviceHub;

    const reqA = executeRemoteOperationDispatch({
      hub: fakeHub,
      ref: { device: dev, session: sess },
      kind: 'message',
      requestId: idRace3,
      payload,
      recallRemoteOperation: async () => undefined,
    });
    const reqB = executeRemoteOperationDispatch({
      hub: fakeHub,
      ref: { device: dev, session: sess },
      kind: 'message',
      requestId: idRace3,
      payload,
      recallRemoteOperation: async () => undefined,
    });
    const resB = await reqB;
    assert.deepEqual(resB, { nativeId: 's-1', turnId: 'b-accepted' });
    releaseA();
    await assert.rejects(reqA, { code: 'send_in_progress', status: 409 });
    assert.ok(
      await store.operationRoute(idRace3),
      `${label}: executeRemoteOperationDispatch late busy must preserve B's confirmed route`,
    );
  } finally {
    await close();
  }
}

test('P1-2: SQLite and PGlite atomic remote route ownership prevents late busy from deleting concurrent confirmed route and logs settle failures', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-route-race-'));
  try {
    await runConcurrentRouteRaceSuite('sqlite', async () => {
      const sub = join(dir, 'sqlite');
      await mkdir(sub, { recursive: true, mode: 0o700 });
      const raw = new DevicesStore(sub, 'hub');
      return { store: asDevicesStorage(raw), close: async () => raw.close() };
    });
    await runConcurrentRouteRaceSuite('postgres', async () => {
      const db = new PGlite();
      const executor: SqlExecutor = {
        query: (sql, params) => db.query(sql, params as never[] | undefined),
      };
      let pendingPgSwap: { id: string; digestB: string } | undefined;
      const runner: PgRunner = {
        query: executor.query,
        async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
          await db.query('BEGIN');
          try {
            const v = await fn(executor);
            await db.query('COMMIT');
            if (pendingPgSwap) {
              const swap = pendingPgSwap;
              pendingPgSwap = undefined;
              await db.query(
                `UPDATE ${postgresTables('pier_p13_pg').sends}
                    SET digest = $1, state = 'completed', result = $2, claim_token = $3
                  WHERE id = $4`,
                [
                  swap.digestB,
                  JSON.stringify({ nativeId: 'session-a', turnId: 'turn-b-hijack' }),
                  randomUUID(),
                  swap.id,
                ],
              );
            }
            return v;
          } catch (err) {
            await db.query('ROLLBACK');
            throw err;
          }
        },
        async withAdvisoryLock<T>(_k: string, fn: () => Promise<T>) {
          return { acquired: true as const, value: await fn() };
        },
        async ping() {
          return true;
        },
        async close() {
          await db.close();
        },
      };
      await runPostgresMigrations(
        (fn) => runner.transaction(fn),
        'pier_route_race',
        POSTGRES_MIGRATIONS,
      );
      const pgStore = new PostgresDevicesStorage(runner, postgresTables('pier_route_race'), 'hub');
      await pgStore.init();
      return {
        store: pgStore,
        close: async () => {
          await pgStore.close();
          await db.close();
        },
      };
    });

    // Verify settleOperationRoute failure is published to diagnostics channel (never silently swallowed)
    const published: unknown[] = [];
    const onDiag = (msg: unknown) => {
      published.push(msg);
    };
    subscribe('ai-pier.federated.route', onDiag);
    try {
      const brokenHub = {
        store: {
          async operationRoute() {
            return undefined;
          },
          async registerOperation() {},
          async settleOperationRoute() {
            throw new Error('simulated route store error');
          },
        },
        async call(_d: string, _m: string, _p: object, register?: () => Promise<void>) {
          await register?.();
          throw new PierError('send_in_progress', 'busy', 409);
        },
      } as unknown as DeviceHub;
      await assert.rejects(
        executeRemoteOperationDispatch({
          hub: brokenHub,
          ref: { device: 'dev-1', session: 's-1' },
          kind: 'message',
          requestId: randomUUID(),
          payload: { text: 'diag' },
          recallRemoteOperation: async () => undefined,
        }),
        { code: 'send_in_progress', status: 409 },
      );
      assert.equal(published.length, 1);
    } finally {
      unsubscribe('ai-pier.federated.route', onDiag);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

async function runP13JournalRaceSuite(
  label: string,
  factory: () => Promise<{
    journal: JournalStorage;
    readClaimToken(id: string): Promise<string | null | undefined>;
    seedSubmittedRow(input: {
      id: string;
      session: string;
      cwd: string;
      digest: string;
      claimToken: string;
    }): Promise<void>;
    swapSubmittedToCompletedPayloadB(id: string, digestB: string): void;
    close(): Promise<void>;
  }>,
) {
  const h = await factory();
  try {
    const cwd = '/tmp/pier-p13';
    const sessionA = 'agy.default.session-a';
    const sessionB = 'agy.default.session-b';

    // 3a. releaseTransientClaim strictly requires matching claimToken
    const idToken = randomUUID();
    let releaseDeliver!: () => void;
    let enteredDeliver!: () => void;
    const entered = new Promise<void>((r) => {
      enteredDeliver = r;
    });
    const pToken = h.journal.dispatch(
      sessionA,
      'token-guarded',
      idToken,
      async () => {
        enteredDeliver();
        await new Promise<void>((r) => {
          releaseDeliver = r;
        });
        return { nativeId: 'session-a', turnId: 'ok-1' };
      },
      { cwd, kind: 'message' },
    );
    await entered;
    const realToken = await h.readClaimToken(idToken);
    assert.ok(realToken, `${label}: claimed row must carry a non-empty claim_token`);
    assert.equal(
      await h.journal.releaseTransientClaim!(idToken, 'wrong-claim-token'),
      false,
      `${label}: mismatched claimToken must not delete active claim`,
    );
    assert.equal(
      await h.journal.releaseTransientClaim!(idToken, ''),
      false,
      `${label}: empty claimToken must not delete active claim`,
    );
    assert.equal(
      await h.journal.releaseTransientClaim!(idToken, '   '),
      false,
      `${label}: whitespace claimToken must not delete active claim`,
    );
    assert.equal(await h.journal.hasOperation(idToken), true);
    releaseDeliver();
    await pToken;

    // 3b. operation() async authorize window: original request releases transiently with no reuse -> 404 (no TypeError crash)
    const idVanish = randomUUID();
    let triggerBusyA!: () => void;
    let enteredVanish!: () => void;
    const vanishReady = new Promise<void>((r) => {
      enteredVanish = r;
    });
    const dispatchVanish = h.journal.dispatch(
      sessionA,
      'vanishing',
      idVanish,
      async () => {
        enteredVanish();
        await new Promise<void>((r) => {
          triggerBusyA = r;
        });
        throw new PierError('send_in_progress', 'busy', 409);
      },
      { cwd, kind: 'message' },
    );
    await vanishReady;
    await assert.rejects(
      h.journal.operation(idVanish, async (sess) => {
        assert.equal(sess, sessionA);
        triggerBusyA();
        await assert.rejects(dispatchVanish, { code: 'send_in_progress', status: 409 });
      }),
      { code: 'operation_not_found', status: 404 },
      `${label}: transient release during async authorize must return 404 instead of crashing`,
    );

    // 3c. operation() async authorize window: session A releases, session B completes with same requestId -> must re-authorize session B!
    const idCrossAuth = randomUUID();
    let triggerBusyCross!: () => void;
    let enteredCross!: () => void;
    const crossReady = new Promise<void>((r) => {
      enteredCross = r;
    });
    const dispatchCrossA = h.journal.dispatch(
      sessionA,
      'secret-a',
      idCrossAuth,
      async () => {
        enteredCross();
        await new Promise<void>((r) => {
          triggerBusyCross = r;
        });
        throw new PierError('send_in_progress', 'busy', 409);
      },
      { cwd, kind: 'message' },
    );
    await crossReady;
    const authorizedSessions: string[] = [];
    await assert.rejects(
      h.journal.operation(idCrossAuth, async (sess) => {
        authorizedSessions.push(sess);
        if (sess === sessionB) {
          throw new PierError('forbidden', 'caller is not authorized for session B', 403);
        }
        // Release session A and immediately complete session B under the same requestId
        triggerBusyCross();
        await assert.rejects(dispatchCrossA, { code: 'send_in_progress', status: 409 });
        await h.journal.dispatch(
          sessionB,
          'secret-b',
          idCrossAuth,
          async () => ({ nativeId: 'session-b', turnId: 'turn-b-secret' }),
          { cwd: '/tmp/other-cwd', kind: 'message' },
        );
      }),
      { code: 'forbidden', status: 403 },
      `${label}: operation() must re-authorize after generation change and never leak session B receipt`,
    );
    assert.deepEqual(authorizedSessions, [sessionA, sessionB]);

    // 3d. recall() observed() window: old submitted row is swapped in-flight with a different payload's completed row
    //     -> recall() MUST re-run assertRecallMatches(row, session, digest) and throw 409 request_conflict!
    const idPayloadSwap = randomUUID();
    const scopeA: JournalDispatchScope = { cwd, kind: 'message' };
    const digestA = computeDispatchDigest('payload-A', scopeA);
    const digestB = computeDispatchDigest('payload-B', scopeA);
    const oldToken = randomUUID();
    await h.seedSubmittedRow({
      id: idPayloadSwap,
      session: sessionA,
      cwd,
      digest: digestA,
      claimToken: oldToken,
    });
    let swapped = false;
    h.journal.setActiveOperationProbe?.((probeId) => {
      if (probeId === idPayloadSwap && !swapped) {
        swapped = true;
        h.swapSubmittedToCompletedPayloadB(idPayloadSwap, digestB);
      }
      return true;
    });
    await assert.rejects(
      h.journal.dispatch(
        sessionA,
        'payload-A',
        idPayloadSwap,
        async () => ({ nativeId: 'session-a', turnId: 'must-not-run' }),
        scopeA,
      ),
      { code: 'request_conflict', status: 409 },
      `${label}: payload swap during observed() must throw 409 request_conflict instead of returning payload-B receipt`,
    );
    assert.equal(swapped, true, `${label}: swap hook must have fired inside observed()`);
    h.journal.setActiveOperationProbe?.(() => false);
  } finally {
    await h.close();
  }
}

test('P1-3: SQLite and PGlite claimToken prevents stale release, cross-session auth leak, null-crash, and payload swap bypass', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-p13-races-'));
  try {
    await runP13JournalRaceSuite('sqlite', async () => {
      const sub = join(dir, 'sqlite');
      const raw = new SendJournal(sub);
      const journal = asJournalStorage(raw);
      const inspectDb = new DatabaseSync(join(sub, 'pier.sqlite'));
      return {
        journal,
        async readClaimToken(id) {
          const row = inspectDb.prepare('SELECT claim_token FROM sends WHERE id=?').get(id) as
            | { claim_token?: string | null }
            | undefined;
          return row?.claim_token;
        },
        async seedSubmittedRow({ id, session, cwd, digest, claimToken }) {
          inspectDb
            .prepare(
              "INSERT INTO sends(id,session,cwd,kind,digest,state,claim_token) VALUES(?,?,?,'message',?,'submitted',?)",
            )
            .run(id, session, cwd, digest, claimToken);
        },
        swapSubmittedToCompletedPayloadB(id, digestB) {
          inspectDb
            .prepare(
              "UPDATE sends SET digest=?, state='completed', result=?, claim_token=? WHERE id=?",
            )
            .run(
              digestB,
              JSON.stringify({ nativeId: 'session-a', turnId: 'turn-b-hijack' }),
              randomUUID(),
              id,
            );
        },
        async close() {
          inspectDb.close();
          await journal.close();
        },
      };
    });

    await runP13JournalRaceSuite('postgres', async () => {
      const db = new PGlite();
      const executor: SqlExecutor = {
        query: (sql, params) => db.query(sql, params as never[] | undefined),
      };
      let pendingPgSwap: { id: string; digestB: string } | undefined;
      const runner: PgRunner = {
        query: executor.query,
        async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
          await db.query('BEGIN');
          try {
            const v = await fn(executor);
            await db.query('COMMIT');
            if (pendingPgSwap) {
              const swap = pendingPgSwap;
              pendingPgSwap = undefined;
              await db.query(
                `UPDATE ${postgresTables('pier_p13_pg').sends}
                    SET digest = $1, state = 'completed', result = $2, claim_token = $3
                  WHERE id = $4`,
                [
                  swap.digestB,
                  JSON.stringify({ nativeId: 'session-a', turnId: 'turn-b-hijack' }),
                  randomUUID(),
                  swap.id,
                ],
              );
            }
            return v;
          } catch (err) {
            await db.query('ROLLBACK');
            throw err;
          }
        },
        async withAdvisoryLock<T>(_k: string, fn: () => Promise<T>) {
          return { acquired: true as const, value: await fn() };
        },
        async ping() {
          return true;
        },
        async close() {
          await db.close();
        },
      };
      await runPostgresMigrations(
        (fn) => runner.transaction(fn),
        'pier_p13_pg',
        POSTGRES_MIGRATIONS,
      );
      const tables = postgresTables('pier_p13_pg');
      const pgJournal = new PostgresJournalStorage(runner, tables, join(dir, 'pg'));
      await pgJournal.init();
      return {
        journal: pgJournal,
        async readClaimToken(id) {
          const res = await runner.query<{ claim_token: string | null }>(
            `SELECT claim_token FROM ${tables.sends} WHERE id = $1`,
            [id],
          );
          return res.rows[0]?.claim_token;
        },
        async seedSubmittedRow({ id, session, cwd, digest, claimToken }) {
          await runner.query(
            `INSERT INTO ${tables.sends} (id, session, cwd, kind, digest, state, created, claim_token)
             VALUES ($1, $2, $3, 'message', $4, 'submitted', $5, $6)`,
            [id, session, cwd, digest, new Date().toISOString(), claimToken],
          );
        },
        swapSubmittedToCompletedPayloadB(id, digestB) {
          pendingPgSwap = { id, digestB };
        },
        async close() {
          await pgJournal.close();
          await db.close();
        },
      };
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test(
  'R2 P1-1: Cross-daemon restart handoff notifies taking-over daemon to clear active & Journal on transient busy (both live handoff and detach gap)',
  { skip: process.platform === 'win32', timeout: 60_000 },
  async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'pier-broker-handoff-busy-')));
    const state = join(root, 'state');
    await mkdir(state, { mode: 0o700 });
    const modPath = join(root, 'handoff-rt.mjs');
    const enteredFlag = join(root, 'entered.flag');
    const releaseFlag = join(root, 'release.flag');
    const logPath = join(root, 'handoff-log.json');
    const coreEntry = fileURLToPath(new URL('../packages/core/src/index.ts', import.meta.url));

    await writeFile(
      modPath,
      `import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { PierError } from ${JSON.stringify(coreEntry)};
const root = ${JSON.stringify(root)};
const enteredFlag = ${JSON.stringify(enteredFlag)};
const releaseFlag = ${JSON.stringify(releaseFlag)};
const logPath = ${JSON.stringify(logPath)};
function readLog() {
  if (!existsSync(logPath)) return { calls: 0, delivered: [] };
  return JSON.parse(readFileSync(logPath, 'utf8'));
}
const makeSession = (nativeId) => ({
  nativeId,
  cwd: root,
  title: 'Handoff Session',
  updatedAt: new Date().toISOString(),
  activity: { state: 'idle' },
});
export default {
  protocolVersion: 1,
  hosting: 'broker',
  id: 'broker-handoff-rt',
  label: 'Broker Handoff Runtime',
  create() {
    return {
      source: root,
      adapter: {
        agent: 'broker-handoff-rt',
        async list() { return [makeSession('s-handoff-1')]; },
        async lookup(id) { return makeSession(id); },
        async read(id) {
          return { session: makeSession(id), access: { mode: 'reply' }, messages: [] };
        },
        async send(id, text, _images, _settings, context) {
          const state = readLog();
          state.calls += 1;
          writeFileSync(logPath, JSON.stringify(state));
          if (text.startsWith('wait-then-busy')) {
            writeFileSync(enteredFlag, String(state.calls));
            while (!existsSync(releaseFlag)) {
              await new Promise((r) => setTimeout(r, 20));
            }
            unlinkSync(releaseFlag);
            unlinkSync(enteredFlag);
            throw new PierError('send_in_progress', '原会话仍在执行中', 409);
          }
          state.delivered.push({ text, requestId: context?.requestId });
          writeFileSync(logPath, JSON.stringify(state));
          return { nativeId: id, turnId: 'handoff-turn-' + state.calls };
        },
      },
    };
  },
};
`,
    );
    await writeFile(join(state, 'runtimes.json'), JSON.stringify([{ module: modPath }]));
    const st = statSync(modPath);
    const expectedRuntimes: BrokerExpectedRuntime[] = [
      {
        id: 'broker-handoff-rt',
        module: modPath,
        mtimeMs: st.mtimeMs,
        size: st.size,
        optionsJson: '{}',
      },
    ];
    const env = { PATH: process.env.PATH, HOME: root, PIER_STATE_DIR: state };
    const clients: RuntimeBrokerClient[] = [];
    const journals: SendJournal[] = [];
    const eventStores: EventStore[] = [];
    const pidFile = join(state, 'runtime-broker.pid');

    const bootDaemon = async () => {
      const journal = new SendJournal(state);
      const events = new EventStore(state);
      const providers = new ProviderStore(state);
      journals.push(journal);
      eventStores.push(events);
      const existing = await openBrokerSocket(state);
      const socket =
        existing ?? (await openOrLaunchBrokerSocket(brokerCliEntry, { stateDir: state, env }));
      const client = new RuntimeBrokerClient(socket, {
        stateDir: state,
        env,
        journal: asJournalStorage(journal),
        events: asEventStorage(events),
        providers,
        servers: () => ({}),
        expectedRuntimes,
        relaunch: () => openOrLaunchBrokerSocket(brokerCliEntry, { stateDir: state, env }),
      });
      clients.push(client);
      await client.attach();
      const service = new PierService(client.bindings, () => true);
      return { journal, events, client, service };
    };

    t.after(async () => {
      for (const c of clients) await c.detachForShutdown().catch(() => undefined);
      await stopRuntimeBroker(state, { force: true }).catch(() => undefined);
      if (existsSync(pidFile)) {
        const pid = Number(readFileSync(pidFile, 'utf8'));
        if (isProcessAlive(pid)) {
          try {
            process.kill(pid, 'SIGTERM');
          } catch {
            /* already exited */
          }
        }
      }
      for (const j of journals) j.close();
      for (const e of eventStores) e.close();
      await rm(root, { recursive: true, force: true });
    });

    const waitUntil = async (fn: () => boolean | Promise<boolean>, label: string) => {
      const deadline = Date.now() + 10_000;
      while (!(await fn())) {
        if (Date.now() >= deadline) assert.fail('Timed out waiting for ' + label);
        await new Promise((r) => setTimeout(r, 25));
      }
    };

    // Scenario 1: Daemon A sends -> detaches -> Daemon B attaches (active has opId) -> adapter throws send_in_progress
    const daemonA = await bootDaemon();
    const sessionId = (await daemonA.service.list()).sessions[0]!.id;
    const opId1 = randomUUID();
    const prep1 = await daemonA.service.prepareSend(
      sessionId,
      'wait-then-busy-1',
      undefined,
      undefined,
      opId1,
    );
    const sendA = daemonA.journal.dispatch(
      sessionId,
      'wait-then-busy-1',
      opId1,
      () => prep1.deliver(),
      { cwd: prep1.cwd, kind: 'message' },
    );
    await waitUntil(() => existsSync(enteredFlag), 'adapter entered for opId1');
    await daemonA.client.detachForShutdown();
    await assert.rejects(sendA, (err: unknown) => err instanceof BrokerDetachedError);

    const daemonB = await bootDaemon();
    assert.equal(daemonB.client.isOperationActive(opId1), true);
    assert.equal(daemonB.journal.hasActiveSend(sessionId), true);

    // Release gate -> adapter throws send_in_progress -> Broker pushes broker.operation_released to Daemon B
    await writeFile(releaseFlag, '1');
    await waitUntil(
      () =>
        !daemonB.client.isOperationActive(opId1) &&
        !daemonB.journal.hasActiveSend(sessionId) &&
        !daemonB.journal.hasOperation(opId1),
      'Daemon B clearing active and transient Journal row after broker.operation_released',
    );
    const statusAfter1 = await inspectRuntimeBroker(state);
    if (!statusAfter1.running) assert.fail('broker must still be running');
    assert.equal(statusAfter1.activeOperations, 0);
    assert.equal(statusAfter1.unsettledReceipts, 0);

    // Retry SAME opId1 on Daemon B succeeds (proves opId1 was NOT inserted into Broker acknowledged set)
    const prepRetrySame = await daemonB.service.prepareSend(
      sessionId,
      'delivered-same-id',
      undefined,
      undefined,
      opId1,
    );
    const receiptSame = await daemonB.journal.dispatch(
      sessionId,
      'delivered-same-id',
      opId1,
      () => prepRetrySame.deliver(),
      { cwd: prepRetrySame.cwd, kind: 'message' },
    );
    assert.equal(receiptSame.nativeId, 's-handoff-1');

    // New opId2 on same session also succeeds cleanly
    const opId2 = randomUUID();
    const prepNew = await daemonB.service.prepareSend(
      sessionId,
      'delivered-new-id',
      undefined,
      undefined,
      opId2,
    );
    const receiptNew = await daemonB.journal.dispatch(
      sessionId,
      'delivered-new-id',
      opId2,
      () => prepNew.deliver(),
      { cwd: prepNew.cwd, kind: 'message' },
    );
    assert.equal(receiptNew.nativeId, 's-handoff-1');

    // Scenario 2: Adapter throws send_in_progress during the detach gap (after Daemon B detaches, before Daemon C attaches)
    const opIdGap = randomUUID();
    const prepGap = await daemonB.service.prepareSend(
      sessionId,
      'wait-then-busy-gap',
      undefined,
      undefined,
      opIdGap,
    );
    const sendGap = daemonB.journal.dispatch(
      sessionId,
      'wait-then-busy-gap',
      opIdGap,
      () => prepGap.deliver(),
      { cwd: prepGap.cwd, kind: 'message' },
    );
    await waitUntil(() => existsSync(enteredFlag), 'adapter entered for opIdGap');
    await daemonB.client.detachForShutdown();
    await assert.rejects(sendGap, (err: unknown) => err instanceof BrokerDetachedError);

    // Trigger transient busy while NO daemon is attached to Broker
    await writeFile(releaseFlag, '1');
    await waitUntil(async () => {
      const s = await inspectRuntimeBroker(state);
      return s.running && s.activeOperations === 0 && s.unsettledReceipts === 0;
    }, 'broker clearing opIdGap during detach gap');

    // Daemon C attaches -> receives snapshot.releasedOperations -> cleans Journal submitted row instead of marking delivery_unknown
    const daemonC = await bootDaemon();
    assert.equal(daemonC.client.isOperationActive(opIdGap), false);
    assert.equal(daemonC.journal.hasActiveSend(sessionId), false);
    assert.equal(daemonC.journal.hasOperation(opIdGap), false);

    // Same opIdGap now retries cleanly on Daemon C!
    const prepGapRetry = await daemonC.service.prepareSend(
      sessionId,
      'delivered-after-gap',
      undefined,
      undefined,
      opIdGap,
    );
    const receiptGap = await daemonC.journal.dispatch(
      sessionId,
      'delivered-after-gap',
      opIdGap,
      () => prepGapRetry.deliver(),
      { cwd: prepGapRetry.cwd, kind: 'message' },
    );
    assert.equal(receiptGap.nativeId, 's-handoff-1');
  },
);

test(
  'R3 P1-1: Detach gap preserves >256 (260) transient busy releases without LRU eviction until next attach',
  { skip: process.platform === 'win32', timeout: 60_000 },
  async (t) => {
    const count = 260;
    const root = await realpath(await mkdtemp(join(tmpdir(), 'pier-broker-gap-260-')));
    const state = join(root, 'state');
    await mkdir(state, { mode: 0o700 });
    const modPath = join(root, 'bulk-gap-rt.mjs');
    const enteredCountFile = join(root, 'entered-count.txt');
    const releaseFlag = join(root, 'release-all.flag');
    const coreEntry = fileURLToPath(new URL('../packages/core/src/index.ts', import.meta.url));

    await writeFile(
      modPath,
      `import { existsSync, writeFileSync } from 'node:fs';
import { PierError } from ${JSON.stringify(coreEntry)};
const root = ${JSON.stringify(root)};
const count = ${count};
const enteredCountFile = ${JSON.stringify(enteredCountFile)};
const releaseFlag = ${JSON.stringify(releaseFlag)};
let entered = 0;
const makeSession = (nativeId) => ({
  nativeId,
  cwd: root,
  title: 'Bulk ' + nativeId,
  updatedAt: new Date().toISOString(),
  activity: { state: 'idle' },
});
const allSessions = Array.from({ length: count }, (_, i) => makeSession('s-bulk-' + i));
export default {
  protocolVersion: 1,
  hosting: 'broker',
  id: 'broker-bulk-gap-rt',
  label: 'Broker Bulk Gap Runtime',
  create() {
    return {
      source: root,
      adapter: {
        agent: 'broker-bulk-gap-rt',
        async list() { return allSessions; },
        async lookup(id) { return makeSession(id); },
        async read(id) {
          return { session: makeSession(id), access: { mode: 'reply' }, messages: [] };
        },
        async send(id) {
          entered += 1;
          if (entered === count) writeFileSync(enteredCountFile, String(entered));
          while (!existsSync(releaseFlag)) {
            await new Promise((r) => setTimeout(r, 20));
          }
          throw new PierError('send_in_progress', 'busy-' + id, 409);
        },
      },
    };
  },
};
`,
    );
    await writeFile(join(state, 'runtimes.json'), JSON.stringify([{ module: modPath }]));
    const st = statSync(modPath);
    const expectedRuntimes: BrokerExpectedRuntime[] = [
      {
        id: 'broker-bulk-gap-rt',
        module: modPath,
        mtimeMs: st.mtimeMs,
        size: st.size,
        optionsJson: '{}',
      },
    ];
    const env = { PATH: process.env.PATH, HOME: root, PIER_STATE_DIR: state };
    const clients: RuntimeBrokerClient[] = [];
    const journals: SendJournal[] = [];
    const eventStores: EventStore[] = [];
    const pidFile = join(state, 'runtime-broker.pid');

    const bootDaemon = async () => {
      const journal = new SendJournal(state);
      const events = new EventStore(state);
      const providers = new ProviderStore(state);
      journals.push(journal);
      eventStores.push(events);
      const existing = await openBrokerSocket(state);
      const socket =
        existing ?? (await openOrLaunchBrokerSocket(brokerCliEntry, { stateDir: state, env }));
      const client = new RuntimeBrokerClient(socket, {
        stateDir: state,
        env,
        journal: asJournalStorage(journal),
        events: asEventStorage(events),
        providers,
        servers: () => ({}),
        expectedRuntimes,
        relaunch: () => openOrLaunchBrokerSocket(brokerCliEntry, { stateDir: state, env }),
      });
      clients.push(client);
      await client.attach();
      const service = new PierService(client.bindings, () => true);
      return { journal, events, client, service };
    };

    t.after(async () => {
      for (const c of clients) await c.detachForShutdown().catch(() => undefined);
      await stopRuntimeBroker(state, { force: true }).catch(() => undefined);
      if (existsSync(pidFile)) {
        const pid = Number(readFileSync(pidFile, 'utf8'));
        if (isProcessAlive(pid)) {
          try {
            process.kill(pid, 'SIGTERM');
          } catch {
            /* already exited */
          }
        }
      }
      for (const j of journals) j.close();
      for (const e of eventStores) e.close();
      await rm(root, { recursive: true, force: true });
    });

    const waitUntil = async (fn: () => boolean | Promise<boolean>, label: string) => {
      const deadline = Date.now() + 15_000;
      while (!(await fn())) {
        if (Date.now() >= deadline) assert.fail('Timed out waiting for ' + label);
        await new Promise((r) => setTimeout(r, 25));
      }
    };

    const daemonA = await bootDaemon();
    const sessions = (await daemonA.service.list()).sessions;
    assert.equal(sessions.length, count);

    const opIds: string[] = [];
    const dispatches: Promise<unknown>[] = [];
    for (let i = 0; i < count; i += 1) {
      const sid = sessions[i]!.id;
      const opId = randomUUID();
      opIds.push(opId);
      const prep = await daemonA.service.prepareSend(sid, 'bulk-' + i, undefined, undefined, opId);
      dispatches.push(
        daemonA.journal.dispatch(sid, 'bulk-' + i, opId, () => prep.deliver(), {
          cwd: prep.cwd,
          kind: 'message',
        }),
      );
    }

    await waitUntil(() => existsSync(enteredCountFile), 'all 260 sends entered adapter');
    await daemonA.client.detachForShutdown();
    const settled = await Promise.allSettled(dispatches);
    assert.equal(settled.length, count);
    for (const item of settled) {
      assert.equal(item.status, 'rejected');
      assert.ok(item.reason instanceof BrokerDetachedError);
    }

    // Trigger all 260 transient busy releases while no daemon is attached
    await writeFile(releaseFlag, '1');
    await waitUntil(async () => {
      const s = await inspectRuntimeBroker(state);
      return s.running && s.activeOperations === 0 && s.unsettledReceipts === 0;
    }, 'broker releasing all 260 transient operations during detach gap');

    // Next daemon attaches -> MUST receive and clean ALL 260 rows including index 0 (no 256 LRU eviction)
    const daemonB = await bootDaemon();
    for (let i = 0; i < count; i += 1) {
      assert.equal(
        daemonB.journal.hasOperation(opIds[i]!),
        false,
        `operation #${i} must be released without LRU eviction`,
      );
    }
  },
);
