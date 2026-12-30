import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import {
  PierError,
  type Adapter,
  type NativeChange,
  type NativeSession,
  type PierEvent,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { createPostgresHubStorage } from '../packages/hub/src/index.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { NativeObserver } from '../apps/daemon/src/observer.ts';
import { PendingBackfillScheduler, raceWithTimeout } from '../apps/daemon/src/observer-backfill.ts';
import type { EventStorage } from '../apps/daemon/src/storage/event-types.ts';
import { asEventStorage } from '../apps/daemon/src/storage/sqlite.ts';

function silentLog() {
  return {
    debug() {},
    info() {},
    warn() {},
    error() {},
    fatal() {},
    trace() {},
    child() {
      return this;
    },
  } as unknown as ConstructorParameters<typeof NativeObserver>[2];
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  message: string,
  timeoutMs = 5_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(15);
  }
  assert.ok(await predicate(), message);
}

async function startEmbeddedPostgres() {
  const db = new PGlite();
  await db.waitReady;
  const server = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0, maxConnections: 16 });
  await server.start();
  const [host, portRaw] = server.getServerConn().split(':');
  return {
    connectionString: `postgres://postgres@${host}:${Number(portRaw)}/postgres`,
    async close() {
      await server.stop();
      await db.close();
    },
  };
}

test('PendingBackfillScheduler sorts unsorted pending IDs deterministically and backs off failures without starving healthy sessions', () => {
  const scheduler = new PendingBackfillScheduler();
  const unsorted = ['s-09', 's-02', 's-05', 's-01', 's-07'];

  // First pass selects strictly sorted order.
  const pass1 = scheduler.select(unsorted, new Set(), 1_000);
  assert.deepEqual(pass1.eligible, ['s-01', 's-02', 's-05', 's-07', 's-09']);
  assert.equal(pass1.nextRetryAt, undefined);

  // Process s-01 (fail) and s-02 (succeed), advancing cursor to s-02.
  scheduler.advanceCursor('s-01');
  const retry1 = scheduler.recordFailure('s-01', 1_000);
  assert.equal(retry1, 6_000);
  scheduler.advanceCursor('s-02');
  scheduler.recordSuccess('s-02');

  // Next pass picks up right after s-02 and skips backed-off s-01 even when input order changes.
  const pass2 = scheduler.select(['s-01', 's-09', 's-07', 's-05'], new Set(), 2_000);
  assert.deepEqual(pass2.eligible, ['s-05', 's-07', 's-09']);
  assert.equal(pass2.nextRetryAt, 6_000);

  // Live hint clears failure backoff immediately and wraps cleanly after cursor s-09.
  scheduler.advanceCursor('s-09');
  scheduler.clearFailure('s-01');
  const pass3 = scheduler.select(['s-09', 's-01', 's-05'], new Set(), 2_500);
  assert.deepEqual(pass3.eligible, ['s-01', 's-05', 's-09']);
  assert.equal(pass3.nextRetryAt, undefined);
});

test('raceWithTimeout rejects at deadline and routes late rejection to onLateError without unhandledRejection', async (t) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  const lateErrors: unknown[] = [];
  let rejectWork!: (err: Error) => void;
  const hung = new Promise<string>((_res, rej) => {
    rejectWork = rej;
  });

  await assert.rejects(
    raceWithTimeout(
      hung,
      20,
      () => new PierError('observe_timeout', 'timeout', 504),
      (err) => lateErrors.push(err),
    ),
    (error: unknown) => error instanceof PierError && error.code === 'observe_timeout',
  );

  rejectWork(new Error('late-failure-after-timeout'));
  await delay(30);

  assert.equal(unhandled.length, 0, 'late rejection must never become unhandledRejection');
  assert.equal(lateErrors.length, 1);
  assert.equal((lateErrors[0] as Error).message, 'late-failure-after-timeout');
});

