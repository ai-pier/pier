import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PierError, type Adapter, type NativeSession, type Session } from '@ai-pier/core';
import { PierService } from '@ai-pier/core/service';
import { EventStore } from '../src/event-store.ts';
import {
  DETERMINISTIC_BACKFILL_BACKOFF_MS,
  TRANSIENT_BACKFILL_BACKOFF_MS,
  nextBackfillDelayMs,
  shouldWarnLongFailingBackfill,
} from '../src/observation-budget/backfill-failure-policy.ts';
import { TieredPendingBackfill } from '../src/observation-budget/tiered-backfill.ts';
import { NativeObserver } from '../src/observer.ts';
import { resolveWave8EventBridge } from '../src/storage/observation/pending-tiers.ts';
import { asEventStorage } from '../src/storage/sqlite.ts';

test('deterministic backfill failures escalate to multi-hour backoff and rate-limit repeated warnings', () => {
  assert.equal(nextBackfillDelayMs(1, 'source_unavailable'), DETERMINISTIC_BACKFILL_BACKOFF_MS[0]);
  assert.equal(
    nextBackfillDelayMs(6, 'source_unavailable'),
    DETERMINISTIC_BACKFILL_BACKOFF_MS.at(-1),
  );
  assert.equal(
    nextBackfillDelayMs(6, 'ipc_frame_too_large'),
    DETERMINISTIC_BACKFILL_BACKOFF_MS.at(-1),
  );
  assert.equal(
    nextBackfillDelayMs(6, 'session_not_found'),
    DETERMINISTIC_BACKFILL_BACKOFF_MS.at(-1),
  );
  assert.ok(
    nextBackfillDelayMs(6, 'source_unavailable') > nextBackfillDelayMs(6, 'observe_timeout'),
    'deterministic failures must back off significantly longer than transient timeouts',
  );
  assert.equal(nextBackfillDelayMs(6, 'observe_timeout'), TRANSIENT_BACKFILL_BACKOFF_MS.at(-1));

  // Sparse warning emission: attempts 3, 4, 6, 8, 16 (and on code change), never every single retry.
  const warnedAttempts: number[] = [];
  for (let attempt = 1; attempt <= 20; attempt += 1) {
    if (shouldWarnLongFailingBackfill(attempt, 'source_unavailable', 'source_unavailable')) {
      warnedAttempts.push(attempt);
    }
  }
  assert.deepEqual(warnedAttempts, [3, 4, 6, 8, 16]);
  assert.equal(
    shouldWarnLongFailingBackfill(5, 'source_unavailable', 'session_not_found'),
    true,
    'changing failure code must surface immediately',
  );
});

