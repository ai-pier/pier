import type { PluginRuntimeRoot } from '@ai-pier/core/plugin';

export const usageAccuracies = ['exact', 'estimated'] as const;
export type UsageAccuracy = (typeof usageAccuracies)[number];

export const usageChannelKinds = [
  'direct',
  'provider_custom',
  'provider_extension',
  'runtime_configured',
  'inferred',
] as const;
export type UsageChannelKind = (typeof usageChannelKinds)[number];

export const usageRangePresets = ['today', '7d', '30d', '90d', '365d', 'all'] as const;
export type UsageRangePreset = (typeof usageRangePresets)[number];

export const usageGroupByValues = [
  'channel',
  'runtime',
  'model',
  'device',
  'project',
  'session',
] as const;
export type UsageGroupBy = (typeof usageGroupByValues)[number];

export const usageGranularities = ['auto', 'hour', 'day'] as const;
export type UsageGranularity = (typeof usageGranularities)[number];

export const usageSplitByValues = ['none', 'channel', 'runtime', 'model', 'device'] as const;
export type UsageSplitBy = (typeof usageSplitByValues)[number];

export const usageExportFormats = ['csv', 'json'] as const;
export type UsageExportFormat = (typeof usageExportFormats)[number];

export const usageLimits = {
  maxLineBytes: 16 * 1024 * 1024,
  defaultDebounceMs: 1500,
  defaultPollIntervalMs: 60_000,
  defaultHotRetentionDays: 90,
  defaultHourRollupDays: 30,
  defaultDayRollupDays: 371,
  maxExportRows: 50_000,
  maxLimit: 200,
} as const;

export interface UsageCallRecord {
  callKey: string;
  tsMs: number;
  runtime: string;
  channelId: string;
  channelKind: UsageChannelKind;
  wireApi?: string;
  endpointHost?: string;
  rawModel: string;
  canonicalModel: string;
  deviceId: string;
  sessionId: string;
  parentSessionId?: string | null;
  projectKey: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheWrite1hTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number;
  accuracy: UsageAccuracy;
  sourceFile?: string;
  sourceKind: string;
}

export interface UsageTokenMetrics {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  cacheWrite1hTokens: number | null;
  reasoningTokens: number | null;
  cacheHitRate: number;
  callCount: number;
  sessionCount: number;
  exactRatio: number;
}

export interface UsageFilterParams {
  range?: UsageRangePreset;
  since?: string;
  until?: string;
  tz?: string;
  channel?: string;
  runtime?: string;
  model?: string;
  device?: string;
  project?: string;
  sessionId?: string;
  includeSubagents?: boolean;
  accuracy?: 'all' | UsageAccuracy;
  scope?: string;
}

export interface UsageSummaryQuery extends UsageFilterParams {
  groupBy?: UsageGroupBy;
  limit?: number;
}

export interface UsageSummaryGroup {
  key: string;
  label: string;
  kind?: string;
  wireApi?: string;
  endpointHost?: string;
  runtime?: string;
  metrics: UsageTokenMetrics;
  share: number;
}

export interface UsagePaceSnapshot {
  todayTokens: number;
  todayCalls: number;
  avgDailyTokens: number;
  paceRatio: number;
  projectedTodayTokens: number;
}

export interface UsageCoverageSnapshot {
  runtimesScanned: string[];
  filesTracked: number;
  lastScanAt: string | null;
  exactCalls: number;
  estimatedCalls: number;
  exactRatio: number;
}

export interface UsageSummaryResponse {
  range: {
    since: string;
    until: string;
    tz: string;
    preset?: UsageRangePreset;
  };
  totals: UsageTokenMetrics;
  pace: UsagePaceSnapshot;
  groupBy: UsageGroupBy;
  groups: UsageSummaryGroup[];
  coverage: UsageCoverageSnapshot;
}

export interface UsageTimeseriesQuery extends UsageFilterParams {
  granularity?: UsageGranularity;
  splitBy?: UsageSplitBy;
  includeHeatmap?: boolean;
}

export interface UsageTimeseriesSeriesKey {
  key: string;
  label: string;
}

export interface UsageTimeseriesBucket {
  bucket: string;
  tsMs: number;
  totals: UsageTokenMetrics;
  splits?: Record<string, number>;
}

