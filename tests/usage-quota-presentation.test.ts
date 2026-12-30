import assert from 'node:assert/strict';
import test from 'node:test';
import type { QuotaView, RuntimeQuotaSnapshot } from '../packages/core/src/index.ts';
import type { QuotaDeviceView } from '../plugins/usage/src/quota-model.ts';
import {
  countDeviceAttentionViews,
  presentationTier,
  resolveDefaultQuotaDevice,
  resolveExtraUsageSummary,
  resolvePlanLabel,
  resolveQuotaPresentation,
} from '../plugins/usage/src/ui/quota-presentation.ts';
import { quotaCardTier, quotaPlanBadge } from '../plugins/usage/src/ui/quota-display.ts';

const NOW = Date.parse('2026-12-30T12:00:00.000Z');

function makeTarget(agent = 'codex', deviceId = 'dev-1', scope = 'scope-1', gen = 'gen-1') {
  return {
    deviceId,
    sourceBindingId: `runtime.${agent}.binding1`,
    owner: { kind: 'runtime' as const, agent },
    quotaScopeId: scope,
    accountGeneration: gen,
  };
}

function makeSnapshot(overrides: Partial<RuntimeQuotaSnapshot> = {}): RuntimeQuotaSnapshot {
  const target = overrides.target ?? makeTarget();
  return {
    version: 1,
    target,
    label: 'Codex',
    observedAt: '2026-12-30T11:55:00.000Z',
    completeness: 'complete',
    windows: [
      {
        id: 'w-5h',
        label: '5h window',
        modelMatch: { kind: 'all' },
        metric: { kind: 'percent', usedPercent: 1, remainingPercent: 99 },
        observedAt: '2026-12-30T11:55:00.000Z',
        resetsAt: '2026-12-30T16:00:00.000Z',
        source: 'active',
      },
    ],
    ...overrides,
  };
}

function makeView(overrides: Partial<QuotaView> = {}): QuotaView {
  return {
    target: makeTarget(),
    current: { kind: 'available', snapshot: makeSnapshot() },
    freshness: 'fresh',
    connectivity: 'online',
    capabilities: { active: 'supported', passive: false },
    ...overrides,
  };
}

test('available view resolves to current presentation with no attention conflict', () => {
  const snapshot = makeSnapshot({ plan: { id: 'pro', label: 'Pro' } });
  const view = makeView({ current: { kind: 'available', snapshot } });
  const pres = resolveQuotaPresentation(view, NOW, 'zh');

  assert.equal(pres.kind, 'current');
  assert.equal(pres.snapshot, snapshot);
  assert.equal(pres.freshness, 'fresh');
  assert.equal(pres.planLabel, 'Pro');
  assert.equal(pres.canExposeHistory, false);
  assert.equal(presentationTier(view), 'quota');
  assert.equal(quotaCardTier(view), 'quota');
  assert.equal(quotaPlanBadge(view), 'Pro');
});

test('scope-unverified with historical lastSnapshot never promotes snapshot to current or diagnostics', () => {
  const historical = makeSnapshot({ plan: { id: 'pro', label: 'Pro' } });
  const view = makeView({
    current: { kind: 'unavailable', reason: 'scope-unverified' },
    lastSnapshot: historical,
    freshness: 'stale',
  });
  const pres = resolveQuotaPresentation(view, NOW, 'zh');

  assert.equal(pres.kind, 'attention');
  assert.equal(pres.canExposeHistory, false);
  assert.equal(pres.historySnapshot, undefined);
  assert.equal(presentationTier(view), 'attention');
  assert.equal(quotaCardTier(view), 'attention');
  assert.equal(quotaPlanBadge(view), undefined);
});

test('failed read with verified lastSnapshot stays in attention tier but permits controlled history inspection', () => {
  const historical = makeSnapshot();
  const view = makeView({
    current: { kind: 'failed', code: 'timeout' },
    lastSnapshot: historical,
    freshness: 'stale',
  });
  const pres = resolveQuotaPresentation(view, NOW, 'zh');

  assert.equal(pres.kind, 'attention');
  assert.equal(pres.canExposeHistory, true);
  assert.equal(pres.historySnapshot, historical);
  assert.equal(presentationTier(view), 'attention');
});

