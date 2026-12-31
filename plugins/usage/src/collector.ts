import { isAbsolute } from 'node:path';
import type { ProviderProfile } from '@ai-pier/core';
import type { PierPluginServerHost, PluginRuntimeRoot } from '@ai-pier/core/plugin';
import { ProjectKeyResolver } from './attribution.ts';
import { UsageScanInventory, type UsageScanMetrics } from './inventory/scan-inventory.ts';
import { usageLimits, type UsagePluginOptions, type UsageRescanResult } from './model.ts';
import {
  normalizeRuntimeRoot,
  registerLocalServerBridge,
  scanRuntimeRootsIntoStore,
} from './scanner.ts';
import type { UsageStoreLike } from './store-types.ts';

const TRIGGER_EVENTS = new Set([
  'turn.completed',
  'turn.failed',
  'turn.interrupted',
  'session.updated',
  'session.discovered',
  'transcript.changed',
]);

export class UsageCollector {
  private readonly host: PierPluginServerHost;
  private readonly store: UsageStoreLike;
  private readonly options: UsagePluginOptions;
  private readonly projectResolver = new ProjectKeyResolver();
  private readonly inventory = new UsageScanInventory();
  private resolvedDeviceId?: string;
  private resolvedDeviceName?: string;
  private readonly debounceMs: number;
  private readonly minEventRescanIntervalMs: number;
  private readonly pollIntervalMs: number;
  private unsubscribeEvent?: () => void;
  private unregisterBridge?: () => void;
  private debounceTimer?: ReturnType<typeof setTimeout>;
  private pollTimer?: ReturnType<typeof setInterval>;
  private activeScan?: Promise<UsageRescanResult>;
  private lastScanCompletedMs = 0;
  private pendingRescan = false;
  private settledEmpty = false;
  private closed = false;

  constructor(host: PierPluginServerHost, store: UsageStoreLike, options: UsagePluginOptions = {}) {
    this.host = host;
    this.store = store;
    this.options = options;
    if (options.localDeviceId) {
      this.resolvedDeviceId = options.localDeviceId;
    }
    this.debounceMs = Math.max(0, options.debounceMs ?? usageLimits.defaultDebounceMs);
    this.minEventRescanIntervalMs = Math.max(
      0,
      options.minEventRescanIntervalMs ??
        (options.debounceMs !== undefined
          ? this.debounceMs
          : usageLimits.defaultMinEventRescanIntervalMs),
    );
    this.pollIntervalMs = options.pollIntervalMs ?? usageLimits.defaultPollIntervalMs;
  }

