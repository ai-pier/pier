import type {
  QuotaMetric,
  QuotaWindow,
  RuntimeQuotaSnapshot,
  SessionQuotaAttribution,
} from '@ai-pier/core';
import type { UsageLocale } from './format.ts';

export function quotaPercent(value: number): string {
  return `${Number(value.toFixed(1))}%`;
}
export function quotaCountdown(
  reset: string | undefined,
  now: number,
  locale: UsageLocale,
): string {
  if (!reset) return locale === 'en' ? 'Reset not provided' : '上游未提供重置时间';
  const seconds = Math.ceil((Date.parse(reset) - now) / 1000);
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
    .filter((window) => window.metric.kind === 'percent')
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
