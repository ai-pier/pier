import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PierError } from '@ai-pier/core';
import {
  assetCompositeKey,
  canonicalizePayload,
  hashPayload,
  normalizeScope,
  parseAssetPayload,
  syncAssetKeyPattern,
  syncAssetKinds,
  type AssetScope,
  type DeviceBaseline,
  type DeviceLocalOverlay,
  type GitBackupConfig,
  type SyncAsset,
  type SyncAssetKind,
  type SyncAssetPayload,
  type SyncAssetRevision,
  type SyncConflict,
  type SyncConflictReason,
  type SyncConflictResolution,
  type SyncDeviceOs,
  type SyncDeviceState,
  type SyncPlan,
  type SyncSnapshot,
  type UnsupportedSourceInfo,
} from './model.ts';
import { assertNoSecrets } from './security.ts';

export function syncPluginDir(stateDir: string): string {
  const dir = join(stateDir, 'plugins', 'sync');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function localOverlayPath(stateDir: string): string {
  return join(syncPluginDir(stateDir), 'local.json');
}

export function readLocalOverlay(stateDir: string): DeviceLocalOverlay {
  const file = localOverlayPath(stateDir);
  try {
    const raw = readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const obj = parsed as Record<string, unknown>;
    const strArr = (v: unknown) =>
      Array.isArray(v)
        ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        : undefined;
    const strRec = (v: unknown) => {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
      const out: Record<string, string> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        if (typeof val === 'string') out[k] = val;
      }
      return Object.keys(out).length ? out : undefined;
    };
    return {
      ...(strArr(obj.disabledAssets) && { disabledAssets: strArr(obj.disabledAssets) }),
      ...(strArr(obj.disabledRuntimes) && { disabledRuntimes: strArr(obj.disabledRuntimes) }),
      ...(strArr(obj.deviceTags) && { deviceTags: strArr(obj.deviceTags) }),
      ...(strRec(obj.pathOverrides) && { pathOverrides: strRec(obj.pathOverrides) }),
      ...(strRec(obj.envOverrides) && { envOverrides: strRec(obj.envOverrides) }),
      ...(typeof obj.homeDirOverride === 'string' && obj.homeDirOverride.trim()
        ? { homeDirOverride: obj.homeDirOverride.trim() }
        : {}),
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new PierError('corrupt_local_overlay', '本机 local.json 配置格式无效。', 500);
  }
}

export function writeLocalOverlay(stateDir: string, overlay: DeviceLocalOverlay): void {
  const file = localOverlayPath(stateDir);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(overlay, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  chmodSync(file, 0o600);
}

interface AssetRow {
  id: string;
  owner_id: string;
  kind: SyncAssetKind;
  asset_key: string;
  title: string;
  payload_json: string;
  scope_json: string;
  revision: number;
  deleted: number;
  content_hash: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
}

interface AssetRevisionRow {
  owner_id: string;
  kind: SyncAssetKind;
  asset_key: string;
  revision: number;
  payload_json: string;
  scope_json: string;
  content_hash: string;
  deleted: number;
  updated_by: string;
  created_at: string;
}

interface PlanRow {
  id: string;
  owner_id: string;
  status: SyncPlan['status'];
  created_at: string;
  expires_at: string;
  applied_at: string | null;
  plan_json: string;
  expected_hub_revisions_json: string;
  expected_device_file_hashes_json: string;
}

interface ConflictRow {
  id: string;
  owner_id: string;
  plan_id: string;
  device_id: string;
  target_key: string;
  runtime_ids_json: string;
  kind: SyncAssetKind;
  asset_key: string;
  file_path: string;
  reason: SyncConflictReason;
  status: 'open' | 'resolved';
  hub_revision: number;
  hub_hash: string | null;
  hub_payload_json: string | null;
  local_hash: string | null;
  local_payload_json: string | null;
  conflict_copy_path: string | null;
  created_at: string;
  resolved_at: string | null;
  resolution: SyncConflictResolution | null;
}

interface SnapshotRow {
  id: string;
  owner_id: string;
  plan_id: string;
  device_id: string;
  target_key: string;
  file_path: string;
  kind: string;
  summary: string;
  rolled_back_at: string | null;
  created_at: string;
}

interface DeviceStateRow {
  owner_id: string;
  device_id: string;
  name: string | null;
  os: SyncDeviceOs | null;
  enabled: number;
  device_tags_json: string;
  last_scan_at: string | null;
  last_sync_at: string | null;
  last_plan_id: string | null;
  last_status: string | null;
  last_error: string | null;
  targets_count: number | null;
  unsupported_sources_json: string | null;
}

interface GitBackupRow {
  owner_id: string;
  enabled: number;
  remote_url: string;
  branch: string;
  auto_backup: number;
  last_run_at: string | null;
  last_status: 'ok' | 'noop' | 'failed' | null;
  last_commit: string | null;
  last_error: string | null;
  updated_at: string;
}

function rowToAsset(row: AssetRow): SyncAsset {
  return {
    id: row.id,
    ownerId: row.owner_id,
    kind: row.kind,
    key: row.asset_key,
    title: row.title,
    payload: JSON.parse(row.payload_json) as SyncAssetPayload,
    scope: JSON.parse(row.scope_json) as AssetScope,
    revision: row.revision,
    deleted: row.deleted === 1,
    contentHash: row.content_hash,
    updatedBy: row.updated_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToConflict(row: ConflictRow): SyncConflict {
  return {
    id: row.id,
    ownerId: row.owner_id,
    planId: row.plan_id,
    deviceId: row.device_id,
    targetKey: row.target_key,
    runtimeIds: JSON.parse(row.runtime_ids_json) as string[],
    kind: row.kind,
    key: row.asset_key,
    filePath: row.file_path,
    reason: row.reason,
    status: row.status,
    hubRevision: row.hub_revision,
    hubHash: row.hub_hash,
    hubPayload: row.hub_payload_json
      ? (JSON.parse(row.hub_payload_json) as SyncAssetPayload)
      : null,
    localHash: row.local_hash,
    localPayload: row.local_payload_json
      ? (JSON.parse(row.local_payload_json) as SyncAssetPayload)
      : null,
    ...(row.conflict_copy_path ? { conflictCopyPath: row.conflict_copy_path } : {}),
    createdAt: row.created_at,
    ...(row.resolved_at ? { resolvedAt: row.resolved_at } : {}),
    ...(row.resolution ? { resolution: row.resolution } : {}),
  };
}

export class HubSyncStore {
  private readonly db: DatabaseSync;
  readonly dbPath: string;

  constructor(stateDir: string) {
    this.dbPath = join(syncPluginDir(stateDir), 'hub.sqlite');
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS assets (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        asset_key TEXT NOT NULL,
        title TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        scope_json TEXT NOT NULL,
        revision INTEGER NOT NULL,
        deleted INTEGER NOT NULL DEFAULT 0,
        content_hash TEXT NOT NULL,
        updated_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(owner_id, kind, asset_key)
      );
      CREATE TABLE IF NOT EXISTS asset_revisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        asset_key TEXT NOT NULL,
        revision INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        scope_json TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        deleted INTEGER NOT NULL DEFAULT 0,
        updated_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(owner_id, kind, asset_key, revision)
      );
      CREATE TABLE IF NOT EXISTS plans (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        applied_at TEXT,
        plan_json TEXT NOT NULL,
        expected_hub_revisions_json TEXT NOT NULL,
        expected_device_file_hashes_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS conflicts (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        plan_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        target_key TEXT NOT NULL,
        runtime_ids_json TEXT NOT NULL,
        kind TEXT NOT NULL,
        asset_key TEXT NOT NULL,
        file_path TEXT NOT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL,
        hub_revision INTEGER NOT NULL,
        hub_hash TEXT,
        hub_payload_json TEXT,
        local_hash TEXT,
        local_payload_json TEXT,
        conflict_copy_path TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT,
        resolution TEXT
      );
      CREATE TABLE IF NOT EXISTS snapshots (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        plan_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        target_key TEXT NOT NULL,
        file_path TEXT NOT NULL,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL,
        rolled_back_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS device_states (
        owner_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        name TEXT,
        os TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        device_tags_json TEXT NOT NULL DEFAULT '[]',
        last_scan_at TEXT,
        last_sync_at TEXT,
        last_plan_id TEXT,
        last_status TEXT,
        last_error TEXT,
        targets_count INTEGER,
        unsupported_sources_json TEXT,
        PRIMARY KEY(owner_id, device_id)
      );
      CREATE TABLE IF NOT EXISTS git_backup (
        owner_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 0,
        remote_url TEXT NOT NULL DEFAULT '',
        branch TEXT NOT NULL DEFAULT 'main',
        auto_backup INTEGER NOT NULL DEFAULT 0,
        last_run_at TEXT,
        last_status TEXT,
        last_commit TEXT,
        last_error TEXT,
        updated_at TEXT NOT NULL
      );
    `);
    const deviceColumns = this.db.prepare('PRAGMA table_info(device_states)').all() as Array<{
      name?: string;
    }>;
    if (!deviceColumns.some((col) => col.name === 'enabled')) {
      this.db.exec('ALTER TABLE device_states ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1;');
    }
  }

  close(): void {
    this.db.close();
  }

  listAssets(
    ownerId: string,
    options: { kind?: SyncAssetKind; includeDeleted?: boolean } = {},
  ): SyncAsset[] {
    const clauses = ['owner_id = ?'];
    const params: Array<string | number> = [ownerId];
    if (options.kind) {
      clauses.push('kind = ?');
      params.push(options.kind);
    }
    if (!options.includeDeleted) {
      clauses.push('deleted = 0');
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM assets WHERE ${clauses.join(' AND ')} ORDER BY kind ASC, asset_key ASC`,
      )
      .all(...params) as unknown as AssetRow[];
    return rows.map(rowToAsset);
  }

  getAsset(ownerId: string, kind: SyncAssetKind, key: string): SyncAsset | undefined {
    const row = this.db
      .prepare('SELECT * FROM assets WHERE owner_id = ? AND kind = ? AND asset_key = ?')
      .get(ownerId, kind, key) as unknown as AssetRow | undefined;
    return row ? rowToAsset(row) : undefined;
  }

  getAssetRevisions(ownerId: string, kind: SyncAssetKind, key: string): SyncAssetRevision[] {
    const rows = this.db
      .prepare(
        `SELECT owner_id, kind, asset_key, revision, payload_json, scope_json, content_hash, deleted, updated_by, created_at
         FROM asset_revisions
         WHERE owner_id = ? AND kind = ? AND asset_key = ?
         ORDER BY revision DESC`,
      )
      .all(ownerId, kind, key) as unknown as AssetRevisionRow[];
    return rows.map((row) => ({
      ownerId: row.owner_id,
      kind: row.kind,
      key: row.asset_key,
      revision: row.revision,
      payload: JSON.parse(row.payload_json) as SyncAssetPayload,
      scope: JSON.parse(row.scope_json) as AssetScope,
      contentHash: row.content_hash,
      deleted: row.deleted === 1,
      updatedBy: row.updated_by,
      createdAt: row.created_at,
    }));
  }

  upsertAsset(input: {
    ownerId: string;
    kind: SyncAssetKind;
    key: string;
    title?: string;
    payload: unknown;
    scope?: AssetScope;
    updatedBy: string;
    expectedRevision?: number;
  }): SyncAsset {
    if (!syncAssetKinds.includes(input.kind)) {
      throw new PierError('invalid_request', `不支持的资产类型：${String(input.kind)}`, 400);
    }
    if (!syncAssetKeyPattern.test(input.key)) {
      throw new PierError('invalid_request', `资产 key 格式无效：${input.key}`, 400);
    }
    const parsedPayload = parseAssetPayload(input.kind, input.payload);
    const canonical = canonicalizePayload(input.kind, parsedPayload);
    assertNoSecrets(input.kind, canonical);
    const scope = normalizeScope(input.scope);
    const contentHash = hashPayload(input.kind, canonical);
    const title = (input.title?.trim() || input.key).slice(0, 160);
    const now = new Date().toISOString();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.getAsset(input.ownerId, input.kind, input.key);
      if (input.expectedRevision !== undefined) {
        const currentRev = existing?.revision ?? 0;
        if (currentRev !== input.expectedRevision) {
          throw new PierError('revision_conflict', '资产版本已变更，请刷新后重试。', 409);
        }
      }
      const nextRevision = (existing?.revision ?? 0) + 1;
      const id = existing?.id ?? randomUUID();
      const payloadJson = JSON.stringify(canonical);
      const scopeJson = JSON.stringify(scope);
      if (existing) {
        this.db
          .prepare(
            `UPDATE assets
             SET title = ?, payload_json = ?, scope_json = ?, revision = ?, deleted = 0,
                 content_hash = ?, updated_by = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(title, payloadJson, scopeJson, nextRevision, contentHash, input.updatedBy, now, id);
      } else {
        this.db
          .prepare(
            `INSERT INTO assets
             (id, owner_id, kind, asset_key, title, payload_json, scope_json, revision, deleted, content_hash, updated_by, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
          )
          .run(
            id,
            input.ownerId,
            input.kind,
            input.key,
            title,
            payloadJson,
            scopeJson,
            nextRevision,
            contentHash,
            input.updatedBy,
            now,
            now,
          );
      }
      this.db
        .prepare(
          `INSERT INTO asset_revisions
           (owner_id, kind, asset_key, revision, payload_json, scope_json, content_hash, deleted, updated_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        )
        .run(
          input.ownerId,
          input.kind,
          input.key,
          nextRevision,
          payloadJson,
          scopeJson,
          contentHash,
          input.updatedBy,
          now,
        );
      this.db.exec('COMMIT');
      return this.getAsset(input.ownerId, input.kind, input.key)!;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  deleteAsset(
    ownerId: string,
    kind: SyncAssetKind,
    key: string,
    updatedBy: string,
    expectedRevision?: number,
  ): SyncAsset | undefined {
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.getAsset(ownerId, kind, key);
      if (expectedRevision !== undefined) {
        const currentRev = existing?.revision ?? 0;
        if (currentRev !== expectedRevision) {
          throw new PierError('revision_conflict', '资产版本已变更，请刷新后重试。', 409);
        }
      }
      if (!existing || existing.deleted) {
        this.db.exec('ROLLBACK');
        return existing;
      }
      const nextRevision = existing.revision + 1;
      const payloadJson = JSON.stringify(existing.payload);
      const scopeJson = JSON.stringify(existing.scope);
      this.db
        .prepare(
          `UPDATE assets
           SET revision = ?, deleted = 1, content_hash = '', updated_by = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(nextRevision, updatedBy, now, existing.id);
      this.db
        .prepare(
          `INSERT INTO asset_revisions
           (owner_id, kind, asset_key, revision, payload_json, scope_json, content_hash, deleted, updated_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, '', 1, ?, ?)`,
        )
        .run(ownerId, kind, key, nextRevision, payloadJson, scopeJson, updatedBy, now);
      this.db.exec('COMMIT');
      return this.getAsset(ownerId, kind, key)!;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  getHubRevisionMap(ownerId: string): Record<string, number> {
    const rows = this.db
      .prepare('SELECT kind, asset_key, revision FROM assets WHERE owner_id = ?')
      .all(ownerId) as Array<{ kind: SyncAssetKind; asset_key: string; revision: number }>;
    const map: Record<string, number> = {};
    for (const row of rows) {
      map[assetCompositeKey(row.kind, row.asset_key)] = row.revision;
    }
    return map;
  }

  savePlan(plan: SyncPlan): void {
    this.db
      .prepare(
        `INSERT INTO plans
         (id, owner_id, status, created_at, expires_at, applied_at, plan_json, expected_hub_revisions_json, expected_device_file_hashes_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        plan.id,
        plan.ownerId,
        plan.status,
        plan.createdAt,
        plan.expiresAt,
        plan.appliedAt ?? null,
        JSON.stringify(plan),
        JSON.stringify(plan.expectedHubRevisions),
        JSON.stringify(plan.expectedDeviceFileHashes),
      );
  }

  getPlan(planId: string): SyncPlan | undefined {
    const row = this.db.prepare('SELECT * FROM plans WHERE id = ?').get(planId) as unknown as
      | PlanRow
      | undefined;
    if (!row) return undefined;
    const plan = JSON.parse(row.plan_json) as SyncPlan;
    return {
      ...plan,
      status: row.status,
      ...(row.applied_at ? { appliedAt: row.applied_at } : {}),
      expectedHubRevisions: JSON.parse(row.expected_hub_revisions_json) as Record<string, number>,
      expectedDeviceFileHashes: JSON.parse(row.expected_device_file_hashes_json) as Record<
        string,
        Record<string, string>
      >,
    };
  }

  listPlans(ownerId: string, limit = 20): SyncPlan[] {
    const rows = this.db
      .prepare('SELECT * FROM plans WHERE owner_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(ownerId, limit) as unknown as PlanRow[];
    return rows.map((row) => ({
      ...(JSON.parse(row.plan_json) as SyncPlan),
      status: row.status,
      ...(row.applied_at ? { appliedAt: row.applied_at } : {}),
    }));
  }

  updatePlanStatus(planId: string, status: SyncPlan['status'], appliedAt?: string): void {
    this.db
      .prepare('UPDATE plans SET status = ?, applied_at = COALESCE(?, applied_at) WHERE id = ?')
      .run(status, appliedAt ?? null, planId);
  }

  /**
   * Permanently mark any pending plans involving `deviceId` as `stale` so toggling
   * a device's sync state (`enabled -> disabled -> enabled`) can never resurrect
   * an outdated plan held by another tab or CLI invocation.
   */
  invalidatePendingPlansForDevice(ownerId: string, deviceId: string): number {
    const rows = this.db
      .prepare("SELECT id, plan_json FROM plans WHERE owner_id = ? AND status = 'pending'")
      .all(ownerId) as Array<{ id: string; plan_json: string }>;
    let invalidated = 0;
    const markStale = this.db.prepare(
      "UPDATE plans SET status = 'stale' WHERE id = ? AND status = 'pending'",
    );
    for (const row of rows) {
      const parsed = JSON.parse(row.plan_json) as SyncPlan;
      const affectsDevice =
        parsed.devices.some((d) => d.deviceId === deviceId) ||
        Object.hasOwn(parsed.expectedHubDeviceEnabled ?? {}, deviceId);
      if (affectsDevice) {
        const res = markStale.run(row.id);
        invalidated += Number(res.changes ?? 0);
      }
    }
    return invalidated;
  }

  insertConflict(conflict: SyncConflict): void {
    this.db
      .prepare(
        `INSERT INTO conflicts
         (id, owner_id, plan_id, device_id, target_key, runtime_ids_json, kind, asset_key, file_path, reason, status, hub_revision, hub_hash, hub_payload_json, local_hash, local_payload_json, conflict_copy_path, created_at, resolved_at, resolution)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        conflict.id,
        conflict.ownerId,
        conflict.planId,
        conflict.deviceId,
        conflict.targetKey,
        JSON.stringify(conflict.runtimeIds),
        conflict.kind,
        conflict.key,
        conflict.filePath,
        conflict.reason,
        conflict.status,
        conflict.hubRevision,
        conflict.hubHash ?? null,
        conflict.hubPayload !== undefined && conflict.hubPayload !== null
          ? JSON.stringify(conflict.hubPayload)
          : null,
        conflict.localHash ?? null,
        conflict.localPayload !== undefined && conflict.localPayload !== null
          ? JSON.stringify(conflict.localPayload)
          : null,
        conflict.conflictCopyPath ?? null,
        conflict.createdAt,
        conflict.resolvedAt ?? null,
        conflict.resolution ?? null,
      );
  }

  getConflict(conflictId: string): SyncConflict | undefined {
    const row = this.db
      .prepare('SELECT * FROM conflicts WHERE id = ?')
      .get(conflictId) as unknown as ConflictRow | undefined;
    return row ? rowToConflict(row) : undefined;
  }

  listConflicts(ownerId: string, options: { status?: 'open' | 'resolved' } = {}): SyncConflict[] {
    const rows = options.status
      ? (this.db
          .prepare(
            'SELECT * FROM conflicts WHERE owner_id = ? AND status = ? ORDER BY created_at DESC',
          )
          .all(ownerId, options.status) as unknown as ConflictRow[])
      : (this.db
          .prepare('SELECT * FROM conflicts WHERE owner_id = ? ORDER BY created_at DESC')
          .all(ownerId) as unknown as ConflictRow[]);
    return rows.map(rowToConflict);
  }

  listAllOpenConflicts(): SyncConflict[] {
    const rows = this.db
      .prepare("SELECT * FROM conflicts WHERE status = 'open' ORDER BY created_at DESC")
      .all() as unknown as ConflictRow[];
    return rows.map(rowToConflict);
  }

  resolveConflict(
    conflictId: string,
    resolution: SyncConflictResolution,
  ): SyncConflict | undefined {
    const now = new Date().toISOString();
    this.db
      .prepare(
        "UPDATE conflicts SET status = 'resolved', resolved_at = ?, resolution = ? WHERE id = ?",
      )
      .run(now, resolution, conflictId);
    return this.getConflict(conflictId);
  }

  insertSnapshot(snapshot: SyncSnapshot): void {
    this.db
      .prepare(
        `INSERT INTO snapshots
         (id, owner_id, plan_id, device_id, target_key, file_path, kind, summary, rolled_back_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        snapshot.id,
        snapshot.ownerId,
        snapshot.planId,
        snapshot.deviceId,
        snapshot.targetKey,
        snapshot.filePath,
        snapshot.kind,
        snapshot.summary,
        snapshot.rolledBackAt ?? null,
        snapshot.createdAt,
      );
  }

  getSnapshot(snapshotId: string): SyncSnapshot | undefined {
    const row = this.db
      .prepare('SELECT * FROM snapshots WHERE id = ?')
      .get(snapshotId) as unknown as SnapshotRow | undefined;
    if (!row) return undefined;
    return {
      id: row.id,
      ownerId: row.owner_id,
      planId: row.plan_id,
      deviceId: row.device_id,
      targetKey: row.target_key,
      filePath: row.file_path,
      kind: row.kind,
      summary: row.summary,
      ...(row.rolled_back_at ? { rolledBackAt: row.rolled_back_at } : {}),
      createdAt: row.created_at,
    };
  }

  listSnapshots(
    ownerId: string,
    options: { deviceId?: string; limit?: number } = {},
  ): SyncSnapshot[] {
    const limit = options.limit ?? 50;
    const rows = options.deviceId
      ? (this.db
          .prepare(
            'SELECT * FROM snapshots WHERE owner_id = ? AND device_id = ? ORDER BY created_at DESC LIMIT ?',
          )
          .all(ownerId, options.deviceId, limit) as unknown as SnapshotRow[])
      : (this.db
          .prepare('SELECT * FROM snapshots WHERE owner_id = ? ORDER BY created_at DESC LIMIT ?')
          .all(ownerId, limit) as unknown as SnapshotRow[]);
    return rows.map((row) => ({
      id: row.id,
      ownerId: row.owner_id,
      planId: row.plan_id,
      deviceId: row.device_id,
      targetKey: row.target_key,
      filePath: row.file_path,
      kind: row.kind,
      summary: row.summary,
      ...(row.rolled_back_at ? { rolledBackAt: row.rolled_back_at } : {}),
      createdAt: row.created_at,
    }));
  }

  markSnapshotRolledBack(snapshotId: string): SyncSnapshot | undefined {
    const now = new Date().toISOString();
    this.db.prepare('UPDATE snapshots SET rolled_back_at = ? WHERE id = ?').run(now, snapshotId);
    return this.getSnapshot(snapshotId);
  }

  upsertDeviceState(state: SyncDeviceState): void {
    const existing = this.getDeviceState(state.ownerId, state.deviceId);
    const enabled = (state.enabled ?? existing?.enabled ?? true) ? 1 : 0;
    this.db
      .prepare(
        `INSERT INTO device_states
         (owner_id, device_id, name, os, enabled, device_tags_json, last_scan_at, last_sync_at, last_plan_id, last_status, last_error, targets_count, unsupported_sources_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_id, device_id) DO UPDATE SET
           name = COALESCE(excluded.name, device_states.name),
           os = COALESCE(excluded.os, device_states.os),
           enabled = excluded.enabled,
           device_tags_json = excluded.device_tags_json,
           last_scan_at = COALESCE(excluded.last_scan_at, device_states.last_scan_at),
           last_sync_at = COALESCE(excluded.last_sync_at, device_states.last_sync_at),
           last_plan_id = COALESCE(excluded.last_plan_id, device_states.last_plan_id),
           last_status = COALESCE(excluded.last_status, device_states.last_status),
           last_error = excluded.last_error,
           targets_count = COALESCE(excluded.targets_count, device_states.targets_count),
           unsupported_sources_json = COALESCE(excluded.unsupported_sources_json, device_states.unsupported_sources_json)`,
      )
      .run(
        state.ownerId,
        state.deviceId,
        state.name ?? null,
        state.os ?? null,
        enabled,
        JSON.stringify(state.deviceTags ?? []),
        state.lastScanAt ?? null,
        state.lastSyncAt ?? null,
        state.lastPlanId ?? null,
        state.lastStatus ?? null,
        state.lastError ?? null,
        state.targetsCount ?? null,
        state.unsupportedSources ? JSON.stringify(state.unsupportedSources) : null,
      );
  }

  listDeviceStates(ownerId: string): SyncDeviceState[] {
    const rows = this.db
      .prepare('SELECT * FROM device_states WHERE owner_id = ? ORDER BY device_id ASC')
      .all(ownerId) as unknown as DeviceStateRow[];
    return rows.map((row) => ({
      ownerId: row.owner_id,
      deviceId: row.device_id,
      ...(row.name ? { name: row.name } : {}),
      ...(row.os ? { os: row.os } : {}),
      enabled: row.enabled !== 0,
      deviceTags: JSON.parse(row.device_tags_json) as string[],
      ...(row.last_scan_at ? { lastScanAt: row.last_scan_at } : {}),
      ...(row.last_sync_at ? { lastSyncAt: row.last_sync_at } : {}),
      ...(row.last_plan_id ? { lastPlanId: row.last_plan_id } : {}),
      ...(row.last_status ? { lastStatus: row.last_status } : {}),
      ...(row.last_error ? { lastError: row.last_error } : {}),
      ...(row.targets_count !== null ? { targetsCount: row.targets_count } : {}),
      ...(row.unsupported_sources_json
        ? {
            unsupportedSources: JSON.parse(row.unsupported_sources_json) as UnsupportedSourceInfo[],
          }
        : {}),
    }));
  }

  getDeviceState(ownerId: string, deviceId: string): SyncDeviceState | undefined {
    const row = this.db
      .prepare('SELECT * FROM device_states WHERE owner_id = ? AND device_id = ?')
      .get(ownerId, deviceId) as unknown as DeviceStateRow | undefined;
    if (!row) return undefined;
    return {
      ownerId: row.owner_id,
      deviceId: row.device_id,
      ...(row.name ? { name: row.name } : {}),
      ...(row.os ? { os: row.os } : {}),
      enabled: row.enabled !== 0,
      deviceTags: JSON.parse(row.device_tags_json) as string[],
      ...(row.last_scan_at ? { lastScanAt: row.last_scan_at } : {}),
      ...(row.last_sync_at ? { lastSyncAt: row.last_sync_at } : {}),
      ...(row.last_plan_id ? { lastPlanId: row.last_plan_id } : {}),
      ...(row.last_status ? { lastStatus: row.last_status } : {}),
      ...(row.last_error ? { lastError: row.last_error } : {}),
      ...(row.targets_count !== null ? { targetsCount: row.targets_count } : {}),
      ...(row.unsupported_sources_json
        ? {
            unsupportedSources: JSON.parse(row.unsupported_sources_json) as UnsupportedSourceInfo[],
          }
        : {}),
    };
  }

  getGitBackupConfig(ownerId: string): GitBackupConfig {
    const row = this.db
      .prepare('SELECT * FROM git_backup WHERE owner_id = ?')
      .get(ownerId) as unknown as GitBackupRow | undefined;
    if (!row) {
      return {
        ownerId,
        enabled: false,
        remoteUrl: '',
        branch: 'main',
        autoBackup: false,
        updatedAt: new Date(0).toISOString(),
      };
    }
    return {
      ownerId: row.owner_id,
      enabled: row.enabled === 1,
      remoteUrl: row.remote_url,
      branch: row.branch,
      autoBackup: row.auto_backup === 1,
      ...(row.last_run_at ? { lastRunAt: row.last_run_at } : {}),
      ...(row.last_status ? { lastStatus: row.last_status } : {}),
      ...(row.last_commit ? { lastCommit: row.last_commit } : {}),
      ...(row.last_error ? { lastError: row.last_error } : {}),
      updatedAt: row.updated_at,
    };
  }

  saveGitBackupConfig(
    ownerId: string,
    input: { enabled?: boolean; remoteUrl?: string; branch?: string; autoBackup?: boolean },
  ): GitBackupConfig {
    const prev = this.getGitBackupConfig(ownerId);
    const next = {
      enabled: input.enabled ?? prev.enabled,
      remoteUrl: (input.remoteUrl ?? prev.remoteUrl).trim(),
      branch: (input.branch ?? prev.branch).trim() || 'main',
      autoBackup: input.autoBackup ?? prev.autoBackup,
      updatedAt: new Date().toISOString(),
    };
    this.db
      .prepare(
        `INSERT INTO git_backup (owner_id, enabled, remote_url, branch, auto_backup, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_id) DO UPDATE SET
           enabled = excluded.enabled,
           remote_url = excluded.remote_url,
           branch = excluded.branch,
           auto_backup = excluded.auto_backup,
           updated_at = excluded.updated_at`,
      )
      .run(
        ownerId,
        next.enabled ? 1 : 0,
        next.remoteUrl,
        next.branch,
        next.autoBackup ? 1 : 0,
        next.updatedAt,
      );
    return this.getGitBackupConfig(ownerId);
  }

  recordGitBackupRun(
    ownerId: string,
    result: { status: 'ok' | 'noop' | 'failed'; commit?: string; error?: string },
  ): GitBackupConfig {
    const now = new Date().toISOString();
    const prev = this.getGitBackupConfig(ownerId);
    this.db
      .prepare(
        `INSERT INTO git_backup (owner_id, enabled, remote_url, branch, auto_backup, last_run_at, last_status, last_commit, last_error, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_id) DO UPDATE SET
           last_run_at = excluded.last_run_at,
           last_status = excluded.last_status,
           last_commit = COALESCE(excluded.last_commit, git_backup.last_commit),
           last_error = excluded.last_error,
           updated_at = excluded.updated_at`,
      )
      .run(
        ownerId,
        prev.enabled ? 1 : 0,
        prev.remoteUrl,
        prev.branch,
        prev.autoBackup ? 1 : 0,
        now,
        result.status,
        result.commit ?? null,
        result.error ?? null,
        now,
      );
    return this.getGitBackupConfig(ownerId);
  }
}

export interface DeviceSnapshotRecord {
  id: string;
  planId: string;
  targetKey: string;
  filePath: string;
  kind: string;
  payload: unknown;
  rolledBackAt?: string;
  createdAt: string;
}

interface BaselineRow {
  target_key: string;
  kind: SyncAssetKind;
  asset_key: string;
  base_revision: number;
  base_hash: string;
  last_projected_hash: string;
  base_deleted: number;
  updated_at: string;
}

interface ManagedKeyRow {
  target_key: string;
  file_path: string;
  kind: SyncAssetKind;
  asset_key: string;
  updated_at: string;
}

interface DeviceSnapshotRow {
  id: string;
  plan_id: string;
  target_key: string;
  file_path: string;
  kind: string;
  snapshot_json: string;
  rolled_back_at: string | null;
  created_at: string;
}

export class DeviceSyncStore {
  private readonly db: DatabaseSync;
  readonly dbPath: string;

  constructor(stateDir: string) {
    this.dbPath = join(syncPluginDir(stateDir), 'device.sqlite');
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS baselines (
        target_key TEXT NOT NULL,
        kind TEXT NOT NULL,
        asset_key TEXT NOT NULL,
        base_revision INTEGER NOT NULL,
        base_hash TEXT NOT NULL,
        last_projected_hash TEXT NOT NULL,
        base_deleted INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(target_key, kind, asset_key)
      );
      CREATE TABLE IF NOT EXISTS managed_keys (
        target_key TEXT NOT NULL,
        file_path TEXT NOT NULL,
        kind TEXT NOT NULL,
        asset_key TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(target_key, kind, asset_key)
      );
      CREATE TABLE IF NOT EXISTS snapshots (
        id TEXT PRIMARY KEY,
        plan_id TEXT NOT NULL,
        target_key TEXT NOT NULL,
        file_path TEXT NOT NULL,
        kind TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        rolled_back_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS owner_binding (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        workspace_id TEXT NOT NULL,
        owner_key TEXT NOT NULL,
        bound_at TEXT NOT NULL
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  getOwnerBinding(): { workspaceId: string; ownerKey: string } | undefined {
    const row = this.db
      .prepare('SELECT workspace_id, owner_key FROM owner_binding WHERE id = 1')
      .get() as { workspace_id: string; owner_key: string } | undefined;
    if (!row) return undefined;
    return { workspaceId: row.workspace_id, ownerKey: row.owner_key };
  }

  assertOwnerBinding(workspaceId?: string, ownerKey?: string, bindIfUnbound = false): void {
    if (!workspaceId || !ownerKey) return;
    const existing = this.getOwnerBinding();
    if (existing) {
      if (existing.workspaceId !== workspaceId || existing.ownerKey !== ownerKey) {
        throw new PierError(
          'sync_owner_mismatch',
          '该设备已绑定到其他工作区或租户同步库，已拒绝跨租户同步请求。',
          403,
        );
      }
      return;
    }
    if (bindIfUnbound) {
      this.db
        .prepare(
          'INSERT OR IGNORE INTO owner_binding (id, workspace_id, owner_key, bound_at) VALUES (1, ?, ?, ?)',
        )
        .run(workspaceId, ownerKey, new Date().toISOString());
    }
  }

  listBaselines(): DeviceBaseline[] {
    const rows = this.db
      .prepare('SELECT * FROM baselines ORDER BY target_key ASC, kind ASC, asset_key ASC')
      .all() as unknown as BaselineRow[];
    return rows.map((row) => ({
      targetKey: row.target_key,
      kind: row.kind,
      key: row.asset_key,
      baseRevision: row.base_revision,
      baseHash: row.base_hash,
      lastProjectedHash: row.last_projected_hash,
      baseDeleted: row.base_deleted === 1,
      updatedAt: row.updated_at,
    }));
  }

  getBaseline(targetKey: string, kind: SyncAssetKind, key: string): DeviceBaseline | undefined {
    const row = this.db
      .prepare('SELECT * FROM baselines WHERE target_key = ? AND kind = ? AND asset_key = ?')
      .get(targetKey, kind, key) as unknown as BaselineRow | undefined;
    if (!row) return undefined;
    return {
      targetKey: row.target_key,
      kind: row.kind,
      key: row.asset_key,
      baseRevision: row.base_revision,
      baseHash: row.base_hash,
      lastProjectedHash: row.last_projected_hash,
      baseDeleted: row.base_deleted === 1,
      updatedAt: row.updated_at,
    };
  }

  upsertBaseline(input: {
    targetKey: string;
    kind: SyncAssetKind;
    key: string;
    baseRevision: number;
    baseHash: string;
    lastProjectedHash: string;
    baseDeleted: boolean;
  }): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO baselines
         (target_key, kind, asset_key, base_revision, base_hash, last_projected_hash, base_deleted, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(target_key, kind, asset_key) DO UPDATE SET
           base_revision = excluded.base_revision,
           base_hash = excluded.base_hash,
           last_projected_hash = excluded.last_projected_hash,
           base_deleted = excluded.base_deleted,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.targetKey,
        input.kind,
        input.key,
        input.baseRevision,
        input.baseHash,
        input.lastProjectedHash,
        input.baseDeleted ? 1 : 0,
        now,
      );
  }

  deleteBaseline(targetKey: string, kind: SyncAssetKind, key: string): void {
    this.db
      .prepare('DELETE FROM baselines WHERE target_key = ? AND kind = ? AND asset_key = ?')
      .run(targetKey, kind, key);
  }

  listManagedKeys(targetKey?: string): Array<{
    targetKey: string;
    filePath: string;
    kind: SyncAssetKind;
    key: string;
  }> {
    const rows = targetKey
      ? (this.db
          .prepare('SELECT * FROM managed_keys WHERE target_key = ?')
          .all(targetKey) as unknown as ManagedKeyRow[])
      : (this.db.prepare('SELECT * FROM managed_keys').all() as unknown as ManagedKeyRow[]);
    return rows.map((row) => ({
      targetKey: row.target_key,
      filePath: row.file_path,
      kind: row.kind,
      key: row.asset_key,
    }));
  }

  isManagedKey(targetKey: string, kind: SyncAssetKind, key: string): boolean {
    const row = this.db
      .prepare('SELECT 1 FROM managed_keys WHERE target_key = ? AND kind = ? AND asset_key = ?')
      .get(targetKey, kind, key);
    return Boolean(row);
  }

  markManagedKey(targetKey: string, filePath: string, kind: SyncAssetKind, key: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO managed_keys (target_key, file_path, kind, asset_key, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(target_key, kind, asset_key) DO UPDATE SET
           file_path = excluded.file_path,
           updated_at = excluded.updated_at`,
      )
      .run(targetKey, filePath, kind, key, now);
  }

  unmarkManagedKey(targetKey: string, kind: SyncAssetKind, key: string): void {
    this.db
      .prepare('DELETE FROM managed_keys WHERE target_key = ? AND kind = ? AND asset_key = ?')
      .run(targetKey, kind, key);
  }

  saveSnapshot(record: DeviceSnapshotRecord): void {
    this.db
      .prepare(
        `INSERT INTO snapshots (id, plan_id, target_key, file_path, kind, snapshot_json, rolled_back_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.planId,
        record.targetKey,
        record.filePath,
        record.kind,
        JSON.stringify(record.payload),
        record.rolledBackAt ?? null,
        record.createdAt,
      );
  }

  getSnapshot(id: string): DeviceSnapshotRecord | undefined {
    const row = this.db.prepare('SELECT * FROM snapshots WHERE id = ?').get(id) as unknown as
      | DeviceSnapshotRow
      | undefined;
    if (!row) return undefined;
    return {
      id: row.id,
      planId: row.plan_id,
      targetKey: row.target_key,
      filePath: row.file_path,
      kind: row.kind,
      payload: JSON.parse(row.snapshot_json),
      ...(row.rolled_back_at ? { rolledBackAt: row.rolled_back_at } : {}),
      createdAt: row.created_at,
    };
  }

  markSnapshotRolledBack(id: string): void {
    this.db
      .prepare('UPDATE snapshots SET rolled_back_at = ? WHERE id = ?')
      .run(new Date().toISOString(), id);
  }
}
