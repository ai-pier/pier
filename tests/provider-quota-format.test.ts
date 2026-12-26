import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  QuotaView,
  QuotaWindow,
  RuntimeQuotaSnapshot,
  SessionQuotaAttribution,
} from '../packages/core/src/index.ts';
import {
  formatSessionQuotaBadge,
  isInitialQuotaView,
  quotaAutoEstablishable,
  quotaBottleneck,
  quotaChannelLabel,
  quotaCountdown,
  quotaFailureLabel,
  quotaMetricLabel,
  quotaResultLabel,
  quotaShortCountdown,
  quotaStatePrefixes,
  quotaStateTone,
  quotaUnavailableLabel,
  relevantQuotaWindows,
} from '../plugins/usage/src/ui/quota-format.ts';
import {
  compactWindowLabel,
  formatResetCompact,
  formatResetShort,
  formatUpdatedAgo,
  groupSharedQuotaViews,
  headlineWindow,
  humanizeChannelName,
  projectRefreshedQuotaView,
  quotaCardTier,
  quotaChannelName,
  quotaStatusView,
  sharedGroupBadgeLabel,
  sharedGroupTitle,
  visiblePrimaryWindows,
} from '../plugins/usage/src/ui/quota-display.ts';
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
    quotaCountdown('not-a-valid-date', Date.parse(observedAt), 'zh'),
    '上游未提供重置时间',
  );
  assert.equal(
    quotaCountdown('not-a-valid-date', Date.parse(observedAt), 'en'),
    'Reset not provided',
  );
  assert.equal(quotaShortCountdown('not-a-valid-date', Date.parse(observedAt), 'zh'), undefined);
  assert.equal(quotaShortCountdown('', Date.parse(observedAt), 'en'), undefined);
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

  // A real snapshot that aged still gets the cached-data prefix.
  const aged = initialView({
    current: { kind: 'available', snapshot },
    lastSnapshot: snapshot,
    freshness: 'stale',
  });
  assert.equal(quotaStatePrefixes(aged, 'zh'), '缓存数据 · ');
  assert.equal(quotaStatePrefixes(aged, 'en'), 'Cached · ');
  assert.equal(quotaStateTone(aged), 'default');
});

