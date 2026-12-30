import { randomUUID } from 'node:crypto';
import type { PluginPostgresDatabaseContext, PluginSqlExecutor } from '@ai-pier/core/plugin';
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
import type { PostgresMattersTables } from './store-postgres-schema.ts';

const GLOBAL_MEMORY_REVISION_KEY = 'global_memory_revision';

export async function migrateGlobalMemoryPostgresV15(
  tx: PluginSqlExecutor,
  tables: PostgresMattersTables,
): Promise<void> {
  const applied = await tx.query(
    `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 15`,
  );
  if (applied.rows.length) return;
  await tx.query(
    `CREATE TABLE IF NOT EXISTS ${tables.globalMemory} (
      id TEXT PRIMARY KEY,
      key TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      audience TEXT NOT NULL DEFAULT 'coordinators' CHECK(audience IN ('coordinators','collaborators')),
      revision BIGINT NOT NULL CHECK(revision >= 1),
      updated_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    )`,
  );
  await tx.query(
    `CREATE INDEX IF NOT EXISTS idx_matter_global_memory_rev ON ${tables.globalMemory}(revision ASC)`,
  );
  await tx.query(
    `CREATE INDEX IF NOT EXISTS idx_matter_global_memory_active ON ${tables.globalMemory}(deleted_at, updated_at DESC)`,
  );
  await tx.query(
    `CREATE TABLE IF NOT EXISTS ${tables.globalMemorySync} (
      session_id TEXT PRIMARY KEY,
      seen_revision BIGINT NOT NULL DEFAULT 0 CHECK(seen_revision >= 0),
      last_request_id TEXT,
      last_previous_revision BIGINT,
      updated_at TEXT NOT NULL
    )`,
  );
  await tx.query(
    `INSERT INTO ${tables.migrations} (plugin_id, version, name)
     VALUES ('matters', 15, '015_matters_global_memory')
     ON CONFLICT (plugin_id, version) DO NOTHING`,
  );
}

async function nextGlobalMemoryRevisionPostgres(
  tx: PluginSqlExecutor,
  tables: PostgresMattersTables,
): Promise<number> {
  const res = await tx.query<{ value: string }>(
    `INSERT INTO ${tables.settings} (key, value) VALUES ($1, '1')
     ON CONFLICT (key) DO UPDATE
       SET value = (CAST(${tables.settings}.value AS BIGINT) + 1)::TEXT
     RETURNING value`,
    [GLOBAL_MEMORY_REVISION_KEY],
  );
  return Number(res.rows[0]!.value);
}

export async function getGlobalMemoryRevisionPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
): Promise<number> {
  const res = await db.query<{ value: string }>(
    `SELECT value FROM ${tables.settings} WHERE key = $1`,
    [GLOBAL_MEMORY_REVISION_KEY],
  );
  return res.rows[0] ? Number(res.rows[0].value) || 0 : 0;
}

export async function countActiveGlobalMemoriesPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
): Promise<number> {
  const res = await db.query<{ count: number | string }>(
    `SELECT COUNT(*) AS count FROM ${tables.globalMemory} WHERE deleted_at IS NULL`,
  );
  return Number(res.rows[0]?.count ?? 0);
}

export async function listGlobalMemoriesPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  filter: ListGlobalMemoriesFilter = {},
): Promise<GlobalMemoryEntry[]> {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (!filter.includeDeleted) {
    clauses.push('deleted_at IS NULL');
  }
  if (filter.audience) {
    params.push(filter.audience);
    clauses.push(`audience = $${params.length}`);
  }
  const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
  const res = await db.query<GlobalMemoryRow>(
    `SELECT * FROM ${tables.globalMemory}${where} ORDER BY updated_at DESC, key ASC`,
    params,
  );
  return res.rows.map(mapGlobalMemoryRow);
}

export async function getGlobalMemoryPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  rawKey: string,
  options: { includeDeleted?: boolean } = {},
): Promise<GlobalMemoryEntry | undefined> {
  const key = cleanGlobalMemoryKey(rawKey);
  const res = options.includeDeleted
    ? await db.query<GlobalMemoryRow>(`SELECT * FROM ${tables.globalMemory} WHERE key = $1`, [key])
    : await db.query<GlobalMemoryRow>(
        `SELECT * FROM ${tables.globalMemory} WHERE key = $1 AND deleted_at IS NULL`,
        [key],
      );
  return res.rows[0] ? mapGlobalMemoryRow(res.rows[0]) : undefined;
}

