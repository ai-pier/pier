import type { ProviderProfile } from '@ai-pier/core';
import type { UsageObservabilityChannelAggregateRow } from './observability-model.ts';
import type { SessionHealthSourceInfo } from './session-health-disk.ts';
import type {
  UsageCallRecord,
  UsageChannelsResponse,
  UsageDeltaCallItem,
  UsageDeviceStatus,
  UsageDeviceSyncStatus,
  UsageFilterParams,
  UsageSessionCallItem,
  UsageSessionResponse,
  UsageSessionsQuery,
  UsageSessionsResponse,
  UsageSummaryQuery,
  UsageSummaryResponse,
  UsageTimeseriesQuery,
  UsageTimeseriesResponse,
} from './model.ts';

export type MaybePromise<T> = T | Promise<T>;

export interface ScanWatermark {
  filePath: string;
  runtime: string;
  rootDir: string;
  inode: string;
  byteOffset: number;
  fileSize: number;
  mtimeMs: number;
  parserStateJson: string | null;
  updatedAt: string;
}

export interface StoredDeviceSyncState {
  deviceId: string;
  deviceName: string;
  role: 'hub' | 'node';
  isLocal: boolean;
  ownerId: string | null;
  platform: string | null;
  lastCursor: number;
  nodeEpoch: string | null;
  /** Target epoch currently undergoing a multi-page full reconciliation (null when idle). */
  pendingEpoch?: string | null;
  /** Cursor within the in-progress full epoch reconciliation. */
  pendingCursor?: number;
  /** Monotonic generation tag assigned to calls observed during the active epoch reconciliation. */
  reconcileGeneration?: number;
  /**
   * Optional optimistic idle guard for non-reconcile incremental state writes:
   * when set, the store atomically verifies `reconcile_generation === guardIdleGeneration && pending_epoch IS NULL`
   * before updating so a slow incremental sync can never clobber a concurrent full reconcile.
   */
  guardIdleGeneration?: number;
  lastSyncAt: string | null;
  lastSuccessAt: string | null;
  lastSeenAt: string | null;
  lastSyncDurationMs: number | null;
  callsSyncedTotal: number;
  filesTracked: number;
  runtimesScanned: string[];
  lastError: string | null;
  lastErrorCode: string | null;
  status: UsageDeviceSyncStatus;
}

export interface UsageFileCommitInput {
  filePath: string;
  watermark: ScanWatermark;
  calls: readonly UsageCallRecord[];
  /** Authoritative full-file set (truncated file or full rescan): prunes old calls for `filePath` not in `calls`. */
  replaceAllForFile?: boolean;
  /** Optional source kind to purge before upserting (e.g. Codex switching from `token_count` to `token_usage_record`). */
  purgeSourceKind?: string;
}

export interface UsageFileCommitResult {
  callsUpserted: number;
  callsDeleted: number;
}

export interface UsageUpsertCallsOptions {
  syncGeneration?: number;
  /** In epoch reconcile mode, overwrite existing call metrics/dims with authoritative node values instead of field-wise MAX. */
  exactReplace?: boolean;
  /** Device ID whose active `reconcile_generation` must match `syncGeneration` (or idle guard) to block stale concurrent writers. */
  deviceIdForGenFence?: string;
  /** For non-reconcile incremental upserts: require `reconcile_generation === expectedIdleGeneration && pending_epoch IS NULL`. */
  expectedIdleGeneration?: number;
}

export interface UsageEpochReconcileCommitResult {
  removed: number;
  committed: boolean;
}

export interface QueryScopeOptions {
  /** Undefined for admin (unrestricted); array of permitted Pier session IDs for `role: 'user'`. */
  visibleSessionIds?: readonly string[];
  providersById?: ReadonlyMap<string, ProviderProfile>;
  devicesById?: ReadonlyMap<string, UsageDeviceStatus>;
  devices?: UsageDeviceStatus[];
  lastFederatedSyncAt?: string | null;
  nowMs?: number;
}

export interface UsageNodeStatusSnapshot {
  epoch: string;
  latestCursor: number;
  totalCalls: number;
  filesTracked: number;
  runtimesScanned: string[];
  lastScanAt: string | null;
  oldestTsMs: number | null;
  newestTsMs: number | null;
}

export interface UsageDeltaQueryResult {
  epoch: string;
  calls: UsageDeltaCallItem[];
  nextCursor: number;
  latestCursor: number;
  hasMore: boolean;
  truncatedPage: boolean;
}

