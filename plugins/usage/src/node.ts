import { join } from 'node:path';
import { z } from 'zod';
import { PierError, type ProviderProfile } from '@ai-pier/core';
import type { PierNodePluginHost, PluginRuntimeRoot } from '@ai-pier/core/plugin';
import { ProjectKeyResolver } from './attribution.ts';
import {
  usageAccuracies,
  usageGroupByValues,
  usageLimits,
  usageRangePresets,
  type UsageNodeDeltaResponse,
  type UsageNodeStatusResponse,
  type UsagePluginOptions,
  type UsageRescanResult,
  type UsageSummaryQuery,
} from './model.ts';
import {
  discoverDefaultHomeRuntimeRoots,
  getLocalServerBridge,
  normalizeRuntimeRoot,
  parseConfiguredRuntimeRoots,
  scanRuntimeRootsIntoStore,
  subscribeLocalServerBridge,
  type LocalServerBridgeContext,
} from './scanner.ts';
import { UsageStore } from './store.ts';
import type { UsageStoreLike } from './store-types.ts';
import { registerQuotaNode } from './quota-node.ts';

const statusParamsSchema = z
  .strictObject({
    scan: z.boolean().optional(),
  })
  .optional();

const deltaParamsSchema = z
  .strictObject({
    sinceCursor: z.number().int().min(0).optional(),
    sinceTimestamp: z.number().int().min(0).optional(),
    limit: z.number().int().min(1).max(usageLimits.maxDeltaLimit).optional(),
    maxBytes: z.number().int().min(4096).max(usageLimits.maxDeltaMaxBytes).optional(),
    scan: z.boolean().optional(),
    forceScan: z.boolean().optional(),
    fullRescan: z.boolean().optional(),
  })
  .optional();

const summaryParamsSchema = z
  .strictObject({
    range: z.enum(usageRangePresets).optional(),
    since: z.string().max(64).optional(),
    until: z.string().max(64).optional(),
    tz: z.string().max(64).optional(),
    channel: z.string().max(128).optional(),
    runtime: z.string().max(64).optional(),
    model: z.string().max(128).optional(),
    project: z.string().max(256).optional(),
    sessionId: z.string().max(200).optional(),
    includeSubagents: z.boolean().optional(),
    accuracy: z.enum(['all', ...usageAccuracies]).optional(),
    groupBy: z.enum(usageGroupByValues).optional(),
    limit: z.number().int().min(1).max(usageLimits.maxLimit).optional(),
    scan: z.boolean().optional(),
  })
  .optional();

const rescanParamsSchema = z
  .strictObject({
    full: z.boolean().optional(),
  })
  .optional();

function resolveNodeOptions(
  host: PierNodePluginHost,
  direct: UsagePluginOptions,
): UsagePluginOptions {
  const cfg = host.config as Partial<UsagePluginOptions> & { runtimeRoots?: unknown };
  const mergedRoots = [
    ...parseConfiguredRuntimeRoots(cfg.runtimeRoots),
    ...(direct.runtimeRoots ?? []).flatMap((r) => {
      const normalized = normalizeRuntimeRoot(r);
      return normalized ? [normalized] : [];
    }),
  ];
  return {
    ...cfg,
    ...direct,
    ...(mergedRoots.length > 0 && { runtimeRoots: mergedRoots }),
  };
}

function resolveNodeDataDir(host: PierNodePluginHost, options: UsagePluginOptions): string {
  const configured =
    typeof options.pluginDataDir === 'string' && options.pluginDataDir.trim()
      ? options.pluginDataDir.trim()
      : join('plugins', 'usage');
  return host.resolveLocalPath(configured, host.stateDir);
}

export class UsageNodeCollector {
  readonly dataDir: string;
  private readonly host: PierNodePluginHost;
  private readonly options: UsagePluginOptions;
  private readonly projectResolver = new ProjectKeyResolver();
  private readonly cooldownMs: number;
  private readonly pollIntervalMs: number;
  private readonly canShareBridge: boolean;
  private ownedStore?: UsageStore;
  private sharedBridge?: LocalServerBridgeContext;
  private unsubscribeBridge?: () => void;
  private pollTimer?: ReturnType<typeof setInterval>;
  private activeScan?: Promise<UsageRescanResult>;
  private lastScanCompletedMs = 0;
  private started = false;
  private closed = false;

