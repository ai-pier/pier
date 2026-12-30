import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hostname } from 'node:os';
import { PierError, type Session, type SessionList } from '@ai-pier/core';
import {
  assertCanJoinHub,
  assertDeviceOwnerCompatible,
  assertHubNotJoined,
  assertValidDeviceId,
  createPendingPair,
  deviceIdPattern,
  digestSecret,
  generateCredential,
  INVITATION_TTL_MS,
  mergeDeviceSnapshot,
  normalizeDeviceMetadata,
  normalizeVerifiedOrigin,
  normalizeVerifiedPin,
  parseEventCursorValue,
  resolveStoredEndpoint,
  selectOfflineDevicesToPrune,
  validateDeviceIdentity,
  validateDeviceName,
  validateEnrollInput,
  validateExistingPendingPair,
} from './storage/devices-logic.ts';
import {
  migrateSqliteRemoteOperationColumns,
  sqliteRegisterOperationRoute,
  sqliteSettleOperationRoute,
} from './storage/remote-operation-routes.ts';
import { SqliteUplinksStore } from './storage/sqlite-uplinks.ts';
import { SqliteDevicesCache } from './storage/devices-cache.ts';
import type {
  DeviceMetaSummary,
  JoinedHub,
  PairedDevice,
  PendingPair,
  RegisterOperationOptions,
  RemoteOperationRoute,
  RemoteOperationRouteOutcome,
  StoredHubUplink,
  UpdateStoredHubUplinkPatch,
  UpsertHubUplinkInput,
  VerifiedDeviceEndpoint,
} from './storage/types.ts';

export { deviceIdPattern };
export type {
  JoinedHub,
  PairedDevice,
  PendingPair,
  RemoteOperationRoute,
  StoredHubUplink,
  UpdateStoredHubUplinkPatch,
  UpsertHubUplinkInput,
};

/** One database owns pairing, stable identity and the latest metadata snapshot. */
export class DevicesStore {
  private readonly db: DatabaseSync;
  private readonly cache: SqliteDevicesCache;
  private readonly uplinks: SqliteUplinksStore;
  private readonly joinListeners = new Set<(joined: JoinedHub | undefined) => void>();
  private readonly ownerCache = new Map<string, string | undefined>();
  private closed = false;
  readonly id: string;
  readonly name: string;

