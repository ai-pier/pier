import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type {
  ExecuteSessionSuccessionInput,
  PierPluginServerHost,
  PluginPostgresDatabaseContext,
  PluginSqlExecutor,
  SessionHealthSnapshot,
  SessionSuccessionCandidate,
} from '@ai-pier/core/plugin';
import {
  DEFAULT_LIGHTWEIGHT_DAILY_THRESHOLDS,
  DEFAULT_SUCCESSION_THRESHOLDS,
  PostgresSuccessionStore,
  SqliteSuccessionStore,
  SuccessionEngine,
  defaultSuccessionPolicy,
  evaluateAutoCutoverGate,
  evaluateRetirementThresholds,
  extractFallbackSessionHealth,
  logicalDayKey,
  resolveSuccessionProfile,
  successionDatabaseFile,
} from '../src/index.ts';

function localMs(year: number, month: number, day: number, hour: number, minute = 0): number {
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime();
}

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

test('groupOverrides default OFF and preserve (runtime x model) calibration gate under lightweight_daily', () => {
  const basePolicy = defaultSuccessionPolicy();
  assert.deepEqual(basePolicy.groupOverrides, {});

  // Default behavior unchanged when no override exists
  const defaultNeon = resolveSuccessionProfile(basePolicy, {
    agent: 'agy',
    model: 'gemini-4-neon',
    groupId: 'matter-1',
  });
  assert.equal(defaultNeon.preset, 'coding');
  assert.equal(defaultNeon.mode, 'auto');
  assert.equal(defaultNeon.dailyRollover, undefined);

  const policy = {
    ...basePolicy,
    groupOverrides: {
      'matter-daily': { preset: 'lightweight_daily' as const },
      'matter-remind': { preset: 'remind_only' as const },
      'matter-off': { preset: 'disabled' as const },
    },
  };

  // Calibrated Neon + lightweight_daily keeps auto + attaches dailyRollover config
  const neonDaily = resolveSuccessionProfile(policy, {
    agent: 'agy',
    model: 'gemini-4-neon',
    groupId: 'matter-daily',
  });
  assert.equal(neonDaily.preset, 'lightweight_daily');
  assert.equal(neonDaily.mode, 'auto');
  assert.equal(neonDaily.dailyRollover?.rolloverHour, 4);
  assert.equal(neonDaily.dailyRollover?.idleMinutes, 30);

  // Uncalibrated runtimes MUST stay remind_only even when group selects lightweight_daily
  for (const target of [
    { agent: 'codex', model: 'gpt-5.4' },
    { agent: 'claude', model: 'claude-opus' },
    { agent: 'agy', model: undefined },
    { agent: 'unknown-runtime', model: 'x' },
  ]) {
    const res = resolveSuccessionProfile(policy, { ...target, groupId: 'matter-daily' });
    assert.equal(res.preset, 'lightweight_daily');
    assert.equal(
      res.mode,
      'remind_only',
      `${target.agent}/${String(target.model)} must never auto-upgrade under lightweight_daily`,
    );
    assert.ok(res.dailyRollover, 'dailyRollover still evaluates for remind_only proposals');
  }

  // remind_only override forces remind_only even for calibrated Neon
  const neonRemind = resolveSuccessionProfile(policy, {
    agent: 'agy',
    model: 'gemini-4-neon',
    groupId: 'matter-remind',
  });
  assert.equal(neonRemind.mode, 'remind_only');

  // disabled override disables even calibrated Neon
  const neonDisabled = resolveSuccessionProfile(policy, {
    agent: 'agy',
    model: 'gemini-4-neon',
    groupId: 'matter-off',
  });
  assert.equal(neonDisabled.mode, 'disabled');
});

