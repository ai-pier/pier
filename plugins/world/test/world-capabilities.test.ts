import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Session } from '@ai-pier/core';
import type { PierPluginServerHost, SessionTopologyInfo } from '@ai-pier/core/plugin';
import { resolveWorldCapabilities, summarizeCapabilityCards } from '../src/capabilities.ts';
import { WorldStore } from '../src/store-sqlite.ts';
import { buildWorldBuildings } from '../src/world-builder.ts';
import {
  classifyEnabledExtensions,
  createEmptyWorldCapabilityData,
  formatCompactTokens,
  formatDelegationStatusLabel,
} from '../src/world-capability-types.ts';
import { WorldEngine } from '../src/world-engine.ts';

function makeSession(overrides: Partial<Session> & { id: string }): Session {
  return {
    agent: 'codex',
    nativeId: overrides.id,
    title: overrides.title ?? overrides.id,
    cwd: '/tmp/workspace-alpha',
    updatedAt: new Date().toISOString(),
    activity: { state: 'idle' },
    ...overrides,
  };
}

test('classifyEnabledExtensions distinguishes linked, summary_borrowed, and coming_soon without hardcoding plugin IDs', () => {
  const classified = classifyEnabledExtensions(
    [
      {
        id: 'world',
        name: 'Pier World',
        providedCapabilities: [],
        hasWebView: true,
      },
      {
        id: 'ext-grouping',
        name: 'Task Grouping',
        providedCapabilities: ['topology'],
        hasWebView: false,
      },
      {
        id: 'ext-metrics',
        name: 'Custom Metrics',
        providedCapabilities: ['summaries'],
        hasWebView: true,
      },
      {
        id: 'ext-future-sandbox',
        name: 'Future Sandbox Tool',
        description: 'Experimental sandbox inspector',
        providedCapabilities: [],
        hasWebView: true,
      },
    ],
    [
      {
        id: 's1',
        pluginId: 'ext-metrics',
        title: 'Build Queue',
        status: 'active',
        metricLabel: 'Pending',
        metricValue: '4',
      },
    ],
    'world',
  );

  assert.equal(classified.length, 3);
  assert.equal(
    classified.some((e) => e.id === 'world'),
    false,
  );
  const byId = new Map(classified.map((e) => [e.id, e]));
  assert.equal(byId.get('ext-grouping')?.integrationMode, 'linked');
  assert.equal(byId.get('ext-metrics')?.integrationMode, 'summary_borrowed');
  assert.equal(byId.get('ext-metrics')?.summaryCount, 1);
  assert.equal(byId.get('ext-future-sandbox')?.integrationMode, 'coming_soon');
});

