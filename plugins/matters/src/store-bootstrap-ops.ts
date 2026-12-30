import type { DatabaseSync } from 'node:sqlite';
import type { PluginPostgresDatabaseContext, PluginSqlExecutor } from '@ai-pier/core/plugin';
import type { WorktreeInfo } from './worktree.ts';

export interface BootstrapOperationRecord {
  requestId: string;
  matterId: string;
  coordinatorSessionId?: string;
  worktree?: WorktreeInfo;
  createdAt: string;
  updatedAt: string;
}

interface RawBootstrapOpRow extends Record<string, unknown> {
  request_id: string;
  matter_id: string;
  coordinator_session_id: string | null;
  worktree_json: string | null;
  created_at: string;
  updated_at: string;
}

function parseBootstrapOpRow(row: RawBootstrapOpRow): BootstrapOperationRecord {
  let worktree: WorktreeInfo | undefined;
  if (row.worktree_json) {
    worktree = JSON.parse(row.worktree_json) as WorktreeInfo;
  }
  return {
    requestId: row.request_id,
    matterId: row.matter_id,
    ...(row.coordinator_session_id && { coordinatorSessionId: row.coordinator_session_id }),
    ...(worktree && { worktree }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function ensureBootstrapOpsTableSqlite(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS matter_bootstrap_operations (
    request_id TEXT PRIMARY KEY,
    matter_id TEXT NOT NULL,
    coordinator_session_id TEXT,
    worktree_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
}

export function getBootstrapOperationSqlite(
  db: DatabaseSync,
  requestId: string,
): BootstrapOperationRecord | undefined {
  const row = db
    .prepare(
      `SELECT request_id, matter_id, coordinator_session_id, worktree_json, created_at, updated_at
       FROM matter_bootstrap_operations
       WHERE request_id = ?`,
    )
    .get(requestId) as RawBootstrapOpRow | undefined;
  return row ? parseBootstrapOpRow(row) : undefined;
}

export function upsertBootstrapOperationSqlite(
  db: DatabaseSync,
  input: {
    requestId: string;
    matterId: string;
    coordinatorSessionId?: string;
    worktree?: WorktreeInfo;
  },
): BootstrapOperationRecord {
  const now = new Date().toISOString();
  const worktreeJson = input.worktree ? JSON.stringify(input.worktree) : null;
  db.prepare(
    `INSERT INTO matter_bootstrap_operations (
       request_id, matter_id, coordinator_session_id, worktree_json, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(request_id) DO UPDATE SET
       matter_id = excluded.matter_id,
       coordinator_session_id = COALESCE(excluded.coordinator_session_id, matter_bootstrap_operations.coordinator_session_id),
       worktree_json = COALESCE(excluded.worktree_json, matter_bootstrap_operations.worktree_json),
       updated_at = excluded.updated_at`,
  ).run(
    input.requestId,
    input.matterId,
    input.coordinatorSessionId ?? null,
    worktreeJson,
    now,
    now,
  );
  return getBootstrapOperationSqlite(db, input.requestId)!;
}

export function pgBootstrapOpsTable(schema: string): string {
  return `${schema}.pier_matters_bootstrap_ops`;
}

export async function migrateBootstrapOpsPostgresV33(
  tx: PluginSqlExecutor,
  tables: { migrations: string },
  schema: string,
): Promise<void> {
  const applied = await tx.query<{ version: number | string }>(
    `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 33`,
  );
  if (applied.rows.length > 0) return;
  const table = pgBootstrapOpsTable(schema);
  await tx.query(`CREATE TABLE IF NOT EXISTS ${table} (
    request_id TEXT PRIMARY KEY,
    matter_id TEXT NOT NULL,
    coordinator_session_id TEXT,
    worktree_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
  await tx.query(
    `INSERT INTO ${tables.migrations} (plugin_id, version, name)
     VALUES ('matters', 33, '033_bootstrap_operations')
     ON CONFLICT (plugin_id, version) DO NOTHING`,
  );
}

export async function getBootstrapOperationPostgres(
  db: PluginPostgresDatabaseContext,
  requestId: string,
): Promise<BootstrapOperationRecord | undefined> {
  const table = pgBootstrapOpsTable(db.schema);
  const res = await db.query<RawBootstrapOpRow>(
    `SELECT request_id, matter_id, coordinator_session_id, worktree_json, created_at, updated_at
     FROM ${table}
     WHERE request_id = $1`,
    [requestId],
  );
  const row = res.rows[0];
  return row ? parseBootstrapOpRow(row) : undefined;
}

export async function upsertBootstrapOperationPostgres(
  db: PluginPostgresDatabaseContext,
  input: {
    requestId: string;
    matterId: string;
    coordinatorSessionId?: string;
    worktree?: WorktreeInfo;
  },
): Promise<BootstrapOperationRecord> {
  const table = pgBootstrapOpsTable(db.schema);
  const now = new Date().toISOString();
  const worktreeJson = input.worktree ? JSON.stringify(input.worktree) : null;
  const res = await db.query<RawBootstrapOpRow>(
    `INSERT INTO ${table} (
       request_id, matter_id, coordinator_session_id, worktree_json, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (request_id) DO UPDATE SET
       matter_id = EXCLUDED.matter_id,
       coordinator_session_id = COALESCE(EXCLUDED.coordinator_session_id, ${table}.coordinator_session_id),
       worktree_json = COALESCE(EXCLUDED.worktree_json, ${table}.worktree_json),
       updated_at = EXCLUDED.updated_at
     RETURNING request_id, matter_id, coordinator_session_id, worktree_json, created_at, updated_at`,
    [input.requestId, input.matterId, input.coordinatorSessionId ?? null, worktreeJson, now, now],
  );
  return parseBootstrapOpRow(res.rows[0]!);
}
