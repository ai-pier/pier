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
  hasUnsettledCreationFact,
  isManuallyResumableProposal,
  isResumableFailedProposal,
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
  let txTail = Promise.resolve();
  return {
    driver: 'postgres',
    schema,
    query: exec.query,
    async transaction(fn) {
      const previous = txTail;
      let release!: () => void;
      txTail = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      try {
        await pg.exec('BEGIN');
        try {
          const result = await fn(exec);
          await pg.exec('COMMIT');
          return result;
        } catch (err) {
          await pg.exec('ROLLBACK');
          throw err;
        }
      } finally {
        release();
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

test('P1-1, P1-2, P1-5 adversarial (SQLite + PGlite): concurrent evaluateSession atomic uniqueness, CAS stale-snapshot rejection, same-ms seq ordering, and cumulative failureCount', async (t) => {
  const { executeSuccessionProposal } = await import('../src/engine-executor.ts');

  async function runAdversarialStoreSuite(
    label: string,
    store: SuccessionStoreLike,
    reopenStore: () => Promise<SuccessionStoreLike>,
  ) {
    // --- P1-5: Same-millisecond ordering with UUID 'z-...' inserted BEFORE 'a-...' ---
    const sameTs = '2026-12-29T10:00:00.000Z';
    await store.createProposal({
      id: 'z-first',
      sessionId: 'ord-session',
      groupId: 'g-ord',
      groupTitle: 'Ordering',
      reason: 'auto_retirement',
      triggeredReasons: ['first'],
      remindedAt: sameTs,
      autoExecuteAt: sameTs,
      executionRequestId: randomUUID(),
      createdAt: sameTs,
    });
    await store.updateProposal('z-first', {
      status: 'failed',
      errorCode: 'timeout',
      errorMessage: 'first failed',
      failureCount: 1,
      updatedAt: sameTs,
      completedAt: sameTs,
    });
    await store.createProposal({
      id: 'a-second',
      sessionId: 'ord-session',
      groupId: 'g-ord',
      groupTitle: 'Ordering',
      reason: 'auto_retirement',
      triggeredReasons: ['second'],
      remindedAt: sameTs,
      autoExecuteAt: sameTs,
      executionRequestId: randomUUID(),
      createdAt: sameTs,
    });
    const orderedBeforeRestart = await store.listProposals({ sessionId: 'ord-session', limit: 10 });
    assert.deepEqual(
      orderedBeforeRestart.map((p) => p.id),
      ['a-second', 'z-first'],
      `[${label}] same-ms proposals must order strictly by monotonic seq DESC`,
    );
    const reopened = await reopenStore();
    const orderedAfterRestart = await reopened.listProposals({
      sessionId: 'ord-session',
      limit: 10,
    });
    assert.deepEqual(
      orderedAfterRestart.map((p) => p.id),
      ['a-second', 'z-first'],
      `[${label}] same-ms seq ordering must survive restart`,
    );

    // --- P1-1: Concurrent evaluateSession produces strictly 1 active proposal & enforces backoff ---
    let fakeNow = 1_700_000_000_000;
    let execCalls = 0;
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
              id: 'race-coord',
              nativeId: 'race-coord',
              agent: 'agy-app',
              title: 'Race Coord',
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
            title: 'Race Coord',
            cwd: '/tmp',
            updatedAt: new Date(fakeNow).toISOString(),
            activity: { state: 'idle' },
          },
          replySelection: { model: 'Gemini Neon (High)' },
        };
      },
      async listSuccessionCandidates(): Promise<readonly SessionSuccessionCandidate[]> {
        return [
          {
            sessionId: 'race-coord',
            groupId: 'g-race',
            groupTitle: 'Race Group',
            isCutoverBlocked: false,
            openWorkCount: 1,
          },
        ];
      },
      async readSessionHealth(id: string) {
        return id === 'race-coord'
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
      async executeSessionSuccession() {
        execCalls += 1;
        throw new PierError('timeout', 'transient upstream timeout', 504);
      },
    } as unknown as PierPluginServerHost;

    const engine = new SuccessionEngine(reopened, host, {
      sweepIntervalMs: 0,
      now: () => fakeNow,
    });
    await engine.start();

    const concurrentResults = await Promise.all([
      engine.evaluateSession('race-coord'),
      engine.evaluateSession('race-coord'),
      engine.evaluateSession('race-coord'),
    ]);
    const createdCount = concurrentResults.filter(Boolean).length;
    assert.equal(
      createdCount,
      1,
      `[${label}] concurrent evaluateSession must create only 1 proposal`,
    );
    const activeAll = await reopened.listProposals({
      sessionId: 'race-coord',
      statuses: ['reminded', 'snoozed', 'executing'],
    });
    assert.equal(activeAll.length, 1, `[${label}] strictly 1 active proposal in DB`);

    // --- P1-2: Stale 'reminded' snapshot CANNOT claim a proposal after it transitioned to 'failed' ---
    const staleSnapshot = await reopened.getProposal(activeAll[0]!.id);
    assert.ok(staleSnapshot && staleSnapshot.status === 'reminded');

    // Worker B executes -> fails (failureCount = 1)
    fakeNow += 35 * 60_000;
    await engine.processDueProposals();
    assert.equal(execCalls, 1);
    const failedOnce = await reopened.getProposal(staleSnapshot.id);
    assert.equal(failedOnce?.status, 'failed');
    assert.equal(failedOnce?.failureCount, 1);

    // Worker A resumes with stale 'reminded' snapshot -> CAS MUST reject without calling executeSessionSuccession
    await executeSuccessionProposal(
      {
        store: reopened,
        host,
        now: () => fakeNow,
        executingIds: new Set(),
        armNextTimer: async () => {},
      },
      staleSnapshot,
      { distillBeforeCutover: false, distillTimeoutMs: 5_000 },
    );
    assert.equal(execCalls, 1, `[${label}] stale reminded snapshot must never claim failed row`);
    assert.equal(
      (await reopened.getProposal(staleSnapshot.id))?.executionRequestId,
      staleSnapshot.executionRequestId,
    );

    // Explicit manual retry of failed proposal fails again -> failureCount increments to 2 & backoff doubles to 2h
    fakeNow += 5 * 60_000;
    const failedTwice = await engine.executeProposalNow(staleSnapshot.id);
    assert.equal(execCalls, 2);
    assert.equal(failedTwice.status, 'failed');
    assert.equal(
      failedTwice.failureCount,
      2,
      `[${label}] repeated same-code failure increments failureCount`,
    );
    assert.notEqual(
      failedTwice.executionRequestId,
      staleSnapshot.executionRequestId,
      `[${label}] retry without toSessionId rotates executionRequestId`,
    );

    // At +90m (< 2h doubled backoff), sweep MUST NOT recreate reminded
    fakeNow += 90 * 60_000;
    assert.equal(
      await engine.evaluateSession('race-coord'),
      undefined,
      `[${label}] doubled 2h backoff must hold at +90m`,
    );

    // --- P0-1 store-level CAS: failed proposal WITH toSessionId MUST preserve executionRequestId ---
    const withCreatedId = randomUUID();
    const preservedReqId = randomUUID();
    await reopened.createProposal({
      id: withCreatedId,
      sessionId: 'resume-session',
      groupId: 'g-resume',
      groupTitle: 'Resume',
      reason: 'manual',
      triggeredReasons: ['manual'],
      remindedAt: sameTs,
      autoExecuteAt: sameTs,
      executionRequestId: preservedReqId,
      createdAt: sameTs,
    });
    await reopened.updateProposal(withCreatedId, {
      status: 'failed',
      toSessionId: 'coord-already-created',
      errorCode: 'db_busy',
      errorMessage: 'busy',
      failureCount: 1,
    });
    // Wrong expectedExecutionRequestId rejected by CAS
    const badCas = await reopened.claimProposalForExecution(withCreatedId, ['failed'], {
      expectedExecutionRequestId: randomUUID(),
      resetExecutionRequestId: randomUUID(),
    });
    assert.equal(badCas, undefined, `[${label}] mismatched executionRequestId CAS must fail`);
    // Correct expectedExecutionRequestId preserves preservedReqId because to_session_id IS NOT NULL
    const goodClaim = await reopened.claimProposalForExecution(withCreatedId, ['failed'], {
      expectedExecutionRequestId: preservedReqId,
      resetExecutionRequestId: randomUUID(),
    });
    assert.equal(
      goodClaim?.executionRequestId,
      preservedReqId,
      `[${label}] failed proposal with toSessionId must preserve executionRequestId`,
    );

    engine.close();
  }

  const dir = await mkdtemp(join(tmpdir(), 'pier-succession-r1-adv-'));
  const sqlite1 = new SqliteSuccessionStore(dir);
  let sqlite2: SqliteSuccessionStore | undefined;
  const pg = new PGlite();
  const pgDb = createPgliteDb(pg);
  const pg1 = new PostgresSuccessionStore(pgDb);
  await pg1.init();

  t.after(async () => {
    sqlite1.close();
    sqlite2?.close();
    await pg1.close();
    await pg.close();
    await rm(dir, { recursive: true, force: true });
  });

  await runAdversarialStoreSuite('sqlite', sqlite1, async () => {
    sqlite1.close();
    sqlite2 = new SqliteSuccessionStore(dir);
    return sqlite2;
  });
  await runAdversarialStoreSuite('pglite', pg1, async () => {
    const pg2 = new PostgresSuccessionStore(pgDb);
    await pg2.init();
    return pg2;
  });
});