test('formatSessionQuotaBadge keeps header capsule restrained while preserving full metadata for hover and popover', () => {
  const now = Date.parse('2026-12-18T00:00:00.000Z');
  const nativeAttribution: SessionQuotaAttribution = {
    sessionId: 's1',
    deviceId: 'device',
    sourceBindingId: 'source',
    agent: 'test-runtime',
    channel: 'native',
    nativeMode: 'subscription',
    quotaTarget: snapshot.target,
    observedAt,
  };

  // 1. Fresh complete bottleneck window: compact text has channel + metric + short countdown (no long window label).
  const completeSnapshot: RuntimeQuotaSnapshot = {
    ...snapshot,
    windows: snapshot.windows.slice(0, 2),
  };
  const generic = relevantQuotaWindows(completeSnapshot);
  const bottleneck = quotaBottleneck(generic);
  const fresh = formatSessionQuotaBadge({
    attribution: nativeAttribution,
    view: initialView({
      current: { kind: 'available', snapshot: completeSnapshot },
      lastSnapshot: completeSnapshot,
      freshness: 'fresh',
    }),
    snapshot: completeSnapshot,
    windows: generic,
    bottleneck,
    now,
    locale: 'zh',
  });
  assert.equal(fresh.compactText, '原生 · 剩75% · 7d后刷新');
  assert.match(fresh.fullSummary, /原生 · 剩75% · long · 7d后刷新/);
  assert.equal(fresh.isStaleCache, false);
  assert.equal(fresh.isPartial, false);
  assert.equal(fresh.staleNotice, undefined);

  // 2. Stale + partial snapshot WITHOUT matched bottleneck percent window must NEVER jam "陈旧" or "部分额度未知" into compactText.
  const partialSnapshot: RuntimeQuotaSnapshot = {
    ...snapshot,
    completeness: 'partial',
    windows: [
      window('group-only', 30, '2026-12-22T00:00:00.000Z', {
        kind: 'group',
        groupId: 'display-only',
      }),
    ],
  };
  const stalePartial = formatSessionQuotaBadge({
    attribution: nativeAttribution,
    view: initialView({
      current: { kind: 'available', snapshot: partialSnapshot },
      lastSnapshot: partialSnapshot,
      freshness: 'stale',
    }),
    snapshot: partialSnapshot,
    windows: [],
    bottleneck: undefined,
    now,
    locale: 'zh',
  });
  assert.equal(stalePartial.compactText, '原生');
  assert.doesNotMatch(stalePartial.compactText, /陈旧|缓存|部分额度未知/);
  assert.equal(stalePartial.isStaleCache, true);
  assert.equal(stalePartial.isPartial, true);
  assert.match(stalePartial.fullSummary, /缓存数据/);
  assert.match(stalePartial.fullSummary, /部分额度未知/);
  assert.match(stalePartial.staleNotice ?? '', /缓存数据/);
  assert.match(stalePartial.partialNotice ?? '', /部分模型或窗口额度暂未知/);

  // 3. Stale view WITHOUT any historical observation must not flag isStaleCache.
  const coldUnverified = formatSessionQuotaBadge({
    attribution: nativeAttribution,
    view: initialView({
      current: { kind: 'unavailable', reason: 'not-observed' },
      freshness: 'stale',
    }),
    snapshot: undefined,
    windows: [],
    bottleneck: undefined,
    now,
    locale: 'zh',
  });
  assert.equal(coldUnverified.compactText, '原生');
  assert.equal(coldUnverified.isStaleCache, false);
  assert.equal(coldUnverified.staleNotice, undefined);

  // 4. Exhausted window & expired/missing reset omit long fallback strings in compactText.
  assert.equal(quotaShortCountdown(undefined, now, 'zh'), undefined);
  assert.equal(quotaShortCountdown(observedAt, now, 'zh'), undefined);
  const exhaustedWindow = window('short', 0, observedAt);
  const exhausted = formatSessionQuotaBadge({
    attribution: nativeAttribution,
    view: initialView({
      current: { kind: 'available', snapshot },
      lastSnapshot: snapshot,
      freshness: 'fresh',
    }),
    snapshot,
    windows: [exhaustedWindow],
    bottleneck: exhaustedWindow,
    now,
    locale: 'zh',
  });
  assert.equal(exhausted.compactText, '原生 · 已耗尽');
  assert.equal(exhausted.isExhausted, true);
  assert.match(exhausted.fullSummary, /等待新观测/);

  // 5. Fetch error produces clear concise error copy without "陈旧".
  const failed = formatSessionQuotaBadge({
    attribution: undefined,
    view: undefined,
    snapshot: undefined,
    windows: [],
    bottleneck: undefined,
    now,
    locale: 'zh',
    error: 'Quota endpoint failed',
  });
  assert.equal(failed.compactText, '通道待确认 · 读取失败');
  assert.equal(failed.hasError, true);
  assert.match(failed.fullSummary, /Quota endpoint failed/);
  assert.doesNotMatch(failed.compactText, /陈旧/);

  const failedEn = formatSessionQuotaBadge({
    attribution: nativeAttribution,
    view: initialView({
      current: { kind: 'available', snapshot: partialSnapshot },
      lastSnapshot: partialSnapshot,
      freshness: 'stale',
    }),
    snapshot: partialSnapshot,
    windows: [],
    bottleneck: undefined,
    now,
    locale: 'en',
  });
  assert.equal(failedEn.compactText, 'Native');
  assert.match(failedEn.fullSummary, /Cached data/);
  assert.match(failedEn.fullSummary, /Partial quota/);
});

test('channel names are humanized from source owner ids without leaking hashes', () => {
  assert.equal(humanizeChannelName('agy-app'), 'Agy App');
  assert.equal(humanizeChannelName('codex'), 'Codex');
  assert.equal(humanizeChannelName('claude-code'), 'Claude Code');
  assert.equal(humanizeChannelName('some-cli-runtime'), 'Some CLI Runtime');
  assert.equal(humanizeChannelName('codex.e407e00ddfb10dfaf05aa616'), 'Codex');
  const view = initialView({
    target: {
      deviceId: 'dev',
      sourceBindingId: 'runtime.abcdef1234567890',
      owner: { kind: 'runtime', agent: 'agy-app' },
      quotaScopeId: 'scope',
      accountGeneration: 'gen',
    },
  });
  assert.equal(quotaChannelName(view), 'Agy App');
});

