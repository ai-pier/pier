import { maintenanceExpiry, type SessionList } from '@ai-pier/core';
import type { SerializedDiscovery } from '../agent-routes.ts';
import type { DeviceHub } from '../device-hub.ts';
import type { SessionDirectory } from '../session-directory.ts';
import type { EventStorage } from '../storage/event-types.ts';
import type { JournalStorage } from '../storage/types.ts';
import type { SessionSummaryProjector } from './session-summary-projector.ts';

export interface AdminCatalogVolatileState {
  volatileKey: string;
  archivedIds: ReadonlySet<string>;
}

export interface AdminCatalogCacheEntry {
  key: string;
  serialized: SerializedDiscovery;
  sessionCount: number;
  expiresAtMs: number;
}

export interface AdminCatalogCacheDeps {
  events: EventStorage;
  directory: SessionDirectory;
  journal: JournalStorage;
  hub?: DeviceHub;
  sessionSummaryProjector: SessionSummaryProjector;
  getOwnershipGeneration: () => number | undefined;
  getBindingRevision: () => number | undefined;
}

function sortedKey<V>(
  map: ReadonlyMap<string, V>,
  format: (id: string, value: V) => string,
): string {
  if (map.size === 0) return '';
  return [...map.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([id, value]) => format(id, value))
    .join('\x1e');
}

function summarizeResultDevices(list: SessionList): {
  deviceKey: string;
  earliestExpiryMs: number;
} {
  const byDeviceAgent = new Map<string, string>();
  let earliestExpiryMs = Number.POSITIVE_INFINITY;
  for (const session of list.sessions) {
    const dev = session.device;
    if (!dev) continue;
    if (dev.maintenance) {
      const expiry = maintenanceExpiry(dev.maintenance);
      if (Number.isFinite(expiry) && expiry < earliestExpiryMs) {
        earliestExpiryMs = expiry;
      }
    }
    const slotKey = `${dev.id}\x1f${session.agent}`;
    if (!byDeviceAgent.has(slotKey)) {
      byDeviceAgent.set(
        slotKey,
        `${slotKey}\x1f${dev.name}\x1f${dev.online ? 1 : 0}\x1f${dev.lastSeen ?? ''}\x1f${dev.sourceUnavailable ? 1 : 0}\x1f${dev.maintenance ? JSON.stringify(dev.maintenance) : ''}`,
      );
    }
  }
  const devicesPart =
    byDeviceAgent.size === 0
      ? ''
      : [...byDeviceAgent.keys()]
          .sort()
          .map((k) => byDeviceAgent.get(k)!)
          .join('\x1e');
  const issuesPart =
    list.issues.length === 0
      ? ''
      : list.issues
          .map(
            (issue) =>
              `${issue.deviceId ?? ''}\x1f${issue.agent}\x1f${issue.code}\x1f${issue.severity ?? ''}\x1f${issue.message}`,
          )
          .join('\x1e');
  return { deviceKey: `${devicesPart}\x1d${issuesPart}`, earliestExpiryMs };
}

/**
 * Per-server serialized JSON + ETag cache strictly scoped to the default admin
 * `GET /api/sessions` view. Uses before/after volatile-state snapshots around
 * `directory.read()` so concurrent mutations during a read can never poison the
 * cache with a stale payload under a newer revision key.
 */
export class AdminCatalogCache {
  private readonly deps: AdminCatalogCacheDeps;
  private readonly entries = new Map<boolean, AdminCatalogCacheEntry>();

  constructor(deps: AdminCatalogCacheDeps) {
    this.deps = deps;
  }

  async captureVolatileState(): Promise<AdminCatalogVolatileState> {
    const { events, directory, journal, hub, sessionSummaryProjector } = this.deps;
    const [directoryRevision, archivedIds, isolations, locks, titles, devices] = await Promise.all([
      events.directoryRevision(),
      journal.archivedSessionIds('admin'),
      journal.allSessionIsolations(),
      journal.allSessionPermissionLocks(),
      journal.allSessionTitles(),
      hub ? hub.store.list() : Promise.resolve(undefined),
    ]);
    const archivedKey = archivedIds.size === 0 ? '' : [...archivedIds].sort().join('\0');
    const isolationKey = sortedKey(
      isolations,
      (id, meta) => `${id}\x1f${meta.visibility ?? ''}\x1f${meta.delegatedOwnerId ?? ''}`,
    );
    const lockKey = sortedKey(locks, (id, lock) => `${id}\x1f${lock.maxPermissionMode}`);
    const titleKey = sortedKey(titles, (id, title) => `${id}\x1f${title}`);
    let hubKey = '';
    if (devices && devices.length > 0 && hub) {
      hubKey = [...devices]
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map(
          (device) =>
            `${device.id}\x1f${device.name}\x1f${hub.online(device.id) ? 1 : 0}\x1f${device.lastSeen ?? ''}\x1f${device.maintenance ? JSON.stringify(device.maintenance) : ''}\x1f${device.sessions.length}\x1f${device.issues.length}`,
        )
        .join('\x1e');
    }
    const volatileKey = [
      directoryRevision,
      directory.invalidationEpoch,
      this.deps.getOwnershipGeneration() ?? 0,
      this.deps.getBindingRevision() ?? 0,
      sessionSummaryProjector.revision,
      archivedKey,
      isolationKey,
      lockKey,
      titleKey,
      hubKey,
    ].join('\x1c');
    return { volatileKey, archivedIds };
  }

  buildKey(
    rawResult: SessionList & {
      catalog: {
        revision: number;
        observedAt?: string;
        reconciledAt?: string;
        refreshState?: 'fresh' | 'stale';
      };
    },
    volatileKey: string,
  ): { cacheKey: string; expiresAtMs: number } {
    const { deviceKey, earliestExpiryMs } = summarizeResultDevices(rawResult);
    const cacheKey = [
      rawResult.catalog.revision,
      rawResult.catalog.observedAt ?? '',
      rawResult.catalog.reconciledAt ?? '',
      rawResult.catalog.refreshState ?? '',
      volatileKey,
      deviceKey,
    ].join('\x1c');
    return { cacheKey, expiresAtMs: earliestExpiryMs };
  }

  get(
    includeHidden: boolean,
    cacheKey: string,
    now = Date.now(),
  ): AdminCatalogCacheEntry | undefined {
    const entry = this.entries.get(includeHidden);
    if (!entry) return undefined;
    if (entry.key !== cacheKey || now >= entry.expiresAtMs) return undefined;
    return entry;
  }

  set(includeHidden: boolean, entry: AdminCatalogCacheEntry, now = Date.now()): void {
    if (now >= entry.expiresAtMs) return;
    this.entries.set(includeHidden, entry);
  }
}
