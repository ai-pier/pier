import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import {
  PierError,
  formatMentionEnvelope,
  formatPeerMessageEnvelope,
  sessionQueueLimits,
  stripQueuedMessagePreview,
  type Adapter,
  type NativeSession,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  computeQueueRequestDigest,
  type SessionQueueStore,
  type StoredQueuedMessagePayload,
} from '../apps/daemon/src/session-queue-types.ts';
import { PostgresSessionQueueStore } from '../apps/daemon/src/storage/postgres-session-queue.ts';
import {
  POSTGRES_MIGRATIONS,
  postgresTables,
  runPostgresMigrations,
} from '../apps/daemon/src/storage/postgres-schema.ts';
import type { PgRunner } from '../apps/daemon/src/storage/postgres.ts';
import type { SqlExecutor } from '../apps/daemon/src/storage/types.ts';

function makePayload(
  text: string,
  overrides: Partial<StoredQueuedMessagePayload> = {},
): StoredQueuedMessagePayload {
  const settings = overrides.settings;
  const fromSessionId = overrides.fromSessionId;
  const replyMode = overrides.replyMode;
  const actor = overrides.actor;
  return {
    text,
    isHumanSend: true,
    sender: { kind: 'user' },
    digest: computeQueueRequestDigest({ text, settings, fromSessionId, replyMode, actor }),
    ...overrides,
  };
}

async function createPgliteQueueStore(schema: string): Promise<{
  store: SessionQueueStore;
  close: () => Promise<void>;
}> {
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
  const store = new PostgresSessionQueueStore(runner, postgresTables(schema));
  return {
    store,
    close: async () => db.close(),
  };
}

