import type {
  UsageAccuracy,
  UsageChannelKind,
  UsageDeviceStatus,
  UsageFilterParams,
} from './model.ts';

export const USAGE_OBSERVABILITY_DEFAULT_WEEKS = 8;
export const USAGE_OBSERVABILITY_MIN_WEEKS = 2;
export const USAGE_OBSERVABILITY_MAX_WEEKS = 26;
export const USAGE_OBSERVABILITY_LOW_SAMPLE_WEEK_CALLS = 5;
export const USAGE_OBSERVABILITY_MIN_CHANNEL_SAMPLE_CALLS = 10;
export const USAGE_OBSERVABILITY_LOW_CACHE_HIT_THRESHOLD = 0.6;
export const USAGE_OBSERVABILITY_CACHE_DROP_PP_THRESHOLD = -15;
export const USAGE_OBSERVABILITY_UNCACHED_SPIKE_RATIO = 2;
export const USAGE_OBSERVABILITY_MIN_UNCACHED_SPIKE_TOKENS = 500;

export const usageObservabilityStatuses = ['healthy', 'watch', 'insufficient'] as const;
export type UsageObservabilityStatus = (typeof usageObservabilityStatuses)[number];

export const usageObservabilityFlags = [
  'low_cache_hit',
  'cache_drop',
  'uncached_input_spike',
] as const;
export type UsageObservabilityFlag = (typeof usageObservabilityFlags)[number];

export type UsageObservabilityComparisonBasis = 'current_week' | 'latest_complete_week';

export interface UsageObservabilityQuery {
  weeks?: number;
  tz?: string;
  device?: string;
  runtime?: string;
  channel?: string;
  model?: string;
  project?: string;
  includeSubagents?: boolean;
  accuracy?: 'all' | UsageAccuracy;
  scope?: string;
  refresh?: boolean;
}

export interface UsageObservabilityWeekBucket {
  weekStart: string;
  weekEnd: string;
  isCurrentWeek: boolean;
  calls: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheHitRate: number | null;
  cacheWriteRate: number | null;
  avgInputPerCall: number;
  avgUncachedInputPerCall: number;
  avgOutputPerCall: number;
}

export interface UsageObservabilityComparison {
  basis: UsageObservabilityComparisonBasis;
  currentWeekLowSample: boolean;
  currentWeekStart: string;
  currentWeekCalls: number;
  comparedWeekStart: string;
  previousWeekStart: string;
  comparedWeekCalls: number;
  previousWeekCalls: number;
  comparedCacheHitRate: number | null;
  comparedAvgUncachedInputPerCall: number;
  comparedAvgInputPerCall: number;
  comparedCacheSavedTokens: number;
  cacheHitRateDeltaPp: number | null;
  avgUncachedInputRatio: number | null;
  avgInputRatio: number | null;
  cacheSavedTokens: number;
}

export interface UsageObservabilityChannelRow {
  channelId: string;
  channelLabel: string;
  channelKind: UsageChannelKind;
  runtime: string;
  model: string;
  calls: number;
  prevCalls: number;
  cacheHitRate: number | null;
  prevCacheHitRate: number | null;
  deltaPp: number | null;
  avgInputPerCall: number;
  prevAvgInputPerCall: number | null;
  avgUncachedInputPerCall: number;
  prevAvgUncachedInputPerCall: number | null;
  avgOutputPerCall: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  totalTokens: number;
  status: UsageObservabilityStatus;
  flags: UsageObservabilityFlag[];
}

export interface UsageObservabilityWindowMeta {
  weeks: number;
  since: string;
  until: string;
  tz: string;
  channelWindowDays: 7;
  currentWindowSince: string;
  currentWindowUntil: string;
  previousWindowSince: string;
  previousWindowUntil: string;
}

export interface UsageObservabilityResponse {
  window: UsageObservabilityWindowMeta;
  weeks: UsageObservabilityWeekBucket[];
  comparison: UsageObservabilityComparison;
  channelBreakdown: UsageObservabilityChannelRow[];
  devices?: UsageDeviceStatus[];
}

export interface UsageObservabilityChannelAggregateRow {
  channelId: string;
  channelKind: UsageChannelKind;
  runtime: string;
  canonicalModel: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
}

export function normalizeObservabilityWeeks(raw?: number): number {
  if (raw === undefined) return USAGE_OBSERVABILITY_DEFAULT_WEEKS;
  if (!Number.isInteger(raw)) return USAGE_OBSERVABILITY_DEFAULT_WEEKS;
  return Math.max(USAGE_OBSERVABILITY_MIN_WEEKS, Math.min(USAGE_OBSERVABILITY_MAX_WEEKS, raw));
}

export function observabilityQueryToFilter(query: UsageObservabilityQuery): UsageFilterParams {
  return {
    ...(query.tz && { tz: query.tz }),
    ...(query.device && { device: query.device }),
    ...(query.runtime && { runtime: query.runtime }),
    ...(query.channel && { channel: query.channel }),
    ...(query.model && { model: query.model }),
    ...(query.project && { project: query.project }),
    ...(query.includeSubagents !== undefined && { includeSubagents: query.includeSubagents }),
    ...(query.accuracy && { accuracy: query.accuracy }),
    ...(query.scope && { scope: query.scope }),
    ...(query.refresh !== undefined && { refresh: query.refresh }),
  };
}