test('lightweight_daily logical day boundary (04:00), weekend zero-turn suppression, and activity gates', () => {
  const createdMs = localMs(2026, 12, 24, 10, 0);
  const beforeRolloverMs = localMs(2026, 12, 25, 3, 59);
  const atRolloverMs = localMs(2026, 12, 25, 4, 0);
  const threeDaysLaterMs = localMs(2026, 12, 27, 11, 0);

  assert.equal(logicalDayKey(createdMs, 4), '2026-12-24');
  assert.equal(logicalDayKey(beforeRolloverMs, 4), '2026-12-24');
  assert.equal(logicalDayKey(atRolloverMs, 4), '2026-12-25');

  const policy = {
    ...defaultSuccessionPolicy(),
    groupOverrides: { 'matter-daily': { preset: 'lightweight_daily' as const } },
  };
  const resolved = resolveSuccessionProfile(policy, {
    agent: 'agy',
    model: 'gemini-4-neon',
    groupId: 'matter-daily',
  });
  assert.ok(resolved.dailyRollover);

  // Before 04:00 -> same logical day -> no daily rollover even with 20 turns
  const beforeEval = evaluateRetirementThresholds(
    {
      sessionId: 's1',
      level: 'healthy',
      humanTurns: 20,
      sessionCreatedAt: new Date(createdMs).toISOString(),
      reasons: [],
    },
    resolved.thresholds,
    { nowMs: beforeRolloverMs, dailyRollover: resolved.dailyRollover },
  );
  assert.equal(beforeEval.shouldPropose, false);
  assert.equal(beforeEval.hasDailyRolloverFinding, false);

  // Weekend / quiet day: 0 turns across 3 days -> MUST NOT trigger empty rollover
  const weekendIdle = evaluateRetirementThresholds(
    {
      sessionId: 's1',
      level: 'healthy',
      humanTurns: 0,
      totalChars: 2_000,
      distinctScopes: 1,
      compactionCount: 0,
      sessionCreatedAt: new Date(createdMs).toISOString(),
      reasons: [],
    },
    resolved.thresholds,
    { nowMs: threeDaysLaterMs, dailyRollover: resolved.dailyRollover },
  );
  assert.equal(weekendIdle.shouldPropose, false);
  assert.equal(weekendIdle.hasDailyRolloverFinding, false);

  // Below threshold (e.g. 4 turns after 3 days) -> still no empty rollover
  const lowTurns = evaluateRetirementThresholds(
    {
      sessionId: 's1',
      level: 'healthy',
      humanTurns: 4,
      sessionCreatedAt: new Date(createdMs).toISOString(),
      reasons: [],
    },
    resolved.thresholds,
    { nowMs: threeDaysLaterMs, dailyRollover: resolved.dailyRollover },
  );
  assert.equal(lowTurns.shouldPropose, false);

  // Each of the 5 activity gates triggers daily_rollover after 04:00 boundary
  const activeCases: Array<{ label: string; snapshot: SessionHealthSnapshot; nowMs: number }> = [
    {
      label: 'compaction>=1',
      nowMs: atRolloverMs,
      snapshot: {
        sessionId: 's1',
        level: 'healthy',
        compactionCount: 1,
        sessionCreatedAt: new Date(createdMs).toISOString(),
        reasons: [],
      },
    },
    {
      label: 'humanTurns>=15',
      nowMs: atRolloverMs,
      snapshot: {
        sessionId: 's1',
        level: 'healthy',
        humanTurns: 15,
        sessionCreatedAt: new Date(createdMs).toISOString(),
        reasons: [],
      },
    },
    {
      label: 'distinctScopes>=5',
      nowMs: atRolloverMs,
      snapshot: {
        sessionId: 's1',
        level: 'healthy',
        distinctScopes: 5,
        sessionCreatedAt: new Date(createdMs).toISOString(),
        reasons: [],
      },
    },
    {
      label: 'totalChars>=150k',
      nowMs: atRolloverMs,
      snapshot: {
        sessionId: 's1',
        level: 'healthy',
        totalChars: 150_000,
        sessionCreatedAt: new Date(createdMs).toISOString(),
        reasons: [],
      },
    },
    {
      label: 'ageDays>=3 && humanTurns>=5',
      nowMs: threeDaysLaterMs,
      snapshot: {
        sessionId: 's1',
        level: 'healthy',
        humanTurns: 5,
        sessionCreatedAt: new Date(createdMs).toISOString(),
        reasons: [],
      },
    },
  ];

  for (const tc of activeCases) {
    const res = evaluateRetirementThresholds(tc.snapshot, resolved.thresholds, {
      nowMs: tc.nowMs,
      dailyRollover: resolved.dailyRollover,
    });
    assert.equal(res.shouldPropose, true, `${tc.label} should trigger daily rollover`);
    assert.equal(res.hasDailyRolloverFinding, true, `${tc.label} should emit daily_rollover`);
  }
});