async function runSymmetricQueueStoreSuite(
  label: string,
  factory: () => Promise<{ store: SessionQueueStore; close: () => Promise<void> }>,
) {
  const { store, close } = await factory();
  try {
    const sid = 'claude.aaaaaaaaaaaaaaaaaaaaaaaa.session-1';
    const otherSid = 'claude.aaaaaaaaaaaaaaaaaaaaaaaa.session-2';

    // 1. FIFO enqueue + per-session isolation
    const req1 = randomUUID();
    const req2 = randomUUID();
    const reqOther = randomUUID();
    const first = await store.enqueue({
      sessionId: sid,
      requestId: req1,
      payload: makePayload('第一条消息', { sender: { kind: 'user', label: 'Alice' } }),
    });
    assert.equal(first.deduplicated, false);
    assert.equal(first.position, 1);
    assert.equal(first.row.seq, 1);

    const second = await store.enqueue({
      sessionId: sid,
      requestId: req2,
      payload: makePayload('第二条消息', {
        sender: { kind: 'agent', sessionId: otherSid, label: 'Coordinator' },
      }),
    });
    assert.equal(second.deduplicated, false);
    assert.equal(second.position, 2);
    assert.equal(second.row.seq, 2);

    const other = await store.enqueue({
      sessionId: otherSid,
      requestId: reqOther,
      payload: makePayload('其他会话消息'),
    });
    assert.equal(other.position, 1);
    assert.equal(other.row.seq, 1);

    // 2. requestId idempotency & conflict detection
    const replay = await store.enqueue({
      sessionId: sid,
      requestId: req1,
      payload: makePayload('第一条消息', { sender: { kind: 'user', label: 'Alice' } }),
    });
    assert.equal(replay.deduplicated, true);
    assert.equal(replay.row.id, first.row.id);
    assert.equal(replay.position, 1);

    await assert.rejects(
      store.enqueue({
        sessionId: sid,
        requestId: req1,
        payload: makePayload('篡改后的内容'),
      }),
      (err: unknown) =>
        err instanceof PierError && err.code === 'request_conflict' && err.status === 409,
    );
    await assert.rejects(
      store.enqueue({
        sessionId: otherSid,
        requestId: req1,
        payload: makePayload('第一条消息'),
      }),
      (err: unknown) =>
        err instanceof PierError && err.code === 'request_conflict' && err.status === 409,
    );

    // 3. Atomic claimNext serializes per session; cancel rejects dispatching items
    const claimed1 = await store.claimNext(sid);
    assert.equal(claimed1?.id, first.row.id);
    assert.equal(claimed1?.status, 'dispatching');
    assert.equal(
      await store.claimNext(sid),
      undefined,
      `${label}: must not claim 2nd while dispatching`,
    );
    assert.equal(await store.cancel(sid, first.row.id), 'already_dispatching');

    // Requeue preserves FIFO head order (seq stays 1)
    assert.equal(await store.requeue(first.row.id), true);
    const activeAfterRequeue = await store.listActive(sid);
    assert.deepEqual(
      activeAfterRequeue.map((r) => [r.id, r.seq, r.status]),
      [
        [first.row.id, 1, 'queued'],
        [second.row.id, 2, 'queued'],
      ],
    );

    // Cancel second item cleanly, verify replay rejects with queue_cancelled
    assert.equal(await store.cancel(sid, second.row.id), 'cancelled');
    assert.equal(await store.cancel(sid, second.row.id), 'already_settled');
    assert.equal(await store.cancel(sid, 'q_nonexistent'), 'not_found');
    await assert.rejects(
      store.enqueue({
        sessionId: sid,
        requestId: req2,
        payload: makePayload('第二条消息', {
          sender: { kind: 'agent', sessionId: otherSid, label: 'Coordinator' },
        }),
      }),
      (err: unknown) =>
        err instanceof PierError && err.code === 'queue_cancelled' && err.status === 409,
    );

    // Claim and mark delivered
    const claimedAgain = await store.claimNext(sid);
    assert.equal(claimedAgain?.id, first.row.id);
    assert.equal(await store.markDelivered(first.row.id), true);
    assert.equal(await store.hasActive(sid), false);

    // 4. Per-session queue capacity limit (maxPerSession = 20)
    const ids: string[] = [];
    for (let i = 0; i < sessionQueueLimits.maxPerSession; i++) {
      const res = await store.enqueue({
        sessionId: sid,
        requestId: randomUUID(),
        payload: makePayload(`queued-${i}`),
      });
      ids.push(res.row.id);
      assert.equal(res.position, i + 1);
    }
    await assert.rejects(
      store.enqueue({
        sessionId: sid,
        requestId: randomUUID(),
        payload: makePayload('overflow-item'),
      }),
      (err: unknown) => err instanceof PierError && err.code === 'queue_full' && err.status === 429,
    );

    // Cancelling one item frees a slot
    assert.equal(await store.cancel(sid, ids[0]!), 'cancelled');
    const afterFree = await store.enqueue({
      sessionId: sid,
      requestId: randomUUID(),
      payload: makePayload('after-cancel-slot'),
    });
    assert.equal(afterFree.position, sessionQueueLimits.maxPerSession);

    // 5. Payload size limit rejected cleanly
    await assert.rejects(
      store.enqueue({
        sessionId: otherSid,
        requestId: randomUUID(),
        payload: makePayload('x'.repeat(sessionQueueLimits.maxTextPayloadBytes + 1024)),
      }),
      (err: unknown) =>
        err instanceof PierError && err.code === 'queue_payload_too_large' && err.status === 413,
    );

    // 6. Prune history removes settled rows without touching active rows
    const pruned = await store.pruneHistory(0);
    assert.ok(pruned >= 2, `${label}: expected settled rows to be pruned, got ${pruned}`);
    assert.equal(await store.hasActive(sid), true);

    // 7. Atomic claimById and prioritize semantics (SQLite & PostgreSQL parity)
    const pSid = 'claude.aaaaaaaaaaaaaaaaaaaaaaaa.session-prio';
    const p1 = await store.enqueue({
      sessionId: pSid,
      requestId: randomUUID(),
      payload: makePayload('prio-1'),
    });
    const p2 = await store.enqueue({
      sessionId: pSid,
      requestId: randomUUID(),
      payload: makePayload('prio-2'),
    });
    const p3 = await store.enqueue({
      sessionId: pSid,
      requestId: randomUUID(),
      payload: makePayload('prio-3'),
    });

    // claimById directly claims #2 out-of-order with persisted activeRequestId and blocks concurrent claims
    const steerOpId = randomUUID();
    const claim2 = await store.claimById(pSid, p2.row.id, steerOpId);
    assert.equal(claim2.outcome, 'claimed');
    assert.equal(claim2.row.id, p2.row.id);
    assert.equal(claim2.row.status, 'dispatching');
    assert.equal(claim2.row.payload.activeRequestId, steerOpId);
    assert.equal((await store.findById(pSid, p2.row.id))?.payload.activeRequestId, steerOpId);
    // setActiveRequestId updates/clears persisted activeRequestId while dispatching
    assert.equal(await store.setActiveRequestId(p2.row.id, undefined), true);
    assert.equal((await store.findById(pSid, p2.row.id))?.payload.activeRequestId, undefined);
    // requeue clears activeRequestId cleanly
    assert.equal(await store.setActiveRequestId(p2.row.id, steerOpId), true);
    assert.equal(await store.requeue(p2.row.id), true);
    assert.equal((await store.findById(pSid, p2.row.id))?.payload.activeRequestId, undefined);
    // re-claim #2 for remaining assertions
    const reClaim2 = await store.claimById(pSid, p2.row.id, steerOpId);
    assert.equal(reClaim2.outcome, 'claimed');
    assert.deepEqual(await store.claimById(pSid, p2.row.id), { outcome: 'already_dispatching' });
    assert.deepEqual(await store.claimById(pSid, p1.row.id), { outcome: 'session_dispatching' });
    assert.deepEqual(await store.claimById(pSid, 'q_missing'), { outcome: 'not_found' });
    assert.equal(await store.prioritize(pSid, p2.row.id), 'already_dispatching');
    assert.equal(await store.markDelivered(p2.row.id), true);
    assert.deepEqual(await store.claimById(pSid, p2.row.id), { outcome: 'already_settled' });
    assert.equal(await store.prioritize(pSid, p2.row.id), 'already_settled');
    assert.equal(await store.prioritize(pSid, 'q_missing'), 'not_found');

    // prioritize moves #3 ahead of #1 and persists head order across enqueue & claimNext
    assert.equal(await store.prioritize(pSid, p3.row.id), 'prioritized');
    const p4 = await store.enqueue({
      sessionId: pSid,
      requestId: randomUUID(),
      payload: makePayload('prio-4'),
    });
    const ordered = await store.listActive(pSid);
    assert.deepEqual(
      ordered.map((r) => r.id),
      [p3.row.id, p1.row.id, p4.row.id],
      `${label}: prioritized item must stay strictly at head`,
    );
    // Repeated prioritize on already-head item keeps order intact
    assert.equal(await store.prioritize(pSid, p3.row.id), 'prioritized');
    const claimedHead = await store.claimNext(pSid);
    assert.equal(claimedHead?.id, p3.row.id);
    assert.equal(await store.markDelivered(p3.row.id), true);
  } finally {
    await close();
  }
}

