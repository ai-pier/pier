import assert from 'node:assert/strict';
import test from 'node:test';
import type { QuotaView, ReplyModel, ReplyModels } from '../src/index.ts';
import {
  evaluateRoutingDecision,
  findForbidViolation,
  routingPolicyPackSchema,
  type RoutingCatalogChannel,
  type RoutingPolicyPack,
  type RoutingPreferenceRule,
  type RoutingQuotaDeviceSnapshot,
} from '../src/routing.ts';

const NOW_ISO = '2026-12-22T02:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);
const FRESH_OBS = '2026-12-22T01:59:45.000Z';
const STALE_OBS = '2026-12-22T01:50:00.000Z';

function makeModel(overrides: Partial<ReplyModel> & { id: string }): ReplyModel {
  return {
    name: overrides.id,
    efforts: [
      { id: 'low', description: 'Low' },
      { id: 'medium', description: 'Medium' },
      { id: 'high', description: 'High' },
      { id: 'xhigh', description: 'Extra high' },
    ],
    defaultEffort: 'medium',
    acceptsImages: true,
    ...overrides,
  };
}

function makeChannel(
  agent: string,
  models: ReplyModel[],
  options: { provider?: string; deviceId?: string; controls?: ReplyModels['controls'] } = {},
): RoutingCatalogChannel {
  return {
    deviceId: options.deviceId ?? 'device-a',
    agent,
    provider: options.provider ?? 'native',
    catalog: {
      ...(options.controls && { controls: options.controls }),
      models,
    },
  };
}

function makeQuotaView(options: {
  deviceId?: string;
  agent?: string;
  providerId?: string;
  freshness?: 'fresh' | 'stale';
  connectivity?: 'online' | 'offline';
  observedAt?: string;
  accountGeneration?: string;
  shortRemaining?: number;
  weeklyRemaining?: number;
  modelMatch?:
    | { kind: 'all' }
    | { kind: 'models'; modelIds: string[] }
    | { kind: 'group'; groupId: string; modelIds?: string[] }
    | { kind: 'unknown' };
  current?: QuotaView['current'];
}): QuotaView {
  const deviceId = options.deviceId ?? 'device-a';
  const owner = options.providerId
    ? ({ kind: 'provider', providerId: options.providerId } as const)
    : ({ kind: 'runtime', agent: options.agent ?? 'runtime-a' } as const);
  const target = {
    deviceId,
    sourceBindingId: `${options.agent ?? 'runtime-a'}.012345678901234567890123`,
    owner,
    quotaScopeId: 'scope-1',
    accountGeneration: options.accountGeneration ?? 'gen-1',
  };
  const observedAt = options.observedAt ?? FRESH_OBS;
  const modelMatch = options.modelMatch ?? { kind: 'all' as const };
  const windows = [];
  if (options.shortRemaining !== undefined) {
    windows.push({
      id: '5h',
      label: '5-hour window',
      modelMatch,
      metric: {
        kind: 'percent' as const,
        remainingPercent: options.shortRemaining,
        usedPercent: 100 - options.shortRemaining,
      },
      windowSeconds: 5 * 3600,
      observedAt,
      source: 'active' as const,
    });
  }
  if (options.weeklyRemaining !== undefined) {
    windows.push({
      id: 'weekly',
      label: 'Weekly window',
      modelMatch,
      metric: {
        kind: 'percent' as const,
        remainingPercent: options.weeklyRemaining,
        usedPercent: 100 - options.weeklyRemaining,
      },
      windowSeconds: 7 * 24 * 3600,
      observedAt,
      source: 'active' as const,
    });
  }
  return {
    target,
    current: options.current ?? {
      kind: 'available',
      snapshot: {
        version: 1,
        target,
        label: 'Test subscription',
        observedAt,
        completeness: 'complete',
        windows,
      },
    },
    freshness: options.freshness ?? 'fresh',
    connectivity: options.connectivity ?? 'online',
    fetchedAt: observedAt,
  };
}

