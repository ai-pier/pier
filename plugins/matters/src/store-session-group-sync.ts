import type { DatabaseSync } from 'node:sqlite';
import type { PluginPostgresDatabaseContext, PluginSqlExecutor } from '@ai-pier/core/plugin';

export interface MatterSessionGroupPendingSync {
  readonly operationId: string;
  readonly matterId: string;
  readonly matterTitle: string;
  readonly demotedSessionIds: readonly string[];
  readonly toSessionId: string;
  readonly reason: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface RawPendingSyncRow extends Record<string, unknown> {
  operation_id: string;
  matter_id: string;
  matter_title: string;
  demoted_session_ids_json: string;
  to_session_id: string;
  reason: string;
  status: string;
  created_at: string;
  updated_at: string;
}

const MAX_COMPLETED_PENDING_SYNC_ROWS = 200;

function parsePendingSyncRow(row: RawPendingSyncRow): MatterSessionGroupPendingSync {
  const demotedSessionIds = JSON.parse(row.demoted_session_ids_json) as string[];
  return {
    operationId: row.operation_id,
    matterId: row.matter_id,
    matterTitle: row.matter_title,
    demotedSessionIds,
    toSessionId: row.to_session_id,
    reason: row.reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function ensureSessionGroupSyncTableSqlite(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS matter_session_group_pending_sync (
    operation_id TEXT PRIMARY KEY,
    matter_id TEXT NOT NULL,
    matter_title TEXT NOT NULL,
    demoted_session_ids_json TEXT NOT NULL,
    to_session_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'completed')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_matter_sg_sync_status_created
    ON matter_session_group_pending_sync(status, created_at ASC, operation_id ASC)`);
}

export function recordPendingSessionGroupSyncSqlite(
  db: DatabaseSync,
  input: {
    operationId: string;
    matterId: string;
    matterTitle: string;
    demotedSessionIds: readonly string[];
    toSessionId: string;
    reason: string;
  },
): MatterSessionGroupPendingSync {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT OR IGNORE INTO matter_session_group_pending_sync (
       operation_id, matter_id, matter_title, demoted_session_ids_json,
       to_session_id, reason, status, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
  ).run(
    input.operationId,
    input.matterId,
    input.matterTitle,
    JSON.stringify(input.demotedSessionIds),
    input.toSessionId,
    input.reason,
    now,
    now,
  );
  const row = db
    .prepare(
      `SELECT operation_id, matter_id, matter_title, demoted_session_ids_json,
              to_session_id, reason, status, created_at, updated_at
       FROM matter_session_group_pending_sync
       WHERE operation_id = ?`,
    )
    .get(input.operationId) as RawPendingSyncRow;
  return parsePendingSyncRow(row);
}

export function listPendingSessionGroupSyncsSqlite(
  db: DatabaseSync,
): MatterSessionGroupPendingSync[] {
  const rows = db
    .prepare(
      `SELECT operation_id, matter_id, matter_title, demoted_session_ids_json,
              to_session_id, reason, status, created_at, updated_at
       FROM matter_session_group_pending_sync
       WHERE status = 'pending'
       ORDER BY created_at ASC, rowid ASC`,
    )
    .all() as RawPendingSyncRow[];
  return rows.map(parsePendingSyncRow);
}

export function markSessionGroupSyncCompletedSqlite(db: DatabaseSync, operationId: string): void {
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE matter_session_group_pending_sync
     SET status = 'completed', updated_at = ?
     WHERE operation_id = ?`,
  ).run(now, operationId);
  db.prepare(
    `DELETE FROM matter_session_group_pending_sync
     WHERE status = 'completed'
       AND operation_id NOT IN (
         SELECT operation_id FROM matter_session_group_pending_sync
         WHERE status = 'completed'
         ORDER BY updated_at DESC, rowid DESC
         LIMIT ?
       )`,
  ).run(MAX_COMPLETED_PENDING_SYNC_ROWS);
}

export function pgSessionGroupSyncTable(schema: string): string {
  return `${schema}.pier_matters_session_group_sync`;
}

export async function migrateSessionGroupSyncPostgresV36(
  tx: PluginSqlExecutor,
  tables: { migrations: string },
  schema: string,
): Promise<void> {
  const applied = await tx.query<{ version: number | string }>(
    `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 36`,
  );
  if (applied.rows.length > 0) return;
  const table = pgSessionGroupSyncTable(schema);
  await tx.query(`CREATE TABLE IF NOT EXISTS ${table} (
    operation_id TEXT PRIMARY KEY,
    matter_id TEXT NOT NULL,
    matter_title TEXT NOT NULL,
    demoted_session_ids_json TEXT NOT NULL,
    to_session_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'completed')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
  await tx.query(
    `CREATE INDEX IF NOT EXISTS idx_pier_matters_sg_sync_status_created
       ON ${table}(status, created_at ASC, operation_id ASC)`,
  );
  await tx.query(
    `INSERT INTO ${tables.migrations} (plugin_id, version, name)
     VALUES ('matters', 36, '036_session_group_pending_sync')
     ON CONFLICT (plugin_id, version) DO NOTHING`,
  );
}

export async function recordPendingSessionGroupSyncInPgTx(
  exec: PluginSqlExecutor,
  schema: string,
  input: {
    operationId: string;
    matterId: string;
    matterTitle: string;
    demotedSessionIds: readonly string[];
    toSessionId: string;
    reason: string;
  },
): Promise<MatterSessionGroupPendingSync> {
  const table = pgSessionGroupSyncTable(schema);
  const now = new Date().toISOString();
  await exec.query(
    `INSERT INTO ${table} (
       operation_id, matter_id, matter_title, demoted_session_ids_json,
       to_session_id, reason, status, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7, $8)
     ON CONFLICT (operation_id) DO NOTHING`,
    [
      input.operationId,
      input.matterId,
      input.matterTitle,
      JSON.stringify(input.demotedSessionIds),
      input.toSessionId,
      input.reason,
      now,
      now,
    ],
  );
  const res = await exec.query<RawPendingSyncRow>(
    `SELECT operation_id, matter_id, matter_title, demoted_session_ids_json,
            to_session_id, reason, status, created_at, updated_at
     FROM ${table}
     WHERE operation_id = $1`,
    [input.operationId],
  );
  return parsePendingSyncRow(res.rows[0]!);
}

export async function recordPendingSessionGroupSyncPostgres(
  db: PluginPostgresDatabaseContext,
  input: {
    operationId: string;
    matterId: string;
    matterTitle: string;
    demotedSessionIds: readonly string[];
    toSessionId: string;
    reason: string;
  },
): Promise<MatterSessionGroupPendingSync> {
  return recordPendingSessionGroupSyncInPgTx(db, db.schema, input);
}

export async function listPendingSessionGroupSyncsPostgres(
  db: PluginPostgresDatabaseContext,
): Promise<MatterSessionGroupPendingSync[]> {
  const table = pgSessionGroupSyncTable(db.schema);
  const res = await db.query<RawPendingSyncRow>(
    `SELECT operation_id, matter_id, matter_title, demoted_session_ids_json,
            to_session_id, reason, status, created_at, updated_at
     FROM ${table}
     WHERE status = 'pending'
     ORDER BY created_at ASC, operation_id ASC`,
  );
  return res.rows.map(parsePendingSyncRow);
}

export async function markSessionGroupSyncCompletedPostgres(
  db: PluginPostgresDatabaseContext,
  operationId: string,
): Promise<void> {
  const table = pgSessionGroupSyncTable(db.schema);
  const now = new Date().toISOString();
  await db.query(
    `UPDATE ${table}
     SET status = 'completed', updated_at = $1
     WHERE operation_id = $2`,
    [now, operationId],
  );
  await db.query(
    `DELETE FROM ${table}
     WHERE status = 'completed'
       AND operation_id NOT IN (
         SELECT operation_id FROM ${table}
         WHERE status = 'completed'
         ORDER BY updated_at DESC, operation_id DESC
         LIMIT $1
       )`,
    [MAX_COMPLETED_PENDING_SYNC_ROWS],
  );
}
