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

test('P0-1 & P0-4: hard budget filters winner to verified_ok only, detects missing weekly window, and avoids plugin paths', () => {
  const chPreferred = makeChannel('runtime-a', [makeModel({ id: 'model-alpha', isDefault: true })]);
  const chHealthy = makeChannel('runtime-b', [makeModel({ id: 'model-beta', isDefault: true })]);

  // High-preference runtime-a has unverified/unknown quota; runtime-b has fresh healthy quota (60% 7d).
  // Under hard budget constraint, ONLY verified_ok candidate (runtime-b) is eligible to win!
  const mixed = evaluateRoutingDecision({
    operation: 'create',
    role: 'work',
    budget: { weeklyReservePercent: 20 },
    workspacePreferences: [
      makeRule({ action: 'prefer', agent: 'runtime-a', model: 'model-alpha' }),
    ],
    channels: [chPreferred, chHealthy],
    quotaDevice: {
      deviceId: 'device-a',
      status: 'ready',
      views: [makeQuotaView({ agent: 'runtime-b', shortRemaining: 90, weeklyRemaining: 60 })],
    },
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });
  assert.equal(mixed.status, 'recommended');
  assert.equal(mixed.agent, 'runtime-b');
  assert.equal(mixed.quota.state, 'fresh');

  // Candidate with fresh 5h window ONLY (missing 7d weekly window) under weeklyReservePercent:
  // MUST be classified as missing_observation -> needs_observation (never treated as belowWeeklyReserve=false)!
  const missingWeekly = evaluateRoutingDecision({
    operation: 'create',
    role: 'work',
    budget: { weeklyReservePercent: 20 },
    channels: [chPreferred],
    quotaDevice: {
      deviceId: 'device-a',
      status: 'ready',
      views: [makeQuotaView({ agent: 'runtime-a', shortRemaining: 95 })],
    },
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });
  assert.equal(missingWeekly.status, 'needs_observation');
  assert.equal(missingWeekly.observationNeeded, true);
  assert.ok(missingWeekly.reasons.includes('quota_weekly_window_missing'));
  // P0-4: core must never hardcode concrete plugin HTTP/CLI paths
  assert.doesNotMatch(missingWeekly.observationHint ?? '', /\/api\/plugins\/|pier quota/i);
});

test('P0-2: workspace > scoped > policy-pack > builtin precedence & require/forbid conflict matrix', () => {
  const ch = makeChannel('runtime-a', [
    makeModel({ id: 'model-alpha', isDefault: true }),
    makeModel({ id: 'model-beta' }),
    makeModel({ id: 'model-gamma' }),
  ]);

  // 1. workspace prefer beats scoped prefer
  const preferConflict = evaluateRoutingDecision({
    operation: 'create',
    role: 'work',
    channels: [ch],
    workspacePreferences: [
      makeRule({ id: 'ws-p', scope: 'workspace', action: 'prefer', model: 'model-beta' }),
    ],
    scopedPreferences: [
      makeRule({
        id: 'sc-p',
        scope: 'group',
        scopeId: 'g-1',
        action: 'prefer',
        model: 'model-gamma',
      }),
    ],
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });
  assert.equal(preferConflict.status, 'recommended');
  assert.equal(preferConflict.settings?.model, 'model-beta');

  // 2. workspace require wins over mutually exclusive scoped require (does NOT empty all candidates)
  const requireConflict = evaluateRoutingDecision({
    operation: 'create',
    role: 'work',
    channels: [ch],
    workspacePreferences: [
      makeRule({ id: 'ws-r', scope: 'workspace', action: 'require', model: 'model-beta' }),
    ],
    scopedPreferences: [
      makeRule({
        id: 'sc-r',
        scope: 'group',
        scopeId: 'g-1',
        action: 'require',
        model: 'model-gamma',
      }),
    ],
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });
  assert.equal(requireConflict.status, 'recommended');
  assert.equal(requireConflict.settings?.model, 'model-beta');

  // 3. scoped forbid still globally blocks even if workspace prefers that model
  const scopedForbid = evaluateRoutingDecision({
    operation: 'create',
    role: 'work',
    channels: [ch],
    workspacePreferences: [
      makeRule({ id: 'ws-r', scope: 'workspace', action: 'require', model: 'model-beta' }),
    ],
    scopedPreferences: [
      makeRule({
        id: 'sc-f',
        scope: 'group',
        scopeId: 'g-1',
        action: 'forbid',
        model: 'model-beta',
      }),
    ],
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });
  assert.equal(scopedForbid.status, 'blocked');
  assert.equal(scopedForbid.reasons[0], 'route_forbidden');
});

