import type { PluginRuntimeRoot } from '@ai-pier/core/plugin';
import type { SessionHealthSummary } from './session-health.ts';

export type {
  SessionHealthActiveContextDimension,
  SessionHealthCompactionDimension,
  SessionHealthDimensionKey,
  SessionHealthDiskDimension,
  SessionHealthLevel,
  SessionHealthLifecycleDimension,
  SessionHealthReason,
  SessionHealthStorageKind,
  SessionHealthSummary,
} from './session-health.ts';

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
  defaultMinEventRescanIntervalMs: 10_000,
  defaultPollIntervalMs: 60_000,
  defaultHotRetentionDays: 90,
  defaultHourRollupDays: 30,
  defaultDayRollupDays: 371,
  maxExportRows: 50_000,
  maxLimit: 200,
  defaultDeltaLimit: 500,
  maxDeltaLimit: 1000,
  defaultDeltaMaxBytes: 256 * 1024,
  maxDeltaMaxBytes: 1024 * 1024,
  maxSyncPagesPerRound: 50,
  defaultRemoteSyncIntervalMs: 60_000,
  defaultRemoteSyncStaleMs: 30_000,
  defaultRemoteSyncTimeoutMs: 10_000,
  defaultQuerySyncTimeoutMs: 3_000,
  defaultNodeScanCooldownMs: 2_000,
  maxConcurrentDeviceSync: 4,
} as const;

export const usageDeviceSyncStatuses = [
  'local',
  'synced',
  'syncing',
  'offline_cached',
  'offline',
  'unsupported',
  'error',
  'pending',
] as const;
export type UsageDeviceSyncStatus = (typeof usageDeviceSyncStatuses)[number];

export interface UsageDeviceStatus {
  deviceId: string;
  name: string;
  role: 'hub' | 'node';
  local: boolean;
  online: boolean;
  hasUsagePlugin: boolean;
  syncStatus: UsageDeviceSyncStatus;
  lastSyncedAt: string | null;
  lastSeenAt: string | null;
  lastSyncDurationMs: number | null;
  filesTracked: number;
  runtimesScanned: string[];
  callsSyncedTotal: number;
  totalTokens30d?: number;
  callCount30d?: number;
  error?: string;
  errorCode?: string;
}

export interface UsageDevicesResponse {
  devices: UsageDeviceStatus[];
  lastFederatedSyncAt: string | null;
}

export interface UsageDeltaCallItem {
  syncSeq: number;
  callKey: string;
  tsMs: number;
  runtime: string;
  channelId: string;
  channelKind: UsageChannelKind;
  wireApi?: string;
  endpointHost?: string;
  rawModel: string;
  canonicalModel: string;
  sessionId: string;
  parentSessionId: string | null;
  projectKey: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheWrite1hTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number;
  accuracy: UsageAccuracy;
  sourceKind: string;
}

export interface UsageNodeStatusParams {
  scan?: boolean;
}

export interface UsageNodeStatusResponse {
  protocolVersion: 1;
  deviceId: string;
  deviceName: string;
  epoch: string;
  latestCursor: number;
  totalCalls: number;
  filesTracked: number;
  runtimesScanned: string[];
  lastScanAt: string | null;
  oldestTsMs: number | null;
  newestTsMs: number | null;
}

export interface UsageNodeDeltaParams {
  sinceCursor?: number;
  sinceTimestamp?: number;
  limit?: number;
  maxBytes?: number;
  scan?: boolean;
  forceScan?: boolean;
  fullRescan?: boolean;
}

export interface UsageNodeDeltaResponse {
  protocolVersion: 1;
  deviceId: string;
  deviceName: string;
  epoch: string;
  calls: UsageDeltaCallItem[];
  nextCursor: number;
  latestCursor: number;
  hasMore: boolean;
  truncatedPage?: boolean;
  coverage: {
    runtimesScanned: string[];
    filesTracked: number;
    lastScanAt: string | null;
  };
  scanMs?: number;
}

export interface UsageNodeSummaryParams extends UsageSummaryQuery {
  scan?: boolean;
}

export interface UsageNodeRescanParams {
  full?: boolean;
}

