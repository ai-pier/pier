import { randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext, PluginSqlExecutor } from '@ai-pier/core/plugin';
import {
  directoryLimits,
  type ClaimDirectoryCallResult,
  type CreateExternalCoordinatorInput,
  type DirectoryCallAudit,
  type DirectoryCallClaim,
  type ExternalCoordinatorEntry,
  type ListDirectoryCallsFilter,
  type ListExternalCoordinatorsFilter,
  type RecordDirectoryCallInput,
  type UpdateExternalCoordinatorInput,
} from './directory-model.ts';
import {
  clampDirectoryCallsLimit,
  mapDirectoryCall,
  mapExternalCoordinator,
  matchesDirectoryKeyword,
  normalizeDirectoryCreateFields,
  normalizeDirectoryPatchFields,
  type DirectoryCallRow,
  type ExternalCoordinatorRow,
} from './store-directory.ts';
import type { PostgresMattersTables } from './store-postgres-schema.ts';

export async function migrateDirectoryPostgresV14(
  tx: PluginSqlExecutor,
  tables: PostgresMattersTables,
): Promise<void> {
  const applied = await tx.query(
    `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 14`,
  );
  if (applied.rows.length) return;
  await tx.query(
    `CREATE TABLE IF NOT EXISTS ${tables.externalCoordinators} (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      module TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      session_id TEXT NOT NULL,
      matter_id TEXT,
      owner_name TEXT,
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      max_relay_rounds INTEGER NOT NULL DEFAULT ${directoryLimits.defaultRelayRounds} CHECK(max_relay_rounds BETWEEN ${directoryLimits.minRelayRounds} AND ${directoryLimits.maxRelayRounds}),
      default_disallowed_tools_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
  );
  await tx.query(
    `CREATE INDEX IF NOT EXISTS idx_matter_ext_coord_enabled ON ${tables.externalCoordinators}(enabled, updated_at DESC)`,
  );
  await tx.query(
    `CREATE INDEX IF NOT EXISTS idx_matter_ext_coord_session ON ${tables.externalCoordinators}(session_id)`,
  );
  await tx.query(
    `CREATE TABLE IF NOT EXISTS ${tables.directoryCalls} (
      id TEXT PRIMARY KEY,
      directory_id TEXT NOT NULL,
      directory_name TEXT NOT NULL,
      from_session_id TEXT,
      target_session_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      relay_round INTEGER NOT NULL CHECK(relay_round >= 1),
      reply_mode TEXT NOT NULL CHECK(reply_mode IN ('send-back','caller-waits','none')),
      status TEXT NOT NULL CHECK(status IN ('sent','blocked_loop','failed')),
      error_code TEXT,
      message_preview TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    )`,
  );
  await tx.query(
    `CREATE INDEX IF NOT EXISTS idx_matter_dir_calls_dir_created ON ${tables.directoryCalls}(directory_id, created_at DESC)`,
  );
  await tx.query(
    `CREATE INDEX IF NOT EXISTS idx_matter_dir_calls_pair_created ON ${tables.directoryCalls}(from_session_id, target_session_id, created_at DESC)`,
  );
  await tx.query(
    `INSERT INTO ${tables.migrations} (plugin_id, version, name)
     VALUES ('matters', 14, '014_matters_external_coordinator_directory')
     ON CONFLICT (plugin_id, version) DO NOTHING`,
  );
}

export async function migrateDirectoryIdempotencyPostgresV27(
  tx: PluginSqlExecutor,
  tables: PostgresMattersTables,
): Promise<void> {
  const applied = await tx.query(
    `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 27`,
  );
  if (applied.rows.length) return;
  await tx.query(
    `ALTER TABLE ${tables.directoryCalls} ADD COLUMN IF NOT EXISTS request_fingerprint TEXT`,
  );
  await tx.query(
    `DELETE FROM ${tables.directoryCalls} a
     USING ${tables.directoryCalls} b
     WHERE a.request_id = b.request_id
       AND (
         (CASE WHEN b.status = 'sent' THEN 0 ELSE 1 END, b.created_at, b.id)
         < (CASE WHEN a.status = 'sent' THEN 0 ELSE 1 END, a.created_at, a.id)
       )`,
  );
  await tx.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_matter_dir_calls_request_id_unique
     ON ${tables.directoryCalls}(request_id)`,
  );
  await tx.query(
    `INSERT INTO ${tables.migrations} (plugin_id, version, name)
     VALUES ('matters', 27, '027_matters_directory_call_idempotency')
     ON CONFLICT (plugin_id, version) DO NOTHING`,
  );
}