test('P1-1: quota matching uses sourceBindingId and marks multi-profile ambiguity cleanly', () => {
  const v1 = makeQuotaView({ agent: 'runtime-a', shortRemaining: 90, weeklyRemaining: 80 });
  v1.target.sourceBindingId = 'runtime-a.111111111111111111111111';
  const v2 = makeQuotaView({ agent: 'runtime-a', shortRemaining: 90, weeklyRemaining: 10 });
  v2.target.sourceBindingId = 'runtime-a.222222222222222222222222';
  const quotaDevice: RoutingQuotaDeviceSnapshot = {
    deviceId: 'device-a',
    status: 'ready',
    views: [v1, v2],
  };

  // Without sourceBindingId -> ambiguous (never blindly grabs v1!)
  const ambiguous = evaluateRoutingDecision({
    operation: 'create',
    role: 'work',
    channels: [makeChannel('runtime-a', [makeModel({ id: 'model-alpha', isDefault: true })])],
    quotaDevice,
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });
  assert.equal(ambiguous.quota.state, 'ambiguous');

  // With exact sourceBindingId -> binds cleanly to v2 (10% weekly)
  const exactChannel: RoutingCatalogChannel = {
    ...makeChannel('runtime-a', [makeModel({ id: 'model-alpha', isDefault: true })]),
    sourceBindingId: 'runtime-a.222222222222222222222222',
  };
  const exact = evaluateRoutingDecision({
    operation: 'create',
    role: 'work',
    channels: [exactChannel],
    quotaDevice,
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });
  assert.equal(exact.quota.state, 'fresh');
  assert.equal(exact.quota.weeklyRemainingPercent, 10);
});

test('P1-2, P1-3, P1-4, capEffort, and xhigh-only auto avoidance', () => {
  const limitedModel = makeModel({
    id: 'model-limited',
    isDefault: true,
    efforts: [
      { id: 'low', description: 'Low' },
      { id: 'medium', description: 'Medium' },
    ],
  });
  const fullModel = makeModel({
    id: 'model-full',
    efforts: [
      { id: 'low', description: 'Low' },
      { id: 'medium', description: 'Medium' },
      { id: 'high', description: 'High' },
    ],
  });

  // P1-2: require effort='high' disqualifies model-limited and selects model-full at high
  const reqHigh = evaluateRoutingDecision({
    operation: 'create',
    role: 'work',
    channels: [makeChannel('runtime-a', [limitedModel, fullModel])],
    workspacePreferences: [makeRule({ action: 'require', effort: 'high' })],
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });
  assert.equal(reqHigh.status, 'recommended');
  assert.equal(reqHigh.settings?.model, 'model-full');
  assert.equal(reqHigh.settings?.effort, 'high');

  // P1-3: prefer (model-full, effort='high') boosts BOTH model ranking and effort
  const preferPair = evaluateRoutingDecision({
    operation: 'create',
    role: 'work',
    channels: [makeChannel('runtime-a', [limitedModel, fullModel])],
    workspacePreferences: [makeRule({ action: 'prefer', model: 'model-full', effort: 'high' })],
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });
  assert.equal(preferPair.status, 'recommended');
  assert.equal(preferPair.settings?.model, 'model-full');
  assert.equal(preferPair.settings?.effort, 'high');

  // capEffort caps high-risk review from high down to medium
  const capped = evaluateRoutingDecision({
    operation: 'create',
    role: 'review',
    risk: 'high',
    channels: [makeChannel('runtime-a', [fullModel])],
    workspacePreferences: [makeRule({ action: 'capEffort', effort: 'medium' })],
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });
  assert.equal(capped.status, 'recommended');
  assert.equal(capped.settings?.effort, 'medium');

  // P1-4: isDefaultGateway breaks tie cleanly over non-default provider
  const nativeCh = makeChannel('runtime-a', [makeModel({ id: 'model-alpha', isDefault: true })], {
    provider: 'native',
  });
  const gwCh: RoutingCatalogChannel = {
    ...makeChannel('runtime-a', [makeModel({ id: 'model-alpha', isDefault: true })], {
      provider: 'gw-default',
    }),
    isDefaultGateway: true,
  };
  const gwWin = evaluateRoutingDecision({
    operation: 'create',
    role: 'work',
    channels: [nativeCh, gwCh],
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });
  assert.equal(gwWin.settings?.provider, 'gw-default');

  // Model with ONLY xhigh effort is never auto-selected without explicit effort
  const xhighOnly = makeModel({
    id: 'model-xhigh-only',
    efforts: [{ id: 'xhigh', description: 'Extra high' }],
  });
  const blockedAutoXhigh = evaluateRoutingDecision({
    operation: 'create',
    role: 'work',
    channels: [makeChannel('runtime-a', [xhighOnly])],
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });
  assert.equal(blockedAutoXhigh.status, 'blocked');
  assert.equal(blockedAutoXhigh.reasons[0], 'no_standard_effort');
});

