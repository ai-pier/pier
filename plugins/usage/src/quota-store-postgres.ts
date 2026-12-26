import type { QuotaView } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import {
  mergeMonotonicQuotaView,
  mergeRefreshFailureView,
  quotaSlotKey,
  quotaViewOrderMs,
  type QuotaFailureCode,
} from './quota-merge.ts';
import { quotaTargetKey, quotaViewSchema } from './quota-model.ts';
import type { QuotaMirrorStore } from './quota-store.ts';

export class PostgresQuotaStore implements QuotaMirrorStore {
  private readonly table: string;
  private readonly db: PluginPostgresDatabaseContext;
  constructor(db: PluginPostgresDatabaseContext) {
    this.db = db;
    if (!/^[a-z_][a-z0-9_]{0,62}$/i.test(db.schema))
      throw new Error('Invalid quota PostgreSQL schema identifier');
    this.table = `"${db.schema}"."pier_quota_mirror"`;
  }
  async init(): Promise<void> {
    await this.db.query(`CREATE TABLE IF NOT EXISTS ${this.table} (
      target_key TEXT PRIMARY KEY, device_id TEXT NOT NULL, payload JSONB NOT NULL
    )`);
  }
  async readDevice(deviceId: string): Promise<QuotaView[]> {
    const { rows } = await this.db.query(
      `SELECT payload FROM ${this.table} WHERE device_id=$1 ORDER BY target_key`,
      [deviceId],
    );
    return rows.map((row) => quotaViewSchema.parse(row.payload));
  }
  async replaceDevice(
    deviceId: string,
    views: readonly QuotaView[],
    options?: { requestStartedAtMs?: number },
  ): Promise<void> {
    for (const view of views) {
      quotaViewSchema.parse(view);
      if (view.target.deviceId !== deviceId) throw new Error('Quota mirror device mismatch');
    }
    await this.db.transaction(async (tx) => {
      const { rows } = await tx.query<{ target_key: string; payload: unknown }>(
        `SELECT target_key, payload FROM ${this.table} WHERE device_id=$1 FOR UPDATE`,
        [deviceId],
      );
      const existingBySlot = new Map<string, { targetKey: string; view: QuotaView }>();
      for (const row of rows) {
        const parsed = quotaViewSchema.parse(row.payload);
        existingBySlot.set(quotaSlotKey(parsed.target), {
          targetKey: String(row.target_key),
          view: parsed,
        });
      }

      const seenSlots = new Set<string>();
      for (const incoming of views) {
        const slot = quotaSlotKey(incoming.target);
        seenSlots.add(slot);
        const existing = existingBySlot.get(slot);
        const { winner, changed } = mergeMonotonicQuotaView(existing?.view, incoming, 'list');
        if (!changed) continue;
        const winnerKey = quotaTargetKey(winner.target);
        if (existing && existing.targetKey !== winnerKey) {
          await tx.query(`DELETE FROM ${this.table} WHERE target_key=$1`, [existing.targetKey]);
        }
        await tx.query(
          `INSERT INTO ${this.table}(target_key,device_id,payload) VALUES($1,$2,$3::jsonb)
          ON CONFLICT(target_key) DO UPDATE SET payload=excluded.payload`,
          [winnerKey, deviceId, JSON.stringify(winner)],
        );
      }

      const cutoffMs = options?.requestStartedAtMs;
      for (const [slot, existing] of existingBySlot) {
        if (seenSlots.has(slot)) continue;
        if (cutoffMs !== undefined && quotaViewOrderMs(existing.view) > cutoffMs) {
          continue;
        }
        await tx.query(`DELETE FROM ${this.table} WHERE target_key=$1`, [existing.targetKey]);
      }
    });
  }
  async write(view: QuotaView): Promise<void> {
    quotaViewSchema.parse(view);
    await this.db.transaction(async (tx) => {
      const { rows } = await tx.query<{ target_key: string; payload: unknown }>(
        `SELECT target_key, payload FROM ${this.table} WHERE device_id=$1
          AND payload->'target'->>'sourceBindingId'=$2
          AND payload->'target'->'owner'=$3::jsonb FOR UPDATE`,
        [view.target.deviceId, view.target.sourceBindingId, JSON.stringify(view.target.owner)],
      );
      const existing = rows[0]
        ? {
            targetKey: String(rows[0].target_key),
            view: quotaViewSchema.parse(rows[0].payload),
          }
        : undefined;
      const { winner, changed } = mergeMonotonicQuotaView(existing?.view, view, 'write');
      if (!changed) return;
      const winnerKey = quotaTargetKey(winner.target);
      for (const row of rows) {
        if (String(row.target_key) !== winnerKey) {
          await tx.query(`DELETE FROM ${this.table} WHERE target_key=$1`, [String(row.target_key)]);
        }
      }
      await tx.query(
        `INSERT INTO ${this.table}(target_key,device_id,payload) VALUES($1,$2,$3::jsonb)
        ON CONFLICT(target_key) DO UPDATE SET payload=excluded.payload`,
        [winnerKey, winner.target.deviceId, JSON.stringify(winner)],
      );
    });
  }
  async writeRefreshFailure(
    baseline: QuotaView,
    code: QuotaFailureCode,
    baselineObservedAtMs: number,
    baselineFetchedAtMs: number,
  ): Promise<QuotaView> {
    quotaViewSchema.parse(baseline);
    return this.db.transaction(async (tx) => {
      const { rows } = await tx.query<{ target_key: string; payload: unknown }>(
        `SELECT target_key, payload FROM ${this.table} WHERE device_id=$1
          AND payload->'target'->>'sourceBindingId'=$2
          AND payload->'target'->'owner'=$3::jsonb FOR UPDATE`,
        [
          baseline.target.deviceId,
          baseline.target.sourceBindingId,
          JSON.stringify(baseline.target.owner),
        ],
      );
      const existing = rows[0] ? quotaViewSchema.parse(rows[0].payload) : undefined;
      const { view, changed } = mergeRefreshFailureView(
        existing,
        baseline,
        code,
        baselineObservedAtMs,
        baselineFetchedAtMs,
      );
      if (changed) {
        await tx.query(
          `INSERT INTO ${this.table}(target_key,device_id,payload) VALUES($1,$2,$3::jsonb)
          ON CONFLICT(target_key) DO UPDATE SET payload=excluded.payload`,
          [quotaTargetKey(view.target), view.target.deviceId, JSON.stringify(view)],
        );
      }
      return view;
    });
  }
  async writeIfTargetUnchanged(view: QuotaView, expectedTargetKey: string): Promise<boolean> {
    quotaViewSchema.parse(view);
    return this.db.transaction(async (tx) => {
      const { rows } = await tx.query(
        `SELECT target_key, payload FROM ${this.table} WHERE device_id=$1
          AND payload->'target'->>'sourceBindingId'=$2
          AND payload->'target'->'owner'=$3::jsonb FOR UPDATE`,
        [view.target.deviceId, view.target.sourceBindingId, JSON.stringify(view.target.owner)],
      );
      if (rows.length !== 1 || String(rows[0]!.target_key) !== expectedTargetKey) return false;
      const currentStored = quotaViewSchema.parse(rows[0]!.payload);
      if (
        currentStored.current.kind === 'unavailable' &&
        currentStored.current.reason === 'scope-unverified'
      ) {
        return false;
      }
      await tx.query(
        `INSERT INTO ${this.table}(target_key,device_id,payload) VALUES($1,$2,$3::jsonb)
        ON CONFLICT(target_key) DO UPDATE SET payload=excluded.payload`,
        [quotaTargetKey(view.target), view.target.deviceId, JSON.stringify(view)],
      );
      return true;
    });
  }
  async pruneDevices(authorizedDeviceIds: readonly string[]): Promise<void> {
    await this.db.query(`DELETE FROM ${this.table} WHERE NOT(device_id=ANY($1::text[]))`, [
      [...authorizedDeviceIds],
    ]);
  }
  close(): void {
    // The host owns the managed PostgreSQL connection.
  }
}