test('Legacy SQLite & PGlite migration deduplicates historical active proposals and backfills seq/failure_count cleanly', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const { mkdir } = await import('node:fs/promises');
  const { resolveSuccessionDataDir, successionDatabaseFile } =
    await import('../src/store-sqlite.ts');

  const dir = await mkdtemp(join(tmpdir(), 'pier-succession-legacy-mig-'));
  const pg = new PGlite();
  t.after(async () => {
    await pg.close();
    await rm(dir, { recursive: true, force: true });
  });

  // 1. Legacy SQLite schema (without seq, failure_count, or partial unique index) with 2 active rows for same session
  await mkdir(resolveSuccessionDataDir(dir), { recursive: true });
  const rawSqlite = new DatabaseSync(successionDatabaseFile(dir));
  rawSqlite.exec(`
    CREATE TABLE succession_proposals (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      group_id TEXT NOT NULL,
      group_title TEXT NOT NULL,
      owner_id TEXT,
      status TEXT NOT NULL,
      reason TEXT NOT NULL,
      triggered_reasons_json TEXT NOT NULL,
      health_snapshot_json TEXT,
      reminded_at TEXT NOT NULL,
      auto_execute_at TEXT,
      snoozed_until TEXT,
      execution_request_id TEXT NOT NULL,
      to_session_id TEXT,
      distilled INTEGER,
      transferred_work_count INTEGER,
      rebound_directory_count INTEGER,
      verification_receipt_json TEXT,
      error_code TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );
    INSERT INTO succession_proposals (id, session_id, group_id, group_title, status, reason, triggered_reasons_json, reminded_at, auto_execute_at, execution_request_id, created_at, updated_at)
    VALUES
      ('old-reminded', 'dup-s', 'g1', 'G1', 'reminded', 'auto_retirement', '[]', '2026-12-28T00:00:00.000Z', '2026-12-28T00:30:00.000Z', 'req-1', '2026-12-28T00:00:00.000Z', '2026-12-28T00:00:00.000Z'),
      ('new-reminded', 'dup-s', 'g1', 'G1', 'reminded', 'auto_retirement', '[]', '2026-12-28T01:00:00.000Z', '2026-12-28T01:30:00.000Z', 'req-2', '2026-12-28T01:00:00.000Z', '2026-12-28T01:00:00.000Z'),
      ('legacy-failed', 'fail-s', 'g1', 'G1', 'failed', 'auto_retirement', '[]', '2026-12-28T00:00:00.000Z', '2026-12-28T00:30:00.000Z', 'req-3', '2026-12-28T00:00:00.000Z', '2026-12-28T00:00:00.000Z');
  `);
  rawSqlite.close();

  const migratedSqlite = new SqliteSuccessionStore(dir);
  t.after(() => migratedSqlite.close());
  assert.equal(migratedSqlite.getProposal('new-reminded')?.status, 'reminded');
  assert.equal(migratedSqlite.getProposal('old-reminded')?.status, 'cancelled');
  assert.equal(migratedSqlite.getProposal('legacy-failed')?.failureCount, 1);

  // P1-C: Same-millisecond legacy rows without seq inserted in z -> a order must converge identically on SQLite & PGlite
  const sameMsDir = await mkdtemp(join(tmpdir(), 'pier-succession-same-ms-mig-'));
  const sameMsPg = new PGlite();
  t.after(async () => {
    await sameMsPg.close();
    await rm(sameMsDir, { recursive: true, force: true });
  });
  await mkdir(resolveSuccessionDataDir(sameMsDir), { recursive: true });
  const rawSameMsSqlite = new DatabaseSync(successionDatabaseFile(sameMsDir));
  rawSameMsSqlite.exec(`
    CREATE TABLE succession_proposals (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      group_id TEXT NOT NULL,
      group_title TEXT NOT NULL,
      owner_id TEXT,
      status TEXT NOT NULL,
      reason TEXT NOT NULL,
      triggered_reasons_json TEXT NOT NULL,
      health_snapshot_json TEXT,
      reminded_at TEXT NOT NULL,
      auto_execute_at TEXT,
      snoozed_until TEXT,
      execution_request_id TEXT NOT NULL,
      to_session_id TEXT,
      distilled INTEGER,
      transferred_work_count INTEGER,
      rebound_directory_count INTEGER,
      verification_receipt_json TEXT,
      error_code TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );
    INSERT INTO succession_proposals (id, session_id, group_id, group_title, status, reason, triggered_reasons_json, reminded_at, auto_execute_at, execution_request_id, created_at, updated_at)
    VALUES
      ('z-dup', 'same-ms-s', 'g1', 'G1', 'reminded', 'auto_retirement', '[]', '2026-12-28T05:00:00.000Z', '2026-12-28T05:30:00.000Z', 'req-z', '2026-12-28T05:00:00.000Z', '2026-12-28T05:00:00.000Z'),
      ('a-dup', 'same-ms-s', 'g1', 'G1', 'reminded', 'auto_retirement', '[]', '2026-12-28T05:00:00.000Z', '2026-12-28T05:30:00.000Z', 'req-a', '2026-12-28T05:00:00.000Z', '2026-12-28T05:00:00.000Z');
  `);
  rawSameMsSqlite.close();
  await sameMsPg.exec(`
    CREATE TABLE "public"."succession_proposals" (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      group_id TEXT NOT NULL,
      group_title TEXT NOT NULL,
      owner_id TEXT,
      status TEXT NOT NULL,
      reason TEXT NOT NULL,
      triggered_reasons_json TEXT NOT NULL,
      health_snapshot_json TEXT,
      reminded_at TEXT NOT NULL,
      auto_execute_at TEXT,
      snoozed_until TEXT,
      execution_request_id TEXT NOT NULL,
      to_session_id TEXT,
      distilled BOOLEAN,
      transferred_work_count INTEGER,
      rebound_directory_count INTEGER,
      verification_receipt_json TEXT,
      error_code TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );
    INSERT INTO "public"."succession_proposals" (id, session_id, group_id, group_title, status, reason, triggered_reasons_json, reminded_at, auto_execute_at, execution_request_id, created_at, updated_at)
    VALUES
      ('z-dup', 'same-ms-s', 'g1', 'G1', 'reminded', 'auto_retirement', '[]', '2026-12-28T05:00:00.000Z', '2026-12-28T05:30:00.000Z', 'req-z', '2026-12-28T05:00:00.000Z', '2026-12-28T05:00:00.000Z'),
      ('a-dup', 'same-ms-s', 'g1', 'G1', 'reminded', 'auto_retirement', '[]', '2026-12-28T05:00:00.000Z', '2026-12-28T05:30:00.000Z', 'req-a', '2026-12-28T05:00:00.000Z', '2026-12-28T05:00:00.000Z');
  `);

  const sameMsSqlite = new SqliteSuccessionStore(sameMsDir);
  t.after(() => sameMsSqlite.close());
  const sameMsPgStore = new PostgresSuccessionStore(createPgliteDb(sameMsPg));
  await sameMsPgStore.init();

  const sqliteActive = sameMsSqlite.getActiveProposalForSession('same-ms-s');
  const pgActive = await sameMsPgStore.getActiveProposalForSession('same-ms-s');
  assert.equal(
    sqliteActive?.id,
    pgActive?.id,
    'SQLite & PGlite must keep identical active row on same-ms legacy migration',
  );
  assert.equal(sqliteActive?.id, 'z-dup');
  assert.equal(sameMsSqlite.getProposal('a-dup')?.status, 'cancelled');
  assert.equal((await sameMsPgStore.getProposal('a-dup'))?.status, 'cancelled');
  assert.deepEqual(
    sameMsSqlite.listProposals({ sessionId: 'same-ms-s', limit: 1 }).map((p) => p.id),
    (await sameMsPgStore.listProposals({ sessionId: 'same-ms-s', limit: 1 })).map((p) => p.id),
    'SQLite & PGlite limit=1 must match after same-ms legacy migration',
  );

  // P0-A dual-DB store contract: createAutoProposalIfEligible after backoff expiry reopens failed proposal with toSessionId in place
  for (const [storeLabel, st] of [
    ['sqlite', sameMsSqlite],
    ['pglite', sameMsPgStore],
  ] as const) {
    const pId = randomUUID();
    const origReqId = randomUUID();
    const ts = '2026-12-28T10:00:00.000Z';
    await st.createProposal({
      id: pId,
      sessionId: 'p0a-reopen-s',
      groupId: 'g-p0a',
      groupTitle: 'P0A',
      reason: 'auto_retirement',
      triggeredReasons: ['high'],
      remindedAt: ts,
      autoExecuteAt: ts,
      executionRequestId: origReqId,
      createdAt: ts,
    });
    await st.updateProposal(pId, {
      status: 'failed',
      toSessionId: 'coord-created-once',
      errorCode: 'db_busy',
      errorMessage: 'busy',
      failureCount: 1,
      completedAt: ts,
      updatedAt: ts,
    });
    const reopened = await st.createAutoProposalIfEligible(
      {
        id: randomUUID(),
        sessionId: 'p0a-reopen-s',
        groupId: 'g-p0a',
        groupTitle: 'P0A',
        reason: 'auto_retirement',
        triggeredReasons: ['high again'],
        remindedAt: '2026-12-28T11:05:00.000Z',
        autoExecuteAt: '2026-12-28T11:35:00.000Z',
        executionRequestId: randomUUID(),
        createdAt: '2026-12-28T11:05:00.000Z',
      },
      {
        nowMs: Date.parse('2026-12-28T11:05:00.000Z'),
        isBackoffActive: () => false,
      },
    );
    assert.equal(
      reopened.status,
      'created',
      `[${storeLabel}] must reopen resumable failed proposal`,
    );
    assert.equal(reopened.proposal.id, pId, `[${storeLabel}] must keep original proposal id`);
    assert.equal(
      reopened.proposal.executionRequestId,
      origReqId,
      `[${storeLabel}] must preserve original executionRequestId`,
    );
    assert.equal(
      reopened.proposal.toSessionId,
      'coord-created-once',
      `[${storeLabel}] must preserve persisted toSessionId`,
    );
    assert.equal(
      (await st.listProposals({ sessionId: 'p0a-reopen-s', limit: 10 })).length,
      1,
      `[${storeLabel}] must not insert a duplicate proposal row`,
    );
  }

  // 2. Legacy Postgres schema with duplicate active rows & missing seq/failure_count
  await pg.exec(`
    CREATE TABLE "public"."succession_proposals" (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      group_id TEXT NOT NULL,
      group_title TEXT NOT NULL,
      owner_id TEXT,
      status TEXT NOT NULL,
      reason TEXT NOT NULL,
      triggered_reasons_json TEXT NOT NULL,
      health_snapshot_json TEXT,
      reminded_at TEXT NOT NULL,
      auto_execute_at TEXT,
      snoozed_until TEXT,
      execution_request_id TEXT NOT NULL,
      to_session_id TEXT,
      distilled BOOLEAN,
      transferred_work_count INTEGER,
      rebound_directory_count INTEGER,
      verification_receipt_json TEXT,
      error_code TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );
    INSERT INTO "public"."succession_proposals" (id, session_id, group_id, group_title, status, reason, triggered_reasons_json, reminded_at, auto_execute_at, execution_request_id, created_at, updated_at)
    VALUES
      ('old-reminded', 'dup-s', 'g1', 'G1', 'reminded', 'auto_retirement', '[]', '2026-12-28T00:00:00.000Z', '2026-12-28T00:30:00.000Z', 'req-1', '2026-12-28T00:00:00.000Z', '2026-12-28T00:00:00.000Z'),
      ('new-reminded', 'dup-s', 'g1', 'G1', 'reminded', 'auto_retirement', '[]', '2026-12-28T01:00:00.000Z', '2026-12-28T01:30:00.000Z', 'req-2', '2026-12-28T01:00:00.000Z', '2026-12-28T01:00:00.000Z'),
      ('legacy-failed', 'fail-s', 'g1', 'G1', 'failed', 'auto_retirement', '[]', '2026-12-28T00:00:00.000Z', '2026-12-28T00:30:00.000Z', 'req-3', '2026-12-28T00:00:00.000Z', '2026-12-28T00:00:00.000Z');
  `);

  const migratedPg = new PostgresSuccessionStore(createPgliteDb(pg));
  await migratedPg.init();
  assert.equal((await migratedPg.getProposal('new-reminded'))?.status, 'reminded');
  assert.equal((await migratedPg.getProposal('old-reminded'))?.status, 'cancelled');
  assert.equal((await migratedPg.getProposal('legacy-failed'))?.failureCount, 1);
});

