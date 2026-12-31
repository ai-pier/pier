import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type {
  PierPluginServerHost,
  PluginOperationRecord,
  PluginPostgresDatabaseContext,
  PluginSqlExecutor,
} from '@ai-pier/core/plugin';
import { CronEngine } from '../src/engine.ts';
import { recoverRunningCronRuns } from '../src/recovery.ts';
import { CronStore } from '../src/store.ts';
import { PostgresCronStore } from '../src/store-postgres.ts';
import { snapshotJobPayload, type CronStoreLike } from '../src/store-types.ts';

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

function makeCronHost(overrides?: {
  operations?: Map<string, PluginOperationRecord>;
  onSend?: (
    sessionId: string,
    prompt: string,
    requestId: string,
  ) => Promise<{ nativeId: string; sessionId: string }>;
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
          title: 'Target',
          cwd: '/tmp',
          updatedAt: '2026-12-27T00:00:00.000Z',
          activity: { state: 'idle' },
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
    readOperation: async (requestId: string) => operations.get(requestId),
    permissionModes: () => [],
    emitPluginEvent: () => {},
    notifyWorkspaceChange: () => {},
    log: () => {},
  } as unknown as PierPluginServerHost;
}

async function runAtomicClaimAndCrashRecoverySuite(
  label: string,
  createStore: () => Promise<CronStoreLike>,
) {
  let nowMs = Date.parse('2026-12-27T10:00:00.000Z');
  const operations = new Map<string, PluginOperationRecord>();
  const sentRequests: string[] = [];

  // 1) Crash AFTER atomic claimDueOccurrence, BEFORE dispatch hits operation journal:
  //    Restart MUST resume with the exact same operationId (once job is NOT lost).
  const store1 = await createStore();
  const engine1 = new CronEngine(store1, makeCronHost({ operations }), { now: () => nowMs });
  await engine1.start();
  const onceJob = await engine1.createJob({
    name: `${label} once job`,
    kind: 'once',
    runAt: '2026-12-27T10:05:00.000Z',
    timezone: 'UTC',
    targetMode: 'existing-session',
    sessionId: 'codex.src.target',
    prompt: 'Do once task',
  });
  await engine1.close();

  // Simulate atomic claim committing right before daemon crash (no journal entry written).
  nowMs = Date.parse('2026-12-27T10:05:00.000Z');
  const crashedStore2 = await createStore();
  const claimed = await crashedStore2.claimDueOccurrence({
    jobId: onceJob.id,
    scheduledAt: '2026-12-27T10:05:00.000Z',
    nextRunAt: null,
    nextEnabled: false,
    operationId: 'op-once-crash-before-send',
    status: 'running',
    sessionId: 'codex.src.target',
    payload: snapshotJobPayload(onceJob),
    startedAt: new Date(nowMs).toISOString(),
    finishedAt: null,
    durationMs: null,
    error: null,
  });
  assert.equal(claimed.claimed, true);

  // Restart: engine checks journal -> undefined -> resumes using exact same operationId!
  const hostAfterCrash1 = makeCronHost({
    operations,
    onSend: async (sessionId, _text, requestId) => {
      sentRequests.push(requestId);
      const receipt = { nativeId: sessionId, sessionId };
      operations.set(requestId, { requestId, sessionId, state: 'completed', receipt });
      return receipt;
    },
  });
  await crashedStore2.close();
  const store2 = await createStore();
  const engine2 = new CronEngine(store2, hostAfterCrash1, { now: () => nowMs + 1000 });
  await engine2.start();
  await engine2.waitForIdle();
  assert.deepEqual(sentRequests, ['op-once-crash-before-send']);
  const settledOnce = await store2.requireJob(onceJob.id);
  assert.equal(settledOnce.enabled, false);
  assert.equal(settledOnce.lastStatus, 'succeeded');
  assert.equal(settledOnce.runCount, 1);
  await engine2.close();

  // 2) Crash AFTER dispatch recorded completed in journal, BEFORE finishRun persisted:
  //    Restart MUST reconcile from journal as succeeded and NEVER re-send!
  const store3 = await createStore();
  const engine3 = new CronEngine(store3, hostAfterCrash1, { now: () => nowMs });
  await engine3.start();
  const periodicJob = await engine3.createJob({
    name: `${label} periodic job`,
    kind: 'cron',
    cron: '*/5 * * * *',
    timezone: 'UTC',
    targetMode: 'existing-session',
    sessionId: 'codex.src.target',
    prompt: 'Periodic ping',
  });
  await engine3.close();

  const crashedStore4 = await createStore();
  const scheduledAt = periodicJob.nextRunAt!;
  const opAlreadySent = 'op-already-in-journal';
  const claim2 = await crashedStore4.claimDueOccurrence({
    jobId: periodicJob.id,
    scheduledAt,
    nextRunAt: '2026-12-27T10:15:00.000Z',
    nextEnabled: true,
    operationId: opAlreadySent,
    status: 'running',
    sessionId: 'codex.src.target',
    startedAt: scheduledAt,
    finishedAt: null,
    durationMs: null,
    error: null,
  });
  assert.equal(claim2.claimed, true);
  // Operation already completed in journal before crash
  operations.set(opAlreadySent, {
    requestId: opAlreadySent,
    sessionId: 'codex.src.target',
    state: 'completed',
    receipt: { nativeId: 'codex.src.target', sessionId: 'codex.src.target' },
  });

  const sendsBeforeRestart = sentRequests.length;
  await crashedStore4.close();
  const store4 = await createStore();
  const engine4 = new CronEngine(store4, hostAfterCrash1, {
    now: () => Date.parse(scheduledAt) + 2000,
  });
  await engine4.start();
  await engine4.waitForIdle();
  assert.equal(
    sentRequests.length,
    sendsBeforeRestart,
    'must NEVER re-send when journal already records the operation',
  );
  const runs = await store4.listRuns(periodicJob.id, 10);
  assert.equal(runs[0]?.status, 'succeeded');
  assert.equal((await store4.requireJob(periodicJob.id)).runCount, 1);
  await engine4.close();
}