test('reset and update labels use friendly relative/local copy, never raw ISO', () => {
  const now = Date.parse('2026-12-20T02:00:00.000Z');
  assert.match(
    formatResetShort(new Date(now + 4 * 3_600_000).toISOString(), now, 'zh'),
    /约 4 小时后重置/,
  );
  assert.match(
    formatResetShort(new Date(now + 30 * 60_000).toISOString(), now, 'zh'),
    /分钟后重置/,
  );
  const far = new Date(now + 3 * 86_400_000).toISOString();
  assert.match(formatResetShort(far, now, 'zh'), /\d{2}-\d{2} \d{2}:\d{2} 重置/);
  assert.equal(formatResetShort(undefined, now, 'zh'), '重置时间未知');
  assert.match(
    formatUpdatedAgo(new Date(now - 3 * 60_000).toISOString(), now, 'zh'),
    /3 分钟前更新/,
  );
  assert.equal(formatUpdatedAgo(new Date(now - 10_000).toISOString(), now, 'zh'), '刚刚更新');
  const yesterday = new Date(now - 26 * 3_600_000).toISOString();
  assert.match(formatUpdatedAgo(yesterday, now, 'zh'), /昨天 \d{2}:\d{2}/);
  const en = formatResetShort(new Date(now + 4 * 3_600_000).toISOString(), now, 'en');
  assert.match(en, /Resets in ~4h/);
});

test('card tier separates real/actionable views from stable quiet channels', () => {
  const now = Date.parse('2026-12-20T02:00:00.000Z');
  const available = initialView({ current: { kind: 'available', snapshot } });
  assert.equal(quotaCardTier(available), 'quota');
  const staleWithSnapshot = initialView({
    current: { kind: 'available', snapshot },
    lastSnapshot: snapshot,
    freshness: 'stale',
  });
  assert.equal(quotaCardTier(staleWithSnapshot), 'quota');
  assert.equal(
    quotaCardTier(initialView({ current: { kind: 'unavailable', reason: 'scope-unverified' } })),
    'attention',
  );
  assert.equal(
    quotaCardTier(initialView({ current: { kind: 'failed', code: 'timeout' } })),
    'attention',
  );
  assert.equal(
    quotaCardTier(initialView({ current: { kind: 'unavailable', reason: 'unsupported' } })),
    'quiet',
  );
  assert.equal(
    quotaCardTier(initialView({ current: { kind: 'unavailable', reason: 'not-observed' } })),
    'quiet',
  );
  assert.equal(
    quotaCardTier(initialView({ current: { kind: 'unavailable', reason: 'not-subscription' } })),
    'quiet',
  );
  const staleStatus = quotaStatusView(staleWithSnapshot, now, 'zh');
  assert.equal(staleStatus?.tone, 'stale');
  assert.match(staleStatus?.label ?? '', /数据较旧/);
  const unsupportedStatus = quotaStatusView(
    initialView({ current: { kind: 'unavailable', reason: 'unsupported' } }),
    now,
    'zh',
  );
  assert.equal(unsupportedStatus?.tone, 'neutral');
  assert.match(unsupportedStatus?.label ?? '', /不支持额度查询/);
});

test('primary windows cap at four with an explicit remainder count', () => {
  const windows = Array.from({ length: 7 }, (_, index) =>
    window(`w${index}`, 80 - index * 5, '2026-12-25T00:00:00.000Z'),
  );
  const { primary, extraCount } = visiblePrimaryWindows(windows);
  assert.equal(primary.length, 4);
  assert.equal(extraCount, 3);
  const short = visiblePrimaryWindows(windows.slice(0, 2));
  assert.equal(short.primary.length, 2);
  assert.equal(short.extraCount, 0);
});

