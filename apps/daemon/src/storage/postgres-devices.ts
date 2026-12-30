import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { PierError, type Session, type SessionList } from '@ai-pier/core';
import {
  assertCanJoinHub,
  assertHubNotJoined,
  assertValidDeviceId,
  createPendingPair,
  digestSecret,
  generateCredential,
  INVITATION_TTL_MS,
  mapDeviceRow,
  mergeDeviceSnapshot,
  normalizeDeviceMetadata,
  normalizeVerifiedOrigin,
  normalizeVerifiedPin,
  parseEventCursorValue,
  selectOfflineDevicesToPrune,
  validateDeviceName,
  validateExistingPendingPair,
  type RawDeviceRow,
} from './devices-logic.ts';
import { pgEnrollDevice, pgRedeemDevice } from './postgres-device-enroll.ts';
import { pgRegisterOperationRoute, pgSettleOperationRoute } from './remote-operation-routes.ts';
import { advisoryLockKey, type PostgresTableNames } from './postgres-schema.ts';
import { activePgTransactionExecutor } from './postgres-tx-context.ts';
import type { PgRunner } from './postgres.ts';
import { PostgresUplinksStore } from './postgres-uplinks.ts';
import type { DeviceMetaSummary } from './devices-types.ts';
import type {
  DevicesStorage,
  JoinedHub,
  PairedDevice,
  PendingPair,
  RegisterOperationOptions,
  RemoteOperationRoute,
  RemoteOperationRouteOutcome,
  SqlExecutor,
  StoredHubUplink,
  UpdateStoredHubUplinkPatch,
  UpsertHubUplinkInput,
  VerifiedDeviceEndpoint,
} from './types.ts';

export class PostgresDevicesStorage implements DevicesStorage {
  private readonly runner: PgRunner;
  private readonly tables: PostgresTableNames;
  private readonly uplinks: PostgresUplinksStore;
  private readonly joinListeners = new Set<(joined: JoinedHub | undefined) => void>();
  private readonly ownerCache = new Map<string, string | undefined>();
  readonly name: string;
  private _id?: string;

  constructor(runner: PgRunner, tables: PostgresTableNames, name = hostname()) {
    this.runner = runner;
    this.tables = tables;
    this.name = name;
    this.uplinks = new PostgresUplinksStore(runner, tables.hubUplinks, () => this.id);
  }

  get id(): string {
    if (!this._id) {
      throw new Error('PostgresDevicesStorage has not been initialized; call await storage.init()');
    }
    return this._id;
  }

  private readExecutor(): SqlExecutor {
    return activePgTransactionExecutor(this.runner) ?? this.runner;
  }

  async init(): Promise<void> {
    await this.runner.query(
      `INSERT INTO ${this.tables.deviceSettings} (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`,
      ['device_id', randomUUID()],
    );
    const res = await this.runner.query<{ value: string }>(
      `SELECT value FROM ${this.tables.deviceSettings} WHERE key = $1`,
      ['device_id'],
    );
    const id = res.rows[0]?.value;
    if (!id) throw new Error('Failed to load stored device identity from PostgreSQL');
    assertValidDeviceId(id);
    this._id = id;
    const owners = await this.runner.query<{ id: string; owner_id: string | null }>(
      `SELECT id, owner_id FROM ${this.tables.devices}`,
    );
    for (const row of owners.rows) {
      this.ownerCache.set(row.id, row.owner_id ?? undefined);
    }
  }

  peekOwner(id: string): { readonly known: boolean; readonly ownerId?: string } {
    if (!this.ownerCache.has(id)) return { known: false };
    return { known: true, ownerId: this.ownerCache.get(id) };
  }