test('E18 (SQLite): atomic claim, crash recovery via journal without loss or duplicate send, and inFlightJobs finally release', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-cron-e18-sqlite-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  await runAtomicClaimAndCrashRecoverySuite('sqlite', async () => new CronStore(dir));

  // Verify inFlightJobs is ALWAYS released even if claimManualRun throws inside executeManualRun.
  const store = new CronStore(dir);
  t.after(() => store.close());
  let shouldThrow = true;
  const throwingStore: CronStoreLike = Object.assign(Object.create(store), {
    claimManualRun: (input: Parameters<CronStore['claimManualRun']>[0]) => {
      if (shouldThrow) {
        shouldThrow = false;
        throw new Error('simulated_db_lock_failure');
      }
      return store.claimManualRun(input);
    },
  });
  const engine = new CronEngine(throwingStore, makeCronHost(), {
    now: () => Date.parse('2026-12-27T12:00:00.000Z'),
  });
  await engine.start();
  t.after(() => engine.close());

  const job = await engine.createJob({
    name: 'Manual retry test',
    kind: 'cron',
    cron: '0 * * * *',
    timezone: 'UTC',
    targetMode: 'existing-session',
    sessionId: 'codex.src.target',
    prompt: 'Ping',
  });

  await assert.rejects(() => engine.runJobNow(job.id), /simulated_db_lock_failure/);
  assert.deepEqual(
    engine.diagnostics().inFlightJobIds,
    [],
    'inFlightJobs must be released when insertRun throws',
  );

  // Subsequent manual run must succeed cleanly (not stuck as skipped).
  const { run } = await engine.runJobNow(job.id);
  assert.equal(run.status, 'succeeded');
  assert.deepEqual(engine.diagnostics().inFlightJobIds, []);
});