test('R3 P0 (SQLite + PGlite): manual triggerSessionSuccession reuses failed/delivery_unknown in place (no requestId rotation) while rotating genuine create_unsupported failures', async (t) => {
  // Single source of truth predicate checks
  assert.equal(isResumableFailedProposal(undefined), false);
  assert.equal(
    isResumableFailedProposal({ status: 'failed', errorCode: 'delivery_unknown' }),
    true,
  );
  assert.equal(
    isResumableFailedProposal({
      status: 'failed',
      toSessionId: 'coord-2',
      errorCode: 'db_busy',
    }),
    true,
  );
  assert.equal(
    isResumableFailedProposal({ status: 'failed', errorCode: 'create_unsupported' }),
    false,
  );
  assert.equal(isResumableFailedProposal({ status: 'completed', toSessionId: 'coord-2' }), false);

  async function runManualTriggerSuite(label: string, store: SuccessionStoreLike) {
    let fakeNow = 1_700_000_000_000;
    let mode: 'delivery_unknown' | 'transient_after_unknown' | 'complete' | 'create_unsupported' =
      'delivery_unknown';
    const seenReqIds: string[] = [];

    const host = {
      stateDir: '/tmp',
      options: {},
      log() {},
      notifyWorkspaceChange() {},
      emitPluginEvent() {},
      async listSessions() {
        return { sessions: [], issues: [] };
      },
      async listSuccessionCandidates(): Promise<readonly SessionSuccessionCandidate[]> {
        return [
          {
            sessionId: 'manual-unknown-s',
            groupId: 'g-manual',
            groupTitle: 'Manual Unknown',
            isCutoverBlocked: false,
            openWorkCount: 1,
          },
          {
            sessionId: 'manual-unsupported-s',
            groupId: 'g-unsupported',
            groupTitle: 'Manual Unsupported',
            isCutoverBlocked: false,
            openWorkCount: 1,
          },
        ];
      },
      async executeSessionSuccession(input: {
        fromSessionId: string;
        groupId?: string;
        requestId: string;
      }) {
        seenReqIds.push(input.requestId);
        if (mode === 'delivery_unknown') {
          throw new PierError('delivery_unknown', 'receipt lost after native create', 502);
        }
        if (mode === 'transient_after_unknown') {
          throw new PierError('db_busy', 'transient reconcile error', 503);
        }
        if (mode === 'create_unsupported') {
          throw new PierError('create_unsupported', 'runtime create disabled', 409);
        }
        return {
          fromSessionId: input.fromSessionId,
          toSessionId: `${input.fromSessionId}-gen2`,
          groupId: input.groupId ?? 'g-manual',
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
          checks: [],
        };
      },
    } as unknown as PierPluginServerHost;

    const engine = new SuccessionEngine(store, host, { sweepIntervalMs: 0, now: () => fakeNow });
    await engine.start();

    // 1. First manual trigger hits delivery_unknown -> failed with toSessionId undefined
    const p1 = await engine.triggerSessionSuccession('manual-unknown-s', {
      distillBeforeCutover: false,
    });
    assert.equal(p1.status, 'failed');
    assert.equal(p1.errorCode, 'delivery_unknown');
    assert.equal(p1.toSessionId, undefined);
    const origReqId = p1.executionRequestId;

    // 2. Second manual trigger hits transient 503 during reconcile -> MUST reuse p1 & origReqId AND preserve delivery_unknown!
    mode = 'transient_after_unknown';
    fakeNow += 10_000;
    const p2 = await engine.triggerSessionSuccession('manual-unknown-s', {
      distillBeforeCutover: false,
    });
    assert.equal(
      p2.id,
      p1.id,
      `[${label}] manual trigger after delivery_unknown must reuse same proposal`,
    );
    assert.equal(p2.executionRequestId, origReqId, `[${label}] must preserve executionRequestId`);
    assert.equal(
      p2.errorCode,
      'delivery_unknown',
      `[${label}] must not downgrade delivery_unknown`,
    );

    // 3. Third manual trigger succeeds -> still same proposal & origReqId!
    mode = 'complete';
    fakeNow += 10_000;
    const p3 = await engine.triggerSessionSuccession('manual-unknown-s', {
      distillBeforeCutover: false,
    });
    assert.equal(p3.id, p1.id);
    assert.equal(p3.status, 'completed');
    assert.equal(p3.toSessionId, 'manual-unknown-s-gen2');
    assert.deepEqual(
      seenReqIds.slice(0, 3),
      [origReqId, origReqId, origReqId],
      `[${label}] all 3 manual trigger attempts for delivery_unknown must share original executionRequestId`,
    );

    // 4. Genuine creation failure (create_unsupported) -> subsequent manual trigger creates a fresh proposal with new requestId and completes
    mode = 'create_unsupported';
    const failUnsupported = await engine.triggerSessionSuccession('manual-unsupported-s', {
      distillBeforeCutover: false,
    });
    assert.equal(failUnsupported.status, 'failed');
    assert.equal(failUnsupported.errorCode, 'create_unsupported');

    mode = 'complete';
    fakeNow += 10_000;
    const retryUnsupported = await engine.triggerSessionSuccession('manual-unsupported-s', {
      distillBeforeCutover: false,
    });
    assert.equal(retryUnsupported.status, 'completed');
    assert.notEqual(
      retryUnsupported.id,
      failUnsupported.id,
      `[${label}] genuine create_unsupported failure should allow fresh manual proposal`,
    );
    assert.notEqual(
      retryUnsupported.executionRequestId,
      failUnsupported.executionRequestId,
      `[${label}] genuine create_unsupported retry must rotate executionRequestId`,
    );

    engine.close();
  }

  const dir = await mkdtemp(join(tmpdir(), 'pier-succession-r3-manual-'));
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

  await runManualTriggerSuite('sqlite', sqliteStore);
  await runManualTriggerSuite('pglite', pgStore);
});

test('R4 P0 & P1 (SQLite + PGlite + restart): dismissed delivery_unknown/toSessionId resumes on manual trigger without rotating ID, and confirmed failed/create_unsupported exits delivery_unknown while 503 preserves it', async (t) => {
  assert.equal(hasUnsettledCreationFact({ errorCode: 'delivery_unknown' }), true);
  assert.equal(
    isManuallyResumableProposal({ status: 'skipped', errorCode: 'delivery_unknown' }),
    true,
  );
  assert.equal(isManuallyResumableProposal({ status: 'skipped', toSessionId: 'coord-2' }), true);
  assert.equal(
    isManuallyResumableProposal({ status: 'skipped', errorCode: 'create_unsupported' }),
    false,
  );
  assert.equal(
    isResumableFailedProposal({ status: 'skipped', errorCode: 'delivery_unknown' }),
    false,
  );

  async function runR4DualDbSuite(
    label: string,
    store1: SuccessionStoreLike,
    reopenStore: () => Promise<SuccessionStoreLike>,
  ) {
    let fakeNow = 1_700_000_000_000;
    let unknownMode: 'delivery_unknown' | 'complete' = 'delivery_unknown';
    let reconcileMode:
      | 'delivery_unknown'
      | 'db_busy_503'
      | 'confirmed_create_unsupported'
      | 'complete' = 'delivery_unknown';
    const seenUnknownReqIds: string[] = [];
    const seenReconcileReqIds: string[] = [];

    const makeHost = () =>
      ({
        stateDir: '/tmp',
        options: {},
        log() {},
        notifyWorkspaceChange() {},
        emitPluginEvent() {},
        async listSessions() {
          return { sessions: [], issues: [] };
        },
        async readSessionConfiguration(id: string) {
          return {
            session: {
              id,
              nativeId: id,
              agent: 'agy-app',
              title: 'R4 Coord',
              cwd: '/tmp',
              updatedAt: new Date(fakeNow).toISOString(),
              activity: { state: 'idle' },
            },
            replySelection: { model: 'Gemini Neon (High)' },
          };
        },
        async readSessionHealth(id: string) {
          return {
            sessionId: id,
            level: 'retire_recommended' as const,
            activeContextTokens: 350_000,
            contextWindowTokens: 1_000_000,
            agent: 'agy-app',
            reasons: ['context high'],
          };
        },
        async listSuccessionCandidates(): Promise<readonly SessionSuccessionCandidate[]> {
          return [
            {
              sessionId: 'r4-dismiss-s',
              groupId: 'g-r4-dismiss',
              groupTitle: 'R4 Dismiss',
              isCutoverBlocked: false,
              openWorkCount: 1,
            },
            {
              sessionId: 'r4-reconcile-s',
              groupId: 'g-r4-reconcile',
              groupTitle: 'R4 Reconcile',
              isCutoverBlocked: false,
              openWorkCount: 1,
            },
          ];
        },
        async executeSessionSuccession(input: {
          fromSessionId: string;
          groupId?: string;
          requestId: string;
        }) {
          if (input.fromSessionId === 'r4-dismiss-s') {
            seenUnknownReqIds.push(input.requestId);
            if (unknownMode === 'delivery_unknown') {
              throw new PierError('delivery_unknown', 'receipt lost', 502);
            }
            return {
              fromSessionId: input.fromSessionId,
              toSessionId: 'r4-dismiss-gen2',
              groupId: input.groupId ?? 'g-r4-dismiss',
              distilled: false,
              transferredWorkCount: 1,
            };
          }
          seenReconcileReqIds.push(input.requestId);
          if (reconcileMode === 'delivery_unknown') {
            throw new PierError('delivery_unknown', 'receipt lost', 502);
          }
          if (reconcileMode === 'db_busy_503') {
            throw new PierError('db_busy', 'SQLITE_BUSY during reconcile', 503);
          }
          if (reconcileMode === 'confirmed_create_unsupported') {
            throw new PierError(
              'create_unsupported',
              'journal confirmed creation failed',
              409,
              undefined,
              { creationConfirmedFailed: true },
            );
          }
          return {
            fromSessionId: input.fromSessionId,
            toSessionId: 'r4-reconcile-gen2',
            groupId: input.groupId ?? 'g-r4-reconcile',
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
            checks: [],
          };
        },
      }) as unknown as PierPluginServerHost;

    // --- Phase 1 (before restart) ---
    const engine1 = new SuccessionEngine(store1, makeHost(), {
      sweepIntervalMs: 0,
      now: () => fakeNow,
    });
    await engine1.start();

    // P0: delivery_unknown -> dismiss (skipped) -> auto sweep stays quiet
    const dismissFail = await engine1.triggerSessionSuccession('r4-dismiss-s', {
      distillBeforeCutover: false,
    });
    assert.equal(dismissFail.status, 'failed');
    assert.equal(dismissFail.errorCode, 'delivery_unknown');
    const dismissed = await engine1.skipProposal(dismissFail.id);
    assert.equal(dismissed.status, 'skipped');
    fakeNow += 2 * 60 * 60_000;
    assert.equal(
      await engine1.evaluateSession('r4-dismiss-s'),
      undefined,
      `[${label}] auto sweep must respect user dismiss (skipped)`,
    );

    // P1: delivery_unknown -> transient 503 keeps delivery_unknown
    const recFail = await engine1.triggerSessionSuccession('r4-reconcile-s', {
      distillBeforeCutover: false,
    });
    assert.equal(recFail.status, 'failed');
    assert.equal(recFail.errorCode, 'delivery_unknown');
    reconcileMode = 'db_busy_503';
    const rec503 = await engine1.triggerSessionSuccession('r4-reconcile-s', {
      distillBeforeCutover: false,
    });
    assert.equal(rec503.id, recFail.id);
    assert.equal(
      rec503.errorCode,
      'delivery_unknown',
      `[${label}] 503 must preserve delivery_unknown`,
    );
    assert.equal(rec503.executionRequestId, recFail.executionRequestId);

    engine1.close();

    // --- Phase 2 (fresh store & engine after restart) ---
    const store2 = await reopenStore();
    const engine2 = new SuccessionEngine(store2, makeHost(), {
      sweepIntervalMs: 0,
      now: () => fakeNow,
    });
    await engine2.start();

    // P0 after restart: manual triggerSessionSuccession resumes the skipped delivery_unknown proposal with SAME id & requestId!
    unknownMode = 'complete';
    const resumed = await engine2.triggerSessionSuccession('r4-dismiss-s', {
      distillBeforeCutover: false,
    });
    assert.equal(
      resumed.id,
      dismissFail.id,
      `[${label}] manual trigger must resume skipped delivery_unknown`,
    );
    assert.equal(
      resumed.executionRequestId,
      dismissFail.executionRequestId,
      `[${label}] must preserve original executionRequestId after dismiss + restart`,
    );
    assert.equal(resumed.status, 'completed');
    assert.deepEqual(seenUnknownReqIds, [
      dismissFail.executionRequestId,
      dismissFail.executionRequestId,
    ]);

    // P1 after restart: authoritative confirmed failure exits delivery_unknown -> next retry rotates requestId & completes!
    reconcileMode = 'confirmed_create_unsupported';
    const exited = await engine2.triggerSessionSuccession('r4-reconcile-s', {
      distillBeforeCutover: false,
    });
    assert.equal(exited.id, recFail.id);
    assert.equal(exited.status, 'failed');
    assert.equal(
      exited.errorCode,
      'create_unsupported',
      `[${label}] authoritative creationConfirmedFailed must exit delivery_unknown`,
    );

    reconcileMode = 'complete';
    const recovered = await engine2.executeProposalNow(exited.id, {
      distillBeforeCutover: false,
    });
    assert.equal(recovered.status, 'completed');
    assert.notEqual(
      recovered.executionRequestId,
      recFail.executionRequestId,
      `[${label}] retry after exiting delivery_unknown must rotate executionRequestId`,
    );
    assert.equal(seenReconcileReqIds.length, 4);
    assert.equal(seenReconcileReqIds[0], recFail.executionRequestId);
    assert.equal(seenReconcileReqIds[1], recFail.executionRequestId);
    assert.equal(seenReconcileReqIds[2], recFail.executionRequestId);
    assert.notEqual(seenReconcileReqIds[3], recFail.executionRequestId);

    engine2.close();
  }

  const dir = await mkdtemp(join(tmpdir(), 'pier-succession-r4-dual-'));
  const sqlite1 = new SqliteSuccessionStore(dir);
  let sqlite2: SqliteSuccessionStore | undefined;
  const pg = new PGlite();
  const pgDb = createPgliteDb(pg);
  const pg1 = new PostgresSuccessionStore(pgDb);
  await pg1.init();

  t.after(async () => {
    sqlite1.close();
    sqlite2?.close();
    await pg1.close();
    await pg.close();
    await rm(dir, { recursive: true, force: true });
  });

  await runR4DualDbSuite('sqlite', sqlite1, async () => {
    sqlite1.close();
    sqlite2 = new SqliteSuccessionStore(dir);
    return sqlite2;
  });
  await runR4DualDbSuite('pglite', pg1, async () => {
    const pg2 = new PostgresSuccessionStore(pgDb);
    await pg2.init();
    return pg2;
  });
});