for (const engine of ['sqlite', 'postgres'] as const) {
  test(`P0-1 (${engine}): live turn.completed flushes rapidly despite 40 slow pending historical sessions, and backlog drains fairly`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), `pier-p0-backfill-${engine}-`));
    t.after(() => rm(dir, { recursive: true, force: true }));

    let store: EventStorage;
    if (engine === 'sqlite') {
      const raw = new EventStore(dir);
      t.after(() => raw.close());
      store = asEventStorage(raw);
    } else {
      const pgDir = join(dir, 'pg-state');
      await mkdir(pgDir, { recursive: true, mode: 0o700 });
      const pg = await startEmbeddedPostgres();
      const storage = createPostgresHubStorage({
        stateDir: pgDir,
        connectionString: pg.connectionString,
        max: 4,
      });
      t.after(async () => {
        await storage.close();
        await pg.close();
      });
      await storage.init();
      store = storage.events;
    }

    const totalBacklog = 40;
    const backlogSessions: NativeSession[] = Array.from({ length: totalBacklog }, (_, idx) => ({
      nativeId: `hist-${String(idx).padStart(3, '0')}`,
      title: `Historical ${idx}`,
      cwd: '/repo/work',
      updatedAt: '2026-12-30T00:00:00.000Z',
      activity: { state: 'idle' },
    }));
    const liveSession: NativeSession = {
      nativeId: 'live-hot-001',
      title: 'Live Hot Session',
      cwd: '/repo/work',
      updatedAt: '2026-12-30T00:01:00.000Z',
      activity: { state: 'idle' },
    };

    const allSessions = new Map<string, NativeSession>([
      [liveSession.nativeId, liveSession],
      ...backlogSessions.map((s) => [s.nativeId, s] as const),
    ]);

    let emitChange: ((change: NativeChange) => void) | undefined;
    const readIds: string[] = [];

    const adapter: Adapter = {
      agent: 'codex',
      async list() {
        return [liveSession, ...backlogSessions];
      },
      async lookup(nativeId: string) {
        const found = allSessions.get(nativeId);
        if (!found) throw new PierError('session_not_found', 'missing', 404);
        return found;
      },
      async read(nativeId: string) {
        readIds.push(nativeId);
        // Simulate heavy disk read on historical sessions (60ms each = 2.4s if unbounded).
        if (nativeId.startsWith('hist-')) {
          await delay(60);
        }
        const session = allSessions.get(nativeId) ?? liveSession;
        return {
          session,
          access: { mode: 'reply' as const },
          messages: [
            { id: `${nativeId}/u1`, turnId: 'turn-1', role: 'user', text: 'hello' },
            { id: `${nativeId}/a1`, turnId: 'turn-1', role: 'assistant', text: 'done' },
          ],
          turns: [{ id: 'turn-1', status: 'completed' as const }],
        };
      },
      async send(nativeId: string) {
        return { nativeId };
      },
      async observe(onChange) {
        emitChange = onChange;
        return () => {
          emitChange = undefined;
        };
      },
    };

    const service = new PierService([{ source: `/codex-backfill-${engine}`, adapter }], () => true);
    t.after(() => service.close());

    const publishedEvents: PierEvent[] = [];
    const unsubscribe = store.subscribe((row) => publishedEvents.push(row.event));
    t.after(unsubscribe);

    const observer = new NativeObserver(store, service, silentLog(), 60_000, {
      maxPendingPerPass: 4,
      maxPendingBudgetMs: 120,
      backfillYieldMs: 25,
    });
    t.after(() => observer.close());

    observer.start();

    const prefix = service.runtimeRoots()[0]!.sourcePrefix;
    const liveSessionId = `${prefix}.${liveSession.nativeId}`;
    // Wait for initial cold-start catalog baseline to publish, then enqueue 40 historical sessions
    // into pending backfill (mirrors live production observed.pending / history_work backlog).
    await waitUntil(
      () => store.known(liveSessionId),
      'expected initial catalog publish to register sessions',
    );
    await Promise.all(
      backlogSessions.map((session) =>
        store.queueHistory(`${prefix}.${session.nativeId}`, 'turn-1'),
      ),
    );
    observer.wake();

    // Wait until bounded backfill begins chewing through hist-*.
    await waitUntil(
      () => readIds.some((id) => id.startsWith('hist-')),
      'expected observer to start bounded backfill on historical sessions',
    );

    const emittedAt = Date.now();
    assert.ok(emitChange, 'observer must attach adapter.observe listener');
    emitChange({
      nativeId: liveSession.nativeId,
      scope: 'messages',
      transition: { type: 'turn.completed', turnId: 'turn-live-99' },
      changedTurn: 'turn-live-99',
    });

    // Live turn.completed MUST flush out of native_queue into published events well before the
    // remaining ~35 historical sessions finish!
    await waitUntil(
      () =>
        publishedEvents.some(
          (event) =>
            event.type === 'turn.completed' &&
            event.sessionId === liveSessionId &&
            event.turnId === 'turn-live-99',
        ),
      'live turn.completed must flush rapidly without waiting for full backlog',
    );

    const flushLatencyMs = Date.now() - emittedAt;
    assert.ok(
      flushLatencyMs < 1_000,
      `expected live turn.completed to flush well under 1s while backlog remained, got ${flushLatencyMs}ms`,
    );

    // Confirm remaining historical backlog continues draining cleanly to zero pending.
    await waitUntil(
      async () => (await store.pending()).length === 0,
      'backlog should drain',
      8_000,
    );
  });
}

