import { PierError } from '@ai-pier/core';
import type { PierPluginDeviceInfo, PierPluginServerHost } from '@ai-pier/core/plugin';
import {
  nonNegativeInt,
  usageLimits,
  type UsageCallRecord,
  type UsageDeltaCallItem,
  type UsageDeviceStatus,
  type UsageDeviceSyncResult,
  type UsageDeviceSyncStatus,
  type UsageFederatedSyncReport,
  type UsageNodeDeltaResponse,
  type UsagePluginOptions,
} from './model.ts';
import type { StoredDeviceSyncState, UsageStoreLike } from './store-types.ts';

export function qualifyRemoteCallKey(deviceId: string, rawCallKey: string): string {
  const prefix = `dev:${deviceId}:`;
  return rawCallKey.startsWith(prefix) ? rawCallKey : `${prefix}${rawCallKey}`;
}

export function qualifyRemoteSessionId(deviceId: string, rawSessionId: string): string {
  const prefix = `device.${deviceId}.`;
  return rawSessionId.startsWith(prefix) ? rawSessionId : `${prefix}${rawSessionId}`;
}

export function deviceHasUsagePlugin(device: PierPluginDeviceInfo): boolean {
  if (device.capabilities?.pluginCall !== true) return false;
  return device.plugins.some(
    (p) => p.id === 'usage' && (!p.methods?.length || p.methods.includes('usage.delta')),
  );
}

function classifyRpcError(err: unknown): { code: string; message: string } {
  if (err instanceof PierError) {
    return { code: err.code, message: err.message };
  }
  if (err && typeof err === 'object') {
    const rec = err as { code?: unknown; message?: unknown };
    const code = typeof rec.code === 'string' && rec.code ? rec.code : 'remote_sync_failed';
    const message = typeof rec.message === 'string' && rec.message ? rec.message : String(err);
    return { code, message };
  }
  return { code: 'remote_sync_failed', message: String(err) };
}

function mapDeltaItemToHubCall(deviceId: string, item: UsageDeltaCallItem): UsageCallRecord {
  const input = nonNegativeInt(item.inputTokens);
  const output = nonNegativeInt(item.outputTokens);
  const cacheRead = nonNegativeInt(item.cacheReadTokens);
  const cacheWrite = nonNegativeInt(item.cacheWriteTokens);
  const cacheWrite1h =
    item.cacheWrite1hTokens !== null && item.cacheWrite1hTokens !== undefined
      ? nonNegativeInt(item.cacheWrite1hTokens)
      : null;
  const reasoning =
    item.reasoningTokens !== null && item.reasoningTokens !== undefined
      ? nonNegativeInt(item.reasoningTokens)
      : null;
  const total = input + output + cacheRead + cacheWrite;
  const accuracy = item.accuracy === 'estimated' ? 'estimated' : 'exact';
  const tsMs =
    typeof item.tsMs === 'number' && Number.isFinite(item.tsMs) && item.tsMs > 0
      ? Math.floor(item.tsMs)
      : Date.now();

  return {
    callKey: qualifyRemoteCallKey(deviceId, String(item.callKey || `seq:${item.syncSeq}`)),
    tsMs,
    runtime: String(item.runtime || 'unknown'),
    channelId: String(item.channelId || 'native'),
    channelKind: item.channelKind || 'direct',
    ...(typeof item.wireApi === 'string' && item.wireApi && { wireApi: item.wireApi }),
    ...(typeof item.endpointHost === 'string' &&
      item.endpointHost && { endpointHost: item.endpointHost }),
    rawModel: String(item.rawModel || 'unknown'),
    canonicalModel: String(item.canonicalModel || 'unknown'),
    deviceId,
    sessionId: qualifyRemoteSessionId(deviceId, String(item.sessionId || 'unknown')),
    parentSessionId: item.parentSessionId
      ? qualifyRemoteSessionId(deviceId, String(item.parentSessionId))
      : null,
    projectKey: String(item.projectKey || 'unknown'),
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    cacheWrite1hTokens: cacheWrite1h,
    reasoningTokens: reasoning,
    totalTokens: total,
    accuracy,
    sourceKind: String(item.sourceKind || 'remote_sync'),
  };
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= items.length) break;
        results[idx] = await worker(items[idx]);
      }
    }),
  );
  return results;
}