test('resolveWorldCapabilities & summarizeCapabilityCards cover all 6 capabilities in ON and OFF states', () => {
  const emptyData = createEmptyWorldCapabilityData();
  const offCaps = resolveWorldCapabilities({
    hasTopologyHook: true,
    topologyHasProvider: false,
    topology: new Map(),
    visibleSessionCount: 3,
    hasTopologyGroups: false,
    hasLeadRoles: false,
    hasQuotaHook: true,
    quotaItems: [],
    hasUnifiedReadCursors: false,
    capabilityData: emptyData,
  });

  assert.equal(offCaps.topologyStatus, 'no_provider');
  assert.equal(offCaps.schedulesStatus, 'no_provider');
  assert.equal(offCaps.channelsStatus, 'no_provider');
  assert.equal(offCaps.usageStatus, 'no_provider');
  const offCards = summarizeCapabilityCards(offCaps, false, emptyData);
  assert.equal(offCards.length, 6);
  assert.equal(offCards.find((c) => c.id === 'schedules')?.landmark, undefined);
  assert.equal(offCards.find((c) => c.id === 'usage')?.active, false);

  const onData = createEmptyWorldCapabilityData();
  onData.schedules = {
    available: true,
    hasProvider: true,
    enabledCount: 2,
    runningCount: 1,
    items: [
      {
        id: 'j1',
        name: 'Nightly Check',
        scheduleExpr: '0 2 * * *',
        enabled: true,
        status: 'running',
      },
    ],
  };
  onData.channels = {
    available: true,
    hasProvider: true,
    connectedCount: 1,
    activeRulesCount: 3,
    recentInboundCount: 9,
    items: [{ id: 'c1', label: 'IM Bridge', kind: 'im', connected: true }],
  };
  onData.usage = {
    available: true,
    hasProvider: true,
    today: {
      totalTokens: 1_520_000,
      inputTokens: 900_000,
      outputTokens: 620_000,
      activeSessions: 4,
      completedTurns: 18,
    },
    trailing7dTokens: 8_200_000,
    byAgent: [{ agent: 'codex', totalTokens: 1_520_000, turns: 18 }],
  };
  onData.extensions = [{ id: 'ext-unknown', name: 'Unknown Companion', providedCapabilities: [] }];

  const onCaps = resolveWorldCapabilities({
    hasTopologyHook: true,
    topologyHasProvider: true,
    topology: new Map(),
    visibleSessionCount: 3,
    hasTopologyGroups: false,
    hasLeadRoles: false,
    hasQuotaHook: true,
    quotaItems: [],
    hasUnifiedReadCursors: true,
    capabilityData: onData,
  });

  // Explicit topologyHasProvider=true with 0 grouped sessions reports 'empty' (Standby), not 'no_provider'
  assert.equal(onCaps.topologyStatus, 'empty');
  assert.equal(onCaps.schedulesStatus, 'active');
  assert.equal(onCaps.channelsStatus, 'active');
  assert.equal(onCaps.usageStatus, 'active');
  assert.equal(onCaps.comingSoonExtensionsCount, 1);

  const onCards = summarizeCapabilityCards(onCaps, true, onData);
  assert.equal(onCards.find((c) => c.id === 'schedules')?.landmark, 'schedules');
  assert.equal(onCards.find((c) => c.id === 'channels')?.landmark, 'channels');
  assert.equal(onCards.find((c) => c.id === 'usage')?.landmark, 'usage');
  assert.match(onCards.find((c) => c.id === 'usage')?.statusTag ?? '', /1\.5M/);
  assert.equal(formatCompactTokens(1_520_000), '1.5M');
  assert.equal(formatDelegationStatusLabel('reviewing', false).label, '待验收');
});

test('buildWorldBuildings propagates enriched topology fields (parentSessionId, delegationStatus, goalSummary, groupSummary)', () => {
  const lead = makeSession({ id: 's-lead', title: 'Core Lead', activity: { state: 'running' } });
  const child = makeSession({ id: 's-child', title: 'Worker A', activity: { state: 'running' } });
  const topology = new Map<string, SessionTopologyInfo>([
    [
      's-lead',
      {
        groupId: 'm-1',
        groupTitle: 'Platform Upgrade',
        role: 'lead',
        groupSummary: 'Coordinate generic capability rollout',
      },
    ],
    [
      's-child',
      {
        groupId: 'm-1',
        groupTitle: 'Platform Upgrade',
        role: 'managed_child',
        parentSessionId: 's-lead',
        delegationStatus: 'reviewing',
        goalSummary: 'Verify desktop and mobile screenshots',
      },
    ],
  ]);

  const built = buildWorldBuildings({
    sessions: [lead, child],
    topology,
    attentionItems: [],
    savedLayouts: [],
    queueCounts: new Map(),
    nowMs: Date.now(),
  });

  assert.equal(built.buildings.length, 1);
  assert.equal(built.buildings[0]?.groupSummary, 'Coordinate generic capability rollout');
  const childWorker = built.buildings[0]?.workers.find((w) => w.sessionId === 's-child');
  assert.equal(childWorker?.parentSessionId, 's-lead');
  assert.equal(childWorker?.delegationStatus, 'reviewing');
  assert.equal(childWorker?.goalSummary, 'Verify desktop and mobile screenshots');
});