test('stripQueuedMessagePreview strips peer, mention, generic events, and trailing pointer envelopes', () => {
  const peer = formatPeerMessageEnvelope('请帮我核对队列单测', {
    fromSessionId: 'codex.111111111111111111111111.lead',
    fromTitle: '主控会话',
    fromAgent: 'codex',
    replyMode: 'send-back',
  });
  const withMention = formatMentionEnvelope(peer, [
    { sessionId: 'claude.222222222222222222222222.child', title: '子会话', hasSummary: false },
  ]);
  const withPointer = `${withMention}\n\n<pier-context>\nscope=demo | role=member\n</pier-context>`;
  const parsed = stripQueuedMessagePreview(withPointer);
  assert.equal(parsed.text, '请帮我核对队列单测');
  assert.equal(parsed.mentionCount, 1);

  const withLeadingEvents =
    '<pier-workflow-events>\n[update] 子任务已完成\n</pier-workflow-events>\n\n继续下一阶段验证';
  assert.equal(stripQueuedMessagePreview(withLeadingEvents).text, '继续下一阶段验证');

  const eventsOnly = '<pier-workflow-events>\nid=abc\n子任务构建全部通过\n</pier-workflow-events>';
  assert.equal(stripQueuedMessagePreview(eventsOnly).text, '子任务构建全部通过');
});