test('shared quota views merge strictly by verified same-device scope and generation', () => {
  const makeView = (overrides: {
    deviceId?: string;
    sourceBindingId: string;
    agent: string;
    quotaScopeId: string;
    accountGeneration: string;
    label: string;
    remaining?: number;
    unverified?: boolean;
  }): QuotaView => {
    const target = {
      deviceId: overrides.deviceId ?? 'dev-1',
      sourceBindingId: overrides.sourceBindingId,
      owner: { kind: 'runtime' as const, agent: overrides.agent },
      quotaScopeId: overrides.quotaScopeId,
      accountGeneration: overrides.accountGeneration,
    };
    if (overrides.unverified) {
      return {
        target,
        capabilities: { active: 'supported', passive: false },
        current: { kind: 'unavailable', reason: 'scope-unverified' },
        freshness: 'stale',
        connectivity: 'online',
      };
    }
    const snap: RuntimeQuotaSnapshot = {
      version: 1,
      target,
      label: overrides.label,
      observedAt,
      completeness: 'complete',
      windows: [window('weekly', overrides.remaining ?? 83, '2026-12-28T03:30:29.000Z')],
    };
    return {
      target,
      capabilities: { active: 'supported', passive: false },
      current: { kind: 'available', snapshot: snap },
      lastSnapshot: snap,
      freshness: 'fresh',
      connectivity: 'online',
      fetchedAt: observedAt,
    };
  };

  const agyCli = makeView({
    sourceBindingId: 'agy.11111111',
    agent: 'agy',
    quotaScopeId: 'shared-1',
    accountGeneration: 'gen-1',
    label: 'Agy CLI',
  });
  const agyApp = makeView({
    sourceBindingId: 'agy-app.22222222',
    agent: 'agy-app',
    quotaScopeId: 'shared-1',
    accountGeneration: 'gen-1',
    label: 'Agy App',
  });
  const distinctAccount = makeView({
    sourceBindingId: 'agy-app.33333333',
    agent: 'agy-app',
    quotaScopeId: 'distinct-2',
    accountGeneration: 'gen-2',
    label: 'Agy App',
  });
  const otherDevice = makeView({
    deviceId: 'dev-2',
    sourceBindingId: 'agy.44444444',
    agent: 'agy',
    quotaScopeId: 'shared-1',
    accountGeneration: 'gen-1',
    label: 'Agy CLI',
  });
  const unverifiedA = makeView({
    sourceBindingId: 'agy.55555555',
    agent: 'agy',
    quotaScopeId: 'shared-unverified',
    accountGeneration: 'gen-u',
    label: 'Agy CLI',
    unverified: true,
  });
  const unverifiedB = makeView({
    sourceBindingId: 'agy-app.66666666',
    agent: 'agy-app',
    quotaScopeId: 'shared-unverified',
    accountGeneration: 'gen-u',
    label: 'Agy App',
    unverified: true,
  });

  const groups = groupSharedQuotaViews([
    agyCli,
    agyApp,
    distinctAccount,
    otherDevice,
    unverifiedA,
    unverifiedB,
  ]);
  assert.equal(groups.length, 5);
  assert.equal(groups[0]!.members.length, 2);
  assert.equal(sharedGroupTitle(groups[0]!), 'Agy');
  assert.equal(sharedGroupBadgeLabel(groups[0]!, 'zh'), 'Agy App + Agy CLI 共用');
  assert.equal(sharedGroupBadgeLabel(groups[0]!, 'en'), 'Shared by Agy App & Agy CLI');

  const updatedCli = makeView({
    sourceBindingId: 'agy.11111111',
    agent: 'agy',
    quotaScopeId: 'shared-1',
    accountGeneration: 'gen-1',
    label: 'Agy CLI',
    remaining: 64,
  });
  const projectedApp = projectRefreshedQuotaView(agyApp, updatedCli);
  assert.equal(projectedApp.current.kind, 'available');
  if (projectedApp.current.kind === 'available') {
    assert.equal(projectedApp.current.snapshot.target.sourceBindingId, 'agy-app.22222222');
    assert.equal(projectedApp.current.snapshot.label, 'Agy App');
    assert.equal(
      projectedApp.current.snapshot.windows[0]!.metric.kind === 'percent' &&
        projectedApp.current.snapshot.windows[0]!.metric.remainingPercent,
      64,
    );
  }
  assert.equal(projectRefreshedQuotaView(distinctAccount, updatedCli), distinctAccount);

  // P1-5: scope-unverified view carrying a stale lastSnapshot MUST remain isolated and never projected.
  const staleUnverifiedApp: QuotaView = {
    ...agyApp,
    current: { kind: 'unavailable', reason: 'scope-unverified' },
    lastSnapshot: agyApp.lastSnapshot,
    freshness: 'stale',
  };
  const isolatedGroups = groupSharedQuotaViews([agyCli, staleUnverifiedApp]);
  assert.equal(isolatedGroups.length, 2, 'scope-unverified with lastSnapshot never merges');
  assert.equal(
    projectRefreshedQuotaView(staleUnverifiedApp, updatedCli),
    staleUnverifiedApp,
    'scope-unverified with lastSnapshot is never projected as verified',
  );

  // P1-6: Verified first-time not-observed view (active supported, no snapshot) is auto-establishable.
  const coldNotObserved: QuotaView = {
    target: agyCli.target,
    capabilities: { active: 'supported', passive: false },
    current: { kind: 'unavailable', reason: 'not-observed' },
    freshness: 'stale',
    connectivity: 'online',
  };
  assert.equal(isInitialQuotaView(coldNotObserved), true);
  assert.equal(quotaAutoEstablishable(coldNotObserved, true, Date.parse(observedAt)), true);
  assert.equal(quotaAutoEstablishable(coldNotObserved, false, Date.parse(observedAt)), false);
});