test('R5 P0-1 & P0-2 (SQLite + PGlite): non-authoritative 404 never clears delivery_unknown, and direct execution of ordinary historical skipped proposal is rejected', async (t) => {
  async function runR5Suite(label: string, store: SuccessionStoreLike) {
    let fakeNow = 1_700_000_000_000;
    let execMode: 'delivery_unknown' | 'archived_404' | 'complete' = 'delivery_unknown';
    const seenReqIds: string[] = [];

    const host = {
      stateDir: '/tmp',
      options: {},
      log() {},
      notifyWorkspaceChange() {},
      emitPluginEvent() {},
      async listSessions() {
        return { sessions: [], issues: [] };
      },
      async listSuccessionCandidates(): Promise<readonly SessionSuccessionCandidate[]> {
        return [
          {
            sessionId: 'r5-s',
            groupId: 'g-r5',
            groupTitle: 'R5 Group',
            isCutoverBlocked: false,
            openWorkCount: 1,
          },
        ];
      },
      async executeSessionSuccession(input: {
        fromSessionId: string;
        groupId?: string;
        requestId: string;
      }) {
        seenReqIds.push(input.requestId);
        if (execMode === 'delivery_unknown') {
          throw new PierError('delivery_unknown', 'receipt lost', 502);
        }
        if (execMode === 'archived_404') {
          // Non-authoritative 404 (no creationConfirmedFailed flag) must NEVER clear delivery_unknown!
          throw new PierError('succession_candidate_not_found', 'matter archived', 404);
        }
        return {
          fromSessionId: input.fromSessionId,
          toSessionId: 'r5-gen2',
          groupId: input.groupId ?? 'g-r5',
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
          checks: [],
        };
      },
    } as unknown as PierPluginServerHost;

    const engine = new SuccessionEngine(store, host, { sweepIntervalMs: 0, now: () => fakeNow });
    await engine.start();

    // P0-2 setup: ordinary historical proposal A is skipped (no toSessionId, no delivery_unknown)
    const propA = await store.createProposal({
      id: randomUUID(),
      sessionId: 'r5-s',
      groupId: 'g-r5',
      groupTitle: 'R5 Group',
      reason: 'auto_retirement',
      triggeredReasons: ['old'],
      remindedAt: new Date(fakeNow).toISOString(),
      autoExecuteAt: null,
      executionRequestId: randomUUID(),
      createdAt: new Date(fakeNow).toISOString(),
    });
    await engine.skipProposal(propA.id);

    // Proposal B triggers -> hits delivery_unknown -> dismissed to skipped
    fakeNow += 10_000;
    const propB = await engine.triggerSessionSuccession('r5-s', { distillBeforeCutover: false });
    assert.equal(propB.status, 'failed');
    assert.equal(propB.errorCode, 'delivery_unknown');
    await engine.skipProposal(propB.id);

    // P0-2: Direct executeProposalNow(propA.id) MUST be rejected with 409 AND raw SQL CAS rejects ordinary skipped!
    await assert.rejects(
      () => engine.executeProposalNow(propA.id, { distillBeforeCutover: false }),
      (err: unknown) => err instanceof PierError && err.code === 'invalid_proposal_state',
      `[${label}] ordinary historical skipped proposal must be rejected on direct execute`,
    );
    assert.equal(
      await store.claimProposalForExecution(propA.id, ['skipped'], {
        expectedExecutionRequestId: propA.executionRequestId,
      }),
      undefined,
      `[${label}] SQL CAS must reject claiming ordinary skipped row without unsettled creation fact`,
    );
    assert.equal(seenReqIds.length, 1, `[${label}] rejected ordinary skipped must not execute`);

    // P0-1: Retry propB while matter is archived (non-authoritative 404) -> MUST stay delivery_unknown!
    execMode = 'archived_404';
    fakeNow += 10_000;
    const after404 = await engine.executeProposalNow(propB.id, { distillBeforeCutover: false });
    assert.equal(after404.id, propB.id);
    assert.equal(after404.status, 'failed');
    assert.equal(
      after404.errorCode,
      'delivery_unknown',
      `[${label}] non-authoritative 404 must NOT clear delivery_unknown`,
    );
    assert.equal(after404.executionRequestId, propB.executionRequestId);

    // After unarchiving matter, triggerSessionSuccession still reuses propB & original executionRequestId!
    execMode = 'complete';
    fakeNow += 10_000;
    const done = await engine.triggerSessionSuccession('r5-s', { distillBeforeCutover: false });
    assert.equal(done.id, propB.id);
    assert.equal(done.status, 'completed');
    assert.equal(done.executionRequestId, propB.executionRequestId);
    assert.deepEqual(
      seenReqIds,
      [propB.executionRequestId, propB.executionRequestId, propB.executionRequestId],
      `[${label}] all attempts must preserve propB executionRequestId`,
    );

    engine.close();
  }

  const dir = await mkdtemp(join(tmpdir(), 'pier-succession-r5-dual-'));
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

  await runR5Suite('sqlite', sqliteStore);
  await runR5Suite('pglite', pgStore);
});

test('R6b P1 (SQLite + PGlite): SQL NOT EXISTS atomically blocks claiming superseded resumable skipped proposals (delivery_unknown & toSessionId) and concurrent newer insert returns 409', async (t) => {
  const { executeSuccessionProposal } = await import('../src/engine-executor.ts');

  async function runR6bSuite(label: string, store: SuccessionStoreLike) {
    const sameTs = '2026-12-29T11:00:00.000Z';

    // (a1) Superseded resumable skipped proposal with errorCode='delivery_unknown' (same created_at, higher seq newer row)
    const oldUnknownId = randomUUID();
    const oldUnknownReqId = randomUUID();
    await store.createProposal({
      id: oldUnknownId,
      sessionId: 'r6b-unknown-s',
      groupId: 'g-r6b',
      groupTitle: 'R6b',
      reason: 'manual',
      triggeredReasons: ['old unknown'],
      remindedAt: sameTs,
      autoExecuteAt: sameTs,
      executionRequestId: oldUnknownReqId,
      createdAt: sameTs,
    });
    await store.updateProposal(oldUnknownId, {
      status: 'skipped',
      errorCode: 'delivery_unknown',
      errorMessage: 'lost receipt',
      completedAt: sameTs,
      updatedAt: sameTs,
    });
    const newerUnknownId = randomUUID();
    await store.createProposal({
      id: newerUnknownId,
      sessionId: 'r6b-unknown-s',
      groupId: 'g-r6b',
      groupTitle: 'R6b',
      reason: 'manual',
      triggeredReasons: ['newer same-ms'],
      remindedAt: sameTs,
      autoExecuteAt: sameTs,
      executionRequestId: randomUUID(),
      createdAt: sameTs,
    });
    await store.updateProposal(newerUnknownId, {
      status: 'skipped',
      errorCode: 'delivery_unknown',
      completedAt: sameTs,
      updatedAt: sameTs,
    });
    const claimedOldUnknown = await store.claimProposalForExecution(oldUnknownId, ['skipped'], {
      expectedExecutionRequestId: oldUnknownReqId,
    });
    assert.equal(
      claimedOldUnknown,
      undefined,
      `[${label}] SQL CAS must reject claiming superseded skipped/delivery_unknown row`,
    );

    // (a2) Superseded resumable skipped proposal with toSessionId (same created_at, higher seq newer row)
    const oldCreatedId = randomUUID();
    const oldCreatedReqId = randomUUID();
    await store.createProposal({
      id: oldCreatedId,
      sessionId: 'r6b-created-s',
      groupId: 'g-r6b',
      groupTitle: 'R6b',
      reason: 'manual',
      triggeredReasons: ['old created'],
      remindedAt: sameTs,
      autoExecuteAt: sameTs,
      executionRequestId: oldCreatedReqId,
      createdAt: sameTs,
    });
    await store.updateProposal(oldCreatedId, {
      status: 'skipped',
      toSessionId: 'coord-created-old',
      errorCode: 'db_busy',
      completedAt: sameTs,
      updatedAt: sameTs,
    });
    const newerCreatedId = randomUUID();
    await store.createProposal({
      id: newerCreatedId,
      sessionId: 'r6b-created-s',
      groupId: 'g-r6b',
      groupTitle: 'R6b',
      reason: 'manual',
      triggeredReasons: ['newer same-ms'],
      remindedAt: sameTs,
      autoExecuteAt: sameTs,
      executionRequestId: randomUUID(),
      createdAt: sameTs,
    });
    await store.updateProposal(newerCreatedId, {
      status: 'skipped',
      toSessionId: 'coord-created-new',
      errorCode: 'db_busy',
      completedAt: sameTs,
      updatedAt: sameTs,
    });
    const claimedOldCreated = await store.claimProposalForExecution(oldCreatedId, ['skipped'], {
      expectedExecutionRequestId: oldCreatedReqId,
    });
    assert.equal(
      claimedOldCreated,
      undefined,
      `[${label}] SQL CAS must reject claiming superseded skipped/toSessionId row`,
    );

    // (b) Race between executor's pre-claim latest check and SQL CAS claim:
    //     A newer proposal (same created_at, higher seq) is concurrently inserted right before claimProposalForExecution!
    const raceOldId = randomUUID();
    const raceOldReqId = randomUUID();
    await store.createProposal({
      id: raceOldId,
      sessionId: 'r6b-race-s',
      groupId: 'g-r6b',
      groupTitle: 'R6b',
      reason: 'manual',
      triggeredReasons: ['race old'],
      remindedAt: sameTs,
      autoExecuteAt: sameTs,
      executionRequestId: raceOldReqId,
      createdAt: sameTs,
    });
    const raceOld = (await store.updateProposal(raceOldId, {
      status: 'skipped',
      errorCode: 'delivery_unknown',
      errorMessage: 'lost receipt',
      completedAt: sameTs,
      updatedAt: sameTs,
    }))!;

    let injectedConcurrentNewer = false;
    let execCalls = 0;
    const racingStore: SuccessionStoreLike = {
      close: () => store.close(),
      getPolicy: () => store.getPolicy(),
      updatePolicy: (p) => store.updatePolicy(p),
      getProposal: (id) => store.getProposal(id),
      getActiveProposalForSession: (sid) => store.getActiveProposalForSession(sid),
      listProposals: (f) => store.listProposals(f),
      createProposal: (i) => store.createProposal(i),
      createAutoProposalIfEligible: (i, o) => store.createAutoProposalIfEligible(i, o),
      createOrReuseManualProposal: (i, o) => store.createOrReuseManualProposal(i, o),
      updateProposal: (id, p) => store.updateProposal(id, p),
      snoozeProposal: (id, i) => store.snoozeProposal(id, i),
      skipProposal: (id, i) => store.skipProposal(id, i),
      reopenExpiredSnoozedProposal: (id, sid, nowIso, p) =>
        store.reopenExpiredSnoozedProposal(id, sid, nowIso, p),
      async claimProposalForExecution(id, expectedStatuses, options) {
        if (!injectedConcurrentNewer && id === raceOldId) {
          injectedConcurrentNewer = true;
          await store.createProposal({
            id: randomUUID(),
            sessionId: 'r6b-race-s',
            groupId: 'g-r6b',
            groupTitle: 'R6b',
            reason: 'manual',
            triggeredReasons: ['concurrent newer'],
            remindedAt: sameTs,
            autoExecuteAt: sameTs,
            executionRequestId: randomUUID(),
            createdAt: sameTs,
          });
        }
        return store.claimProposalForExecution(id, expectedStatuses, options);
      },
    };
    const host = {
      stateDir: '/tmp',
      options: {},
      log() {},
      notifyWorkspaceChange() {},
      emitPluginEvent() {},
      async executeSessionSuccession() {
        execCalls += 1;
        throw new Error('must not execute superseded skipped proposal');
      },
    } as unknown as PierPluginServerHost;

    await assert.rejects(
      () =>
        executeSuccessionProposal(
          {
            store: racingStore,
            host,
            now: () => Date.parse(sameTs),
            executingIds: new Set(),
            armNextTimer: async () => {},
          },
          raceOld,
          { distillBeforeCutover: false, distillTimeoutMs: 5_000 },
        ),
      (err: unknown) =>
        err instanceof PierError && err.status === 409 && err.code === 'invalid_proposal_state',
      `[${label}] concurrent newer proposal before SQL CAS must reject with 409 invalid_proposal_state`,
    );
    assert.equal(execCalls, 0, `[${label}] superseded skipped proposal must never execute`);
    assert.equal(
      (await store.getProposal(raceOldId))?.status,
      'skipped',
      `[${label}] superseded row must stay skipped`,
    );
  }

  const dir = await mkdtemp(join(tmpdir(), 'pier-succession-r6b-'));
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

  await runR6bSuite('sqlite', sqliteStore);
  await runR6bSuite('pglite', pgStore);
});