test('E18 (PGlite): dual concurrent CronEngine schedulers claim due occurrence strictly once + crash recovery parity', async (t) => {
  const pg = new PGlite();

  const dbCtx = makePgliteContext(pg, 'cron_e18');
  const openPgStore = async () => {
    const store = new PostgresCronStore(dbCtx);
    await store.init();
    return store;
  };

  await runAtomicClaimAndCrashRecoverySuite('pglite', openPgStore);

  // Dual-scheduler contention on the same PGlite database: both tick simultaneously!
  let nowMs = Date.parse('2026-12-27T14:00:00.000Z');
  const storeA = await openPgStore();
  const storeB = await openPgStore();
  const sentPrompts: string[] = [];
  const host = makeCronHost({
    onSend: async (sessionId, text) => {
      sentPrompts.push(text);
      return { nativeId: sessionId, sessionId };
    },
  });

  const engineA = new CronEngine(storeA, host, { now: () => nowMs });
  const engineB = new CronEngine(storeB, host, { now: () => nowMs });
  await engineA.start();
  await engineB.start();
  t.after(async () => {
    await engineA.close();
    await engineB.close();
  });
  t.after(() => pg.close());

  const job = await engineA.createJob({
    name: 'Dual PG Contention Once',
    kind: 'once',
    runAt: '2026-12-27T14:05:00.000Z',
    timezone: 'UTC',
    targetMode: 'existing-session',
    sessionId: 'codex.src.target',
    prompt: 'Exactly once across dual PG schedulers',
  });

  nowMs = Date.parse('2026-12-27T14:05:00.000Z');
  await Promise.all([engineA.tick(), engineB.tick()]);
  await Promise.all([engineA.waitForIdle(), engineB.waitForIdle()]);

  assert.equal(sentPrompts.length, 1, 'dual PG schedulers must send strictly once');
  const runs = await storeA.listRuns(job.id, 10);
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.status, 'succeeded');
});

test('R1 P1-2: concurrent tick() and runJobNow() on the same job send strictly once and release ownership-tokenized inFlightJobs cleanly', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-cron-r1-p1-2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const baseStore = new CronStore(dir);
  t.after(() => baseStore.close());
  // Add an async yield inside claimDueOccurrence to maximize race overlap with runJobNow().
  const asyncStore: CronStoreLike = Object.assign(Object.create(baseStore), {
    claimDueOccurrence: async (input: Parameters<CronStore['claimDueOccurrence']>[0]) => {
      await new Promise((r) => setTimeout(r, 20));
      return baseStore.claimDueOccurrence(input);
    },
  });

  let nowMs = Date.parse('2026-12-27T15:00:00.000Z');
  let sendCount = 0;
  const host = makeCronHost({
    onSend: async (sessionId) => {
      sendCount += 1;
      await new Promise((r) => setTimeout(r, 30));
      return { nativeId: sessionId, sessionId };
    },
  });

  const engine = new CronEngine(asyncStore, host, { now: () => nowMs });
  await engine.start();
  t.after(() => engine.close());

  const job = await engine.createJob({
    name: 'Tick vs Manual Race',
    kind: 'cron',
    cron: '*/5 * * * *',
    timezone: 'UTC',
    targetMode: 'existing-session',
    sessionId: 'codex.src.target',
    prompt: 'No double-send on tick + runJobNow race',
  });

  nowMs = Date.parse(job.nextRunAt!);
  const [, manualResult] = await Promise.all([engine.tick(), engine.runJobNow(job.id)]);
  await engine.waitForIdle();

  assert.equal(sendCount, 1, 'concurrent tick() + runJobNow() must send strictly once');
  assert.deepEqual(engine.diagnostics().inFlightJobIds, []);
  const runs = baseStore.listRuns(job.id, 10);
  const succeeded = runs.filter((r) => r.status === 'succeeded');
  const skipped = runs.filter((r) => r.status === 'skipped');
  assert.equal(succeeded.length, 1);
  assert.equal(skipped.length, 1);
  assert.ok(manualResult.run.status === 'skipped' || manualResult.run.status === 'succeeded');
});