test('compactWindowLabel and formatResetCompact shorten verbose labels and timestamps cleanly in zh/en', () => {
  assert.equal(compactWindowLabel('Gemini Models · Weekly Limit Remaining', 'zh'), 'Gemini · 周');
  assert.equal(
    compactWindowLabel('Gemini Models · Weekly Limit Remaining', 'en'),
    'Gemini · Weekly',
  );
  assert.equal(
    compactWindowLabel('Gemini Models · Five Hour Limit Remaining', 'zh'),
    'Gemini · 5h',
  );
  assert.equal(
    compactWindowLabel('Claude and GPT models · Weekly Limit Remaining', 'zh'),
    'Claude/GPT · 周',
  );
  assert.equal(
    compactWindowLabel('Claude and GPT models · Five Hour Limit Remaining', 'en'),
    'Claude/GPT · 5h',
  );
  assert.equal(compactWindowLabel('Weekly Limit', 'zh'), '周');
  assert.equal(compactWindowLabel('7-day', 'en'), 'Weekly');
  assert.equal(compactWindowLabel('5-hour', 'zh'), '5h');
  assert.equal(compactWindowLabel('Five Hour', 'en'), '5h');
  assert.equal(compactWindowLabel('Daily Limit Remaining', 'zh'), '日');
  assert.equal(compactWindowLabel('Daily', 'en'), 'Daily');
  assert.equal(compactWindowLabel('Monthly Limit Remaining', 'zh'), '月');
  assert.equal(compactWindowLabel('Monthly Limit Remaining', 'en'), 'Monthly');
  assert.equal(compactWindowLabel('5h窗', 'zh'), '5h窗');
  assert.equal(compactWindowLabel('7d窗', 'zh'), '7d窗');
  assert.equal(compactWindowLabel('Models', 'en'), 'Models');
  assert.equal(compactWindowLabel('   ', 'zh'), '');

  const baseNow = Date.parse('2026-12-26T10:00:00.000Z');
  assert.equal(formatResetCompact(undefined, baseNow, 'zh'), '重置未知');
  assert.equal(formatResetCompact('invalid-iso', baseNow, 'en'), 'Reset N/A');
  assert.equal(formatResetCompact('2026-12-26T09:59:00.000Z', baseNow, 'zh'), '待刷新');
  assert.equal(formatResetCompact('2026-12-26T09:59:00.000Z', baseNow, 'en'), 'Pending');
  assert.equal(
    formatResetCompact(new Date(baseNow + 25 * 60_000).toISOString(), baseNow, 'zh'),
    '约25m',
  );
  assert.equal(
    formatResetCompact(new Date(baseNow + 25 * 60_000).toISOString(), baseNow, 'en'),
    '~25m',
  );
  assert.equal(
    formatResetCompact(new Date(baseNow + 4 * 3_600_000).toISOString(), baseNow, 'zh'),
    '约4h',
  );
  assert.equal(
    formatResetCompact(new Date(baseNow + 4 * 3_600_000).toISOString(), baseNow, 'en'),
    '~4h',
  );
  assert.match(
    formatResetCompact(new Date(baseNow + 5 * 86_400_000).toISOString(), baseNow, 'zh'),
    /^\d{2}-\d{2} \d{2}:\d{2}$/,
  );
  assert.match(
    formatResetCompact(new Date(baseNow + 5 * 86_400_000).toISOString(), baseNow, 'en'),
    /^[A-Z][a-z]{2} \d{1,2} \d{2}:\d{2}$/,
  );
});

