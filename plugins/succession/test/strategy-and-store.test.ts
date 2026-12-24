import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type {
  PierPluginServerHost,
  PluginPostgresDatabaseContext,
  PluginSqlExecutor,
  SessionHealthSnapshot,
  SessionSuccessionCandidate,
} from '@ai-pier/core/plugin';
import {
  DEFAULT_SUCCESSION_THRESHOLDS,
  PostgresSuccessionStore,
  SqliteSuccessionStore,
  SuccessionEngine,
  defaultSuccessionPolicy,
  evaluateAutoCutoverGate,
  evaluateRetirementThresholds,
  type SuccessionStoreLike,
} from '../src/index.ts';

function createPgliteDb(pg: PGlite, schema = 'public'): PluginPostgresDatabaseContext {
  const exec: PluginSqlExecutor = {
    async query(sql, params) {
      const res = await pg.query(sql, params as unknown[] | undefined);
      return {
        rows: res.rows as unknown as readonly Record<string, unknown>[],
        rowCount: res.affectedRows ?? res.rows.length,
      } as never;
    },
  };
  return {
    driver: 'postgres',
    schema,
    query: exec.query,
    async transaction(fn) {
      await pg.exec('BEGIN');
      try {
        const result = await fn(exec);
        await pg.exec('COMMIT');
        return result;
      } catch (err) {
        await pg.exec('ROLLBACK');
        throw err;
      }
    },
    async ping() {
      return true;
    },
  };
}

test('4-dimension orthogonal thresholds adapt by window tier and require >=1 red or >=2 yellow', () => {
  // Healthy session
  const healthy = evaluateRetirementThresholds(
    {
      sessionId: 's1',
      level: 'healthy',
      activeContextTokens: 60_000,
      contextWindowTokens: 200_000,
      compactionCount: 1,
      postCompactFloorTokens: 20_000,
      diskBytes: 5 * 1024 * 1024,
      humanTurns: 20,
      callCount: 80,
      agent: 'claude',
      reasons: [],
    },
    DEFAULT_SUCCESSION_THRESHOLDS,
  );
  assert.equal(healthy.shouldPropose, false);
  assert.equal(healthy.severity, 'healthy');

  // Single yellow does not trigger retirement proposal
  const singleYellow = evaluateRetirementThresholds(
    {
      sessionId: 's1',
      level: 'notice',
      activeContextTokens: 95_000,
      contextWindowTokens: 200_000,
      agent: 'claude',
      reasons: [],
    },
    DEFAULT_SUCCESSION_THRESHOLDS,
  );
  assert.equal(singleYellow.shouldPropose, false);
  assert.equal(singleYellow.yellowCount, 1);

  // Two yellows trigger retirement proposal
  const twoYellows = evaluateRetirementThresholds(
    {
      sessionId: 's1',
      level: 'notice',
      activeContextTokens: 95_000,
      contextWindowTokens: 200_000,
      diskBytes: 20 * 1024 * 1024,
      agent: 'claude',
      reasons: [],
    },
    DEFAULT_SUCCESSION_THRESHOLDS,
  );
  assert.equal(twoYellows.shouldPropose, true);
  assert.equal(twoYellows.yellowCount, 2);

  // Codex medium window (272k-400k): 145k is yellow, 195k is red
  const codexYellow = evaluateRetirementThresholds(
    {
      sessionId: 's2',
      level: 'notice',
      activeContextTokens: 145_000,
      contextWindowTokens: 272_000,
      agent: 'codex',
      reasons: [],
    },
    DEFAULT_SUCCESSION_THRESHOLDS,
  );
  assert.equal(codexYellow.shouldPropose, false);
  assert.equal(codexYellow.yellowCount, 1);

  const codexRed = evaluateRetirementThresholds(
    {
      sessionId: 's2',
      level: 'retire_recommended',
      activeContextTokens: 195_000,
      contextWindowTokens: 272_000,
      agent: 'codex',
      reasons: [],
    },
    DEFAULT_SUCCESSION_THRESHOLDS,
  );
  assert.equal(codexRed.shouldPropose, true);
  assert.equal(codexRed.redCount, 1);

  // Large window (1M, SQLite disk): 60MB is yellow (80MB red), 325k context is red
  const largeDiskYellow = evaluateRetirementThresholds(
    {
      sessionId: 's3',
      level: 'notice',
      diskBytes: 60 * 1024 * 1024,
      contextWindowTokens: 1_000_000,
      agent: 'agy-app',
      reasons: [],
    },
    DEFAULT_SUCCESSION_THRESHOLDS,
  );
  assert.equal(largeDiskYellow.shouldPropose, false);
  assert.equal(largeDiskYellow.yellowCount, 1);

  const largeDiskRed = evaluateRetirementThresholds(
    {
      sessionId: 's3',
      level: 'retire_recommended',
      diskBytes: 85 * 1024 * 1024,
      contextWindowTokens: 1_000_000,
      agent: 'agy-app',
      reasons: [],
    },
    DEFAULT_SUCCESSION_THRESHOLDS,
  );
  assert.equal(largeDiskRed.shouldPropose, true);
  assert.equal(largeDiskRed.redCount, 1);
});