test('R1 P1-3 (PGlite): concurrent normal settlement and startup recovery on maxRuns=2 increment runCount strictly once and keep job enabled', async (t) => {
  const pg = new PGlite();
  t.after(() => pg.close());

  const dbCtx = makePgliteContext(pg, 'cron_r1_p1_3');
  const storeA = new PostgresCronStore(dbCtx);
  const storeB = new PostgresCronStore(dbCtx);
  await storeA.init();
  await storeB.init();

  const startMs = Date.parse('2026-12-27T16:00:00.000Z');
  const engineSetup = new CronEngine(storeA, makeCronHost(), { now: () => startMs });
  await engineSetup.start();
  const job = await engineSetup.createJob({
    name: 'MaxRuns=2 Race Guard',
    kind: 'cron',
    cron: '*/10 * * * *',
    timezone: 'UTC',
    targetMode: 'existing-session',
    sessionId: 'codex.src.target',
    prompt: 'Count strictly once',
    maxRuns: 2,
  });
  await engineSetup.close();

  const store1 = new PostgresCronStore(dbCtx);
  const store2 = new PostgresCronStore(dbCtx);
  await store1.init();
  await store2.init();

  const scheduledAt = job.nextRunAt!;
  const opId = 'op-p1-3-double-settle';
  const claimed = await store1.claimDueOccurrence({
    jobId: job.id,
    scheduledAt,
    nextRunAt: '2026-12-27T16:20:00.000Z',
    nextEnabled: true,
    operationId: opId,
    status: 'running',
    sessionId: 'codex.src.target',
    payload: snapshotJobPayload(job),
    startedAt: scheduledAt,
    finishedAt: null,
    durationMs: null,
    error: null,
  });
  assert.equal(claimed.claimed, true);

  const operations = new Map<string, PluginOperationRecord>([
    [
      opId,
      {
        requestId: opId,
        sessionId: 'codex.src.target',
        state: 'completed',
        receipt: { nativeId: 'codex.src.target', sessionId: 'codex.src.target' },
      },
    ],
  ]);
  const recoveryHost = makeCronHost({ operations });

  // Race instance A normal settlement against instance B startup recovery concurrently!
  const [settleA, recoverB] = await Promise.all([
    store1.settleRunningRun({
      runId: claimed.run.id,
      delivered: true,
      status: 'succeeded',
      sessionId: 'codex.src.target',
      requestId: opId,
      finishedAt: '2026-12-27T16:10:05.000Z',
      durationMs: 5000,
      error: null,
      incrementRunCount: true,
    }),
    recoverRunningCronRuns({
      store: store2,
      host: recoveryHost,
      now: () => Date.parse('2026-12-27T16:10:05.000Z'),
      misfireGraceMs: 60_000,
    }),
  ]);

  // Exactly one side wins the transition out of `running`.
  assert.equal(Number(settleA.settled) + recoverB.reconciledCount, 1);

  const finalJob = await store1.requireJob(job.id);
  assert.equal(finalJob.runCount, 1, 'runCount must increment strictly once');
  assert.equal(finalJob.enabled, true, 'job with maxRuns=2 must remain enabled after 1 run');
  assert.equal(finalJob.nextRunAt, '2026-12-27T16:20:00.000Z');
});