test('not-observed routes to attention when active reads are supported and quiet otherwise', () => {
  const activeSupported = makeView({
    current: { kind: 'unavailable', reason: 'not-observed' },
    capabilities: { active: 'supported', passive: false },
  });
  const activeUnsupported = makeView({
    current: { kind: 'unavailable', reason: 'not-observed' },
    capabilities: { active: 'unsupported', passive: false },
  });
  const noCapabilities = makeView({
    current: { kind: 'unavailable', reason: 'not-observed' },
    capabilities: undefined,
  });

  assert.equal(resolveQuotaPresentation(activeSupported, NOW, 'zh').kind, 'attention');
  assert.equal(resolveQuotaPresentation(activeUnsupported, NOW, 'zh').kind, 'quiet');
  assert.equal(resolveQuotaPresentation(noCapabilities, NOW, 'zh').kind, 'quiet');
});

test('unsupported and not-subscription always resolve to quiet presentation', () => {
  const unsupported = makeView({
    current: { kind: 'unavailable', reason: 'unsupported' },
    lastSnapshot: makeSnapshot(),
  });
  const notSub = makeView({
    current: { kind: 'unavailable', reason: 'not-subscription' },
    lastSnapshot: makeSnapshot(),
  });

  assert.equal(resolveQuotaPresentation(unsupported, NOW, 'zh').kind, 'quiet');
  assert.equal(resolveQuotaPresentation(notSub, NOW, 'zh').kind, 'quiet');
});

test('extraUsage presentation hides disabled state, flags zero balance, and deduplicates matching plan unit', () => {
  assert.equal(
    resolveExtraUsageSummary(
      {
        enabled: false,
        metric: { kind: 'amount', remaining: '0', unit: 'credits' },
      },
      'zh',
    ),
    undefined,
  );

  const zeroEnabled = resolveExtraUsageSummary(
    {
      enabled: true,
      metric: { kind: 'amount', remaining: '0', unit: 'credits' },
    },
    'zh',
  );
  assert.ok(zeroEnabled);
  assert.equal(zeroEnabled.depleted, true);
  assert.match(zeroEnabled.label, /0/);
  assert.match(zeroEnabled.label, /已耗尽/);

  const positiveEnabled = resolveExtraUsageSummary(
    {
      enabled: true,
      metric: { kind: 'amount', remaining: '12.5', unit: 'credits' },
    },
    'en',
  );
  assert.ok(positiveEnabled);
  assert.equal(positiveEnabled.depleted, false);
  assert.match(positiveEnabled.label, /12\.5/);

  const snapWithStructurallyMatchingPlan = makeSnapshot({
    plan: { id: 'credits', label: 'Credits' },
    extraUsage: {
      enabled: true,
      metric: { kind: 'amount', remaining: '12.5', unit: 'credits' },
    },
  });
  assert.equal(resolvePlanLabel(snapWithStructurallyMatchingPlan, positiveEnabled), undefined);

  const snapWithRealPlan = makeSnapshot({
    plan: { id: 'pro', label: 'Pro' },
    extraUsage: {
      enabled: true,
      metric: { kind: 'amount', remaining: '12.5', unit: 'credits' },
    },
  });
  assert.equal(resolvePlanLabel(snapWithRealPlan, positiveEnabled), 'Pro');
});

test('resolveDefaultQuotaDevice prefers trusted localDeviceId then first device with current quota', () => {
  const devices: QuotaDeviceView[] = [
    {
      deviceId: 'dev-empty',
      deviceName: 'local-sounding-name',
      online: true,
      status: 'ready',
      views: [makeView({ current: { kind: 'unavailable', reason: 'unsupported' } })],
    },
    {
      deviceId: 'dev-with-quota',
      deviceName: 'Remote GPU',
      online: true,
      status: 'ready',
      views: [makeView()],
    },
    {
      deviceId: 'dev-local',
      deviceName: 'Workstation',
      online: true,
      status: 'ready',
      views: [
        makeView({ current: { kind: 'unavailable', reason: 'scope-unverified' } }),
        makeView({ current: { kind: 'failed', code: 'timeout' } }),
      ],
    },
  ];

  // Explicit trusted localDeviceId wins regardless of view order or device names
  assert.equal(resolveDefaultQuotaDevice(devices, 'dev-local'), 'dev-local');
  // Without localDeviceId, never guesses from "local-sounding-name"; picks first device with available quota
  assert.equal(resolveDefaultQuotaDevice(devices), 'dev-with-quota');
  // Attention count reflects actionable views
  assert.equal(countDeviceAttentionViews(devices[2]!), 2);
  assert.equal(countDeviceAttentionViews(devices[0]!), 0);
});