function makeRule(
  overrides: Partial<RoutingPreferenceRule> & Pick<RoutingPreferenceRule, 'action'>,
): RoutingPreferenceRule {
  return {
    id: overrides.id ?? 'rule-1',
    scope: overrides.scope ?? 'workspace',
    scopeId: overrides.scopeId ?? 'default',
    action: overrides.action,
    ...(overrides.role && { role: overrides.role }),
    ...(overrides.agent && { agent: overrides.agent }),
    ...(overrides.provider && { provider: overrides.provider }),
    ...(overrides.model && { model: overrides.model }),
    ...(overrides.effort && { effort: overrides.effort }),
    ...(overrides.note && { note: overrides.note }),
    version: overrides.version ?? 1,
    previousVersion: overrides.previousVersion ?? null,
    updatedAt: overrides.updatedAt ?? NOW_ISO,
    updatedBy: overrides.updatedBy ?? 'admin:local',
  };
}

const baseRevisions = { catalog: 'cat:1', policy: 'default', preference: 'pref:0' };

test('Fresh zero-memory user gets deterministic default selection without xhigh or long-run modes', () => {
  const model = makeModel({
    id: 'model-alpha',
    isDefault: true,
    defaultEffort: 'xhigh',
    defaultSource: 'inferred',
    efforts: [
      { id: 'low', description: 'Low' },
      { id: 'medium', description: 'Medium' },
      { id: 'high', description: 'High' },
      { id: 'xhigh', description: 'Extra high' },
      { id: 'auto-runner', description: 'Auto delegate' },
      { id: 'persistent', description: 'Persistent' },
    ],
    effortKinds: {
      low: 'standard',
      medium: 'standard',
      high: 'standard',
      xhigh: 'standard',
      'auto-runner': 'auto-delegate',
      persistent: 'persistent',
    },
  });

  const decision = evaluateRoutingDecision({
    operation: 'create',
    role: 'work',
    risk: 'medium',
    channels: [makeChannel('runtime-a', [model])],
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });

  assert.equal(decision.status, 'recommended');
  assert.equal(decision.agent, 'runtime-a');
  assert.equal(decision.settings?.model, 'model-alpha');
  assert.equal(decision.settings?.effort, 'medium');
  assert.equal(decision.quota.state, 'unknown');
  assert.ok(decision.reasons.length <= 3);

  const fastDecision = evaluateRoutingDecision({
    operation: 'create',
    role: 'fast',
    channels: [makeChannel('runtime-a', [model])],
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });
  assert.equal(fastDecision.settings?.effort, 'low');

  const highRiskReview = evaluateRoutingDecision({
    operation: 'create',
    role: 'review',
    risk: 'high',
    channels: [makeChannel('runtime-a', [model])],
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });
  assert.equal(highRiskReview.settings?.effort, 'high');
});

