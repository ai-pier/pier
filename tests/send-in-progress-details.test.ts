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
  isSameOperationInFlightDetails,
  parseSendInProgressDetails,
  type Adapter,
  type NativeSession,
  type Receipt,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { fromRpc, rpcError } from '../apps/daemon/src/device-rpc.ts';
import {
  computeDispatchDigest,
  hashSecret,
  isTransientPreDeliveryJournalError,
} from '../apps/daemon/src/storage/journal-logic.ts';
import { PostgresJournalStorage } from '../apps/daemon/src/storage/postgres-journal.ts';
import {
  POSTGRES_MIGRATIONS,
  postgresTables,
  runPostgresMigrations,
} from '../apps/daemon/src/storage/postgres-schema.ts';
import type { PgRunner } from '../apps/daemon/src/storage/postgres.ts';
import { resolveContendedDispatchError } from '../apps/daemon/src/storage/send-in-progress.ts';
import type {
  JournalDispatchScope,
  JournalStorage,
  SqlExecutor,
} from '../apps/daemon/src/storage/types.ts';
import { asJournalStorage } from '../apps/daemon/src/storage/sqlite.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import { shouldKeepNewSessionRequestId } from '../apps/web/src/new-session-submission.ts';

async function createSqliteJournal(dir: string): Promise<JournalStorage> {
  return asJournalStorage(new SendJournal(dir));
}

async function createPostgresJournal(dir: string, schema: string) {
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
      await db.query('SELECT 1');
      return true;
    },
    async close() {
      await db.close();
    },
  };
  await runPostgresMigrations(runner.transaction.bind(runner), schema, POSTGRES_MIGRATIONS);
  const tables = postgresTables(schema);
  const storage = new PostgresJournalStorage(runner, tables, dir);
  await storage.init();
  return { storage, db, tables };
}

