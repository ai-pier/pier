import { randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import type {
  CreateExternalCoordinatorInput,
  DirectoryCallAudit,
  ExternalCoordinatorEntry,
  ListDirectoryCallsFilter,
  ListExternalCoordinatorsFilter,
  RecordDirectoryCallInput,
  UpdateExternalCoordinatorInput,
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
      (id, directory_id, directory_name, from_session_id, target_session_id, request_id, relay_round, reply_mode, status, error_code, message_preview, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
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
      createdAt,
    ],
  );
  return mapDirectoryCall(res.rows[0]!);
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
