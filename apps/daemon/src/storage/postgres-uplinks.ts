import { randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import { hubOrigin, validateConsoleUrl } from '../hub-origin.ts';
import { normalizeUplinkPolicy, parseStoredUplinkPolicy } from '../uplink-policy.ts';
import type { PgRunner } from './postgres.ts';
import {
  mapHubUplinkRow,
  type RawHubUplinkRow,
  type StoredHubUplink,
  type UpdateStoredHubUplinkPatch,
  type UpsertHubUplinkInput,
} from './uplink-types.ts';

const UPLINK_COLUMNS =
  'id, hub_id, origin, device_id, token, pin, name, console_url, enabled, policy_json, created_at, updated_at, event_epoch, event_cursor';

export class PostgresUplinksStore {
  private readonly runner: PgRunner;
  private readonly tableName: string;
  private readonly getDefaultDeviceId: () => string;

  constructor(runner: PgRunner, tableName: string, getDefaultDeviceId: () => string) {
    this.runner = runner;
    this.tableName = tableName;
    this.getDefaultDeviceId = getDefaultDeviceId;
  }

  async listUplinks(): Promise<StoredHubUplink[]> {
    const res = await this.runner.query<RawHubUplinkRow & Record<string, unknown>>(
      `SELECT ${UPLINK_COLUMNS} FROM ${this.tableName} ORDER BY created_at ASC, id ASC`,
    );
    return res.rows.map((row) => mapHubUplinkRow(row));
  }

  async getUplink(id: string): Promise<StoredHubUplink | undefined> {
    const res = await this.runner.query<RawHubUplinkRow & Record<string, unknown>>(
      `SELECT ${UPLINK_COLUMNS} FROM ${this.tableName} WHERE id = $1`,
      [id],
    );
    return res.rows[0] ? mapHubUplinkRow(res.rows[0]) : undefined;
  }

  async upsertUplink(input: UpsertHubUplinkInput): Promise<StoredHubUplink> {
    const origin = hubOrigin(input.origin);
    const consoleUrl = validateConsoleUrl(input.consoleUrl);
    const name = input.name?.trim().slice(0, 128) || null;
    const pin = input.pin?.trim() || null;
    const enabled = input.enabled !== false;
    const now = new Date().toISOString();

    return this.runner.transaction(async (tx) => {
      const existingRes = await tx.query<RawHubUplinkRow & Record<string, unknown>>(
        `SELECT ${UPLINK_COLUMNS} FROM ${this.tableName} WHERE hub_id = $1 OR origin = $2 FOR UPDATE`,
        [input.hubId, origin],
      );
      if (existingRes.rows.length > 1) {
        throw new PierError('uplink_conflict', '目标工作区地址与已有上行通道冲突。', 409);
      }
      const existing = existingRes.rows[0];
      if (existing) {
        const existingId = String(existing.id);
        const stableDeviceId = String(existing.device_id);
        const existingPolicy = parseStoredUplinkPolicy(String(existing.policy_json));
        const nextPolicy = input.policy
          ? normalizeUplinkPolicy(input.policy, existingPolicy)
          : existingPolicy;
        const updated = await tx.query<RawHubUplinkRow & Record<string, unknown>>(
          `UPDATE ${this.tableName}
              SET hub_id = $1, origin = $2, device_id = $3, token = $4, pin = $5,
                  name = $6, console_url = $7, enabled = $8, policy_json = $9, updated_at = $10
            WHERE id = $11
           RETURNING ${UPLINK_COLUMNS}`,
          [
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
          ],
        );
        return mapHubUplinkRow(updated.rows[0]!);
      }

      const policy = normalizeUplinkPolicy(input.policy);

      const id = randomUUID();
      const deviceId = input.deviceId?.trim() || this.getDefaultDeviceId();
      const inserted = await tx.query<RawHubUplinkRow & Record<string, unknown>>(
        `INSERT INTO ${this.tableName} (
           id, hub_id, origin, device_id, token, pin, name, console_url,
           enabled, policy_json, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING ${UPLINK_COLUMNS}`,
        [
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
        ],
      );
      return mapHubUplinkRow(inserted.rows[0]!);
    });
  }

  async updateUplink(id: string, patch: UpdateStoredHubUplinkPatch): Promise<StoredHubUplink> {
    const existing = await this.getUplink(id);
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

    const updated = await this.runner.query<RawHubUplinkRow & Record<string, unknown>>(
      `UPDATE ${this.tableName}
          SET enabled = $1, name = $2, console_url = $3, policy_json = $4, updated_at = $5
        WHERE id = $6
       RETURNING ${UPLINK_COLUMNS}`,
      [nextEnabled, nextName, nextConsoleUrl, JSON.stringify(nextPolicy), now, id],
    );
    if (!updated.rows[0]) {
      throw new PierError('uplink_not_found', '上行通道不存在。', 404);
    }
    return mapHubUplinkRow(updated.rows[0]);
  }

  async deleteUplink(id: string): Promise<boolean> {
    const res = await this.runner.query<{ id: string }>(
      `DELETE FROM ${this.tableName} WHERE id = $1 RETURNING id`,
      [id],
    );
    return res.rows.length > 0;
  }

  async uplinkEventCursor(id: string, epoch: string, initial: number): Promise<number> {
    const res = await this.runner.query<{
      event_epoch: string | null;
      event_cursor: string | number | null;
    }>(`SELECT event_epoch, event_cursor FROM ${this.tableName} WHERE id = $1`, [id]);
    const row = res.rows[0];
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
    await this.saveUplinkEventCursor(id, epoch, initial);
    return initial;
  }

  async saveUplinkEventCursor(id: string, epoch: string, cursor: number): Promise<void> {
    await this.runner.query(
      `UPDATE ${this.tableName} SET event_epoch = $1, event_cursor = $2 WHERE id = $3`,
      [epoch, cursor, id],
    );
  }
}