async function runDualBackendSuite(
  label: string,
  createJournal: (dir: string) => Promise<JournalStorage>,
) {
  const dir = await mkdtemp(join(tmpdir(), `pier-sip-${label}-`));
  const journal = await createJournal(dir);
  try {
    const sessionId = `claude.111111111111111111111111.${label}`;
    const firstReqId = randomUUID();
    const otherReqId = randomUUID();
    const receipt: Receipt = {
      nativeId: sessionId,
      turnId: 'turn-1',
      clientMessageId: firstReqId,
    };

    let releaseFirst!: () => void;
    let sendCount = 0;
    const baseScope: JournalDispatchScope = {
      cwd: '/tmp/project',
      kind: 'message',
      delivery: { mode: 'steer', turnId: 'turn-active-1' },
      principalId: 'user-alice',
      isAdmin: false,
      isShareGrant: false,
    };

    const inFlight = journal.dispatch(
      sessionId,
      'oge',
      firstReqId,
      async () => {
        sendCount += 1;
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        return receipt;
      },
      baseScope,
    );

    await new Promise((resolve) => setTimeout(resolve, 25));

    // 1. Same requestId + same digest re-entry -> backward-compatible 409 delivery_unknown
    //    with structured activeOperation { sameOperation: true, inFlight: true }
    await assert.rejects(
      journal.dispatch(
        sessionId,
        'oge',
        firstReqId,
        async () => {
          assert.fail(`${label}: same requestId must never re-enter deliver()`);
        },
        baseScope,
      ),
      (error: unknown) => {
        assert.ok(error instanceof PierError);
        assert.equal(error.code, 'delivery_unknown');
        assert.equal(error.status, 409);
        assert.equal(isTransientPreDeliveryJournalError(error), false);
        assert.equal(isSameOperationInFlightDetails(error.details), true);
        const parsed = parseSendInProgressDetails(error.details);
        assert.ok(parsed, `${label}: expected structured activeOperation details`);
        assert.equal(parsed.activeOperation.sameOperation, true);
        assert.equal(parsed.activeOperation.inFlight, true);
        assert.equal(parsed.activeOperation.operationId, firstReqId);
        assert.equal(parsed.activeOperation.kind, 'message');
        assert.equal(parsed.activeOperation.deliveryMode, 'steer');
        assert.ok(parsed.activeOperation.startedAt);
        assert.ok(
          typeof parsed.activeOperation.elapsedMs === 'number' &&
            parsed.activeOperation.elapsedMs >= 0,
        );
        return true;
      },
    );

    // 2. Same requestId + DIFFERENT digest -> 409 request_conflict (never sameOperation: true)
    await assert.rejects(
      journal.dispatch(sessionId, 'mutated payload', firstReqId, async () => receipt, baseScope),
      { code: 'request_conflict', status: 409 },
    );

    // 3. Different requestId from same principal -> 409 send_in_progress, sameOperation: false, operationId visible
    await assert.rejects(
      journal.dispatch(
        sessionId,
        'second msg',
        otherReqId,
        async () => {
          assert.fail(`${label}: blocked send must not run`);
        },
        baseScope,
      ),
      (error: unknown) => {
        assert.ok(error instanceof PierError);
        assert.equal(error.code, 'send_in_progress');
        assert.equal(error.status, 409);
        assert.equal(isTransientPreDeliveryJournalError(error), true);
        const parsed = parseSendInProgressDetails(error.details);
        assert.ok(parsed);
        assert.equal(parsed.activeOperation.sameOperation, false);
        assert.equal(parsed.activeOperation.inFlight, true);
        assert.equal(parsed.activeOperation.operationId, firstReqId);
        assert.equal(parsed.activeOperation.deliveryMode, 'steer');
        assert.ok(typeof parsed.activeOperation.elapsedMs === 'number');
        return true;
      },
    );

    // 4. Different principal (non-admin) -> operationId redacted, summary preserved
    await assert.rejects(
      journal.dispatch(sessionId, 'bob msg', randomUUID(), async () => receipt, {
        ...baseScope,
        principalId: 'user-bob',
        isAdmin: false,
        isShareGrant: false,
      }),
      (error: unknown) => {
        assert.ok(error instanceof PierError);
        assert.equal(error.code, 'send_in_progress');
        const parsed = parseSendInProgressDetails(error.details);
        assert.ok(parsed);
        assert.equal(parsed.activeOperation.sameOperation, false);
        assert.equal(parsed.activeOperation.operationId, undefined);
        assert.equal(parsed.activeOperation.deliveryMode, 'steer');
        return true;
      },
    );

    // 5. Share grant caller -> operationId redacted, summary preserved
    await assert.rejects(
      journal.dispatch(sessionId, 'share msg', randomUUID(), async () => receipt, {
        ...baseScope,
        principalId: undefined,
        isAdmin: false,
        isShareGrant: true,
      }),
      (error: unknown) => {
        assert.ok(error instanceof PierError);
        assert.equal(error.code, 'send_in_progress');
        const parsed = parseSendInProgressDetails(error.details);
        assert.ok(parsed);
        assert.equal(parsed.activeOperation.sameOperation, false);
        assert.equal(parsed.activeOperation.operationId, undefined);
        assert.equal(parsed.activeOperation.deliveryMode, 'steer');
        return true;
      },
    );

    // 6. Admin caller -> operationId visible
    await assert.rejects(
      journal.dispatch(sessionId, 'admin msg', randomUUID(), async () => receipt, {
        ...baseScope,
        principalId: 'admin',
        isAdmin: true,
        isShareGrant: false,
      }),
      (error: unknown) => {
        assert.ok(error instanceof PierError);
        assert.equal(error.code, 'send_in_progress');
        const parsed = parseSendInProgressDetails(error.details);
        assert.ok(parsed);
        assert.equal(parsed.activeOperation.sameOperation, false);
        assert.equal(parsed.activeOperation.operationId, firstReqId);
        return true;
      },
    );

    // 7. Release in-flight send -> operation converges to completed, replay returns cached receipt
    releaseFirst();
    assert.deepEqual(await inFlight, receipt);
    const op = await journal.operation(firstReqId);
    assert.equal(op.state, 'completed');
    assert.deepEqual(op.receipt, receipt);

    const replayed = await journal.dispatch(
      sessionId,
      'oge',
      firstReqId,
      async () => {
        assert.fail(`${label}: completed replay must not re-run deliver()`);
      },
      baseScope,
    );
    assert.deepEqual(replayed, receipt);
    assert.equal(sendCount, 1);
  } finally {
    await journal.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('SQLite and PGlite journals emit backward-compatible 409 delivery_unknown (sameOperation+inFlight) and 409 send_in_progress (other op) with privacy boundaries', async () => {
  await runDualBackendSuite('sqlite', createSqliteJournal);
  await runDualBackendSuite('pglite', async (dir) => {
    const pg = await createPostgresJournal(dir, 'pier_sip_' + randomUUID().slice(0, 8));
    return pg.storage;
  });
});

test('P1-3 regression: unverified pre-claim contention and orphaned expired Postgres submitted rows never fabricate sameOperation/inFlight', async () => {
  // 1. Pre-claim contention without verified digest cannot fabricate sameOperation: true or inFlight: true
  const unverified = resolveContendedDispatchError({
    inProcessActive: undefined,
    persistedActive: { id: 'req-1', kind: 'message', deliveryMode: 'steer' },
    requestId: 'req-1',
    digest: 'digest-a',
    caller: { requestId: 'req-1', isAdmin: true },
  });
  assert.equal(unverified.code, 'send_in_progress');
  assert.equal(unverified.details, undefined);

  // 2. Same-process contention with mismatched digest throws 409 request_conflict
  const mismatch = resolveContendedDispatchError({
    inProcessActive: {
      id: 'req-1',
      kind: 'message',
      deliveryMode: 'steer',
      digest: 'digest-original',
    },
    persistedActive: undefined,
    requestId: 'req-1',
    digest: 'digest-tampered',
    caller: { requestId: 'req-1', isAdmin: true },
  });
  assert.equal(mismatch.code, 'request_conflict');
  assert.equal(mismatch.status, 409);

  // 3. Postgres orphaned submitted row (expired lease from crashed peer) while another request holds local lock:
  //    recall MUST return plain delivery_unknown without fabricating activeOperation.inFlight === true.
  const dir = await mkdtemp(join(tmpdir(), 'pier-sip-orphan-'));
  const pg = await createPostgresJournal(dir, 'pier_orphan_' + randomUUID().slice(0, 8));
  try {
    const sessionId = 'claude.222222222222222222222222.orphan';
    const orphanId = randomUUID();
    const liveId = randomUUID();
    const scope: JournalDispatchScope = { cwd: '/tmp/orphan', kind: 'message' };
    const orphanDigest = computeDispatchDigest('orphan text', scope);

    // Seed an expired-lease orphan row from a dead instance
    await pg.db.query(
      `INSERT INTO ${pg.tables.sends}
         (id, session, cwd, kind, digest, state, created, owner_instance_id, lease_expires_at, delivery_mode)
       VALUES ($1, $2, $3, 'message', $4, 'submitted', $5, 'dead-instance', $6, 'steer')`,
      [
        orphanId,
        sessionId,
        scope.cwd,
        orphanDigest,
        new Date(Date.now() - 60_000).toISOString(),
        Date.now() - 10_000,
      ],
    );

    // Start a live send on the same session (which settles the orphan to unknown, OR re-seed while lock is held)
    let releaseLive!: () => void;
    const liveSend = pg.storage.dispatch(
      sessionId,
      'live text',
      liveId,
      async () => {
        await new Promise<void>((resolve) => {
          releaseLive = resolve;
        });
        return { nativeId: sessionId, turnId: 't-live' };
      },
      scope,
    );
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Re-insert an un-settled expired orphan row while `liveId` holds `activeSessionLocks`
    const orphanId2 = randomUUID();
    const orphanDigest2 = computeDispatchDigest('orphan-2', scope);
    await pg.db.query(
      `INSERT INTO ${pg.tables.sends}
         (id, session, cwd, kind, digest, state, created, owner_instance_id, lease_expires_at, delivery_mode)
       VALUES ($1, $2, $3, 'message', $4, 'submitted', $5, 'dead-instance', $6, 'steer')`,
      [
        orphanId2,
        sessionId,
        scope.cwd,
        orphanDigest2,
        new Date(Date.now() - 60_000).toISOString(),
        Date.now() - 5_000,
      ],
    );

    await assert.rejects(
      pg.storage.dispatch(
        sessionId,
        'orphan-2',
        orphanId2,
        async () => ({ nativeId: sessionId }),
        scope,
      ),
      (error: unknown) => {
        assert.ok(error instanceof PierError);
        assert.equal(error.code, 'delivery_unknown');
        assert.equal(error.status, 409);
        assert.equal(
          isSameOperationInFlightDetails(error.details),
          false,
          'expired orphan row must NEVER claim inFlight: true',
        );
        return true;
      },
    );

    releaseLive();
    await liveSend;
  } finally {
    await pg.storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('P1-4 & P1-5 regression: same-requestId delivery_unknown preserves new-session requestId and preserves legacy federated Hub contract', () => {
  const original = new PierError(
    'delivery_unknown',
    '这条消息正在等待引擎接收，请勿重复发送',
    409,
    undefined,
    {
      activeOperation: {
        operationId: '0de6797d',
        sameOperation: true,
        inFlight: true,
        kind: 'message',
        deliveryMode: 'steer',
        startedAt: '2026-12-28T14:43:00.000Z',
        elapsedMs: 132_500,
      },
    },
  );
  // Legacy Hub sees `delivery_unknown`, NOT `send_in_progress` -> never releases operationRoute or auto-enqueues!
  assert.equal(isTransientPreDeliveryJournalError(original), false);

  const wire = rpcError(original);
  assert.throws(
    () => fromRpc(wire),
    (error: unknown) => {
      assert.ok(error instanceof PierError);
      assert.equal(error.code, 'delivery_unknown');
      assert.equal(error.status, 409);
      assert.equal(isSameOperationInFlightDetails(error.details), true);
      const parsed = parseSendInProgressDetails(error.details);
      assert.equal(parsed?.activeOperation.operationId, '0de6797d');
      assert.equal(parsed?.activeOperation.deliveryMode, 'steer');
      assert.equal(parsed?.activeOperation.elapsedMs, 132_500);
      return true;
    },
  );

  // New-session creation client error retains original requestId (zero duplicate session creation)
  const clientErr = new PierClientError(
    'delivery_unknown',
    original.message,
    409,
    'req-create-1',
    original.details,
  );
  assert.equal(shouldKeepNewSessionRequestId(clientErr), true);
});

test('HTTP POST /api/sessions/:id/messages: same-requestId never auto-queues, other steer gets 409 details, and explicit queue bypasses journal lock', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-sip-http-'));
  const nativeId = '44444444-4444-4444-8444-444444444444';
  const now = new Date().toISOString();
  const session: NativeSession = {
    nativeId,
    title: 'Long Steer HTTP Test',
    cwd: dir,
    updatedAt: now,
    activity: { state: 'running', since: now },
  };
  let releaseSteer!: () => void;
  let steerSendCount = 0;

  const adapter: Adapter = {
    agent: 'codex',
    supportsTurnDelivery: true,
    async list() {
      return [session];
    },
    async lookup(id) {
      if (id !== nativeId) throw new Error('not found');
      return session;
    },
    async read(id) {
      if (id !== nativeId) throw new Error('not found');
      return {
        session,
        messages: [{ id: 'm1', role: 'user', text: 'running turn', at: now }],
        access: { mode: 'reply' },
        steerableTurnId: 'turn-live-1',
      };
    },
    async send(id, _text, _images, _settings, context) {
      steerSendCount += 1;
      await new Promise<void>((resolve) => {
        releaseSteer = resolve;
      });
      return { nativeId: id, turnId: 'turn-live-1', clientMessageId: context?.requestId };
    },
  };

  const journal = new SendJournal(dir);
  const service = new PierService([{ adapter, source: 'send-in-progress-http' }], () => true);
  const app = await buildServer({ service, journal });
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    releaseSteer?.();
    await app.close();
    journal.close();
    await rm(dir, { recursive: true, force: true });
  });

  const client = new PierClient({ baseUrl: address, token: journal.token });
  const catalog = await client.list();
  const sessionId = catalog.sessions[0]!.id;
  const req1 = randomUUID();
  const req2 = randomUUID();
  const reqQueue = randomUUID();

  // Hold req1 in-flight as steer
  const firstPending = client.send(sessionId, 'oge', req1, {
    delivery: { mode: 'steer', turnId: 'turn-live-1' },
  });
  await new Promise((resolve) => setTimeout(resolve, 40));

  // Same requestId re-entry returns 409 delivery_unknown with sameOperation: true, inFlight: true (never auto-queued!)
  await assert.rejects(
    client.send(sessionId, 'oge', req1, {
      delivery: { mode: 'steer', turnId: 'turn-live-1' },
    }),
    (error: unknown) => {
      assert.ok(error instanceof PierClientError);
      assert.equal(error.code, 'delivery_unknown');
      assert.equal(error.status, 409);
      assert.equal(isSameOperationInFlightDetails(error.details), true);
      const parsed = parseSendInProgressDetails(error.details);
      assert.equal(parsed?.activeOperation.operationId, req1);
      assert.equal(parsed?.activeOperation.deliveryMode, 'steer');
      return true;
    },
  );

  // Different requestId steer gets 409 send_in_progress with sameOperation: false
  await assert.rejects(
    client.send(sessionId, 'another steer', req2, {
      delivery: { mode: 'steer', turnId: 'turn-live-1' },
    }),
    (error: unknown) => {
      assert.ok(error instanceof PierClientError);
      assert.equal(error.code, 'send_in_progress');
      assert.equal(error.status, 409);
      const parsed = parseSendInProgressDetails(error.details);
      assert.equal(parsed?.activeOperation.sameOperation, false);
      assert.equal(parsed?.activeOperation.inFlight, true);
      assert.equal(parsed?.activeOperation.operationId, req1);
      assert.equal(parsed?.activeOperation.deliveryMode, 'steer');
      return true;
    },
  );

  // Explicit queue bypasses journal lock immediately -> 200 OK queued!
  const queuedReceipt = await client.send(sessionId, 'queued escape', reqQueue, {
    delivery: { mode: 'queue' },
  });
  assert.equal(queuedReceipt.queued, true);
  assert.ok(queuedReceipt.queuedId);

  // Release req1 -> completes cleanly with single delivery
  releaseSteer();
  const firstReceipt = await firstPending;
  assert.equal(firstReceipt.clientMessageId, req1);
  assert.equal(steerSendCount, 1);
});

test('P1-1 regression: aborting POST during slow prepareSend() reports submitted until handler aborts cleanly with zero delivery', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-preclaim-abort-'));
  const nativeId = '66666666-6666-4666-8666-666666666666';
  const now = new Date().toISOString();
  const session: NativeSession = {
    nativeId,
    title: 'Slow PrepareSend Abort Test',
    cwd: dir,
    updatedAt: now,
    activity: { state: 'idle' },
  };
  let holdLookup = false;
  let lookupEntered!: () => void;
  let releaseLookup!: () => void;
  const lookupEnteredPromise = new Promise<void>((resolve) => {
    lookupEntered = resolve;
  });
  let deliveredCount = 0;

  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [session];
    },
    async lookup(id) {
      if (id !== nativeId) throw new Error('not found');
      if (holdLookup) {
        holdLookup = false;
        lookupEntered();
        await new Promise<void>((resolve) => {
          releaseLookup = resolve;
        });
      }
      return session;
    },
    async read(id) {
      if (id !== nativeId) throw new Error('not found');
      return {
        session,
        messages: [],
        access: { mode: 'reply' },
      };
    },
    async send(id, _text, _images, _settings, context) {
      deliveredCount += 1;
      return { nativeId: id, turnId: 'turn-1', clientMessageId: context?.requestId };
    },
  };

  const journal = new SendJournal(dir);
  const service = new PierService([{ adapter, source: 'preclaim-abort-test' }], () => true);
  const app = await buildServer({ service, journal });
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    releaseLookup?.();
    await app.close();
    journal.close();
    await rm(dir, { recursive: true, force: true });
  });

  const client = new PierClient({ baseUrl: address, token: journal.token });
  const sessionId = (await client.list()).sessions[0]!.id;

  // Pause inside prepareSend() (adapter.lookup) before journal.dispatch() claims sends table
  holdLookup = true;
  const reqId = randomUUID();
  const abortController = new AbortController();
  const sendPromise = client
    .send(sessionId, 'cancel during prepareSend', reqId, { signal: abortController.signal })
    .catch((err: unknown) => err);

  await lookupEnteredPromise;

  // Client aborts in-flight fetch while handler is still paused in prepareSend()
  abortController.abort();
  await sendPromise;

  // Immediately querying GET /api/operations/:reqId MUST see `submitted`, NEVER a premature 404!
  const duringPrepare = await client.operation(reqId);
  assert.equal(duringPrepare.state, 'submitted');
  assert.equal(duringPrepare.requestId, reqId);
  assert.equal(deliveredCount, 0);

  // Release prepareSend() -> server observes client disconnect and aborts cleanly BEFORE journal/adapter!
  releaseLookup();
  await new Promise((resolve) => setTimeout(resolve, 60));

  // Only now does GET /api/operations/:reqId return 404, guaranteeing zero late delivery
  await assert.rejects(client.operation(reqId), { code: 'operation_not_found', status: 404 });
  assert.equal(deliveredCount, 0, 'aborted pre-claim request must NEVER deliver to adapter');

  // Fresh retry now delivers exactly once
  const freshReceipt = await client.send(sessionId, 'fresh retry after clean abort', randomUUID());
  assert.ok(freshReceipt.turnId);
  assert.equal(deliveredCount, 1);
});

