import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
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
import { editorPatch, toDatetimeLocalValue } from '../src/web/editor-form.ts';
import { CronEngine } from '../src/engine.ts';
import { CronStore, cronDatabaseFile, resolveCronDataDir } from '../src/store.ts';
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
  online?: () => boolean;
  onListSessions?: () => Promise<void>;
  onSend?: (
    sessionId: string,
    prompt: string,
    requestId: string,
  ) => Promise<{ nativeId: string; sessionId: string; turnStatus?: 'failed' }>;
}): PierPluginServerHost {
  const operations = overrides?.operations ?? new Map<string, PluginOperationRecord>();
  return {
    stateDir: '/tmp',
    options: {},
    listSessions: async () => {
      if (overrides?.onListSessions) await overrides.onListSessions();
      return {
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
      };
    },
    sendSystemMessage: async (sessionId: string, text: string, requestId: string) => {
      if (overrides?.onSend) return overrides.onSend(sessionId, text, requestId);
      const receipt = { nativeId: sessionId, sessionId };
      operations.set(requestId, { requestId, sessionId, state: 'completed', receipt });
      return receipt;
    },
    createSession: async (input: { agent: string; cwd: string; text: string }) => ({
      nativeId: 'created-1',
      sessionId: `${input.agent}.src.created-1`,
    }),
    readOperation: async (requestId: string) => operations.get(requestId),
    permissionModes: () => [],
    emitPluginEvent: () => {},
    notifyWorkspaceChange: () => {},
    log: () => {},
  } as unknown as PierPluginServerHost;
}

async function openDualBackends(
  t: test.TestContext,
  prefix: string,
  schema: string,
): Promise<
  Array<{
    label: string;
    open: () => Promise<CronStoreLike>;
    setLeaseDeadline: (runId: string, deadline: number) => Promise<void>;
  }>