test('R1 P1-4 & P2-2: recovery uses immutable persisted run payload snapshot, rejects legacy snapshotless resend, and evaluates misfire grace against persisted scheduledAt', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-cron-r1-p1-4-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const pg = new PGlite();
  t.after(() => pg.close());
  const dbCtx = makePgliteContext(pg, 'cron_r1_p1_4');

  const openStores = async () => [
    { label: 'sqlite', open: async (): Promise<CronStoreLike> => new CronStore(dir) },
    {
      label: 'pglite',
      open: async (): Promise<CronStoreLike> => {
        const s = new PostgresCronStore(dbCtx);
        await s.init();
        return s;
      },
    },
  ];

  for (const backend of await openStores()) {
    const baseMs = Date.parse('2026-12-27T17:00:00.000Z');
    const store1 = await backend.open();
    const engine1 = new CronEngine(store1, makeCronHost(), { now: () => baseMs });
    await engine1.start();

    // Job A: P1-4 immutable snapshot check
    const jobA = await engine1.createJob({
      name: `${backend.label} snapshot job`,
      kind: 'once',
      runAt: '2026-12-27T17:05:00.000Z',
      timezone: 'UTC',
      targetMode: 'existing-session',
      sessionId: 'codex.src.target-orig',
      prompt: 'ORIGINAL PROMPT',
    });

    // Job B: P1-4 legacy missing snapshot must NOT re-send with current job
    const jobB = await engine1.createJob({
      name: `${backend.label} legacy snapshotless job`,
      kind: 'once',
      runAt: '2026-12-27T17:06:00.000Z',
      timezone: 'UTC',
      targetMode: 'existing-session',
      sessionId: 'codex.src.target-orig',
      prompt: 'SHOULD NOT SEND WITHOUT SNAPSHOT',
    });

    // Job C: P2-2 misfire grace evaluated strictly from persisted scheduledAt
    // scheduledAt = 17:10:00, claimed at 17:10:59 (+59s), restarted at 17:11:01 (+61s > 60s grace)
    const jobC = await engine1.createJob({
      name: `${backend.label} scheduledAt grace job`,
      kind: 'once',
      runAt: '2026-12-27T17:10:00.000Z',
      timezone: 'UTC',
      targetMode: 'existing-session',
      sessionId: 'codex.src.target-orig',
      prompt: 'SHOULD SKIP AFTER 61S FROM SCHEDULED_AT',
      misfirePolicy: 'skip',
    });
    await engine1.close();

    const crashedStore2 = await backend.open();
    // Claim Job A with original snapshot, then mutate Job A's sessionId & prompt before restart!
    const claimA = await crashedStore2.claimDueOccurrence({
      jobId: jobA.id,
      scheduledAt: '2026-12-27T17:05:00.000Z',
      nextRunAt: null,
      nextEnabled: false,
      operationId: `op-p1-4-a-${backend.label}`,
      status: 'running',
      sessionId: 'codex.src.target-orig',
      payload: snapshotJobPayload(jobA),
      startedAt: '2026-12-27T17:05:01.000Z',
      finishedAt: null,
      durationMs: null,
      error: null,
    });
    assert.equal(claimA.claimed, true);
    assert.equal(claimA.run.scheduledAt, '2026-12-27T17:05:00.000Z');
    await crashedStore2.updateJob(jobA.id, {
      name: jobA.name,
      enabled: false,
      kind: jobA.kind,
      cron: jobA.cron,
      runAt: jobA.runAt,
      timezone: jobA.timezone,
      targetMode: 'existing-session',
      sessionId: 'codex.src.target-MUTATED',
      agent: null,
      cwd: null,
      deviceId: null,
      prompt: 'MUTATED PROMPT',
      permissionMode: null,
      maxRuns: null,
      misfirePolicy: jobA.misfirePolicy,
      nextRunAt: null,
      nowIso: '2026-12-27T17:05:02.000Z',
    });

    // Claim Job B WITHOUT payload snapshot (simulating pre-migration legacy running row)
    const claimB = await crashedStore2.claimDueOccurrence({
      jobId: jobB.id,
      scheduledAt: '2026-12-27T17:06:00.000Z',
      nextRunAt: null,
      nextEnabled: false,
      operationId: `op-p1-4-b-${backend.label}`,
      status: 'running',
      sessionId: 'codex.src.target-orig',
      payload: null,
      startedAt: '2026-12-27T17:06:01.000Z',
      finishedAt: null,
      durationMs: null,
      error: null,
    });
    assert.equal(claimB.claimed, true);

    // Claim Job C at +59s after scheduledAt
    const claimC = await crashedStore2.claimDueOccurrence({
      jobId: jobC.id,
      scheduledAt: '2026-12-27T17:10:00.000Z',
      nextRunAt: null,
      nextEnabled: false,
      operationId: `op-p2-2-c-${backend.label}`,
      status: 'running',
      sessionId: 'codex.src.target-orig',
      payload: snapshotJobPayload(jobC),
      startedAt: '2026-12-27T17:10:59.000Z',
      finishedAt: null,
      durationMs: null,
      error: null,
    });
    assert.equal(claimC.claimed, true);
    assert.equal(claimC.run.scheduledAt, '2026-12-27T17:10:00.000Z');

    // Restart at 17:11:01 (2s after Job C startedAt, 61s after Job C scheduledAt!)
    const sent: Array<{ sessionId: string; prompt: string; requestId: string }> = [];
    const restartHost = makeCronHost({
      onSend: async (sessionId, prompt, requestId) => {
        sent.push({ sessionId, prompt, requestId });
        return { nativeId: sessionId, sessionId };
      },
    });
    // Override listSessions so target-orig is idle
    restartHost.listSessions = async () => ({
      sessions: [
        {
          id: 'codex.src.target-orig',
          nativeId: 'target-orig',
          agent: 'codex',
          title: 'Orig',
          cwd: '/tmp',
          updatedAt: '2026-12-27T00:00:00.000Z',
          activity: { state: 'idle' },
        },
        {
          id: 'codex.src.target-MUTATED',
          nativeId: 'target-mutated',
          agent: 'codex',
          title: 'Mutated',
          cwd: '/tmp',
          updatedAt: '2026-12-27T00:00:00.000Z',
          activity: { state: 'idle' },
        },
      ],
      issues: [],
    });

    // Note: Job A uses misfirePolicy='skip' by default, so run A recovery at 17:05:10 first,
    // or verify Job A with run-once / within grace: let's set now = 17:11:01 and test C's grace,
    // while giving Job A a dedicated recovery window below.
    // Update Job A misfirePolicy to 'run-once' so it resumes at 17:11:01 using its ORIGINAL snapshot!
    await crashedStore2.updateJob(jobA.id, {
      name: jobA.name,
      enabled: false,
      kind: jobA.kind,
      cron: jobA.cron,
      runAt: jobA.runAt,
      timezone: jobA.timezone,
      targetMode: 'existing-session',
      sessionId: 'codex.src.target-MUTATED',
      agent: null,
      cwd: null,
      deviceId: null,
      prompt: 'MUTATED PROMPT',
      permissionMode: null,
      maxRuns: null,
      misfirePolicy: 'run-once',
      nextRunAt: null,
      nowIso: '2026-12-27T17:05:03.000Z',
    });
    await crashedStore2.updateJob(jobB.id, {
      name: jobB.name,
      enabled: false,
      kind: jobB.kind,
      cron: jobB.cron,
      runAt: jobB.runAt,
      timezone: jobB.timezone,
      targetMode: 'existing-session',
      sessionId: 'codex.src.target-MUTATED',
      agent: null,
      cwd: null,
      deviceId: null,
      prompt: 'MUTATED PROMPT B',
      permissionMode: null,
      maxRuns: null,
      misfirePolicy: 'run-once',
      nextRunAt: null,
      nowIso: '2026-12-27T17:06:02.000Z',
    });

    await crashedStore2.close();
    const store2 = await backend.open();
    const engineRestart = new CronEngine(store2, restartHost, {
      now: () => Date.parse('2026-12-27T17:11:01.000Z'),
      misfireGraceMs: 60_000,
    });
    await engineRestart.start();
    await engineRestart.waitForIdle();

    // Only Job A resumes, strictly with ORIGINAL sessionId + ORIGINAL prompt + original operationId!
    assert.deepEqual(sent, [
      {
        sessionId: 'codex.src.target-orig',
        prompt: 'ORIGINAL PROMPT',
        requestId: `op-p1-4-a-${backend.label}`,
      },
    ]);

    // Job B (missing payload snapshot) is failed cleanly without resending
    const runsB = await store2.listRuns(jobB.id, 10);
    assert.equal(runsB[0]?.status, 'failed');
    assert.match(runsB[0]?.error ?? '', /missing immutable run payload snapshot/);

    // Job C (claimed at +59s, restarted at +61s after scheduledAt) is skipped (not sent)
    const runsC = await store2.listRuns(jobC.id, 10);
    assert.equal(runsC[0]?.status, 'skipped');
    assert.equal(runsC[0]?.scheduledAt, '2026-12-27T17:10:00.000Z');

    await engineRestart.close();
  }
});