export async function migrateDirectoryCallClaimsPostgresV28(
  tx: PluginSqlExecutor,
  tables: PostgresMattersTables,
): Promise<void> {
  const applied = await tx.query(
    `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 28`,
  );
  if (applied.rows.length) return;
  await tx.query(
    `CREATE TABLE IF NOT EXISTS ${tables.directoryCallClaims} (
      request_id TEXT PRIMARY KEY,
      directory_id TEXT NOT NULL,
      request_fingerprint TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending','settled')),
      created_at TEXT NOT NULL
    )`,
  );
  await tx.query(
    `INSERT INTO ${tables.migrations} (plugin_id, version, name)
     VALUES ('matters', 28, '028_matters_directory_call_claims')
     ON CONFLICT (plugin_id, version) DO NOTHING`,
  );
}

type DirectoryCallClaimRow = {
  request_id: string;
  directory_id: string;
  request_fingerprint: string;
  status: 'pending' | 'settled';
  created_at: string;
};

function mapDirectoryCallClaim(row: DirectoryCallClaimRow): DirectoryCallClaim {
  return {
    requestId: row.request_id,
    directoryId: row.directory_id,
    requestFingerprint: row.request_fingerprint,
    status: row.status,
    createdAt: row.created_at,
  };
}

export async function claimDirectoryCallPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  input: { requestId: string; directoryId: string; requestFingerprint: string },
): Promise<ClaimDirectoryCallResult> {
  const now = new Date().toISOString();
  const inserted = await db.query<DirectoryCallClaimRow>(
    `INSERT INTO ${tables.directoryCallClaims}
      (request_id, directory_id, request_fingerprint, status, created_at)
     VALUES ($1, $2, $3, 'pending', $4)
     ON CONFLICT (request_id) DO NOTHING
     RETURNING *`,
    [input.requestId, input.directoryId, input.requestFingerprint, now],
  );
  if (inserted.rows[0]) {
    return { claimed: true, claim: mapDirectoryCallClaim(inserted.rows[0]) };
  }
  const existing = await db.query<DirectoryCallClaimRow>(
    `SELECT * FROM ${tables.directoryCallClaims} WHERE request_id = $1`,
    [input.requestId],
  );
  if (!existing.rows[0]) {
    throw new PierError('request_conflict', '该请求标识正在处理中，请稍后重试。', 409);
  }
  return { claimed: false, existing: mapDirectoryCallClaim(existing.rows[0]) };
}

export async function getDirectoryCallClaimPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  requestId: string,
): Promise<DirectoryCallClaim | undefined> {
  const res = await db.query<DirectoryCallClaimRow>(
    `SELECT * FROM ${tables.directoryCallClaims} WHERE request_id = $1`,
    [requestId],
  );
  return res.rows[0] ? mapDirectoryCallClaim(res.rows[0]) : undefined;
}

export async function settleDirectoryCallClaimPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  requestId: string,
): Promise<void> {
  await db.query(
    `UPDATE ${tables.directoryCallClaims} SET status = 'settled' WHERE request_id = $1`,
    [requestId],
  );
}

export async function releaseDirectoryCallClaimPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  requestId: string,
): Promise<void> {
  await db.query(
    `DELETE FROM ${tables.directoryCallClaims} WHERE request_id = $1 AND status = 'pending'`,
    [requestId],
  );
}

export async function listExternalCoordinatorsPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  filter: ListExternalCoordinatorsFilter = {},
): Promise<ExternalCoordinatorEntry[]> {
  const res = filter.enabledOnly
    ? await db.query<ExternalCoordinatorRow>(
        `SELECT * FROM ${tables.externalCoordinators}
         WHERE enabled = TRUE
         ORDER BY updated_at DESC, name ASC`,
      )
    : await db.query<ExternalCoordinatorRow>(
        `SELECT * FROM ${tables.externalCoordinators}
         ORDER BY enabled DESC, updated_at DESC, name ASC`,
      );
  return res.rows
    .map(mapExternalCoordinator)
    .filter((entry) => matchesDirectoryKeyword(entry, filter.q));
}

export async function getExternalCoordinatorPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  id: string,
): Promise<ExternalCoordinatorEntry | undefined> {
  const res = await db.query<ExternalCoordinatorRow>(
    `SELECT * FROM ${tables.externalCoordinators} WHERE id = $1`,
    [id],
  );
  return res.rows[0] ? mapExternalCoordinator(res.rows[0]) : undefined;
}

export async function createExternalCoordinatorPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  input: CreateExternalCoordinatorInput,
): Promise<ExternalCoordinatorEntry> {
  const fields = normalizeDirectoryCreateFields(input);
  const id = randomUUID();
  const now = new Date().toISOString();
  const res = await db.query<ExternalCoordinatorRow>(
    `INSERT INTO ${tables.externalCoordinators}
      (id, name, module, description, session_id, matter_id, owner_name, enabled, max_relay_rounds, default_disallowed_tools_json, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     RETURNING *`,
    [
      id,
      fields.name,
      fields.module,
      fields.description,
      fields.sessionId,
      fields.matterId,
      fields.ownerName,
      fields.enabled,
      fields.maxRelayRounds,
      fields.defaultDisallowedToolsJson,
      now,
      now,
    ],
  );
  return mapExternalCoordinator(res.rows[0]!);
}