export interface UsageDeviceSyncResult {
  deviceId: string;
  name: string;
  online: boolean;
  status: UsageDeviceSyncStatus;
  callsUpserted: number;
  pagesFetched: number;
  durationMs: number;
  lastSyncedAt: string | null;
  error?: string;
  errorCode?: string;
}

export interface UsageFederatedSyncReport {
  syncedAt: string;
  durationMs: number;
  devicesChecked: number;
  devicesSynced: number;
  devicesOffline: number;
  devicesFailed: number;
  devicesUnsupported: number;
  remoteCallsUpserted: number;
  results: UsageDeviceSyncResult[];
}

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
  refresh?: boolean;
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
  online?: boolean;
  local?: boolean;
  syncStatus?: UsageDeviceSyncStatus;
  lastSyncedAt?: string | null;
  lastSeenAt?: string | null;
  syncError?: string;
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
  devicesTotal?: number;
  devicesOnline?: number;
  devicesCachedOffline?: number;
  lastFederatedSyncAt?: string | null;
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
  devices?: UsageDeviceStatus[];
}

export interface UsageBreakdownResponse {
  range: {
    since: string;
    until: string;
    tz: string;
    preset?: UsageRangePreset;
  };
  totals: UsageTokenMetrics;
  groupBy: UsageGroupBy;
  groups: UsageSummaryGroup[];
  coverage: UsageCoverageSnapshot;
  devices?: UsageDeviceStatus[];
}

export interface UsageSessionsQuery extends UsageFilterParams {
  limit?: number;
}

export interface UsageSessionListItem {
  sessionId: string;
  runtime: string;
  deviceId: string;
  deviceName?: string;
  projectKey: string;
  lastActivityAt: string;
  metrics: UsageTokenMetrics;
  share: number;
}

export interface UsageSessionsResponse {
  range: {
    since: string;
    until: string;
    tz: string;
    preset?: UsageRangePreset;
  };
  totals: UsageTokenMetrics;
  sessions: UsageSessionListItem[];
  devices?: UsageDeviceStatus[];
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
  devices?: UsageDeviceStatus[];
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
  deviceId?: string;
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
  deviceId?: string;
  deviceName?: string;
  totals: UsageTokenMetrics;
  subagentTotals: UsageTokenMetrics;
  subagentCount: number;
  byChannel: UsageSessionChannelRow[];
  byModel: UsageSessionModelRow[];
  calls: UsageSessionCallItem[];
  health?: SessionHealthSummary;
  devices?: UsageDeviceStatus[];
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
  failedFiles?: number;
  durationMs: number;
  lastScanAt: string;
  federated?: UsageFederatedSyncReport;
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
  /** Optional Node-side SQLite directory relative to node stateDir (defaults to 'plugins/usage'). */
  pluginDataDir?: string;
  /** Disable default home runtime probing on standalone DeviceNodes (default false). */
  disableAutoDiscovery?: boolean;
  /** Minimum interval between automatic Node-side incremental scans during RPC calls (default 2000ms). */
  nodeScanCooldownMs?: number;
  /** Minimum cooldown interval between event-triggered Hub scans in ms (default 10_000ms; manual scan/rescan bypasses). */
  minEventRescanIntervalMs?: number;
  /** Periodic Hub-to-Node federated sync interval in ms (defaults to pollIntervalMs; 0 disables). */
  remoteSyncIntervalMs?: number;
  /** Query-time staleness threshold in ms before triggering federated sync (default 30_000ms). */
  remoteSyncStaleMs?: number;
  /** Per-device RPC timeout in ms for periodic/explicit federated sync (default 10_000ms). */
  remoteSyncTimeoutMs?: number;
  /** Bounded wait timeout in ms when a read query triggers stale sync (default 3_000ms). */
  querySyncTimeoutMs?: number;
  /** Max items per `usage.delta` RPC page (default 500, capped at 1000). */
  deltaPageLimit?: number;
  /** Max approximate serialized byte budget per `usage.delta` RPC page (default 256 KiB, capped at 1 MiB). */
  deltaMaxBytes?: number;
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
