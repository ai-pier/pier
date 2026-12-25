import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  PierError,
  type Adapter,
  type NativeSession,
  type PierEvent,
  type Session,
} from '../../../packages/core/src/index.ts';
import type {
  PierPluginServerHost,
  SessionTopologyInfo,
} from '../../../packages/core/src/plugin.ts';
import { PierService } from '../../../packages/core/src/service.ts';
import { PierClient } from '../../../packages/sdk/src/index.ts';
import { SendJournal } from '../../../apps/daemon/src/journal.ts';
import { buildServer } from '../../../apps/daemon/src/server.ts';
import { buildWorldBuildings } from '../src/world-builder.ts';
import {
  WORLD_MAX_BUILDINGS,
  WORLD_MAX_FEED_EVENTS,
  WORLD_MAX_TOTAL_WORKERS,
  WorldClient,
  WorldEngine,
  WorldStore,
  classifyRuntimeArchetype,
  classifyWorkPhase,
  computeLevelInfo,
  createWorldPlugin,
  describeQuotaEmptyNotice,
  describeTopologyFallbackNotice,
  resolveCharacterIdentity,
  resolveLeadDutyProfile,
  resolveModelVisualProfile,
  summarizeCapabilityCards,
} from '../src/index.ts';

function makeMockAdapter(initial: NativeSession[]) {
  const sessions = new Map<string, NativeSession>(initial.map((s) => [s.nativeId, s]));
  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    async list() {
      return [...sessions.values()];
    },
    async lookup(nativeId) {
      const found = sessions.get(nativeId);
      if (!found) throw new PierError('session_not_found', 'Session not found', 404);
      return found;
    },
    async read(nativeId) {
      const s = await this.lookup(nativeId);
      return {
        session: s,
        messages: [{ id: 'm1', turnId: 't1', role: 'user', text: s.title, at: s.updatedAt }],
        turns: [{ id: 't1', status: 'completed' }],
        access: { mode: 'reply' },
      };
    },
    async send(nativeId) {
      await this.lookup(nativeId);
      return { nativeId, turnId: 'turn-1' };
    },
  };
  return { adapter, sessions };
}

test('WorldStore persists preferences, custom layouts, XP/levels, bounded feed, and per-owner isolation across restarts', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-world-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store1 = new WorldStore(dir);
  const initial = store1.getProfile('alice');
  assert.equal(initial.skin, 'cyber');
  assert.equal(initial.soundEnabled, false);
  assert.equal(initial.xp, 0);

  store1.updatePreferences('alice', { skin: 'farm', powerSave: true, soundEnabled: true });
  store1.setLayout('alice', 'cwd:/repo/alpha', 7, 3);
  store1.recordBuildingGrowth({
    ownerId: 'alice',
    groupKey: 'cwd:/repo/alpha',
    xpDelta: 420,
    completedTurnsDelta: 12,
    observedLevel: 3,
  });
  store1.recordProgress({
    ownerId: 'alice',
    xpDelta: 320,
    creditsDelta: 180,
    completedTurnsDelta: 5,
    resolvedApprovalsDelta: 2,
    peakWorkers: 4,
  });
  assert.equal(store1.unlockAchievement('alice', 'first-spark'), true);
  assert.equal(store1.unlockAchievement('alice', 'first-spark'), false);

  for (let i = 0; i < WORLD_MAX_FEED_EVENTS + 15; i += 1) {
    store1.appendFeed({
      ownerId: 'alice',
      kind: 'turn_completed',
      xpDelta: 25,
      creditsDelta: 15,
      labelCyberZh: `event-${i}`,
      labelCyberEn: `event-${i}`,
      labelFarmZh: `event-${i}`,
      labelFarmEn: `event-${i}`,
    });
  }

  assert.equal(store1.getProfile('bob').skin, 'cyber');
  assert.equal(store1.getProfile('bob').xp, 0);
  assert.equal(store1.listLayouts('bob').length, 0);
  store1.close();

  const store2 = new WorldStore(dir);
  t.after(() => store2.close());

  const restored = store2.getProfile('alice');
  assert.equal(restored.skin, 'farm');
  assert.equal(restored.powerSave, true);
  assert.equal(restored.soundEnabled, true);
  assert.equal(restored.xp, 320);
  assert.equal(restored.credits, 180);
  assert.equal(restored.completedTurns, 5);
  assert.equal(restored.streakDays, 1);

  const level = computeLevelInfo(restored.xp);
  assert.ok(level.level >= 2, `expected level >= 2 for 320 XP, got ${level.level}`);

  const layouts = store2.listLayouts('alice');
  assert.equal(layouts.length, 1);
  assert.equal(layouts[0]?.gridX, 7);
  assert.equal(layouts[0]?.gridY, 3);

  const growth = store2.listBuildingGrowth('alice');
  assert.equal(growth.length, 1);
  assert.equal(growth[0]?.growthXp, 420);
  assert.equal(growth[0]?.completedTurns, 12);
  assert.equal(growth[0]?.maxLevel, 3);

  const feed = store2.listFeed('alice', 100);
  assert.equal(feed.length, WORLD_MAX_FEED_EVENTS);
  assert.equal(feed[0]?.labelCyberZh, `event-${WORLD_MAX_FEED_EVENTS + 14}`);

  const achievements = store2.listAchievements('alice');
  assert.equal(achievements.find((a) => a.id === 'first-spark')?.unlocked, true);
  assert.equal(store2.getDailyStats('alice').peakWorkers, 4);
});