  constructor(directory: string, name = hostname()) {
    this.db = new DatabaseSync(join(directory, 'devices.sqlite'));
    this.cache = new SqliteDevicesCache(this.db);
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS invitations(hash TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL, last_seen TEXT, sessions TEXT NOT NULL DEFAULT '[]');
      CREATE TABLE IF NOT EXISTS remote_operations(
        id TEXT PRIMARY KEY,
        device TEXT NOT NULL,
        session TEXT NOT NULL,
        digest TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        active_claims INTEGER NOT NULL DEFAULT 0,
        confirmed INTEGER NOT NULL DEFAULT 1
      );`);
    migrateSqliteRemoteOperationColumns(this.db);
    const ensureColumn = (table: 'devices' | 'invitations', col: string, ddl: string) => {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all();
      if (!cols.some((row) => row.name === col)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
      }
    };
    for (const [col, ddl] of [
      ['pair_hash', 'pair_hash TEXT'],
      ['issues', "issues TEXT NOT NULL DEFAULT '[]'"],
      ['owner_id', 'owner_id TEXT'],
      ['platform', 'platform TEXT'],
      ['node_version', 'node_version TEXT'],
      ['maintenance', 'maintenance TEXT'],
      ['last_verified_pin', 'last_verified_pin TEXT'],
      ['last_verified_origin', 'last_verified_origin TEXT'],
    ] as const) {
      ensureColumn('devices', col, ddl);
    }
    for (const [col, ddl] of [
      ['owner_id', 'owner_id TEXT'],
      ['console_url', 'console_url TEXT'],
      ['origin', 'origin TEXT'],
      ['pin', 'pin TEXT'],
    ] as const) {
      ensureColumn('invitations', col, ddl);
    }
    this.db.prepare('INSERT OR IGNORE INTO settings VALUES(?,?)').run('device_id', randomUUID());
    this.id = String(
      this.db.prepare('SELECT value FROM settings WHERE key=?').get('device_id')!.value,
    );
    this.name = name;
    assertValidDeviceId(this.id);
    this.uplinks = new SqliteUplinksStore(this.db, this.id);
    for (const row of this.db.prepare('SELECT id,owner_id FROM devices').all() as Array<{
      id: string;
      owner_id?: string | null;
    }>) {
      this.ownerCache.set(String(row.id), row.owner_id ?? undefined);
    }
  }

  peekOwner(id: string): { readonly known: boolean; readonly ownerId?: string } {
    if (!this.ownerCache.has(id)) return { known: false };
    return { known: true, ownerId: this.ownerCache.get(id) };
  }

  issueInvitation(ownerId?: string, consoleUrl?: string, endpoint?: VerifiedDeviceEndpoint) {
    assertHubNotJoined(this.joined(), 'issue');
    const code = generateCredential();
    const owner = ownerId?.trim() || null;
    const normalizedConsole = consoleUrl?.trim() || null;
    const origin = normalizeVerifiedOrigin(endpoint?.origin);
    const pin = normalizeVerifiedPin(endpoint?.pin);
    const now = Date.now();
    this.db.prepare('DELETE FROM invitations WHERE expires<=?').run(now);
    this.db
      .prepare(
        'INSERT INTO invitations(hash,expires,owner_id,console_url,origin,pin) VALUES(?,?,?,?,?,?)',
      )
      .run(digestSecret(code), now + INVITATION_TTL_MS, owner, normalizedConsole, origin, pin);
    return code;
  }

  redeem(
    code: string,
    id: string,
    name: string,
    token: string,
    fallbackEndpoint?: VerifiedDeviceEndpoint,
  ) {
    assertHubNotJoined(this.joined(), 'redeem');
    const trimmedName = validateDeviceIdentity(id, this.id, name);
    const codeHash = digestSecret(code);
    const tokenHash = digestSecret(token);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db
        .prepare('SELECT token_hash,pair_hash,owner_id FROM devices WHERE id=?')
        .get(id) as
        | { token_hash?: string; pair_hash?: string | null; owner_id?: string | null }
        | undefined;
      if (existing && existing.token_hash === tokenHash && existing.pair_hash === codeHash) {
        this.db.exec('COMMIT');
        this.ownerCache.set(id, existing.owner_id ?? undefined);
        return { hubId: this.id };
      }
      const invitation = this.db
        .prepare(
          'SELECT owner_id,console_url,origin,pin FROM invitations WHERE hash=? AND expires>?',
        )
        .get(codeHash, Date.now()) as
        | {
            owner_id?: string | null;
            console_url?: string | null;
            origin?: string | null;
            pin?: string | null;
          }
        | undefined;
      if (!invitation) {
        if (existing) {
          throw new PierError('device_exists', '该设备已经配对，请先解除原配对。', 409);
        }
        throw new PierError('pair_expired', '配对码无效、已使用或已过期。', 410);
      }
      const inviteOwner = invitation.owner_id ?? null;
      const inviteConsoleUrl = invitation.console_url ?? undefined;
      const inviteEndpoint =
        invitation.origin || invitation.pin
          ? { origin: invitation.origin ?? null, pin: invitation.pin ?? null }
          : undefined;
      const resolved = resolveStoredEndpoint(inviteEndpoint, fallbackEndpoint);
      if (existing) {
        assertDeviceOwnerCompatible(existing.owner_id, inviteOwner);
        this.db.prepare('DELETE FROM invitations WHERE hash=?').run(codeHash);
        if (resolved.update) {
          this.db
            .prepare(
              'UPDATE devices SET name=?, token_hash=?, pair_hash=?, last_verified_origin=?, last_verified_pin=? WHERE id=?',
            )
            .run(trimmedName, tokenHash, codeHash, resolved.origin, resolved.pin, id);
        } else {
          this.db
            .prepare('UPDATE devices SET name=?, token_hash=?, pair_hash=? WHERE id=?')
            .run(trimmedName, tokenHash, codeHash, id);
        }
        this.db.exec('COMMIT');
        this.cache.invalidate();
        this.ownerCache.set(id, existing.owner_id ?? undefined);
        return { hubId: this.id, ...(inviteConsoleUrl && { consoleUrl: inviteConsoleUrl }) };
      }
      this.db.prepare('DELETE FROM invitations WHERE hash=?').run(codeHash);
      this.db
        .prepare(
          'INSERT INTO devices(id,name,token_hash,pair_hash,owner_id,last_verified_origin,last_verified_pin) VALUES(?,?,?,?,?,?,?)',
        )
        .run(
          id,
          trimmedName,
          tokenHash,
          codeHash,
          inviteOwner,
          resolved.update ? resolved.origin : null,
          resolved.update ? resolved.pin : null,
        );
      this.db.exec('COMMIT');
      this.cache.invalidate();
      this.ownerCache.set(id, inviteOwner ?? undefined);
      return { hubId: this.id, ...(inviteConsoleUrl && { consoleUrl: inviteConsoleUrl }) };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Enroll or refresh a device credential directly via host-authenticated enrollment. */
  enroll(
    id: string,
    name: string,
    token: string,
    ownerId?: string,
    endpoint?: VerifiedDeviceEndpoint,
  ) {
    assertHubNotJoined(this.joined(), 'enroll');
    const { trimmedName, owner } = validateEnrollInput(id, this.id, name, ownerId);
    const tokenHash = digestSecret(token);
    const resolved = resolveStoredEndpoint(endpoint);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db.prepare('SELECT owner_id FROM devices WHERE id=?').get(id) as
        | { owner_id?: string | null }
        | undefined;
      if (existing) {
        assertDeviceOwnerCompatible(existing.owner_id, owner);
        if (resolved.update) {
          this.db
            .prepare(
              'UPDATE devices SET name=?, token_hash=?, pair_hash=NULL, last_verified_origin=?, last_verified_pin=? WHERE id=?',
            )
            .run(trimmedName, tokenHash, resolved.origin, resolved.pin, id);
        } else {
          this.db
            .prepare('UPDATE devices SET name=?, token_hash=?, pair_hash=NULL WHERE id=?')
            .run(trimmedName, tokenHash, id);
        }
      } else {
        this.db
          .prepare(
            'INSERT INTO devices(id,name,token_hash,pair_hash,owner_id,last_verified_origin,last_verified_pin) VALUES(?,?,?,NULL,?,?,?)',
          )
          .run(
            id,
            trimmedName,
            tokenHash,
            owner,
            resolved.update ? resolved.origin : null,
            resolved.update ? resolved.pin : null,
          );
      }
      this.db.exec('COMMIT');
      this.cache.invalidate();
      this.ownerCache.set(id, (existing ? existing.owner_id : owner) ?? undefined);
      return { hubId: this.id, ...(owner && { ownerId: owner }) };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  authorized(id: string, token: string) {
    return !!this.db
      .prepare('SELECT id FROM devices WHERE id=? AND token_hash=?')
      .get(id, digestSecret(token));
  }

  snapshot(id: string, sessions: Session[], issues: SessionList['issues']) {
    const previous = this.get(id)?.sessions ?? [];
    const complete = mergeDeviceSnapshot(previous, sessions, issues);
    this.db
      .prepare('UPDATE devices SET sessions=?,issues=?,last_seen=? WHERE id=?')
      .run(JSON.stringify(complete), JSON.stringify(issues), new Date().toISOString(), id);
    this.cache.invalidate();
  }

  upsertSession(
    id: string,
    session: Session,
  ): { previous?: Session; ownerId?: string } | undefined {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT sessions,owner_id FROM devices WHERE id=?').get(id) as
        | { sessions: string; owner_id?: string | null }
        | undefined;
      if (!row) {
        this.db.exec('COMMIT');
        return undefined;
      }
      const list = JSON.parse(String(row.sessions)) as Session[];
      const index = list.findIndex((item) => item.id === session.id);
      const previous = index >= 0 ? list[index] : undefined;
      if (index >= 0) list[index] = session;
      else list.push(session);
      this.db
        .prepare('UPDATE devices SET sessions=?,last_seen=? WHERE id=?')
        .run(JSON.stringify(list), new Date().toISOString(), id);
      this.db.exec('COMMIT');
      this.cache.invalidate();
      return { previous, ...(row.owner_id ? { ownerId: String(row.owner_id) } : {}) };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  setMaintenance(id: string, value?: PairedDevice['maintenance']) {
    this.db
      .prepare('UPDATE devices SET maintenance=? WHERE id=?')
      .run(value ? JSON.stringify(value) : null, id);
    this.cache.invalidate();
  }
  updateMetadata(id: string, meta: { platform?: string; nodeVersion?: string }) {
    const normalized = normalizeDeviceMetadata(meta);
    if (!normalized) return;
    this.db
      .prepare(
        'UPDATE devices SET platform=COALESCE(?,platform), node_version=COALESCE(?,node_version) WHERE id=?',
      )
      .run(normalized.platform, normalized.nodeVersion, id);
    this.cache.invalidate();
  }

  setLastVerifiedPin(id: string, pin: string | null, origin?: string | null) {
    const normalizedPin = normalizeVerifiedPin(pin);
    if (origin !== undefined) {
      this.db
        .prepare('UPDATE devices SET last_verified_origin=?, last_verified_pin=? WHERE id=?')
        .run(normalizeVerifiedOrigin(origin), normalizedPin, id);
      this.cache.invalidate();
      return;
    }
    this.db.prepare('UPDATE devices SET last_verified_pin=? WHERE id=?').run(normalizedPin, id);
    this.cache.invalidate();
  }

  pruneOffline(maxAgeMs: number, isOnline: (id: string) => boolean) {
    const candidates = selectOfflineDevicesToPrune(this.list(), maxAgeMs, isOnline);
    const removed: Array<{ id: string; ownerId?: string; sessions: Session[] }> = [];
    for (const device of candidates) {
      if (this.revoke(device.id))
        removed.push({
          id: device.id,
          ...(device.ownerId && { ownerId: device.ownerId }),
          sessions: device.sessions,
        });
    }
    return removed;
  }

  list(ownerId?: string): PairedDevice[] {
    const devices = this.cache.list(ownerId);
    for (const device of devices) this.ownerCache.set(device.id, device.ownerId);
    return devices;
  }
  get(id: string) {
    const device = this.cache.get(id);
    if (!device) {
      this.ownerCache.delete(id);
      return undefined;
    }
    this.ownerCache.set(id, device.ownerId);
    return device;
  }
  hasSessionRecord(deviceId: string, sessionId: string, cwd: string): boolean {
    return this.cache.hasSessionRecord(deviceId, sessionId, cwd);
  }
  listMeta(): readonly DeviceMetaSummary[] {
    return this.cache.listMeta();
  }
  cacheRevision(): number {
    return this.cache.getRevision();
  }

  rename(id: string, label: string) {
    const name = validateDeviceName(label);
    const update = this.db
      .prepare('UPDATE devices SET name=? WHERE id=? RETURNING name')
      .get(name, id);
    if (!update) throw new PierError('device_not_found', '设备不存在。', 404);
    this.cache.invalidate();
    return name;
  }

  revoke(id: string) {
    const removed = Number(this.db.prepare('DELETE FROM devices WHERE id=?').run(id).changes) > 0;
    if (removed) this.cache.invalidate();
    this.ownerCache.delete(id);
    return removed;
  }

  operationRoute(id: string): RemoteOperationRoute | undefined {
    const row = this.db
      .prepare('SELECT device,session,digest,recorded_at FROM remote_operations WHERE id=?')
      .get(id);
    return row
      ? {
          device: String(row.device),
          session: String(row.session),
          digest: String(row.digest),
          recordedAt: String(row.recorded_at),
        }
      : undefined;
  }

  registerOperation(
    id: string,
    device: string,
    session: string,
    kind: string,
    payload: unknown,
    options?: RegisterOperationOptions,
  ) {
    sqliteRegisterOperationRoute(
      this.db,
      (key) => this.operationRoute(key),
      id,
      device,
      session,
      kind,
      payload,
      options,
    );
  }

  settleOperationRoute(
    id: string,
    device: string,
    session: string,
    outcome: RemoteOperationRouteOutcome,
  ): boolean {
    return sqliteSettleOperationRoute(this.db, id, device, session, outcome);
  }

  joined(): JoinedHub | undefined {
    const row = this.db.prepare('SELECT value FROM settings WHERE key=?').get('joined_hub');
    return row ? (JSON.parse(String(row.value)) as JoinedHub) : undefined;
  }

  beginPair(origin: string, id: string, code: string, pin?: string): PendingPair {
    const row = this.db.prepare('SELECT value FROM settings WHERE key=?').get('pending_pair');
    if (row) {
      return validateExistingPendingPair(
        JSON.parse(String(row.value)) as PendingPair,
        origin,
        id,
        code,
        pin,
      );
    }
    const pending = createPendingPair(origin, id, code, pin);
    this.db
      .prepare('INSERT INTO settings VALUES(?,?)')
      .run('pending_pair', JSON.stringify(pending));
    return pending;
  }

  clearRejectedPair(pending: PendingPair) {
    this.db
      .prepare('DELETE FROM settings WHERE key=? AND value=?')
      .run('pending_pair', JSON.stringify(pending));
  }

  onJoinChange(listener: (joined: JoinedHub | undefined) => void): () => void {
    this.joinListeners.add(listener);
    return () => {
      this.joinListeners.delete(listener);
    };
  }

  private notifyJoinChange(joined: JoinedHub | undefined) {
    for (const listener of [...this.joinListeners]) {
      try {
        listener(joined);
      } catch {
        /* Isolate listener errors from pairing state transitions. */
      }
    }
  }

  join(hub: JoinedHub) {
    const existing = this.joined();
    assertCanJoinHub(existing, hub, this.list().length);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare('INSERT OR REPLACE INTO settings VALUES(?,?)')
        .run('joined_hub', JSON.stringify(hub));
      this.db.prepare('DELETE FROM settings WHERE key=?').run('pending_pair');
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    if (!existing) this.notifyJoinChange(hub);
  }

  eventCursor(hubId: string, epoch: string, initial: number) {
    const row = this.db
      .prepare('SELECT value FROM settings WHERE key=?')
      .get('hub_event_cursor:' + hubId);
    const parsed = parseEventCursorValue(row ? String(row.value) : undefined, epoch);
    if (parsed !== undefined) return parsed;
    this.saveEventCursor(hubId, epoch, initial);
    return initial;
  }

  saveEventCursor(hubId: string, epoch: string, cursor: number) {
    this.db
      .prepare('INSERT OR REPLACE INTO settings VALUES(?,?)')
      .run('hub_event_cursor:' + hubId, JSON.stringify({ epoch, cursor }));
  }

  leave() {
    const res = this.db.prepare('DELETE FROM settings WHERE key=?').run('joined_hub');
    if (Number(res.changes) > 0) this.notifyJoinChange(undefined);
  }

  listUplinks(): StoredHubUplink[] {
    return this.uplinks.listUplinks();
  }

  getUplink(id: string): StoredHubUplink | undefined {
    return this.uplinks.getUplink(id);
  }

  upsertUplink(input: UpsertHubUplinkInput): StoredHubUplink {
    return this.uplinks.upsertUplink(input);
  }

  updateUplink(id: string, patch: UpdateStoredHubUplinkPatch): StoredHubUplink {
    return this.uplinks.updateUplink(id, patch);
  }

  deleteUplink(id: string): boolean {
    return this.uplinks.deleteUplink(id);
  }

  uplinkEventCursor(id: string, epoch: string, initial: number): number {
    return this.uplinks.uplinkEventCursor(id, epoch, initial);
  }

  saveUplinkEventCursor(id: string, epoch: string, cursor: number): void {
    this.uplinks.saveUplinkEventCursor(id, epoch, cursor);
  }

  ping(): boolean {
    if (this.closed) return false;
    try {
      return Boolean(this.db.prepare('SELECT 1 AS ok').get());
    } catch {
      return false;
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // Best-effort WAL checkpoint during shutdown.
    }
    this.db.close();
  }
}