test('TieredPendingBackfill resets backoff immediately when pending_generation mutates and propagates failure code', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-backfill-policy-'));
  const store = new EventStore(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const brokenId = 'claude.local.broken-1';
  const healthyId = 'claude.local.healthy-1';
  const brokenSession: Session = {
    id: brokenId,
    nativeId: 'broken-1',
    agent: 'claude',
    title: 'Corrupt Session',
    cwd: '/workspace/demo',
    updatedAt: '2027-01-01T10:00:00.000Z',
    activity: { state: 'idle' },
  };
  const healthySession: Session = {
    id: healthyId,
    nativeId: 'healthy-1',
    agent: 'claude',
    title: 'Healthy Session',
    cwd: '/workspace/demo',
    updatedAt: '2027-01-01T10:00:01.000Z',
    activity: { state: 'idle' },
  };

  store.catalog(
    {
      sessions: [brokenSession, healthySession],
      issues: [],
    },
    () => true,
    ['claude'],
    { mode: 'reconcile', request: 1 },
  );
  // Queue explicit backfill work on both sessions so TieredPendingBackfill exercises them.
  store.queueHistory(brokenId, 'turn-1');
  store.queueHistory(healthyId, 'turn-1');

  const bridge = resolveWave8EventBridge(asEventStorage(store));
  assert.ok(bridge);
  const tiered = new TieredPendingBackfill();
  const warnings: Array<{
    sessionId: string;
    attempts: number;
    code: string;
    nextRetryMs: number;
  }> = [];

  // Pass 1: broken fails deterministically with source_unavailable, healthy succeeds.
  const pass1 = await tiered.runPass({
    bridge,
    excluded: new Set(),
    maxPerPass: 4,
    maxBudgetMs: 1_000,
    isClosed: () => false,
    hasUrgentWork: () => false,
    isRemote: () => false,
    collectOne: async (id) => {
      if (id === brokenId) return { ok: false, code: 'source_unavailable' };
      store.detail(
        {
          session: healthySession,
          access: { mode: 'reply' },
          acceptsImages: false,
          messages: [],
        },
        undefined,
        store.historyWork(id),
      );
      return { ok: true };
    },
    flushNativeIfPending: async () => {},
    onLongFailing: (sessionId, attempts, detail) =>
      warnings.push({ sessionId, attempts, ...detail }),
  });
  assert.equal(pass1.hasRemaining, false);
  assert.ok(
    pass1.nextRetryAt && pass1.nextRetryAt >= Date.now() + 10_000,
    'deterministic source_unavailable starts at 15s backoff',
  );

  // Pass 2 immediately after: broken is skipped because generation did not change.
  const attemptsPass2: string[] = [];
  await tiered.runPass({
    bridge,
    excluded: new Set(),
    maxPerPass: 4,
    maxBudgetMs: 1_000,
    isClosed: () => false,
    hasUrgentWork: () => false,
    isRemote: () => false,
    collectOne: async (id) => {
      attemptsPass2.push(id);
      return { ok: false, code: 'source_unavailable' };
    },
    flushNativeIfPending: async () => {},
  });
  assert.deepEqual(attemptsPass2, []);

  // Mutate pending_generation via queueHistory -> next pass MUST bypass backoff and retry immediately!
  store.queueHistory(brokenId, 'turn-repaired');
  const attemptsPass3: string[] = [];
  await tiered.runPass({
    bridge,
    excluded: new Set(),
    maxPerPass: 4,
    maxBudgetMs: 1_000,
    isClosed: () => false,
    hasUrgentWork: () => false,
    isRemote: () => false,
    collectOne: async (id) => {
      attemptsPass3.push(id);
      return { ok: true };
    },
    flushNativeIfPending: async () => {},
  });
  assert.deepEqual(attemptsPass3, [brokenId]);

  // Repeated failures past threshold report structured code & nextRetryMs sparsely.
  const now = 1_000_000;
  let warnCount = 0;
  for (let i = 1; i <= 10; i += 1) {
    const rec = tiered.recordFailure(brokenId, now + i * 1_000, { code: 'ipc_frame_too_large' });
    if (rec.shouldWarn) {
      warnCount += 1;
      warnings.push({
        sessionId: brokenId,
        attempts: rec.attempts,
        code: rec.code,
        nextRetryMs: rec.delayMs,
      });
    }
  }
  assert.equal(warnCount, 4, '10 failures must warn only at attempts 3, 4, 6, 8');
  assert.equal(warnings.at(-1)?.code, 'ipc_frame_too_large');
  assert.equal(warnings.at(-1)?.nextRetryMs, DETERMINISTIC_BACKFILL_BACKOFF_MS.at(-1));
});