test('R7 P1-1 & P1-2 (SQLite + PGlite): outer NOT EXISTS blocks superseded failed/reminded/snoozed claims (409, no 2067/23505) and atomic snooze/skip reject delayed resurrection', async (t) => {
  const { executeSuccessionProposal } = await import('../src/engine-executor.ts');

  async function runR7Suite(label: string, store: SuccessionStoreLike) {
    const sameTs = '2026-12-29T12:00:00.000Z';
    let execCalls = 0;
    const host = {
      stateDir: '/tmp',
      options: {},
      log() {},
      notifyWorkspaceChange() {},
      emitPluginEvent() {},
      async executeSessionSuccession() {
        execCalls += 1;
        throw new Error('superseded or resurrected proposal must never execute');
      },
    } as unknown as PierPluginServerHost;

    // --- (1) Historical failed proposal superseded by a newer ACTIVE reminded proposal ---
    // Direct CAS MUST return undefined (no 2067 / 23505 unique error!) and executor MUST throw 409!
    const oldFailActiveId = randomUUID();
    const oldFailActiveReqId = randomUUID();
    await store.createProposal({
      id: oldFailActiveId,
      sessionId: 'r7-fail-active',
      groupId: 'g-r7',
      groupTitle: 'R7',
      reason: 'auto_retirement',
      triggeredReasons: ['old fail'],
      remindedAt: sameTs,
      autoExecuteAt: sameTs,
      executionRequestId: oldFailActiveReqId,
      createdAt: sameTs,
    });
    const oldFailActive = (await store.updateProposal(oldFailActiveId, {
      status: 'failed',
      errorCode: 'create_unsupported',
      errorMessage: 'old failure',
      failureCount: 1,
      completedAt: sameTs,
      updatedAt: sameTs,
    }))!;
    await store.createProposal({
      id: randomUUID(),
      sessionId: 'r7-fail-active',
      groupId: 'g-r7',
      groupTitle: 'R7',
      reason: 'manual',
      triggeredReasons: ['newer active'],
      remindedAt: sameTs,
      autoExecuteAt: sameTs,
      executionRequestId: randomUUID(),
      createdAt: sameTs,
    });
    assert.equal(
      await store.claimProposalForExecution(oldFailActiveId, ['failed'], {
        expectedExecutionRequestId: oldFailActiveReqId,
        resetExecutionRequestId: randomUUID(),
      }),
      undefined,
      `[${label}] superseded failed proposal with newer active row must return undefined without throwing 2067/23505`,
    );
    await assert.rejects(
      () =>
        executeSuccessionProposal(
          {
            store,
            host,
            now: () => Date.parse(sameTs),
            executingIds: new Set(),
            armNextTimer: async () => {},
          },
          oldFailActive,
          { distillBeforeCutover: false, distillTimeoutMs: 5_000 },
        ),
      (err: unknown) =>
        err instanceof PierError && err.status === 409 && err.code === 'invalid_proposal_state',
      `[${label}] executing failed proposal superseded by newer active must throw 409`,
    );
    assert.equal(
      (await store.getProposal(oldFailActiveId))?.executionRequestId,
      oldFailActiveReqId,
      `[${label}] superseded failed proposal must not rotate executionRequestId`,
    );

    // --- (2) Historical failed proposal superseded by newer failed/delivery_unknown OR skipped ---
    for (const newerCase of ['delivery_unknown', 'skipped'] as const) {
      const sid = `r7-fail-vs-${newerCase}`;
      const oldId = randomUUID();
      const oldReqId = randomUUID();
      await store.createProposal({
        id: oldId,
        sessionId: sid,
        groupId: 'g-r7',
        groupTitle: 'R7',
        reason: 'auto_retirement',
        triggeredReasons: ['old fail'],
        remindedAt: sameTs,
        autoExecuteAt: sameTs,
        executionRequestId: oldReqId,
        createdAt: sameTs,
      });
      const oldFail = (await store.updateProposal(oldId, {
        status: 'failed',
        errorCode: 'create_unsupported',
        failureCount: 1,
        completedAt: sameTs,
        updatedAt: sameTs,
      }))!;
      const newerId = randomUUID();
      await store.createProposal({
        id: newerId,
        sessionId: sid,
        groupId: 'g-r7',
        groupTitle: 'R7',
        reason: 'manual',
        triggeredReasons: ['newer'],
        remindedAt: sameTs,
        autoExecuteAt: sameTs,
        executionRequestId: randomUUID(),
        createdAt: sameTs,
      });
      await store.updateProposal(
        newerId,
        newerCase === 'delivery_unknown'
          ? {
              status: 'failed',
              errorCode: 'delivery_unknown',
              failureCount: 1,
              completedAt: sameTs,
              updatedAt: sameTs,
            }
          : {
              status: 'skipped',
              completedAt: sameTs,
              updatedAt: sameTs,
            },
      );
      assert.equal(
        await store.claimProposalForExecution(oldId, ['failed'], {
          expectedExecutionRequestId: oldReqId,
          resetExecutionRequestId: randomUUID(),
        }),
        undefined,
        `[${label}] superseded failed proposal vs ${newerCase} must return undefined on direct CAS`,
      );
      await assert.rejects(
        () =>
          executeSuccessionProposal(
            {
              store,
              host,
              now: () => Date.parse(sameTs),
              executingIds: new Set(),
              armNextTimer: async () => {},
            },
            oldFail,
            { distillBeforeCutover: false, distillTimeoutMs: 5_000 },
          ),
        (err: unknown) =>
          err instanceof PierError && err.status === 409 && err.code === 'invalid_proposal_state',
        `[${label}] executing failed proposal superseded by ${newerCase} must throw 409`,
      );
      assert.equal(
        (await store.getProposal(oldId))?.executionRequestId,
        oldReqId,
        `[${label}] superseded failed vs ${newerCase} must not rotate executionRequestId`,
      );
    }

    // --- (3) P1-2: Delayed snooze after concurrent skip + newer unsettled proposal MUST NOT resurrect ---
    const snoozeOldId = randomUUID();
    await store.createProposal({
      id: snoozeOldId,
      sessionId: 'r7-snooze-race',
      groupId: 'g-r7',
      groupTitle: 'R7',
      reason: 'auto_retirement',
      triggeredReasons: ['old'],
      remindedAt: sameTs,
      autoExecuteAt: sameTs,
      executionRequestId: randomUUID(),
      createdAt: sameTs,
    });
    let injectedRaceOnSnooze = false;
    const snoozeRacingStore: SuccessionStoreLike = {
      close: () => store.close(),
      getPolicy: () => store.getPolicy(),
      updatePolicy: (p) => store.updatePolicy(p),
      getProposal: (id) => store.getProposal(id),
      getActiveProposalForSession: (sid) => store.getActiveProposalForSession(sid),
      listProposals: (f) => store.listProposals(f),
      createProposal: (i) => store.createProposal(i),
      createAutoProposalIfEligible: (i, o) => store.createAutoProposalIfEligible(i, o),
      createOrReuseManualProposal: (i, o) => store.createOrReuseManualProposal(i, o),
      updateProposal: (id, p) => store.updateProposal(id, p),
      claimProposalForExecution: (id, s, o) => store.claimProposalForExecution(id, s, o),
      skipProposal: (id, i) => store.skipProposal(id, i),
      reopenExpiredSnoozedProposal: (id, sid, nowIso, p) =>
        store.reopenExpiredSnoozedProposal(id, sid, nowIso, p),
      async snoozeProposal(id, input) {
        if (!injectedRaceOnSnooze && id === snoozeOldId) {
          injectedRaceOnSnooze = true;
          // Concurrently skip old proposal & create a newer unsettled delivery_unknown proposal
          await store.skipProposal(snoozeOldId, { nowIso: sameTs });
          const newerUnsettledId = randomUUID();
          await store.createProposal({
            id: newerUnsettledId,
            sessionId: 'r7-snooze-race',
            groupId: 'g-r7',
            groupTitle: 'R7',
            reason: 'manual',
            triggeredReasons: ['newer'],
            remindedAt: sameTs,
            autoExecuteAt: sameTs,
            executionRequestId: randomUUID(),
            createdAt: sameTs,
          });
          await store.updateProposal(newerUnsettledId, {
            status: 'failed',
            errorCode: 'delivery_unknown',
            failureCount: 1,
            completedAt: sameTs,
            updatedAt: sameTs,
          });
        }
        return store.snoozeProposal(id, input);
      },
    };
    const raceEngine = new SuccessionEngine(snoozeRacingStore, host, {
      sweepIntervalMs: 0,
      now: () => Date.parse(sameTs),
    });
    await assert.rejects(
      () => raceEngine.snoozeProposal(snoozeOldId, 120),
      (err: unknown) =>
        err instanceof PierError && err.status === 409 && err.code === 'invalid_proposal_state',
      `[${label}] delayed snooze after concurrent skip + newer proposal must throw 409`,
    );
    assert.equal(
      (await store.getProposal(snoozeOldId))?.status,
      'skipped',
      `[${label}] old proposal must remain skipped and never be resurrected to snoozed`,
    );
    // Delayed skip on a superseded proposal is also rejected with 409
    await assert.rejects(
      () => raceEngine.skipProposal(snoozeOldId),
      (err: unknown) =>
        err instanceof PierError && err.status === 409 && err.code === 'invalid_proposal_state',
      `[${label}] skip on superseded historical proposal must throw 409`,
    );
    raceEngine.close();

    // --- (4) Historical reminded/snoozed superseded by newer same-ms proposal (concurrent before CAS) ---
    for (const activeStatus of ['reminded', 'snoozed'] as const) {
      const sid = `r7-old-${activeStatus}`;
      const oldId = randomUUID();
      const oldReqId = randomUUID();
      await store.createProposal({
        id: oldId,
        sessionId: sid,
        groupId: 'g-r7',
        groupTitle: 'R7',
        reason: 'auto_retirement',
        triggeredReasons: ['old active'],
        remindedAt: sameTs,
        autoExecuteAt: sameTs,
        executionRequestId: oldReqId,
        createdAt: sameTs,
      });
      const oldProp =
        activeStatus === 'snoozed'
          ? (await store.snoozeProposal(oldId, {
              snoozedUntil: '2026-12-29T13:00:00.000Z',
              nowIso: sameTs,
            }))!
          : (await store.getProposal(oldId))!;
      let injectedNewer = false;
      const activeRaceStore: SuccessionStoreLike = {
        close: () => store.close(),
        getPolicy: () => store.getPolicy(),
        updatePolicy: (p) => store.updatePolicy(p),
        getProposal: (id) => store.getProposal(id),
        getActiveProposalForSession: (s) => store.getActiveProposalForSession(s),
        listProposals: (f) => store.listProposals(f),
        createProposal: (i) => store.createProposal(i),
        createAutoProposalIfEligible: (i, o) => store.createAutoProposalIfEligible(i, o),
        createOrReuseManualProposal: (i, o) => store.createOrReuseManualProposal(i, o),
        updateProposal: (id, p) => store.updateProposal(id, p),
        snoozeProposal: (id, i) => store.snoozeProposal(id, i),
        skipProposal: (id, i) => store.skipProposal(id, i),
        reopenExpiredSnoozedProposal: (id, sid, nowIso, p) =>
          store.reopenExpiredSnoozedProposal(id, sid, nowIso, p),
        async claimProposalForExecution(id, expectedStatuses, options) {
          if (!injectedNewer && id === oldId) {
            injectedNewer = true;
            // Supersede old active row with a newer same-ms terminal row (simulating concurrent lifecycle advance)
            await store.updateProposal(oldId, { status: 'cancelled', completedAt: sameTs });
            const newerId = randomUUID();
            await store.createProposal({
              id: newerId,
              sessionId: sid,
              groupId: 'g-r7',
              groupTitle: 'R7',
              reason: 'manual',
              triggeredReasons: ['newer'],
              remindedAt: sameTs,
              autoExecuteAt: sameTs,
              executionRequestId: randomUUID(),
              createdAt: sameTs,
            });
            // Restore old row back to activeStatus ONLY if no unique conflict? No: put newer row in failed
            // and restore old row to activeStatus so oldId is literally activeStatus with a newer (sameTs, higher seq) row!
            await store.updateProposal(newerId, {
              status: 'failed',
              errorCode: 'delivery_unknown',
              failureCount: 1,
              completedAt: sameTs,
              updatedAt: sameTs,
            });
            await store.updateProposal(oldId, { status: activeStatus, completedAt: null });
            // Verify direct CAS itself returns undefined due to outer NOT EXISTS!
            const directRes = await store.claimProposalForExecution(id, expectedStatuses, options);
            assert.equal(
              directRes,
              undefined,
              `[${label}] direct CAS on superseded ${activeStatus} must return undefined`,
            );
            return directRes;
          }
          return store.claimProposalForExecution(id, expectedStatuses, options);
        },
      };
      await assert.rejects(
        () =>
          executeSuccessionProposal(
            {
              store: activeRaceStore,
              host,
              now: () => Date.parse(sameTs),
              executingIds: new Set(),
              armNextTimer: async () => {},
            },
            oldProp,
            { distillBeforeCutover: false, distillTimeoutMs: 5_000 },
          ),
        (err: unknown) =>
          err instanceof PierError && err.status === 409 && err.code === 'invalid_proposal_state',
        `[${label}] superseded ${activeStatus} proposal must throw 409 on execution`,
      );
    }

    assert.equal(
      execCalls,
      0,
      `[${label}] zero executions across all superseded/resurrection attempts`,
    );
  }

  const dir = await mkdtemp(join(tmpdir(), 'pier-succession-r7-'));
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

  await runR7Suite('sqlite', sqliteStore);
  await runR7Suite('pglite', pgStore);
});