test('SQLite and PostgreSQL SessionQueueStore share identical FIFO, idempotency, limit, and cancel semantics', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-queue-store-'));
  try {
    await runSymmetricQueueStoreSuite('sqlite', async () => {
      const journal = new SendJournal(join(dir, 'sqlite'));
      return {
        store: journal.sessionQueue,
        close: async () => journal.close(),
      };
    });
    await runSymmetricQueueStoreSuite('postgres', () => createPgliteQueueStore('pier_queue_test'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('restart recovery reconciles leftover dispatching rows safely without duplicate sends', async (t) => {
  const dir2 = await mkdtemp(join(tmpdir(), 'pier-queue-recover3-'));
  t.after(async () => {
    await rm(dir2, { recursive: true, force: true });
  });

  // Boot #1: seed three leftover `dispatching` rows across distinct sessions
  // simulating a crash mid-dispatch:
  // (a) completed in sends -> must mark delivered, NEVER resend
  // (b) unknown in sends -> must mark failed(delivery_unknown), NEVER resend
  // (c) absent from sends -> crashed before journal claim -> safe to requeue and deliver
  const sentByNative = new Map<string, string[]>();
  const makeMultiAdapter = (): Adapter => ({
    agent: 'claude',
    async list(): Promise<NativeSession[]> {
      return ['s-completed', 's-unknown', 's-unclaimed'].map((nid) => ({
        nativeId: nid,
        title: nid,
        cwd: dir2,
        updatedAt: '2026-12-24T12:00:00.000Z',
        activity: { state: 'idle' as const },
      }));
    },
    async lookup(nid: string): Promise<NativeSession> {
      return {
        nativeId: nid,
        title: nid,
        cwd: dir2,
        updatedAt: '2026-12-24T12:00:00.000Z',
        activity: { state: 'idle' as const },
      };
    },
    async read(nid: string) {
      return {
        session: {
          nativeId: nid,
          title: nid,
          cwd: dir2,
          updatedAt: '2026-12-24T12:00:00.000Z',
          activity: { state: 'idle' as const },
        },
        messages: [],
        access: { mode: 'reply' as const },
      };
    },
    async send(nid: string, text: string) {
      const list = sentByNative.get(nid) ?? [];
      list.push(text);
      sentByNative.set(nid, list);
      return { nativeId: nid, turnId: `t-${list.length}` };
    },
  });

  const svcA = new PierService([{ adapter: makeMultiAdapter(), source: 'multi' }], () => true);
  const listed = (await svcA.list()).sessions;
  const sidCompleted = listed.find((s) => s.nativeId === 's-completed')!.id;
  const sidUnknown = listed.find((s) => s.nativeId === 's-unknown')!.id;
  const sidUnclaimed = listed.find((s) => s.nativeId === 's-unclaimed')!.id;

  const stateDir = join(dir2, 'state');
  const jSeed = new SendJournal(stateDir);
  const rComp = randomUUID();
  const rUnk = randomUUID();
  const rUnc = randomUUID();

  await jSeed.dispatch(
    sidCompleted,
    'done-before-crash',
    rComp,
    async () => ({ nativeId: 's-completed', turnId: 'old-turn' }),
    { cwd: dir2, kind: 'message' },
  );
  await assert.rejects(
    jSeed.dispatch(
      sidUnknown,
      'uncertain-before-crash',
      rUnk,
      async () => {
        throw new Error('boom');
      },
      { cwd: dir2, kind: 'message' },
    ),
    { code: 'delivery_unknown' },
  );

  await jSeed.sessionQueue.enqueue({
    sessionId: sidCompleted,
    requestId: rComp,
    payload: makePayload('done-before-crash'),
  });
  await jSeed.sessionQueue.claimNext(sidCompleted);

  await jSeed.sessionQueue.enqueue({
    sessionId: sidUnknown,
    requestId: rUnk,
    payload: makePayload('uncertain-before-crash'),
  });
  await jSeed.sessionQueue.claimNext(sidUnknown);

  await jSeed.sessionQueue.enqueue({
    sessionId: sidUnclaimed,
    requestId: rUnc,
    payload: makePayload('safe-to-requeue-and-deliver'),
  });
  await jSeed.sessionQueue.claimNext(sidUnclaimed);
  jSeed.close();

  // Fresh daemon instance boots from the persisted stateDir
  const jFresh = new SendJournal(stateDir);
  const svcFresh = new PierService([{ adapter: makeMultiAdapter(), source: 'multi' }], () => true);
  const server = buildServer({ service: svcFresh, journal: jFresh });
  t.after(async () => {
    await server.close();
  });
  await server.ready();

  // Wait for the recovered unclaimed item to auto-drain on the idle session
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if ((sentByNative.get('s-unclaimed')?.length ?? 0) >= 1) break;
    await new Promise((r) => setTimeout(r, 30));
  }

  assert.equal((await jFresh.sessionQueue.findByRequestId(rComp))?.status, 'delivered');
  assert.equal((await jFresh.sessionQueue.findByRequestId(rUnk))?.status, 'failed');
  assert.equal((await jFresh.sessionQueue.findByRequestId(rUnk))?.errorCode, 'delivery_unknown');
  assert.equal((await jFresh.sessionQueue.findByRequestId(rUnc))?.status, 'delivered');

  assert.deepEqual(sentByNative.get('s-completed') ?? [], [], 'must never resend completed row');
  assert.deepEqual(
    sentByNative.get('s-unknown') ?? [],
    [],
    'must never blindly resend unknown row',
  );
  assert.deepEqual(sentByNative.get('s-unclaimed'), ['safe-to-requeue-and-deliver']);
});