  constructor(host: PierNodePluginHost, options: UsagePluginOptions = {}) {
    this.host = host;
    this.options = options;
    this.dataDir = resolveNodeDataDir(host, options);
    const hasCustomDataDir =
      typeof options.pluginDataDir === 'string' && options.pluginDataDir.trim().length > 0;
    const hasCustomRoots = Boolean(options.runtimeRoots && options.runtimeRoots.length > 0);
    this.canShareBridge = !hasCustomDataDir && !hasCustomRoots;
    this.cooldownMs = Math.max(
      0,
      options.nodeScanCooldownMs ?? usageLimits.defaultNodeScanCooldownMs,
    );
    this.pollIntervalMs = options.pollIntervalMs ?? usageLimits.defaultPollIntervalMs;

    if (this.canShareBridge) {
      const bridge = getLocalServerBridge(host.stateDir);
      if (bridge?.store) {
        this.sharedBridge = bridge;
      }
      this.unsubscribeBridge = subscribeLocalServerBridge(host.stateDir, (nextBridge) => {
        if (this.closed) return;
        this.handleBridgeUpdate(nextBridge);
      });
    } else {
      this.ownedStore = new UsageStore(this.dataDir);
    }
  }

  get store(): UsageStoreLike {
    return this.getActiveStore();
  }

  get isSharingServerStore(): boolean {
    return Boolean(this.sharedBridge?.store);
  }

  private getActiveStore(): UsageStoreLike {
    if (this.sharedBridge?.store) {
      return this.sharedBridge.store;
    }
    if (this.canShareBridge) {
      const bridge = getLocalServerBridge(this.host.stateDir);
      if (bridge?.store) {
        this.sharedBridge = bridge;
        this.stopPollTimer();
        return bridge.store;
      }
    }
    if (!this.ownedStore) {
      this.ownedStore = new UsageStore(this.dataDir);
    }
    return this.ownedStore;
  }

  private handleBridgeUpdate(nextBridge: LocalServerBridgeContext | undefined): void {
    if (nextBridge?.store) {
      this.sharedBridge = nextBridge;
      this.stopPollTimer();
      const staleOwned = this.ownedStore;
      if (staleOwned) {
        this.ownedStore = undefined;
        const closeOwned = () => {
          try {
            staleOwned.close();
          } catch (err) {
            this.host.log('warn', 'pier.usage.node_owned_store_close_failed', {
              error: err instanceof Error ? err.message : String(err),
            });
          }
        };
        if (this.activeScan) {
          void this.activeScan.finally(closeOwned);
        } else {
          closeOwned();
        }
      }
      return;
    }
    this.sharedBridge = undefined;
    if (this.started && !this.closed && this.pollIntervalMs > 0 && !this.pollTimer) {
      this.startPollTimer();
    }
  }