test('R2 P1-A (SQLite & PGlite): claimDueOccurrence snapshots locked latest job row inside transaction after scan-time edit/rebind', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-cron-r2-p1-a-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const pg = new PGlite();
  t.after(() => pg.close());
  const dbCtx = makePgliteContext(pg, 'cron_r2_p1_a');

  const backends: Array<{ label: string; open: () => Promise<CronStoreLike> }> = [
    { label: 'sqlite', open: async () => new CronStore(dir) },
    {
      label: 'pglite',
      open: async () => {
        const s = new PostgresCronStore(dbCtx);
        await s.init();
        return s;
      },
    },
  ];

  for (const backend of backends) {
    let nowMs = Date.parse('2026-12-27T18:00:00.000Z');
    const baseStore = await backend.open();
    let mutatedBeforeClaim = false;
    let targetJobId = '';
    const sent: Array<{ sessionId: string; prompt: string }> = [];

    const host = makeCronHost({
      onSend: async (sessionId, prompt) => {
        sent.push({ sessionId, prompt });
        return { nativeId: sessionId, sessionId };
      },
    });
    host.listSessions = async () => ({
      sessions: [
        {
          id: 'codex.src.session-old',
          nativeId: 'old',
          agent: 'codex',
          title: 'Old',
          cwd: '/tmp',
          updatedAt: '2026-12-27T00:00:00.000Z',
          activity: { state: 'idle' },
        },
        {
          id: 'codex.src.session-rebound',
          nativeId: 'rebound',
          agent: 'codex',
          title: 'Rebound',
          cwd: '/tmp',
          updatedAt: '2026-12-27T00:00:00.000Z',
          activity: { state: 'idle' },
        },
      ],
      issues: [],
    });

    // Intercept listDueJobs to simulate another instance/rebind mutating sessionId & prompt
    // (preserving nextRunAt) AFTER tick() scanned dueJobs and BEFORE claimDueOccurrence enters TX.
    const racingStore: CronStoreLike = Object.assign(Object.create(baseStore), {
      listDueJobs: async (nowIso: string) => {
        const due = await baseStore.listDueJobs(nowIso);
        if (!mutatedBeforeClaim && due.some((j) => j.id === targetJobId)) {
          mutatedBeforeClaim = true;
          const cur = await baseStore.requireJob(targetJobId);
          await baseStore.updateJob(targetJobId, {
            name: cur.name,
            enabled: cur.enabled,
            kind: cur.kind,
            cron: cur.cron,
            runAt: cur.runAt,
            timezone: cur.timezone,
            targetMode: 'existing-session',
            sessionId: 'codex.src.session-rebound',
            agent: null,
            cwd: null,
            deviceId: null,
            prompt: 'UPDATED PROMPT BEFORE CLAIM',
            permissionMode: null,
            maxRuns: cur.maxRuns,
            misfirePolicy: cur.misfirePolicy,
            nextRunAt: cur.nextRunAt,
            nowIso: '2026-12-27T18:04:59.000Z',
          });
        }
        return due;
      },
    });

    const engine = new CronEngine(racingStore, host, { now: () => nowMs });
    await engine.start();
    const job = await engine.createJob({
      name: `${backend.label} P1-A race`,
      kind: 'once',
      runAt: '2026-12-27T18:05:00.000Z',
      timezone: 'UTC',
      targetMode: 'existing-session',
      sessionId: 'codex.src.session-old',
      prompt: 'STALE SCAN PROMPT',
    });
    targetJobId = job.id;

    nowMs = Date.parse('2026-12-27T18:05:00.000Z');
    await engine.tick();
    await engine.waitForIdle();

    assert.equal(mutatedBeforeClaim, true);
    assert.deepEqual(sent, [
      { sessionId: 'codex.src.session-rebound', prompt: 'UPDATED PROMPT BEFORE CLAIM' },
    ]);
    const runs = await baseStore.listRuns(job.id, 10);
    assert.equal(runs[0]?.sessionId, 'codex.src.session-rebound');
    assert.equal(runs[0]?.status, 'succeeded');

    await engine.close();
  }
});