  async issueInvitation(
    ownerId?: string,
    consoleUrl?: string,
    endpoint?: VerifiedDeviceEndpoint,
  ): Promise<string> {
    assertHubNotJoined(await this.joined(), 'issue');
    const code = generateCredential();
    const owner = ownerId?.trim() || null;
    const normalizedConsole = consoleUrl?.trim() || null;
    const origin = normalizeVerifiedOrigin(endpoint?.origin);
    const pin = normalizeVerifiedPin(endpoint?.pin);
    const now = Date.now();
    await this.runner.query(
      `DELETE FROM ${this.tables.deviceInvitations} WHERE expires <= $1 OR redeemed_at IS NOT NULL`,
      [now],
    );
    await this.runner.query(
      `INSERT INTO ${this.tables.deviceInvitations} (hash, expires, owner_id, console_url, origin, pin, redeemed_at) VALUES ($1, $2, $3, $4, $5, $6, NULL)`,
      [digestSecret(code), now + INVITATION_TTL_MS, owner, normalizedConsole, origin, pin],
    );
    return code;
  }

  async redeem(
    code: string,
    id: string,
    name: string,
    token: string,
    fallbackEndpoint?: VerifiedDeviceEndpoint,
  ): Promise<{ hubId: string; consoleUrl?: string }> {
    assertHubNotJoined(await this.joined(), 'redeem');
    const result = await pgRedeemDevice(
      this.runner,
      this.tables,
      this.id,
      code,
      id,
      name,
      token,
      fallbackEndpoint,
    );
    this.ownerCache.set(id, result.ownerId);
    return { hubId: result.hubId, ...(result.consoleUrl && { consoleUrl: result.consoleUrl }) };
  }

  async enroll(
    id: string,
    name: string,
    token: string,
    ownerId?: string,
    endpoint?: VerifiedDeviceEndpoint,
  ): Promise<{ hubId: string; ownerId?: string }> {
    assertHubNotJoined(await this.joined(), 'enroll');
    const result = await pgEnrollDevice(
      this.runner,
      this.tables,
      this.id,
      id,
      name,
      token,
      ownerId,
      endpoint,
    );
    this.ownerCache.set(id, result.enrolledOwner);
    return { hubId: result.hubId, ...(result.ownerId && { ownerId: result.ownerId }) };
  }

  async authorized(id: string, token: string): Promise<boolean> {
    const res = await this.readExecutor().query<{ id: string }>(
      `SELECT id FROM ${this.tables.devices} WHERE id = $1 AND token_hash = $2`,
      [id, digestSecret(token)],
    );
    return res.rows.length > 0;
  }

  async snapshot(id: string, sessions: Session[], issues: SessionList['issues']): Promise<void> {
    await this.runner.transaction(async (tx) => {
      const existing = await tx.query<{ sessions: string }>(
        `SELECT sessions FROM ${this.tables.devices} WHERE id = $1 FOR UPDATE`,
        [id],
      );
      const previous = existing.rows[0] ? (JSON.parse(existing.rows[0].sessions) as Session[]) : [];
      const complete = mergeDeviceSnapshot(previous, sessions, issues);
      await tx.query(
        `UPDATE ${this.tables.devices} SET sessions = $1, issues = $2, last_seen = $3 WHERE id = $4`,
        [JSON.stringify(complete), JSON.stringify(issues), new Date().toISOString(), id],
      );
    });
  }

  async upsertSession(
    id: string,
    session: Session,
  ): Promise<{ previous?: Session; ownerId?: string } | undefined> {
    return this.runner.transaction(async (tx) => {
      const existing = await tx.query<{ sessions: string; owner_id: string | null }>(
        `SELECT sessions, owner_id FROM ${this.tables.devices} WHERE id = $1 FOR UPDATE`,
        [id],
      );
      const row = existing.rows[0];
      if (!row) return undefined;
      const list = JSON.parse(row.sessions) as Session[];
      const index = list.findIndex((item) => item.id === session.id);
      const previous = index >= 0 ? list[index] : undefined;
      if (index >= 0) list[index] = session;
      else list.push(session);
      await tx.query(
        `UPDATE ${this.tables.devices} SET sessions = $1, last_seen = $2 WHERE id = $3`,
        [JSON.stringify(list), new Date().toISOString(), id],
      );
      return { previous, ...(row.owner_id ? { ownerId: row.owner_id } : {}) };
    });
  }