export class UsageFederationSync {
  private readonly host: PierPluginServerHost;
  private readonly store: UsageStoreLike;
  private readonly options: UsagePluginOptions;
  private readonly syncIntervalMs: number;
  private readonly staleMs: number;
  private readonly rpcTimeoutMs: number;
  private readonly queryWaitTimeoutMs: number;
  private readonly deltaPageLimit: number;
  private readonly deltaMaxBytes: number;
  private readonly inFlightByDevice = new Map<string, Promise<UsageDeviceSyncResult>>();
  private syncTimer?: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(host: PierPluginServerHost, store: UsageStoreLike, options: UsagePluginOptions = {}) {
    this.host = host;
    this.store = store;
    this.options = options;
    this.syncIntervalMs =
      options.remoteSyncIntervalMs ??
      options.pollIntervalMs ??
      usageLimits.defaultRemoteSyncIntervalMs;
    this.staleMs = Math.max(0, options.remoteSyncStaleMs ?? usageLimits.defaultRemoteSyncStaleMs);
    this.rpcTimeoutMs = Math.max(
      200,
      options.remoteSyncTimeoutMs ?? usageLimits.defaultRemoteSyncTimeoutMs,
    );
    this.queryWaitTimeoutMs = Math.max(
      100,
      options.querySyncTimeoutMs ?? usageLimits.defaultQuerySyncTimeoutMs,
    );
    this.deltaPageLimit = Math.max(
      1,
      Math.min(usageLimits.maxDeltaLimit, options.deltaPageLimit ?? usageLimits.defaultDeltaLimit),
    );
    this.deltaMaxBytes = Math.max(
      4096,
      Math.min(
        usageLimits.maxDeltaMaxBytes,
        options.deltaMaxBytes ?? usageLimits.defaultDeltaMaxBytes,
      ),
    );
  }

