import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { QuotaView } from '@ai-pier/core';
import { quotaOwnerKey, quotaTargetKey, quotaViewSchema } from './quota-model.ts';

export interface QuotaMirrorStore {
  readDevice(deviceId: string): Promise<QuotaView[]>;
  replaceDevice(deviceId: string, views: readonly QuotaView[]): Promise<void>;
  write(view: QuotaView): Promise<void>;
  /** Conditional CAS write: commits only if the stored view for this `(sourceBindingId, owner)` still has `expectedTargetKey` and is not `scope-unverified`. */
  writeIfTargetUnchanged?(view: QuotaView, expectedTargetKey: string): Promise<boolean>;
  pruneDevices(authorizedDeviceIds: readonly string[]): Promise<void>;
  close(): void | Promise<void>;
}

/** A display mirror only; the Node service is the sole vendor/cooldown owner. */
export class QuotaStore implements QuotaMirrorStore {
  private readonly db: DatabaseSync;
  constructor(stateDir: string) {
    const dir = join(stateDir, 'provider-quota');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const file = join(dir, 'mirror.sqlite');
    this.db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    this.db.exec(`CREATE TABLE IF NOT EXISTS quota_mirror (
      target_key TEXT PRIMARY KEY, device_id TEXT NOT NULL, payload TEXT NOT NULL
    ); CREATE INDEX IF NOT EXISTS quota_mirror_device ON quota_mirror(device_id);`);
  }
  async readDevice(deviceId: string): Promise<QuotaView[]> {
    const rows = this.db
      .prepare('SELECT payload FROM quota_mirror WHERE device_id=? ORDER BY target_key')
      .all(deviceId);
    return rows.map((row) => quotaViewSchema.parse(JSON.parse(String(row.payload))));
  }
  async replaceDevice(deviceId: string, views: readonly QuotaView[]): Promise<void> {
    for (const view of views) {
      quotaViewSchema.parse(view);
      if (view.target.deviceId !== deviceId) throw new Error('Quota mirror device mismatch');
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM quota_mirror WHERE device_id=?').run(deviceId);
      for (const view of views) this.writeSync(view);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  private writeSync(view: QuotaView): void {
    quotaViewSchema.parse(view);
    const existing = this.db
      .prepare('SELECT target_key,payload FROM quota_mirror WHERE device_id=?')
      .all(view.target.deviceId);
    for (const row of existing) {
      const previous = quotaViewSchema.parse(JSON.parse(String(row.payload)));
      if (
        previous.target.sourceBindingId === view.target.sourceBindingId &&
        quotaOwnerKey(previous.target.owner) === quotaOwnerKey(view.target.owner) &&
        quotaTargetKey(previous.target) !== quotaTargetKey(view.target)
      )
        this.db.prepare('DELETE FROM quota_mirror WHERE target_key=?').run(String(row.target_key));
    }
    this.db
      .prepare('INSERT OR REPLACE INTO quota_mirror(target_key,device_id,payload) VALUES(?,?,?)')
      .run(quotaTargetKey(view.target), view.target.deviceId, JSON.stringify(view));
  }
  async write(view: QuotaView): Promise<void> {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.writeSync(view);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  async writeIfTargetUnchanged(view: QuotaView, expectedTargetKey: string): Promise<boolean> {
    quotaViewSchema.parse(view);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db
        .prepare('SELECT target_key,payload FROM quota_mirror WHERE device_id=?')
        .all(view.target.deviceId);
      const match = existing.find((row) => {
        const parsed = quotaViewSchema.parse(JSON.parse(String(row.payload)));
        return (
          parsed.target.sourceBindingId === view.target.sourceBindingId &&
          quotaOwnerKey(parsed.target.owner) === quotaOwnerKey(view.target.owner)
        );
      });
      if (!match || String(match.target_key) !== expectedTargetKey) {
        this.db.exec('ROLLBACK');
        return false;
      }
      const currentStored = quotaViewSchema.parse(JSON.parse(String(match.payload)));
      if (
        currentStored.current.kind === 'unavailable' &&
        currentStored.current.reason === 'scope-unverified'
      ) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.db
        .prepare('INSERT OR REPLACE INTO quota_mirror(target_key,device_id,payload) VALUES(?,?,?)')
        .run(quotaTargetKey(view.target), view.target.deviceId, JSON.stringify(view));
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  async pruneDevices(authorizedDeviceIds: readonly string[]): Promise<void> {
    const authorized = new Set(authorizedDeviceIds);
    const rows = this.db.prepare('SELECT DISTINCT device_id FROM quota_mirror').all();
    for (const row of rows) {
      if (!authorized.has(String(row.device_id)))
        this.db.prepare('DELETE FROM quota_mirror WHERE device_id=?').run(String(row.device_id));
    }
  }
  close(): void {
    this.db.close();
  }
}
