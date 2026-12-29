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
  DETERMINISTIC_FAILURE_BASE_BACKOFF_MS,
  DEFAULT_SUCCESSION_THRESHOLDS,
  MAX_FAILURE_BACKOFF_MS,
  PostgresSuccessionStore,
  SqliteSuccessionStore,
  SuccessionEngine,
  TRANSIENT_FAILURE_BASE_BACKOFF_MS,
  defaultSuccessionPolicy,
  evaluateAutoCutoverGate,
  evaluateRetirementThresholds,
  evaluateSessionFailureBackoff,
  resolveSuccessionProfile,
  type SuccessionStoreLike,
} from '../src/index.ts';
import { PierError } from '@ai-pier/core';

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

  // Verify default profiles matrix persists & updates cleanly
  assert.ok(
    initial.profiles.some(
      (p) => p.id === 'agy-neon' && p.mode === 'auto' && p.calibrationStatus === 'verified',
    ),
  );
  assert.ok(
    initial.profiles.some(
      (p) =>
        p.id === 'codex-default' &&
        p.mode === 'remind_only' &&
        p.calibrationStatus === 'experimental',
    ),
  );

  const updated = await store.updatePolicy({
    graceMinutes: 45,
    exemptGroupIds: ['g-1', 'g-1', 'g-2'],
    thresholds: { context200kRetireTokens: 150_000 },
    profiles: initial.profiles.map((p) =>
      p.id === 'codex-default' ? { ...p, mode: 'auto' as const } : p,
    ),
  });
  assert.equal(updated.graceMinutes, 45);
  assert.deepEqual(updated.exemptGroupIds, ['g-1', 'g-2']);
  assert.equal(updated.thresholds.context200kRetireTokens, 150_000);
  assert.equal(updated.profiles.find((p) => p.id === 'codex-default')?.mode, 'auto');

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
    async readSessionConfiguration(id: string) {
      return {
        session: {
          id,
          nativeId: id,
          agent: 'agy',
          title: 'Coord',
          cwd: dir,
          updatedAt: new Date(fakeNow).toISOString(),
          activity: { state: sessionState },
        },
        replySelection: { model: 'gemini-4-neon' },
      };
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

test('Runtime × Model profile matrix: Neon defaults to verified+auto; codex/claude/relay/unknown default to experimental+remind_only and NEVER auto-execute', async (t) => {
  const policy = defaultSuccessionPolicy();

  // Verified auto matches
  const agyNeon = resolveSuccessionProfile(policy, { agent: 'agy', model: 'gemini-4-neon' });
  assert.equal(agyNeon.profile.id, 'agy-neon');
  assert.equal(agyNeon.mode, 'auto');
  assert.equal(agyNeon.calibrationStatus, 'verified');

  const agyAppNeon = resolveSuccessionProfile(policy, {
    agent: 'agy-app',
    model: 'Gemini Neon (High)',
  });
  assert.equal(agyAppNeon.profile.id, 'agy-app-neon');
  assert.equal(agyAppNeon.mode, 'auto');
  assert.equal(agyAppNeon.calibrationStatus, 'verified');

  // Unknown model on agy MUST NOT match *neon* -> conservatively falls back to remind_only
  const agyUnknown = resolveSuccessionProfile(policy, { agent: 'agy', model: undefined });
  assert.equal(agyUnknown.mode, 'remind_only');
  assert.equal(agyUnknown.calibrationStatus, 'experimental');

  // Uncalibrated runtimes default to experimental + remind_only
  for (const agent of ['codex', 'claude', 'relay', 'other-runtime']) {
    const res = resolveSuccessionProfile(policy, { agent, model: 'some-model' });
    assert.equal(res.mode, 'remind_only', `${agent} must default to remind_only`);
    assert.equal(res.calibrationStatus, 'experimental', `${agent} must be experimental`);
  }

  // Engine test: codex session triggers proposal with autoExecuteAt = null, never auto-executes after 60m,
  // but manual execute works and explicit policy override to auto persists across restart.
  const dir = await mkdtemp(join(tmpdir(), 'pier-succession-remind-only-'));
  let fakeNow = 1_700_000_000_000;
  let executedCount = 0;

  const host = {
    stateDir: dir,
    options: {},
    log() {},
    notifyWorkspaceChange() {},
    emitPluginEvent() {},
    async listSessions() {
      return {
        sessions: [
          {
            id: 'codex-1',
            nativeId: 'codex-1',
            agent: 'codex',
            title: 'Codex Coord',
            cwd: dir,
            updatedAt: new Date(fakeNow).toISOString(),
            activity: { state: 'idle' },
          },
        ],
        issues: [],
      };
    },
    async readSessionConfiguration(id: string) {
      return {
        session: {
          id,
          nativeId: id,
          agent: 'codex',
          title: 'Codex Coord',
          cwd: dir,
          updatedAt: new Date(fakeNow).toISOString(),
          activity: { state: 'idle' },
        },
        replySelection: { model: 'gpt-5.4' },
      };
    },
    async listSuccessionCandidates() {
      return [
        {
          sessionId: 'codex-1',
          groupId: 'matter-codex',
          groupTitle: 'Codex Track',
          isCutoverBlocked: false,
          openWorkCount: 1,
        },
      ];
    },
    async readSessionHealth(id: string) {
      return id === 'codex-1'
        ? {
            sessionId: id,
            level: 'retire_recommended' as const,
            activeContextTokens: 210_000,
            contextWindowTokens: 272_000,
            agent: 'codex',
            reasons: ['context high'],
          }
        : undefined;
    },
    async executeSessionSuccession(input: { fromSessionId: string; groupId?: string }) {
      executedCount += 1;
      return {
        fromSessionId: input.fromSessionId,
        toSessionId: 'codex-2',
        groupId: input.groupId ?? 'matter-codex',
        distilled: false,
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
  const engine = new SuccessionEngine(store, host, { sweepIntervalMs: 0, now: () => fakeNow });

  t.after(async () => {
    engine.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  await engine.start();
  const created = await engine.evaluateAllCandidates();
  assert.equal(created.length, 1);
  assert.equal(created[0]!.profileId, 'codex-default');
  assert.equal(created[0]!.profileMode, 'remind_only');
  assert.equal(created[0]!.calibrationStatus, 'experimental');
  assert.equal(created[0]!.autoExecuteAt, null);

  // Even after 60m (> 30m grace + 5m quiet), unattended processDueProposals MUST NOT execute!
  fakeNow += 60 * 60_000;
  await engine.processDueProposals();
  assert.equal(executedCount, 0, 'remind_only profile must never auto-execute unattended');

  // Manual execute still works end-to-end with VerificationReceipt
  const manualDone = await engine.executeProposalNow(created[0]!.id);
  assert.equal(executedCount, 1);
  assert.equal(manualDone.status, 'completed');
  assert.equal(manualDone.verificationReceipt?.ok, true);

  // Explicit policy override to auto persists across store reopen
  const currentPolicy = await engine.getPolicy();
  await engine.updatePolicy({
    profiles: currentPolicy.profiles.map((p) =>
      p.id === 'codex-default' ? { ...p, mode: 'auto' as const } : p,
    ),
  });
  store.close();
  const reopenedStore = new SqliteSuccessionStore(dir);
  assert.equal(
    reopenedStore.getPolicy().profiles.find((p) => p.id === 'codex-default')?.mode,
    'auto',
  );
  reopenedStore.close();
});

test('Failure backoff prevents 1-minute repeat distillation loop, scales exponentially, and allows immediate manual retry & dismiss (SQLite + PGlite)', async (t) => {
  // Pure unit checks for deterministic vs transient exponential progression
  const baseMs = 1_700_000_000_000;
  const makeFailed = (errorCode: string, completedAtMs: number) => ({
    id: randomUUID(),
    sessionId: 's-1',
    groupId: 'g-1',
    groupTitle: 'Group',
    status: 'failed' as const,
    reason: 'auto_retirement' as const,
    triggeredReasons: ['context high'],
    remindedAt: new Date(completedAtMs - 1_000).toISOString(),
    autoExecuteAt: new Date(completedAtMs).toISOString(),
    executionRequestId: randomUUID(),
    errorCode,
    errorMessage: 'err',
    createdAt: new Date(completedAtMs - 1_000).toISOString(),
    updatedAt: new Date(completedAtMs).toISOString(),
    completedAt: new Date(completedAtMs).toISOString(),
  });

  const det1 = evaluateSessionFailureBackoff(
    [makeFailed('pier_mcp_unavailable', baseMs)],
    baseMs + 60_000,
  );
  assert.equal(det1?.active, true);
  assert.equal(det1?.deterministic, true);
  assert.equal(det1?.backoffMs, DETERMINISTIC_FAILURE_BASE_BACKOFF_MS);

  const tr2 = evaluateSessionFailureBackoff(
    [makeFailed('succession_failed', baseMs), makeFailed('succession_failed', baseMs - 60_000)],
    baseMs + 90 * 60_000,
  );
  assert.equal(tr2?.active, true);
  assert.equal(tr2?.consecutiveFailures, 2);
  assert.equal(tr2?.backoffMs, TRANSIENT_FAILURE_BASE_BACKOFF_MS * 2);

  const trCap = evaluateSessionFailureBackoff(
    Array.from({ length: 8 }, (_, i) => makeFailed('succession_failed', baseMs - i * 1_000)),
    baseMs + 1_000,
  );
  assert.equal(trCap?.backoffMs, MAX_FAILURE_BACKOFF_MS);

  async function runBackoffScenario(label: string, store: SuccessionStoreLike) {
    let fakeNow = 1_700_000_000_000;
    let shouldFail: { code: string; message: string } | null = {
      code: 'pier_mcp_unavailable',
      message: '此来源不支持在新会话中接入 Pier MCP。',
    };
    const seenRequestIds: string[] = [];
    let retired = false;

    const host = {
      stateDir: '/tmp',
      options: {},
      log() {},
      notifyWorkspaceChange() {},
      emitPluginEvent() {},
      async listSessions() {
        return {
          sessions: [
            {
              id: 'agy-app-coord-1',
              nativeId: 'agy-app-coord-1',
              agent: 'agy-app',
              title: 'Coord',
              cwd: '/tmp',
              updatedAt: new Date(fakeNow).toISOString(),
              activity: { state: 'idle' },
            },
          ],
          issues: [],
        };
      },
      async readSessionConfiguration(id: string) {
        return {
          session: {
            id,
            nativeId: id,
            agent: 'agy-app',
            title: 'Coord',
            cwd: '/tmp',
            updatedAt: new Date(fakeNow).toISOString(),
            activity: { state: 'idle' },
          },
          replySelection: { model: 'Gemini Neon (High)' },
        };
      },
      async listSuccessionCandidates(): Promise<readonly SessionSuccessionCandidate[]> {
        return retired
          ? []
          : [
              {
                sessionId: 'agy-app-coord-1',
                groupId: 'matter-agy',
                groupTitle: 'Agy Track',
                isCutoverBlocked: false,
                openWorkCount: 1,
              },
            ];
      },
      async readSessionHealth(id: string) {
        return id === 'agy-app-coord-1'
          ? {
              sessionId: id,
              level: 'retire_recommended' as const,
              activeContextTokens: 350_000,
              contextWindowTokens: 1_000_000,
              agent: 'agy-app',
              reasons: ['context high'],
            }
          : undefined;
      },
      async resolveSessionTarget() {
        return retired
          ? {
              targetSessionId: 'agy-app-coord-2',
              hops: 1,
              chain: ['agy-app-coord-1', 'agy-app-coord-2'],
            }
          : undefined;
      },
      async executeSessionSuccession(input: {
        fromSessionId: string;
        groupId?: string;
        requestId: string;
      }) {
        seenRequestIds.push(input.requestId);
        if (shouldFail) {
          throw new PierError(shouldFail.code, shouldFail.message, 409);
        }
        retired = true;
        return {
          fromSessionId: input.fromSessionId,
          toSessionId: 'agy-app-coord-2',
          groupId: input.groupId ?? 'matter-agy',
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
          checks: [],
        };
      },
    } as unknown as PierPluginServerHost;

    const engine = new SuccessionEngine(store, host, { sweepIntervalMs: 0, now: () => fakeNow });
    await engine.start();

    // 1. Initial proposal created & auto-executes after 30m grace -> fails with pier_mcp_unavailable
    const initial = await engine.evaluateAllCandidates();
    assert.equal(initial.length, 1, `[${label}] initial proposal created`);
    fakeNow += 35 * 60_000;
    await engine.processDueProposals();

    const afterFail = await store.listProposals({ sessionId: 'agy-app-coord-1', limit: 5 });
    assert.equal(afterFail.length, 1);
    assert.equal(afterFail[0]!.status, 'failed');
    assert.equal(afterFail[0]!.errorCode, 'pier_mcp_unavailable');
    const firstReqId = seenRequestIds[0]!;

    // 2. Sweep 1 minute later (and 30m, 5h later): MUST NOT create a new reminded proposal!
    for (const deltaMin of [1, 30, 300]) {
      fakeNow += deltaMin * 60_000;
      const recreated = await engine.evaluateAllCandidates();
      assert.equal(
        recreated.length,
        0,
        `[${label}] sweep +${deltaMin}m during deterministic backoff must not recreate reminded`,
      );
    }
    const stillLatest = await store.listProposals({ sessionId: 'agy-app-coord-1', limit: 1 });
    assert.equal(
      stillLatest[0]!.status,
      'failed',
      `[${label}] failed proposal stays latest for banner`,
    );

    // 3. Manual retry bypasses backoff immediately, rotates executionRequestId, and succeeds once fixed!
    shouldFail = null;
    const retried = await engine.executeProposalNow(stillLatest[0]!.id);
    assert.equal(retried.status, 'completed', `[${label}] manual retry must succeed immediately`);
    assert.equal(retried.toSessionId, 'agy-app-coord-2');
    assert.equal(seenRequestIds.length, 2);
    assert.notEqual(
      seenRequestIds[1],
      firstReqId,
      `[${label}] retrying failed proposal must rotate executionRequestId`,
    );

    engine.close();
  }

  const dir = await mkdtemp(join(tmpdir(), 'pier-succession-backoff-'));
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

  await runBackoffScenario('sqlite', sqliteStore);
  await runBackoffScenario('pglite', pgStore);
});