test('volume (totalChars) and breadth (distinctScopes) are OFF by default for coding coordinators and activate when opted in', () => {
  // Default coding thresholds MUST NOT set totalChars/distinctScopes (zero interference with 1M-window coding coordinators)
  assert.equal(DEFAULT_SUCCESSION_THRESHOLDS.totalCharsNotice, undefined);
  assert.equal(DEFAULT_SUCCESSION_THRESHOLDS.totalCharsRetire, undefined);
  assert.equal(DEFAULT_SUCCESSION_THRESHOLDS.distinctScopesNotice, undefined);
  assert.equal(DEFAULT_SUCCESSION_THRESHOLDS.distinctScopesRetire, undefined);

  // Regression: default coding profile with huge totalChars=600k & distinctScopes=15 (healthy 4D) MUST NOT propose
  const defaultCodingEval = evaluateRetirementThresholds(
    {
      sessionId: 'coding-1',
      level: 'healthy',
      activeContextTokens: 120_000,
      contextWindowTokens: 1_000_000,
      compactionCount: 0,
      humanTurns: 25,
      totalChars: 600_000,
      distinctScopes: 15,
      agent: 'agy',
      reasons: [],
    },
    DEFAULT_SUCCESSION_THRESHOLDS,
  );
  assert.equal(defaultCodingEval.shouldPropose, false);
  assert.equal(defaultCodingEval.findings.length, 0);

  // Opt-in thresholds (lightweight_daily or explicit override) activate volume & breadth
  const lightweightThresholds = {
    ...DEFAULT_SUCCESSION_THRESHOLDS,
    ...DEFAULT_LIGHTWEIGHT_DAILY_THRESHOLDS,
  };

  // Single yellow on totalChars -> notice only, does not propose
  const oneYellow = evaluateRetirementThresholds(
    { sessionId: 's1', level: 'healthy', totalChars: 260_000, reasons: [] },
    lightweightThresholds,
  );
  assert.equal(oneYellow.shouldPropose, false);
  assert.equal(oneYellow.yellowCount, 1);
  assert.equal(oneYellow.findings[0]?.dimension, 'volume');

  // Two yellows (volume + breadth) -> triggers proposal
  const twoYellows = evaluateRetirementThresholds(
    { sessionId: 's1', level: 'healthy', totalChars: 260_000, distinctScopes: 6, reasons: [] },
    lightweightThresholds,
  );
  assert.equal(twoYellows.shouldPropose, true);
  assert.equal(twoYellows.yellowCount, 2);

  // Single red on distinctScopes -> triggers proposal
  const breadthRed = evaluateRetirementThresholds(
    { sessionId: 's1', level: 'healthy', distinctScopes: 10, reasons: [] },
    lightweightThresholds,
  );
  assert.equal(breadthRed.shouldPropose, true);
  assert.equal(breadthRed.findings[0]?.dimension, 'breadth');

  // Auto-cutover gate enforces >= 30m quiet window for daily_rollover (protects late-night work)
  const policy = defaultSuccessionPolicy();
  const candidate: SessionSuccessionCandidate = {
    sessionId: 'c1',
    groupId: 'g1',
    groupTitle: 'Daily Coord',
    isCutoverBlocked: false,
    openWorkCount: 0,
  };
  const now = 1_700_000_000_000;

  const at10Min = evaluateAutoCutoverGate({
    policy,
    candidate,
    activity: { state: 'idle' },
    lastActivityAtMs: now - 10 * 60_000,
    nowMs: now,
    profileMode: 'auto',
    quietWindowMinutes: 5,
    isDailyRollover: true,
    dailyIdleMinutes: 30,
  });
  assert.equal(at10Min.allowed, false);
  assert.equal(at10Min.reason, 'quiet_window_not_met');
  assert.equal(at10Min.retryAfterMs, 20 * 60_000);

  const at30Min = evaluateAutoCutoverGate({
    policy,
    candidate,
    activity: { state: 'idle' },
    lastActivityAtMs: now - 30 * 60_000,
    nowMs: now,
    profileMode: 'auto',
    quietWindowMinutes: 5,
    isDailyRollover: true,
    dailyIdleMinutes: 30,
  });
  assert.equal(at30Min.allowed, true);
});