export interface UsagePruneResult {
  prunedCalls: number;
  prunedHourRollups: number;
  prunedDayRollups: number;
}

export interface UsageStoreLike {
  close(): MaybePromise<void>;
  setMeta(key: string, value: string): MaybePromise<void>;
  getMeta(key: string): MaybePromise<string | null>;
  getEpoch(): MaybePromise<string>;
  bumpEpoch(): MaybePromise<string>;
  getLatestSyncSeq(): MaybePromise<number>;
  getNodeStatusSnapshot(): MaybePromise<UsageNodeStatusSnapshot>;
  queryDelta(opts?: {
    sinceCursor?: number;
    sinceTimestamp?: number;
    limit?: number;
    maxBytes?: number;
  }): MaybePromise<UsageDeltaQueryResult>;
  upsertDeviceSyncState(state: StoredDeviceSyncState): MaybePromise<void>;
  getDeviceSyncState(deviceId: string): MaybePromise<StoredDeviceSyncState | undefined>;
  listDeviceSyncStates(): MaybePromise<StoredDeviceSyncState[]>;
  listHistoricalDeviceIds(): MaybePromise<string[]>;
  queryDevice30dTotals(opts?: {
    visibleSessionIds?: readonly string[];
    nowMs?: number;
  }): MaybePromise<Map<string, { totalTokens: number; callCount: number }>>;
  getWatermark(filePath: string): MaybePromise<ScanWatermark | undefined>;
  saveWatermark(wm: ScanWatermark): MaybePromise<void>;
  resetAllWatermarks(): MaybePromise<void>;
  deleteCallsBySourceFile(sourceFile: string, sourceKind?: string): MaybePromise<number>;
  commitFileScan?(input: UsageFileCommitInput): MaybePromise<UsageFileCommitResult>;
  allocateReconcileGeneration?(): MaybePromise<number>;
  beginDeviceEpochReconcile?(
    deviceId: string,
    reconcileGeneration: number,
    state: StoredDeviceSyncState,
  ): MaybePromise<boolean>;
  commitDeviceEpochReconcile?(
    deviceId: string,
    reconcileGeneration: number,
    nextState: StoredDeviceSyncState,
  ): MaybePromise<UsageEpochReconcileCommitResult>;
  pruneDeviceCallsExcept(deviceId: string, keepCallKeys: ReadonlySet<string>): MaybePromise<number>;
  deleteCallsByDevice(deviceId: string): MaybePromise<number>;
  upsertCalls(
    records: readonly UsageCallRecord[],
    opts?: UsageUpsertCallsOptions,
  ): MaybePromise<number>;
  pruneRetention(
    nowMs?: number,
    opts?: {
      hotRetentionDays?: number;
      hourRollupRetentionDays?: number;
      dayRollupRetentionDays?: number;
    },
  ): MaybePromise<UsagePruneResult>;
  querySummary(
    query: UsageSummaryQuery,
    opts?: QueryScopeOptions,
  ): MaybePromise<UsageSummaryResponse>;
  queryTimeseries(
    query: UsageTimeseriesQuery,
    opts?: QueryScopeOptions,
  ): MaybePromise<UsageTimeseriesResponse>;
  querySession(
    sessionId: string,
    opts?: {
      includeSubagents?: boolean;
      limit?: number;
      device?: string;
      skipCache?: boolean;
      providersById?: ReadonlyMap<string, ProviderProfile>;
      devicesById?: ReadonlyMap<string, UsageDeviceStatus>;
      devices?: UsageDeviceStatus[];
    },
  ): MaybePromise<UsageSessionResponse>;
  getSessionSourceInfo?(
    sessionId: string,
    opts?: { device?: string },
  ): MaybePromise<SessionHealthSourceInfo | undefined>;
  querySessions(
    query: UsageSessionsQuery,
    opts?: QueryScopeOptions,
  ): MaybePromise<UsageSessionsResponse>;
  queryChannels(
    opts?: QueryScopeOptions & { device?: string },
  ): MaybePromise<UsageChannelsResponse>;
  queryCallsForExport(
    query: UsageFilterParams,
    opts?: QueryScopeOptions,
    limit?: number,
  ): MaybePromise<UsageSessionCallItem[]>;
  queryObservabilityChannels?(
    filter: UsageFilterParams,
    sinceMs: number,
    untilMs: number,
    opts?: QueryScopeOptions & { exclusiveUntil?: boolean },
  ): MaybePromise<UsageObservabilityChannelAggregateRow[]>;
}