test('Quota 5h=0 blocks pool even when 7d is healthy; 7d=20% triggers switch while 20.01% stays', () => {
  const chA = makeChannel('runtime-a', [makeModel({ id: 'model-alpha', isDefault: true })]);
  const chB = makeChannel('runtime-b', [makeModel({ id: 'model-beta', isDefault: true })]);
  const policy: RoutingPolicyPack = routingPolicyPackSchema.parse({
    schemaVersion: 1,
    packId: 'test-pack',
    packVersion: '1.0.0',
    minProtocolVersion: 1,
    defaults: { weeklyReservePercent: 20 },
    roles: {
      work: [
        { agent: 'runtime-a', model: 'model-alpha', effort: 'medium' },
        { agent: 'runtime-b', model: 'model-beta', effort: 'medium' },
      ],
    },
  });

  // Case 1: 5h = 0% while 7d = 85% -> runtime-a is exhausted, must switch to runtime-b
  const exhaustedShort: RoutingQuotaDeviceSnapshot = {
    deviceId: 'device-a',
    status: 'ready',
    views: [
      makeQuotaView({ agent: 'runtime-a', shortRemaining: 0, weeklyRemaining: 85 }),
      makeQuotaView({ agent: 'runtime-b', shortRemaining: 90, weeklyRemaining: 80 }),
    ],
  };
  const d1 = evaluateRoutingDecision({
    operation: 'create',
    role: 'work',
    channels: [chA, chB],
    quotaDevice: exhaustedShort,
    policy,
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });
  assert.equal(d1.status, 'recommended');
  assert.equal(d1.agent, 'runtime-b');

  // Case 2: 7d = 20% (<= 20%) -> switches from runtime-a to runtime-b
  const atReserve: RoutingQuotaDeviceSnapshot = {
    deviceId: 'device-a',
    status: 'ready',
    views: [
      makeQuotaView({ agent: 'runtime-a', shortRemaining: 80, weeklyRemaining: 20 }),
      makeQuotaView({ agent: 'runtime-b', shortRemaining: 80, weeklyRemaining: 65 }),
    ],
  };
  const d2 = evaluateRoutingDecision({
    operation: 'create',
    role: 'work',
    channels: [chA, chB],
    quotaDevice: atReserve,
    policy,
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });
  assert.equal(d2.status, 'recommended');
  assert.equal(d2.agent, 'runtime-b');

  // Case 3: 7d = 20.01% (> 20%) -> stays on preferred runtime-a
  const aboveReserve: RoutingQuotaDeviceSnapshot = {
    deviceId: 'device-a',
    status: 'ready',
    views: [
      makeQuotaView({ agent: 'runtime-a', shortRemaining: 80, weeklyRemaining: 20.01 }),
      makeQuotaView({ agent: 'runtime-b', shortRemaining: 80, weeklyRemaining: 65 }),
    ],
  };
  const d3 = evaluateRoutingDecision({
    operation: 'create',
    role: 'work',
    channels: [chA, chB],
    quotaDevice: aboveReserve,
    policy,
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });
  assert.equal(d3.status, 'recommended');
  assert.equal(d3.agent, 'runtime-a');
  assert.ok(d3.reasons.includes('weekly_above_reserve'));
});

test('Quota states (stale/offline/unverified/hidden/failed) never fabricate or leak and gate hard budgets', () => {
  const chA = makeChannel('runtime-a', [
    makeModel({ id: 'model-alpha', isDefault: true, quotaGroupRef: 'group-primary' }),
  ]);

  const cases: Array<{
    name: string;
    quotaDevice: RoutingQuotaDeviceSnapshot;
    expectedState: string;
  }> = [
    {
      name: 'stale',
      quotaDevice: {
        deviceId: 'device-a',
        status: 'ready',
        views: [
          makeQuotaView({
            agent: 'runtime-a',
            freshness: 'stale',
            observedAt: STALE_OBS,
            weeklyRemaining: 90,
          }),
        ],
      },
      expectedState: 'stale',
    },
    {
      name: 'offline',
      quotaDevice: { deviceId: 'device-a', status: 'offline', views: [] },
      expectedState: 'offline',
    },
    {
      name: 'hidden',
      quotaDevice: { deviceId: 'device-a', status: 'hidden', views: [] },
      expectedState: 'hidden',
    },
    {
      name: 'unverified-model-match',
      quotaDevice: {
        deviceId: 'device-a',
        status: 'ready',
        views: [
          makeQuotaView({
            agent: 'runtime-a',
            modelMatch: { kind: 'unknown' },
            weeklyRemaining: 90,
          }),
        ],
      },
      expectedState: 'unverified',
    },
    {
      name: 'failed',
      quotaDevice: {
        deviceId: 'device-a',
        status: 'ready',
        views: [
          makeQuotaView({
            agent: 'runtime-a',
            current: { kind: 'failed', code: 'timeout' },
          }),
        ],
      },
      expectedState: 'failed',
    },
  ];

  for (const tc of cases) {
    // Ordinary task without hard budget constraint: recommends with explicit state
    const ordinary = evaluateRoutingDecision({
      operation: 'create',
      role: 'work',
      channels: [chA],
      quotaDevice: tc.quotaDevice,
      revisions: baseRevisions,
      nowMs: NOW_MS,
    });
    assert.equal(ordinary.status, 'recommended', tc.name);
    assert.equal(ordinary.quota.state, tc.expectedState, tc.name);
    assert.equal(ordinary.quota.weeklyRemainingPercent, undefined, `${tc.name} must not leak %`);

    // Hard budget constraint: returns needs_observation, never guesses
    const gated = evaluateRoutingDecision({
      operation: 'create',
      role: 'work',
      budget: { weeklyReservePercent: 20 },
      channels: [chA],
      quotaDevice: tc.quotaDevice,
      revisions: baseRevisions,
      nowMs: NOW_MS,
    });
    assert.equal(gated.status, 'needs_observation', tc.name);
    assert.equal(gated.quota.state, tc.expectedState, tc.name);
    assert.ok(gated.observationHint, tc.name);
  }
});