test('SuccessionEngine fallback collector caches by updatedAt, propagates externalInputObserved OR, and persists degraded receipt & event', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-succession-degraded-'));
  const createdMs = localMs(2026, 12, 24, 9, 0);
  let fakeNow = localMs(2026, 12, 25, 5, 0);
  let readSessionCalls = 0;
  let healthExternalFlag = false;
  const sessionUpdatedAt = new Date(createdMs + 3_600_000).toISOString();

  const executedInputs: ExecuteSessionSuccessionInput[] = [];
  const emittedEvents: Array<{ type: string; payload?: Record<string, unknown> }> = [];

  const candidate: SessionSuccessionCandidate = {
    sessionId: 'coord-1',
    groupId: 'matter-daily',
    groupTitle: 'Daily Ops',
    isCutoverBlocked: false,
    openWorkCount: 0,
  };

  const host = {
    stateDir: dir,
    options: {},
    log() {},
    notifyWorkspaceChange() {},
    emitPluginEvent(ev: { type: string; payload?: Record<string, unknown> }) {
      emittedEvents.push(ev);
    },
    async listSessions() {
      return {
        sessions: [
          {
            id: 'coord-1',
            nativeId: 'coord-1',
            agent: 'agy',
            title: 'Daily Coord',
            cwd: dir,
            updatedAt: sessionUpdatedAt,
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
          agent: 'agy',
          title: 'Daily Coord',
          cwd: dir,
          updatedAt: sessionUpdatedAt,
          activity: { state: 'idle' },
        },
        replySelection: { model: 'gemini-4-neon' },
      };
    },
    async listSuccessionCandidates() {
      return [candidate];
    },
    async readSessionHealth(id: string): Promise<SessionHealthSnapshot | undefined> {
      if (id !== 'coord-1') return undefined;
      // Simulate no usage plugin: only externalInputObserved is provided, missing totalChars/humanTurns/compactionCount/sessionCreatedAt
      return {
        sessionId: id,
        level: 'healthy',
        externalInputObserved: healthExternalFlag,
        reasons: [],
      };
    },
    async readSession(id: string) {
      readSessionCalls += 1;
      return {
        session: {
          id,
          nativeId: id,
          agent: 'agy',
          title: 'Daily Coord',
          cwd: dir,
          updatedAt: sessionUpdatedAt,
          activity: { state: 'idle' },
        },
        messages: [
          {
            id: 'm1',
            role: 'user',
            text: 'A'.repeat(20_000),
            at: new Date(createdMs).toISOString(),
          },
          {
            id: 'm2',
            role: 'system',
            text: 'Codex 已压缩上下文',
            presentation: { kind: 'notice', title: 'Codex 已压缩上下文' },
            at: new Date(createdMs + 60_000).toISOString(),
          },
          {
            id: 'm3',
            role: 'assistant',
            text: 'Done',
            at: new Date(createdMs + 120_000).toISOString(),
          },
        ],
        turns: [{ id: 't1', status: 'completed', startedAt: new Date(createdMs).toISOString() }],
        access: { mode: 'reply' },
        acceptsImages: false,
      };
    },
    async executeSessionSuccession(input: ExecuteSessionSuccessionInput) {
      executedInputs.push(input);
      return {
        fromSessionId: input.fromSessionId,
        toSessionId: 'coord-2',
        groupId: input.groupId ?? 'matter-daily',
        distilled: false,
        distillNote: 'distill_timeout_fail_open',
        distillStatus: 'degraded' as const,
        degradedReason: 'distill_timeout_fail_open',
        fallbackSummaryUsed: true,
        transferredWorkCount: 0,
      };
    },
    async verifySessionSuccession(input: {
      fromSessionId: string;
      toSessionId: string;
      distillStatus?: 'ok' | 'degraded' | 'skipped';
      degradedReason?: string;
    }) {
      return {
        fromSessionId: input.fromSessionId,
        toSessionId: input.toSessionId,
        verifiedAt: new Date(fakeNow).toISOString(),
        ok: true,
        checks: [{ verifierId: 'matters', name: 'old_demoted', ok: true, remainingCount: 0 }],
        ...(input.distillStatus && { distillStatus: input.distillStatus }),
        ...(input.degradedReason && { degradedReason: input.degradedReason }),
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
  await engine.updatePolicy({
    groupOverrides: {
      'matter-daily': { preset: 'lightweight_daily' },
    },
  });

  // First sweep populates fallback health (compactionCount=1 + sessionCreatedAt from yesterday -> triggers daily_rollover!)
  const first = await engine.evaluateAllCandidates();
  assert.equal(first.length, 1);
  assert.equal(readSessionCalls, 1);
  assert.equal(first[0]!.healthSnapshot?.compactionCount, 1);
  assert.equal(first[0]!.healthSnapshot?.humanTurns, 1);
  assert.ok((first[0]!.healthSnapshot?.totalChars ?? 0) > 20_000);

  // Second sweep with unchanged session.updatedAt MUST hit cache and NOT re-read session
  await engine.evaluateAllCandidates();
  assert.equal(readSessionCalls, 1, 'unchanged updatedAt must reuse cached fallback stats');

  // External message arrives before execution: fresh readSessionHealth returns externalInputObserved=true
  healthExternalFlag = true;

  // Execute proposal and verify degraded fields persist everywhere
  const done = await engine.executeProposalNow(first[0]!.id);
  assert.equal(executedInputs.length, 1);
  assert.equal(
    executedInputs[0]!.externalInputObserved,
    true,
    'fresh externalInputObserved must be OR-merged before executeSessionSuccession',
  );

  const persisted = store.getProposal(first[0]!.id);
  assert.equal(done.status, 'completed');
  assert.equal(persisted?.distillStatus, 'degraded');
  assert.equal(persisted?.degradedReason, 'distill_timeout_fail_open');
  assert.equal(persisted?.fallbackSummaryUsed, true);
  assert.equal(persisted?.verificationReceipt?.ok, true);
  assert.equal(persisted?.verificationReceipt?.distillStatus, 'degraded');
  assert.equal(persisted?.verificationReceipt?.degradedReason, 'distill_timeout_fail_open');

  const completedEv = emittedEvents.find((e) => e.type === 'succession.completed');
  assert.ok(completedEv);
  assert.equal(completedEv.payload?.distillStatus, 'degraded');
  assert.equal(completedEv.payload?.degradedReason, 'distill_timeout_fail_open');
  assert.equal(completedEv.payload?.fallbackSummaryUsed, true);
});

async function dailyProposal(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'pier-succession-daily-'));
  const store = new SqliteSuccessionStore(dir);
  let now = localMs(2026, 12, 25, 5);
  const health: SessionHealthSnapshot = {
    sessionId: 'daily',
    sessionCreatedAt: new Date(localMs(2026, 12, 24, 10)).toISOString(),
    humanTurns: 15,
    compactionCount: 0,
    totalChars: 100,
    level: 'healthy',
    reasons: [],
  };
  const executed: ExecuteSessionSuccessionInput[] = [];
  const host = {
    notifyWorkspaceChange() {},
    emitPluginEvent() {},
    listSuccessionCandidates: async () => [
      {
        sessionId: 'daily',
        groupId: 'g',
        groupTitle: 'Daily',
        isCutoverBlocked: false,
        openWorkCount: 0,
      },
    ],
    readSessionConfiguration: async () => ({
      session: { agent: 'agy' },
      replySelection: { model: 'neon' },
    }),
    readSessionHealth: async () => health,
    listSessions: async () => ({ sessions: [{ id: 'daily', activity: { state: 'idle' } }] }),
    async executeSessionSuccession(input: ExecuteSessionSuccessionInput) {
      executed.push(input);
      return {
        fromSessionId: 'daily',
        toSessionId: 'next',
        groupId: 'g',
        distilled: false,
        transferredWorkCount: 0,
      };
    },
  } as unknown as PierPluginServerHost;
  const engine = new SuccessionEngine(store, host, { now: () => now, sweepIntervalMs: 0 });
  t.after(async () => {
    engine.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  await engine.updatePolicy({ groupOverrides: { g: { preset: 'lightweight_daily' } } });
  const proposal = await engine.evaluateSession('daily');
  assert.ok(proposal?.autoExecuteAt);
  return { engine, store, health, executed, id: proposal.id, advance: () => (now += 31 * 60_000) };
}

test('daily proposal loses its countdown immediately on switching to coding but remains actionable', async (t) => {
  const { engine, store, executed, id, advance } = await dailyProposal(t);
  await engine.updatePolicy({ groupOverrides: { g: { preset: 'coding' } } });
  assert.equal(store.getProposal(id)?.autoExecuteAt, null);
  advance();
  await engine.processDueProposals();
  assert.equal(executed.length, 0);
  assert.equal((await engine.executeProposalNow(id)).status, 'completed');
  assert.equal(executed.length, 1);
});

test('due daily proposal checks the persisted policy even without a local update or sweep', async (t) => {
  const { engine, store, executed, id, advance } = await dailyProposal(t);
  store.updatePolicy({ groupOverrides: { g: { preset: 'coding' } } });
  advance();
  await engine.processDueProposals();
  assert.equal(executed.length, 0);
  assert.equal(store.getProposal(id)?.autoExecuteAt, null);
});

test('daily proposal stops scheduling when the latest health no longer qualifies', async (t) => {
  const { engine, store, health, id } = await dailyProposal(t);
  health.humanTurns = 14;
  await engine.evaluateSession('daily');
  assert.equal(store.getProposal(id)?.autoExecuteAt, null);
  await engine.updatePolicy({ graceMinutes: 25 });
  assert.equal(store.getProposal(id)?.autoExecuteAt, null, 'an edit cannot revive stale evidence');
});

test('daily proposal requires health evidence, not the prior reminder text, to execute unattended', async (t) => {
  const { engine, store, id, advance, executed } = await dailyProposal(t);
  const proposal = store.getProposal(id)!;
  await engine.skipProposal(id);
  const legacy = store.createProposal({
    ...proposal,
    id: randomUUID(),
    executionRequestId: randomUUID(),
    healthSnapshot: undefined,
  });
  advance();
  await engine.processDueProposals();
  assert.equal(executed.length, 0);
  assert.equal(store.getProposal(legacy.id)?.autoExecuteAt, null);
});

for (const preset of ['disabled', 'exempt', 'coding'] as const) {
  test(`expired daily snooze leaves no pending timer when ${preset}`, async (t) => {
    const { engine, store, executed, id, advance } = await dailyProposal(t);
    await engine.snoozeProposal(id, 10);
    await engine.updatePolicy(
      preset === 'exempt' ? { exemptGroupIds: ['g'] } : { groupOverrides: { g: { preset } } },
    );
    advance();
    await engine.processDueProposals();
    assert.equal(store.getProposal(id)?.snoozedUntil, undefined);
    assert.equal(store.getProposal(id)?.autoExecuteAt, null);
    assert.equal(executed.length, 0);
  });
}

test('SQLite legacy migration and Postgres persistence preserve groupOverrides and degraded proposal columns', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-succession-migrate-'));
  const pg = new PGlite();
  t.after(async () => {
    await pg.close();
    await rm(dir, { recursive: true, force: true });
  });

  // 1. Seed a legacy SQLite DB without groupOverrides in JSON and without distill_status/degraded_reason/fallback_summary_used columns
  const dbPath = successionDatabaseFile(dir);
  const bootstrap = new SqliteSuccessionStore(dir);
  bootstrap.close();
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec('DROP TABLE succession_proposals; DROP TABLE succession_policy;');
  rawDb.exec(`
    CREATE TABLE succession_policy (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      policy_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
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
  `);
  rawDb
    .prepare('INSERT INTO succession_policy (id, policy_json, updated_at) VALUES (1, ?, ?)')
    .run(JSON.stringify({ autoEnabled: true, graceMinutes: 25 }), '2026-12-01T00:00:00.000Z');
  rawDb.close();

  // Reopen with SqliteSuccessionStore -> migrates cleanly with groupOverrides={} and new columns
  const migrated = new SqliteSuccessionStore(dir);
  const loadedPolicy = migrated.getPolicy();
  assert.equal(loadedPolicy.graceMinutes, 25);
  assert.deepEqual(loadedPolicy.groupOverrides, {});
  assert.equal(loadedPolicy.thresholds.totalCharsRetire, undefined);
  assert.equal(loadedPolicy.thresholds.distinctScopesRetire, undefined);

  const savedPolicy = migrated.updatePolicy({
    groupOverrides: {
      'g-ops': { preset: 'lightweight_daily', dailyRolloverHour: 5, dailyIdleMinutes: 45 },
    },
  });
  assert.equal(savedPolicy.groupOverrides['g-ops']?.preset, 'lightweight_daily');
  assert.equal(savedPolicy.groupOverrides['g-ops']?.dailyRolloverHour, 5);
  assert.equal(savedPolicy.groupOverrides['g-ops']?.dailyIdleMinutes, 45);

  const pid = randomUUID();
  const nowIso = new Date().toISOString();
  migrated.createProposal({
    id: pid,
    sessionId: 's-1',
    groupId: 'g-ops',
    groupTitle: 'Ops',
    reason: 'auto_retirement',
    triggeredReasons: ['daily'],
    remindedAt: nowIso,
    autoExecuteAt: nowIso,
    executionRequestId: randomUUID(),
  });
  const updated = migrated.updateProposal(pid, {
    status: 'completed',
    toSessionId: 's-2',
    distilled: false,
    distillStatus: 'degraded',
    degradedReason: 'skip_state_running',
    fallbackSummaryUsed: true,
    completedAt: nowIso,
  });
  assert.equal(updated?.distillStatus, 'degraded');
  assert.equal(updated?.degradedReason, 'skip_state_running');
  assert.equal(updated?.fallbackSummaryUsed, true);
  migrated.close();

  // 2. Verify symmetric Postgres store persistence
  const pgStore = new PostgresSuccessionStore(createPgliteDb(pg));
  await pgStore.init();
  const pgPolicy = await pgStore.updatePolicy({
    groupOverrides: { 'g-pg': { preset: 'lightweight_daily', dailyMinTurns: 20 } },
  });
  assert.equal(pgPolicy.groupOverrides['g-pg']?.dailyMinTurns, 20);
  const pgPid = randomUUID();
  await pgStore.createProposal({
    id: pgPid,
    sessionId: 'pg-s1',
    groupId: 'g-pg',
    groupTitle: 'PG Ops',
    reason: 'manual',
    triggeredReasons: ['manual'],
    remindedAt: nowIso,
    autoExecuteAt: null,
    executionRequestId: randomUUID(),
  });
  const pgDone = await pgStore.updateProposal(pgPid, {
    status: 'completed',
    toSessionId: 'pg-s2',
    distilled: false,
    distillStatus: 'degraded',
    degradedReason: 'distill_timeout_fail_open',
    fallbackSummaryUsed: false,
    completedAt: nowIso,
  });
  assert.equal(pgDone?.distillStatus, 'degraded');
  assert.equal(pgDone?.degradedReason, 'distill_timeout_fail_open');
  assert.equal(pgDone?.fallbackSummaryUsed, false);
  await pgStore.close();
});

test('Default coding sweep with usage 4D health skips redundant readSession and ignores totalChars/distinctScopes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-succession-default-no-read-'));
  let readSessionCalls = 0;
  const nowIso = new Date().toISOString();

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
            id: 'coding-coord',
            nativeId: 'coding-coord',
            agent: 'agy',
            title: 'Coding Coord',
            cwd: dir,
            updatedAt: nowIso,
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
          agent: 'agy',
          title: 'Coding Coord',
          cwd: dir,
          updatedAt: nowIso,
          activity: { state: 'idle' },
        },
        replySelection: { model: 'gemini-4-neon' },
      };
    },
    async listSuccessionCandidates() {
      return [
        {
          sessionId: 'coding-coord',
          groupId: 'matter-coding',
          groupTitle: 'Coding Matter',
          isCutoverBlocked: false,
          openWorkCount: 1,
        },
      ];
    },
    async readSessionHealth(id: string): Promise<SessionHealthSnapshot | undefined> {
      // Mirrors real plugin-usage output: activeContextTokens + compactionCount + callCount + diskBytes, with humanTurns omitted
      return {
        sessionId: id,
        level: 'healthy',
        activeContextTokens: 100_000,
        contextWindowTokens: 1_000_000,
        compactionCount: 0,
        callCount: 60,
        diskBytes: 10 * 1024 * 1024,
        agent: 'agy',
        reasons: [],
      };
    },
    async readSession() {
      readSessionCalls += 1;
      throw new Error(
        'readSession must not be called when default coding profile has usage 4D health',
      );
    },
  } as unknown as PierPluginServerHost;

  const store = new SqliteSuccessionStore(dir);
  const engine = new SuccessionEngine(store, host, { sweepIntervalMs: 0 });
  t.after(async () => {
    engine.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  await engine.start();
  const created = await engine.evaluateAllCandidates();
  assert.equal(created.length, 0);
  assert.equal(readSessionCalls, 0);
});