test('P0-1: hung or permanently failing sessions back off/timeout and never block healthy sessions or live events', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-p0-backfill-timeout-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const raw = new EventStore(dir);
  t.after(() => raw.close());
  const store = asEventStorage(raw);

  const sessions: NativeSession[] = [
    {
      nativeId: 'aaa-hung',
      title: 'Hung Session',
      cwd: '/repo/work',
      updatedAt: '2026-12-30T00:00:00.000Z',
      activity: { state: 'idle' },
    },
    {
      nativeId: 'bbb-failing',
      title: 'Failing Session',
      cwd: '/repo/work',
      updatedAt: '2026-12-30T00:00:00.000Z',
      activity: { state: 'idle' },
    },
    {
      nativeId: 'ccc-healthy',
      title: 'Healthy Session',
      cwd: '/repo/work',
      updatedAt: '2026-12-30T00:00:00.000Z',
      activity: { state: 'idle' },
    },
  ];

  const counts = new Map<string, number>();
  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return sessions;
    },
    async lookup(nativeId: string) {
      const found = sessions.find((s) => s.nativeId === nativeId);
      if (!found) throw new PierError('session_not_found', 'missing', 404);
      return found;
    },
    async read(nativeId: string) {
      counts.set(nativeId, (counts.get(nativeId) ?? 0) + 1);
      if (nativeId === 'aaa-hung') {
        return new Promise(() => {});
      }
      if (nativeId === 'bbb-failing') {
        throw new PierError('session_not_found', 'missing', 404);
      }
      return {
        session: sessions[2]!,
        access: { mode: 'reply' as const },
        messages: [{ id: 'ccc/u1', turnId: 'turn-1', role: 'user', text: 'ok' }],
        turns: [{ id: 'turn-1', status: 'completed' as const }],
      };
    },
    async send(nativeId: string) {
      return { nativeId };
    },
  };

  const service = new PierService([{ source: '/codex-timeout', adapter }], () => true);
  t.after(() => service.close());

  const observer = new NativeObserver(store, service, silentLog(), 60_000, {
    maxPendingPerPass: 2,
    maxPendingBudgetMs: 1_000,
    collectSessionTimeoutMs: 60,
    backfillYieldMs: 25,
  });
  t.after(() => observer.close());

  observer.start();

  const prefix = service.runtimeRoots()[0]!.sourcePrefix;
  const healthyId = `${prefix}.ccc-healthy`;
  await waitUntil(
    () => store.known(healthyId),
    'expected initial catalog publish to register sessions',
  );
  // Simulate updated sessions becoming pending via catalog updatedAt advance + history_work.
  for (const session of sessions) {
    session.updatedAt = '2026-12-30T00:05:00.000Z';
  }
  await store.requestCatalog();
  observer.wake();

  // Healthy session behind hung + failing sessions MUST still be observed and cleared from pending!
  await waitUntil(async () => {
    const pending = await store.pending();
    return !pending.includes(healthyId) && (counts.get('ccc-healthy') ?? 0) >= 1;
  }, 'healthy session behind hung/failing sessions must be collected');

  // Wait briefly and confirm hung/failing sessions are backed off instead of hot-looping.
  await delay(200);
  assert.equal(counts.get('aaa-hung'), 1, 'timed-out session must enter 5s backoff');
  assert.equal(counts.get('bbb-failing'), 1, 'failing session must enter 5s backoff');
});