  async setMaintenance(id: string, value?: PairedDevice['maintenance']) {
    await this.runner.query(`UPDATE ${this.tables.devices} SET maintenance=$1 WHERE id=$2`, [
      value ? JSON.stringify(value) : null,
      id,
    ]);
  }
  async updateMetadata(
    id: string,
    meta: { platform?: string; nodeVersion?: string },
  ): Promise<void> {
    const normalized = normalizeDeviceMetadata(meta);
    if (!normalized) return;
    await this.runner.query(
      `UPDATE ${this.tables.devices}
          SET platform = COALESCE($1, platform),
              node_version = COALESCE($2, node_version)
        WHERE id = $3`,
      [normalized.platform, normalized.nodeVersion, id],
    );
  }

  async setLastVerifiedPin(id: string, pin: string | null, origin?: string | null): Promise<void> {
    const normalizedPin = normalizeVerifiedPin(pin);
    if (origin !== undefined) {
      await this.runner.query(
        `UPDATE ${this.tables.devices} SET last_verified_origin = $1, last_verified_pin = $2 WHERE id = $3`,
        [normalizeVerifiedOrigin(origin), normalizedPin, id],
      );
      return;
    }
    await this.runner.query(
      `UPDATE ${this.tables.devices} SET last_verified_pin = $1 WHERE id = $2`,
      [normalizedPin, id],
    );
  }

  async pruneOffline(
    maxAgeMs: number,
    isOnline: (id: string) => boolean,
  ): Promise<Array<{ id: string; ownerId?: string; sessions: Session[] }>> {
    const candidates = selectOfflineDevicesToPrune(await this.list(), maxAgeMs, isOnline);
    const removed: Array<{ id: string; ownerId?: string; sessions: Session[] }> = [];
    for (const device of candidates) {
      if (await this.revoke(device.id)) {
        removed.push({
          id: device.id,
          ...(device.ownerId && { ownerId: device.ownerId }),
          sessions: device.sessions,
        });
      }
    }
    return removed;
  }

  async list(ownerId?: string): Promise<PairedDevice[]> {
    const cols =
      'id, name, owner_id, platform, node_version, last_verified_origin, last_verified_pin, maintenance, last_seen, sessions, issues';
    const executor = this.readExecutor();
    const res =
      ownerId !== undefined
        ? await executor.query<RawDeviceRow & Record<string, unknown>>(
            `SELECT ${cols} FROM ${this.tables.devices} WHERE owner_id = $1 ORDER BY name, id`,
            [ownerId],
          )
        : await executor.query<RawDeviceRow & Record<string, unknown>>(
            `SELECT ${cols} FROM ${this.tables.devices} ORDER BY name, id`,
          );
    const devices = res.rows.map((row) => mapDeviceRow(row));
    for (const device of devices) {
      this.ownerCache.set(device.id, device.ownerId);
    }
    return devices;
  }

  async get(id: string): Promise<PairedDevice | undefined> {
    const res = await this.readExecutor().query<RawDeviceRow & Record<string, unknown>>(
      `SELECT id, name, owner_id, platform, node_version, last_verified_origin, last_verified_pin, maintenance, last_seen, sessions, issues
         FROM ${this.tables.devices} WHERE id = $1`,
      [id],
    );
    if (!res.rows[0]) {
      this.ownerCache.delete(id);
      return undefined;
    }
    const device = mapDeviceRow(res.rows[0]);
    this.ownerCache.set(id, device.ownerId);
    return device;
  }

  async hasSessionRecord(deviceId: string, sessionId: string, cwd: string): Promise<boolean> {
    const res = await this.readExecutor().query<{ found: boolean }>(
      `SELECT EXISTS(
         SELECT 1
           FROM ${this.tables.devices} d,
                jsonb_array_elements(COALESCE(NULLIF(d.sessions, ''), '[]')::jsonb) AS elem
          WHERE d.id = $1
            AND elem->>'id' = $2
            AND elem->>'cwd' = $3
       ) AS found`,
      [deviceId, sessionId, cwd],
    );
    return Boolean(res.rows[0]?.found);
  }

