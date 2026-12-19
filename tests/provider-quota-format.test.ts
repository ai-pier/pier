import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  QuotaView,
  QuotaWindow,
  RuntimeQuotaSnapshot,
  SessionQuotaAttribution,
} from '../packages/core/src/index.ts';
import {
  isInitialQuotaView,
  quotaAutoEstablishable,
  quotaBottleneck,
  quotaChannelLabel,
  quotaCountdown,
  quotaFailureLabel,
  quotaMetricLabel,
  quotaResultLabel,
  quotaStatePrefixes,
  quotaStateTone,
  quotaUnavailableLabel,
  relevantQuotaWindows,
} from '../plugins/usage/src/ui/quota-format.ts';
const observedAt = '2026-12-18T00:00:00.000Z';
function window(
  id: string,
  remaining: number,
  resetsAt: string,
  modelMatch: QuotaWindow['modelMatch'] = { kind: 'all' },
): QuotaWindow {
  return {
    id,
    label: id,
    observedAt,
    source: 'active',
    resetsAt,
    modelMatch,
    metric: { kind: 'percent', remainingPercent: remaining, usedPercent: 100 - remaining },
  };
}
const snapshot: RuntimeQuotaSnapshot = {
  version: 1,
  label: 'Profile',
  observedAt,
  completeness: 'complete',
  target: {
    deviceId: 'device',
    sourceBindingId: 'source',
    quotaScopeId: 'scope',
    accountGeneration: 'generation',
    owner: { kind: 'runtime', agent: 'test-runtime' },
  },
  windows: [
    window('short', 80, '2026-12-18T05:00:00.000Z'),
    window('long', 75, '2026-12-25T00:00:00.000Z'),
    window('model', 50, '2026-12-21T00:00:00.000Z', { kind: 'models', modelIds: ['exact-model'] }),
    window('group', 30, '2026-12-22T00:00:00.000Z', { kind: 'group', groupId: 'display-only' }),
  ],
};
test('bottleneck percentage and reset originate from the same exact relevant window', () => {
  const generic = relevantQuotaWindows(snapshot);
  assert.deepEqual(
    generic.map((entry) => entry.id),
    ['short', 'long'],
  );
  assert.equal(quotaBottleneck(generic)?.id, 'long');
  assert.equal(quotaBottleneck(generic)?.resetsAt, '2026-12-25T00:00:00.000Z');
  assert.equal(quotaBottleneck(relevantQuotaWindows(snapshot, 'exact-model'))?.id, 'model');
  assert.equal(quotaBottleneck(relevantQuotaWindows(snapshot, 'exact-model-v2'))?.id, 'long');
});
test('equal quota percentages choose reset and stable ID deterministically', () => {
  assert.equal(
    quotaBottleneck([
      window('b', 50, '2026-12-21T00:00:00.000Z'),
      window('a', 50, '2026-12-21T00:00:00.000Z'),
      window('c', 50, '2026-12-20T00:00:00.000Z'),
    ])?.id,
    'c',
  );
  assert.equal(
    quotaBottleneck([
      window('b', 50, '2026-12-21T00:00:00.000Z'),
      window('a', 50, '2026-12-21T00:00:00.000Z'),
    ])?.id,
    'a',
  );
});
test('expired resets wait for a new observation; amount/unlimited/unknown never invent percentages', () => {
  assert.equal(quotaCountdown(observedAt, Date.parse(observedAt), 'zh'), '等待新观测');
  assert.equal(quotaCountdown(undefined, Date.parse(observedAt), 'zh'), '上游未提供重置时间');
  assert.equal(
    quotaMetricLabel(
      { kind: 'unlimited', used: '12345678901234567890.123', unit: 'credits' },
      'zh',
    ),
    '无限制 · 已用 12345678901234567890.123 credits',
  );
  assert.equal(quotaMetricLabel({ kind: 'unknown' }, 'zh'), '额度未知');
  assert.equal(
    quotaMetricLabel({ kind: 'amount', remaining: '0.1234567890123456789', unit: 'credits' }, 'zh'),
    '剩余 0.1234567890123456789 credits',
  );
});
test('channel badges use actual provider label and fail closed on unknown or conflict', () => {
  const base = {
    sessionId: 'session',
    deviceId: 'device',
    sourceBindingId: 'source',
    agent: 'test-runtime',
    observedAt,
  };
  assert.equal(
    quotaChannelLabel(
      { ...base, channel: 'provider', providerId: 'proxy-codex', providerLabel: 'Custom gateway' },
      'zh',
    ),
    'Custom gateway',
  );
  assert.equal(
    quotaChannelLabel({ ...base, channel: 'unknown', reason: 'conflict' }, 'zh'),
    '通道待确认',
  );
  assert.equal(
    quotaChannelLabel(
      { ...base, channel: 'native', nativeMode: 'api-key' } satisfies SessionQuotaAttribution,
      'zh',
    ),
    '原生 · API计费',
  );
});