test('disabled quota windows are excluded from quotaBottleneck and headlineWindow while exhausted remains included', () => {
  const disabledFull: QuotaWindow = {
    ...window('five-hour', 100, '2026-12-18T05:00:00.000Z'),
    state: 'disabled',
  };
  const disabledZero: QuotaWindow = {
    ...window('disabled-zero', 0, '2026-12-18T05:00:00.000Z'),
    state: 'disabled',
  };
  const exhaustedWeekly: QuotaWindow = {
    ...window('weekly', 0, '2026-12-25T00:00:00.000Z'),
    state: 'exhausted',
  };
  const healthyWeekly: QuotaWindow = {
    ...window('healthy-weekly', 42, '2026-12-25T00:00:00.000Z'),
    state: 'allowed',
  };

  assert.equal(quotaBottleneck([disabledZero, healthyWeekly])?.id, 'healthy-weekly');
  assert.equal(headlineWindow([disabledZero, healthyWeekly])?.id, 'healthy-weekly');
  assert.equal(quotaBottleneck([disabledFull, exhaustedWeekly])?.id, 'weekly');
  assert.equal(headlineWindow([disabledFull, exhaustedWeekly])?.id, 'weekly');
  assert.equal(quotaBottleneck([disabledFull, disabledZero]), undefined);
  assert.equal(headlineWindow([disabledFull, disabledZero]), undefined);
});

test('groupSharedQuotaViews prefers healthy and fresher member over failed or older sibling', () => {
  const tOld = '2026-12-26T08:00:00.000Z';
  const tNew = '2026-12-26T09:00:00.000Z';
  const tFailedFetch = '2026-12-26T10:00:00.000Z';
  const cliTarget = {
    deviceId: 'dev-1',
    sourceBindingId: 'agy.11111111',
    owner: { kind: 'runtime' as const, agent: 'agy' },
    quotaScopeId: 'shared-pool',
    accountGeneration: 'gen-1',
  };
  const appTarget = {
    deviceId: 'dev-1',
    sourceBindingId: 'agy-app.22222222',
    owner: { kind: 'runtime' as const, agent: 'agy-app' },
    quotaScopeId: 'shared-pool',
    accountGeneration: 'gen-1',
  };
  const makeSnap = (
    target: typeof cliTarget,
    label: string,
    obs: string,
    remaining: number,
  ): RuntimeQuotaSnapshot => ({
    version: 1,
    target,
    label,
    observedAt: obs,
    completeness: 'complete',
    windows: [window('weekly', remaining, '2026-12-31T00:00:00.000Z')],
  });

  const failedCli: QuotaView = {
    target: cliTarget,
    capabilities: { active: 'supported', passive: false },
    current: { kind: 'failed', code: 'timeout' },
    lastSnapshot: makeSnap(cliTarget, 'Agy CLI', tOld, 50),
    freshness: 'stale',
    connectivity: 'online',
    fetchedAt: tFailedFetch,
  };
  const healthyApp: QuotaView = {
    target: appTarget,
    capabilities: { active: 'supported', passive: false },
    current: { kind: 'available', snapshot: makeSnap(appTarget, 'Agy App', tNew, 84) },
    lastSnapshot: makeSnap(appTarget, 'Agy App', tNew, 84),
    freshness: 'fresh',
    connectivity: 'online',
    fetchedAt: tNew,
  };

  const groups1 = groupSharedQuotaViews([failedCli, healthyApp]);
  assert.equal(groups1.length, 1);
  assert.equal(groups1[0]!.primary.target.sourceBindingId, appTarget.sourceBindingId);
  assert.equal(groups1[0]!.primary.current.kind, 'available');

  // Even when both are available and share the exact same fetchedAt (e.g. from one list sync),
  // the member with the fresher snapshot.observedAt wins over shorter owner name.
  const staleCliSameFetch: QuotaView = {
    target: cliTarget,
    capabilities: { active: 'supported', passive: false },
    current: { kind: 'available', snapshot: makeSnap(cliTarget, 'Agy CLI', tOld, 50) },
    freshness: 'fresh',
    connectivity: 'online',
    fetchedAt: tFailedFetch,
  };
  const fresherAppSameFetch: QuotaView = {
    target: appTarget,
    capabilities: { active: 'supported', passive: false },
    current: { kind: 'available', snapshot: makeSnap(appTarget, 'Agy App', tNew, 84) },
    freshness: 'fresh',
    connectivity: 'online',
    fetchedAt: tFailedFetch,
  };
  const groups2 = groupSharedQuotaViews([staleCliSameFetch, fresherAppSameFetch]);
  assert.equal(groups2[0]!.primary.target.sourceBindingId, appTarget.sourceBindingId);

  // Projecting a failed refresh from one sibling never downgrades a healthy sibling.
  assert.equal(projectRefreshedQuotaView(healthyApp, failedCli), healthyApp);
});