  async listMeta(): Promise<readonly DeviceMetaSummary[]> {
    const res = await this.readExecutor().query<{
      id: string;
      name: string;
      last_seen: string | null;
      maintenance: string | null;
      issues: string | null;
      session_count: number | string;
    }>(
      `SELECT id, name, last_seen, maintenance, issues,
              jsonb_array_length(COALESCE(NULLIF(sessions, ''), '[]')::jsonb) AS session_count
         FROM ${this.tables.devices}
        ORDER BY name, id`,
    );
    return res.rows.map((row) => {
      const issues = row.issues ? (JSON.parse(row.issues) as SessionList['issues']) : [];
      const maintenance = row.maintenance
        ? (JSON.parse(row.maintenance) as PairedDevice['maintenance'])
        : undefined;
      return {
        id: row.id,
        name: row.name,
        ...(row.last_seen && { lastSeen: row.last_seen }),
        ...(maintenance && { maintenance }),
        sessionCount: Number(row.session_count ?? 0),
        issueCount: issues.length,
        issues,
      };
    });
  }

  async rename(id: string, label: string): Promise<string> {
    const name = validateDeviceName(label);
    const res = await this.runner.query<{ name: string }>(
      `UPDATE ${this.tables.devices} SET name = $1 WHERE id = $2 RETURNING name`,
      [name, id],
    );
    if (res.rows.length === 0) throw new PierError('device_not_found', '设备不存在。', 404);
    return name;
  }

  async revoke(id: string): Promise<boolean> {
    const res = await this.runner.query<{ id: string }>(
      `DELETE FROM ${this.tables.devices} WHERE id = $1 RETURNING id`,
      [id],
    );
    this.ownerCache.delete(id);
    return res.rows.length > 0;
  }

  async operationRoute(id: string): Promise<RemoteOperationRoute | undefined> {
    const res = await this.readExecutor().query<{
      device: string;
      session: string;
      digest: string;
      recorded_at: string;
    }>(
      `SELECT device, session, digest, recorded_at FROM ${this.tables.remoteOperations} WHERE id = $1`,
      [id],
    );
    const row = res.rows[0];
    return row
      ? {
          device: row.device,
          session: row.session,
          digest: row.digest,
          recordedAt: row.recorded_at,
        }
      : undefined;
  }

  async registerOperation(
    id: string,
    device: string,
    session: string,
    kind: string,
    payload: unknown,
    options?: RegisterOperationOptions,
  ): Promise<void> {
    await pgRegisterOperationRoute(
      (fn) => this.runner.transaction(fn),
      this.tables.remoteOperations,
      id,
      device,
      session,
      kind,
      payload,
      options,
    );
  }

  async settleOperationRoute(
    id: string,
    device: string,
    session: string,
    outcome: RemoteOperationRouteOutcome,
  ): Promise<boolean> {
    return pgSettleOperationRoute(
      (fn) => this.runner.transaction(fn),
      this.tables.remoteOperations,
      id,
      device,
      session,
      outcome,
    );
  }

  async joined(): Promise<JoinedHub | undefined> {
    const res = await this.readExecutor().query<{ value: string }>(
      `SELECT value FROM ${this.tables.deviceSettings} WHERE key = $1`,
      ['joined_hub'],
    );
    return res.rows[0] ? (JSON.parse(res.rows[0].value) as JoinedHub) : undefined;
  }

  async beginPair(origin: string, id: string, code: string, pin?: string): Promise<PendingPair> {
    return this.runner.transaction(async (tx) => {
      const res = await tx.query<{ value: string }>(
        `SELECT value FROM ${this.tables.deviceSettings} WHERE key = $1 FOR UPDATE`,
        ['pending_pair'],
      );
      if (res.rows[0]) {
        return validateExistingPendingPair(
          JSON.parse(res.rows[0].value) as PendingPair,
          origin,
          id,
          code,
          pin,
        );
      }
      const pending = createPendingPair(origin, id, code, pin);
      await tx.query(`INSERT INTO ${this.tables.deviceSettings} (key, value) VALUES ($1, $2)`, [
        'pending_pair',
        JSON.stringify(pending),
      ]);
      return pending;
    });
  }

