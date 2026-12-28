import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import {
  PierError,
  parseSendInProgressDetails,
  type Adapter,
  type NativeSession,
  type Receipt,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { fromRpc, rpcError } from '../apps/daemon/src/device-rpc.ts';
import { isTransientPreDeliveryJournalError } from '../apps/daemon/src/storage/journal-logic.ts';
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
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';

async function createSqliteJournal(dir: string): Promise<JournalStorage> {
  return asJournalStorage(new SendJournal(dir));
}

async function createPostgresJournal(dir: string, schema: string): Promise<JournalStorage> {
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
  const storage = new PostgresJournalStorage(runner, postgresTables(schema), dir);
  await storage.init();
  return storage;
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

    // Wait briefly so the DB row is committed as `submitted` and elapsedMs > 0.
    await new Promise((resolve) => setTimeout(resolve, 25));

    // 1. Same requestId re-entry -> 409 send_in_progress with sameOperation: true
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
        assert.equal(error.code, 'send_in_progress');
        assert.equal(error.status, 409);
        assert.equal(isTransientPreDeliveryJournalError(error), false);
        const parsed = parseSendInProgressDetails(error.details);
        assert.ok(parsed, `${label}: expected structured send_in_progress details`);
        assert.equal(parsed.activeOperation.sameOperation, true);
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

    // 2. Different requestId from same principal -> sameOperation: false, operationId visible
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
        assert.equal(parsed.activeOperation.operationId, firstReqId);
        assert.equal(parsed.activeOperation.deliveryMode, 'steer');
        assert.ok(typeof parsed.activeOperation.elapsedMs === 'number');
        return true;
      },
    );

    // 3. Different principal (non-admin) -> operationId redacted, summary preserved
    await assert.rejects(
      journal.dispatch(sessionId, 'bob msg', randomUUID(), async () => receipt, {
        ...baseScope,
        principalId: 'user-bob',
        isAdmin: false,
        isShareGrant: false,
      }),
      (error: unknown) => {
        assert.ok(error instanceof PierError);
        const parsed = parseSendInProgressDetails(error.details);
        assert.ok(parsed);
        assert.equal(parsed.activeOperation.sameOperation, false);
        assert.equal(parsed.activeOperation.operationId, undefined);
        assert.equal(parsed.activeOperation.deliveryMode, 'steer');
        return true;
      },
    );

    // 4. Share grant caller -> operationId redacted, summary preserved
    await assert.rejects(
      journal.dispatch(sessionId, 'share msg', randomUUID(), async () => receipt, {
        ...baseScope,
        principalId: undefined,
        isAdmin: false,
        isShareGrant: true,
      }),
      (error: unknown) => {
        assert.ok(error instanceof PierError);
        const parsed = parseSendInProgressDetails(error.details);
        assert.ok(parsed);
        assert.equal(parsed.activeOperation.sameOperation, false);
        assert.equal(parsed.activeOperation.operationId, undefined);
        assert.equal(parsed.activeOperation.deliveryMode, 'steer');
        return true;
      },
    );

    // 5. Admin caller -> operationId visible
    await assert.rejects(
      journal.dispatch(sessionId, 'admin msg', randomUUID(), async () => receipt, {
        ...baseScope,
        principalId: 'admin',
        isAdmin: true,
        isShareGrant: false,
      }),
      (error: unknown) => {
        assert.ok(error instanceof PierError);
        const parsed = parseSendInProgressDetails(error.details);
        assert.ok(parsed);
        assert.equal(parsed.activeOperation.sameOperation, false);
        assert.equal(parsed.activeOperation.operationId, firstReqId);
        return true;
      },
    );

    // 6. Release in-flight send -> operation converges to completed, replay returns cached receipt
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

test('SQLite and PGlite journals emit structured 409 send_in_progress details with privacy boundary and clean completion reconciliation', async () => {
  await runDualBackendSuite('sqlite', createSqliteJournal);
  await runDualBackendSuite('pglite', (dir) =>
    createPostgresJournal(dir, 'pier_sip_' + randomUUID().slice(0, 8)),
  );
});

test('Federated RPC preserves structured send_in_progress details across rpcError -> fromRpc', () => {
  const original = new PierError(
    'send_in_progress',
    '这条消息正在等待引擎接收，请勿重复发送',
    409,
    undefined,
    {
      activeOperation: {
        operationId: '0de6797d',
        sameOperation: true,
        kind: 'message',
        deliveryMode: 'steer',
        startedAt: '2026-12-28T14:43:00.000Z',
        elapsedMs: 132_500,
      },
    },
  );
  const wire = rpcError(original);
  assert.throws(
    () => fromRpc(wire),
    (error: unknown) => {
      assert.ok(error instanceof PierError);
      assert.equal(error.code, 'send_in_progress');
      assert.equal(error.status, 409);
      const parsed = parseSendInProgressDetails(error.details);
      assert.ok(parsed);
      assert.equal(parsed.activeOperation.sameOperation, true);
      assert.equal(parsed.activeOperation.operationId, '0de6797d');
      assert.equal(parsed.activeOperation.deliveryMode, 'steer');
      assert.equal(parsed.activeOperation.elapsedMs, 132_500);
      return true;
    },
  );
});

test('HTTP POST /api/sessions/:id/messages: same-requestId steer does not auto-queue, other steer gets 409 details, and explicit queue bypasses journal lock', async (t) => {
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

  // Same requestId re-entry returns 409 send_in_progress with sameOperation: true
  await assert.rejects(
    client.send(sessionId, 'oge', req1, {
      delivery: { mode: 'steer', turnId: 'turn-live-1' },
    }),
    (error: unknown) => {
      assert.ok(error instanceof PierClientError);
      assert.equal(error.code, 'send_in_progress');
      assert.equal(error.status, 409);
      const parsed = parseSendInProgressDetails(error.details);
      assert.equal(parsed?.activeOperation.sameOperation, true);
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