test('P1-A regression: overlapping same-requestId pre-claim slots survive sibling cancel so GET /api/operations/:id never prematurely returns 404', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-preclaim-overlap-'));
  const nativeId = '77777777-7777-4777-8777-777777777777';
  const now = new Date().toISOString();
  const session: NativeSession = {
    nativeId,
    title: 'Overlapping PreClaim Slot Test',
    cwd: dir,
    updatedAt: now,
    activity: { state: 'idle' },
  };
  let holdCount = 0;
  const resolvers: Array<() => void> = [];
  const enteredResolvers: Array<() => void> = [];
  const waitForLookupCall = (index: number) =>
    new Promise<void>((resolve) => {
      if (resolvers.length > index) resolve();
      else enteredResolvers[index] = resolve;
    });
  let deliveredCount = 0;

  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [session];
    },
    async lookup(id) {
      if (id !== nativeId) throw new Error('not found');
      return session;
    },
    async read(id) {
      if (id !== nativeId) throw new Error('not found');
      return { session, messages: [], access: { mode: 'reply' } };
    },
    async send(id, _text, _images, _settings, context) {
      deliveredCount += 1;
      return { nativeId: id, turnId: 'turn-1', clientMessageId: context?.requestId };
    },
  };

  const journal = new SendJournal(dir);
  const service = new PierService([{ adapter, source: 'preclaim-overlap' }], () => true);
  // Gate directly inside `service.prepareSend()` so both A and B deterministically pause
  // BEFORE `journal.dispatch()` claims `sends`.
  const originalPrepareSend = service.prepareSend.bind(service);
  service.prepareSend = async (...args) => {
    if (holdCount > 0) {
      holdCount -= 1;
      const idx = resolvers.length;
      await new Promise<void>((resolve) => {
        resolvers.push(resolve);
        enteredResolvers[idx]?.();
      });
    }
    return originalPrepareSend(...args);
  };
  const app = await buildServer({ service, journal });
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    for (const release of resolvers) release();
    await app.close();
    journal.close();
    await rm(dir, { recursive: true, force: true });
  });

  const client = new PierClient({ baseUrl: address, token: journal.token });
  const sessionId = (await client.list()).sessions[0]!.id;
  const sharedReqId = randomUUID();

  // Pause BOTH request A and overlapping request B (same requestId) inside prepareSend()
  holdCount = 2;
  const reqA = client.send(sessionId, 'overlap payload', sharedReqId);
  await waitForLookupCall(0);
  const abortB = new AbortController();
  const reqB = client
    .send(sessionId, 'overlap payload', sharedReqId, { signal: abortB.signal })
    .catch((err: unknown) => err);
  await waitForLookupCall(1);

  // Abort B and allow the loopback TCP close event to reach the server before releasing B's prepareSend
  abortB.abort();
  await reqB;
  await new Promise((resolve) => setTimeout(resolve, 40));
  resolvers[1]!();
  await new Promise((resolve) => setTimeout(resolve, 40));

  // Request A is still live in pre-claim -> GET /api/operations/:id MUST still return `submitted`!
  const duringA = await client.operation(sharedReqId);
  assert.equal(duringA.state, 'submitted');
  assert.equal(deliveredCount, 0);

  // Release A -> delivers cleanly exactly once
  resolvers[0]!();
  const receiptA = await reqA;
  assert.equal(receiptA.clientMessageId, sharedReqId);
  assert.equal(deliveredCount, 1);
});