test('WorldEngine awards XP, credits, queue badges, cooldown achievements, and level-up events cleanly', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-world-engine-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store = new WorldStore(dir);
  t.after(() => store.close());

  const fakeHost = {
    stateDir: dir,
    options: {},
    listSessions: async () => ({ sessions: [], issues: [] }),
    listSessionsForRequest: async () => ({ sessions: [], issues: [] }),
    listDevices: async () => [],
    getRequestPrincipal: () => undefined,
  } as unknown as PierPluginServerHost;

  const engine = new WorldEngine(store, fakeHost);
  const nowIso = new Date().toISOString();

  engine.handleSessionCreated({
    sessionId: 'codex.abc.s1',
    agent: 'codex',
    cwd: dir,
    requestId: 'req-1',
  });
  engine.handleHumanSendLifecycle({
    sessionId: 'codex.abc.s1',
    requestId: 'req-2',
    phase: 'delivered',
    delivery: 'queue',
    receipt: { nativeId: 's1', sessionId: 'codex.abc.s1', turnId: 't1', queued: true },
  });

  const evTurn: PierEvent = {
    cursor: 1,
    type: 'turn.completed',
    sessionId: 'codex.abc.s1',
    agent: 'codex',
    source: 'native',
    observedAt: nowIso,
  };
  engine.handleEvent(evTurn);

  const evApproval: PierEvent = {
    cursor: 2,
    type: 'approval.resolved',
    sessionId: 'codex.abc.s1',
    agent: 'codex',
    source: 'native',
    observedAt: nowIso,
  };
  engine.handleEvent(evApproval);

  const evCooldown: PierEvent = {
    cursor: 3,
    type: 'session.failed',
    sessionId: 'codex.abc.s1',
    agent: 'codex',
    source: 'native',
    observedAt: nowIso,
    lastFailure: {
      kind: 'quota_exhausted',
      detail: 'usage limit reached',
      retryable: false,
      resetsAt: new Date(Date.now() + 600_000).toISOString(),
    },
  };
  engine.handleEvent(evCooldown);

  const profile = store.getProfile('default');
  assert.ok(profile.xp >= 150, `expected accumulated XP >= 150, got ${profile.xp}`);
  assert.equal(profile.completedTurns, 1);
  assert.equal(profile.resolvedApprovals, 1);
  assert.equal(profile.sessionsCreated, 1);

  const achievements = store.listAchievements('default');
  assert.equal(achievements.find((a) => a.id === 'first-spark')?.unlocked, true);
  assert.equal(achievements.find((a) => a.id === 'reactor-calm')?.unlocked, true);

  const feed = store.listFeed('default', 20);
  assert.ok(feed.some((f) => f.kind === 'turn_completed'));
  assert.ok(feed.some((f) => f.kind === 'approval_resolved'));
  assert.ok(feed.some((f) => f.kind === 'quota_cooldown'));
  assert.ok(feed.some((f) => f.kind === 'message_queued'));
});

