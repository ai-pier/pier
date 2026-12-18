import type { QuotaView } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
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
  async replaceDevice(deviceId: string, views: readonly QuotaView[]): Promise<void> {
    for (const view of views) {
      quotaViewSchema.parse(view);
      if (view.target.deviceId !== deviceId) throw new Error('Quota mirror device mismatch');
    }
    await this.db.transaction(async (tx) => {
      await tx.query(`DELETE FROM ${this.table} WHERE device_id=$1`, [deviceId]);
      for (const view of views)
        await tx.query(
          `INSERT INTO ${this.table}(target_key,device_id,payload) VALUES($1,$2,$3::jsonb)`,
          [quotaTargetKey(view.target), deviceId, JSON.stringify(view)],
        );
    });
  }
  async write(view: QuotaView): Promise<void> {
    quotaViewSchema.parse(view);
    await this.db.transaction(async (tx) => {
      await tx.query(
        `DELETE FROM ${this.table} WHERE device_id=$1
          AND payload->'target'->>'sourceBindingId'=$2
          AND payload->'target'->'owner'=$3::jsonb AND target_key<>$4`,
        [
          view.target.deviceId,
          view.target.sourceBindingId,
          JSON.stringify(view.target.owner),
          quotaTargetKey(view.target),
        ],
      );
      await tx.query(
        `INSERT INTO ${this.table}(target_key,device_id,payload) VALUES($1,$2,$3::jsonb)
        ON CONFLICT(target_key) DO UPDATE SET payload=excluded.payload`,
        [quotaTargetKey(view.target), view.target.deviceId, JSON.stringify(view)],
      );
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