  start() {
    if (this.closed) return;
    if (this.syncIntervalMs > 0) {
      this.syncTimer = setInterval(() => {
        if (!this.closed) {
          void this.syncDevices({ force: false }).catch((err) => {
            this.host.log('warn', 'pier.usage.periodic_federated_sync_failed', {
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }
      }, this.syncIntervalMs);
      this.syncTimer.unref?.();
    }
    if (!this.options.disableStartupScan) {
      void this.syncDevices({ force: false }).catch((err) => {
        this.host.log('warn', 'pier.usage.startup_federated_sync_failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  }

  async close() {
    this.closed = true;
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = undefined;
    }
    if (this.inFlightByDevice.size > 0) {
      await Promise.allSettled([...this.inFlightByDevice.values()]);
    }
  }

  private async listVisibleDevices(request?: unknown): Promise<PierPluginDeviceInfo[]> {
    try {
      return await this.host.listDevices(request !== undefined ? { request } : undefined);
    } catch {
      return [];
    }
  }

  private async isDeviceStale(deviceId: string, nowMs = Date.now()): Promise<boolean> {
    const prev = await this.store.getDeviceSyncState(deviceId);
    if (!prev?.lastSyncAt) return true;
    if (prev.status === 'syncing' || (prev.pendingEpoch && (prev.reconcileGeneration ?? 0) > 0)) {
      return true;
    }
    const lastMs = Date.parse(prev.lastSyncAt);
    if (!Number.isFinite(lastMs)) return true;
    return nowMs - lastMs >= this.staleMs;
  }

  async syncSingleDevice(
    device: PierPluginDeviceInfo,
    opts: {
      full?: boolean;
      forceScan?: boolean;
      timeoutMs?: number;
      request?: unknown;
    } = {},
  ): Promise<UsageDeviceSyncResult> {
    // Strictly serialize concurrent full syncs for the same device: loop until no other sync
    // owns `inFlightByDevice`, then synchronously claim the slot before yielding.
    while (true) {
      const existing = this.inFlightByDevice.get(device.id);
      if (!existing) break;
      if (!opts.full) return existing;
      await existing.catch(() => {});
    }

    const promise = this.executeDeviceSync(device, opts);
    this.inFlightByDevice.set(device.id, promise);
    try {
      return await promise;
    } finally {
      if (this.inFlightByDevice.get(device.id) === promise) {
        this.inFlightByDevice.delete(device.id);
      }
    }
  }

  private async executeDeviceSync(
    device: PierPluginDeviceInfo,
    opts: {
      full?: boolean;
      forceScan?: boolean;
      timeoutMs?: number;
      request?: unknown;
    },
  ): Promise<UsageDeviceSyncResult> {
    const started = performance.now();
    const prev = await this.store.getDeviceSyncState(device.id);
    const nowIso = new Date().toISOString();

    if (!device.online) {
      const status: UsageDeviceSyncStatus = prev?.lastSuccessAt ? 'offline_cached' : 'offline';
      await this.store.upsertDeviceSyncState({
        deviceId: device.id,
        deviceName: device.name,
        role: device.role,
        isLocal: false,
        ownerId: device.ownerId ?? prev?.ownerId ?? null,
        platform: device.platform ?? prev?.platform ?? null,
        lastCursor: prev?.lastCursor ?? 0,
        nodeEpoch: prev?.nodeEpoch ?? null,
        pendingEpoch: prev?.pendingEpoch ?? null,
        pendingCursor: prev?.pendingCursor ?? 0,
        reconcileGeneration: prev?.reconcileGeneration ?? 0,
        lastSyncAt: prev?.lastSyncAt ?? null,
        lastSuccessAt: prev?.lastSuccessAt ?? null,
        lastSeenAt: device.lastSeen ?? prev?.lastSeenAt ?? null,
        lastSyncDurationMs: prev?.lastSyncDurationMs ?? null,
        callsSyncedTotal: prev?.callsSyncedTotal ?? 0,
        filesTracked: prev?.filesTracked ?? 0,
        runtimesScanned: prev?.runtimesScanned ?? [],
        lastError: null,
        lastErrorCode: null,
        status,
      });
      return {
        deviceId: device.id,
        name: device.name,
        online: false,
        status,
        callsUpserted: 0,
        pagesFetched: 0,
        durationMs: Number((performance.now() - started).toFixed(2)),
        lastSyncedAt: prev?.lastSuccessAt ?? null,
      };
    }

    if (!deviceHasUsagePlugin(device)) {
      await this.store.upsertDeviceSyncState({
        deviceId: device.id,
        deviceName: device.name,
        role: device.role,
        isLocal: false,
        ownerId: device.ownerId ?? prev?.ownerId ?? null,
        platform: device.platform ?? prev?.platform ?? null,
        lastCursor: prev?.lastCursor ?? 0,
        nodeEpoch: prev?.nodeEpoch ?? null,
        pendingEpoch: prev?.pendingEpoch ?? null,
        pendingCursor: prev?.pendingCursor ?? 0,
        reconcileGeneration: prev?.reconcileGeneration ?? 0,
        lastSyncAt: nowIso,
        lastSuccessAt: prev?.lastSuccessAt ?? null,
        lastSeenAt: device.lastSeen ?? nowIso,
        lastSyncDurationMs: Number((performance.now() - started).toFixed(2)),
        callsSyncedTotal: prev?.callsSyncedTotal ?? 0,
        filesTracked: prev?.filesTracked ?? 0,
        runtimesScanned: prev?.runtimesScanned ?? [],
        lastError: null,
        lastErrorCode: 'plugin_unavailable_on_device',
        status: 'unsupported',
      });
      return {
        deviceId: device.id,
        name: device.name,
        online: true,
        status: 'unsupported',
        callsUpserted: 0,
        pagesFetched: 0,
        durationMs: Number((performance.now() - started).toFixed(2)),
        lastSyncedAt: prev?.lastSuccessAt ?? null,
      };
    }

    const timeoutMs = opts.timeoutMs ?? this.rpcTimeoutMs;
    const allocateGeneration = async (): Promise<number> => {
      if (this.store.allocateReconcileGeneration) {
        return await this.store.allocateReconcileGeneration();
      }
      return Math.max((prev?.reconcileGeneration ?? 0) + 1, Date.now());
    };

    const resumingReconcile =
      !opts.full && Boolean(prev?.pendingEpoch) && (prev?.reconcileGeneration ?? 0) > 0;
    const prevCommittedEpoch = prev?.nodeEpoch ?? null;
    const prevCommittedCursor = prev?.lastCursor ?? 0;
    const prevPersistedGen = prev?.reconcileGeneration ?? 0;

    let reconciling = Boolean(opts.full) || resumingReconcile;
    let reconcileGeneration = resumingReconcile
      ? prevPersistedGen
      : opts.full
        ? await allocateGeneration()
        : 0;
    let pendingEpoch: string | null = resumingReconcile
      ? prev?.pendingEpoch && prev.pendingEpoch !== '__pending__'
        ? prev.pendingEpoch
        : null
      : null;
    let cursor = opts.full
      ? 0
      : resumingReconcile
        ? (prev?.pendingCursor ?? 0)
        : prevCommittedCursor;
    let currentEpoch: string | null = resumingReconcile ? pendingEpoch : prevCommittedEpoch;
    let totalCallsUpserted = 0;
    let pagesFetched = 0;
    let filesTracked = prev?.filesTracked ?? 0;
    let runtimesScanned = prev?.runtimesScanned ?? [];
    let completedEpochStream = false;
    let supersededByNewerGen = false;

    const claimOrUpdateReconcileState = async (
      overrides: Partial<StoredDeviceSyncState> & {
        pendingEpoch?: string | null;
        pendingCursor?: number;
        status: UsageDeviceSyncStatus;
      },
    ): Promise<boolean> => {
      const state: StoredDeviceSyncState = {
        deviceId: device.id,
        deviceName: device.name,
        role: device.role,
        isLocal: false,
        ownerId: device.ownerId ?? prev?.ownerId ?? null,
        platform: device.platform ?? prev?.platform ?? null,
        lastCursor: prevCommittedCursor,
        nodeEpoch: prevCommittedEpoch,
        pendingEpoch: overrides.pendingEpoch ?? pendingEpoch ?? '__pending__',
        pendingCursor: overrides.pendingCursor ?? cursor,
        reconcileGeneration,
        lastSyncAt: overrides.lastSyncAt ?? nowIso,
        lastSuccessAt: prev?.lastSuccessAt ?? null,
        lastSeenAt: overrides.lastSeenAt ?? device.lastSeen ?? prev?.lastSeenAt ?? null,
        lastSyncDurationMs: overrides.lastSyncDurationMs ?? prev?.lastSyncDurationMs ?? null,
        callsSyncedTotal:
          overrides.callsSyncedTotal ?? (prev?.callsSyncedTotal ?? 0) + totalCallsUpserted,
        filesTracked,
        runtimesScanned,
        lastError: overrides.lastError ?? null,
        lastErrorCode: overrides.lastErrorCode ?? null,
        status: overrides.status,
      };
      if (!this.store.beginDeviceEpochReconcile) {
        await this.store.upsertDeviceSyncState(state);
        return true;
      }
      return await this.store.beginDeviceEpochReconcile(device.id, reconcileGeneration, state);
    };

    try {
      if (reconciling && !(await claimOrUpdateReconcileState({ status: 'syncing' }))) {
        return {
          deviceId: device.id,
          name: device.name,
          online: true,
          status: 'syncing',
          callsUpserted: 0,
          pagesFetched: 0,
          durationMs: Number((performance.now() - started).toFixed(2)),
          lastSyncedAt: prev?.lastSuccessAt ?? null,
        };
      }

      for (let page = 0; page < usageLimits.maxSyncPagesPerRound; page++) {
        if (this.closed) break;
        const isFirstCall = pagesFetched === 0;
        const res = await this.host.callDevicePlugin<UsageNodeDeltaResponse>(
          device.id,
          'usage',
          'usage.delta',
          {
            sinceCursor: cursor,
            limit: this.deltaPageLimit,
            maxBytes: this.deltaMaxBytes,
            scan: isFirstCall,
            forceScan: isFirstCall && Boolean(opts.forceScan),
            fullRescan: isFirstCall && Boolean(opts.full),
          },
          {
            timeoutMs,
            ...(opts.request !== undefined && { request: opts.request }),
          },
        );
        pagesFetched++;

        if (!res || typeof res !== 'object' || !Array.isArray(res.calls)) {
          throw new PierError('invalid_remote_response', '远端设备返回的用量增量结构无效。', 502);
        }

        const remoteEpoch = typeof res.epoch === 'string' && res.epoch ? res.epoch : currentEpoch;
        if (reconciling) {
          if (!pendingEpoch && remoteEpoch) {
            pendingEpoch = remoteEpoch;
            if (
              !(await claimOrUpdateReconcileState({
                pendingEpoch,
                pendingCursor: cursor,
                status: 'syncing',
              }))
            ) {
              supersededByNewerGen = true;
              break;
            }
          } else if (remoteEpoch && pendingEpoch && remoteEpoch !== pendingEpoch) {
            // Remote node rolled to a newer epoch mid-reconcile: start a fresh generation from 0.
            reconcileGeneration = await allocateGeneration();
            pendingEpoch = remoteEpoch;
            currentEpoch = remoteEpoch;
            cursor = 0;
            if (
              !(await claimOrUpdateReconcileState({
                pendingEpoch,
                pendingCursor: 0,
                status: 'syncing',
              }))
            ) {
              supersededByNewerGen = true;
              break;
            }
            continue;
          }
          currentEpoch = remoteEpoch ?? pendingEpoch;
        } else if (prevCommittedEpoch && remoteEpoch && remoteEpoch !== prevCommittedEpoch) {
          // Node epoch changed (e.g. file truncation or full rescan on node): begin durable reconcile.
          reconciling = true;
          reconcileGeneration = await allocateGeneration();
          pendingEpoch = remoteEpoch;
          currentEpoch = remoteEpoch;
          const prevBeforeReset = cursor;
          cursor = 0;
          if (
            !(await claimOrUpdateReconcileState({
              pendingEpoch,
              pendingCursor: 0,
              status: 'syncing',
            }))
          ) {
            supersededByNewerGen = true;
            break;
          }
          if (prevBeforeReset > 0) {
            continue;
          }
        } else {
          currentEpoch = remoteEpoch;
        }

        if (res.coverage) {
          filesTracked = nonNegativeInt(res.coverage.filesTracked);
          if (Array.isArray(res.coverage.runtimesScanned)) {
            runtimesScanned = res.coverage.runtimesScanned.filter(
              (x): x is string => typeof x === 'string',
            );
          }
        }

        const mapped: UsageCallRecord[] = res.calls.map((item) =>
          mapDeltaItemToHubCall(device.id, item),
        );

        const upserted = await this.store.upsertCalls(
          mapped,
          reconciling
            ? {
                syncGeneration: reconcileGeneration,
                exactReplace: true,
                deviceIdForGenFence: device.id,
              }
            : {
                deviceIdForGenFence: device.id,
                expectedIdleGeneration: prevPersistedGen,
              },
        );
        totalCallsUpserted += upserted;

        const prevCursor = cursor;
        const reportedNext = nonNegativeInt(res.nextCursor);
        if (reportedNext > cursor) {
          cursor = reportedNext;
        } else if (res.calls.length > 0) {
          const maxSeq = Math.max(...res.calls.map((c) => nonNegativeInt(c.syncSeq)));
          if (maxSeq > cursor) cursor = maxSeq;
        }

        if (!res.hasMore) {
          completedEpochStream = true;
          break;
        }
        if (res.calls.length === 0 || cursor <= prevCursor) {
          // Safety guard against non-advancing cursor loops.
          break;
        }
      }

      const durationMs = Number((performance.now() - started).toFixed(2));
      const completedAt = new Date().toISOString();

      if (supersededByNewerGen) {
        return {
          deviceId: device.id,
          name: device.name,
          online: true,
          status: 'syncing',
          callsUpserted: totalCallsUpserted,
          pagesFetched,
          durationMs,
          lastSyncedAt: prev?.lastSuccessAt ?? null,
        };
      }

      if (reconciling && completedEpochStream) {
        const finalEpoch = pendingEpoch ?? currentEpoch ?? null;
        const syncedState: StoredDeviceSyncState = {
          deviceId: device.id,
          deviceName: device.name,
          role: device.role,
          isLocal: false,
          ownerId: device.ownerId ?? prev?.ownerId ?? null,
          platform: device.platform ?? prev?.platform ?? null,
          lastCursor: cursor,
          nodeEpoch: finalEpoch,
          pendingEpoch: null,
          pendingCursor: 0,
          reconcileGeneration,
          lastSyncAt: completedAt,
          lastSuccessAt: completedAt,
          lastSeenAt: device.lastSeen ?? completedAt,
          lastSyncDurationMs: durationMs,
          callsSyncedTotal: (prev?.callsSyncedTotal ?? 0) + totalCallsUpserted,
          filesTracked,
          runtimesScanned,
          lastError: null,
          lastErrorCode: null,
          status: 'synced',
        };
        if (this.store.commitDeviceEpochReconcile) {
          const commitRes = await this.store.commitDeviceEpochReconcile(
            device.id,
            reconcileGeneration,
            syncedState,
          );
          if (!commitRes.committed) {
            return {
              deviceId: device.id,
              name: device.name,
              online: true,
              status: 'syncing',
              callsUpserted: totalCallsUpserted,
              pagesFetched,
              durationMs,
              lastSyncedAt: prev?.lastSuccessAt ?? null,
            };
          }
        } else {
          await this.store.upsertDeviceSyncState(syncedState);
        }
        return {
          deviceId: device.id,
          name: device.name,
          online: true,
          status: 'synced',
          callsUpserted: totalCallsUpserted,
          pagesFetched,
          durationMs,
          lastSyncedAt: completedAt,
        };
      }

      if (reconciling && !completedEpochStream) {
        // Multi-round epoch reconcile still has more pages (or stopped early): atomically update
        // pending progress ONLY if this generation is still the active generation in DB.
        await claimOrUpdateReconcileState({
          pendingEpoch: pendingEpoch ?? currentEpoch ?? '__pending__',
          pendingCursor: cursor,
          lastSyncAt: completedAt,
          lastSeenAt: device.lastSeen ?? completedAt,
          lastSyncDurationMs: durationMs,
          status: 'syncing',
        });
        return {
          deviceId: device.id,
          name: device.name,
          online: true,
          status: 'syncing',
          callsUpserted: totalCallsUpserted,
          pagesFetched,
          durationMs,
          lastSyncedAt: prev?.lastSuccessAt ?? null,
        };
      }

      if (!completedEpochStream) {
        // Non-reconcile initial or large incremental sync hit the 50-page round budget with
        // `hasMore=true`: keep status='syncing' until the stream reaches the final page, guarded
        // so a concurrent full reconcile can never be clobbered.
        await this.store.upsertDeviceSyncState({
          deviceId: device.id,
          deviceName: device.name,
          role: device.role,
          isLocal: false,
          ownerId: device.ownerId ?? prev?.ownerId ?? null,
          platform: device.platform ?? prev?.platform ?? null,
          lastCursor: cursor,
          nodeEpoch: currentEpoch ?? null,
          pendingEpoch: null,
          pendingCursor: 0,
          reconcileGeneration: prevPersistedGen,
          guardIdleGeneration: prevPersistedGen,
          lastSyncAt: completedAt,
          lastSuccessAt: prev?.lastSuccessAt ?? null,
          lastSeenAt: device.lastSeen ?? completedAt,
          lastSyncDurationMs: durationMs,
          callsSyncedTotal: (prev?.callsSyncedTotal ?? 0) + totalCallsUpserted,
          filesTracked,
          runtimesScanned,
          lastError: null,
          lastErrorCode: null,
          status: 'syncing',
        });
        return {
          deviceId: device.id,
          name: device.name,
          online: true,
          status: 'syncing',
          callsUpserted: totalCallsUpserted,
          pagesFetched,
          durationMs,
          lastSyncedAt: prev?.lastSuccessAt ?? null,
        };
      }

      await this.store.upsertDeviceSyncState({
        deviceId: device.id,
        deviceName: device.name,
        role: device.role,
        isLocal: false,
        ownerId: device.ownerId ?? prev?.ownerId ?? null,
        platform: device.platform ?? prev?.platform ?? null,
        lastCursor: cursor,
        nodeEpoch: currentEpoch ?? null,
        pendingEpoch: null,
        pendingCursor: 0,
        reconcileGeneration: prevPersistedGen,
        guardIdleGeneration: prevPersistedGen,
        lastSyncAt: completedAt,
        lastSuccessAt: completedAt,
        lastSeenAt: device.lastSeen ?? completedAt,
        lastSyncDurationMs: durationMs,
        callsSyncedTotal: (prev?.callsSyncedTotal ?? 0) + totalCallsUpserted,
        filesTracked,
        runtimesScanned,
        lastError: null,
        lastErrorCode: null,
        status: 'synced',
      });
      const postIncremental = await this.store.getDeviceSyncState(device.id);
      if (
        postIncremental &&
        (Boolean(postIncremental.pendingEpoch) ||
          (postIncremental.reconcileGeneration ?? 0) !== prevPersistedGen)
      ) {
        return {
          deviceId: device.id,
          name: device.name,
          online: true,
          status: 'syncing',
          callsUpserted: totalCallsUpserted,
          pagesFetched,
          durationMs,
          lastSyncedAt: prev?.lastSuccessAt ?? null,
        };
      }

      return {
        deviceId: device.id,
        name: device.name,
        online: true,
        status: 'synced',
        callsUpserted: totalCallsUpserted,
        pagesFetched,
        durationMs,
        lastSyncedAt: completedAt,
      };
    } catch (err) {
      const durationMs = Number((performance.now() - started).toFixed(2));
      const { code, message } = classifyRpcError(err);
      const status: UsageDeviceSyncStatus =
        code === 'plugin_unavailable_on_device'
          ? 'unsupported'
          : code === 'device_offline'
            ? prev?.lastSuccessAt
              ? 'offline_cached'
              : 'offline'
            : 'error';
      const failedAt = new Date().toISOString();
      if (reconciling) {
        await claimOrUpdateReconcileState({
          pendingEpoch: pendingEpoch ?? currentEpoch ?? '__pending__',
          pendingCursor: cursor,
          lastSyncAt: failedAt,
          lastSeenAt: device.lastSeen ?? prev?.lastSeenAt ?? null,
          lastSyncDurationMs: durationMs,
          lastError: status === 'error' ? message : null,
          lastErrorCode: code,
          status,
        });
      } else {
        await this.store.upsertDeviceSyncState({
          deviceId: device.id,
          deviceName: device.name,
          role: device.role,
          isLocal: false,
          ownerId: device.ownerId ?? prev?.ownerId ?? null,
          platform: device.platform ?? prev?.platform ?? null,
          lastCursor: cursor,
          nodeEpoch: currentEpoch ?? prevCommittedEpoch,
          pendingEpoch: null,
          pendingCursor: 0,
          reconcileGeneration: prevPersistedGen,
          guardIdleGeneration: prevPersistedGen,
          lastSyncAt: failedAt,
          lastSuccessAt: prev?.lastSuccessAt ?? null,
          lastSeenAt: device.lastSeen ?? prev?.lastSeenAt ?? null,
          lastSyncDurationMs: durationMs,
          callsSyncedTotal: (prev?.callsSyncedTotal ?? 0) + totalCallsUpserted,
          filesTracked,
          runtimesScanned,
          lastError: status === 'error' ? message : null,
          lastErrorCode: code,
          status,
        });
      }
      this.host.log('warn', 'pier.usage.remote_sync_failed', {
        deviceId: device.id,
        code,
        error: message,
        durationMs,
      });
      return {
        deviceId: device.id,
        name: device.name,
        online: status !== 'offline' && status !== 'offline_cached',
        status,
        callsUpserted: totalCallsUpserted,
        pagesFetched,
        durationMs,
        lastSyncedAt: prev?.lastSuccessAt ?? null,
        ...(status === 'error' && { error: message, errorCode: code }),
      };
    }
  }

  async syncDevices(
    opts: {
      force?: boolean;
      full?: boolean;
      deviceId?: string;
      timeoutMs?: number;
      request?: unknown;
    } = {},
  ): Promise<UsageFederatedSyncReport> {
    const started = performance.now();
    const visible = await this.listVisibleDevices(opts.request);
    const remotes = visible.filter((d) => !d.local && (!opts.deviceId || d.id === opts.deviceId));
    const nowMs = Date.now();

    const targets: PierPluginDeviceInfo[] = [];
    for (const d of remotes) {
      if (!d.online || opts.force || opts.full || (await this.isDeviceStale(d.id, nowMs))) {
        targets.push(d);
      }
    }

    const results = await runWithConcurrency(
      targets,
      usageLimits.maxConcurrentDeviceSync,
      (device) =>
        this.syncSingleDevice(device, {
          full: opts.full,
          forceScan: opts.force || opts.full,
          timeoutMs: opts.timeoutMs,
          request: opts.request,
        }),
    );

    const syncedAt = new Date().toISOString();
    if (results.some((r) => r.status === 'synced')) {
      await this.store.setMeta('last_federated_sync_at', syncedAt);
    }

    return {
      syncedAt,
      durationMs: Number((performance.now() - started).toFixed(2)),
      devicesChecked: results.length,
      devicesSynced: results.filter((r) => r.status === 'synced').length,
      devicesOffline: results.filter((r) => r.status === 'offline' || r.status === 'offline_cached')
        .length,
      devicesFailed: results.filter((r) => r.status === 'error').length,
      devicesUnsupported: results.filter((r) => r.status === 'unsupported').length,
      remoteCallsUpserted: results.reduce((sum, r) => sum + r.callsUpserted, 0),
      results,
    };
  }

  /**
   * Ensure remote device data is reasonably fresh before answering a read query.
   * - Fresh cache (within `staleMs`): zero RPC wait (< 0.2ms).
   * - Explicit `refresh: true`: awaits full sync up to `rpcTimeoutMs`.
   * - Stale cache on passive read: awaits bounded `queryWaitTimeoutMs` while sync continues cleanly in background.
   */
  async ensureFreshForQuery(
    opts: { refresh?: boolean; device?: string; request?: unknown } = {},
  ): Promise<void> {
    if (this.closed) return;
    const visible = await this.listVisibleDevices(opts.request);
    const onlineRemotes = visible.filter(
      (d) =>
        !d.local && d.online && deviceHasUsagePlugin(d) && (!opts.device || d.id === opts.device),
    );
    if (onlineRemotes.length === 0) return;

    const nowMs = Date.now();
    let needsSync = Boolean(opts.refresh);
    if (!needsSync) {
      for (const d of onlineRemotes) {
        if (await this.isDeviceStale(d.id, nowMs)) {
          needsSync = true;
          break;
        }
      }
    }
    if (!needsSync) return;

    const syncPromise = this.syncDevices({
      force: Boolean(opts.refresh),
      deviceId: opts.device,
      timeoutMs: this.rpcTimeoutMs,
      request: opts.request,
    }).catch(() => {});

    if (opts.refresh) {
      await syncPromise;
      return;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        syncPromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.queryWaitTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async buildDeviceStatuses(
    opts: {
      request?: unknown;
      visibleSessionIds?: readonly string[];
      localDeviceId?: string;
      nowMs?: number;
    } = {},
  ): Promise<{
    devices: UsageDeviceStatus[];
    devicesById: Map<string, UsageDeviceStatus>;
    lastFederatedSyncAt: string | null;
  }> {
    const visible = await this.listVisibleDevices(opts.request);
    const storedStates = new Map<string, StoredDeviceSyncState>(
      (await this.store.listDeviceSyncStates()).map((s) => [s.deviceId, s]),
    );
    const totals30d = await this.store.queryDevice30dTotals({
      visibleSessionIds: opts.visibleSessionIds,
      nowMs: opts.nowMs,
    });
    const localLastScanAt = await this.store.getMeta('last_scan_at');
    const lastFederatedSyncAt = await this.store.getMeta('last_federated_sync_at');

    const map = new Map<string, UsageDeviceStatus>();
    const isRestrictedUser = opts.visibleSessionIds !== undefined;

    for (const d of visible) {
      const stored = storedStates.get(d.id);
      const t30 = totals30d.get(d.id);
      const hasUsage = d.local ? true : deviceHasUsagePlugin(d);
      let syncStatus: UsageDeviceSyncStatus;
      if (d.local) {
        syncStatus = 'local';
      } else if (!d.online) {
        syncStatus =
          stored?.lastSuccessAt || (t30 && t30.callCount > 0) ? 'offline_cached' : 'offline';
      } else if (!hasUsage) {
        syncStatus = 'unsupported';
      } else if (
        this.inFlightByDevice.has(d.id) ||
        stored?.status === 'syncing' ||
        (Boolean(stored?.pendingEpoch) && (stored?.reconcileGeneration ?? 0) > 0)
      ) {
        syncStatus = 'syncing';
      } else if (stored?.status === 'error') {
        syncStatus = 'error';
      } else if (stored?.lastSuccessAt) {
        syncStatus = 'synced';
      } else {
        syncStatus = 'pending';
      }

      map.set(d.id, {
        deviceId: d.id,
        name: d.name,
        role: d.role,
        local: d.local,
        online: d.online,
        hasUsagePlugin: hasUsage,
        syncStatus,
        lastSyncedAt: d.local
          ? (stored?.lastSuccessAt ?? localLastScanAt)
          : (stored?.lastSuccessAt ?? null),
        lastSeenAt: d.local
          ? (localLastScanAt ?? new Date().toISOString())
          : (d.lastSeen ?? stored?.lastSeenAt ?? null),
        lastSyncDurationMs: stored?.lastSyncDurationMs ?? null,
        filesTracked: stored?.filesTracked ?? 0,
        runtimesScanned: stored?.runtimesScanned ?? [],
        callsSyncedTotal: stored?.callsSyncedTotal ?? t30?.callCount ?? 0,
        totalTokens30d: t30?.totalTokens ?? 0,
        callCount30d: t30?.callCount ?? 0,
        ...(syncStatus === 'error' && stored?.lastError && { error: stored.lastError }),
        ...(syncStatus === 'error' && stored?.lastErrorCode && { errorCode: stored.lastErrorCode }),
      });
    }

    // For admin view, surface any historical cached devices that still have stored usage rows.
    if (!isRestrictedUser) {
      for (const deviceId of await this.store.listHistoricalDeviceIds()) {
        if (map.has(deviceId)) continue;
        // Avoid duplicating legacy 'local' row if the real local Hub device already covers it and 'local' has 0 rows.
        const t30 = totals30d.get(deviceId);
        const stored = storedStates.get(deviceId);
        if (
          deviceId === 'local' &&
          opts.localDeviceId &&
          opts.localDeviceId !== 'local' &&
          !t30?.callCount
        ) {
          continue;
        }
        const isLocalLegacy = deviceId === 'local';
        map.set(deviceId, {
          deviceId,
          name: stored?.deviceName ?? (isLocalLegacy ? 'Local' : deviceId),
          role: stored?.role ?? (isLocalLegacy ? 'hub' : 'node'),
          local: isLocalLegacy,
          online: isLocalLegacy,
          hasUsagePlugin: true,
          syncStatus: isLocalLegacy ? 'local' : 'offline_cached',
          lastSyncedAt: stored?.lastSuccessAt ?? (isLocalLegacy ? localLastScanAt : null),
          lastSeenAt: stored?.lastSeenAt ?? null,
          lastSyncDurationMs: stored?.lastSyncDurationMs ?? null,
          filesTracked: stored?.filesTracked ?? 0,
          runtimesScanned: stored?.runtimesScanned ?? [],
          callsSyncedTotal: stored?.callsSyncedTotal ?? t30?.callCount ?? 0,
          totalTokens30d: t30?.totalTokens ?? 0,
          callCount30d: t30?.callCount ?? 0,
        });
      }
    }

    const devices = [...map.values()].sort((a, b) => {
      if (a.local !== b.local) return a.local ? -1 : 1;
      if (a.online !== b.online) return a.online ? -1 : 1;
      const diff = (b.totalTokens30d ?? 0) - (a.totalTokens30d ?? 0);
      if (diff !== 0) return diff;
      return a.name.localeCompare(b.name);
    });

    return { devices, devicesById: map, lastFederatedSyncAt };
  }
}