  async clearRejectedPair(pending: PendingPair): Promise<void> {
    await this.runner.query(
      `DELETE FROM ${this.tables.deviceSettings} WHERE key = $1 AND value = $2`,
      ['pending_pair', JSON.stringify(pending)],
    );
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

  async join(hub: JoinedHub): Promise<void> {
    const lockKey = advisoryLockKey('ai-pier:device-join', this.tables.schema);
    let wasJoined = false;
    await this.runner.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockKey]);
      const joinedRes = await tx.query<{ value: string }>(
        `SELECT value FROM ${this.tables.deviceSettings} WHERE key = $1`,
        ['joined_hub'],
      );
      const existing = joinedRes.rows[0]
        ? (JSON.parse(joinedRes.rows[0].value) as JoinedHub)
        : undefined;
      wasJoined = Boolean(existing);
      const countRes = await tx.query<{ count: string | number }>(
        `SELECT count(*) AS count FROM ${this.tables.devices}`,
      );
      assertCanJoinHub(existing, hub, Number(countRes.rows[0]?.count ?? 0));
      await tx.query(
        `INSERT INTO ${this.tables.deviceSettings} (key, value) VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        ['joined_hub', JSON.stringify(hub)],
      );
      await tx.query(`DELETE FROM ${this.tables.deviceSettings} WHERE key = $1`, ['pending_pair']);
    });
    if (!wasJoined) this.notifyJoinChange(hub);
  }

  async eventCursor(hubId: string, epoch: string, initial: number): Promise<number> {
    const res = await this.runner.query<{ value: string }>(
      `SELECT value FROM ${this.tables.deviceSettings} WHERE key = $1`,
      ['hub_event_cursor:' + hubId],
    );
    const parsed = parseEventCursorValue(res.rows[0]?.value, epoch);
    if (parsed !== undefined) return parsed;
    await this.saveEventCursor(hubId, epoch, initial);
    return initial;
  }

  async saveEventCursor(hubId: string, epoch: string, cursor: number): Promise<void> {
    await this.runner.query(
      `INSERT INTO ${this.tables.deviceSettings} (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      ['hub_event_cursor:' + hubId, JSON.stringify({ epoch, cursor })],
    );
  }

  async leave(): Promise<void> {
    const res = await this.runner.query(
      `DELETE FROM ${this.tables.deviceSettings} WHERE key = $1 RETURNING key`,
      ['joined_hub'],
    );
    if (res.rows.length > 0) this.notifyJoinChange(undefined);
  }

  listUplinks(): Promise<StoredHubUplink[]> {
    return this.uplinks.listUplinks();
  }

  getUplink(id: string): Promise<StoredHubUplink | undefined> {
    return this.uplinks.getUplink(id);
  }

  upsertUplink(input: UpsertHubUplinkInput): Promise<StoredHubUplink> {
    return this.uplinks.upsertUplink(input);
  }

  updateUplink(id: string, patch: UpdateStoredHubUplinkPatch): Promise<StoredHubUplink> {
    return this.uplinks.updateUplink(id, patch);
  }

  deleteUplink(id: string): Promise<boolean> {
    return this.uplinks.deleteUplink(id);
  }

  uplinkEventCursor(id: string, epoch: string, initial: number): Promise<number> {
    return this.uplinks.uplinkEventCursor(id, epoch, initial);
  }

  saveUplinkEventCursor(id: string, epoch: string, cursor: number): Promise<void> {
    return this.uplinks.saveUplinkEventCursor(id, epoch, cursor);
  }

  async ping(): Promise<boolean> {
    return this.runner.ping();
  }

  async close(): Promise<void> {
    // Pool lifecycle is owned by the parent PierHubStorage (`PostgresHubStorage.close()`).
  }
}