test('auto cutover gate enforces idle state, quiet window >= 5m, and exemptions', () => {
  const policy = defaultSuccessionPolicy();
  const candidate: SessionSuccessionCandidate = {
    sessionId: 'coord-1',
    groupId: 'matter-1',
    groupTitle: 'Core',
    isCutoverBlocked: false,
    openWorkCount: 1,
  };
  const now = 1_700_000_000_000;

  // Running session blocked
  assert.equal(
    evaluateAutoCutoverGate({
      policy,
      candidate,
      activity: { state: 'running' },
      lastActivityAtMs: now - 10 * 60_000,
      nowMs: now,
    }).reason,
    'session_not_idle',
  );

  // Hot chat (< 5m) blocked with retryAfterMs
  const hot = evaluateAutoCutoverGate({
    policy,
    candidate,
    activity: { state: 'idle' },
    lastActivityAtMs: now - 2 * 60_000,
    nowMs: now,
  });
  assert.equal(hot.allowed, false);
  assert.equal(hot.reason, 'quiet_window_not_met');
  assert.equal(hot.retryAfterMs, 3 * 60_000);

  // Quiet window (>= 5m) allowed
  const ready = evaluateAutoCutoverGate({
    policy,
    candidate,
    activity: { state: 'idle' },
    lastActivityAtMs: now - 5 * 60_000,
    nowMs: now,
  });
  assert.equal(ready.allowed, true);

  // Exempt group blocked
  const exempt = evaluateAutoCutoverGate({
    policy: { ...policy, exemptGroupIds: ['matter-1'] },
    candidate,
    activity: { state: 'idle' },
    lastActivityAtMs: now - 10 * 60_000,
    nowMs: now,
  });
  assert.equal(exempt.allowed, false);
  assert.equal(exempt.reason, 'group_exempt');
});

async function runStoreContractTest(store: SuccessionStoreLike) {
  const initial = await store.getPolicy();
  assert.equal(initial.autoEnabled, true);
  assert.equal(initial.graceMinutes, 30);
  assert.equal(initial.quietWindowMinutes, 5);

  const updated = await store.updatePolicy({
    graceMinutes: 45,
    exemptGroupIds: ['g-1', 'g-1', 'g-2'],
    thresholds: { context200kRetireTokens: 150_000 },
  });
  assert.equal(updated.graceMinutes, 45);
  assert.deepEqual(updated.exemptGroupIds, ['g-1', 'g-2']);
  assert.equal(updated.thresholds.context200kRetireTokens, 150_000);

  const id = randomUUID();
  const reqId = randomUUID();
  const nowIso = new Date().toISOString();
  const created = await store.createProposal({
    id,
    sessionId: 'coord-1',
    groupId: 'g-9',
    groupTitle: 'Platform',
    reason: 'auto_retirement',
    triggeredReasons: ['活跃上下文达 150k'],
    remindedAt: nowIso,
    autoExecuteAt: nowIso,
    executionRequestId: reqId,
  });
  assert.equal(created.status, 'reminded');
  assert.equal((await store.getActiveProposalForSession('coord-1'))?.id, id);

  // Single-flight atomic claim succeeds once, second claim returns undefined
  const claim1 = await store.claimProposalForExecution(id, ['reminded']);
  const claim2 = await store.claimProposalForExecution(id, ['reminded']);
  assert.equal(claim1?.status, 'executing');
  assert.equal(claim2, undefined);

  const completed = await store.updateProposal(id, {
    status: 'completed',
    toSessionId: 'coord-2',
    distilled: true,
    transferredWorkCount: 2,
    completedAt: nowIso,
  });
  assert.equal(completed?.status, 'completed');
  assert.equal(completed?.toSessionId, 'coord-2');
  assert.equal(await store.getActiveProposalForSession('coord-1'), undefined);
}