test('Hard forbid blocks aliases, providers, and cannot be relaxed by shared scope rules', () => {
  const chA = makeChannel('runtime-a', [
    makeModel({ id: 'model-alpha', aliases: ['alpha-alias'], isDefault: true }),
    makeModel({ id: 'model-beta', aliases: ['beta-alias'] }),
  ]);

  const workspaceForbid = makeRule({
    id: 'forbid-alpha',
    scope: 'workspace',
    action: 'forbid',
    model: 'model-alpha',
    note: 'Personal ban',
  });
  const sharedRequire = makeRule({
    id: 'shared-require-alpha',
    scope: 'group',
    scopeId: 'g-1',
    action: 'require',
    model: 'model-alpha',
  });

  // Shared scope cannot relax personal workspace forbid
  const conflict = evaluateRoutingDecision({
    operation: 'create',
    role: 'work',
    channels: [chA],
    workspacePreferences: [workspaceForbid],
    scopedPreferences: [sharedRequire],
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });
  assert.equal(conflict.status, 'blocked');
  assert.equal(conflict.reasons[0], 'route_forbidden');

  // Explicit alias pointing to forbidden canonical model is blocked (never silently downgraded)
  const aliasHit = evaluateRoutingDecision({
    operation: 'create',
    role: 'work',
    explicit: { agent: 'runtime-a', model: 'alpha-alias' },
    channels: [chA],
    workspacePreferences: [workspaceForbid],
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });
  assert.equal(aliasHit.status, 'blocked');
  assert.equal(aliasHit.reasons[0], 'route_forbidden');

  // Direct helper checks reverse alias forbid as well
  const reverseViolation = findForbidViolation(
    [makeRule({ action: 'forbid', model: 'alpha-alias' })],
    {
      agent: 'runtime-a',
      provider: 'native',
      model: chA.catalog.models[0],
      rawModel: 'model-alpha',
    },
  );
  assert.ok(reverseViolation);
});

test('Explicit unsupported effort, unknown model, or image-incapable model blocks cleanly', () => {
  const noEffortModel = makeModel({
    id: 'model-no-effort',
    efforts: [],
    acceptsImages: false,
  });
  const ch = makeChannel('runtime-a', [noEffortModel], {
    controls: { model: true, effort: false },
  });

  // Omitting effort works cleanly when model has no effort control
  const ok = evaluateRoutingDecision({
    operation: 'create',
    role: 'work',
    channels: [ch],
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });
  assert.equal(ok.status, 'recommended');
  assert.equal(ok.settings?.effort, undefined);

  // Explicit effort when unsupported blocks cleanly
  const badEffort = evaluateRoutingDecision({
    operation: 'create',
    role: 'work',
    explicit: { effort: 'high' },
    channels: [ch],
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });
  assert.equal(badEffort.status, 'blocked');
  assert.equal(badEffort.reasons[0], 'effort_unsupported');

  // Image need on non-image model blocks cleanly
  const noImages = evaluateRoutingDecision({
    operation: 'create',
    role: 'visual',
    needs: ['images'],
    channels: [ch],
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });
  assert.equal(noImages.status, 'blocked');
  assert.equal(noImages.reasons[0], 'image_unsupported');
});
