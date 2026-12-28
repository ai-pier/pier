import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { PierError } from '@ai-pier/core';
import { hubOrigin, validateConsoleUrl } from '../hub-origin.ts';
import { normalizeUplinkPolicy, parseStoredUplinkPolicy } from '../uplink-policy.ts';
import {
  mapHubUplinkRow,
  type RawHubUplinkRow,
  type StoredHubUplink,
  type UpdateStoredHubUplinkPatch,
  type UpsertHubUplinkInput,
} from './uplink-types.ts';

const UPLINK_COLUMNS =
  'id, hub_id, origin, device_id, token, pin, name, console_url, enabled, policy_json, created_at, updated_at, event_epoch, event_cursor';

export function initSqliteUplinksTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS hub_uplinks(
      id TEXT PRIMARY KEY,
      hub_id TEXT NOT NULL UNIQUE,
      origin TEXT NOT NULL UNIQUE,
      device_id TEXT NOT NULL,
      token TEXT NOT NULL,
      pin TEXT,
      name TEXT,
      console_url TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      policy_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      event_epoch TEXT,
      event_cursor INTEGER
    );
  `);
}

export class SqliteUplinksStore {
  private readonly db: DatabaseSync;
  private readonly defaultDeviceId: string;

  constructor(db: DatabaseSync, defaultDeviceId: string) {
    this.db = db;
    this.defaultDeviceId = defaultDeviceId;
    initSqliteUplinksTable(db);
  }

  listUplinks(): StoredHubUplink[] {
    const rows = this.db
      .prepare(`SELECT ${UPLINK_COLUMNS} FROM hub_uplinks ORDER BY created_at ASC, id ASC`)
      .all() as unknown as RawHubUplinkRow[];
    return rows.map((row) => mapHubUplinkRow(row));
  }

  getUplink(id: string): StoredHubUplink | undefined {
    const row = this.db
      .prepare(`SELECT ${UPLINK_COLUMNS} FROM hub_uplinks WHERE id = ?`)
      .get(id) as unknown as RawHubUplinkRow | undefined;
    return row ? mapHubUplinkRow(row) : undefined;
  }

  upsertUplink(input: UpsertHubUplinkInput): StoredHubUplink {
    const origin = hubOrigin(input.origin);
    const consoleUrl = validateConsoleUrl(input.consoleUrl);
    const name = input.name?.trim().slice(0, 128) || null;
    const pin = input.pin?.trim() || null;
    const enabled = input.enabled === false ? 0 : 1;
    const now = new Date().toISOString();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const byHub = this.db
        .prepare(`SELECT ${UPLINK_COLUMNS} FROM hub_uplinks WHERE hub_id = ?`)
        .get(input.hubId) as unknown as RawHubUplinkRow | undefined;
      const byOrigin = this.db
        .prepare(`SELECT ${UPLINK_COLUMNS} FROM hub_uplinks WHERE origin = ?`)
        .get(origin) as unknown as RawHubUplinkRow | undefined;

      if (byHub && byOrigin && String(byHub.id) !== String(byOrigin.id)) {
        throw new PierError('uplink_conflict', '目标工作区地址与已有上行通道冲突。', 409);
      }
      const existing = byHub ?? byOrigin;
      if (existing) {
        const existingId = String(existing.id);
        // Preserve stable `device_id` and existing policy fields unless explicitly overridden.
        const stableDeviceId = String(existing.device_id);
        const existingPolicy = parseStoredUplinkPolicy(String(existing.policy_json));
        const nextPolicy = input.policy
          ? normalizeUplinkPolicy(input.policy, existingPolicy)
          : existingPolicy;
        this.db
          .prepare(
            `UPDATE hub_uplinks
                SET hub_id = ?, origin = ?, device_id = ?, token = ?, pin = ?,
                    name = ?, console_url = ?, enabled = ?, policy_json = ?, updated_at = ?
              WHERE id = ?`,
          )
          .run(
            input.hubId,
            origin,
            stableDeviceId,
            input.token,
            pin,
            name ?? (existing.name ? String(existing.name) : null),
            consoleUrl ?? (existing.console_url ? String(existing.console_url) : null),
            enabled,
            JSON.stringify(nextPolicy),
            now,
            existingId,
          );
        this.db.exec('COMMIT');
        return this.getUplink(existingId)!;
      }

      const policy = normalizeUplinkPolicy(input.policy);

      const id = randomUUID();
      const deviceId = input.deviceId?.trim() || this.defaultDeviceId;
      this.db
        .prepare(
          `INSERT INTO hub_uplinks(
             id, hub_id, origin, device_id, token, pin, name, console_url,
             enabled, policy_json, created_at, updated_at
           ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.hubId,
          origin,
          deviceId,
          input.token,
          pin,
          name,
          consoleUrl ?? null,
          enabled,
          JSON.stringify(policy),
          now,
          now,
        );
      this.db.exec('COMMIT');
      return this.getUplink(id)!;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  updateUplink(id: string, patch: UpdateStoredHubUplinkPatch): StoredHubUplink {
    const existing = this.getUplink(id);
    if (!existing) {
      throw new PierError('uplink_not_found', '上行通道不存在。', 404);
    }
    const nextEnabled = patch.enabled !== undefined ? patch.enabled : existing.enabled;
    const nextName =
      patch.name === null
        ? null
        : patch.name !== undefined
          ? patch.name.trim().slice(0, 128) || null
          : (existing.name ?? null);
    const nextConsoleUrl =
      patch.consoleUrl === null
        ? null
        : patch.consoleUrl !== undefined
          ? (validateConsoleUrl(patch.consoleUrl) ?? null)
          : (existing.consoleUrl ?? null);
    const nextPolicy = patch.policy ? normalizeUplinkPolicy(patch.policy) : existing.policy;
    const now = new Date().toISOString();

    this.db
      .prepare(
        `UPDATE hub_uplinks
            SET enabled = ?, name = ?, console_url = ?, policy_json = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(nextEnabled ? 1 : 0, nextName, nextConsoleUrl, JSON.stringify(nextPolicy), now, id);
    return this.getUplink(id)!;
  }

  deleteUplink(id: string): boolean {
    const res = this.db.prepare('DELETE FROM hub_uplinks WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  uplinkEventCursor(id: string, epoch: string, initial: number): number {
    const row = this.db
      .prepare('SELECT event_epoch, event_cursor FROM hub_uplinks WHERE id = ?')
      .get(id) as { event_epoch?: string | null; event_cursor?: number | null } | undefined;
    if (
      row &&
      row.event_epoch === epoch &&
      row.event_cursor !== null &&
      row.event_cursor !== undefined &&
      Number.isSafeInteger(Number(row.event_cursor)) &&
      Number(row.event_cursor) >= 0
    ) {
      return Number(row.event_cursor);
    }
    this.saveUplinkEventCursor(id, epoch, initial);
    return initial;
  }

  saveUplinkEventCursor(id: string, epoch: string, cursor: number): void {
    this.db
      .prepare('UPDATE hub_uplinks SET event_epoch = ?, event_cursor = ? WHERE id = ?')
      .run(epoch, cursor, id);
  }
}

export function wrapSqliteUplinks(store: {
  listUplinks(): StoredHubUplink[];
  getUplink(id: string): StoredHubUplink | undefined;
  upsertUplink(input: UpsertHubUplinkInput): StoredHubUplink;
  updateUplink(id: string, patch: UpdateStoredHubUplinkPatch): StoredHubUplink;
  deleteUplink(id: string): boolean;
  uplinkEventCursor(id: string, epoch: string, initial: number): number;
  saveUplinkEventCursor(id: string, epoch: string, cursor: number): void;
}) {
  return {
    listUplinks: async () => store.listUplinks(),
    getUplink: async (id: string) => store.getUplink(id),
    upsertUplink: async (input: UpsertHubUplinkInput) => store.upsertUplink(input),
    updateUplink: async (id: string, patch: UpdateStoredHubUplinkPatch) =>
      store.updateUplink(id, patch),
    deleteUplink: async (id: string) => store.deleteUplink(id),
    uplinkEventCursor: async (id: string, epoch: string, initial: number) =>
      store.uplinkEventCursor(id, epoch, initial),
    saveUplinkEventCursor: async (id: string, epoch: string, cursor: number) =>
      store.saveUplinkEventCursor(id, epoch, cursor),
  };
}