test('Plugin World HTTP API caps 120-session workspaces safely and persists skin/layout across server restart', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-world-server-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const nowIso = new Date().toISOString();
  const mockSessions: NativeSession[] = [];
  for (let i = 0; i < 120; i += 1) {
    const projectIdx = i % 32;
    mockSessions.push({
      nativeId: `s-${i}`,
      title: `Worker ${i}`,
      cwd: join(dir, `proj-${projectIdx}`),
      updatedAt: nowIso,
      activity:
        i === 0
          ? { state: 'waiting-approval' }
          : i % 3 === 0
            ? { state: 'running', focus: { text: 'Running unit tests' } }
            : { state: 'idle' },
    });
  }

  const mock = makeMockAdapter(mockSessions);
  const service1 = new PierService([{ adapter: mock.adapter, source: dir }], () => true);
  const journal1 = new SendJournal(dir);
  const app1 = buildServer({
    service: service1,
    journal: journal1,
    plugins: [createWorldPlugin({ snapshotCacheMs: 200 })],
  });
  let app1Closed = false;
  t.after(async () => {
    if (!app1Closed) {
      await app1.close();
      journal1.close();
    }
  });

  const baseUrl1 = await app1.listen({ host: '127.0.0.1', port: 0 });
  const api1 = new PierClient({ baseUrl: baseUrl1, token: journal1.token });
  const world1 = new WorldClient({
    request: <T>(path: string, init?: RequestInit) => api1.requestJson<T>(path, init),
  });

  const snap1 = await world1.getSnapshot();
  assert.equal(snap1.totals.totalSessions, 120);
  assert.equal(snap1.totals.totalBuildings, 32);
  assert.equal(snap1.buildings.length, WORLD_MAX_BUILDINGS);
  assert.ok(
    snap1.totals.renderedWorkers <= WORLD_MAX_TOTAL_WORKERS,
    `renderedWorkers ${snap1.totals.renderedWorkers} exceeded cap ${WORLD_MAX_TOTAL_WORKERS}`,
  );
  assert.ok(
    snap1.buildings.some((b) => b.kind === 'overflow'),
    'expected overflow logistics hub building when > 24 projects exist',
  );
  assert.ok(snap1.totals.attentionCount >= 1, 'expected waiting-approval to surface as attention');

  const targetBuilding = snap1.buildings[0]!;
  await world1.updatePreferences({ skin: 'farm', powerSave: true });
  await world1.saveLayout({ groupKey: targetBuilding.groupKey, gridX: 8, gridY: 1 });

  const afterPrefs = await world1.getSnapshot();
  assert.equal(afterPrefs.profile.skin, 'farm');
  assert.equal(afterPrefs.profile.powerSave, true);
  assert.ok(afterPrefs.profile.xp >= 150, 'expected XP from dual-theme and builder-5 achievements');
  assert.equal(afterPrefs.achievements.find((a) => a.id === 'dual-theme')?.unlocked, true);
  assert.equal(afterPrefs.achievements.find((a) => a.id === 'builder-5')?.unlocked, true);

  await app1.close();
  journal1.close();
  app1Closed = true;

  // Boot a completely fresh server instance and verify SQLite persistence
  const service2 = new PierService([{ adapter: mock.adapter, source: dir }], () => true);
  const journal2 = new SendJournal(dir);
  const app2 = buildServer({
    service: service2,
    journal: journal2,
    plugins: [createWorldPlugin()],
  });
  const baseUrl2 = await app2.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await app2.close();
    journal2.close();
  });

  const api2 = new PierClient({ baseUrl: baseUrl2, token: journal2.token });
  const world2 = new WorldClient({
    request: <T>(path: string, init?: RequestInit) => api2.requestJson<T>(path, init),
  });
  const snap2 = await world2.getSnapshot();
  assert.equal(snap2.profile.skin, 'farm');
  assert.equal(snap2.profile.powerSave, true);
  const moved = snap2.buildings.find((b) => b.groupKey === targetBuilding.groupKey);
  assert.ok(moved);
  assert.equal(moved.gridX, 8);
  assert.equal(moved.gridY, 1);
  assert.equal(moved.customPlaced, true);

  await world2.resetLayouts();
  const snapReset = await world2.getSnapshot();
  const afterReset = snapReset.buildings.find((b) => b.groupKey === targetBuilding.groupKey);
  assert.equal(afterReset?.customPlaced, false);
});

