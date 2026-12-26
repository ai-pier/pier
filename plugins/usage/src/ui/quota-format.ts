import type {
  QuotaMetric,
  QuotaReadResult,
  QuotaUnavailableReason,
  QuotaView,
  QuotaWindow,
  RuntimeQuotaSnapshot,
  SessionQuotaAttribution,
} from '@ai-pier/core';
import type { UsageLocale } from './format.ts';

export function quotaPercent(value: number): string {
  return `${Number(value.toFixed(1))}%`;
}
function parseResetMs(reset: string | undefined): number | undefined {
  if (!reset) return undefined;
  const resetMs = Date.parse(reset);
  return Number.isFinite(resetMs) ? resetMs : undefined;
}
export function quotaCountdown(
  reset: string | undefined,
  now: number,
  locale: UsageLocale,
): string {
  const resetMs = parseResetMs(reset);
  if (resetMs === undefined) return locale === 'en' ? 'Reset not provided' : '上游未提供重置时间';
  const seconds = Math.ceil((resetMs - now) / 1000);
  if (seconds <= 0) return locale === 'en' ? 'Waiting for a new observation' : '等待新观测';
  const units =
    seconds >= 86400
      ? `${Math.ceil(seconds / 86400)}d`
      : seconds >= 3600
        ? `${Math.ceil(seconds / 3600)}h`
        : seconds >= 60
          ? `${Math.ceil(seconds / 60)}m`
          : `${seconds}s`;
  return locale === 'en' ? `Reset in ${units}` : `${units}后刷新`;
}
export function quotaShortCountdown(
  reset: string | undefined,
  now: number,
  locale: UsageLocale,
): string | undefined {
  const resetMs = parseResetMs(reset);
  if (resetMs === undefined || resetMs <= now) return undefined;
  return quotaCountdown(reset, now, locale);
}
export function quotaExactTime(value: string, locale: UsageLocale): string {
  return new Intl.DateTimeFormat(locale === 'en' ? 'en' : 'zh-CN', {
    dateStyle: 'medium',
    timeStyle: 'long',
  }).format(new Date(value));
}
export function quotaMetricLabel(metric: QuotaMetric, locale: UsageLocale): string {
  const en = locale === 'en';
  if (metric.kind === 'percent')
    return en
      ? `${quotaPercent(metric.remainingPercent)} remaining`
      : `剩${quotaPercent(metric.remainingPercent)}`;
  if (metric.kind === 'unknown') return en ? 'Amount unknown' : '额度未知';
  const unit = metric.unitLabel ?? metric.currency ?? metric.unit;
  if (metric.kind === 'unlimited')
    return `${en ? 'Unlimited' : '无限制'}${metric.used ? ` · ${en ? 'Used' : '已用'} ${metric.used} ${unit}` : ''}`;
  return (
    [
      metric.remaining === undefined
        ? ''
        : `${en ? 'Remaining' : '剩余'} ${metric.remaining} ${unit}`,
      metric.used === undefined ? '' : `${en ? 'Used' : '已用'} ${metric.used} ${unit}`,
      metric.limit === undefined ? '' : `${en ? 'Limit' : '上限'} ${metric.limit} ${unit}`,
    ]
      .filter(Boolean)
      .join(' · ') || (en ? 'Amount unknown' : '额度未知')
  );
}
/** Model membership is exact, source-owned; display labels never act as a model alias. */
export function relevantQuotaWindows(
  snapshot: RuntimeQuotaSnapshot,
  modelId?: string,
): readonly QuotaWindow[] {
  return snapshot.windows.filter(
    ({ modelMatch }) =>
      modelMatch.kind === 'all' ||
      Boolean(
        modelId &&
        (modelMatch.kind === 'models' || modelMatch.kind === 'group') &&
        modelMatch.modelIds?.includes(modelId),
      ),
  );
}
export function quotaBottleneck(windows: readonly QuotaWindow[]): QuotaWindow | undefined {
  return windows
    .filter((window) => window.metric.kind === 'percent' && window.state !== 'disabled')
    .toSorted((a, b) => {
      if (a.metric.kind !== 'percent' || b.metric.kind !== 'percent') return 0;
      return (
        a.metric.remainingPercent - b.metric.remainingPercent ||
        (a.resetsAt ?? '9999').localeCompare(b.resetsAt ?? '9999') ||
        a.id.localeCompare(b.id)
      );
    })[0];
}
export function quotaChannelLabel(
  attribution: SessionQuotaAttribution | undefined,
  locale: UsageLocale,
): string {
  const en = locale === 'en';
  if (!attribution || attribution.channel === 'unknown')
    return en ? 'Channel unverified' : '通道待确认';
  if (attribution.channel === 'provider') return attribution.providerLabel;
  if (attribution.channel === 'external-gateway') return en ? 'External gateway' : '外部网关';
  if (attribution.nativeMode === 'api-key') return en ? 'Native · API billing' : '原生 · API计费';
  if (attribution.nativeMode === 'unknown')
    return en ? 'Native · Quota unverified' : '原生 · 额度未确认';
  return en ? 'Native' : '原生';
}