  private startPollTimer(): void {
    if (this.pollTimer || this.pollIntervalMs <= 0 || this.closed) return;
    this.pollTimer = setInterval(() => {
      if (!this.closed && !this.isSharingServerStore) {
        void this.scan({ force: true }).catch((err) => {
          this.host.log('warn', 'pier.usage.node_poll_scan_failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  private stopPollTimer(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  start() {
    if (this.closed) return;
    this.started = true;
    if (this.isSharingServerStore) return;
    this.startPollTimer();
  }

  async close() {
    this.closed = true;
    this.started = false;
    this.unsubscribeBridge?.();
    this.unsubscribeBridge = undefined;
    this.stopPollTimer();
    if (this.activeScan) {
      await this.activeScan.catch(() => {});
    }
    this.sharedBridge = undefined;
    if (this.ownedStore) {
      this.ownedStore.close();
      this.ownedStore = undefined;
    }
  }

  private resolveRoots(): PluginRuntimeRoot[] {
    const byKey = new Map<string, PluginRuntimeRoot>();
    const bridge = getLocalServerBridge(this.host.stateDir);
    if (bridge) {
      for (const root of bridge.listRuntimeRoots()) {
        const normalized = normalizeRuntimeRoot(root);
        if (normalized) {
          byKey.set(`${normalized.agent}:${normalized.rootDir}`, normalized);
        }
      }
    }
    const explicitRoots = this.options.runtimeRoots ?? [];
    for (const root of explicitRoots) {
      const normalized = normalizeRuntimeRoot(root);
      if (normalized) {
        byKey.set(`${normalized.agent}:${normalized.rootDir}`, normalized);
      }
    }
    if (byKey.size === 0 && !this.options.disableAutoDiscovery) {
      for (const root of discoverDefaultHomeRuntimeRoots()) {
        byKey.set(`${root.agent}:${root.rootDir}`, root);
      }
    }
    return [...byKey.values()];
  }

  private getProvidersMap(): Map<string, ProviderProfile> {
    const map = new Map<string, ProviderProfile>();
    const bridge = getLocalServerBridge(this.host.stateDir);
    if (!bridge) return map;
    try {
      for (const p of bridge.listProviders()) {
        map.set(p.id.toLowerCase(), p);
      }
    } catch {
      /* graceful */
    }
    return map;
  }

  private async getSessionProviderMap(): Promise<Map<string, string>> {
    const bridge = getLocalServerBridge(this.host.stateDir);
    if (!bridge) return new Map();
    try {
      return await bridge.listSessionProviders();
    } catch {
      return new Map();
    }
  }

  async scan(
    opts: { full?: boolean; force?: boolean; signal?: AbortSignal } = {},
  ): Promise<UsageRescanResult | null> {
    if (this.closed) return null;
    if (
      !opts.full &&
      !opts.force &&
      this.cooldownMs > 0 &&
      this.lastScanCompletedMs > 0 &&
      Date.now() - this.lastScanCompletedMs < this.cooldownMs
    ) {
      return null;
    }
    if (this.activeScan) {
      if (opts.full) {
        await this.activeScan.catch(() => {});
      } else {
        return this.activeScan;
      }
    }

    if (this.canShareBridge) {
      const bridge = this.sharedBridge ?? getLocalServerBridge(this.host.stateDir);
      if (bridge?.store && bridge.scan) {
        this.sharedBridge = bridge;
        this.stopPollTimer();
        const res = await bridge.scan({ full: opts.full });
        this.lastScanCompletedMs = Date.now();
        return res;
      }
    }

    const run = (async () => {
      const store = this.getActiveStore();
      const roots = this.resolveRoots();
      const providersById = this.getProvidersMap();
      const sessionProviderById = await this.getSessionProviderMap();
      const res = await scanRuntimeRootsIntoStore({
        store,
        roots,
        deviceId: this.host.deviceId,
        providersById,
        sessionProviderById,
        projectResolver: this.projectResolver,
        full: opts.full,
        isAborted: () => this.closed || Boolean(opts.signal?.aborted),
        log: (level, msg, fields) => this.host.log(level, msg, fields),
      });
      this.lastScanCompletedMs = Date.now();
      return res;
    })();

    this.activeScan = run;
    try {
      return await run;
    } finally {
      if (this.activeScan === run) this.activeScan = undefined;
    }
  }

  async getStatus(): Promise<UsageNodeStatusResponse> {
    const snap = await this.getActiveStore().getNodeStatusSnapshot();
    return {
      protocolVersion: 1,
      deviceId: this.host.deviceId,
      deviceName: this.host.deviceName,
      epoch: snap.epoch,
      latestCursor: snap.latestCursor,
      totalCalls: snap.totalCalls,
      filesTracked: snap.filesTracked,
      runtimesScanned: snap.runtimesScanned,
      lastScanAt: snap.lastScanAt,
      oldestTsMs: snap.oldestTsMs,
      newestTsMs: snap.newestTsMs,
    };
  }

  async getDelta(
    params: {
      sinceCursor?: number;
      sinceTimestamp?: number;
      limit?: number;
      maxBytes?: number;
      scan?: boolean;
      forceScan?: boolean;
      fullRescan?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<UsageNodeDeltaResponse> {
    let scanMs: number | undefined;
    if (params.fullRescan) {
      const scanRes = await this.scan({ full: true, force: true, signal });
      scanMs = scanRes?.durationMs;
    } else if (params.scan !== false) {
      const scanRes = await this.scan({ force: Boolean(params.forceScan), signal });
      scanMs = scanRes?.durationMs;
    }

    const store = this.getActiveStore();
    const delta = await store.queryDelta({
      sinceCursor: params.sinceCursor,
      sinceTimestamp: params.sinceTimestamp,
      limit: params.limit,
      maxBytes: params.maxBytes,
    });
    const status = await store.getNodeStatusSnapshot();
    return {
      protocolVersion: 1,
      deviceId: this.host.deviceId,
      deviceName: this.host.deviceName,
      epoch: delta.epoch,
      calls: delta.calls,
      nextCursor: delta.nextCursor,
      latestCursor: delta.latestCursor,
      hasMore: delta.hasMore,
      ...(delta.truncatedPage && { truncatedPage: true }),
      coverage: {
        runtimesScanned: status.runtimesScanned,
        filesTracked: status.filesTracked,
        lastScanAt: status.lastScanAt,
      },
      ...(scanMs !== undefined && { scanMs }),
    };
  }

  async getSummary(params: UsageSummaryQuery & { scan?: boolean }, signal?: AbortSignal) {
    if (params.scan !== false) {
      await this.scan({ force: false, signal });
    }
    const providersById = this.getProvidersMap();
    return await this.getActiveStore().querySummary(
      {
        ...params,
        device: undefined,
      },
      { providersById },
    );
  }
}

export function registerUsageNode(
  host: PierNodePluginHost,
  directOptions: UsagePluginOptions = {},
): {
  collector: UsageNodeCollector;
  close(): Promise<void>;
} {
  registerQuotaNode(host);
  const options = resolveNodeOptions(host, directOptions);
  const collector = new UsageNodeCollector(host, options);

  host.registerMethod('usage.status', async (rawParams, ctx) => {
    const parsed = statusParamsSchema.safeParse(rawParams ?? {});
    if (!parsed.success) {
      throw new PierError('invalid_request', 'Invalid usage.status params', 400);
    }
    if (parsed.data?.scan) {
      await collector.scan({ force: true, signal: ctx.signal });
    }
    return collector.getStatus();
  });

  host.registerMethod('usage.delta', async (rawParams, ctx) => {
    const parsed = deltaParamsSchema.safeParse(rawParams ?? {});
    if (!parsed.success) {
      throw new PierError('invalid_request', 'Invalid usage.delta params', 400);
    }
    return collector.getDelta(parsed.data ?? {}, ctx.signal);
  });

  host.registerMethod('usage.summary', async (rawParams, ctx) => {
    const parsed = summaryParamsSchema.safeParse(rawParams ?? {});
    if (!parsed.success) {
      throw new PierError('invalid_request', 'Invalid usage.summary params', 400);
    }
    return collector.getSummary(parsed.data ?? {}, ctx.signal);
  });

  host.registerMethod('usage.rescan', async (rawParams, ctx) => {
    const parsed = rescanParamsSchema.safeParse(rawParams ?? {});
    if (!parsed.success) {
      throw new PierError('invalid_request', 'Invalid usage.rescan params', 400);
    }
    const res = await collector.scan({
      full: Boolean(parsed.data?.full),
      force: true,
      signal: ctx.signal,
    });
    return (
      res ?? {
        scannedFiles: 0,
        updatedFiles: 0,
        callsUpserted: 0,
        durationMs: 0,
        lastScanAt: new Date().toISOString(),
      }
    );
  });

  collector.start();

  return {
    collector,
    async close() {
      await collector.close();
    },
  };
}