> {
  const dir = mkdtempSync(join(tmpdir(), `pier-cron-${prefix}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pg = new PGlite();
  t.after(() => pg.close());
  const dbCtx = makePgliteContext(pg, schema);
  return [
    {
      label: 'sqlite',
      open: async () => new CronStore(dir),
      async setLeaseDeadline(id, deadline) {
        const db = new DatabaseSync(join(resolveCronDataDir(dir), cronDatabaseFile));
        try {
          db.prepare('UPDATE cron_runs SET lease_until = ? WHERE id = ?').run(deadline, id);
        } finally {
          db.close();
        }
      },
    },
    {
      label: 'pglite',
      async setLeaseDeadline(id, deadline) {
        await pg.query(`UPDATE "${schema}".pier_cron_runs SET lease_until = $1 WHERE id = $2`, [
          deadline,
          id,
        ]);
      },
      open: async () => {
        const store = new PostgresCronStore(dbCtx);
        await store.init();
        return store;
      },
    },
  ];
}

test('P1-1 (SQLite & PGlite): non-schedule PATCH while one-shot is in flight preserves nextRunAt=null and never causes 0ms spin loop', async (t) => {
  const backends = await openDualBackends(t, 'p1-1-edit-inflight', 'cron_p1_1_edit_inflight');

  for (const backend of backends) {
    let nowMs = Date.parse('2026-12-31T10:00:00.000Z');
    let releaseSend!: () => void;
    let sendStarted!: () => void;
    let blockNextSend = false;
    let sendCount = 0;
    let claimCalls = 0;

    const baseStore = await backend.open();
    const instrumentedStore: CronStoreLike = Object.assign(Object.create(baseStore), {
      claimDueOccurrence: (input: Parameters<CronStoreLike['claimDueOccurrence']>[0]) => {
        claimCalls += 1;
        return baseStore.claimDueOccurrence(input);
      },
    });

    const host = makeCronHost({
      onSend: async (sessionId) => {
        sendCount += 1;
        if (blockNextSend) {
          blockNextSend = false;
          sendStarted();
          await new Promise<void>((resolve) => {
            releaseSend = resolve;
          });
        }
        return { nativeId: 'target', sessionId };
      },
    });

    const engine = new CronEngine(instrumentedStore, host, { now: () => nowMs });
    await engine.start();

    const job = await engine.createJob({
      name: `${backend.label} in-flight rename`,
      kind: 'once',
      runAt: '2026-12-31T10:05:00.000Z',
      timezone: 'UTC',
      targetMode: 'existing-session',
      sessionId: 'codex.src.target',
      prompt: 'One-shot payload',
    });

    const sendStartedPromise = new Promise<void>((resolve) => {
      sendStarted = resolve;
    });
    blockNextSend = true;
    nowMs = Date.parse('2026-12-31T10:05:00.000Z');
    await engine.tick();
    await sendStartedPromise;

    const inFlightJob = await baseStore.requireJob(job.id);
    assert.equal(inFlightJob.enabled, true);
    assert.equal(inFlightJob.nextRunAt, null);

    // 1. Minimal non-schedule PATCH (name only) while in flight must keep nextRunAt=null
    const renamed = await engine.updateJob(job.id, { name: `${backend.label} renamed mid-flight` });
    assert.equal(renamed.name, `${backend.label} renamed mid-flight`);
    assert.equal(
      renamed.nextRunAt,
      null,
      `${backend.label}: non-schedule PATCH must preserve DB nextRunAt=null`,
    );
    assert.equal(engine.diagnostics().hasActiveTimer, false);
    assert.equal(engine.diagnostics().scheduledForMs, null);

    // 2. Full-form PATCH with unchanged schedule fields (as sent by web editor) must also preserve nextRunAt=null
    const fullRenamed = await engine.updateJob(job.id, {
      name: `${backend.label} full-form renamed`,
      enabled: true,
      kind: 'once',
      runAt: job.runAt,
      timezone: job.timezone,
      targetMode: 'existing-session',
      sessionId: 'codex.src.target',
      prompt: 'Updated prompt',
    });
    assert.equal(fullRenamed.nextRunAt, null);
    assert.equal(engine.diagnostics().hasActiveTimer, false);

    // Release in-flight delivery -> settlement must finalize cleanly to enabled=false, nextRunAt=null
    releaseSend();
    await engine.waitForIdle();

    const settled = await baseStore.requireJob(job.id);
    assert.equal(settled.enabled, false, `${backend.label}: settled once job must be disabled`);
    assert.equal(settled.nextRunAt, null);
    assert.equal(settled.runCount, 1);
    assert.equal(settled.lastStatus, 'succeeded');
    assert.equal(sendCount, 1);

    // Verify no 0ms spin loop after settlement
    const claimsAfterSettle = claimCalls;
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(claimCalls, claimsAfterSettle, `${backend.label}: must not spin-claim at 0ms`);
    assert.equal(engine.diagnostics().hasActiveTimer, false);

    // Explicit future re-enable / reschedule still works and computes fresh nextRunAt
    const rescheduled = await engine.updateJob(job.id, {
      enabled: true,
      runAt: '2026-12-31T12:00:00.000Z',
    });
    assert.equal(rescheduled.enabled, true);
    assert.equal(rescheduled.nextRunAt, '2026-12-31T12:00:00.000Z');
    assert.equal(engine.diagnostics().scheduledForMs, Date.parse('2026-12-31T12:00:00.000Z'));

    await engine.close();
  }
});

test('P1-2 (SQLite & PGlite): delivered manual run with turnStatus="failed" cancels pending one-shot retries in live dispatch and crash recovery', async (t) => {
  const backends = await openDualBackends(t, 'p1-2-turn-failed', 'cron_p1_2_turn_failed');

  for (const backend of backends) {
    let nowMs = Date.parse('2026-12-31T11:00:00.000Z');
    let mode: 'busy' | 'turn_failed' | 'ok' = 'busy';
    const sentRequests: string[] = [];
    const operations = new Map<string, PluginOperationRecord>();

    const makeHost = () =>
      makeCronHost({
        operations,
        onSend: async (sessionId, _prompt, requestId) => {
          sentRequests.push(requestId);
          if (mode === 'busy') {
            throw new PierError('session_busy', 'Target session is currently busy (running)', 409);
          }
          const receipt =
            mode === 'turn_failed'
              ? { nativeId: 'target', sessionId, turnStatus: 'failed' as const }
              : { nativeId: 'target', sessionId };
          operations.set(requestId, { requestId, sessionId, state: 'completed', receipt });
          return receipt;
        },
      });

    // Part A: Live manual run delivers prompt but runtime reports turnStatus='failed' (default maxRuns=null)
    const store1 = await backend.open();
    const engine1 = new CronEngine(store1, makeHost(), {
      now: () => nowMs,
      onceBusyRetryBaseDelayMs: 15_000,
      onceBusyRetryMaxDelayMs: 60_000,
      onceBusyRetryWindowMs: 10 * 60_000,
    });
    await engine1.start();

    const jobA = await engine1.createJob({
      name: `${backend.label} manual turnStatus=failed`,
      kind: 'once',
      runAt: '2026-12-31T11:01:00.000Z',
      timezone: 'UTC',
      targetMode: 'existing-session',
      sessionId: 'codex.src.target',
      prompt: 'Do not duplicate on failed turn',
    });
    assert.equal(jobA.maxRuns, null);

    // Scheduled attempt hits busy -> enters retry backoff at 11:01:15
    nowMs = Date.parse('2026-12-31T11:01:00.000Z');
    await engine1.tick();
    await engine1.waitForIdle();
    const retryingA = await store1.requireJob(jobA.id);
    assert.equal(retryingA.enabled, true);
    assert.equal(retryingA.retryCount, 1);
    assert.equal(retryingA.nextRunAt, '2026-12-31T11:01:15.000Z');

    // Manual run delivers message, runtime returns turnStatus='failed'
    mode = 'turn_failed';
    nowMs = Date.parse('2026-12-31T11:01:05.000Z');
    const manualRes = await engine1.runJobNow(jobA.id);
    assert.equal(manualRes.run.status, 'failed', `${backend.label}: run must stay marked failed`);
    assert.match(
      manualRes.run.error ?? '',
      /Prompt delivered, but target runtime reported a failed turn/i,
    );
    assert.equal(manualRes.run.sessionId, 'codex.src.target');
    assert.equal(
      manualRes.job.enabled,
      false,
      `${backend.label}: delivered manual run must cancel pending retry schedule`,
    );
    assert.equal(manualRes.job.nextRunAt, null);
    assert.equal(manualRes.job.retryCount, 0);
    assert.equal(manualRes.job.runCount, 1);
    assert.equal(manualRes.job.lastStatus, 'failed');

    // Advance past former retry slot -> must NOT send a duplicate message!
    const sendsAfterManualA = sentRequests.length;
    mode = 'ok';
    nowMs = Date.parse('2026-12-31T11:01:15.000Z');
    await engine1.tick();
    await engine1.waitForIdle();
    assert.equal(
      sentRequests.length,
      sendsAfterManualA,
      `${backend.label}: scheduled retry must not re-send after delivered turnStatus=failed`,
    );

    // Part B: Crash recovery (recovery.ts) after manual run delivered with turnStatus='failed'
    // Covers BOTH atomic claimManualRun rows (heldNextRunAt) and legacy unheld running manual rows.
    for (const variant of ['claimed', 'legacy'] as const) {
      mode = 'busy';
      const baseTime = variant === 'claimed' ? '11:10:00.000Z' : '11:20:00.000Z';
      const retryTime = variant === 'claimed' ? '11:10:15.000Z' : '11:20:15.000Z';
      nowMs = Date.parse(`2026-12-31T${baseTime}`) - 60_000;

      const storePre = await backend.open();
      const enginePre = new CronEngine(storePre, makeHost(), {
        now: () => nowMs,
        onceBusyRetryBaseDelayMs: 15_000,
      });
      await enginePre.start();
      const jobB = await enginePre.createJob({
        name: `${backend.label} recovery ${variant} turnStatus=failed`,
        kind: 'once',
        runAt: `2026-12-31T${baseTime}`,
        timezone: 'UTC',
        targetMode: 'existing-session',
        sessionId: 'codex.src.target',
        prompt: `Recovery ${variant} delivered failed turn`,
      });

      nowMs = Date.parse(`2026-12-31T${baseTime}`);
      await enginePre.tick();
      await enginePre.waitForIdle();
      assert.equal((await storePre.requireJob(jobB.id)).retryCount, 1);
      assert.equal((await storePre.requireJob(jobB.id)).nextRunAt, `2026-12-31T${retryTime}`);
      await enginePre.close();

      // Simulate manual run in-flight when daemon crashed after journal recorded completed(turnStatus='failed')
      const storeCrash = await backend.open();
      const opId = `op-manual-turn-failed-${backend.label}-${variant}`;
      const startedAt = new Date(Date.parse(`2026-12-31T${baseTime}`) + 5_000).toISOString();
      if (variant === 'claimed') {
        const claim = await storeCrash.claimManualRun({
          jobId: jobB.id,
          operationId: opId,
          startedAt,
        });
        assert.equal(claim.claimed, true);
      } else {
        await storeCrash.insertRun({
          jobId: jobB.id,
          trigger: 'manual',
          status: 'running',
          sessionId: 'codex.src.target',
          requestId: opId,
          startedAt,
          finishedAt: null,
          durationMs: null,
          error: null,
        });
      }

      operations.set(opId, {
        requestId: opId,
        sessionId: 'codex.src.target',
        state: 'completed',
        receipt: { nativeId: 'target', sessionId: 'codex.src.target', turnStatus: 'failed' },
      });

      mode = 'ok';
      nowMs = Date.parse(`2026-12-31T${baseTime}`) + 7_000;
      const sendsBeforeRecovery = sentRequests.length;
      await storeCrash.close();
      const reopened = await backend.open();
      const engineRecovered = new CronEngine(reopened, makeHost(), { now: () => nowMs });
      await engineRecovered.start();

      const recoveredJob = await reopened.requireJob(jobB.id);
      const runs = await reopened.listRuns(jobB.id, 10);
      assert.equal(runs[0]?.status, 'failed');
      assert.equal(
        recoveredJob.enabled,
        false,
        `${backend.label}/${variant}: recovery must cancel pending retries when receipt delivered with turnStatus=failed`,
      );
      assert.equal(recoveredJob.nextRunAt, null);
      assert.equal(recoveredJob.retryCount, 0);
      assert.equal(recoveredJob.runCount, 1);

      // Advance past retry slot -> must NOT send again!
      nowMs = Date.parse(`2026-12-31T${retryTime}`);
      await engineRecovered.tick();
      await engineRecovered.waitForIdle();
      assert.equal(sentRequests.length, sendsBeforeRecovery);
      await engineRecovered.close();
    }

    await engine1.close();
  }
});

function pausePoint() {
  let signal!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    signal = resolve;
  });
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    entered,
    release,
    wait: () => {
      signal();
      return pending;
    },
  };
}

const once = {
  name: 'Retry once',
  kind: 'once',
  runAt: '2026-12-31T15:01:23.456Z',
  timezone: 'UTC',
  targetMode: 'existing-session',
  sessionId: 'codex.src.target',
  prompt: 'One-shot payload',
} as const;
const dueMs = Date.parse(once.runAt);
const retryAt = new Date(dueMs + 15_000).toISOString();

test('P1-1: stale rename after a concurrent claim cannot revive a schedule or round sub-minute timestamps', async (t) => {
  for (const backend of await openDualBackends(t, 'patch-race', 'cron_patch_race')) {
    const store = await backend.open();
    const other = await backend.open();
    const pause = pausePoint();
    const engine = new CronEngine(
      Object.assign(Object.create(store), {
        async updateJob(id: string, input: Parameters<CronStoreLike['updateJob']>[1]) {
          await pause.wait();
          return store.updateJob(id, input);
        },
      }),
      makeCronHost(),
      { now: () => dueMs - 60_000 },
    );
    await engine.start();
    const job = await engine.createJob(once);
    const patch = editorPatch(
      job,
      { ...once, name: 'Renamed', runAt: '2026-12-31T15:01:00.000Z' },
      toDatetimeLocalValue(once.runAt),
    );
    assert.deepEqual(patch, { name: 'Renamed' });
    const rename = engine.updateJob(job.id, patch);
    await pause.entered;
    const claim = await other.claimManualRun({
      jobId: job.id,
      operationId: 'rename-race',
      startedAt: once.runAt,
    });
    assert.equal(claim.claimed, true);
    pause.release();
    const renamed = await rename;
    assert.equal(renamed.nextRunAt, null);
    assert.equal(renamed.runAt, once.runAt);
    assert.equal(engine.diagnostics().hasActiveTimer, false);
    await other.close();
    await engine.close();
  }
});

test('P1-3: two stores on SQLite and PGlite deliver once in both claim orders and after confirmed busy', async (t) => {
  for (const backend of await openDualBackends(t, 'dual-claim', 'cron_dual_claim')) {
    const storeA = await backend.open();
    const storeB = await backend.open();
    let now = dueMs - 60_000;
    let busy = true;
    let online = true;
    let pause: ReturnType<typeof pausePoint> | undefined;
    const delivered: string[] = [];
    const host = () =>
      makeCronHost({
        online: () => online,
        onListSessions: async () => {
          const current = pause;
          pause = undefined;
          await current?.wait();
        },
        onSend: async (sessionId, _prompt, requestId) => {
          if (busy) throw new PierError('session_busy', 'Busy', 409);
          delivered.push(requestId);
          return { nativeId: 'target', sessionId };
        },
      });
    const a = new CronEngine(storeA, host(), { now: () => now });
    const b = new CronEngine(storeB, host(), { now: () => now });
    await a.start();
    await b.start();
    try {
      for (const order of ['manual', 'scheduled', 'busy', 'offline', 'initial'] as const) {
        const label = backend.label + '/' + order;
        delivered.length = 0;
        now = dueMs - 60_000;
        online = true;
        busy = true;
        const job = await a.createJob(once);
        if (order !== 'initial') {
          now = dueMs;
          await a.tick();
          await a.waitForIdle();
          assert.equal((await storeB.requireJob(job.id)).nextRunAt, retryAt, label);
        }
        const deadline = order === 'initial' ? dueMs : Date.parse(retryAt);
        now = deadline - 1_000;
        busy = order === 'busy';
        online = order !== 'offline';
        if (order === 'busy' || order === 'offline') {
          const result = await a.runJobNow(job.id);
          assert.equal(result.run.status, 'failed');
          assert.equal(result.job.nextRunAt, busy ? retryAt : null);
          assert.equal(result.job.retryCount, 1);
          assert.equal(result.job.runCount, busy ? 0 : 1);
          busy = false;
          online = true;
        } else {
          const point = (pause = pausePoint());
          const scheduledFirst = order === 'scheduled';
          if (scheduledFirst) now = deadline;
          const first = scheduledFirst ? b.tick() : a.runJobNow(job.id);
          await point.entered;
          try {
            assert.equal((await storeB.requireJob(job.id)).nextRunAt, null, label);
            now = deadline;
            if (scheduledFirst) {
              const blocked = await a.runJobNow(job.id);
              assert.equal(blocked.run.status, 'skipped', label);
              assert.match(blocked.run.error ?? '', /still in progress/i);
            } else {
              await b.tick();
              await b.waitForIdle();
            }
            assert.equal(delivered.length, 0, label);
          } finally {
            point.release();
            await first;
            await b.waitForIdle();
          }
        }
        now = deadline;
        await b.tick();
        await b.waitForIdle();
        const final = await storeA.requireJob(job.id);
        assert.equal(delivered.length, order === 'offline' ? 0 : 1, label);
        assert.equal(final.enabled, false, label);
        assert.equal(final.nextRunAt, null, label);
        assert.equal(final.runCount, 1, label);
        if (order !== 'offline') assert.equal(final.retryCount, 0, label);
      }
    } finally {
      await a.close();
      await b.close();
    }
  }
});

test('P1-3: only journal-confirmed busy restores a held manual retry in a fresh instance', async (t) => {
  for (const backend of await openDualBackends(t, 'manual-journal', 'cron_manual_journal')) {
    let now = dueMs - 60_000;
    const store = await backend.open();
    const operations = new Map<string, PluginOperationRecord>();
    const engine = new CronEngine(store, makeCronHost(), { now: () => now });
    await engine.start();
    const ids = new Map<string, string>();
    for (const code of ['session_busy', 'delivery_unknown', 'missing', 'send_in_progress']) {
      const job = await engine.createJob(once);
      ids.set(code, job.id);
      await store.updateJobRuntimeState(job.id, {
        retryCount: 1,
        nextRunAt: retryAt,
        updatedAt: once.runAt,
      });
      const claim = await store.claimManualRun({
        jobId: job.id,
        operationId: code,
        startedAt: once.runAt,
      });
      assert.equal(claim.claimed, true);
      if (code !== 'missing')
        operations.set(code, {
          requestId: code,
          sessionId: once.sessionId,
          state: 'failed',
          error: {
            code,
            message: code,
            status: 409,
            ...(code === 'send_in_progress'
              ? { details: { activeOperation: { sameOperation: true } } }
              : {}),
          },
        });
    }
    await engine.close();
    now = dueMs + 2_000;
    const fresh = await backend.open();
    const recovered = new CronEngine(fresh, makeCronHost({ operations }), { now: () => now });
    await recovered.start();
    for (const [code, id] of ids) {
      const job = await fresh.requireJob(id);
      assert.equal(job.nextRunAt, code === 'session_busy' ? retryAt : null, code);
      assert.equal(job.enabled, code === 'session_busy', code);
      assert.equal(job.lastStatus, 'failed', code);
    }
    await recovered.close();
  }
});

test('P1-2: post-receipt storage failure cannot be reclassified as busy or settled twice', async (t) => {
  for (const backend of await openDualBackends(t, 'settle-failure', 'cron_settle_failure')) {
    const store = await backend.open();
    let attempts = 0;
    const operations = new Map<string, PluginOperationRecord>();
    const engine = new CronEngine(
      Object.assign(Object.create(store), {
        settleRunningRun() {
          attempts++;
          throw new PierError('session_busy', 'Storage failure after delivery', 409);
        },
      }),
      makeCronHost({ operations }),
      { now: () => dueMs - 60_000 },
    );
    await engine.start();
    const job = await engine.createJob(once);
    await assert.rejects(engine.runJobNow(job.id), /Storage failure after delivery/);
    assert.equal(attempts, 1);
    assert.equal(operations.size, 1);
    assert.equal((await store.requireJob(job.id)).nextRunAt, null);
    await engine.close();
    const fresh = await backend.open();
    const recovered = new CronEngine(fresh, makeCronHost({ operations }), { now: () => dueMs });
    await recovered.start();
    assert.equal((await fresh.requireJob(job.id)).lastStatus, 'succeeded');
    assert.equal((await fresh.requireJob(job.id)).enabled, false);
    assert.equal(operations.size, 1);
    await recovered.close();
  }
});

test('SQLite & PGlite: startup leaves a manual claim before journal submission with its live owner', async (t) => {
  for (const backend of await openDualBackends(t, 'live-owner', 'cron_live_owner')) {
    const storeA = await backend.open();
    let now = dueMs - 60_000;
    const catalog = pausePoint();
    let block = false;
    let busy = true;
    let attempts = 0;
    const delivered: string[] = [];
    const host = makeCronHost({
      onListSessions: async () => {
        if (block) await catalog.wait();
      },
      onSend: async (sessionId, _prompt, requestId) => {
        attempts++;
        if (busy) throw new PierError('session_busy', 'Busy', 409);
        delivered.push(requestId);
        return { nativeId: 'target', sessionId };
      },
    });
    const a = new CronEngine(storeA, host, { now: () => now });
    await a.start();
    const job = await a.createJob(once);
    now = dueMs;
    await a.tick();
    await a.waitForIdle();
    assert.equal((await storeA.requireJob(job.id)).nextRunAt, retryAt);
    now += 1_000;
    block = true;
    const manual = a.runJobNow(job.id);
    await catalog.entered;
    const storeB = await backend.open();
    let lookups = 0;
    const otherHost = makeCronHost();
    otherHost.readOperation = async () => {
      lookups++;
      return undefined;
    };
    const b = new CronEngine(storeB, otherHost, { now: () => now });
    try {
      const [run] = await storeB.listRunningRuns();
      assert.equal(run.trigger, 'manual');
      assert.equal((await storeB.requireJob(job.id)).nextRunAt, null);
      await b.start();
      assert.equal((await storeB.getRun(run.id))?.status, 'running', backend.label);
      assert.equal(lookups, 0);
      assert.equal(await storeB.renewRunLease(run.id), false);
      assert.equal(await storeB.claimOrphanRun(run.id), undefined);
      assert.equal(await storeB.recoverStaleRuns(once.runAt), 0);
      const rejected = await storeB.finishRun(run.id, {
        status: 'failed',
        durationMs: 0,
        finishedAt: once.runAt,
        error: 'Foreign owner',
      });
      assert.equal(rejected, undefined);
      assert.equal((await storeB.requireJob(job.id)).enabled, true);
      assert.equal(attempts, 1);
      block = false;
      catalog.release();
      const result = await manual;
      assert.equal(result.run.status, 'failed');
      assert.equal(result.job.nextRunAt, retryAt);
      assert.equal(result.job.retryCount, 1);
      assert.equal(result.job.runCount, 0);
      busy = false;
      now = Date.parse(retryAt);
      await a.tick();
      await a.waitForIdle();
      await b.tick();
      await b.waitForIdle();
      const final = await storeB.requireJob(job.id);
      assert.equal(attempts, 3);
      assert.equal(delivered.length, 1);
      assert.equal(final.runCount, 1);
      assert.equal(final.retryCount, 0);
      assert.equal(final.lastStatus, 'succeeded');
      assert.equal(final.enabled, false);
    } finally {
      catalog.release();
      await manual;
      await a.close();
      await b.close();
    }
  }
});

test('SQLite & PGlite: restart before lease expiry reclaims a crashed run without another startup', async (t) => {
  for (const backend of await openDualBackends(t, 'orphan', 'cron_orphan')) {
    const original = await backend.open();
    const engine = new CronEngine(original, makeCronHost(), { now: () => dueMs - 60_000 });
    const job = await engine.createJob(once);
    await original.updateJobRuntimeState(job.id, {
      retryCount: 1,
      updatedAt: once.runAt,
      nextRunAt: retryAt,
    });
    // Simulate process death directly after commit. No close, heartbeat or in-memory handoff.
    const claim = await original.claimManualRun({
      jobId: job.id,
      operationId: 'orphan-busy',
      startedAt: once.runAt,
    });
    assert.ok(claim.claimed);
    const fresh = await backend.open();
    const journal = pausePoint();
    let lookups = 0;
    const host = makeCronHost();
    host.readOperation = async (requestId) => {
      lookups++;
      await journal.wait();
      return {
        state: 'failed',
        sessionId: once.sessionId,
        requestId,
        error: { code: 'session_busy', message: 'Busy', status: 409 },
      };
    };
    const restarted = new CronEngine(fresh, host, { now: () => dueMs + 1_000 });
    try {
      // Shorten the persisted lease to avoid sleeping for a full production lease.
      await backend.setLeaseDeadline(claim.run.id, Date.now() + 500);
      await restarted.start();
      assert.equal(lookups, 0);
      assert.equal((await fresh.getRun(claim.run.id))?.status, 'running');
      assert.equal(restarted.diagnostics().scheduledForMs, null);
      await t.waitFor(() => assert.equal(lookups, 1), { timeout: 5_000 });
      assert.equal(await original.renewRunLease(claim.run.id), false);
      const stale = await original.settleRunningRun({
        runId: claim.run.id,
        status: 'failed',
        delivered: false,
        incrementRunCount: false,
        finishedAt: once.runAt,
        durationMs: 0,
        error: 'Stale owner',
      });
      assert.equal(stale.settled, false);
      journal.release();
      await restarted.waitForIdle();
      const restored = await fresh.requireJob(job.id);
      assert.equal(restored.enabled, true);
      assert.equal(restored.nextRunAt, retryAt);
      assert.equal(restored.retryCount, 1);
      assert.equal(restored.runCount, 0);
      assert.equal(restarted.diagnostics().scheduledForMs, Date.parse(retryAt));
    } finally {
      journal.release();
      await restarted.close();
      await engine.close();
    }
  }
});

test('SQLite & PGlite: an expired dispatcher cannot send after orphan recovery', async (t) => {
  for (const backend of await openDualBackends(t, 'fenced', 'cron_fenced')) {
    const original = await backend.open();
    const catalog = pausePoint();
    let block = false;
    let sends = 0;
    const host = makeCronHost({
      onListSessions: async () => {
        if (block) await catalog.wait();
      },
      onSend: async (sessionId) => {
        sends++;
        return { nativeId: 'target', sessionId };
      },
    });
    const now = () => dueMs - 60_000;
    const a = new CronEngine(original, host, { now });
    await a.start();
    const job = await a.createJob(once);
    block = true;
    const pending = a.runJobNow(job.id);
    await catalog.entered;
    const [run] = await original.listRunningRuns();
    const fresh = await backend.open();
    const b = new CronEngine(fresh, makeCronHost(), { now });
    try {
      await backend.setLeaseDeadline(run.id, 0);
      assert.equal(await original.renewRunLease(run.id), false);
      await b.start();
      assert.equal((await fresh.getRun(run.id))?.status, 'failed');
      assert.equal((await fresh.requireJob(job.id)).enabled, false);
      catalog.release();
      await assert.rejects(pending, /lease lost/);
      assert.equal(sends, 0);
    } finally {
      catalog.release();
      await a.close();
      await b.close();
    }
  }
});

test('the active dispatcher renews its lease while the catalog is blocked and stops at settlement', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-cron-heartbeat-'));
  const store = new CronStore(dir);
  const catalog = pausePoint();
  let block = false;
  const engine = new CronEngine(
    store,
    makeCronHost({
      onListSessions: async () => {
        if (block) await catalog.wait();
      },
    }),
    { now: () => dueMs - 60_000 },
  );
  const job = await engine.createJob(once);
  const renew = t.mock.method(store, 'renewRunLease');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  block = true;
  const manual = engine.runJobNow(job.id);
  try {
    await catalog.entered;
    const [run] = store.listRunningRuns();
    t.mock.timers.tick(10_000);
    await Promise.resolve();
    assert.deepEqual(renew.mock.calls[0]?.arguments, [run.id]);
    assert.equal(renew.mock.calls[0]?.result, true);
    t.mock.timers.tick(10_000);
    assert.equal(renew.mock.callCount(), 2);
    catalog.release();
    assert.equal((await manual).run.status, 'succeeded');
    const renewals = renew.mock.callCount();
    t.mock.timers.tick(60_000);
    assert.equal(renew.mock.callCount(), renewals);
  } finally {
    catalog.release();
    await engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SQLite & PGlite: a single engine recovers an expired one-shot lease before and after delivery', async (t) => {
  for (const backend of await openDualBackends(t, 'local-expiry', 'cron_local_expiry')) {
    for (const delivered of [false, true]) {
      const store = await backend.open();
      const pause = pausePoint();
      const operations = new Map<string, PluginOperationRecord>();
      const sends: string[] = [];
      let now = dueMs - 60_000;
      const host = makeCronHost({
        operations,
        onListSessions: async () => {
          if (now === dueMs && !delivered) await pause.wait();
        },
        onSend: async (sessionId, _text, requestId) => {
          sends.push(requestId);
          const receipt = { nativeId: 'target', sessionId };
          operations.set(requestId, { requestId, sessionId, state: 'completed', receipt });
          if (delivered) await pause.wait();
          return receipt;
        },
      });
      const lookup = t.mock.method(host, 'readOperation');
      const engine = new CronEngine(store, host, { now: () => now });
      try {
        await engine.start();
        const job = await engine.createJob(once);
        now = dueMs;
        await engine.tick();
        await pause.entered;
        const [run] = await store.listRunningRuns();
        assert.ok(run.requestId);
        assert.equal((await store.requireJob(job.id)).nextRunAt, null);
        await backend.setLeaseDeadline(run.id, 0);
        now += 31_000;
        pause.release();
        await engine.waitForIdle();
        assert.deepEqual(engine.diagnostics().inFlightJobIds, []);
        assert.equal(sends.length, Number(delivered));
        await t.waitFor(() => assert.equal(lookup.mock.callCount(), 1), { timeout: 5_000 });
        await engine.waitForIdle();
        assert.deepEqual(lookup.mock.calls[0].arguments, [run.requestId]);
        assert.deepEqual(sends, [run.requestId]);
        assert.equal((await store.getRun(run.id))?.status, 'succeeded');
        const settled = await store.requireJob(job.id);
        assert.equal(settled.runCount, 1);
        assert.equal(settled.enabled, false);
        assert.deepEqual(await store.listRunningRuns(), []);
      } finally {
        pause.release();
        await engine.close();
      }
    }
  }
});
