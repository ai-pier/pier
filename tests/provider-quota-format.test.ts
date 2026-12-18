import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  QuotaWindow,
  RuntimeQuotaSnapshot,
  SessionQuotaAttribution,
} from '../packages/core/src/index.ts';
import {
  quotaBottleneck,
  quotaChannelLabel,
  quotaCountdown,
  quotaMetricLabel,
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