test('R8 P1 (SQLite + PGlite): atomic manual create/reuse prevents delayed-health deadlock & same-ms dual execution, and auto-heals legacy zombie active rows across restart', async (t) => {
  async function runR8Suite(
    label: string,
    store1: SuccessionStoreLike,
    reopenStore: () => Promise<SuccessionStoreLike>,
  ) {
    let nowMs = Date.parse('2026-12-29T14:00:00.000Z');

    // --- Scenario 1: Delayed health read concurrent deadlock regression ---
    // A enters triggerSessionSuccession at T0 and stalls in readSessionHealth;
    // +10ms later B runs triggerSessionSuccession -> creates B (T1) -> fails with delivery_unknown;
    // A resumes (even with clock still near T0 or advanced) -> MUST reuse B with 0 older reminded rows,
    // unique executionRequestId, and clean retry recovery after store restart!
    const s1 = 'r8-delayed-health-s';
    let releaseHealthA!: () => void;
    let healthAEntered!: () => void;
    const healthAEnteredPromise = new Promise<void>((resolve) => {
      healthAEntered = resolve;
    });
    let healthCallCount = 0;
    const s1SeenReqIds: string[] = [];
    let s1ShouldSucceed = false;

    const host1 = {
      stateDir: '/tmp',
      options: {},
      log() {},
      notifyWorkspaceChange() {},
      emitPluginEvent() {},
      async listSuccessionCandidates() {
        return [
          {
            sessionId: s1,
            groupId: 'g-r8',
            groupTitle: 'R8',
            agent: 'codex',
            model: 'gpt-5',
          },
          {
            sessionId: 'r8-same-ms-single',
            groupId: 'g-r8',
            groupTitle: 'R8',
            agent: 'codex',
            model: 'gpt-5',
          },
          {
            sessionId: 'r8-same-ms-cross',
            groupId: 'g-r8',
            groupTitle: 'R8',
            agent: 'codex',
            model: 'gpt-5',
          },
        ];
      },
      async readSessionHealth(sessionId: string) {
        if (sessionId === s1) {
          healthCallCount += 1;
          if (healthCallCount === 1) {
            healthAEntered();
            await new Promise<void>((resolve) => {
              releaseHealthA = resolve;
            });
          }
        }
        return {
          sessionId,
          level: 'recommend',
          humanTurns: 20,
          totalChars: 80_000,
          compactionCount: 2,
          observedAt: new Date(nowMs).toISOString(),
          reasons: ['r8'],
        };
      },
      async executeSessionSuccession(input: {
        fromSessionId: string;
        groupId: string;
        requestId: string;
      }) {
        if (input.fromSessionId === s1) {
          s1SeenReqIds.push(input.requestId);
          if (!s1ShouldSucceed) {
            throw new PierError('delivery_unknown', 'inject receipt lost', 503);
          }
          return {
            fromSessionId: input.fromSessionId,
            toSessionId: 'r8-s1-next',
            groupId: input.groupId,
            distilled: false,
            transferredWorkCount: 1,
          };
        }
        throw new Error(`unexpected session ${input.fromSessionId}`);
      },
    } as unknown as PierPluginServerHost;

    const engine1 = new SuccessionEngine(store1, host1, {
      sweepIntervalMs: 0,
      now: () => nowMs,
    });
    const reqA = engine1.triggerSessionSuccession(s1, { distillBeforeCutover: false });
    await healthAEnteredPromise;

    // Advance 10ms while A is paused in readSessionHealth, then run B to failed/delivery_unknown
    nowMs += 10;
    const resB = await engine1.triggerSessionSuccession(s1, { distillBeforeCutover: false });
    assert.equal(resB.status, 'failed');
    assert.equal(resB.errorCode, 'delivery_unknown');

    // Even if clock skewed slightly backward when A resumes, atomic store reuses B (0 older rows!)
    nowMs -= 10;
    releaseHealthA();
    const resA = await reqA;
    assert.equal(resA.id, resB.id, `[${label}] delayed caller A must reuse proposal B`);
    assert.equal(
      resA.executionRequestId,
      resB.executionRequestId,
      `[${label}] delayed caller A must keep B's executionRequestId`,
    );
    const s1Proposals = await store1.listProposals({ sessionId: s1 });
    assert.equal(
      s1Proposals.length,
      1,
      `[${label}] delayed health read must NEVER insert an older-timestamp reminded row`,
    );
    assert.equal(
      new Set(s1SeenReqIds).size,
      1,
      `[${label}] all execution attempts must share a single executionRequestId`,
    );

    // Also verify monotonic createdAt clamping directly when latest is confirmed failed (create_unsupported)
    // and caller attempts to insert with an older timestamp T0 < T1:
    const clampSid = 'r8-monotonic-clamp';
    const newerTs = '2026-12-29T14:00:10.000Z';
    const olderTs = '2026-12-29T14:00:00.000Z';
    const confirmedOld = await store1.createProposal({
      id: randomUUID(),
      sessionId: clampSid,
      groupId: 'g-r8',
      groupTitle: 'R8',
      reason: 'manual',
      triggeredReasons: ['confirmed fail'],
      remindedAt: newerTs,
      autoExecuteAt: newerTs,
      executionRequestId: randomUUID(),
      createdAt: newerTs,
    });
    await store1.updateProposal(confirmedOld.id, {
      status: 'failed',
      errorCode: 'create_unsupported',
      failureCount: 1,
      completedAt: newerTs,
      updatedAt: newerTs,
    });
    const { proposal: clampedManual, reused: clampedReused } =
      await store1.createOrReuseManualProposal({
        id: randomUUID(),
        sessionId: clampSid,
        groupId: 'g-r8',
        groupTitle: 'R8',
        reason: 'manual',
        triggeredReasons: ['older clock caller'],
        remindedAt: olderTs,
        autoExecuteAt: olderTs,
        executionRequestId: randomUUID(),
        createdAt: olderTs,
      });
    assert.equal(clampedReused, false);
    assert.notEqual(clampedManual.id, confirmedOld.id);
    assert.equal(
      clampedManual.createdAt,
      newerTs,
      `[${label}] manual insert must clamp createdAt monotonically >= latest.createdAt`,
    );
    const [latestClamp] = await store1.listProposals({ sessionId: clampSid, limit: 1 });
    assert.equal(
      latestClamp?.id,
      clampedManual.id,
      `[${label}] clamped manual proposal must sort strictly newest by (created_at, seq)`,
    );

    // --- Scenario 2: Same-millisecond concurrent dual manual trigger (single-engine & cross-engine) ---
    nowMs = Date.parse('2026-12-29T14:05:00.000Z');
    for (const mode of ['single', 'cross'] as const) {
      const sid = mode === 'single' ? 'r8-same-ms-single' : 'r8-same-ms-cross';
      const seenReqIds: string[] = [];
      let execCalls = 0;
      let releaseExec!: () => void;
      const execBlock = new Promise<void>((resolve) => {
        releaseExec = resolve;
      });
      const concHost = {
        stateDir: '/tmp',
        options: {},
        log() {},
        notifyWorkspaceChange() {},
        emitPluginEvent() {},
        async listSuccessionCandidates() {
          return [{ sessionId: sid, groupId: 'g-r8', groupTitle: 'R8', agent: 'codex' }];
        },
        async readSessionHealth() {
          return {
            sessionId: sid,
            level: 'recommend',
            humanTurns: 20,
            totalChars: 80_000,
            compactionCount: 2,
            observedAt: new Date(nowMs).toISOString(),
            reasons: ['r8'],
          };
        },
        async executeSessionSuccession(input: {
          fromSessionId: string;
          groupId: string;
          requestId: string;
        }) {
          execCalls += 1;
          seenReqIds.push(input.requestId);
          await execBlock;
          return {
            fromSessionId: input.fromSessionId,
            toSessionId: `${sid}-next`,
            groupId: input.groupId,
            distilled: false,
            transferredWorkCount: 1,
          };
        },
      } as unknown as PierPluginServerHost;

      const engA = new SuccessionEngine(store1, concHost, {
        sweepIntervalMs: 0,
        now: () => nowMs,
      });
      const engB =
        mode === 'single'
          ? engA
          : new SuccessionEngine(store1, concHost, {
              sweepIntervalMs: 0,
              now: () => nowMs,
            });
      const pA = engA.triggerSessionSuccession(sid, { distillBeforeCutover: false });
      const pB = engB.triggerSessionSuccession(sid, { distillBeforeCutover: false });
      // Release once execution has entered
      setTimeout(() => releaseExec(), 25);
      const [outA, outB] = await Promise.all([pA, pB]);
      assert.equal(
        outA.id,
        outB.id,
        `[${label}/${mode}] concurrent same-ms triggers must share single proposal`,
      );
      assert.equal(
        outA.executionRequestId,
        outB.executionRequestId,
        `[${label}/${mode}] concurrent same-ms triggers must share single executionRequestId`,
      );
      const rows = await store1.listProposals({ sessionId: sid });
      assert.equal(rows.length, 1, `[${label}/${mode}] DB must contain strictly 1 proposal`);
      assert.equal(
        execCalls,
        1,
        `[${label}/${mode}] executeSessionSuccession must run strictly once`,
      );
      assert.equal(seenReqIds.length, 1, `[${label}/${mode}] strictly 1 requestId observed`);
      engA.close();
      if (engB !== engA) engB.close();
    }

    // --- Scenario 3: Legacy anomalous DB state (older zombie active T0 + newer failed/delivery_unknown T1) ---
    // Seed 3 anomalous sessions BEFORE reopening fresh instance:
    //   3a: executeProposalNow(B) directly
    //   3b: triggerSessionSuccession(S) manually
    //   3c: evaluateSession(S) automatically after backoff expiry (with toSessionId)
    const zombieT0 = '2026-12-29T10:00:00.000Z';
    const newerT1 = '2026-12-29T10:00:10.000Z';
    const seedLegacyDeadlock = async (
      sessionId: string,
      newerPatch: { errorCode?: string; toSessionId?: string },
    ) => {
      // Insert newer B first, transition B to failed (frees unique active index),
      // then insert older zombie A with createdAt = zombieT0 < newerT1 (occupies active unique index).
      const newerId = randomUUID();
      const newerReqId = randomUUID();
      await store1.createProposal({
        id: newerId,
        sessionId,
        groupId: 'g-r8-heal',
        groupTitle: 'R8 Heal',
        reason: 'manual',
        triggeredReasons: ['newer unsettled'],
        remindedAt: newerT1,
        autoExecuteAt: newerT1,
        executionRequestId: newerReqId,
        createdAt: newerT1,
      });
      await store1.updateProposal(newerId, {
        status: 'failed',
        ...(newerPatch.errorCode && { errorCode: newerPatch.errorCode }),
        ...(newerPatch.toSessionId && { toSessionId: newerPatch.toSessionId }),
        failureCount: 1,
        completedAt: newerT1,
        updatedAt: newerT1,
      });
      const zombieId = randomUUID();
      await store1.createProposal({
        id: zombieId,
        sessionId,
        groupId: 'g-r8-heal',
        groupTitle: 'R8 Heal',
        reason: 'manual',
        triggeredReasons: ['older zombie reminded'],
        remindedAt: zombieT0,
        autoExecuteAt: zombieT0,
        executionRequestId: randomUUID(),
        createdAt: zombieT0,
      });
      return { zombieId, newerId, newerReqId };
    };

    const healA = await seedLegacyDeadlock('r8-heal-exec', { errorCode: 'delivery_unknown' });
    const healB = await seedLegacyDeadlock('r8-heal-trigger', { errorCode: 'delivery_unknown' });
    const healC = await seedLegacyDeadlock('r8-heal-auto', {
      errorCode: 'db_busy',
      toSessionId: 'r8-heal-auto-created',
    });

    engine1.close();
    await store1.close();

    // Reopen fresh store + engine instance (restart!)
    const store2 = await reopenStore();
    const restartNowMs = Date.parse('2026-12-29T14:30:00.000Z');
    const executedBySession = new Map<string, string[]>();
    s1ShouldSucceed = true;

    const host2 = {
      stateDir: '/tmp',
      options: {},
      log() {},
      notifyWorkspaceChange() {},
      emitPluginEvent() {},
      async listSuccessionCandidates() {
        return [
          { sessionId: s1, groupId: 'g-r8', groupTitle: 'R8', agent: 'codex' },
          {
            sessionId: 'r8-heal-exec',
            groupId: 'g-r8-heal',
            groupTitle: 'R8 Heal',
            agent: 'codex',
          },
          {
            sessionId: 'r8-heal-trigger',
            groupId: 'g-r8-heal',
            groupTitle: 'R8 Heal',
            agent: 'codex',
          },
          {
            sessionId: 'r8-heal-auto',
            groupId: 'g-r8-heal',
            groupTitle: 'R8 Heal',
            agent: 'agy',
            model: 'Gemini Neon (High)',
          },
        ];
      },
      async readSessionHealth(sessionId: string) {
        return {
          sessionId,
          level: 'recommend',
          humanTurns: 25,
          totalChars: 120_000,
          compactionCount: 3,
          observedAt: new Date(restartNowMs).toISOString(),
          reasons: ['r8'],
        };
      },
      async executeSessionSuccession(input: {
        fromSessionId: string;
        groupId: string;
        requestId: string;
      }) {
        const arr = executedBySession.get(input.fromSessionId) ?? [];
        arr.push(input.requestId);
        executedBySession.set(input.fromSessionId, arr);
        return {
          fromSessionId: input.fromSessionId,
          toSessionId: `${input.fromSessionId}-next`,
          groupId: input.groupId,
          distilled: false,
          transferredWorkCount: 1,
        };
      },
    } as unknown as PierPluginServerHost;

    const engine2 = new SuccessionEngine(store2, host2, {
      sweepIntervalMs: 0,
      now: () => restartNowMs,
    });

    // Scenario 1 post-restart retry: B recovers cleanly with same requestId, zero deadlock!
    const s1Done = await engine2.triggerSessionSuccession(s1, { distillBeforeCutover: false });
    assert.equal(s1Done.status, 'completed', `[${label}] S1 must complete cleanly after restart`);
    assert.equal(s1Done.id, resB.id);
    assert.equal(s1Done.executionRequestId, resB.executionRequestId);
    assert.deepEqual(executedBySession.get(s1), [resB.executionRequestId]);

    // Scenario 3a: executeProposalNow(B) atomically heals older zombie A to skipped & completes B!
    const healedA = await engine2.executeProposalNow(healA.newerId, {
      distillBeforeCutover: false,
    });
    assert.equal(
      healedA.status,
      'completed',
      `[${label}] executeProposalNow must auto-heal older zombie row and complete newer proposal`,
    );
    assert.equal(healedA.executionRequestId, healA.newerReqId);
    assert.equal(
      (await store2.getProposal(healA.zombieId))?.status,
      'skipped',
      `[${label}] older zombie row A must be closed as skipped`,
    );
    assert.deepEqual(executedBySession.get('r8-heal-exec'), [healA.newerReqId]);

    // Scenario 3b: triggerSessionSuccession(S) atomically heals older zombie A2 & reuses/completes B2!
    const healedB = await engine2.triggerSessionSuccession('r8-heal-trigger', {
      distillBeforeCutover: false,
    });
    assert.equal(
      healedB.status,
      'completed',
      `[${label}] triggerSessionSuccession must auto-heal older zombie row and complete newer proposal`,
    );
    assert.equal(healedB.id, healB.newerId);
    assert.equal(healedB.executionRequestId, healB.newerReqId);
    assert.equal((await store2.getProposal(healB.zombieId))?.status, 'skipped');
    assert.equal((await store2.listProposals({ sessionId: 'r8-heal-trigger' })).length, 2);
    assert.deepEqual(executedBySession.get('r8-heal-trigger'), [healB.newerReqId]);

    // Scenario 3c: auto evaluateSession after backoff expiry heals older zombie A3 & reopens B3 in place!
    const healedC = await engine2.evaluateSession('r8-heal-auto');
    assert.ok(healedC, `[${label}] evaluateSession must heal older zombie row and reopen B3`);
    assert.equal(healedC.id, healC.newerId);
    assert.equal(healedC.status, 'reminded');
    assert.equal(healedC.executionRequestId, healC.newerReqId);
    assert.equal(healedC.toSessionId, 'r8-heal-auto-created');
    assert.equal((await store2.getProposal(healC.zombieId))?.status, 'skipped');

    engine2.close();
    await store2.close();
  }

  // SQLite with real restart
  const sqliteDir = await mkdtemp(join(tmpdir(), 'pier-succession-r8-sqlite-'));
  const pg = new PGlite();
  t.after(async () => {
    await pg.close();
    await rm(sqliteDir, { recursive: true, force: true });
  });

  const sqliteStore1 = new SqliteSuccessionStore(sqliteDir);
  await runR8Suite('sqlite', sqliteStore1, async () => new SqliteSuccessionStore(sqliteDir));

  // PGlite with real store re-init (fresh instance against persisted schema)
  const pgStore1 = new PostgresSuccessionStore(createPgliteDb(pg));
  await pgStore1.init();
  await runR8Suite('pglite', pgStore1, async () => {
    const next = new PostgresSuccessionStore(createPgliteDb(pg));
    await next.init();
    return next;
  });
});

