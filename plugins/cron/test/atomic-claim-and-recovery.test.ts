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
  const store2 = await createStore();
  const claimed = await store2.claimDueOccurrence({
    jobId: onceJob.id,
    scheduledAt: '2026-12-27T10:05:00.000Z',
    nextRunAt: null,
    nextEnabled: false,
    operationId: 'op-once-crash-before-send',
    status: 'running',
    sessionId: 'codex.src.target',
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

  const store4 = await createStore();
  const scheduledAt = periodicJob.nextRunAt!;
  const opAlreadySent = 'op-already-in-journal';
  const claim2 = await store4.claimDueOccurrence({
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

  // Verify inFlightJobs is ALWAYS released even if insertRun throws inside executeJob.
  const store = new CronStore(dir);
  t.after(() => store.close());
  let shouldThrow = true;
  const throwingStore: CronStoreLike = Object.assign(Object.create(store), {
    insertRun: (input: Parameters<CronStore['insertRun']>[0]) => {
      if (shouldThrow) {
        shouldThrow = false;
        throw new Error('simulated_db_lock_failure');
      }
      return store.insertRun(input);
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
  t.after(() => pg.close());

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
