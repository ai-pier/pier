import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  cleanGlobalMemoryKey,
  type GlobalMemoryEntry,
  type GlobalMemorySyncState,
  type ListGlobalMemoriesFilter,
  type UpsertGlobalMemoryInput,
} from './global-memory-model.ts';
import {
  mapGlobalMemoryRow,
  mapGlobalMemorySyncRow,
  normalizeGlobalMemoryUpsert,
  type GlobalMemoryRow,
  type GlobalMemorySyncRow,
} from './store-global-memory.ts';

const GLOBAL_MEMORY_REVISION_KEY = 'global_memory_revision';

export function ensureGlobalMemoryTablesSqlite(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS matter_global_memory (
      id TEXT PRIMARY KEY,
      key TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      audience TEXT NOT NULL DEFAULT 'coordinators' CHECK(audience IN ('coordinators','collaborators')),
      revision INTEGER NOT NULL CHECK(revision >= 1),
      updated_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_matter_global_memory_rev ON matter_global_memory(revision ASC);
    CREATE INDEX IF NOT EXISTS idx_matter_global_memory_active ON matter_global_memory(deleted_at, updated_at DESC);
    CREATE TABLE IF NOT EXISTS matter_global_memory_sync (
      session_id TEXT PRIMARY KEY,
      seen_revision INTEGER NOT NULL DEFAULT 0 CHECK(seen_revision >= 0),
      last_request_id TEXT,
      last_previous_revision INTEGER,
      updated_at TEXT NOT NULL
    );
  `);
}

function nextGlobalMemoryRevisionSqlite(db: DatabaseSync): number {
  const row = db
    .prepare(
      `INSERT INTO matter_settings (key, value) VALUES (?, '1')
       ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)
       RETURNING value`,
    )
    .get(GLOBAL_MEMORY_REVISION_KEY) as { value: string };
  return Number(row.value);
}

export function getGlobalMemoryRevisionSqlite(db: DatabaseSync): number {
  const row = db
    .prepare('SELECT value FROM matter_settings WHERE key = ?')
    .get(GLOBAL_MEMORY_REVISION_KEY) as { value: string } | undefined;
  return row ? Number(row.value) || 0 : 0;
}

export function countActiveGlobalMemoriesSqlite(db: DatabaseSync): number {
  const row = db
    .prepare('SELECT COUNT(*) AS count FROM matter_global_memory WHERE deleted_at IS NULL')
    .get() as { count: number | string } | undefined;
  return Number(row?.count ?? 0);
}

export function listGlobalMemoriesSqlite(
  db: DatabaseSync,
  filter: ListGlobalMemoriesFilter = {},
): GlobalMemoryEntry[] {
  const clauses: string[] = [];
  const params: string[] = [];
  if (!filter.includeDeleted) {
    clauses.push('deleted_at IS NULL');
  }
  if (filter.audience) {
    clauses.push('audience = ?');
    params.push(filter.audience);
  }
  const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
  const rows = db
    .prepare(`SELECT * FROM matter_global_memory${where} ORDER BY updated_at DESC, key ASC`)
    .all(...params) as unknown as GlobalMemoryRow[];
  return rows.map(mapGlobalMemoryRow);
}

export function getGlobalMemorySqlite(
  db: DatabaseSync,
  rawKey: string,
  options: { includeDeleted?: boolean } = {},
): GlobalMemoryEntry | undefined {
  const key = cleanGlobalMemoryKey(rawKey);
  const row = (
    options.includeDeleted
      ? db.prepare('SELECT * FROM matter_global_memory WHERE key = ?').get(key)
      : db
          .prepare('SELECT * FROM matter_global_memory WHERE key = ? AND deleted_at IS NULL')
          .get(key)
  ) as GlobalMemoryRow | undefined;
  return row ? mapGlobalMemoryRow(row) : undefined;
}

export function upsertGlobalMemorySqlite(
  db: DatabaseSync,
  input: UpsertGlobalMemoryInput,
): GlobalMemoryEntry {
  const fields = normalizeGlobalMemoryUpsert(input);
  const now = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    const rev = nextGlobalMemoryRevisionSqlite(db);
    const existing = db
      .prepare('SELECT id, created_at, deleted_at FROM matter_global_memory WHERE key = ?')
      .get(fields.key) as { id: string; created_at: string; deleted_at: string | null } | undefined;
    let row: GlobalMemoryRow;
    if (existing) {
      // When reviving a previously soft-deleted key, reset created_at = now so deltas label it [added].
      const createdAt = existing.deleted_at ? now : existing.created_at;
      row = db
        .prepare(
          `UPDATE matter_global_memory
           SET title = ?, summary = ?, content = ?, audience = ?, revision = ?,
               updated_by = ?, created_at = ?, updated_at = ?, deleted_at = NULL
           WHERE key = ?
           RETURNING *`,
        )
        .get(
          fields.title,
          fields.summary,
          fields.content,
          fields.audience,
          rev,
          fields.updatedBy,
          createdAt,
          now,
          fields.key,
        ) as unknown as GlobalMemoryRow;
    } else {
      row = db
        .prepare(
          `INSERT INTO matter_global_memory
            (id, key, title, summary, content, audience, revision, updated_by, created_at, updated_at, deleted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
           RETURNING *`,
        )
        .get(
          randomUUID(),
          fields.key,
          fields.title,
          fields.summary,
          fields.content,
          fields.audience,
          rev,
          fields.updatedBy,
          now,
          now,
        ) as unknown as GlobalMemoryRow;
    }
    db.exec('COMMIT');
    return mapGlobalMemoryRow(row);
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function deleteGlobalMemorySqlite(
  db: DatabaseSync,
  rawKey: string,
  updatedBy?: string,
): { deleted: boolean; entry?: GlobalMemoryEntry } {
  const key = cleanGlobalMemoryKey(rawKey);
  const now = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    const existing = db
      .prepare('SELECT * FROM matter_global_memory WHERE key = ? AND deleted_at IS NULL')
      .get(key) as GlobalMemoryRow | undefined;
    if (!existing) {
      db.exec('COMMIT');
      return { deleted: false };
    }
    const rev = nextGlobalMemoryRevisionSqlite(db);
    const row = db
      .prepare(
        `UPDATE matter_global_memory
         SET deleted_at = ?, updated_at = ?, revision = ?, updated_by = COALESCE(?, updated_by)
         WHERE key = ?
         RETURNING *`,
      )
      .get(now, now, rev, updatedBy?.trim() || null, key) as unknown as GlobalMemoryRow;
    db.exec('COMMIT');
    return { deleted: true, entry: mapGlobalMemoryRow(row) };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function listGlobalMemoryChangesSinceSqlite(
  db: DatabaseSync,
  sinceRevision: number,
  maxRevision?: number,
): GlobalMemoryEntry[] {
  const rows = (maxRevision !== undefined
    ? db
        .prepare(
          `SELECT * FROM matter_global_memory
             WHERE revision > ? AND revision <= ?
             ORDER BY revision ASC`,
        )
        .all(sinceRevision, maxRevision)
    : db
        .prepare(
          `SELECT * FROM matter_global_memory
             WHERE revision > ?
             ORDER BY revision ASC`,
        )
        .all(sinceRevision)) as unknown as GlobalMemoryRow[];
  return rows.map(mapGlobalMemoryRow);
}

export function getSessionGlobalMemorySyncSqlite(
  db: DatabaseSync,
  sessionId: string,
): GlobalMemorySyncState | undefined {
  const row = db
    .prepare('SELECT * FROM matter_global_memory_sync WHERE session_id = ?')
    .get(sessionId) as GlobalMemorySyncRow | undefined;
  return row ? mapGlobalMemorySyncRow(row) : undefined;
}

export function listSessionGlobalMemorySyncSqlite(db: DatabaseSync): GlobalMemorySyncState[] {
  const rows = db
    .prepare('SELECT * FROM matter_global_memory_sync ORDER BY updated_at DESC')
    .all() as unknown as GlobalMemorySyncRow[];
  return rows.map(mapGlobalMemorySyncRow);
}

export function markSessionGlobalMemorySeenSqlite(
  db: DatabaseSync,
  sessionId: string,
  seenRevision: number,
  requestId?: string,
  previousRevision?: number,
): GlobalMemorySyncState {
  const safeSeen = Math.max(0, Math.trunc(seenRevision));
  const safePrev =
    previousRevision !== undefined ? Math.max(0, Math.trunc(previousRevision)) : safeSeen;
  const now = new Date().toISOString();
  const row = db
    .prepare(
      `INSERT INTO matter_global_memory_sync
        (session_id, seen_revision, last_request_id, last_previous_revision, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         seen_revision = CASE
           WHEN EXCLUDED.seen_revision >= matter_global_memory_sync.seen_revision
           THEN EXCLUDED.seen_revision
           ELSE matter_global_memory_sync.seen_revision
         END,
         last_request_id = CASE
           WHEN EXCLUDED.seen_revision >= matter_global_memory_sync.seen_revision
           THEN EXCLUDED.last_request_id
           ELSE matter_global_memory_sync.last_request_id
         END,
         last_previous_revision = CASE
           WHEN EXCLUDED.seen_revision >= matter_global_memory_sync.seen_revision
           THEN EXCLUDED.last_previous_revision
           ELSE matter_global_memory_sync.last_previous_revision
         END,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
    )
    .get(
      sessionId,
      safeSeen,
      requestId?.trim() || null,
      safePrev,
      now,
    ) as unknown as GlobalMemorySyncRow;
  return mapGlobalMemorySyncRow(row);
}