test('Runtime x Model identity system differentiates core runtimes, model families/tiers, custom hashes, and hydrates model metadata via readSessionConfiguration', async (t) => {
  assert.equal(classifyRuntimeArchetype('agy-app'), 'agy');
  assert.equal(classifyRuntimeArchetype('claude'), 'claude');
  assert.equal(classifyRuntimeArchetype('codex'), 'codex');
  assert.equal(classifyRuntimeArchetype('acp'), 'acp');
  assert.equal(classifyRuntimeArchetype('pi-agent'), 'pi');
  assert.equal(classifyRuntimeArchetype('zcode'), 'zcode');
  assert.equal(classifyRuntimeArchetype('third-party-bot'), 'custom');

  // Same Runtime + Different Models produce distinct sprite cache keys & model profiles
  const codexFlagship = resolveCharacterIdentity({
    agent: 'codex',
    role: 'member',
    model: 'gpt-5-codex',
    skin: 'cyber',
    isEn: false,
  });
  const codexFast = resolveCharacterIdentity({
    agent: 'codex',
    role: 'member',
    model: 'gpt-5-mini',
    skin: 'cyber',
    isEn: false,
  });
  assert.equal(codexFlagship.runtimeId, 'codex');
  assert.equal(codexFlagship.model.family, 'gpt');
  assert.equal(codexFlagship.model.tier, 'flagship');
  assert.equal(codexFast.model.tier, 'fast');
  assert.notEqual(codexFlagship.spriteCacheKey, codexFast.spriteCacheKey);

  // Same Model + Different Runtimes produce distinct sprite cache keys & profession titles
  const claudeSonnet = resolveCharacterIdentity({
    agent: 'claude',
    role: 'member',
    model: 'claude-sonnet-4-20250514',
    skin: 'farm',
    isEn: false,
  });
  const agySonnet = resolveCharacterIdentity({
    agent: 'agy',
    role: 'member',
    model: 'claude-sonnet-4-20250514',
    skin: 'farm',
    isEn: false,
  });
  assert.notEqual(claudeSonnet.spriteCacheKey, agySonnet.spriteCacheKey);
  assert.notEqual(claudeSonnet.runtimeRoleTitle, agySonnet.runtimeRoleTitle);
  assert.equal(claudeSonnet.model.shortLabel, 'claude-sonnet-4');

  // Unknown third-party Runtime + custom Model produce deterministic non-default visual hashes
  const customA = resolveCharacterIdentity({
    agent: 'open-runner-alpha',
    role: 'member',
    model: 'open-model-v2',
    skin: 'cyber',
    isEn: true,
  });
  const customB = resolveCharacterIdentity({
    agent: 'open-runner-beta',
    role: 'member',
    model: 'another-model-x',
    skin: 'cyber',
    isEn: true,
  });
  assert.equal(customA.runtimeId, 'custom');
  assert.equal(customA.model.family, 'custom');
  assert.equal(
    customA.spriteCacheKey,
    resolveCharacterIdentity({
      agent: 'open-runner-alpha',
      role: 'member',
      model: 'open-model-v2',
      skin: 'cyber',
      isEn: true,
    }).spriteCacheKey,
  );
  assert.notEqual(customA.codexKey, customB.codexKey);
  assert.equal(resolveModelVisualProfile('deepseek-r1').family, 'deepseek');
  assert.equal(resolveModelVisualProfile('qwen-2.5-coder').family, 'qwen');
  // Word-boundary check: "gemini" must never false-match "mini"
  assert.equal(resolveModelVisualProfile('gemini-2.5-pro').tier, 'flagship');
  assert.equal(resolveModelVisualProfile('gemini-2.5-pro').tierStars, 3);
  assert.equal(resolveModelVisualProfile('gemini-2.5-flash').tier, 'fast');
  assert.equal(resolveModelVisualProfile('gemini-2.5-flash').tierStars, 1);

  // Raft skin (Ocean Ark · Purifier) role & gear differentiation
  const raftCaptain = resolveCharacterIdentity({
    agent: 'agy',
    role: 'lead',
    model: 'gemini-2.5-pro',
    skin: 'raft',
    isEn: false,
  });
  const raftEngineer = resolveCharacterIdentity({
    agent: 'claude',
    role: 'member',
    model: 'claude-opus-4',
    skin: 'raft',
    isEn: false,
  });
  assert.equal(raftCaptain.runtimeRoleTitle, '方舟船长');
  assert.equal(raftEngineer.runtimeRoleTitle, '净水工程师');
  assert.notEqual(raftCaptain.spriteCacheKey, raftEngineer.spriteCacheKey);

  // WorldEngine consumes native Core Session.model / effort / lastCompletedAt / queuedCount
  // and unified host read cursors + topology accentColor/badge (zero plugin-side model cache)
  const dir = await mkdtemp(join(tmpdir(), 'pier-world-core-primitives-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new WorldStore(dir);
  t.after(() => store.close());

  const nowIso = new Date().toISOString();
  const sampleSession: Session = {
    id: 'agy.src.s1',
    nativeId: 's1',
    agent: 'agy',
    agentLabel: 'Agy CLI',
    title: 'Navigator Session',
    cwd: join(dir, 'repo-a'),
    updatedAt: nowIso,
    model: 'gemini-2.5-pro',
    effort: 'high',
    activity: { state: 'running', queuedCount: 2 },
  };
  let currentSessions: Session[] = [sampleSession];
  const coreCursors: Record<string, string> = {};
  const fakeHost = {
    stateDir: dir,
    options: {},
    listSessions: async () => ({ sessions: currentSessions, issues: [] }),
    listSessionsForRequest: async () => ({ sessions: currentSessions, issues: [] }),
    listDevices: async () => [],
    getRequestPrincipal: () => undefined,
    readSessionTopology: async () =>
      new Map<string, SessionTopologyInfo>([
        [
          sampleSession.id,
          {
            groupId: 'grp-nav',
            groupTitle: 'Navigator Matter',
            role: 'lead',
            accentColor: '#22c55e',
            badge: 'NAV',
          },
        ],
      ]),
    readSessionReadCursors: async () => ({ ...coreCursors }),
    markSessionsRead: async (ids: readonly string[]) => {
      const ts = new Date().toISOString();
      for (const id of ids) coreCursors[id] = ts;
      return { ...coreCursors };
    },
  } as unknown as PierPluginServerHost;

  const engine = new WorldEngine(store, fakeHost, { snapshotCacheMs: 200 });
  const snap = await engine.buildSnapshot();
  const worker = snap.buildings[0]?.workers[0];
  assert.equal(worker?.model, 'gemini-2.5-pro');
  assert.equal(worker?.effort, 'high');
  assert.equal(worker?.queuedCount, 2);
  assert.equal(worker?.topologyAccentColor, '#22c55e');
  assert.equal(worker?.topologyBadge, 'NAV');
  const topoDuty = resolveLeadDutyProfile({
    buildingTitle: 'Navigator Matter',
    workerTitle: 'Navigator Session',
    isEn: false,
    topologyAccentColor: worker?.topologyAccentColor,
    topologyBadge: worker?.topologyBadge,
  });
  assert.equal(topoDuty.accentColor, '#22c55e');
  assert.equal(topoDuty.labelZh, 'NAV');

  // Lead duty differentiation + persisted completed-unread tracking
  const coreDuty = resolveLeadDutyProfile({
    buildingTitle: 'Core Engine Foundry',
    workerTitle: 'Release Coordinator',
    isEn: false,
  });
  const gameDuty = resolveLeadDutyProfile({
    buildingTitle: 'AI Pier 趣味游戏化插件',
    workerTitle: '游戏主控',
    isEn: false,
  });
  const promoDuty = resolveLeadDutyProfile({
    buildingTitle: 'Wave 4 宣传推广方案',
    workerTitle: '宣传主控',
    isEn: false,
  });
  assert.equal(coreDuty.domain, 'core');
  assert.equal(gameDuty.domain, 'creative');
  assert.equal(promoDuty.domain, 'promo');
  assert.notEqual(coreDuty.accentColor, gameDuty.accentColor);
  assert.notEqual(gameDuty.icon, promoDuty.icon);

  // Completing a turn marks idle session unread via native Session.lastCompletedAt
  // until Core markSessionsRead advances the unified read cursor
  const completedAt = new Date(Date.now() - 5_000).toISOString();
  currentSessions = [
    { ...sampleSession, lastCompletedAt: completedAt, activity: { state: 'idle' } },
  ];
  engine.handleEvent({
    cursor: 9,
    type: 'turn.completed',
    sessionId: sampleSession.id,
    agent: 'agy',
    source: 'native',
    observedAt: completedAt,
  });
  const unreadSnap = await engine.buildSnapshot();
  assert.equal(unreadSnap.buildings[0]?.workers[0]?.unread, true);
  assert.ok(
    unreadSnap.recentDeliveries.length >= 1,
    'expected real turn.completed to record a persisted delivery digest item',
  );
  await engine.markSessionsRead(undefined, [sampleSession.id]);
  const readSnap = await engine.buildSnapshot();
  assert.equal(readSnap.buildings[0]?.workers[0]?.unread, undefined);

  // Zero-token tool micro-action phase classification (delegated to @ai-pier/sdk)
  assert.equal(classifyWorkPhase('read_file', undefined), 'research');
  assert.equal(classifyWorkPhase('edit_file', undefined), 'build');
  assert.equal(classifyWorkPhase('run_command', 'Running unit tests'), 'verify');
  assert.equal(classifyWorkPhase(undefined, '分析竞品调研方案'), 'research');
  assert.equal(classifyWorkPhase(undefined, '跑 Playwright 验收测试'), 'verify');

  // Native Session.activity.activeTool directly populates worker.activeTool & workPhase without needing in-memory events
  currentSessions = [{ ...sampleSession, activity: { state: 'running', activeTool: 'edit_file' } }];
  engine.handleEvent({
    cursor: 10,
    type: 'session.activity',
    sessionId: sampleSession.id,
    agent: 'agy',
    source: 'native',
    observedAt: new Date().toISOString(),
    activity: { state: 'running', activeTool: 'edit_file' },
  });
  const toolSnap = await engine.buildSnapshot();
  assert.equal(toolSnap.buildings[0]?.workers[0]?.workPhase, 'build');
  assert.equal(toolSnap.buildings[0]?.workers[0]?.activeTool, 'edit_file');

  // Fair two-pass worker budget: 14 matter buildings x 8 sessions (112 > 48 budget)
  // must NEVER starve later buildings or idle Lead Commanders to zero workers.
  const manySessions: Session[] = [];
  const manyTopology = new Map<string, SessionTopologyInfo>();
  for (let b = 0; b < 14; b += 1) {
    const groupId = `matter-${String(b).padStart(2, '0')}`;
    const isBusy = b < 10;
    for (let w = 0; w < 8; w += 1) {
      const id = `agy.src.m${b}-w${w}`;
      manySessions.push({
        id,
        nativeId: `m${b}-w${w}`,
        agent: 'agy',
        agentLabel: 'Agy CLI',
        title: w === 0 ? `Lead ${b}` : `Worker ${b}-${w}`,
        cwd: `/tmp/matter-${b}`,
        updatedAt: new Date(Date.now() - b * 1000).toISOString(),
        activity: { state: isBusy && w < 3 ? 'running' : 'idle' },
      });
      manyTopology.set(id, {
        groupId,
        groupTitle: `Matter ${b}`,
        role: w === 0 ? 'lead' : 'managed_child',
        isManagedChild: w > 0,
      });
    }
  }
  const fairBuilt = buildWorldBuildings({
    sessions: manySessions,
    topology: manyTopology,
    attentionItems: [],
    savedLayouts: [],
    queueCounts: new Map(),
    nowMs: Date.now(),
  });
  assert.equal(fairBuilt.buildings.length, 14);
  const totalRendered = fairBuilt.buildings.reduce((sum, b) => sum + b.workers.length, 0);
  assert.ok(totalRendered <= 48, `expected <= 48 rendered workers, got ${totalRendered}`);
  assert.equal(
    fairBuilt.leadCount,
    14,
    'expected all 14 Lead Commanders preserved across buildings',
  );
  for (const b of fairBuilt.buildings) {
    assert.ok(
      b.workers.some((w) => w.role === 'lead'),
      `expected building ${b.id} to retain its Lead worker instead of starving to 0`,
    );
  }

  // Optional-plugin capability detection & clear degradation guidance (zero plugin ID hardcoding)
  const bareHost = {
    stateDir: dir,
    options: {},
    listSessions: async () => ({ sessions: [sampleSession], issues: [] }),
    listSessionsForRequest: async () => ({ sessions: [sampleSession], issues: [] }),
    listDevices: async () => [],
    getRequestPrincipal: () => undefined,
  } as unknown as PierPluginServerHost;
  const bareEngine = new WorldEngine(store, bareHost, { snapshotCacheMs: 200 });
  const bareSnap = await bareEngine.buildSnapshot();
  assert.equal(bareSnap.capabilities?.topologyStatus, 'no_provider');
  assert.equal(bareSnap.capabilities?.hasLeadRoles, false);
  assert.equal(bareSnap.capabilities?.quotaStatus, 'no_provider');
  assert.equal(bareSnap.capabilities?.hasUnifiedReadCursors, false);
  const topoNoticeZh = describeTopologyFallbackNotice(bareSnap.capabilities, false);
  assert.ok(topoNoticeZh && topoNoticeZh.includes('工作区基础模式'));
  const quotaNoticeZh = describeQuotaEmptyNotice(bareSnap.capabilities, false);
  assert.equal(quotaNoticeZh.degraded, true);
  assert.ok(quotaNoticeZh.title.includes('未启用'));
  const capSummary = summarizeCapabilityCards(bareSnap.capabilities, false);
  assert.equal(capSummary.length, 3);
  assert.equal(
    capSummary.every((c) => !c.active),
    true,
  );
  // Full capability host reports active topology + unified read cursors
  assert.equal(snap.capabilities?.topologyStatus, 'active');
  assert.equal(snap.capabilities?.hasLeadRoles, true);
  assert.equal(snap.capabilities?.hasUnifiedReadCursors, true);
});