function initialView(overrides: Partial<QuotaView> = {}): QuotaView {
  return {
    target: {
      deviceId: 'device',
      sourceBindingId: 'runtime.abc',
      owner: { kind: 'runtime', agent: 'agy' },
      quotaScopeId: 'synthetic',
      accountGeneration: 'gen',
    },
    current: { kind: 'unavailable', reason: 'scope-unverified' },
    capabilities: { active: 'supported', passive: false },
    freshness: 'stale',
    connectivity: 'online',
    ...overrides,
  };
}

test('quota status reasons and failure codes are localized instead of raw codes', () => {
  assert.equal(
    quotaUnavailableLabel('scope-unverified', 'zh'),
    '账户归属待确认，首次读取后显示额度',
  );
  assert.equal(quotaUnavailableLabel('auth-required', 'en'), 'Sign in to the account first');
  assert.equal(quotaFailureLabel('rate-limited', 'zh'), '读取过于频繁，请稍后重试');
  assert.equal(quotaFailureLabel('timeout', 'en'), 'Quota read timed out');
  assert.equal(
    quotaResultLabel({ kind: 'unavailable', reason: 'not-subscription' }, 'zh'),
    '当前账号不是订阅套餐',
  );
  assert.equal(
    quotaResultLabel({ kind: 'failed', code: 'protocol-error' }, 'en'),
    'Quota protocol error',
  );
});

test('only cold supported unverified views without a snapshot are auto-establishable', () => {
  const now = Date.parse('2026-12-19T00:00:00.000Z');
  const initial = initialView();
  assert.equal(isInitialQuotaView(initial), true);
  assert.equal(quotaAutoEstablishable(initial, true, now), true);
  // Server authorization is mandatory.
  assert.equal(quotaAutoEstablishable(initial, false, now), false);
  // Unsupported runtimes must never be probed by the auto path.
  assert.equal(
    quotaAutoEstablishable(
      initialView({ capabilities: { active: 'unsupported', passive: false } }),
      true,
      now,
    ),
    false,
  );
  // A prior snapshot means it is no longer a cold establishment.
  assert.equal(quotaAutoEstablishable(initialView({ lastSnapshot: snapshot }), true, now), false);
  // A future cooldown blocks the automatic attempt.
  assert.equal(
    quotaAutoEstablishable(
      initialView({ nextRefreshAt: new Date(now + 60_000).toISOString() }),
      true,
      now,
    ),
    false,
  );
  // An elapsed cooldown is allowed.
  assert.equal(
    quotaAutoEstablishable(
      initialView({ nextRefreshAt: new Date(now - 1_000).toISOString() }),
      true,
      now,
    ),
    true,
  );
  // Established/available views are never auto-refreshed by the mount path.
  assert.equal(
    quotaAutoEstablishable(initialView({ current: { kind: 'available', snapshot } }), true, now),
    false,
  );
});

test('unsupported channels are neutral capability copy, not errors or stale observations', () => {
  const zh = quotaUnavailableLabel('unsupported', 'zh');
  const en = quotaUnavailableLabel('unsupported', 'en');
  assert.match(zh, /不支持额度查询/);
  assert.match(zh, /非观测故障|非故障/);
  assert.match(en, /unsupported/i);
  assert.match(en, /not an error|expected/i);
  assert.equal(quotaResultLabel({ kind: 'unavailable', reason: 'unsupported' }, 'zh'), zh);

  // The daemon marks every non-available view stale, but an unsupported runtime
  // never had a snapshot: the UI must not prefix a misleading "stale" claim.
  const unsupported = initialView({
    current: { kind: 'unavailable', reason: 'unsupported' },
    capabilities: { active: 'unsupported', passive: false },
    freshness: 'stale',
    connectivity: 'online',
  });
  assert.equal(quotaStateTone(unsupported), 'neutral');
  assert.equal(quotaStatePrefixes(unsupported, 'zh'), '');
  assert.equal(quotaStatePrefixes(unsupported, 'en'), '');

  // An offline unsupported channel still states offline, but never "stale".
  const offlineUnsupported = { ...unsupported, connectivity: 'offline' as const };
  assert.equal(quotaStatePrefixes(offlineUnsupported, 'zh'), '离线 · ');
  assert.equal(quotaStatePrefixes(offlineUnsupported, 'en'), 'Offline · ');

  // A real snapshot that aged still gets the stale prefix.
  const aged = initialView({
    current: { kind: 'available', snapshot },
    lastSnapshot: snapshot,
    freshness: 'stale',
  });
  assert.equal(quotaStatePrefixes(aged, 'zh'), '陈旧观测 · ');
  assert.equal(quotaStatePrefixes(aged, 'en'), 'Stale · ');
  assert.equal(quotaStateTone(aged), 'default');
});