test('R2 P0-2: same-layer conflicting require effort fails explicitly & workspace capEffort beats matter require effort', () => {
  const ch = makeChannel('runtime-a', [
    makeModel({ id: 'model-alpha', isDefault: true }),
    makeModel({ id: 'model-beta' }),
  ]);

  // 1. Same-layer (workspace) conflicting require effort -> explicit requirement_conflict
  const wsConflict = evaluateRoutingDecision({
    operation: 'create',
    role: 'work',
    channels: [ch],
    workspacePreferences: [
      makeRule({ id: 'ws-r1', scope: 'workspace', action: 'require', effort: 'low' }),
      makeRule({ id: 'ws-r2', scope: 'workspace', action: 'require', effort: 'high' }),
    ],
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });
  assert.equal(wsConflict.status, 'blocked');
  assert.equal(wsConflict.reasons[0], 'requirement_conflict');
  assert.match(wsConflict.blockedReason ?? '', /low.*high|high.*low/i);

  // 2. Same-layer (scoped) conflicting require effort with no workspace override -> explicit requirement_conflict
  const scopedConflict = evaluateRoutingDecision({
    operation: 'create',
    role: 'work',
    channels: [ch],
    scopedPreferences: [
      makeRule({ id: 'sc-r1', scope: 'group', scopeId: 'g-1', action: 'require', effort: 'low' }),
      makeRule({ id: 'sc-r2', scope: 'group', scopeId: 'g-1', action: 'require', effort: 'high' }),
    ],
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });
  assert.equal(scopedConflict.status, 'blocked');
  assert.equal(scopedConflict.reasons[0], 'requirement_conflict');

  // 3. Cross-layer: workspace capEffort='medium' supersedes conflicting matter require effort='high'
  const capBeatsMatterRequire = evaluateRoutingDecision({
    operation: 'create',
    role: 'work',
    channels: [ch],
    workspacePreferences: [
      makeRule({ id: 'ws-cap', scope: 'workspace', action: 'capEffort', effort: 'medium' }),
    ],
    scopedPreferences: [
      makeRule({
        id: 'sc-req-high',
        scope: 'group',
        scopeId: 'g-1',
        action: 'require',
        effort: 'high',
      }),
    ],
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });
  assert.equal(capBeatsMatterRequire.status, 'recommended');
  assert.equal(capBeatsMatterRequire.settings?.effort, 'medium');
  assert.ok(capBeatsMatterRequire.reasons.includes('scoped_constraint_overridden'));
});

test('R2 P1-2: require effort enforces allowLongRun gate for non-standard effort kinds', () => {
  const modelWithLongRun = makeModel({
    id: 'model-alpha',
    isDefault: true,
    efforts: [
      { id: 'medium', description: 'Medium' },
      { id: 'auto-runner', description: 'Auto delegate' },
    ],
    effortKinds: {
      medium: 'standard',
      'auto-runner': 'auto-delegate',
    },
  });
  const ch = makeChannel('runtime-a', [modelWithLongRun]);

  // allowLongRun defaults to false -> requiring auto-delegate effort is blocked
  const blockedLongRun = evaluateRoutingDecision({
    operation: 'create',
    role: 'work',
    channels: [ch],
    workspacePreferences: [makeRule({ id: 'ws-lr', action: 'require', effort: 'auto-runner' })],
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });
  assert.equal(blockedLongRun.status, 'blocked');
  assert.equal(blockedLongRun.reasons[0], 'requirement_not_met');

  // allowLongRun=true -> requiring auto-delegate effort succeeds
  const allowedLongRun = evaluateRoutingDecision({
    operation: 'create',
    role: 'work',
    budget: { allowLongRun: true },
    channels: [ch],
    workspacePreferences: [makeRule({ id: 'ws-lr', action: 'require', effort: 'auto-runner' })],
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });
  assert.equal(allowedLongRun.status, 'recommended');
  assert.equal(allowedLongRun.settings?.effort, 'auto-runner');
});