const UNAVAILABLE_LABELS: Record<QuotaUnavailableReason, { zh: string; en: string }> = {
  'scope-unverified': {
    zh: '账户归属待确认，首次读取后显示额度',
    en: 'Account not verified yet — read once to show quota',
  },
  'not-observed': { zh: '尚未读取额度', en: 'Quota has not been read yet' },
  'auth-required': { zh: '未登录，请先登录对应账号', en: 'Sign in to the account first' },
  'not-subscription': {
    zh: '当前账号不是订阅套餐',
    en: 'This account is not on a subscription plan',
  },
  unsupported: {
    zh: '该通道不支持额度查询（无官方接口，正常状态，非观测故障）',
    en: 'Quota reads are unsupported for this runtime (no official API; expected, not an error)',
  },
  'schema-unverified': { zh: '额度数据格式待确认', en: 'Quota schema could not be verified' },
  'source-unavailable': { zh: '额度来源暂不可用', en: 'Quota source is unavailable' },
};

export function quotaUnavailableLabel(
  reason: QuotaUnavailableReason,
  locale: UsageLocale = 'zh',
): string {
  const entry = UNAVAILABLE_LABELS[reason];
  return entry ? (locale === 'en' ? entry.en : entry.zh) : reason;
}

const FAILURE_LABELS = {
  'rate-limited': { zh: '读取过于频繁，请稍后重试', en: 'Rate limited — try again later' },
  timeout: { zh: '读取超时', en: 'Quota read timed out' },
  'protocol-error': { zh: '额度协议解析失败', en: 'Quota protocol error' },
  'upstream-error': { zh: '上游额度服务异常', en: 'Upstream quota service error' },
} as const;

export function quotaFailureLabel(
  code: keyof typeof FAILURE_LABELS,
  locale: UsageLocale = 'zh',
): string {
  return locale === 'en' ? FAILURE_LABELS[code].en : FAILURE_LABELS[code].zh;
}

/** Friendly, localized headline for a raw quota read result. */
export function quotaResultLabel(current: QuotaReadResult, locale: UsageLocale = 'zh'): string {
  if (current.kind === 'unavailable') return quotaUnavailableLabel(current.reason, locale);
  if (current.kind === 'failed') return quotaFailureLabel(current.code, locale);
  return current.snapshot.completeness === 'partial'
    ? locale === 'en'
      ? 'Partial observation'
      : '部分额度未知'
    : locale === 'en'
      ? 'Observed'
      : '已观测';
}

/** Whether the view carries a real observation that can age into a stale one. */
export function quotaHasObservation(view: QuotaView): boolean {
  return Boolean(view.current.kind === 'available' ? view.current.snapshot : view.lastSnapshot);
}

/**
 * Leading prefixes for a quota status line. The "stale" prefix describes an
 * observation that has aged, so it is only shown when a snapshot exists. A
 * permanent capability state such as `unsupported` never had an observation and
 * must not be mislabeled as a stale or broken read.
 */
export function quotaStatePrefixes(view: QuotaView, locale: UsageLocale = 'zh'): string {
  const en = locale === 'en';
  const prefixes: string[] = [];
  if (view.connectivity === 'offline') prefixes.push(en ? 'Offline' : '离线');
  if (view.freshness === 'stale' && quotaHasObservation(view))
    prefixes.push(en ? 'Cached' : '缓存数据');
  return prefixes.length > 0 ? `${prefixes.join(' · ')} · ` : '';
}

export function isQuotaSnapshotPartial(
  snapshot: RuntimeQuotaSnapshot | undefined,
  windows: readonly QuotaWindow[],
): boolean {
  if (!snapshot) return false;
  return (
    snapshot.completeness === 'partial' ||
    snapshot.windows.some(
      ({ modelMatch }) =>
        modelMatch.kind === 'unknown' ||
        (modelMatch.kind === 'group' && modelMatch.modelIds === undefined),
    ) ||
    windows.some((window) => window.metric.kind === 'unknown')
  );
}

export interface SessionQuotaBadgeInput {
  attribution?: SessionQuotaAttribution;
  view?: QuotaView;
  snapshot?: RuntimeQuotaSnapshot;
  windows: readonly QuotaWindow[];
  bottleneck?: QuotaWindow;
  now: number;
  locale: UsageLocale;
  error?: string;
  refreshError?: string;
}