test('P1-B regression: pre-claim /api/operations/:id enforces caller ownership and returns uniform 404 to unauthorized/other-user/share callers', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-preclaim-auth-'));
  const nativeId = '88888888-8888-4888-8888-888888888888';
  const now = new Date().toISOString();
  const session: NativeSession = {
    nativeId,
    title: 'PreClaim Auth Isolation Test',
    cwd: dir,
    updatedAt: now,
    activity: { state: 'idle' },
  };
  let holdLookup = false;
  let lookupEntered!: () => void;
  let releaseLookup!: () => void;
  const lookupEnteredPromise = new Promise<void>((resolve) => {
    lookupEntered = resolve;
  });

  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [session];
    },
    async lookup(id) {
      if (id !== nativeId) throw new Error('not found');
      if (holdLookup) {
        holdLookup = false;
        lookupEntered();
        await new Promise<void>((resolve) => {
          releaseLookup = resolve;
        });
      }
      return session;
    },
    async read(id) {
      if (id !== nativeId) throw new Error('not found');
      return { session, messages: [], access: { mode: 'reply' } };
    },
    async send(id, _text, _images, _settings, context) {
      return { nativeId: id, turnId: 'turn-1', clientMessageId: context?.requestId };
    },
  };

  const journal = new SendJournal(dir);
  const service = new PierService([{ adapter, source: 'preclaim-auth' }], () => true);
  const app = await buildServer({
    service,
    journal,
    policy: {
      resolvePrincipal(req) {
        const user = req.headers['x-test-user'];
        if (user === 'alice') return { id: 'user-alice', role: 'user' };
        if (user === 'bob') return { id: 'user-bob', role: 'user' };
        if (user === 'carol') return { id: 'user-carol', role: 'user' };
        return undefined;
      },
      authorizeSession(principal) {
        // Alice and Bob share access to the session; Carol has NO session access
        return principal.id === 'user-alice' || principal.id === 'user-bob';
      },
    },
  });
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    releaseLookup?.();
    await app.close();
    journal.close();
    await rm(dir, { recursive: true, force: true });
  });

  const adminClient = new PierClient({ baseUrl: address, token: journal.token });
  const sessionId = (await adminClient.list()).sessions[0]!.id;
  const replyGrant = journal.issueSessionGrant(sessionId, 'reply', { subject: 'share-guest' });
  const aliceReqId = randomUUID();
  const missingReqId = randomUUID();

  // Pause Alice's POST /messages in prepareSend()
  holdLookup = true;
  const aliceSend = fetch(`${address}/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-user': 'alice' },
    body: JSON.stringify({ text: 'alice private pre-claim', requestId: aliceReqId }),
  });
  await lookupEnteredPromise;

  const queryOp = async (reqId: string, headers: Record<string, string>) => {
    const res = await fetch(`${address}/api/operations/${encodeURIComponent(reqId)}`, { headers });
    return {
      status: res.status,
      body: (await res.json()) as { state?: string; error?: { code?: string } },
    };
  };

  // Owner (Alice) and Admin observe 200 submitted
  const aliceRes = await queryOp(aliceReqId, { 'x-test-user': 'alice' });
  assert.equal(aliceRes.status, 200);
  assert.equal(aliceRes.body.state, 'submitted');

  const adminRes = await queryOp(aliceReqId, { authorization: `Bearer ${journal.token}` });
  assert.equal(adminRes.status, 200);
  assert.equal(adminRes.body.state, 'submitted');

  // Same-session other user (Bob), same-session reply share grant, and unauthorized user (Carol)
  // MUST ALL receive indistinguishable 404 operation_not_found (zero 200 or 403 oracle leak!)
  for (const [label, headers] of [
    ['same-session other user (Bob)', { 'x-test-user': 'bob' }],
    ['same-session reply share grant', { authorization: `Bearer ${replyGrant.token}` }],
    ['unauthorized user (Carol)', { 'x-test-user': 'carol' }],
  ] as const) {
    const targetRes = await queryOp(aliceReqId, headers);
    const missingRes = await queryOp(missingReqId, headers);
    assert.equal(targetRes.status, 404, `${label}: must return 404 for another caller's pre-claim`);
    assert.equal(targetRes.body.error?.code, 'operation_not_found');
    assert.equal(missingRes.status, 404);
    assert.equal(missingRes.body.error?.code, targetRes.body.error?.code);
  }

  releaseLookup();
  assert.equal((await aliceSend).status, 200);
});