test('SQLite and PostgreSQL succession stores satisfy symmetric persistence contract', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-succession-store-'));
  const sqliteStore = new SqliteSuccessionStore(dir);
  const pg = new PGlite();
  const pgStore = new PostgresSuccessionStore(createPgliteDb(pg));
  await pgStore.init();

  t.after(async () => {
    sqliteStore.close();
    await pgStore.close();
    await pg.close();
    await rm(dir, { recursive: true, force: true });
  });

  await runStoreContractTest(sqliteStore);
  await runStoreContractTest(pgStore);
});

test('SuccessionEngine: remind -> snooze -> quiet-window auto-execute -> restart idempotency', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-succession-engine-'));
  let fakeNow = 1_700_000_000_000;
  let sessionState: 'idle' | 'running' = 'running';
  let executedCount = 0;
  let resolvedTarget: string | undefined;

  const candidate: SessionSuccessionCandidate = {
    sessionId: 'coord-1',
    groupId: 'matter-1',
    groupTitle: 'Release',
    isCutoverBlocked: false,
    openWorkCount: 1,
  };
  const health: SessionHealthSnapshot = {
    sessionId: 'coord-1',
    level: 'retire_recommended',
    activeContextTokens: 155_000,
    contextWindowTokens: 200_000,
    agent: 'claude',
    reasons: ['context high'],
  };

  const events: string[] = [];
  const host = {
    stateDir: dir,
    options: {},
    log() {},
    notifyWorkspaceChange() {},
    emitPluginEvent(ev: { type: string }) {
      events.push(ev.type);
    },
    async listSessions() {
      return {
        sessions: [
          {
            id: 'coord-1',
            nativeId: 'coord-1',
            agent: 'claude',
            title: 'Coord',
            cwd: dir,
            updatedAt: new Date(fakeNow).toISOString(),
            activity: { state: sessionState },
          },
        ],
        issues: [],
      };
    },
    async listSuccessionCandidates() {
      return resolvedTarget ? [] : [candidate];
    },
    async readSessionHealth(id: string) {
      return id === 'coord-1' ? health : undefined;
    },
    async resolveSessionTarget(id: string) {
      return id === 'coord-1' && resolvedTarget
        ? { targetSessionId: resolvedTarget, hops: 1, chain: [id, resolvedTarget] }
        : undefined;
    },
    async executeSessionSuccession(input: { fromSessionId: string; groupId?: string }) {
      executedCount += 1;
      resolvedTarget = 'coord-2';
      return {
        fromSessionId: input.fromSessionId,
        toSessionId: 'coord-2',
        groupId: input.groupId ?? 'matter-1',
        distilled: true,
        transferredWorkCount: 1,
      };
    },
    async verifySessionSuccession(input: { fromSessionId: string; toSessionId: string }) {
      return {
        fromSessionId: input.fromSessionId,
        toSessionId: input.toSessionId,
        verifiedAt: new Date(fakeNow).toISOString(),
        ok: true,
        checks: [{ verifierId: 'matters', name: 'old_demoted', ok: true, remainingCount: 0 }],
      };
    },
  } as unknown as PierPluginServerHost;

  const store = new SqliteSuccessionStore(dir);
  const engine = new SuccessionEngine(store, host, {
    sweepIntervalMs: 0,
    now: () => fakeNow,
  });

  t.after(async () => {
    engine.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  await engine.start();
  const created = await engine.evaluateAllCandidates();
  assert.equal(created.length, 1);
  assert.equal(created[0]!.status, 'reminded');
  assert.ok(events.includes('succession.retirement_reminded'));

  // Advance past 30m grace window while still running -> must NOT execute
  fakeNow += 31 * 60_000;
  await engine.processDueProposals();
  assert.equal(executedCount, 0);

  // Switch to idle but human just sent 1m ago -> hot KV-cache window blocks execution
  sessionState = 'idle';
  engine.handleHumanSend('coord-1');
  fakeNow += 60_000;
  await engine.processDueProposals();
  assert.equal(executedCount, 0);

  // Advance another 5m -> quiet window satisfied -> auto-executes!
  fakeNow += 5 * 60_000;
  await engine.processDueProposals();
  assert.equal(executedCount, 1);
  const done = await store.getProposal(created[0]!.id);
  assert.equal(done?.status, 'completed');
  assert.equal(done?.toSessionId, 'coord-2');
  assert.equal(done?.verificationReceipt?.ok, true);
  assert.ok(events.includes('succession.completed'));

  // Restart with a fresh engine instance -> idempotent, never re-executes
  engine.close();
  const engine2 = new SuccessionEngine(store, host, {
    sweepIntervalMs: 0,
    now: () => fakeNow,
  });
  await engine2.start();
  await engine2.processDueProposals();
  assert.equal(executedCount, 1);
  engine2.close();
});
