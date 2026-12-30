import type { DatabaseSync } from 'node:sqlite';
import type { Session, SessionList } from '@ai-pier/core';
import { mapDeviceRow, type RawDeviceRow } from './devices-logic.ts';
import type { DeviceMetaSummary, PairedDevice } from './devices-types.ts';

const DEVICE_SELECT_COLS =
  'id,name,owner_id,platform,node_version,last_verified_origin,last_verified_pin,maintenance,last_seen,sessions,issues';

function readDataVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA data_version').get() as { data_version?: number } | undefined;
  return Number(row?.data_version ?? 0);
}

/**
 * `PRAGMA data_version`-validated read-only memory cache for `devices.sqlite`.
 *
 * Eliminates repeated full-table `SELECT` + `JSON.parse(624 sessions)` storms on:
 * - SSE event visibility checks (`hasSessionRecord` -> O(1) Map lookup, 0 allocations)
 * - `GET /api/sessions` catalog volatility checks (`listMeta` -> zero session cloning)
 * - `FederatedService.mergeCatalogAsync` (`list` -> reuses parsed device snapshots)
 *
 * External cross-connection writes bump SQLite's `PRAGMA data_version`, triggering
 * immediate cache invalidation so multi-handle tests and peer processes never see stale data.
 */
export class SqliteDevicesCache {
  private readonly db: DatabaseSync;
  private dataVersion = -1;
  private revision = 0;
  private hydrated = false;
  private ordered: PairedDevice[] = [];
  private readonly byId = new Map<string, PairedDevice>();
  private readonly sessionCwdByDevice = new Map<string, Map<string, string>>();
  private metaList: DeviceMetaSummary[] = [];

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  invalidate(): void {
    this.hydrated = false;
    this.ordered = [];
    this.byId.clear();
    this.sessionCwdByDevice.clear();
    this.metaList = [];
    this.revision += 1;
  }

  getRevision(): number {
    this.checkExternalChanges();
    return this.revision;
  }

  private checkExternalChanges(): void {
    if (!this.hydrated) return;
    const version = readDataVersion(this.db);
    if (version !== this.dataVersion) {
      this.invalidate();
      this.dataVersion = version;
    }
  }

  private ensureHydrated(): void {
    this.checkExternalChanges();
    if (this.hydrated) return;
    this.dataVersion = readDataVersion(this.db);
    const rows = this.db
      .prepare(`SELECT ${DEVICE_SELECT_COLS} FROM devices ORDER BY name,id`)
      .all() as unknown as RawDeviceRow[];
    this.ordered = [];
    this.byId.clear();
    this.sessionCwdByDevice.clear();
    this.metaList = [];
    for (const row of rows) {
      const device = mapDeviceRow(row);
      this.ordered.push(device);
      this.byId.set(device.id, device);
      const cwdIndex = new Map<string, string>();
      for (const session of device.sessions) {
        cwdIndex.set(session.id, session.cwd);
      }
      this.sessionCwdByDevice.set(device.id, cwdIndex);
      this.metaList.push({
        id: device.id,
        name: device.name,
        ...(device.lastSeen && { lastSeen: device.lastSeen }),
        ...(device.maintenance && { maintenance: device.maintenance }),
        sessionCount: device.sessions.length,
        issueCount: device.issues.length,
        issues: device.issues,
      });
    }
    this.hydrated = true;
  }

  list(ownerId?: string): PairedDevice[] {
    this.ensureHydrated();
    if (ownerId === undefined) return this.ordered.slice();
    return this.ordered.filter((device) => device.ownerId === ownerId);
  }

  get(id: string): PairedDevice | undefined {
    this.ensureHydrated();
    return this.byId.get(id);
  }

  hasSessionRecord(deviceId: string, sessionId: string, cwd: string): boolean {
    this.ensureHydrated();
    return this.sessionCwdByDevice.get(deviceId)?.get(sessionId) === cwd;
  }

  listMeta(): readonly DeviceMetaSummary[] {
    this.ensureHydrated();
    return this.metaList;
  }

  /**
   * Populate or update a single device in-place only if hydrated, otherwise simply
   * bump revision so the next read loads cleanly.
   */
  noteMutation(): void {
    this.invalidate();
  }
}

export function buildDeviceMetaSummary(device: {
  id: string;
  name: string;
  lastSeen?: string;
  maintenance?: PairedDevice['maintenance'];
  sessions: readonly Session[];
  issues: SessionList['issues'];
}): DeviceMetaSummary {
  return {
    id: device.id,
    name: device.name,
    ...(device.lastSeen && { lastSeen: device.lastSeen }),
    ...(device.maintenance && { maintenance: device.maintenance }),
    sessionCount: device.sessions.length,
    issueCount: device.issues.length,
    issues: device.issues,
  };
}