test('evaluateSession event path reuses FallbackHealthCollector updatedAt cache across repeated evaluations', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-succession-eval-session-cache-'));
  let readSessionCalls = 0;
  const updatedAt = '2026-12-25T05:00:00.000Z';

  const host = {
    stateDir: dir,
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
          agent: 'agy',
          title: 'Daily Coord',
          cwd: dir,
          updatedAt,
          activity: { state: 'idle' },
        },
        replySelection: { model: 'gemini-4-neon' },
      };
    },
    async listSuccessionCandidates() {
      return [
        {
          sessionId: 'coord-cache',
          groupId: 'matter-daily',
          groupTitle: 'Daily Matter',
          isCutoverBlocked: false,
          openWorkCount: 0,
        },
      ];
    },
    async readSessionHealth() {
      return undefined;
    },
    async readSession(id: string) {
      readSessionCalls += 1;
      return {
        session: {
          id,
          nativeId: id,
          agent: 'agy',
          title: 'Daily Coord',
          cwd: dir,
          updatedAt,
          activity: { state: 'idle' },
        },
        messages: [
          {
            id: 'm1',
            role: 'user',
            text: 'hello',
            at: updatedAt,
          },
        ],
        turns: [{ id: 't1', status: 'completed', startedAt: updatedAt }],
        access: { mode: 'reply' },
        acceptsImages: false,
      };
    },
  } as unknown as PierPluginServerHost;

  const store = new SqliteSuccessionStore(dir);
  const engine = new SuccessionEngine(store, host, { sweepIntervalMs: 0 });
  t.after(async () => {
    engine.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  await engine.start();
  await engine.updatePolicy({
    groupOverrides: { 'matter-daily': { preset: 'lightweight_daily' } },
  });

  await engine.evaluateSession('coord-cache');
  await engine.evaluateSession('coord-cache');
  assert.equal(readSessionCalls, 1, 'repeated evaluateSession with same updatedAt must hit cache');
});

