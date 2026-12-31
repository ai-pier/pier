import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { PierError } from '@ai-pier/core';
import type {
  PierPluginServerHost,
  PluginOperationRecord,
  PluginPostgresDatabaseContext,
  PluginSqlExecutor,
} from '@ai-pier/core/plugin';
import { CronEngine } from '../src/engine.ts';
import { CronStore } from '../src/store.ts';
import { PostgresCronStore } from '../src/store-postgres.ts';
import type { CronStoreLike } from '../src/store-types.ts';

function makePgliteContext(pg: PGlite, schema: string): PluginPostgresDatabaseContext {
  const makeExecutor = (runner: Pick<PGlite, 'query'>): PluginSqlExecutor => ({
    async query<TRow extends Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
      const res = await runner.query<TRow>(sql, params ? [...params] : undefined);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
  });
  return {
    driver: 'postgres',
    schema,
    query: (sql, params) => makeExecutor(pg).query(sql, params),
    transaction: (fn) => pg.transaction((tx) => fn(makeExecutor(tx))),
    ping: async () => true,
  };
}

interface RecordedEvent {
  type: string;
  payload?: Record<string, unknown>;
}

function makeCronHost(overrides?: {
  operations?: Map<string, PluginOperationRecord>;
  online?: () => boolean;
  onSend?: (
    sessionId: string,
    prompt: string,
    requestId: string,
  ) => Promise<{ nativeId: string; sessionId: string; turnStatus?: 'completed' | 'failed' }>;
  onCreate?: (input: {
    agent: string;
    cwd: string;
    text: string;
    requestId: string;
  }) => Promise<{ nativeId: string; sessionId: string }>;
  events?: RecordedEvent[];
}): PierPluginServerHost {
  const operations = overrides?.operations ?? new Map<string, PluginOperationRecord>();
  return {
    stateDir: '/tmp',
    options: {},
    listSessions: async () => ({
      sessions: [
        {
          id: 'codex.src.target',
          nativeId: 'target',
          agent: 'codex',
          title: 'Target Session',
          cwd: '/tmp',
          updatedAt: '2026-12-31T00:00:00.000Z',
          activity: { state: 'idle' },
          device: { id: 'dev-1', name: 'Node A', online: overrides?.online?.() ?? true },
        },
      ],
      issues: [],
    }),
    sendSystemMessage: async (sessionId: string, text: string, requestId: string) => {
      if (overrides?.onSend) return overrides.onSend(sessionId, text, requestId);
      const receipt = { nativeId: sessionId, sessionId };
      operations.set(requestId, { requestId, sessionId, state: 'completed', receipt });
      return receipt;
    },
    createSession: async (input: {
      agent: string;
      cwd: string;
      text: string;
      requestId: string;
    }) => {
      if (overrides?.onCreate) return overrides.onCreate(input);
      return { nativeId: 'created-1', sessionId: `${input.agent}.src.created-1` };
    },
    readOperation: async (requestId: string) => operations.get(requestId),
    permissionModes: () => [],
    emitPluginEvent: (event: { type: string; payload?: Record<string, unknown> }) => {
      overrides?.events?.push({ type: event.type, payload: event.payload });
    },
    notifyWorkspaceChange: () => {},
    log: () => {},
  } as unknown as PierPluginServerHost;
}