test('R2 P1-3: prefer(model, effort) only awards ranking bonus when final resolved effort matches', () => {
  const alphaDefault = makeModel({ id: 'model-alpha', isDefault: true });
  const beta = makeModel({ id: 'model-beta', isDefault: false });
  const ch = makeChannel('runtime-a', [alphaDefault, beta]);
  const preferBetaHigh = makeRule({
    id: 'pref-beta-high',
    action: 'prefer',
    model: 'model-beta',
    effort: 'high',
  });

  // Without explicit effort override, prefer(model-beta, high) selects model-beta + high with preference_matched
  const autoDecision = evaluateRoutingDecision({
    operation: 'create',
    role: 'work',
    channels: [ch],
    workspacePreferences: [preferBetaHigh],
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });
  assert.equal(autoDecision.status, 'recommended');
  assert.equal(autoDecision.settings?.model, 'model-beta');
  assert.equal(autoDecision.settings?.effort, 'high');
  assert.ok(autoDecision.reasons.includes('preference_matched'));

  // When caller explicitly requests effort='low', prefer(model-beta, high) must NOT boost model-beta
  const overriddenDecision = evaluateRoutingDecision({
    operation: 'create',
    role: 'work',
    explicit: { effort: 'low' },
    channels: [ch],
    workspacePreferences: [preferBetaHigh],
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });
  assert.equal(overriddenDecision.status, 'recommended');
  assert.equal(overriddenDecision.settings?.model, 'model-alpha');
  assert.equal(overriddenDecision.settings?.effort, 'low');
  assert.ok(!overriddenDecision.reasons.includes('preference_matched'));
});

test('R3 P0-1: unrelated workspace rule never silences scoped same-layer conflict; cross-layer overrides only conflicting dimension', () => {
  const ch = makeChannel('runtime-a', [
    makeModel({
      id: 'model-alpha',
      isDefault: true,
      efforts: [
        { id: 'low', description: 'Low' },
        { id: 'medium', description: 'Medium' },
        { id: 'high', description: 'High' },
        { id: 'auto-runner', description: 'Auto delegate' },
      ],
      effortKinds: {
        low: 'standard',
        medium: 'standard',
        high: 'standard',
        'auto-runner': 'auto-delegate',
      },
    }),
    makeModel({ id: 'model-beta', isDefault: false }),
  ]);

  // 1. workspace require agent=runtime-a + matter require effort=low & high -> MUST fail with requirement_conflict
  const unrelatedWsVsSelfConflict = evaluateRoutingDecision({
    operation: 'create',
    role: 'work',
    channels: [ch],
    workspacePreferences: [
      makeRule({ id: 'ws-agent', scope: 'workspace', action: 'require', agent: 'runtime-a' }),
    ],
    scopedPreferences: [
      makeRule({ id: 'sc-low', scope: 'group', scopeId: 'g-1', action: 'require', effort: 'low' }),
      makeRule({
        id: 'sc-high',
        scope: 'group',
        scopeId: 'g-1',
        action: 'require',
        effort: 'high',
      }),
    ],
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });
  assert.equal(unrelatedWsVsSelfConflict.status, 'blocked');
  assert.equal(unrelatedWsVsSelfConflict.reasons[0], 'requirement_conflict');

  // 2. workspace capEffort=medium + matter require effort=high + matter require model=model-beta:
  //    workspace overrides ONLY the conflicting effort dimension while preserving compatible model-beta!
  const perDimensionOverride = evaluateRoutingDecision({
    operation: 'create',
    role: 'work',
    channels: [ch],
    workspacePreferences: [
      makeRule({ id: 'ws-cap', scope: 'workspace', action: 'capEffort', effort: 'medium' }),
    ],
    scopedPreferences: [
      makeRule({
        id: 'sc-high',
        scope: 'group',
        scopeId: 'g-1',
        action: 'require',
        effort: 'high',
      }),
      makeRule({
        id: 'sc-beta',
        scope: 'group',
        scopeId: 'g-1',
        action: 'require',
        model: 'model-beta',
      }),
    ],
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });
  assert.equal(perDimensionOverride.status, 'recommended');
  assert.equal(perDimensionOverride.settings?.model, 'model-beta');
  assert.equal(perDimensionOverride.settings?.effort, 'medium');
  assert.ok(perDimensionOverride.reasons.includes('scoped_constraint_overridden'));

  // 3. workspace require agent=runtime-a + matter require auto-runner (allowLongRun=false):
  //    unrelated workspace agent rule must NOT swallow the scoped allowLongRun failure.
  const unrelatedWsVsLongRun = evaluateRoutingDecision({
    operation: 'create',
    role: 'work',
    channels: [ch],
    workspacePreferences: [
      makeRule({ id: 'ws-agent', scope: 'workspace', action: 'require', agent: 'runtime-a' }),
    ],
    scopedPreferences: [
      makeRule({
        id: 'sc-lr',
        scope: 'group',
        scopeId: 'g-1',
        action: 'require',
        effort: 'auto-runner',
      }),
    ],
    revisions: baseRevisions,
    nowMs: NOW_MS,
  });
  assert.equal(unrelatedWsVsLongRun.status, 'blocked');
  assert.equal(unrelatedWsVsLongRun.reasons[0], 'requirement_not_met');
});