test('extractFallbackSessionHealth never miscounts assistant prose mentioning compaction as real compaction notices', () => {
  const stats = extractFallbackSessionHealth({
    session: {
      id: 's1',
      nativeId: 's1',
      agent: 'agy',
      title: 'Coding',
      cwd: '/tmp',
      updatedAt: '2026-12-25T05:00:00.000Z',
      activity: { state: 'idle' },
    },
    messages: [
      {
        id: 'm1',
        role: 'user',
        text: '请解释一下上下文已压缩是如何工作的',
        at: '2026-12-25T04:00:00.000Z',
      },
      {
        id: 'm2',
        role: 'assistant',
        text: '上下文已压缩是指系统对早期消息做摘要。\nCompaction occurs when token budget is exceeded.',
        at: '2026-12-25T04:01:00.000Z',
      },
      {
        id: 'm3',
        role: 'assistant',
        text: 'Codex 已压缩上下文 是一条内置提示文案。',
        at: '2026-12-25T04:02:00.000Z',
      },
    ],
    turns: [{ id: 't1', status: 'completed', startedAt: '2026-12-25T04:00:00.000Z' }],
    access: { mode: 'reply' },
    acceptsImages: false,
  });

  assert.equal(stats.compactionCount, 0);
  assert.equal(stats.humanTurns, 1);

  // Real system/notice/nativeType compaction events are still counted accurately
  const withRealNotices = extractFallbackSessionHealth({
    session: {
      id: 's2',
      nativeId: 's2',
      agent: 'codex',
      title: 'Coding',
      cwd: '/tmp',
      updatedAt: '2026-12-25T05:00:00.000Z',
      activity: { state: 'idle' },
    },
    messages: [
      {
        id: 'r1',
        role: 'assistant',
        text: 'Compaction discussion only',
        at: '2026-12-25T04:00:00.000Z',
      },
      {
        id: 'r2',
        role: 'system',
        text: '上下文已压缩',
        at: '2026-12-25T04:05:00.000Z',
      },
      {
        id: 'r3',
        role: 'assistant',
        text: 'Codex 已压缩上下文',
        presentation: { kind: 'notice', title: 'Codex 已压缩上下文' },
        at: '2026-12-25T04:10:00.000Z',
      },
      {
        id: 'r4',
        role: 'assistant',
        nativeType: 'context_compaction',
        text: 'Compacted',
        at: '2026-12-25T04:15:00.000Z',
      },
    ],
    turns: [{ id: 't1', status: 'completed', startedAt: '2026-12-25T04:00:00.000Z' }],
    access: { mode: 'reply' },
    acceptsImages: false,
  });

  assert.equal(withRealNotices.compactionCount, 3);
});
