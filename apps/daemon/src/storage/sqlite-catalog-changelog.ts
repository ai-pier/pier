import type { DatabaseSync } from 'node:sqlite';
import type { CatalogChangeEntry, Session } from '@ai-pier/core';
import {
  DEFAULT_CATALOG_CHANGE_LOG_LIMITS,
  collapseCatalogChanges,
  type CatalogChangeLogLimits,
  type CatalogChangeLogPage,
  type PendingCatalogChange,
} from './catalog-change-log.ts';

const SETTING_LOG_FLOOR = 'catalog_log_floor';
const SETTING_LOG_BYTES = 'catalog_log_bytes';

function readSettingInt(db: DatabaseSync, key: string): number {
  const row = db.prepare('SELECT value FROM event_settings WHERE key=?').get(key) as
    | { value?: string }
    | undefined;
  return Number(row?.value ?? 0);
}

function writeSettingInt(db: DatabaseSync, key: string, value: number): void {
  db.prepare(
    `INSERT INTO event_settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
  ).run(key, String(Math.max(0, Math.trunc(value))));
}

/**
 * Mark the catalog change log floor at `revision` when an unindexed directory-wide mutation
 * occurs (such as archive/rename/permission/visibility changes without per-session payloads).
 */
export function advanceSqliteCatalogLogFloor(db: DatabaseSync, revision: number): void {
  const currentFloor = readSettingInt(db, SETTING_LOG_FLOOR);
  if (revision > currentFloor) {
    writeSettingInt(db, SETTING_LOG_FLOOR, revision);
  }
}

/**
 * Record one or more catalog changes atomically inside the caller's write transaction,
 * tied to the newly bumped `directory_revision`.
 */
export function recordSqliteCatalogChanges(
  db: DatabaseSync,
  revision: number,
  changes: readonly PendingCatalogChange[],
  limits: CatalogChangeLogLimits = DEFAULT_CATALOG_CHANGE_LOG_LIMITS,
): void {
  if (changes.length === 0) {
    advanceSqliteCatalogLogFloor(db, revision);
    return;
  }
  const nowMs = Date.now();
  const stmt = db.prepare(
    `INSERT INTO catalog_change_log(revision, seq, op, session_id, cwd, payload, byte_size, recorded_at)
     VALUES(?,?,?,?,?,?,?,?)`,
  );
  let addedBytes = 0;
  for (let i = 0; i < changes.length; i += 1) {
    const change = changes[i]!;
    const payload =
      change.op === 'upsert' && change.session ? JSON.stringify(change.session) : null;
    const byteSize = payload
      ? Buffer.byteLength(payload, 'utf8') + 64
      : 64 + change.sessionId.length;
    addedBytes += byteSize;
    stmt.run(revision, i, change.op, change.sessionId, change.cwd, payload, byteSize, nowMs);
  }
  const totalBytes = readSettingInt(db, SETTING_LOG_BYTES) + addedBytes;
  writeSettingInt(db, SETTING_LOG_BYTES, totalBytes);
  pruneSqliteCatalogChangeLog(db, nowMs, limits);
}

export function pruneSqliteCatalogChangeLog(
  db: DatabaseSync,
  nowMs: number,
  limits: CatalogChangeLogLimits = DEFAULT_CATALOG_CHANGE_LOG_LIMITS,
): void {
  let newFloor = readSettingInt(db, SETTING_LOG_FLOOR);
  const cutoffMs = nowMs - limits.ttlMs;
  const expired = db
    .prepare('SELECT MAX(revision) AS max_rev FROM catalog_change_log WHERE recorded_at < ?')
    .get(cutoffMs) as { max_rev?: number | null } | undefined;
  if (typeof expired?.max_rev === 'number' && expired.max_rev > 0) {
    db.prepare('DELETE FROM catalog_change_log WHERE revision <= ?').run(expired.max_rev);
    if (expired.max_rev > newFloor) newFloor = expired.max_rev;
  }

  const stats = db
    .prepare(
      'SELECT COUNT(*) AS cnt, COALESCE(SUM(byte_size), 0) AS total_bytes FROM catalog_change_log',
    )
    .get() as { cnt: number; total_bytes: number };

  if (stats.cnt > limits.maxRows || stats.total_bytes > limits.maxBytes) {
    const rows = db
      .prepare('SELECT revision, byte_size FROM catalog_change_log ORDER BY revision ASC, seq ASC')
      .all() as Array<{ revision: number; byte_size: number }>;
    let remainingRows = stats.cnt;
    let remainingBytes = stats.total_bytes;
    let pruneUpToRevision = 0;
    for (const row of rows) {
      if (remainingRows <= limits.maxRows && remainingBytes <= limits.maxBytes) break;
      pruneUpToRevision = row.revision;
      remainingRows -= 1;
      remainingBytes -= row.byte_size;
    }
    if (pruneUpToRevision > 0) {
      db.prepare('DELETE FROM catalog_change_log WHERE revision <= ?').run(pruneUpToRevision);
      if (pruneUpToRevision > newFloor) newFloor = pruneUpToRevision;
    }
  }

  const finalStats = db
    .prepare('SELECT COALESCE(SUM(byte_size), 0) AS total_bytes FROM catalog_change_log')
    .get() as { total_bytes: number };
  writeSettingInt(db, SETTING_LOG_BYTES, finalStats.total_bytes);
  if (newFloor > 0) writeSettingInt(db, SETTING_LOG_FLOOR, newFloor);
}

export function readSqliteCatalogChangesSince(
  db: DatabaseSync,
  sinceRevision: number,
  currentRevision: number,
  limit = 1000,
): CatalogChangeLogPage {
  const safeSince = Math.max(0, Math.trunc(sinceRevision));
  if (safeSince > currentRevision) {
    return {
      baseRevision: safeSince,
      revision: currentRevision,
      changes: [],
      fullSyncRequired: true,
      reason: 'revision_reset',
    };
  }
  if (safeSince === currentRevision) {
    return {
      baseRevision: safeSince,
      revision: currentRevision,
      changes: [],
      fullSyncRequired: false,
    };
  }
  const floor = readSettingInt(db, SETTING_LOG_FLOOR);
  if (safeSince < floor) {
    return {
      baseRevision: safeSince,
      revision: currentRevision,
      changes: [],
      fullSyncRequired: true,
      reason: 'cursor_expired',
    };
  }
  const rows = db
    .prepare(
      `SELECT revision, op, session_id, cwd, payload, recorded_at
         FROM catalog_change_log
        WHERE revision > ? AND revision <= ?
        ORDER BY revision ASC, seq ASC
        LIMIT ?`,
    )
    .all(safeSince, currentRevision, limit + 1) as Array<{
    revision: number;
    op: 'upsert' | 'remove';
    session_id: string;
    cwd: string;
    payload: string | null;
    recorded_at: number;
  }>;

  if (rows.length > limit) {
    return {
      baseRevision: safeSince,
      revision: currentRevision,
      changes: [],
      fullSyncRequired: true,
      reason: 'cursor_expired',
    };
  }

  // If the revision advanced without any recorded log entries (e.g. legacy rows before migration),
  // require a full sync so clients never silently miss state transitions.
  if (rows.length === 0) {
    return {
      baseRevision: safeSince,
      revision: currentRevision,
      changes: [],
      fullSyncRequired: true,
      reason: 'cursor_expired',
    };
  }

  const entries: CatalogChangeEntry[] = [];
  for (const row of rows) {
    const recordedAt = new Date(row.recorded_at).toISOString();
    if (row.op === 'remove') {
      entries.push({
        revision: row.revision,
        op: 'remove',
        sessionId: row.session_id,
        ...(row.cwd ? { cwd: row.cwd } : {}),
        recordedAt,
      });
    } else if (row.payload) {
      const session = JSON.parse(row.payload) as Session;
      entries.push({
        revision: row.revision,
        op: 'upsert',
        sessionId: row.session_id,
        ...(row.cwd ? { cwd: row.cwd } : {}),
        session,
        recordedAt,
      });
    }
  }

  return {
    baseRevision: safeSince,
    revision: currentRevision,
    changes: collapseCatalogChanges(entries),
    fullSyncRequired: false,
  };
}