export interface SessionQuotaBadgePresentation {
  compactText: string;
  fullSummary: string;
  isStaleCache: boolean;
  isPartial: boolean;
  hasError: boolean;
  isExhausted: boolean;
  staleNotice?: string;
  partialNotice?: string;
}

/**
 * Separate the restrained header capsule text from full hover/accessibility and
 * popover details. Observation metadata (cached/partial) stays out of the
 * compact capsule text so narrow headers never truncate or crowd adjacent pills.
 */
export function formatSessionQuotaBadge({
  attribution,
  view,
  snapshot,
  windows,
  bottleneck,
  now,
  locale,
  error,
  refreshError,
}: SessionQuotaBadgeInput): SessionQuotaBadgePresentation {
  const en = locale === 'en';
  const label = quotaChannelLabel(attribution, locale);
  const hasError = Boolean(error || refreshError) || view?.current.kind === 'failed';
  const isStaleCache = Boolean(view && view.freshness === 'stale' && quotaHasObservation(view));
  const isPartial = isQuotaSnapshotPartial(snapshot, windows);
  const isExhausted = Boolean(
    bottleneck && bottleneck.metric.kind === 'percent' && bottleneck.metric.remainingPercent <= 0,
  );
  const shortReset = bottleneck ? quotaShortCountdown(bottleneck.resetsAt, now, locale) : undefined;
  const compactParts: string[] = [label];
  if (bottleneck) {
    compactParts.push(
      isExhausted ? (en ? 'Exhausted' : '已耗尽') : quotaMetricLabel(bottleneck.metric, locale),
    );
    if (shortReset) compactParts.push(shortReset);
  } else if (hasError) {
    compactParts.push(en ? 'Read failed' : '读取失败');
  }
  const errorDetail =
    error ||
    refreshError ||
    (view?.current.kind === 'failed' ? quotaFailureLabel(view.current.code, locale) : undefined);
  const fullParts = [
    label,
    bottleneck
      ? isExhausted
        ? en
          ? 'Exhausted'
          : '已耗尽'
        : quotaMetricLabel(bottleneck.metric, locale)
      : '',
    bottleneck?.label ?? '',
    bottleneck ? quotaCountdown(bottleneck.resetsAt, now, locale) : '',
    errorDetail ?? '',
    isStaleCache ? (en ? 'Cached data' : '缓存数据') : '',
    isPartial ? (en ? 'Partial quota' : '部分额度未知') : '',
  ];
  return {
    compactText: compactParts.filter(Boolean).join(' · '),
    fullSummary: fullParts.filter(Boolean).join(' · '),
    isStaleCache,
    isPartial,
    hasError,
    isExhausted,
    ...(isStaleCache && {
      staleNotice: en
        ? 'Showing cached data — refresh below for the latest quota'
        : '当前展示缓存数据，可点击下方按钮刷新',
    }),
    ...(isPartial && {
      partialNotice: en
        ? 'Partial quota coverage — some models or windows are not reported'
        : '部分模型或窗口额度暂未知，以下仅展示已返回的窗口',
    }),
  };
}

/**
 * Presentation tone for the status line. `unsupported` is a stable capability
 * fact, not an error or a pending read, so it gets an explicit neutral tone.
 */
export function quotaStateTone(view: QuotaView): 'neutral' | 'default' {
  return view.current.kind === 'unavailable' && view.current.reason === 'unsupported'
    ? 'neutral'
    : 'default';
}

/**
 * A cold supported runtime has no snapshot yet — either its scope is still a
 * synthetic `:unverified` placeholder (`scope-unverified`) or its verified
 * account has never been actively sampled (`not-observed`). Either state can be
 * established once through the authorized refresh fence on initial mount.
 */
export function isInitialQuotaView(view: QuotaView): boolean {
  return (
    view.current.kind === 'unavailable' &&
    (view.current.reason === 'scope-unverified' || view.current.reason === 'not-observed') &&
    !view.lastSnapshot &&
    view.capabilities?.active === 'supported'
  );
}

/**
 * Select an initial scope for the bounded mount-time establishment. The caller
 * must only pass `authorized=true` for keys the server listed in
 * `refreshableTargets` (it re-checks source read + write authorization).
 */
export function quotaAutoEstablishable(
  view: QuotaView,
  authorized: boolean,
  nowMs: number,
): boolean {
  if (!authorized || !isInitialQuotaView(view)) return false;
  const nextAllowed = view.nextRefreshAt ? Date.parse(view.nextRefreshAt) : Number.NaN;
  return !Number.isFinite(nextAllowed) || nextAllowed <= nowMs;
}