test('P1-C & P1-D regression: pre-claim lock contention never fabricates sameOperation/inFlight (SQLite+PGlite) and SQLite cross-instance orphan never guesses live owner', async () => {
  // ---- P1-C (PGlite): hold inside tryClaimInTx BEFORE claimToken is returned -> re-entry must NOT return sameOperation/inFlight ----
  const pgDir = await mkdtemp(join(tmpdir(), 'pier-p1c-pg-'));
  const schema = 'pier_p1c_' + randomUUID().slice(0, 8);
  const pgDb = new PGlite();
  let holdTx = false;
  let txPaused!: () => void;
  let releaseTx!: () => void;
  const txPausedPromise = new Promise<void>((resolve) => {
    txPaused = resolve;
  });
  const baseQuery: SqlExecutor['query'] = (sql, params) =>
    pgDb.query(sql, params as never[] | undefined);
  const baseExecutor: SqlExecutor = { query: baseQuery };
  const gatedRunner: PgRunner = {
    query: baseQuery,
    async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
      // Pause BEFORE `BEGIN` so PGlite stays free for concurrent `findSend()` reads while
      // `activeSessionLocks` is already held and `tryClaimInTx()` has NOT yet claimed a token.
      if (holdTx) {
        holdTx = false;
        txPaused();
        await new Promise<void>((resolve) => {
          releaseTx = resolve;
        });
      }
      await pgDb.query('BEGIN');
      try {
        const value = await fn(baseExecutor);
        await pgDb.query('COMMIT');
        return value;
      } catch (error) {
        await pgDb.query('ROLLBACK');
        throw error;
      }
    },
    async withAdvisoryLock<T>(_key: string, fn: () => Promise<T>) {
      return { acquired: true as const, value: await fn() };
    },
    async ping() {
      await pgDb.query('SELECT 1');
      return true;
    },
    async close() {
      await pgDb.close();
    },
  };
  await runPostgresMigrations(
    gatedRunner.transaction.bind(gatedRunner),
    schema,
    POSTGRES_MIGRATIONS,
  );
  const pgJournal = new PostgresJournalStorage(gatedRunner, postgresTables(schema), pgDir);
  await pgJournal.init();
  try {
    const sessionId = 'claude.333333333333333333333333.p1c';
    const reqId = randomUUID();
    const scope: JournalDispatchScope = {
      cwd: '/tmp/p1c',
      kind: 'message',
      delivery: { mode: 'steer', turnId: 'turn-1' },
    };

    let releaseDeliver!: () => void;
    holdTx = true;
    const first = pgJournal.dispatch(
      sessionId,
      'p1c payload',
      reqId,
      async () => {
        await new Promise<void>((resolve) => {
          releaseDeliver = resolve;
        });
        return { nativeId: sessionId, turnId: 'turn-1' };
      },
      scope,
    );
    await txPausedPromise;

    // Before tryClaimInTx returns claimToken, same-requestId re-entry MUST NOT claim sameOperation: true / inFlight: true
    await assert.rejects(
      pgJournal.dispatch(
        sessionId,
        'p1c payload',
        reqId,
        async () => ({ nativeId: sessionId }),
        scope,
      ),
      (error: unknown) => {
        assert.ok(error instanceof PierError);
        assert.equal(error.code, 'send_in_progress');
        assert.equal(isSameOperationInFlightDetails(error.details), false);
        assert.equal(error.details, undefined);
        return true;
      },
    );

    // Release tryClaimInTx so claimToken succeeds and post-claim snapshot is published -> now re-entry returns delivery_unknown + sameOperation: true, inFlight: true
    releaseTx();
    await new Promise((resolve) => setTimeout(resolve, 30));
    await assert.rejects(
      pgJournal.dispatch(
        sessionId,
        'p1c payload',
        reqId,
        async () => ({ nativeId: sessionId }),
        scope,
      ),
      (error: unknown) => {
        assert.ok(error instanceof PierError);
        assert.equal(error.code, 'delivery_unknown');
        assert.equal(isSameOperationInFlightDetails(error.details), true);
        return true;
      },
    );

    releaseDeliver();
    await first;
  } finally {
    await pgJournal.close();
    await rm(pgDir, { recursive: true, force: true });
  }

  // ---- P1-C & P1-D (SQLite): unowned historical orphan row + external lock held before settleUnowned() ----
  const sqliteDir = await mkdtemp(join(tmpdir(), 'pier-p1d-sqlite-'));
  const journalA = new SendJournal(sqliteDir);
  const journalB = new SendJournal(sqliteDir);
  const rawDb = new DatabaseSync(join(sqliteDir, 'pier.sqlite'));
  const sessionId = 'claude.444444444444444444444444.p1d';
  const lockPath = join(sqliteDir, 'locks', hashSecret(sessionId) + '.sqlite');
  let externalLock: DatabaseSync | undefined;
  try {
    const scope: JournalDispatchScope = { cwd: '/tmp/p1d', kind: 'message' };
    const orphanId = randomUUID();
    const orphanDigest = computeDispatchDigest('stale orphan', scope);
    // Seed an unowned historical submitted row (simulating crashed prior process)
    rawDb
      .prepare(
        "INSERT INTO sends(id,session,cwd,kind,digest,state,created,delivery_mode) VALUES(?,?,?,'message',?,'submitted',?,'steer')",
      )
      .run(
        orphanId,
        sessionId,
        scope.cwd,
        orphanDigest,
        new Date(Date.now() - 60_000).toISOString(),
      );

    // Simulate another process holding the session file lock BEFORE settleUnowned() runs
    externalLock = new DatabaseSync(lockPath, { timeout: 0 });
    externalLock.exec('BEGIN IMMEDIATE');

    // Instance B replays orphanId -> MUST return plain 409 delivery_unknown WITHOUT fabricating inFlight: true
    await assert.rejects(
      journalB.dispatch(
        sessionId,
        'stale orphan',
        orphanId,
        async () => ({ nativeId: sessionId }),
        scope,
      ),
      (error: unknown) => {
        assert.ok(error instanceof PierError);
        assert.equal(error.code, 'delivery_unknown');
        assert.equal(error.status, 409);
        assert.equal(
          isSameOperationInFlightDetails(error.details),
          false,
          'SQLite cross-instance orphan must NEVER guess live owner or claim inFlight: true',
        );
        return true;
      },
    );

    // P1-D (different-ID cross-instance lock contention): MUST NOT fabricate inFlight: true
    // or expose the unverified historical orphan's operationId!
    const freshOtherId = randomUUID();
    await assert.rejects(
      journalB.dispatch(
        sessionId,
        'different-id contention',
        freshOtherId,
        async () => ({ nativeId: sessionId }),
        scope,
      ),
      (error: unknown) => {
        assert.ok(error instanceof PierError);
        assert.equal(error.code, 'send_in_progress');
        assert.equal(error.status, 409);
        assert.equal(
          error.details,
          undefined,
          'SQLite cross-instance different-ID contention must NOT fabricate activeOperation/inFlight or leak orphan operationId',
        );
        return true;
      },
    );

    // Also verify P1-C on SQLite: when a fresh request hits the held lock before claimSend(),
    // contention returns plain 409 send_in_progress without fabricating activeOperation details.
    const preClaimId = randomUUID();
    await assert.rejects(
      journalA.dispatch(
        sessionId,
        'pre-claim',
        preClaimId,
        async () => ({ nativeId: sessionId }),
        scope,
      ),
      (error: unknown) => {
        assert.ok(error instanceof PierError);
        assert.equal(error.code, 'send_in_progress');
        assert.equal(isSameOperationInFlightDetails(error.details), false);
        assert.equal(error.details, undefined);
        return true;
      },
    );
  } finally {
    externalLock?.close();
    rawDb.close();
    journalA.close();
    journalB.close();
    await rm(sqliteDir, { recursive: true, force: true });
  }
});