test('WorldEngine aggregates generic capability projections and guards read cursor timestamps against clock skew', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-world-caps-'));
  const store = new WorldStore(dir);
  const futureCompletedAt = new Date(Date.now() + 60_000).toISOString();
  const recordedMarks: Array<{ ids: readonly string[]; readAt?: string }> = [];

  const session = makeSession({
    id: 's-future-1',
    title: 'Lead With Future Clock',
    updatedAt: futureCompletedAt,
    lastCompletedAt: futureCompletedAt,
  });

  const host = {
    stateDir: dir,
    listSessions: async () => ({ sessions: [session], total: 1 }),
    listSessionsForRequest: async () => ({ sessions: [session], total: 1 }),
    listDevices: async () => [],
    getRequestPrincipal: () => undefined,
    readSessionTopologyOverview: async () => ({
      available: true,
      hasProvider: true,
      providerCount: 1,
      items: new Map<string, SessionTopologyInfo>([
        [
          's-future-1',
          {
            groupId: 'g-cap',
            groupTitle: 'Capability Hub',
            role: 'lead',
            groupSummary: 'End-to-end projection verification',
          },
        ],
      ]),
    }),
    readCapabilityOverview: async () => ({
      capabilities: {
        topology: { available: true, hasProvider: true, providerCount: 1 },
        schedules: { available: true, hasProvider: true, providerCount: 1 },
        channels: { available: false, hasProvider: false, providerCount: 0 },
        usage: { available: true, hasProvider: true, providerCount: 1 },
        summaries: { available: true, hasProvider: true, providerCount: 1 },
      },
      extensions: [
        { id: 'world', name: 'Pier World', providedCapabilities: [], hasWebView: true },
        { id: 'ext-sched', name: 'Scheduler', providedCapabilities: ['schedules'] },
        { id: 'ext-notes', name: 'Notes Companion', providedCapabilities: [], hasWebView: true },
      ],
    }),
    readScheduleOverview: async () => ({
      available: true,
      hasProvider: true,
      providerCount: 1,
      items: [
        {
          id: 'job-1',
          name: 'Hourly Digest',
          scheduleExpr: '0 * * * *',
          enabled: true,
          status: 'idle',
          targetSessionId: 's-future-1',
        },
      ],
    }),
    readUsageOverview: async () => ({
      available: true,
      hasProvider: true,
      providerCount: 1,
      today: {
        totalTokens: 420_000,
        inputTokens: 250_000,
        outputTokens: 170_000,
        activeSessions: 1,
        completedTurns: 6,
      },
      trailing7dTokens: 1_900_000,
      byAgent: [{ agent: 'codex', totalTokens: 420_000, turns: 6 }],
    }),
    readExtensionSummaries: async () => ({
      available: true,
      hasProvider: true,
      providerCount: 1,
      items: [
        {
          id: 'sum-1',
          pluginId: 'ext-summary-only',
          title: 'Health Monitor',
          status: 'active',
          metricLabel: 'Uptime',
          metricValue: '99.9%',
        },
      ],
    }),
    readSessionReadCursors: async () => ({}),
    markSessionsRead: async (
      ids: readonly string[],
      opts?: { principalId?: string; readAt?: string },
    ) => {
      recordedMarks.push({ ids, readAt: opts?.readAt });
      return {};
    },
  } as unknown as PierPluginServerHost;

  try {
    const engine = new WorldEngine(store, host, { snapshotCacheMs: 200 });
    const snap = await engine.buildSnapshot();
    assert.equal(snap.capabilities?.schedulesStatus, 'active');
    assert.equal(snap.capabilities?.channelsStatus, 'no_provider');
    assert.equal(snap.capabilities?.usageStatus, 'active');
    assert.equal(snap.capabilities?.comingSoonExtensionsCount, 1);
    assert.equal(snap.capabilityData?.schedules.items.length, 1);
    assert.equal(snap.capabilityData?.usage.today?.totalTokens, 420_000);
    assert.equal(snap.capabilityData?.summaries.length, 1);
    assert.equal(snap.buildings[0]?.groupSummary, 'End-to-end projection verification');

    // Marking read must use at least the session's future lastCompletedAt timestamp
    await engine.markSessionsRead(undefined, ['s-future-1']);
    assert.equal(recordedMarks.length, 1);
    assert.ok(recordedMarks[0]?.readAt);
    assert.ok(Date.parse(recordedMarks[0]!.readAt!) >= Date.parse(futureCompletedAt));
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
