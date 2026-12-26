import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { QuotaView } from '@ai-pier/core';
import {
  mergeMonotonicQuotaView,
  mergeRefreshFailureView,
  quotaSlotKey,
  quotaViewOrderMs,
  type QuotaFailureCode,
} from './quota-merge.ts';
import { quotaOwnerKey, quotaTargetKey, quotaViewSchema } from './quota-model.ts';

export interface QuotaMirrorStore {
  readDevice(deviceId: string): Promise<QuotaView[]>;
  replaceDevice(
    deviceId: string,
    views: readonly QuotaView[],
    options?: { requestStartedAtMs?: number },
  ): Promise<void>;
  write(view: QuotaView): Promise<void>;
  /** Conditional failure commit: never overwrites a newer snapshot with a stale pre-refresh baseline. */
  writeRefreshFailure?(
    baseline: QuotaView,
    code: QuotaFailureCode,
    baselineObservedAtMs: number,
    baselineFetchedAtMs: number,
  ): Promise<QuotaView>;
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
  async replaceDevice(
    deviceId: string,
    views: readonly QuotaView[],
    options?: { requestStartedAtMs?: number },
  ): Promise<void> {
    for (const view of views) {
      quotaViewSchema.parse(view);
      if (view.target.deviceId !== deviceId) throw new Error('Quota mirror device mismatch');
    }
    const selectDevice = this.db.prepare(
      'SELECT target_key, payload FROM quota_mirror WHERE device_id=?',
    );
    const deleteByKey = this.db.prepare('DELETE FROM quota_mirror WHERE target_key=?');
    const upsertRow = this.db.prepare(
      'INSERT OR REPLACE INTO quota_mirror(target_key,device_id,payload) VALUES(?,?,?)',
    );
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Single O(K) read & parse of all existing rows for this device.
      const existingRows = selectDevice.all(deviceId) as Array<{
        target_key: string;
        payload: string;
      }>;
      const existingBySlot = new Map<string, { targetKey: string; view: QuotaView }>();
      for (const row of existingRows) {
        const parsed = quotaViewSchema.parse(JSON.parse(String(row.payload)));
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
          deleteByKey.run(existing.targetKey);
        }
        upsertRow.run(winnerKey, deviceId, JSON.stringify(winner));
      }

      // Remove bindings no longer reported by the node, unless written strictly after this list started.
      const cutoffMs = options?.requestStartedAtMs;
      for (const [slot, existing] of existingBySlot) {
        if (seenSlots.has(slot)) continue;
        if (cutoffMs !== undefined && quotaViewOrderMs(existing.view) > cutoffMs) {
          continue;
        }
        deleteByKey.run(existing.targetKey);
      }

      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  private writeSync(view: QuotaView): void {
    quotaViewSchema.parse(view);
    const slot = quotaSlotKey(view.target);
    const existingRows = this.db
      .prepare('SELECT target_key,payload FROM quota_mirror WHERE device_id=?')
      .all(view.target.deviceId) as Array<{ target_key: string; payload: string }>;
    let matched: { targetKey: string; view: QuotaView } | undefined;
    for (const row of existingRows) {
      const previous = quotaViewSchema.parse(JSON.parse(String(row.payload)));
      if (quotaSlotKey(previous.target) === slot) {
        matched = { targetKey: String(row.target_key), view: previous };
        break;
      }
    }
    const { winner, changed } = mergeMonotonicQuotaView(matched?.view, view, 'write');
    if (!changed) return;
    const winnerKey = quotaTargetKey(winner.target);
    if (matched && matched.targetKey !== winnerKey) {
      this.db.prepare('DELETE FROM quota_mirror WHERE target_key=?').run(matched.targetKey);
    }
    this.db
      .prepare('INSERT OR REPLACE INTO quota_mirror(target_key,device_id,payload) VALUES(?,?,?)')
      .run(winnerKey, winner.target.deviceId, JSON.stringify(winner));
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
  async writeRefreshFailure(
    baseline: QuotaView,
    code: QuotaFailureCode,
    baselineObservedAtMs: number,
    baselineFetchedAtMs: number,
  ): Promise<QuotaView> {
    quotaViewSchema.parse(baseline);
    const slot = quotaSlotKey(baseline.target);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existingRows = this.db
        .prepare('SELECT target_key,payload FROM quota_mirror WHERE device_id=?')
        .all(baseline.target.deviceId) as Array<{ target_key: string; payload: string }>;
      let matched: { targetKey: string; view: QuotaView } | undefined;
      for (const row of existingRows) {
        const previous = quotaViewSchema.parse(JSON.parse(String(row.payload)));
        if (quotaSlotKey(previous.target) === slot) {
          matched = { targetKey: String(row.target_key), view: previous };
          break;
        }
      }
      const { view, changed } = mergeRefreshFailureView(
        matched?.view,
        baseline,
        code,
        baselineObservedAtMs,
        baselineFetchedAtMs,
      );
      if (changed) {
        this.db
          .prepare(
            'INSERT OR REPLACE INTO quota_mirror(target_key,device_id,payload) VALUES(?,?,?)',
          )
          .run(quotaTargetKey(view.target), view.target.deviceId, JSON.stringify(view));
      }
      this.db.exec('COMMIT');
      return view;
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
