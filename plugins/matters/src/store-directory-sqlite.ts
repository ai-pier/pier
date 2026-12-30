import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { PierError } from '@ai-pier/core';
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

export function ensureDirectoryTablesSqlite(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS matter_external_coordinators (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      module TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      session_id TEXT NOT NULL,
      matter_id TEXT,
      owner_name TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      max_relay_rounds INTEGER NOT NULL DEFAULT ${directoryLimits.defaultRelayRounds} CHECK(max_relay_rounds BETWEEN ${directoryLimits.minRelayRounds} AND ${directoryLimits.maxRelayRounds}),
      default_disallowed_tools_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_matter_ext_coord_enabled ON matter_external_coordinators(enabled, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_matter_ext_coord_session ON matter_external_coordinators(session_id);
    CREATE TABLE IF NOT EXISTS matter_directory_calls (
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
      request_fingerprint TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_matter_dir_calls_dir_created ON matter_directory_calls(directory_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_matter_dir_calls_pair_created ON matter_directory_calls(from_session_id, target_session_id, created_at DESC);
    DROP INDEX IF EXISTS idx_matter_dir_calls_request_id;
  `);
  const cols = db.prepare('PRAGMA table_info(matter_directory_calls)').all() as Array<{
    name?: string;
  }>;
  if (!cols.some((col) => col.name === 'request_fingerprint')) {
    db.exec('ALTER TABLE matter_directory_calls ADD COLUMN request_fingerprint TEXT');
  }
  // Remove any legacy duplicate request_id rows (preferring 'sent' over non-sent,
  // then earliest created_at/id to match Postgres v27 exactly) before enforcing uniqueness.
  db.exec(`
    DELETE FROM matter_directory_calls
    WHERE id NOT IN (
      SELECT id FROM (
        SELECT id,
               ROW_NUMBER() OVER (
                 PARTITION BY request_id
                 ORDER BY CASE WHEN status = 'sent' THEN 0 ELSE 1 END, created_at ASC, id ASC
               ) AS rn
        FROM matter_directory_calls
      )
      WHERE rn = 1
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_matter_dir_calls_request_id_unique
      ON matter_directory_calls(request_id);
    CREATE TABLE IF NOT EXISTS matter_directory_call_claims (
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
    );
  `);
  const claimCols = db.prepare('PRAGMA table_info(matter_directory_call_claims)').all() as Array<{
    name?: string;
  }>;
  const claimColSet = new Set(claimCols.map((c) => c.name));
  if (!claimColSet.has('owner_instance_id')) {
    db.exec(`
      DROP TABLE IF EXISTS matter_directory_call_claims;
      CREATE TABLE matter_directory_call_claims (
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
      );
    `);
  } else if (!claimColSet.has('dispatched_payload_json')) {
    db.exec('ALTER TABLE matter_directory_call_claims ADD COLUMN dispatched_payload_json TEXT');
  }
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

export function claimDirectoryCallSqlite(
  db: DatabaseSync,
  input: ClaimDirectoryCallInput,
): ClaimDirectoryCallResult {
  const now = new Date().toISOString();
  const inserted = db
    .prepare(
      `INSERT INTO matter_directory_call_claims
        (request_id, directory_id, directory_name, from_session_id, target_session_id, reply_mode, message_preview, request_fingerprint, owner_instance_id, state, relay_round, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'claimed', ?, ?, ?)
       ON CONFLICT(request_id) DO NOTHING
       RETURNING *`,
    )
    .get(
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
    ) as DirectoryCallClaimRow | undefined;
  if (inserted) {
    return { claimed: true, claim: mapDirectoryCallClaim(inserted) };
  }
  const existing = db
    .prepare('SELECT * FROM matter_directory_call_claims WHERE request_id = ?')
    .get(input.requestId) as DirectoryCallClaimRow | undefined;
  if (!existing) {
    throw new PierError('request_conflict', '该请求标识正在处理中，请稍后重试。', 409);
  }
  return { claimed: false, existing: mapDirectoryCallClaim(existing) };
}

export function getDirectoryCallClaimSqlite(
  db: DatabaseSync,
  requestId: string,
): DirectoryCallClaim | undefined {
  const row = db
    .prepare('SELECT * FROM matter_directory_call_claims WHERE request_id = ?')
    .get(requestId) as DirectoryCallClaimRow | undefined;
  return row ? mapDirectoryCallClaim(row) : undefined;
}

export function takeoverDirectoryCallClaimSqlite(
  db: DatabaseSync,
  input: {
    requestId: string;
    expectedOwnerInstanceId: string;
    expectedUpdatedAt: string;
    newOwnerInstanceId: string;
  },
): DirectoryCallClaim | undefined {
  const now = new Date().toISOString();
  const updated = db
    .prepare(
      `UPDATE matter_directory_call_claims
       SET owner_instance_id = ?, updated_at = ?
       WHERE request_id = ? AND owner_instance_id = ? AND updated_at = ?
       RETURNING *`,
    )
    .get(
      input.newOwnerInstanceId,
      now,
      input.requestId,
      input.expectedOwnerInstanceId,
      input.expectedUpdatedAt,
    ) as DirectoryCallClaimRow | undefined;
  return updated ? mapDirectoryCallClaim(updated) : undefined;
}

export function updateDirectoryCallClaimProgressSqlite(
  db: DatabaseSync,
  input: {
    requestId: string;
    ownerInstanceId: string;
    state: 'dispatching' | 'delivered';
    relayRound?: number;
    dispatchedPayloadJson?: string;
  },
): void {
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE matter_directory_call_claims
     SET state = ?,
         relay_round = COALESCE(?, relay_round),
         dispatched_payload_json = COALESCE(?, dispatched_payload_json),
         updated_at = ?
     WHERE request_id = ? AND owner_instance_id = ?`,
  ).run(
    input.state,
    input.relayRound ?? null,
    input.dispatchedPayloadJson ?? null,
    now,
    input.requestId,
    input.ownerInstanceId,
  );
}

export function releaseDirectoryCallClaimSqlite(
  db: DatabaseSync,
  requestId: string,
  ownerInstanceId?: string,
): void {
  if (ownerInstanceId) {
    db.prepare(
      'DELETE FROM matter_directory_call_claims WHERE request_id = ? AND owner_instance_id = ?',
    ).run(requestId, ownerInstanceId);
  } else {
    db.prepare('DELETE FROM matter_directory_call_claims WHERE request_id = ?').run(requestId);
  }
}

export function recordDirectoryCallAndSettleClaimSqlite(
  db: DatabaseSync,
  input: RecordDirectoryCallInput,
): DirectoryCallAudit {
  db.exec('BEGIN IMMEDIATE');
  try {
    const audit = recordDirectoryCallSqlite(db, input);
    db.prepare('DELETE FROM matter_directory_call_claims WHERE request_id = ?').run(
      input.requestId,
    );
    db.exec('COMMIT');
    return audit;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function listExternalCoordinatorsSqlite(
  db: DatabaseSync,
  filter: ListExternalCoordinatorsFilter = {},
): ExternalCoordinatorEntry[] {
  const rows = (
    filter.enabledOnly
      ? db
          .prepare(
            'SELECT * FROM matter_external_coordinators WHERE enabled = 1 ORDER BY updated_at DESC, name ASC',
          )
          .all()
      : db
          .prepare(
            'SELECT * FROM matter_external_coordinators ORDER BY enabled DESC, updated_at DESC, name ASC',
          )
          .all()
  ) as ExternalCoordinatorRow[];
  return rows
    .map(mapExternalCoordinator)
    .filter((entry) => matchesDirectoryKeyword(entry, filter.q));
}

export function getExternalCoordinatorSqlite(
  db: DatabaseSync,
  id: string,
): ExternalCoordinatorEntry | undefined {
  const row = db.prepare('SELECT * FROM matter_external_coordinators WHERE id = ?').get(id) as
    | ExternalCoordinatorRow
    | undefined;
  return row ? mapExternalCoordinator(row) : undefined;
}

export function createExternalCoordinatorSqlite(
  db: DatabaseSync,
  input: CreateExternalCoordinatorInput,
): ExternalCoordinatorEntry {
  const fields = normalizeDirectoryCreateFields(input);
  const id = randomUUID();
  const now = new Date().toISOString();
  const row = db
    .prepare(
      `INSERT INTO matter_external_coordinators
        (id, name, module, description, session_id, matter_id, owner_name, enabled, max_relay_rounds, default_disallowed_tools_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING *`,
    )
    .get(
      id,
      fields.name,
      fields.module,
      fields.description,
      fields.sessionId,
      fields.matterId,
      fields.ownerName,
      fields.enabled ? 1 : 0,
      fields.maxRelayRounds,
      fields.defaultDisallowedToolsJson,
      now,
      now,
    ) as ExternalCoordinatorRow;
  return mapExternalCoordinator(row);
}

export function updateExternalCoordinatorSqlite(
  db: DatabaseSync,
  id: string,
  input: UpdateExternalCoordinatorInput,
): ExternalCoordinatorEntry {
  const existing = getExternalCoordinatorSqlite(db, id);
  if (!existing) {
    throw new PierError('directory_entry_not_found', '对外应答主控名录项不存在。', 404);
  }
  const fields = normalizeDirectoryPatchFields(input, existing);
  const now = new Date().toISOString();
  const row = db
    .prepare(
      `UPDATE matter_external_coordinators
       SET name = ?, module = ?, description = ?, session_id = ?, matter_id = ?, owner_name = ?,
           enabled = ?, max_relay_rounds = ?, default_disallowed_tools_json = ?, updated_at = ?
       WHERE id = ?
       RETURNING *`,
    )
    .get(
      fields.name,
      fields.module,
      fields.description,
      fields.sessionId,
      fields.matterId,
      fields.ownerName,
      fields.enabled ? 1 : 0,
      fields.maxRelayRounds,
      fields.defaultDisallowedToolsJson,
      now,
      id,
    ) as ExternalCoordinatorRow;
  return mapExternalCoordinator(row);
}

export function deleteExternalCoordinatorSqlite(db: DatabaseSync, id: string): boolean {
  const res = db.prepare('DELETE FROM matter_external_coordinators WHERE id = ?').run(id);
  return Number(res.changes) > 0;
}

export function recordDirectoryCallSqlite(
  db: DatabaseSync,
  input: RecordDirectoryCallInput,
): DirectoryCallAudit {
  const id = randomUUID();
  const createdAt = input.createdAt ?? new Date().toISOString();
  const row = db
    .prepare(
      `INSERT INTO matter_directory_calls
        (id, directory_id, directory_name, from_session_id, target_session_id, request_id, relay_round, reply_mode, status, error_code, message_preview, request_fingerprint, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(request_id) DO NOTHING
       RETURNING *`,
    )
    .get(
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
    ) as DirectoryCallRow | undefined;
  if (row) return mapDirectoryCall(row);

  const existing = getDirectoryCallByRequestIdSqlite(db, input.requestId);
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

export function getDirectoryCallByRequestIdSqlite(
  db: DatabaseSync,
  requestId: string,
): DirectoryCallAudit | undefined {
  const row = db
    .prepare(
      `SELECT * FROM matter_directory_calls
       WHERE request_id = ?
       ORDER BY CASE WHEN status = 'sent' THEN 0 ELSE 1 END, created_at ASC, rowid ASC
       LIMIT 1`,
    )
    .get(requestId) as DirectoryCallRow | undefined;
  return row ? mapDirectoryCall(row) : undefined;
}

export function listDirectoryCallsSqlite(
  db: DatabaseSync,
  filter: ListDirectoryCallsFilter = {},
): DirectoryCallAudit[] {
  const limit = clampDirectoryCallsLimit(filter.limit);
  const rows = (
    filter.directoryId
      ? db
          .prepare(
            `SELECT * FROM matter_directory_calls
             WHERE directory_id = ?
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?`,
          )
          .all(filter.directoryId, limit)
      : db
          .prepare(
            `SELECT * FROM matter_directory_calls
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?`,
          )
          .all(limit)
  ) as DirectoryCallRow[];
  return rows.map(mapDirectoryCall);
}

export function countRecentPairSentCallsSqlite(
  db: DatabaseSync,
  sessionA: string,
  sessionB: string,
  sinceIso: string,
): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM matter_directory_calls
       WHERE status = 'sent'
         AND created_at >= ?
         AND (
           (from_session_id = ? AND target_session_id = ?)
           OR (from_session_id = ? AND target_session_id = ?)
         )`,
    )
    .get(sinceIso, sessionA, sessionB, sessionB, sessionA) as { cnt: number | string } | undefined;
  return Number(row?.cnt ?? 0);
}
