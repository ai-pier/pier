import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hostname } from 'node:os';
import { PierError, type Session, type SessionList } from '@ai-pier/core';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const credential = () => randomBytes(32).toString('base64url');
export const deviceIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export interface PairedDevice {
  id: string;
  name: string;
  ownerId?: string;
  platform?: string;
  nodeVersion?: string;
  lastSeen?: string;
  sessions: Session[];
  issues: SessionList['issues'];
}
export interface JoinedHub {
  id: string;
  origin: string;
  token: string;
  pin?: string;
}
export interface PendingPair extends JoinedHub {
  code: string;
}

/** One database owns pairing, stable identity and the latest metadata snapshot. */
export class DevicesStore {
  private readonly db: DatabaseSync;
  private closed = false;
  readonly id: string;
  readonly name: string;
  constructor(directory: string, name = hostname()) {
    this.db = new DatabaseSync(join(directory, 'devices.sqlite'));
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS invitations(hash TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL, last_seen TEXT, sessions TEXT NOT NULL DEFAULT '[]');
      CREATE TABLE IF NOT EXISTS remote_operations(id TEXT PRIMARY KEY, device TEXT NOT NULL, session TEXT NOT NULL, digest TEXT NOT NULL, recorded_at TEXT NOT NULL);`);
    if (
      !this.db
        .prepare('PRAGMA table_info(devices)')
        .all()
        .some((row) => row.name === 'pair_hash')
    )
      this.db.exec('ALTER TABLE devices ADD COLUMN pair_hash TEXT');
    if (
      !this.db
        .prepare('PRAGMA table_info(devices)')
        .all()
        .some((row) => row.name === 'issues')
    )
      this.db.exec("ALTER TABLE devices ADD COLUMN issues TEXT NOT NULL DEFAULT '[]'");
    if (
      !this.db
        .prepare('PRAGMA table_info(devices)')
        .all()
        .some((row) => row.name === 'owner_id')
    )
      this.db.exec('ALTER TABLE devices ADD COLUMN owner_id TEXT');
    if (
      !this.db
        .prepare('PRAGMA table_info(invitations)')
        .all()
        .some((row) => row.name === 'owner_id')
    )
      this.db.exec('ALTER TABLE invitations ADD COLUMN owner_id TEXT');
    if (
      !this.db
        .prepare('PRAGMA table_info(devices)')
        .all()
        .some((row) => row.name === 'platform')
    )
      this.db.exec('ALTER TABLE devices ADD COLUMN platform TEXT');
    if (
      !this.db
        .prepare('PRAGMA table_info(devices)')
        .all()
        .some((row) => row.name === 'node_version')
    )
      this.db.exec('ALTER TABLE devices ADD COLUMN node_version TEXT');
    this.db.prepare('INSERT OR IGNORE INTO settings VALUES(?,?)').run('device_id', randomUUID());
    this.id = String(
      this.db.prepare('SELECT value FROM settings WHERE key=?').get('device_id')!.value,
    );
    this.name = name;
    if (!deviceIdPattern.test(this.id)) throw new Error('Invalid stored device identity');
  }
  issueInvitation(ownerId?: string) {
    if (this.joined())
      throw new PierError('node_not_hub', '此设备已加入其他工作区，不能创建配对码。', 409);
    const code = credential();
    const owner = ownerId?.trim() || null;
    this.db.prepare('DELETE FROM invitations WHERE expires<=?').run(Date.now());
    this.db
      .prepare('INSERT INTO invitations(hash,expires,owner_id) VALUES(?,?,?)')
      .run(digest(code), Date.now() + 600000, owner);
    return code;
  }
  redeem(code: string, id: string, name: string, token: string) {
    if (this.joined()) throw new PierError('node_not_hub', '此设备不是汇总中心。', 409);
    if (!deviceIdPattern.test(id) || id === this.id || !name.trim() || name.length > 128)
      throw new PierError('invalid_device', '设备身份无效。', 400);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db
        .prepare('SELECT token_hash,pair_hash,owner_id FROM devices WHERE id=?')
        .get(id) as
        | { token_hash?: string; pair_hash?: string | null; owner_id?: string | null }
        | undefined;
      if (
        existing &&
        existing.token_hash === digest(token) &&
        existing.pair_hash === digest(code)
      ) {
        this.db.exec('COMMIT');
        return { hubId: this.id };
      }
      const invitation = this.db
        .prepare('SELECT owner_id FROM invitations WHERE hash=? AND expires>?')
        .get(digest(code), Date.now()) as { owner_id?: string | null } | undefined;
      if (!invitation) {
        if (existing) {
          throw new PierError('device_exists', '该设备已经配对，请先解除原配对。', 409);
        }
        throw new PierError('pair_expired', '配对码无效、已使用或已过期。', 410);
      }
      const inviteOwner = invitation.owner_id ?? null;
      if (existing) {
        const existingOwner = existing.owner_id ?? null;
        if (existingOwner !== inviteOwner) {
          throw new PierError(
            'device_owner_conflict',
            '该设备已绑定至其他用户，请先解除原绑定。',
            409,
          );
        }
        this.db.prepare('DELETE FROM invitations WHERE hash=?').run(digest(code));
        this.db
          .prepare('UPDATE devices SET name=?, token_hash=?, pair_hash=? WHERE id=?')
          .run(name.trim(), digest(token), digest(code), id);
        this.db.exec('COMMIT');
        return { hubId: this.id };
      }
      this.db.prepare('DELETE FROM invitations WHERE hash=?').run(digest(code));
      this.db
        .prepare('INSERT INTO devices(id,name,token_hash,pair_hash,owner_id) VALUES(?,?,?,?,?)')
        .run(id, name.trim(), digest(token), digest(code), inviteOwner);
      this.db.exec('COMMIT');
      return { hubId: this.id };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  /** Enroll or refresh a device credential directly via host-authenticated enrollment. */
  enroll(id: string, name: string, token: string, ownerId?: string) {
    if (this.joined()) throw new PierError('node_not_hub', '此设备不是汇总中心。', 409);
    const trimmedName = name.trim();
    const owner = ownerId?.trim() || null;
    if (!deviceIdPattern.test(id) || id === this.id || !trimmedName || trimmedName.length > 128)
      throw new PierError('invalid_device', '设备身份无效。', 400);
    if (owner && owner.length > 256)
      throw new PierError('invalid_owner', '设备归属标识无效。', 400);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db.prepare('SELECT owner_id FROM devices WHERE id=?').get(id) as
        | { owner_id?: string | null }
        | undefined;
      if (existing) {
        const existingOwner = existing.owner_id ?? null;
        if (existingOwner !== owner)
          throw new PierError(
            'device_owner_conflict',
            '该设备已绑定至其他用户，请先解除原绑定。',
            409,
          );
        this.db
          .prepare('UPDATE devices SET name=?, token_hash=?, pair_hash=NULL WHERE id=?')
          .run(trimmedName, digest(token), id);
      } else {
        this.db
          .prepare(
            'INSERT INTO devices(id,name,token_hash,pair_hash,owner_id) VALUES(?,?,?,NULL,?)',
          )
          .run(id, trimmedName, digest(token), owner);
      }
      this.db.exec('COMMIT');
      return { hubId: this.id, ...(owner && { ownerId: owner }) };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  authorized(id: string, token: string) {
    return !!this.db
      .prepare('SELECT id FROM devices WHERE id=? AND token_hash=?')
      .get(id, digest(token));
  }
  snapshot(id: string, sessions: Session[], issues: SessionList['issues']) {
    const failed = new Set(issues.map((issue) => issue.agent));
    const previous = this.get(id)?.sessions ?? [];
    const complete = [
      ...sessions.filter((session) => !failed.has(session.agent)),
      ...previous.filter((session) => failed.has(session.agent)),
    ];
    this.db
      .prepare('UPDATE devices SET sessions=?,issues=?,last_seen=? WHERE id=?')
      .run(JSON.stringify(complete), JSON.stringify(issues), new Date().toISOString(), id);
  }
  updateMetadata(id: string, meta: { platform?: string; nodeVersion?: string }) {
    const platform = meta.platform?.trim().slice(0, 64) || null;
    const nodeVersion = meta.nodeVersion?.trim().slice(0, 32) || null;
    if (!platform && !nodeVersion) return;
    this.db
      .prepare(
        'UPDATE devices SET platform=COALESCE(?,platform), node_version=COALESCE(?,node_version) WHERE id=?',
      )
      .run(platform, nodeVersion, id);
  }
  pruneOffline(maxAgeMs: number, isOnline: (id: string) => boolean) {
    const cutoff = Date.now() - Math.max(0, maxAgeMs);
    const removed: Array<{ id: string; sessions: Session[] }> = [];
    for (const device of this.list()) {
      if (isOnline(device.id)) continue;
      const seenMs = device.lastSeen ? Date.parse(device.lastSeen) : 0;
      if (Number.isNaN(seenMs) || seenMs <= cutoff) {
        if (this.revoke(device.id)) removed.push({ id: device.id, sessions: device.sessions });
      }
    }
    return removed;
  }
  list(ownerId?: string): PairedDevice[] {
    const rows =
      ownerId !== undefined
        ? this.db
            .prepare(
              'SELECT id,name,owner_id,platform,node_version,last_seen,sessions,issues FROM devices WHERE owner_id=? ORDER BY name,id',
            )
            .all(ownerId)
        : this.db
            .prepare(
              'SELECT id,name,owner_id,platform,node_version,last_seen,sessions,issues FROM devices ORDER BY name,id',
            )
            .all();
    return rows.map((row) => ({
      id: String(row.id),
      name: String(row.name),
      ...(row.owner_id ? { ownerId: String(row.owner_id) } : {}),
      ...(row.platform ? { platform: String(row.platform) } : {}),
      ...(row.node_version ? { nodeVersion: String(row.node_version) } : {}),
      ...(row.last_seen ? { lastSeen: String(row.last_seen) } : {}),
      sessions: JSON.parse(String(row.sessions)),
      issues: JSON.parse(String(row.issues)),
    }));
  }
  get(id: string) {
    return this.list().find((d) => d.id === id);
  }
  rename(id: string, label: string) {
    const name = label.trim();
    if (!name || name.length > 128)
      throw new PierError('invalid_device_name', '请输入 1 至 128 个字符的设备名称。', 400);
    const update = this.db
      .prepare('UPDATE devices SET name=? WHERE id=? RETURNING name')
      .get(name, id);
    if (!update) throw new PierError('device_not_found', '设备不存在。', 404);
    return name;
  }
  revoke(id: string) {
    return Number(this.db.prepare('DELETE FROM devices WHERE id=?').run(id).changes) > 0;
  }
  operationRoute(id: string) {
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
  registerOperation(id: string, device: string, session: string, kind: string, payload: unknown) {
    const value = digest(JSON.stringify([device, session, kind, payload]));
    this.db
      .prepare('INSERT OR IGNORE INTO remote_operations VALUES(?,?,?,?,?)')
      .run(id, device, session, value, new Date().toISOString());
    const saved = this.operationRoute(id)!;
    if (saved.device !== device || saved.session !== session || saved.digest !== value)
      throw new PierError('request_conflict', '这个请求标识已用于另一次操作。', 409);
  }
  joined(): JoinedHub | undefined {
    const row = this.db.prepare('SELECT value FROM settings WHERE key=?').get('joined_hub');
    return row ? (JSON.parse(String(row.value)) as JoinedHub) : undefined;
  }
  beginPair(origin: string, id: string, code: string, pin?: string): PendingPair {
    const row = this.db.prepare('SELECT value FROM settings WHERE key=?').get('pending_pair');
    if (row) {
      const pending = JSON.parse(String(row.value)) as PendingPair;
      if (
        pending.origin !== origin ||
        pending.id !== id ||
        pending.code !== code ||
        pending.pin !== pin
      )
        throw new PierError('pair_pending', '已有未确认的配对，请使用原配对链接继续。', 409);
      return pending;
    }
    const pending = { origin, id, code, token: credential(), ...(pin && { pin }) };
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
  join(hub: JoinedHub) {
    const existing = this.joined();
    if (existing && existing.id !== hub.id)
      throw new PierError('already_joined', '此设备已加入其他工作区。', 409);
    if (this.list().length)
      throw new PierError(
        'hub_has_devices',
        '此设备已是其他设备的中心，不能直接加入另一个中心。',
        409,
      );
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
  }
  eventCursor(hubId: string, epoch: string, initial: number) {
    const row = this.db
      .prepare('SELECT value FROM settings WHERE key=?')
      .get('hub_event_cursor:' + hubId);
    if (row) {
      const value = JSON.parse(String(row.value));
      if (value.epoch === epoch && Number.isSafeInteger(value.cursor) && value.cursor >= 0)
        return value.cursor as number;
    }
    this.saveEventCursor(hubId, epoch, initial);
    return initial;
  }
  saveEventCursor(hubId: string, epoch: string, cursor: number) {
    this.db
      .prepare('INSERT OR REPLACE INTO settings VALUES(?,?)')
      .run('hub_event_cursor:' + hubId, JSON.stringify({ epoch, cursor }));
  }
  leave() {
    this.db.prepare('DELETE FROM settings WHERE key=?').run('joined_hub');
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