export interface UsageHeatmapDay {
  date: string;
  totalTokens: number;
  callCount: number;
  level: 0 | 1 | 2 | 3 | 4;
}

export interface UsageTimeseriesResponse {
  range: {
    since: string;
    until: string;
    tz: string;
    preset?: UsageRangePreset;
  };
  granularity: 'hour' | 'day';
  splitBy: UsageSplitBy;
  tz: string;
  seriesKeys: UsageTimeseriesSeriesKey[];
  buckets: UsageTimeseriesBucket[];
  heatmap?: UsageHeatmapDay[];
}

export interface UsageSessionChannelRow {
  channelId: string;
  channelKind: UsageChannelKind;
  label: string;
  wireApi?: string;
  endpointHost?: string;
  metrics: UsageTokenMetrics;
}

export interface UsageSessionModelRow {
  canonicalModel: string;
  rawModels: string[];
  metrics: UsageTokenMetrics;
}

export interface UsageSessionCallItem {
  callKey: string;
  ts: string;
  runtime: string;
  channelId: string;
  channelKind: UsageChannelKind;
  rawModel: string;
  canonicalModel: string;
  sessionId: string;
  parentSessionId: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheWrite1hTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number;
  accuracy: UsageAccuracy;
}

export interface UsageSessionResponse {
  sessionId: string;
  totals: UsageTokenMetrics;
  subagentTotals: UsageTokenMetrics;
  subagentCount: number;
  byChannel: UsageSessionChannelRow[];
  byModel: UsageSessionModelRow[];
  calls: UsageSessionCallItem[];
}

export interface UsageChannelInfo {
  channelId: string;
  channelKind: UsageChannelKind;
  label: string;
  wireApi?: string;
  endpointHost?: string;
  source?: string;
  activeCalls30d: number;
  totalTokens30d: number;
  lastSeenAt: string | null;
}

export interface UsageChannelsResponse {
  channels: UsageChannelInfo[];
}

export interface UsageExportQuery extends UsageSummaryQuery {
  format?: UsageExportFormat;
  view?: 'summary' | 'calls';
}

export interface UsageRescanResult {
  scannedFiles: number;
  updatedFiles: number;
  callsUpserted: number;
  durationMs: number;
  lastScanAt: string;
}

export interface UsagePluginOptions {
  runtimeRoots?: readonly PluginRuntimeRoot[];
  pollIntervalMs?: number;
  debounceMs?: number;
  hotRetentionDays?: number;
  hourRollupRetentionDays?: number;
  dayRollupRetentionDays?: number;
  disableStartupScan?: boolean;
  localDeviceId?: string;
}

export function nonNegativeInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

export function nullableNonNegativeInt(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

export function computeCacheHitRate(
  inputTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens: number,
): number {
  const denom = inputTokens + cacheReadTokens + cacheWriteTokens;
  if (denom <= 0) return 0;
  return Number((cacheReadTokens / denom).toFixed(4));
}

export function emptyMetrics(): UsageTokenMetrics {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    cacheWrite1hTokens: null,
    reasoningTokens: null,
    cacheHitRate: 0,
    callCount: 0,
    sessionCount: 0,
    exactRatio: 1,
  };
}

export function buildMetrics(raw: {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheWrite1hTokens: number | null;
  reasoningTokens: number | null;
  callCount: number;
  sessionCount: number;
  exactTokens?: number;
}): UsageTokenMetrics {
  const inputTokens = nonNegativeInt(raw.inputTokens);
  const outputTokens = nonNegativeInt(raw.outputTokens);
  const cacheReadTokens = nonNegativeInt(raw.cacheReadTokens);
  const cacheWriteTokens = nonNegativeInt(raw.cacheWriteTokens);
  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  const exactTokens = raw.exactTokens ?? totalTokens;
  const exactRatio =
    totalTokens > 0 ? Number(Math.min(1, exactTokens / totalTokens).toFixed(4)) : 1;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    cacheWrite1hTokens: raw.cacheWrite1hTokens,
    reasoningTokens: raw.reasoningTokens,
    cacheHitRate: computeCacheHitRate(inputTokens, cacheReadTokens, cacheWriteTokens),
    callCount: nonNegativeInt(raw.callCount),
    sessionCount: nonNegativeInt(raw.sessionCount),
    exactRatio,
  };
}
