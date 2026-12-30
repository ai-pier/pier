import { randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext, PluginSqlExecutor } from '@ai-pier/core/plugin';
import {
  directoryLimits,
  type ClaimDirectoryCallInput,
  type ClaimDirectoryCallResult,
  type CreateExternalCoordinatorInput,
  type DirectoryCallAudit,
  type DirectoryCallClaim,
  type DirectoryCallClaimState,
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
      directory_name TEXT NOT NULL DEFAULT '',
      from_session_id TEXT,
      target_session_id TEXT NOT NULL DEFAULT '',
      reply_mode TEXT NOT NULL DEFAULT 'caller-waits',
      message_preview TEXT NOT NULL DEFAULT '',
      request_fingerprint TEXT NOT NULL,
      owner_instance_id TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT 'claimed' CHECK(state IN ('claimed','dispatching','delivered')),
      relay_round INTEGER,
      dispatched_payload_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT ''
    )`,
  );
  await tx.query(
    `ALTER TABLE ${tables.directoryCallClaims} ADD COLUMN IF NOT EXISTS dispatched_payload_json TEXT`,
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
  directory_name: string;
  from_session_id: string | null;
  target_session_id: string;
  reply_mode: string;
  message_preview: string;
  request_fingerprint: string;
  owner_instance_id: string;
  state: DirectoryCallClaimState;
  relay_round: number | string | null;
  dispatched_payload_json: string | null;
  created_at: string;
  updated_at: string;
};

function mapDirectoryCallClaim(row: DirectoryCallClaimRow): DirectoryCallClaim {
  return {
    requestId: row.request_id,
    directoryId: row.directory_id,
    directoryName: row.directory_name,
    ...(row.from_session_id && { fromSessionId: row.from_session_id }),
    targetSessionId: row.target_session_id,
    replyMode: row.reply_mode as DirectoryCallClaim['replyMode'],
    messagePreview: row.message_preview,
    requestFingerprint: row.request_fingerprint,
    ownerInstanceId: row.owner_instance_id,
    state: row.state,
    ...(row.relay_round !== null && row.relay_round !== undefined
      ? { relayRound: Number(row.relay_round) }
      : {}),
    ...(row.dispatched_payload_json && { dispatchedPayloadJson: row.dispatched_payload_json }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function claimDirectoryCallPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  input: ClaimDirectoryCallInput,
): Promise<ClaimDirectoryCallResult> {
  const now = new Date().toISOString();
  const inserted = await db.query<DirectoryCallClaimRow>(
    `INSERT INTO ${tables.directoryCallClaims}
      (request_id, directory_id, directory_name, from_session_id, target_session_id, reply_mode, message_preview, request_fingerprint, owner_instance_id, state, relay_round, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'claimed', $10, $11, $12)
     ON CONFLICT (request_id) DO NOTHING
     RETURNING *`,
    [
      input.requestId,
      input.directoryId,
      input.directoryName,
      input.fromSessionId ?? null,
      input.targetSessionId,
      input.replyMode,
      input.messagePreview,
      input.requestFingerprint,
      input.ownerInstanceId,
      input.relayRound ?? null,
      now,
      now,
    ],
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

export async function takeoverDirectoryCallClaimPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  input: {
    requestId: string;
    expectedOwnerInstanceId: string;
    expectedUpdatedAt: string;
    newOwnerInstanceId: string;
  },
): Promise<DirectoryCallClaim | undefined> {
  const now = new Date().toISOString();
  const res = await db.query<DirectoryCallClaimRow>(
    `UPDATE ${tables.directoryCallClaims}
     SET owner_instance_id = $1, updated_at = $2
     WHERE request_id = $3 AND owner_instance_id = $4 AND updated_at = $5
     RETURNING *`,
    [
      input.newOwnerInstanceId,
      now,
      input.requestId,
      input.expectedOwnerInstanceId,
      input.expectedUpdatedAt,
    ],
  );
  return res.rows[0] ? mapDirectoryCallClaim(res.rows[0]) : undefined;
}

export async function updateDirectoryCallClaimProgressPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  input: {
    requestId: string;
    ownerInstanceId: string;
    state: 'dispatching' | 'delivered';
    relayRound?: number;
    dispatchedPayloadJson?: string;
  },
): Promise<void> {
  const now = new Date().toISOString();
  await db.query(
    `UPDATE ${tables.directoryCallClaims}
     SET state = $1,
         relay_round = COALESCE($2, relay_round),
         dispatched_payload_json = COALESCE($3, dispatched_payload_json),
         updated_at = $4
     WHERE request_id = $5 AND owner_instance_id = $6`,
    [
      input.state,
      input.relayRound ?? null,
      input.dispatchedPayloadJson ?? null,
      now,
      input.requestId,
      input.ownerInstanceId,
    ],
  );
}

export async function releaseDirectoryCallClaimPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  requestId: string,
  ownerInstanceId?: string,
): Promise<void> {
  if (ownerInstanceId) {
    await db.query(
      `DELETE FROM ${tables.directoryCallClaims} WHERE request_id = $1 AND owner_instance_id = $2`,
      [requestId, ownerInstanceId],
    );
  } else {
    await db.query(`DELETE FROM ${tables.directoryCallClaims} WHERE request_id = $1`, [requestId]);
  }
}

async function insertDirectoryCallInTx(
  tx: PluginSqlExecutor,
  tables: PostgresMattersTables,
  input: RecordDirectoryCallInput,
): Promise<DirectoryCallAudit> {
  const id = randomUUID();
  const createdAt = input.createdAt ?? new Date().toISOString();
  const res = await tx.query<DirectoryCallRow>(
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
  const existingRes = await tx.query<DirectoryCallRow>(
    `SELECT * FROM ${tables.directoryCalls}
     WHERE request_id = $1
     ORDER BY CASE WHEN status = 'sent' THEN 0 ELSE 1 END, created_at ASC, id ASC
     LIMIT 1`,
    [input.requestId],
  );
  const existing = existingRes.rows[0] ? mapDirectoryCall(existingRes.rows[0]) : undefined;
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

export async function recordDirectoryCallAndSettleClaimPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  input: RecordDirectoryCallInput,
): Promise<DirectoryCallAudit> {
  return db.transaction(async (tx) => {
    const audit = await insertDirectoryCallInTx(tx, tables, input);
    await tx.query(`DELETE FROM ${tables.directoryCallClaims} WHERE request_id = $1`, [
      input.requestId,
    ]);
    return audit;
  });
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