test('R2 P1-B (SQLite & PGlite): recovery does NOT preempt active submitted operation; live owner settles maxRuns=1 cleanly and blocks next tick', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-cron-r2-p1-b-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const pg = new PGlite();
  t.after(() => pg.close());
  const dbCtx = makePgliteContext(pg, 'cron_r2_p1_b');

  const backends: Array<{ label: string; open: () => Promise<CronStoreLike> }> = [
    { label: 'sqlite', open: async () => new CronStore(dir) },
    {
      label: 'pglite',
      open: async () => {
        const s = new PostgresCronStore(dbCtx);
        await s.init();
        return s;
      },
    },
  ];

  for (const backend of backends) {
    let nowMs = Date.parse('2026-12-27T19:00:00.000Z');
    const storeA = await backend.open();
    const storeB = await backend.open();
    const operations = new Map<string, PluginOperationRecord>();
    let releaseSendA!: () => void;
    let sendAStarted!: () => void;
    const sendAStartedPromise = new Promise<void>((r) => {
      sendAStarted = r;
    });
    const sendCalls: string[] = [];

    const hostA = makeCronHost({
      operations,
      onSend: async (sessionId, _prompt, requestId) => {
        sendCalls.push(requestId);
        // Journal marks operation actively `submitted` while send is in-flight
        operations.set(requestId, {
          requestId,
          sessionId,
          state: 'submitted',
        });
        sendAStarted();
        await new Promise<void>((resolve) => {
          releaseSendA = resolve;
        });
        const receipt = { nativeId: sessionId, sessionId };
        operations.set(requestId, {
          requestId,
          sessionId,
          state: 'completed',
          receipt,
        });
        return receipt;
      },
    });
    const hostB = makeCronHost({
      operations,
      onSend: async (sessionId, _prompt, requestId) => {
        sendCalls.push(requestId);
        return { nativeId: sessionId, sessionId };
      },
    });

    const engineA = new CronEngine(storeA, hostA, { now: () => nowMs });
    await engineA.start();
    const job = await engineA.createJob({
      name: `${backend.label} P1-B maxRuns=1`,
      kind: 'cron',
      cron: '*/5 * * * *',
      timezone: 'UTC',
      targetMode: 'existing-session',
      sessionId: 'codex.src.target',
      prompt: 'Run strictly once',
      maxRuns: 1,
    });

    // Instance A claims & starts sending (op.state === 'submitted')
    nowMs = Date.parse(job.nextRunAt!);
    await engineA.tick();
    await sendAStartedPromise;

    // Instance B starts recovery while A is actively `submitted` -> MUST NOT preempt CAS to failed!
    const recovery = await recoverRunningCronRuns({
      store: storeB,
      host: hostB,
      now: () => nowMs + 1000,
      misfireGraceMs: 60_000,
    });
    assert.equal(recovery.reconciledCount, 0);
    assert.equal(recovery.runsToResume.length, 0);
    const runsMidFlight = await storeB.listRuns(job.id, 10);
    assert.equal(runsMidFlight[0]?.status, 'running');

    // Now release A to finish normally
    releaseSendA();
    await engineA.waitForIdle();

    const finalJob = await storeA.requireJob(job.id);
    const finalRuns = await storeA.listRuns(job.id, 10);
    assert.equal(finalRuns[0]?.status, 'succeeded');
    assert.equal(finalJob.runCount, 1);
    assert.equal(finalJob.enabled, false);
    assert.equal(finalJob.nextRunAt, null);

    // Advance past next schedule window -> must NOT fire again!
    nowMs += 10 * 60_000;
    await engineA.tick();
    await engineA.waitForIdle();
    assert.equal(sendCalls.length, 1, 'maxRuns=1 job must never fire a second time');

    await engineA.close();
    await storeB.close();
  }
});