test('R9 P1 (SQLite + PGlite + special-char schema): completed guard blocks concurrent second trigger, unified schema-namespaced session locks + reopen CAS miss never inserts, and atomic snooze reopen never overwrites concurrent skip', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const { successionDatabaseFile } = await import('../src/store-helpers.ts');
  const { postgresSessionLockNamespace } = await import('../src/store-postgres-proposals.ts');

  async function runR9Suite(
    label: string,
    store: SuccessionStoreLike,
    options: {
      blockNextReopenAndRun: (proposalId: string, fn: () => Promise<void>) => Promise<void>;
    },
  ) {
    let nowMs = Date.parse('2026-12-29T15:00:00.000Z');

    // --- P1-1: A stalls in readSessionHealth while B creates & completes -> A returns completed with 0 new rows & 1 total exec ---
    const sCompleted = 'r9-concurrent-completed';
    let releaseHealthA!: () => void;
    let healthAEntered!: () => void;
    const healthAEnteredPromise = new Promise<void>((resolve) => {
      healthAEntered = resolve;
    });
    let healthCalls = 0;
    const seenExecReqIds: string[] = [];

    const host = {
      stateDir: '/tmp',
      options: {},
      log() {},
      notifyWorkspaceChange() {},
      emitPluginEvent() {},
      async listSuccessionCandidates() {
        return [
          {
            sessionId: sCompleted,
            groupId: 'g-r9',
            groupTitle: 'R9',
            agent: 'agy',
            model: 'Gemini Neon (High)',
          },
          {
            sessionId: 'r9-snooze-race',
            groupId: 'g-r9',
            groupTitle: 'R9',
            agent: 'agy',
            model: 'Gemini Neon (High)',
          },
        ];
      },
      async readSessionConfiguration(sessionId: string) {
        return {
          session: { id: sessionId, agent: 'agy', updatedAt: new Date(nowMs).toISOString() },
          replySelection: { model: 'Gemini Neon (High)' },
        };
      },
      async readSessionHealth(sessionId: string) {
        if (sessionId === sCompleted) {
          healthCalls += 1;
          if (healthCalls === 1) {
            healthAEntered();
            await new Promise<void>((resolve) => {
              releaseHealthA = resolve;
            });
          }
        }
        return {
          sessionId,
          level: 'recommend',
          humanTurns: 30,
          totalChars: 150_000,
          compactionCount: 3,
          observedAt: new Date(nowMs).toISOString(),
          reasons: ['r9 threshold'],
        };
      },
      async executeSessionSuccession(input: {
        fromSessionId: string;
        groupId: string;
        requestId: string;
      }) {
        seenExecReqIds.push(input.requestId);
        return {
          fromSessionId: input.fromSessionId,
          toSessionId: `${input.fromSessionId}-successor`,
          groupId: input.groupId,
          distilled: false,
          transferredWorkCount: 2,
        };
      },
    } as unknown as PierPluginServerHost;

    const engine = new SuccessionEngine(store, host, {
      sweepIntervalMs: 0,
      now: () => nowMs,
    });
    const reqA = engine.triggerSessionSuccession(sCompleted, { distillBeforeCutover: false });
    await healthAEnteredPromise;

    // B enters in the same millisecond, creates 1 proposal, and finishes with status = 'completed'.
    const resB = await engine.triggerSessionSuccession(sCompleted, { distillBeforeCutover: false });
    assert.equal(resB.status, 'completed', `[${label}] B must complete normally`);
    assert.equal(resB.toSessionId, `${sCompleted}-successor`);

    // A resumes after B completed -> MUST reuse B with 0 new rows, 0 new requestIds, 0 extra executions!
    releaseHealthA();
    const resA = await reqA;
    assert.equal(resA.status, 'completed', `[${label}] A must receive completed status`);
    assert.equal(resA.id, resB.id, `[${label}] A must reuse B's completed proposal`);
    assert.equal(resA.executionRequestId, resB.executionRequestId);
    assert.equal(
      (await store.listProposals({ sessionId: sCompleted })).length,
      1,
      `[${label}] completed session must have strictly 1 proposal row`,
    );
    assert.equal(
      seenExecReqIds.length,
      1,
      `[${label}] executeSessionSuccession must be called strictly once`,
    );

    // Direct store checks for completed guard (manual & auto):
    const directManual = await store.createOrReuseManualProposal({
      id: randomUUID(),
      sessionId: sCompleted,
      groupId: 'g-r9',
      groupTitle: 'R9',
      reason: 'manual',
      triggeredReasons: ['retry after complete'],
      remindedAt: new Date(nowMs).toISOString(),
      autoExecuteAt: new Date(nowMs).toISOString(),
      executionRequestId: randomUUID(),
      createdAt: new Date(nowMs).toISOString(),
    });
    assert.equal(
      directManual.reused,
      true,
      `[${label}] completed manual reuse must mark reused=true`,
    );
    assert.equal(directManual.proposal.id, resB.id);

    const directAuto = await store.createAutoProposalIfEligible(
      {
        id: randomUUID(),
        sessionId: sCompleted,
        groupId: 'g-r9',
        groupTitle: 'R9',
        reason: 'auto_retirement',
        triggeredReasons: ['auto after complete'],
        remindedAt: new Date(nowMs).toISOString(),
        autoExecuteAt: new Date(nowMs).toISOString(),
        executionRequestId: randomUUID(),
        createdAt: new Date(nowMs).toISOString(),
      },
      { nowMs, isBackoffActive: () => false },
    );
    assert.equal(
      directAuto.status,
      'already_completed',
      `[${label}] auto evaluation must not create a second proposal for completed session`,
    );
    assert.equal((await store.listProposals({ sessionId: sCompleted })).length, 1);

    // --- P1-2: Auto reopen CAS miss (0 rows affected) MUST abort and NEVER fall through to INSERT ---
    const sReopenMiss = 'r9-reopen-miss';
    const oldFailTs = '2026-12-29T10:00:00.000Z';
    const failProp = await store.createProposal({
      id: randomUUID(),
      sessionId: sReopenMiss,
      groupId: 'g-r9',
      groupTitle: 'R9',
      reason: 'auto_retirement',
      triggeredReasons: ['old'],
      remindedAt: oldFailTs,
      autoExecuteAt: oldFailTs,
      executionRequestId: randomUUID(),
      createdAt: oldFailTs,
    });
    await store.updateProposal(failProp.id, {
      status: 'failed',
      toSessionId: 'r9-already-created',
      errorCode: 'db_busy',
      failureCount: 1,
      completedAt: oldFailTs,
      updatedAt: oldFailTs,
    });

    await options.blockNextReopenAndRun(failProp.id, async () => {
      const result = await store.createAutoProposalIfEligible(
        {
          id: randomUUID(),
          sessionId: sReopenMiss,
          groupId: 'g-r9',
          groupTitle: 'R9',
          reason: 'auto_retirement',
          triggeredReasons: ['backoff expired'],
          remindedAt: new Date(nowMs).toISOString(),
          autoExecuteAt: new Date(nowMs + 30 * 60_000).toISOString(),
          executionRequestId: randomUUID(),
          createdAt: new Date(nowMs).toISOString(),
        },
        { nowMs, isBackoffActive: () => false },
      );
      assert.equal(
        result.status,
        'reopen_missed',
        `[${label}] missed reopen UPDATE must abort with reopen_missed (no fallback INSERT)`,
      );
      assert.equal(
        (await store.listProposals({ sessionId: sReopenMiss })).length,
        1,
        `[${label}] missed reopen UPDATE must insert 0 new rows`,
      );
    });

    // --- P1-3: Expired snoozed proposal concurrently skipped MUST NOT be overwritten back to reminded ---
    const sSnooze = 'r9-snooze-race';
    const createdSnooze = await engine.evaluateSession(sSnooze);
    assert.ok(createdSnooze, `[${label}] initial auto proposal created for snooze race`);
    const snoozed = await engine.snoozeProposal(createdSnooze.id, 15);
    assert.equal(snoozed.status, 'snoozed');

    // Direct store check: before snooze expires, reopenExpiredSnoozedProposal returns undefined!
    const tooEarly = await store.reopenExpiredSnoozedProposal(
      snoozed.id,
      sSnooze,
      new Date(nowMs + 5 * 60_000).toISOString(),
    );
    assert.equal(tooEarly, undefined, `[${label}] unexpired snoozed proposal must not be reopened`);

    // Advance past snoozedUntil, then simulate concurrent skip right between active read and reopen CAS!
    nowMs += 20 * 60_000;
    let skippedConcurrently = false;
    const snoozeRaceStore: SuccessionStoreLike = {
      close: () => store.close(),
      getPolicy: () => store.getPolicy(),
      updatePolicy: (p) => store.updatePolicy(p),
      getProposal: (id) => store.getProposal(id),
      getActiveProposalForSession: (sid) => store.getActiveProposalForSession(sid),
      listProposals: (f) => store.listProposals(f),
      createProposal: (i) => store.createProposal(i),
      createAutoProposalIfEligible: (i, o) => store.createAutoProposalIfEligible(i, o),
      createOrReuseManualProposal: (i, o) => store.createOrReuseManualProposal(i, o),
      updateProposal: (id, p) => store.updateProposal(id, p),
      claimProposalForExecution: (id, s, o) => store.claimProposalForExecution(id, s, o),
      snoozeProposal: (id, i) => store.snoozeProposal(id, i),
      skipProposal: (id, i) => store.skipProposal(id, i),
      async reopenExpiredSnoozedProposal(id, sid, iso, patch) {
        if (!skippedConcurrently && id === snoozed.id) {
          skippedConcurrently = true;
          await store.skipProposal(snoozed.id, { nowIso: iso });
        }
        return store.reopenExpiredSnoozedProposal(id, sid, iso, patch);
      },
    };
    const raceEngine = new SuccessionEngine(snoozeRaceStore, host, {
      sweepIntervalMs: 0,
      now: () => nowMs,
    });
    const evalOut = await raceEngine.evaluateSession(sSnooze);
    assert.equal(
      evalOut,
      undefined,
      `[${label}] evaluateSession must return undefined when concurrent skip wins before reopen CAS`,
    );
    assert.equal(
      (await store.getProposal(snoozed.id))?.status,
      'skipped',
      `[${label}] skipped proposal must NEVER be overwritten back to reminded`,
    );

    // Verify happy-path atomic reopen when snoozed IS still expired & latest (not skipped):
    const sSnoozeOk = 'r9-snooze-happy';
    const snoozeOkCreated = await store.createProposal({
      id: randomUUID(),
      sessionId: sSnoozeOk,
      groupId: 'g-r9',
      groupTitle: 'R9',
      reason: 'auto_retirement',
      triggeredReasons: ['happy'],
      remindedAt: new Date(nowMs - 30 * 60_000).toISOString(),
      autoExecuteAt: new Date(nowMs - 10 * 60_000).toISOString(),
      executionRequestId: randomUUID(),
      createdAt: new Date(nowMs - 30 * 60_000).toISOString(),
    });
    await store.snoozeProposal(snoozeOkCreated.id, {
      snoozedUntil: new Date(nowMs - 5 * 60_000).toISOString(),
      nowIso: new Date(nowMs - 20 * 60_000).toISOString(),
    });
    const reopenedOk = await store.reopenExpiredSnoozedProposal(
      snoozeOkCreated.id,
      sSnoozeOk,
      new Date(nowMs).toISOString(),
      { autoExecuteAt: new Date(nowMs + 10 * 60_000).toISOString() },
    );
    assert.equal(reopenedOk?.status, 'reminded');
    assert.equal(reopenedOk?.snoozedUntil, undefined);

    raceEngine.close();
    engine.close();
  }

  // 1) SQLite run
  const sqliteDir = await mkdtemp(join(tmpdir(), 'pier-succession-r9-sqlite-'));
  const sqliteStore = new SqliteSuccessionStore(sqliteDir);

  // 2) PGlite run with special-character schema + advisory lock observer across ALL write methods
  const specialSchema = 'pier_r9"special-schema';
  const pg = new PGlite();
  await pg.exec(`CREATE SCHEMA IF NOT EXISTS "${specialSchema.replaceAll('"', '""')}"`);
  const basePgDb = createPgliteDb(pg, specialSchema);
  const observedLocks: Array<{ ns: string; sid: string }> = [];
  let interceptReopenId: string | undefined;

  const instrumentedPgDb: PluginPostgresDatabaseContext = {
    driver: 'postgres',
    schema: basePgDb.schema,
    query: (sql, params) => basePgDb.query(sql, params),
    ping: () => basePgDb.ping(),
    transaction: (fn) =>
      basePgDb.transaction((tx) => {
        const wrappedTx: typeof tx = {
          query: async <T extends Record<string, unknown> = Record<string, unknown>>(
            sql: string,
            params?: unknown[],
          ) => {
            if (sql.includes('pg_advisory_xact_lock(hashtext($1), hashtext($2))') && params) {
              observedLocks.push({ ns: String(params[0]), sid: String(params[1]) });
            }
            if (
              interceptReopenId &&
              sql.includes("SET status = 'reminded'") &&
              sql.includes("target.status = 'failed'") &&
              params?.includes(interceptReopenId)
            ) {
              // Simulate a missed CAS reopen (0 rows matched) without breaking the transaction
              return { rows: [] as T[], rowCount: 0 };
            }
            return tx.query<T>(sql, params);
          },
        };
        return fn(wrappedTx);
      }),
  };
  const pgStore = new PostgresSuccessionStore(instrumentedPgDb);
  await pgStore.init();

  t.after(async () => {
    sqliteStore.close();
    await pgStore.close();
    await pg.close();
    await rm(sqliteDir, { recursive: true, force: true });
  });

  await runR9Suite('sqlite', sqliteStore, {
    async blockNextReopenAndRun(proposalId, fn) {
      const rawDb = new DatabaseSync(successionDatabaseFile(sqliteDir));
      try {
        rawDb.exec(`
          CREATE TRIGGER block_r9_reopen
          BEFORE UPDATE ON succession_proposals
          WHEN NEW.id = '${proposalId}' AND OLD.status = 'failed' AND NEW.status = 'reminded'
          BEGIN
            SELECT RAISE(IGNORE);
          END;
        `);
        await fn();
      } finally {
        rawDb.exec('DROP TRIGGER IF EXISTS block_r9_reopen');
        rawDb.close();
      }
    },
  });

  await runR9Suite('pglite', pgStore, {
    async blockNextReopenAndRun(proposalId, fn) {
      interceptReopenId = proposalId;
      try {
        await fn();
      } finally {
        interceptReopenId = undefined;
      }
    },
  });

  // Verify ALL 8 Postgres write methods acquired the schema-namespaced two-arg advisory lock!
  const expectedNs = postgresSessionLockNamespace(specialSchema);
  assert.ok(
    observedLocks.length > 0 && observedLocks.every((l) => l.ns === expectedNs),
    `every Postgres proposal lock must use schema-namespaced key "${expectedNs}"`,
  );
  // Explicitly exercise each write method on a dedicated session and assert lock count increments by 1 each time.
  const lockCheckSid = 'r9-all-writes-lock-check';
  const countLocksFor = () =>
    observedLocks.filter((l) => l.ns === expectedNs && l.sid === lockCheckSid).length;
  const beforeCount = countLocksFor();
  const lcTs = '2026-12-29T16:00:00.000Z';

  // (1) createProposal
  const lcProp = await pgStore.createProposal({
    id: randomUUID(),
    sessionId: lockCheckSid,
    groupId: 'g-lc',
    groupTitle: 'LC',
    reason: 'manual',
    triggeredReasons: ['lc'],
    remindedAt: lcTs,
    autoExecuteAt: lcTs,
    executionRequestId: randomUUID(),
    createdAt: lcTs,
  });
  assert.equal(countLocksFor(), beforeCount + 1, 'createProposal must acquire session lock');

  // (2) updateProposal
  await pgStore.updateProposal(lcProp.id, { triggeredReasons: ['lc-updated'], updatedAt: lcTs });
  assert.equal(countLocksFor(), beforeCount + 2, 'updateProposal must acquire session lock');

  // (3) snoozeProposal
  await pgStore.snoozeProposal(lcProp.id, {
    snoozedUntil: '2026-12-29T16:05:00.000Z',
    nowIso: lcTs,
  });
  assert.equal(countLocksFor(), beforeCount + 3, 'snoozeProposal must acquire session lock');

  // (4) reopenExpiredSnoozedProposal
  await pgStore.reopenExpiredSnoozedProposal(lcProp.id, lockCheckSid, '2026-12-29T16:10:00.000Z');
  assert.equal(
    countLocksFor(),
    beforeCount + 4,
    'reopenExpiredSnoozedProposal must acquire session lock',
  );

  // (5) claimProposalForExecution
  await pgStore.claimProposalForExecution(lcProp.id, ['reminded', 'snoozed'], { nowIso: lcTs });
  assert.equal(
    countLocksFor(),
    beforeCount + 5,
    'claimProposalForExecution must acquire session lock',
  );

  // (6) createAutoProposalIfEligible
  await pgStore.createAutoProposalIfEligible(
    {
      id: randomUUID(),
      sessionId: lockCheckSid,
      groupId: 'g-lc',
      groupTitle: 'LC',
      reason: 'auto_retirement',
      triggeredReasons: ['lc-auto'],
      remindedAt: lcTs,
      autoExecuteAt: lcTs,
      executionRequestId: randomUUID(),
      createdAt: lcTs,
    },
    { nowMs: Date.parse(lcTs), isBackoffActive: () => false },
  );
  assert.equal(
    countLocksFor(),
    beforeCount + 6,
    'createAutoProposalIfEligible must acquire session lock',
  );

  // (7) createOrReuseManualProposal
  await pgStore.createOrReuseManualProposal({
    id: randomUUID(),
    sessionId: lockCheckSid,
    groupId: 'g-lc',
    groupTitle: 'LC',
    reason: 'manual',
    triggeredReasons: ['lc-manual'],
    remindedAt: lcTs,
    autoExecuteAt: lcTs,
    executionRequestId: randomUUID(),
    createdAt: lcTs,
  });
  assert.equal(
    countLocksFor(),
    beforeCount + 7,
    'createOrReuseManualProposal must acquire session lock',
  );

  // (8) skipProposal (transition back to reminded first via updateProposal -> +1, then skipProposal -> +1)
  await pgStore.updateProposal(lcProp.id, { status: 'reminded', updatedAt: lcTs });
  await pgStore.skipProposal(lcProp.id, { nowIso: lcTs });
  assert.equal(countLocksFor(), beforeCount + 9, 'skipProposal must acquire session lock');
});