  async resolveLocalDevice(): Promise<{ id: string; name: string }> {
    if (this.resolvedDeviceId) {
      return {
        id: this.resolvedDeviceId,
        name:
          this.resolvedDeviceName ??
          (this.resolvedDeviceId === 'local' ? 'Local' : this.resolvedDeviceId),
      };
    }
    try {
      const devices = await this.host.listDevices();
      const local = devices.find((d) => d.local);
      if (local) {
        this.resolvedDeviceId = local.id;
        this.resolvedDeviceName = local.name;
        return { id: local.id, name: local.name };
      }
    } catch (err) {
      this.host.log('debug', 'pier.usage.list_devices_fallback', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    this.resolvedDeviceId = 'local';
    this.resolvedDeviceName = 'Local';
    return { id: 'local', name: 'Local' };
  }

  getLocalDeviceId(): string {
    return this.resolvedDeviceId ?? this.options.localDeviceId ?? 'local';
  }

  start() {
    if (this.closed) return;
    this.unregisterBridge = registerLocalServerBridge(this.host.stateDir, {
      listRuntimeRoots: () => this.resolveRoots(),
      listProviders: () => {
        try {
          return this.host.listProviders();
        } catch (err) {
          this.host.log('debug', 'pier.usage.list_providers_fallback', {
            error: err instanceof Error ? err.message : String(err),
          });
          return [];
        }
      },
      listSessionProviders: () => this.buildSessionProviderMap(),
      store: this.store,
      scan: (opts) => this.scan(opts),
      getLocalDeviceId: () => this.getLocalDeviceId(),
    });

    this.unsubscribeEvent = this.host.onEvent((event) => {
      if (this.closed) return;
      if (TRIGGER_EVENTS.has(event.type)) {
        this.inventory.recordEvent(event);
        this.scheduleDebouncedScan();
      }
    });

    if (this.pollIntervalMs > 0) {
      this.pollTimer = setInterval(() => {
        if (!this.closed) {
          void this.scan().catch((err) => {
            this.host.log('warn', 'pier.usage.poll_scan_failed', {
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }
      }, this.pollIntervalMs);
      this.pollTimer.unref?.();
    }

    if (!this.options.disableStartupScan) {
      void this.scan().catch((err) => {
        this.host.log('warn', 'pier.usage.startup_scan_failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  }

  async close() {
    this.closed = true;
    this.unregisterBridge?.();
    this.unregisterBridge = undefined;
    this.unsubscribeEvent?.();
    this.unsubscribeEvent = undefined;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    while (this.activeScan) {
      try {
        await this.activeScan;
      } catch (err) {
        this.host.log('warn', 'pier.usage.close_scan_failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private emptyScanResult(): UsageRescanResult {
    return {
      scannedFiles: 0,
      updatedFiles: 0,
      callsUpserted: 0,
      durationMs: 0,
      lastScanAt: new Date().toISOString(),
    };
  }

  private shouldScheduleScan(): boolean {
    const roots = this.resolveRoots();
    if (roots.length > 0) {
      this.settledEmpty = false;
      return true;
    }
    return !this.settledEmpty;
  }

  private scheduleDebouncedScan() {
    if (this.closed) return;
    try {
      if (!this.shouldScheduleScan()) return;
    } catch (err) {
      this.host.log('warn', 'pier.usage.event_scan_failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    const remainingCooldownMs =
      this.lastScanCompletedMs > 0 && this.minEventRescanIntervalMs > 0
        ? Math.max(0, this.minEventRescanIntervalMs - (Date.now() - this.lastScanCompletedMs))
        : 0;
    const delayMs = Math.max(this.debounceMs, remainingCooldownMs);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      if (this.closed) return;
      void (async () => {
        if (!this.shouldScheduleScan()) return;
        await this.scan();
      })().catch((err) => {
        this.host.log('warn', 'pier.usage.event_scan_failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }, delayMs);
    this.debounceTimer.unref?.();
  }

  private resolveRoots(): PluginRuntimeRoot[] {
    const byKey = new Map<string, PluginRuntimeRoot>();
    for (const root of this.host.listRuntimeRoots()) {
      if (root.rootDir && isAbsolute(root.rootDir)) {
        byKey.set(`${root.agent}:${root.rootDir}`, root);
      }
    }
    for (const root of this.options.runtimeRoots ?? []) {
      const normalized = normalizeRuntimeRoot(root);
      if (normalized) {
        byKey.set(`${normalized.agent}:${normalized.rootDir}`, normalized);
      }
    }
    return [...byKey.values()];
  }

  getProvidersMap(): Map<string, ProviderProfile> {
    const map = new Map<string, ProviderProfile>();
    try {
      for (const p of this.host.listProviders()) {
        map.set(p.id.toLowerCase(), p);
      }
    } catch (err) {
      this.host.log('debug', 'pier.usage.list_providers_fallback', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return map;
  }

  getLastScanMetrics(): UsageScanMetrics | undefined {
    return this.inventory.getLastMetrics();
  }

  private async buildSessionProviderMap(): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    try {
      const list = await this.host.listSessions();
      for (const s of list.sessions) {
        if (s.provider && s.provider !== 'native') {
          map.set(s.id, s.provider);
          if (s.nativeId) map.set(s.nativeId, s.provider);
        }
      }
    } catch (err) {
      this.host.log('debug', 'pier.usage.list_sessions_fallback', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return map;
  }

  async scan(opts: { full?: boolean } = {}): Promise<UsageRescanResult> {
    if (this.closed) return this.emptyScanResult();
    if (opts.full) {
      this.settledEmpty = false;
      while (this.activeScan) {
        try {
          await this.activeScan;
        } catch (err) {
          this.host.log('warn', 'pier.usage.wait_active_scan_failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
        if (this.closed) return this.emptyScanResult();
      }
    } else if (this.activeScan) {
      this.pendingRescan = true;
      return this.activeScan;
    }

    if (this.closed) return this.emptyScanResult();
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }

    const run = this.executeScan(opts);
    this.activeScan = run;
    try {
      return await run;
    } finally {
      if (this.activeScan === run) this.activeScan = undefined;
      if (this.pendingRescan && !this.closed) {
        this.pendingRescan = false;
        this.scheduleDebouncedScan();
      }
    }
  }

  private async executeScan(opts: { full?: boolean }): Promise<UsageRescanResult> {
    if (this.closed) return this.emptyScanResult();
    const localDevice = await this.resolveLocalDevice();
    if (this.closed) return this.emptyScanResult();
    const roots = this.resolveRoots();
    if (roots.length > 0 || opts.full) {
      this.settledEmpty = false;
    }
    const prev = await this.store.getDeviceSyncState(localDevice.id);
    if (this.closed) return this.emptyScanResult();

    if (
      roots.length === 0 &&
      !opts.full &&
      prev?.isLocal &&
      prev.status === 'local' &&
      prev.filesTracked === 0 &&
      prev.runtimesScanned.length === 0
    ) {
      if (!this.pendingRescan) this.settledEmpty = true;
      return {
        scannedFiles: 0,
        updatedFiles: 0,
        callsUpserted: 0,
        durationMs: 0,
        lastScanAt: prev.lastSyncAt ?? prev.lastSuccessAt ?? new Date().toISOString(),
      };
    }

    const providersById =
      roots.length > 0 ? this.getProvidersMap() : new Map<string, ProviderProfile>();
    const sessionProviderById = await this.inventory.getSessionProviderMap(
      roots,
      { full: opts.full },
      () => this.buildSessionProviderMap(),
    );
    if (this.closed) return this.emptyScanResult();

    const plan = await this.inventory.planScan(roots, this.store, { full: opts.full });
    if (this.closed) return this.emptyScanResult();

    const result = await scanRuntimeRootsIntoStore({
      store: this.store,
      roots: plan.roots,
      deviceId: localDevice.id,
      providersById,
      sessionProviderById,
      projectResolver: this.projectResolver,
      full: opts.full,
      scanMode: plan.mode,
      targetFilesByRoot: plan.targetFilesByRoot,
      onDiscoveredFiles: (rootKey, files) => this.inventory.recordDiscoveredFiles(rootKey, files),
      onMetrics: (metrics) => this.inventory.recordMetrics(metrics),
      isAborted: () => this.closed,
      log: (level, msg, fields) => this.host.log(level, msg, fields),
    });
    if (this.closed) return result;

    const snap = await this.store.getNodeStatusSnapshot();
    if (this.closed) return result;

    if (result.failedFiles && result.failedFiles > 0) {
      this.host.log('warn', 'pier.usage.scan_partial_failures', {
        failedFiles: result.failedFiles,
        scannedFiles: result.scannedFiles,
      });
    }

    const runtimesScanned = [...new Set(roots.map((r) => r.agent))].sort();
    const filesTracked =
      roots.length === 0 ? 0 : Math.max(result.scannedFiles, this.inventory.totalKnownFiles(roots));
    await this.store.upsertDeviceSyncState({
      deviceId: localDevice.id,
      deviceName: localDevice.name,
      role: 'hub',
      isLocal: true,
      ownerId: null,
      platform: `${process.platform}/${process.arch}`,
      lastCursor: snap.latestCursor,
      nodeEpoch: snap.epoch,
      lastSyncAt: result.lastScanAt,
      lastSuccessAt: result.lastScanAt,
      lastSeenAt: result.lastScanAt,
      lastSyncDurationMs: result.durationMs,
      callsSyncedTotal: (prev?.callsSyncedTotal ?? 0) + result.callsUpserted,
      filesTracked,
      runtimesScanned,
      lastError:
        result.failedFiles && result.failedFiles > 0
          ? `${result.failedFiles} usage log file(s) failed to scan`
          : null,
      lastErrorCode: result.failedFiles && result.failedFiles > 0 ? 'partial_scan_error' : null,
      status: 'local',
    });

    if (
      roots.length === 0 &&
      result.scannedFiles === 0 &&
      !result.failedFiles &&
      runtimesScanned.length === 0 &&
      !this.pendingRescan
    ) {
      this.settledEmpty = true;
    }

    if (roots.length > 0) {
      this.lastScanCompletedMs = Date.now();
    }
    return result;
  }
}