async function openDualBackends(
  t: test.TestContext,
  prefix: string,
  schema: string,
): Promise<Array<{ label: string; open: () => Promise<CronStoreLike> }>> {
  const dir = mkdtempSync(join(tmpdir(), `pier-cron-${prefix}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pg = new PGlite();
  t.after(() => pg.close());
  const dbCtx = makePgliteContext(pg, schema);
  return [
    { label: 'sqlite', open: async () => new CronStore(dir) },
    {
      label: 'pglite',
      open: async () => {
        const store = new PostgresCronStore(dbCtx);
        await store.init();
        return store;
      },
    },
  ];
}

test('once job encountering session_busy stays enabled with bounded exponential backoff and delivers once idle (SQLite & PGlite)', async (t) => {
  const backends = await openDualBackends(t, 'busy-backoff', 'cron_busy_backoff');

  for (const backend of backends) {
    let nowMs = Date.parse('2026-12-31T10:00:00.000Z');
    let remainingBusy = 3;
    let deliveredCount = 0;
    const events: RecordedEvent[] = [];

    const store = await backend.open();
    const host = makeCronHost({
      events,
      onSend: async (sessionId) => {
        if (remainingBusy > 0) {
          remainingBusy -= 1;
          throw new PierError('session_busy', 'Target session is currently busy (running)', 409);
        }
        deliveredCount += 1;
        return { nativeId: 'target', sessionId };
      },
    });

    const engine = new CronEngine(store, host, {
      now: () => nowMs,
      onceBusyRetryMaxAttempts: 5,
      onceBusyRetryBaseDelayMs: 15_000,
      onceBusyRetryMaxDelayMs: 45_000,
      onceBusyRetryWindowMs: 10 * 60_000,
    });
    await engine.start();

    const job = await engine.createJob({
      name: `${backend.label} once reminder`,
      kind: 'once',
      runAt: '2026-12-31T10:05:00.000Z',
      timezone: 'UTC',
      targetMode: 'existing-session',
      sessionId: 'codex.src.target',
      prompt: 'Important reminder',
      maxRuns: 1,
    });
    assert.equal(job.retryCount, 0);

    // Attempt 0 (10:05:00) -> busy -> retry 1 scheduled at +15s (10:05:15)
    nowMs = Date.parse('2026-12-31T10:05:00.000Z');
    await engine.tick();
    await engine.waitForIdle();
    const after1 = await store.requireJob(job.id);
    assert.equal(after1.enabled, true, `${backend.label}: must stay enabled after busy`);
    assert.equal(after1.retryCount, 1);
    assert.equal(after1.runCount, 0, `${backend.label}: busy retry must not consume maxRuns`);
    assert.equal(after1.nextRunAt, '2026-12-31T10:05:15.000Z');
    assert.equal(after1.lastStatus, 'failed');
    assert.match(after1.lastError ?? '', /retry 1\/5/i);
    assert.equal(engine.diagnostics().scheduledForMs, Date.parse('2026-12-31T10:05:15.000Z'));

    // Attempt 1 (10:05:15) -> busy -> retry 2 scheduled at +30s (10:05:45)
    nowMs = Date.parse('2026-12-31T10:05:15.000Z');
    await engine.tick();
    await engine.waitForIdle();
    const after2 = await store.requireJob(job.id);
    assert.equal(after2.enabled, true);
    assert.equal(after2.retryCount, 2);
    assert.equal(after2.runCount, 0);
    assert.equal(after2.nextRunAt, '2026-12-31T10:05:45.000Z');

    // Attempt 2 (10:05:45) -> busy -> retry 3 capped at +45s (10:06:30)
    nowMs = Date.parse('2026-12-31T10:05:45.000Z');
    await engine.tick();
    await engine.waitForIdle();
    const after3 = await store.requireJob(job.id);
    assert.equal(after3.enabled, true);
    assert.equal(after3.retryCount, 3);
    assert.equal(after3.nextRunAt, '2026-12-31T10:06:30.000Z');

    // Attempt 3 (10:06:30) -> target is now idle -> succeeds and disables cleanly
    nowMs = Date.parse('2026-12-31T10:06:30.000Z');
    await engine.tick();
    await engine.waitForIdle();
    const finalJob = await store.requireJob(job.id);
    assert.equal(deliveredCount, 1);
    assert.equal(finalJob.enabled, false);
    assert.equal(finalJob.nextRunAt, null);
    assert.equal(finalJob.retryCount, 0);
    assert.equal(finalJob.runCount, 1);
    assert.equal(finalJob.lastStatus, 'succeeded');
    assert.equal(finalJob.lastError, null);
    assert.equal(finalJob.runAt, '2026-12-31T10:05:00.000Z', 'original runAt must stay intact');

    // Full history preserved: 3 failed busy retries + 1 succeeded delivery
    const runs = await store.listRuns(job.id, 10);
    assert.equal(runs.length, 4);
    assert.equal(runs[0]?.status, 'succeeded');
    assert.equal(runs[1]?.status, 'failed');
    assert.equal(runs[2]?.status, 'failed');
    assert.equal(runs[3]?.status, 'failed');

    const retryEvents = events.filter(
      (e) => e.type === 'job.failed' && e.payload?.retryScheduled === true,
    );
    assert.equal(retryEvents.length, 3);

    await engine.close();
  }
});

test('error classification: retryable pre-delivery busy codes retry, while permanent and ambiguous errors fail-fast', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-cron-err-classify-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const retryableErrors: Array<{ label: string; err: PierError }> = [
    { label: 'session_busy', err: new PierError('session_busy', 'busy', 409) },
    {
      label: 'send_in_progress_other',
      err: new PierError('send_in_progress', 'other op active', 409, undefined, {
        activeOperation: { sameOperation: false, inFlight: true },
      }),
    },
    { label: 'session_in_use', err: new PierError('session_in_use', 'in use', 409) },
    { label: 'turn_not_steerable', err: new PierError('turn_not_steerable', 'no steer', 409) },
    { label: 'turn_not_active', err: new PierError('turn_not_active', 'not active', 409) },
    { label: 'turn_completed', err: new PierError('turn_completed', 'completed', 409) },
    { label: 'turn_not_found', err: new PierError('turn_not_found', 'missing turn', 409) },
    { label: 'steer_unavailable', err: new PierError('steer_unavailable', 'unavailable', 409) },
  ];

  const failFastErrors: Array<{ label: string; err: PierError }> = [
    { label: 'session_not_found', err: new PierError('session_not_found', 'missing', 404) },
    { label: 'forbidden', err: new PierError('forbidden', 'denied', 403) },
    { label: 'session_access_denied', err: new PierError('session_access_denied', 'denied', 403) },
    {
      label: 'permission_escalation_denied',
      err: new PierError('permission_escalation_denied', 'blocked', 403),
    },
    { label: 'invalid_request', err: new PierError('invalid_request', 'bad request', 400) },
    { label: 'device_offline', err: new PierError('device_offline', 'offline', 503) },
    { label: 'delivery_unknown', err: new PierError('delivery_unknown', 'unknown', 409) },
    { label: 'request_conflict', err: new PierError('request_conflict', 'conflict', 409) },
    { label: 'runtime_turn_failed', err: new PierError('runtime_turn_failed', 'turn failed', 502) },
    {
      label: 'send_in_progress_same_op',
      err: new PierError('send_in_progress', 'same op in flight', 409, undefined, {
        activeOperation: { sameOperation: true, inFlight: true },
      }),
    },
  ];

  let nowMs = Date.parse('2026-12-31T11:00:00.000Z');
  let nextErr: PierError | undefined;
  let nextCreateErr: PierError | undefined;
  const store = new CronStore(dir);
  const host = makeCronHost({
    onSend: async (sessionId) => {
      if (nextErr) {
        const e = nextErr;
        nextErr = undefined;
        throw e;
      }
      return { nativeId: 'target', sessionId };
    },
    onCreate: async () => {
      if (nextCreateErr) {
        const e = nextCreateErr;
        nextCreateErr = undefined;
        throw e;
      }
      return { nativeId: 'new-1', sessionId: 'codex.src.new-1' };
    },
  });

  const engine = new CronEngine(store, host, {
    now: () => nowMs,
    onceBusyRetryMaxAttempts: 3,
    onceBusyRetryBaseDelayMs: 10_000,
    onceBusyRetryMaxDelayMs: 30_000,
    onceBusyRetryWindowMs: 5 * 60_000,
  });
  await engine.start();
  t.after(() => engine.close());

  for (const { label, err } of retryableErrors) {
    const runAtIso = new Date(nowMs + 1000).toISOString();
    const job = await engine.createJob({
      name: `retryable-${label}`,
      kind: 'once',
      runAt: runAtIso,
      timezone: 'UTC',
      targetMode: 'existing-session',
      sessionId: 'codex.src.target',
      prompt: 'Ping',
    });
    nextErr = err;
    nowMs += 1000;
    await engine.tick();
    await engine.waitForIdle();
    const after = store.requireJob(job.id);
    assert.equal(after.enabled, true, `${label} must keep once job enabled for retry`);
    assert.equal(after.retryCount, 1, `${label} must increment retryCount`);
    assert.ok(after.nextRunAt, `${label} must schedule nextRunAt`);
    await engine.deleteJob(job.id);
  }

  for (const { label, err } of failFastErrors) {
    const runAtIso = new Date(nowMs + 1000).toISOString();
    const job = await engine.createJob({
      name: `failfast-${label}`,
      kind: 'once',
      runAt: runAtIso,
      timezone: 'UTC',
      targetMode: 'existing-session',
      sessionId: 'codex.src.target',
      prompt: 'Ping',
    });
    nextErr = err;
    nowMs += 1000;
    await engine.tick();
    await engine.waitForIdle();
    const after = store.requireJob(job.id);
    assert.equal(after.enabled, false, `${label} must fail-fast and disable once job`);
    assert.equal(after.retryCount, 0, `${label} must not increment retryCount`);
    assert.equal(after.nextRunAt, null, `${label} must clear nextRunAt`);
    assert.equal(after.runCount, 1);
    await engine.deleteJob(job.id);
  }

  // new-session target must NEVER busy-retry (avoid duplicate session creation)
  const newSessRunAt = new Date(nowMs + 1000).toISOString();
  const newSessJob = await engine.createJob({
    name: 'new-session-no-retry',
    kind: 'once',
    runAt: newSessRunAt,
    timezone: 'UTC',
    targetMode: 'new-session',
    agent: 'codex',
    cwd: dir,
    prompt: 'Create fresh session',
  });
  nextCreateErr = new PierError('session_busy', 'unexpected busy', 409);
  nowMs += 1000;
  await engine.tick();
  await engine.waitForIdle();
  const newSessAfter = store.requireJob(newSessJob.id);
  assert.equal(newSessAfter.enabled, false);
  assert.equal(newSessAfter.retryCount, 0);
  assert.equal(newSessAfter.nextRunAt, null);
});

test('once busy retries abort cleanly upon hitting maxAttempts or expiry window (SQLite & PGlite)', async (t) => {
  const backends = await openDualBackends(t, 'busy-limits', 'cron_busy_limits');

  for (const backend of backends) {
    let nowMs = Date.parse('2026-12-31T12:00:00.000Z');
    let sendAttempts = 0;

    const store = await backend.open();
    const host = makeCronHost({
      onSend: async () => {
        sendAttempts += 1;
        throw new PierError('session_busy', 'Target session is currently busy (running)', 409);
      },
    });

    const engine = new CronEngine(store, host, {
      now: () => nowMs,
      onceBusyRetryMaxAttempts: 2,
      onceBusyRetryBaseDelayMs: 10_000,
      onceBusyRetryMaxDelayMs: 20_000,
      onceBusyRetryWindowMs: 5 * 60_000,
    });
    await engine.start();

    // 1. Exhaust maxAttempts = 2 (total attempts = 1 initial + 2 retries = 3)
    const maxJob = await engine.createJob({
      name: `${backend.label} maxAttempts job`,
      kind: 'once',
      runAt: '2026-12-31T12:01:00.000Z',
      timezone: 'UTC',
      targetMode: 'existing-session',
      sessionId: 'codex.src.target',
      prompt: 'Retry until limit',
    });

    nowMs = Date.parse('2026-12-31T12:01:00.000Z');
    await engine.tick();
    await engine.waitForIdle();
    assert.equal((await store.requireJob(maxJob.id)).retryCount, 1);

    nowMs = Date.parse('2026-12-31T12:01:10.000Z');
    await engine.tick();
    await engine.waitForIdle();
    assert.equal((await store.requireJob(maxJob.id)).retryCount, 2);

    nowMs = Date.parse('2026-12-31T12:01:30.000Z');
    await engine.tick();
    await engine.waitForIdle();
    const abortedMax = await store.requireJob(maxJob.id);
    assert.equal(sendAttempts, 3);
    assert.equal(abortedMax.enabled, false);
    assert.equal(abortedMax.nextRunAt, null);
    assert.equal(abortedMax.retryCount, 2);
    assert.equal(abortedMax.runCount, 1);
    assert.equal(abortedMax.lastStatus, 'failed');
    assert.match(abortedMax.lastError ?? '', /aborted after 2 busy retries \(limit 2\)/i);

    // 2. Expiry window stops retries even before maxAttempts and prevents stale wake delivery
    sendAttempts = 0;
    const windowEngine = new CronEngine(store, host, {
      now: () => nowMs,
      onceBusyRetryMaxAttempts: 10,
      onceBusyRetryBaseDelayMs: 30_000,
      onceBusyRetryMaxDelayMs: 60_000,
      onceBusyRetryWindowMs: 45_000,
    });
    await windowEngine.start();

    nowMs = Date.parse('2026-12-31T12:10:00.000Z');
    const winJob = await windowEngine.createJob({
      name: `${backend.label} window job`,
      kind: 'once',
      runAt: '2026-12-31T12:11:00.000Z',
      timezone: 'UTC',
      targetMode: 'existing-session',
      sessionId: 'codex.src.target',
      prompt: 'Expire after 45s',
    });

    // 12:11:00 -> retry 1 at 12:11:30 (<= 12:11:45)
    nowMs = Date.parse('2026-12-31T12:11:00.000Z');
    await windowEngine.tick();
    await windowEngine.waitForIdle();
    const winAfter1 = await store.requireJob(winJob.id);
    assert.equal(winAfter1.enabled, true);
    assert.equal(winAfter1.nextRunAt, '2026-12-31T12:11:30.000Z');
    assert.equal(sendAttempts, 1);

    // Simulate daemon sleep past 45s expiry window (12:15:00) -> tick MUST abort without sending!
    nowMs = Date.parse('2026-12-31T12:15:00.000Z');
    await windowEngine.tick();
    await windowEngine.waitForIdle();
    const winExpired = await store.requireJob(winJob.id);
    assert.equal(sendAttempts, 1, `${backend.label}: expired retry window must not dispatch`);
    assert.equal(winExpired.enabled, false);
    assert.equal(winExpired.nextRunAt, null);
    assert.equal(winExpired.lastStatus, 'failed');
    assert.match(winExpired.lastError ?? '', /retry window expired/i);

    await windowEngine.close();
  }
});

test('cross-restart persistence: survives restart past misfireGraceMs within retry window, pre-journal crash, and journal completed/failed reconciliation (SQLite & PGlite)', async (t) => {
  const backends = await openDualBackends(t, 'restart-retry', 'cron_restart_retry');

  for (const backend of backends) {
    let nowMs = Date.parse('2026-12-31T13:00:00.000Z');
    const operations = new Map<string, PluginOperationRecord>();
    let busy = true;
    const sentRequests: string[] = [];

    const makeHost = () =>
      makeCronHost({
        operations,
        onSend: async (sessionId, _prompt, requestId) => {
          sentRequests.push(requestId);
          if (busy) {
            throw new PierError('session_busy', 'Target session is currently busy (running)', 409);
          }
          const receipt = { nativeId: 'target', sessionId };
          operations.set(requestId, { requestId, sessionId, state: 'completed', receipt });
          return receipt;
        },
      });

    // Part A: busy retry persisted across daemon restart even when downtime (120s) > misfireGraceMs (60s)
    const store1 = await backend.open();
    const engine1 = new CronEngine(store1, makeHost(), {
      now: () => nowMs,
      misfireGraceMs: 60_000,
      onceBusyRetryMaxAttempts: 5,
      onceBusyRetryBaseDelayMs: 15_000,
      onceBusyRetryMaxDelayMs: 60_000,
      onceBusyRetryWindowMs: 15 * 60_000,
    });
    await engine1.start();
    const jobA = await engine1.createJob({
      name: `${backend.label} survive restart`,
      kind: 'once',
      runAt: '2026-12-31T13:01:00.000Z',
      timezone: 'UTC',
      targetMode: 'existing-session',
      sessionId: 'codex.src.target',
      prompt: 'Do not lose across restart',
      misfirePolicy: 'skip',
    });

    nowMs = Date.parse('2026-12-31T13:01:00.000Z');
    await engine1.tick();
    await engine1.waitForIdle();
    const persisted = await store1.requireJob(jobA.id);
    assert.equal(persisted.enabled, true);
    assert.equal(persisted.retryCount, 1);
    assert.equal(persisted.nextRunAt, '2026-12-31T13:01:15.000Z');
    await engine1.close();

    // Restart 2 minutes later (> 60s misfireGraceMs, within 15m retry window); target now idle
    busy = false;
    nowMs = Date.parse('2026-12-31T13:03:15.000Z');
    const store2 = await backend.open();
    const engine2 = new CronEngine(store2, makeHost(), {
      now: () => nowMs,
      misfireGraceMs: 60_000,
      onceBusyRetryMaxAttempts: 5,
      onceBusyRetryBaseDelayMs: 15_000,
      onceBusyRetryMaxDelayMs: 60_000,
      onceBusyRetryWindowMs: 15 * 60_000,
    });
    await engine2.start();
    await engine2.tick();
    await engine2.waitForIdle();
    const settledA = await store2.requireJob(jobA.id);
    assert.equal(settledA.enabled, false);
    assert.equal(settledA.lastStatus, 'succeeded');
    assert.equal(settledA.retryCount, 0);
    assert.equal(settledA.runCount, 1);

    // Part B: crash AFTER claimDueOccurrence (enabled=true, nextRunAt=null) and journal already recorded failed session_busy
    const jobB = await engine2.createJob({
      name: `${backend.label} journal busy recovery`,
      kind: 'once',
      runAt: '2026-12-31T13:10:00.000Z',
      timezone: 'UTC',
      targetMode: 'existing-session',
      sessionId: 'codex.src.target',
      prompt: 'Recover busy journal failure into retry',
    });
    await engine2.close();

    const crashedStore3 = await backend.open();
    const busyOpId = `op-journal-busy-${backend.label}`;
    const claimB = await crashedStore3.claimDueOccurrence({
      jobId: jobB.id,
      scheduledAt: '2026-12-31T13:10:00.000Z',
      nextRunAt: null,
      nextEnabled: true,
      operationId: busyOpId,
      status: 'running',
      startedAt: '2026-12-31T13:10:00.000Z',
      finishedAt: null,
      durationMs: null,
      error: null,
    });
    assert.equal(claimB.claimed, true);
    operations.set(busyOpId, {
      requestId: busyOpId,
      sessionId: 'codex.src.target',
      state: 'failed',
      error: {
        code: 'session_busy',
        message: 'Target session is currently busy (running)',
        status: 409,
      },
    });

    nowMs = Date.parse('2026-12-31T13:10:02.000Z');
    await crashedStore3.close();
    const store3 = await backend.open();
    const engine3 = new CronEngine(store3, makeHost(), {
      now: () => nowMs,
      onceBusyRetryMaxAttempts: 4,
      onceBusyRetryBaseDelayMs: 15_000,
      onceBusyRetryMaxDelayMs: 60_000,
      onceBusyRetryWindowMs: 10 * 60_000,
    });
    await engine3.start();
    const afterRecoveryB = await store3.requireJob(jobB.id);
    assert.equal(
      afterRecoveryB.enabled,
      true,
      `${backend.label}: journal session_busy recovery must schedule retry`,
    );
    assert.equal(afterRecoveryB.retryCount, 1);
    assert.equal(afterRecoveryB.nextRunAt, '2026-12-31T13:10:17.000Z');

    // Now advance to retry time -> delivers cleanly
    const sendsBeforeB = sentRequests.length;
    nowMs = Date.parse('2026-12-31T13:10:17.000Z');
    await engine3.tick();
    await engine3.waitForIdle();
    assert.equal(sentRequests.length, sendsBeforeB + 1);
    assert.equal((await store3.requireJob(jobB.id)).lastStatus, 'succeeded');
    assert.equal((await store3.requireJob(jobB.id)).enabled, false);

    // Part C: crash AFTER claimDueOccurrence and journal already recorded COMPLETED -> NEVER retries or double-sends
    const jobC = await engine3.createJob({
      name: `${backend.label} journal completed no double send`,
      kind: 'once',
      runAt: '2026-12-31T13:20:00.000Z',
      timezone: 'UTC',
      targetMode: 'existing-session',
      sessionId: 'codex.src.target',
      prompt: 'Already delivered before crash',
    });
    await engine3.close();

    const crashedStore4 = await backend.open();
    const doneOpId = `op-journal-done-${backend.label}`;
    const claimC = await crashedStore4.claimDueOccurrence({
      jobId: jobC.id,
      scheduledAt: '2026-12-31T13:20:00.000Z',
      nextRunAt: null,
      nextEnabled: true,
      operationId: doneOpId,
      status: 'running',
      startedAt: '2026-12-31T13:20:00.000Z',
      finishedAt: null,
      durationMs: null,
      error: null,
    });
    assert.equal(claimC.claimed, true);
    operations.set(doneOpId, {
      requestId: doneOpId,
      sessionId: 'codex.src.target',
      state: 'completed',
      receipt: { nativeId: 'target', sessionId: 'codex.src.target' },
    });

    const sendsBeforeC = sentRequests.length;
    nowMs = Date.parse('2026-12-31T13:20:03.000Z');
    await crashedStore4.close();
    const store4 = await backend.open();
    const engine4 = new CronEngine(store4, makeHost(), { now: () => nowMs });
    await engine4.start();
    await engine4.waitForIdle();
    assert.equal(sentRequests.length, sendsBeforeC, 'must never re-send completed journal op');
    const settledC = await store4.requireJob(jobC.id);
    assert.equal(settledC.enabled, false);
    assert.equal(settledC.nextRunAt, null);
    assert.equal(settledC.lastStatus, 'succeeded');
    assert.equal(settledC.runCount, 1);
    await engine4.close();
  }
});

test('concurrent user edits (pause/reschedule), manual delivery while retrying, and dual-PG contention stay consistent', async (t) => {
  const backends = await openDualBackends(t, 'concurrent-races', 'cron_concurrent_races');

  for (const backend of backends) {
    let nowMs = Date.parse('2026-12-31T14:00:00.000Z');
    let busy = true;
    let releaseSend!: () => void;
    let sendStarted!: () => void;
    let blockNextSend = false;
    let sendCount = 0;

    const store = await backend.open();
    const host = makeCronHost({
      onSend: async (sessionId) => {
        sendCount += 1;
        if (blockNextSend) {
          blockNextSend = false;
          sendStarted();
          await new Promise<void>((r) => {
            releaseSend = r;
          });
        }
        if (busy) {
          throw new PierError('session_busy', 'Target session is currently busy (running)', 409);
        }
        return { nativeId: 'target', sessionId };
      },
    });

    const engine = new CronEngine(store, host, {
      now: () => nowMs,
      onceBusyRetryMaxAttempts: 5,
      onceBusyRetryBaseDelayMs: 15_000,
      onceBusyRetryMaxDelayMs: 60_000,
      onceBusyRetryWindowMs: 10 * 60_000,
    });
    await engine.start();

    // 1. User pauses job while busy attempt is in-flight -> settlement must NOT re-enable it
    const pauseJob = await engine.createJob({
      name: `${backend.label} pause in flight`,
      kind: 'once',
      runAt: '2026-12-31T14:01:00.000Z',
      timezone: 'UTC',
      targetMode: 'existing-session',
      sessionId: 'codex.src.target',
      prompt: 'Pause me mid-flight',
    });
    let sendStartedPromise = new Promise<void>((r) => {
      sendStarted = r;
    });
    blockNextSend = true;
    nowMs = Date.parse('2026-12-31T14:01:00.000Z');
    await engine.tick();
    await sendStartedPromise;
    await engine.updateJob(pauseJob.id, { enabled: false });
    releaseSend();
    await engine.waitForIdle();
    const pausedAfter = await store.requireJob(pauseJob.id);
    assert.equal(pausedAfter.enabled, false, `${backend.label}: must respect concurrent pause`);
    assert.equal(pausedAfter.nextRunAt, null);

    // 2. User reschedules job while busy attempt is in-flight -> settlement must NOT overwrite new runAt
    const reschedJob = await engine.createJob({
      name: `${backend.label} reschedule in flight`,
      kind: 'once',
      runAt: '2026-12-31T14:02:00.000Z',
      timezone: 'UTC',
      targetMode: 'existing-session',
      sessionId: 'codex.src.target',
      prompt: 'Reschedule me mid-flight',
    });
    sendStartedPromise = new Promise<void>((r) => {
      sendStarted = r;
    });
    blockNextSend = true;
    nowMs = Date.parse('2026-12-31T14:02:00.000Z');
    await engine.tick();
    await sendStartedPromise;
    await engine.updateJob(reschedJob.id, {
      runAt: '2026-12-31T18:00:00.000Z',
      enabled: true,
    });
    releaseSend();
    await engine.waitForIdle();
    const reschedAfter = await store.requireJob(reschedJob.id);
    assert.equal(reschedAfter.enabled, true);
    assert.equal(reschedAfter.nextRunAt, '2026-12-31T18:00:00.000Z');
    assert.equal(reschedAfter.retryCount, 0);
    await engine.deleteJob(reschedJob.id);

    // 3. While waiting for retry, manual runJobNow fails busy (preserves schedule) then succeeds (cancels retry)
    const manualJob = await engine.createJob({
      name: `${backend.label} manual while retrying`,
      kind: 'once',
      runAt: '2026-12-31T14:05:00.000Z',
      timezone: 'UTC',
      targetMode: 'existing-session',
      sessionId: 'codex.src.target',
      prompt: 'Manual override while waiting retry',
      maxRuns: 1,
    });
    nowMs = Date.parse('2026-12-31T14:05:00.000Z');
    await engine.tick();
    await engine.waitForIdle();
    assert.equal((await store.requireJob(manualJob.id)).retryCount, 1);

    // Manual attempt while still busy -> keeps retry schedule intact and does not exhaust maxRuns=1
    nowMs = Date.parse('2026-12-31T14:05:05.000Z');
    const manualBusy = await engine.runJobNow(manualJob.id);
    assert.equal(manualBusy.run.status, 'failed');
    assert.equal(manualBusy.job.enabled, true);
    assert.equal(manualBusy.job.runCount, 0);
    assert.equal(manualBusy.job.nextRunAt, '2026-12-31T14:05:15.000Z');

    // Manual attempt once idle -> succeeds and cancels pending retry so 14:05:15 won't duplicate
    busy = false;
    nowMs = Date.parse('2026-12-31T14:05:08.000Z');
    const manualOk = await engine.runJobNow(manualJob.id);
    assert.equal(manualOk.run.status, 'succeeded');
    assert.equal(manualOk.job.enabled, false);
    assert.equal(manualOk.job.nextRunAt, null);
    assert.equal(manualOk.job.retryCount, 0);
    assert.equal(manualOk.job.runCount, 1);

    const countBeforeRetrySlot = sendCount;
    nowMs = Date.parse('2026-12-31T14:05:15.000Z');
    await engine.tick();
    await engine.waitForIdle();
    assert.equal(sendCount, countBeforeRetrySlot, 'cancelled retry slot must not double-send');

    await engine.close();
  }

  // 4. Dual concurrent PG schedulers racing on a busy retry occurrence send strictly once
  const pg = new PGlite();
  const dbCtx = makePgliteContext(pg, 'cron_dual_pg_retry');
  const storeA = new PostgresCronStore(dbCtx);
  const storeB = new PostgresCronStore(dbCtx);
  await storeA.init();
  await storeB.init();

  let dualNowMs = Date.parse('2026-12-31T15:00:00.000Z');
  let dualBusy = true;
  let dualDelivered = 0;
  const dualHost = makeCronHost({
    onSend: async (sessionId) => {
      if (dualBusy) {
        throw new PierError('session_busy', 'Target session is currently busy (running)', 409);
      }
      dualDelivered += 1;
      return { nativeId: 'target', sessionId };
    },
  });

  const engineA = new CronEngine(storeA, dualHost, {
    now: () => dualNowMs,
    onceBusyRetryBaseDelayMs: 15_000,
    onceBusyRetryMaxDelayMs: 60_000,
  });
  const engineB = new CronEngine(storeB, dualHost, {
    now: () => dualNowMs,
    onceBusyRetryBaseDelayMs: 15_000,
    onceBusyRetryMaxDelayMs: 60_000,
  });
  await engineA.start();
  await engineB.start();
  t.after(async () => {
    await engineA.close();
    await engineB.close();
  });
  t.after(() => pg.close());

  const dualJob = await engineA.createJob({
    name: 'Dual PG retry contention',
    kind: 'once',
    runAt: '2026-12-31T15:01:00.000Z',
    timezone: 'UTC',
    targetMode: 'existing-session',
    sessionId: 'codex.src.target',
    prompt: 'Deliver strictly once after busy',
  });

  dualNowMs = Date.parse('2026-12-31T15:01:00.000Z');
  await Promise.all([engineA.tick(), engineB.tick()]);
  await Promise.all([engineA.waitForIdle(), engineB.waitForIdle()]);
  assert.equal((await storeA.requireJob(dualJob.id)).retryCount, 1);

  dualBusy = false;
  dualNowMs = Date.parse('2026-12-31T15:01:15.000Z');
  await Promise.all([engineA.tick(), engineB.tick()]);
  await Promise.all([engineA.waitForIdle(), engineB.waitForIdle()]);
  assert.equal(dualDelivered, 1, 'dual PG schedulers must deliver retry occurrence strictly once');
});

test('legacy SQLite and PostgreSQL (v3) databases upgrade seamlessly with retry_count=0 and support busy retries', async (t) => {
  // 1. Legacy SQLite without retry_count column
  const stateDir = mkdtempSync(join(tmpdir(), 'pier-cron-legacy-sqlite-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const cronDir = join(stateDir, 'plugin-data', 'cron');
  mkdirSync(cronDir, { recursive: true, mode: 0o700 });
  const dbFile = join(cronDir, 'cron.sqlite');

  const legacySqlite = new DatabaseSync(dbFile);
  legacySqlite.exec(`
    CREATE TABLE cron_jobs (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      kind TEXT NOT NULL CHECK(kind IN ('cron', 'once')),
      cron_expr TEXT,
      run_at TEXT,
      timezone TEXT NOT NULL,
      target_mode TEXT NOT NULL CHECK(target_mode IN ('existing-session', 'new-session')),
      session_id TEXT,
      agent TEXT,
      cwd TEXT,
      device_id TEXT,
      prompt TEXT NOT NULL,
      permission_mode TEXT,
      max_runs INTEGER,
      run_count INTEGER NOT NULL DEFAULT 0,
      misfire_policy TEXT NOT NULL DEFAULT 'skip' CHECK(misfire_policy IN ('skip', 'run-once')),
      next_run_at TEXT,
      last_run_at TEXT,
      last_status TEXT CHECK(last_status IS NULL OR last_status IN ('running', 'succeeded', 'failed', 'skipped')),
      last_error TEXT,
      owner_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE cron_runs (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES cron_jobs(id) ON DELETE CASCADE,
      trigger TEXT NOT NULL CHECK(trigger IN ('schedule', 'manual')),
      status TEXT NOT NULL CHECK(status IN ('running', 'succeeded', 'failed', 'skipped')),
      session_id TEXT,
      request_id TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      duration_ms INTEGER,
      error TEXT
    );
    INSERT INTO cron_jobs (
      id, name, enabled, kind, cron_expr, run_at, timezone,
      target_mode, session_id, prompt, run_count, misfire_policy,
      next_run_at, created_at, updated_at
    ) VALUES (
      'legacy-once-1', 'Legacy Once SQLite', 1, 'once', NULL, '2026-12-31T16:01:00.000Z', 'UTC',
      'existing-session', 'codex.src.target', 'Legacy reminder', 0, 'skip',
      '2026-12-31T16:01:00.000Z', '2026-12-31T16:00:00.000Z', '2026-12-31T16:00:00.000Z'
    );
  `);
  legacySqlite.close();

  let nowMs = Date.parse('2026-12-31T16:01:00.000Z');
  let busy = true;
  const upgradedSqlite = new CronStore(stateDir);
  const legacyJob = upgradedSqlite.requireJob('legacy-once-1');
  assert.equal(legacyJob.retryCount, 0);

  const sqliteEngine = new CronEngine(
    upgradedSqlite,
    makeCronHost({
      onSend: async (sessionId) => {
        if (busy) throw new PierError('session_busy', 'busy', 409);
        return { nativeId: 'target', sessionId };
      },
    }),
    { now: () => nowMs, onceBusyRetryBaseDelayMs: 15_000 },
  );
  t.after(() => sqliteEngine.close());
  await sqliteEngine.start();
  await sqliteEngine.tick();
  await sqliteEngine.waitForIdle();
  assert.equal(upgradedSqlite.requireJob('legacy-once-1').enabled, true);
  assert.equal(upgradedSqlite.requireJob('legacy-once-1').retryCount, 1);

  busy = false;
  nowMs = Date.parse('2026-12-31T16:01:15.000Z');
  await sqliteEngine.tick();
  await sqliteEngine.waitForIdle();
  assert.equal(upgradedSqlite.requireJob('legacy-once-1').lastStatus, 'succeeded');
  assert.equal(upgradedSqlite.requireJob('legacy-once-1').enabled, false);
  await sqliteEngine.close();

  // 2. Legacy PostgreSQL pinned at migration V3 (no retry_count column)
  const pg = new PGlite();
  t.after(() => pg.close());
  const schema = 'cron_legacy_v3';
  await pg.exec(`
    CREATE SCHEMA "${schema}";
    CREATE TABLE "${schema}"."pier_plugin_migrations" (
      plugin_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      name TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (plugin_id, version)
    );
    CREATE TABLE "${schema}"."pier_cron_jobs" (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      kind TEXT NOT NULL CHECK(kind IN ('cron', 'once')),
      cron_expr TEXT,
      run_at TEXT,
      timezone TEXT NOT NULL,
      target_mode TEXT NOT NULL CHECK(target_mode IN ('existing-session', 'new-session')),
      session_id TEXT,
      agent TEXT,
      cwd TEXT,
      device_id TEXT,
      prompt TEXT NOT NULL,
      permission_mode TEXT,
      max_runs INTEGER,
      run_count INTEGER NOT NULL DEFAULT 0,
      misfire_policy TEXT NOT NULL DEFAULT 'skip' CHECK(misfire_policy IN ('skip', 'run-once')),
      next_run_at TEXT,
      last_run_at TEXT,
      last_status TEXT CHECK(last_status IS NULL OR last_status IN ('running', 'succeeded', 'failed', 'skipped')),
      last_error TEXT,
      owner_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE "${schema}"."pier_cron_runs" (
      seq BIGSERIAL UNIQUE NOT NULL,
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES "${schema}"."pier_cron_jobs"(id) ON DELETE CASCADE,
      trigger TEXT NOT NULL CHECK(trigger IN ('schedule', 'manual')),
      status TEXT NOT NULL CHECK(status IN ('running', 'succeeded', 'failed', 'skipped')),
      session_id TEXT,
      request_id TEXT,
      scheduled_at TEXT,
      payload_json TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      duration_ms INTEGER,
      error TEXT
    );
    CREATE UNIQUE INDEX idx_pier_cron_runs_job_scheduled_unique
      ON "${schema}"."pier_cron_runs" (job_id, scheduled_at)
      WHERE scheduled_at IS NOT NULL;
    INSERT INTO "${schema}"."pier_plugin_migrations" (plugin_id, version, name) VALUES
      ('cron', 1, '001_cron_initial'),
      ('cron', 2, '002_cron_atomic_claim'),
      ('cron', 3, '003_cron_run_payload_snapshot');
    INSERT INTO "${schema}"."pier_cron_jobs" (
      id, name, enabled, kind, cron_expr, run_at, timezone,
      target_mode, session_id, prompt, run_count, misfire_policy,
      next_run_at, created_at, updated_at
    ) VALUES (
      'legacy-pg-once-1', 'Legacy Once PG', TRUE, 'once', NULL, '2026-12-31T16:11:00.000Z', 'UTC',
      'existing-session', 'codex.src.target', 'Legacy PG reminder', 0, 'skip',
      '2026-12-31T16:11:00.000Z', '2026-12-31T16:10:00.000Z', '2026-12-31T16:10:00.000Z'
    );
  `);

  const pgStore = new PostgresCronStore(makePgliteContext(pg, schema));
  await pgStore.init();
  const legacyPgJob = await pgStore.requireJob('legacy-pg-once-1');
  assert.equal(legacyPgJob.retryCount, 0);

  let pgNowMs = Date.parse('2026-12-31T16:11:00.000Z');
  let pgBusy = true;
  const pgEngine = new CronEngine(
    pgStore,
    makeCronHost({
      onSend: async (sessionId) => {
        if (pgBusy) throw new PierError('session_busy', 'busy', 409);
        return { nativeId: 'target', sessionId };
      },
    }),
    { now: () => pgNowMs, onceBusyRetryBaseDelayMs: 15_000 },
  );
  t.after(() => pgEngine.close());
  await pgEngine.start();
  await pgEngine.tick();
  await pgEngine.waitForIdle();
  assert.equal((await pgStore.requireJob('legacy-pg-once-1')).enabled, true);
  assert.equal((await pgStore.requireJob('legacy-pg-once-1')).retryCount, 1);

  pgBusy = false;
  pgNowMs = Date.parse('2026-12-31T16:11:15.000Z');
  await pgEngine.tick();
  await pgEngine.waitForIdle();
  assert.equal((await pgStore.requireJob('legacy-pg-once-1')).lastStatus, 'succeeded');
  assert.equal((await pgStore.requireJob('legacy-pg-once-1')).enabled, false);
  await pgEngine.close();
});