export async function upsertGlobalMemoryPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  input: UpsertGlobalMemoryInput,
): Promise<GlobalMemoryEntry> {
  const fields = normalizeGlobalMemoryUpsert(input);
  const now = new Date().toISOString();
  return db.transaction(async (tx) => {
    const rev = await nextGlobalMemoryRevisionPostgres(tx, tables);
    const existing = await tx.query<{ id: string; created_at: string; deleted_at: string | null }>(
      `SELECT id, created_at, deleted_at FROM ${tables.globalMemory} WHERE key = $1 FOR UPDATE`,
      [fields.key],
    );
    if (existing.rows[0]) {
      const createdAt = existing.rows[0].deleted_at ? now : existing.rows[0].created_at;
      const res = await tx.query<GlobalMemoryRow>(
        `UPDATE ${tables.globalMemory}
         SET title = $1, summary = $2, content = $3, audience = $4, revision = $5,
             updated_by = $6, created_at = $7, updated_at = $8, deleted_at = NULL
         WHERE key = $9
         RETURNING *`,
        [
          fields.title,
          fields.summary,
          fields.content,
          fields.audience,
          rev,
          fields.updatedBy,
          createdAt,
          now,
          fields.key,
        ],
      );
      return mapGlobalMemoryRow(res.rows[0]!);
    }
    const res = await tx.query<GlobalMemoryRow>(
      `INSERT INTO ${tables.globalMemory}
        (id, key, title, summary, content, audience, revision, updated_by, created_at, updated_at, deleted_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL)
       RETURNING *`,
      [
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
      ],
    );
    return mapGlobalMemoryRow(res.rows[0]!);
  });
}

export async function deleteGlobalMemoryPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  rawKey: string,
  updatedBy?: string,
): Promise<{ deleted: boolean; entry?: GlobalMemoryEntry }> {
  const key = cleanGlobalMemoryKey(rawKey);
  const now = new Date().toISOString();
  return db.transaction(async (tx) => {
    const existing = await tx.query<GlobalMemoryRow>(
      `SELECT * FROM ${tables.globalMemory} WHERE key = $1 AND deleted_at IS NULL FOR UPDATE`,
      [key],
    );
    if (!existing.rows[0]) {
      return { deleted: false };
    }
    const rev = await nextGlobalMemoryRevisionPostgres(tx, tables);
    const res = await tx.query<GlobalMemoryRow>(
      `UPDATE ${tables.globalMemory}
       SET deleted_at = $1, updated_at = $2, revision = $3, updated_by = COALESCE($4, updated_by)
       WHERE key = $5
       RETURNING *`,
      [now, now, rev, updatedBy?.trim() || null, key],
    );
    return { deleted: true, entry: mapGlobalMemoryRow(res.rows[0]!) };
  });
}

export async function listGlobalMemoryChangesSincePostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  sinceRevision: number,
  maxRevision?: number,
): Promise<GlobalMemoryEntry[]> {
  const res =
    maxRevision !== undefined
      ? await db.query<GlobalMemoryRow>(
          `SELECT * FROM ${tables.globalMemory}
           WHERE revision > $1 AND revision <= $2
           ORDER BY revision ASC`,
          [sinceRevision, maxRevision],
        )
      : await db.query<GlobalMemoryRow>(
          `SELECT * FROM ${tables.globalMemory}
           WHERE revision > $1
           ORDER BY revision ASC`,
          [sinceRevision],
        );
  return res.rows.map(mapGlobalMemoryRow);
}

export async function getSessionGlobalMemorySyncPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  sessionId: string,
): Promise<GlobalMemorySyncState | undefined> {
  const res = await db.query<GlobalMemorySyncRow>(
    `SELECT * FROM ${tables.globalMemorySync} WHERE session_id = $1`,
    [sessionId],
  );
  return res.rows[0] ? mapGlobalMemorySyncRow(res.rows[0]) : undefined;
}

export async function listSessionGlobalMemorySyncPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
): Promise<GlobalMemorySyncState[]> {
  const res = await db.query<GlobalMemorySyncRow>(
    `SELECT * FROM ${tables.globalMemorySync} ORDER BY updated_at DESC`,
  );
  return res.rows.map(mapGlobalMemorySyncRow);
}

export async function markSessionGlobalMemorySeenPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  sessionId: string,
  seenRevision: number,
  requestId?: string,
  previousRevision?: number,
): Promise<GlobalMemorySyncState> {
  const safeSeen = Math.max(0, Math.trunc(seenRevision));
  const safePrev =
    previousRevision !== undefined ? Math.max(0, Math.trunc(previousRevision)) : safeSeen;
  const now = new Date().toISOString();
  const res = await db.query<GlobalMemorySyncRow>(
    `INSERT INTO ${tables.globalMemorySync}
      (session_id, seen_revision, last_request_id, last_previous_revision, updated_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (session_id) DO UPDATE SET
       seen_revision = CASE
         WHEN EXCLUDED.seen_revision >= ${tables.globalMemorySync}.seen_revision
         THEN EXCLUDED.seen_revision
         ELSE ${tables.globalMemorySync}.seen_revision
       END,
       last_request_id = CASE
         WHEN EXCLUDED.seen_revision >= ${tables.globalMemorySync}.seen_revision
         THEN EXCLUDED.last_request_id
         ELSE ${tables.globalMemorySync}.last_request_id
       END,
       last_previous_revision = CASE
         WHEN EXCLUDED.seen_revision >= ${tables.globalMemorySync}.seen_revision
         THEN EXCLUDED.last_previous_revision
         ELSE ${tables.globalMemorySync}.last_previous_revision
       END,
       updated_at = EXCLUDED.updated_at
     RETURNING *`,
    [sessionId, safeSeen, requestId?.trim() || null, safePrev, now],
  );
  return mapGlobalMemorySyncRow(res.rows[0]!);
}