test('NativeObserver logs structured code and nextRetryMs on repeated backfill failures without starving healthy sessions', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-observer-backfill-code-'));
  const store = new EventStore(dir);
  const warnings: Array<{ fields: Record<string, unknown>; msg: string }> = [];
  const log = {
    debug() {},
    info() {},
    warn(fields: Record<string, unknown>, msg: string) {
      warnings.push({ fields, msg });
    },
    error() {},
    fatal() {},
    trace() {},
    child() {
      return this;
    },
  } as unknown as ConstructorParameters<typeof NativeObserver>[2];

  const sessions: NativeSession[] = [
    {
      nativeId: 's-corrupt',
      title: 'Corrupt',
      cwd: '/workspace/demo',
      updatedAt: '2027-01-01T10:00:00.000Z',
      activity: { state: 'running' },
    },
    {
      nativeId: 's-ok',
      title: 'Healthy',
      cwd: '/workspace/demo',
      updatedAt: '2027-01-01T10:00:01.000Z',
      activity: { state: 'running' },
    },
  ];
  let corruptReads = 0;
  let healthyReads = 0;
  const adapter: Adapter = {
    agent: 'claude',
    list: async () => sessions,
    lookup: async (nativeId) => {
      const found = sessions.find((s) => s.nativeId === nativeId);
      if (!found) throw new PierError('session_not_found', 'not found', 404);
      return found;
    },
    read: async (nativeId) => {
      if (nativeId === 's-corrupt') {
        corruptReads += 1;
        throw new PierError('source_unavailable', 'corrupt native transcript', 502);
      }
      healthyReads += 1;
      const found = sessions.find((s) => s.nativeId === nativeId)!;
      return { session: found, access: { mode: 'reply' }, messages: [] };
    },
    send: async (nativeId) => ({ nativeId, turnId: 'turn-1' }),
  };
  const service = new PierService([{ source: '/src', label: 'Claude', adapter }], () => true);
  const observer = new NativeObserver(store, service, log, 50, {
    maxPendingPerPass: 4,
    backfillYieldMs: 20,
  });
  t.after(async () => {
    await observer.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  observer.start();
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline && (healthyReads < 1 || corruptReads < 1)) {
    await delay(20);
  }
  assert.ok(healthyReads >= 1, 'healthy session must observe cleanly');
  assert.equal(
    corruptReads,
    1,
    'deterministic source_unavailable must immediately back off (>=15s)',
  );
  assert.equal(
    warnings.filter((w) => w.msg === 'pier.events.pending_backfill_repeated_failure').length,
    0,
    'single failure must not emit repeated-failure warning',
  );
});

test('NativeObserver.collectSession re-checks write fence after async store.known() before upsert or detail', async () => {
  const log = {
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

  for (const knownResult of [true, false]) {
    let generation = 1;
    const calls: string[] = [];
    const sessionId = 'codex.src.fence-test';
    const fakeStore = {
      configureSessionPublicationPolicy() {},
      async historyWork() {
        return {};
      },
      async known() {
        calls.push('known');
        await Promise.resolve();
        // Ownership generation changes while async DB known() query is in flight.
        generation = 2;
        return knownResult;
      },
      async upsertCatalogSession() {
        calls.push('upsert');
      },
      async detail() {
        calls.push('detail');
      },
    };
    const fakeService = {
      get ownershipGeneration() {
        return generation;
      },
      captureVisibilityFence() {
        return { generation };
      },
      isVisibilityFenceValid(fence: { generation: number }) {
        return fence.generation === generation;
      },
      hasPendingVisibilityExclusion() {
        return false;
      },
      visibleRecord() {
        return true;
      },
      async readObserved() {
        calls.push('readObserved');
        return {
          detail: {
            session: {
              id: sessionId,
              nativeId: 'fence-test',
              agent: 'codex',
              cwd: '/workspace/demo',
              title: 'Fence Test',
              updatedAt: '2027-01-01T10:00:00.000Z',
              activity: { state: 'idle' },
            },
            access: { mode: 'reply' },
            messages: [],
          },
          history: undefined,
        };
      },
    };

    const observer = new NativeObserver(
      fakeStore as unknown as ConstructorParameters<typeof NativeObserver>[0],
      fakeService as unknown as ConstructorParameters<typeof NativeObserver>[1],
      log,
      1000,
    );
    const result = await (
      observer as unknown as {
        collectSession(
          id: string,
          catalogReady?: boolean,
        ): Promise<{ ok: true } | { ok: false; code: string }>;
      }
    ).collectSession(sessionId, true);

    assert.deepEqual(
      result,
      { ok: false, code: 'visibility_fence' },
      `known=${String(knownResult)} must fail fence check when ownershipGeneration shifts during await known()`,
    );
    assert.deepEqual(calls, ['readObserved', 'known']);
  }
});