export async function updateExternalCoordinatorPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  id: string,
  input: UpdateExternalCoordinatorInput,
): Promise<ExternalCoordinatorEntry> {
  const existing = await getExternalCoordinatorPostgres(db, tables, id);
  if (!existing) {
    throw new PierError('directory_entry_not_found', '对外应答主控名录项不存在。', 404);
  }
  const fields = normalizeDirectoryPatchFields(input, existing);
  const now = new Date().toISOString();
  const res = await db.query<ExternalCoordinatorRow>(
    `UPDATE ${tables.externalCoordinators}
     SET name = $1, module = $2, description = $3, session_id = $4, matter_id = $5,
         owner_name = $6, enabled = $7, max_relay_rounds = $8, default_disallowed_tools_json = $9,
         updated_at = $10
     WHERE id = $11
     RETURNING *`,
    [
      fields.name,
      fields.module,
      fields.description,
      fields.sessionId,
      fields.matterId,
      fields.ownerName,
      fields.enabled,
      fields.maxRelayRounds,
      fields.defaultDisallowedToolsJson,
      now,
      id,
    ],
  );
  return mapExternalCoordinator(res.rows[0]!);
}

export async function deleteExternalCoordinatorPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  id: string,
): Promise<boolean> {
  const res = await db.query(`DELETE FROM ${tables.externalCoordinators} WHERE id = $1`, [id]);
  return (res.rowCount ?? 0) > 0;
}

export async function recordDirectoryCallPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  input: RecordDirectoryCallInput,
): Promise<DirectoryCallAudit> {
  const id = randomUUID();
  const createdAt = input.createdAt ?? new Date().toISOString();
  const res = await db.query<DirectoryCallRow>(
    `INSERT INTO ${tables.directoryCalls}
      (id, directory_id, directory_name, from_session_id, target_session_id, request_id, relay_round, reply_mode, status, error_code, message_preview, request_fingerprint, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     ON CONFLICT (request_id) DO NOTHING
     RETURNING *`,
    [
      id,
      input.directoryId,
      input.directoryName,
      input.fromSessionId ?? null,
      input.targetSessionId,
      input.requestId,
      input.relayRound,
      input.replyMode,
      input.status,
      input.errorCode ?? null,
      input.messagePreview,
      input.requestFingerprint ?? null,
      createdAt,
    ],
  );
  if (res.rows[0]) return mapDirectoryCall(res.rows[0]);

  const existing = await getDirectoryCallByRequestIdPostgres(db, tables, input.requestId);
  if (
    existing &&
    input.status === 'sent' &&
    existing.status === 'sent' &&
    input.requestFingerprint !== undefined &&
    existing.requestFingerprint === input.requestFingerprint
  ) {
    return existing;
  }
  throw new PierError('request_conflict', '该请求标识已用于不同的对外主控呼叫参数。', 409);
}

export async function getDirectoryCallByRequestIdPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  requestId: string,
): Promise<DirectoryCallAudit | undefined> {
  const res = await db.query<DirectoryCallRow>(
    `SELECT * FROM ${tables.directoryCalls}
     WHERE request_id = $1
     ORDER BY CASE WHEN status = 'sent' THEN 0 ELSE 1 END, created_at ASC, id ASC
     LIMIT 1`,
    [requestId],
  );
  return res.rows[0] ? mapDirectoryCall(res.rows[0]) : undefined;
}

export async function listDirectoryCallsPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  filter: ListDirectoryCallsFilter = {},
): Promise<DirectoryCallAudit[]> {
  const limit = clampDirectoryCallsLimit(filter.limit);
  const res = filter.directoryId
    ? await db.query<DirectoryCallRow>(
        `SELECT * FROM ${tables.directoryCalls}
         WHERE directory_id = $1
         ORDER BY created_at DESC, id DESC
         LIMIT $2`,
        [filter.directoryId, limit],
      )
    : await db.query<DirectoryCallRow>(
        `SELECT * FROM ${tables.directoryCalls}
         ORDER BY created_at DESC, id DESC
         LIMIT $1`,
        [limit],
      );
  return res.rows.map(mapDirectoryCall);
}

export async function countRecentPairSentCallsPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  sessionA: string,
  sessionB: string,
  sinceIso: string,
): Promise<number> {
  const res = await db.query<{ cnt: string | number }>(
    `SELECT COUNT(*) AS cnt FROM ${tables.directoryCalls}
     WHERE status = 'sent'
       AND created_at >= $1
       AND (
         (from_session_id = $2 AND target_session_id = $3)
         OR (from_session_id = $4 AND target_session_id = $5)
       )`,
    [sinceIso, sessionA, sessionB, sessionB, sessionA],
  );
  return Number(res.rows[0]?.cnt ?? 0);
}
