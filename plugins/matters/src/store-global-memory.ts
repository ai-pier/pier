import { PierError } from '@ai-pier/core';
import {
  cleanGlobalMemoryAudience,
  cleanGlobalMemoryKey,
  deriveGlobalMemorySummary,
  globalMemoryLimits,
  type GlobalMemoryAudience,
  type GlobalMemoryEntry,
  type GlobalMemorySyncState,
  type UpsertGlobalMemoryInput,
} from './global-memory-model.ts';

export type GlobalMemoryRow = {
  id: string;
  key: string;
  title: string;
  summary: string;
  content: string;
  audience: string;
  revision: number | string;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
};

export type GlobalMemorySyncRow = {
  session_id: string;
  seen_revision: number | string;
  last_request_id: string | null;
  last_previous_revision: number | string | null;
  updated_at: string;
};

export interface NormalizedGlobalMemoryUpsert {
  key: string;
  title: string;
  summary: string;
  content: string;
  audience: GlobalMemoryAudience;
  updatedBy: string | null;
}

function cleanRequired(value: string, label: string, maxChars: number): string {
  const trimmed = value.trim();
  if (!trimmed) throw new PierError('invalid_request', `${label}不能为空。`, 400);
  if (trimmed.length > maxChars) {
    throw new PierError('invalid_request', `${label}长度不能超过 ${maxChars} 字。`, 400);
  }
  return trimmed;
}

export function normalizeGlobalMemoryUpsert(
  input: UpsertGlobalMemoryInput,
): NormalizedGlobalMemoryUpsert {
  const key = cleanGlobalMemoryKey(input.key);
  const title = cleanRequired(input.title, '全局记忆标题', globalMemoryLimits.titleChars);
  const content = cleanRequired(input.content, '全局记忆内容', globalMemoryLimits.contentChars);
  const summary = deriveGlobalMemorySummary(input.summary, content);
  const audience = cleanGlobalMemoryAudience(input.audience, 'coordinators');
  const rawUpdatedBy = input.updatedBy?.trim() ?? '';
  if (rawUpdatedBy.length > globalMemoryLimits.updatedByChars) {
    throw new PierError(
      'invalid_request',
      `更新者标识长度不能超过 ${globalMemoryLimits.updatedByChars} 字。`,
      400,
    );
  }
  return {
    key,
    title,
    summary,
    content,
    audience,
    updatedBy: rawUpdatedBy || null,
  };
}

export function mapGlobalMemoryRow(row: GlobalMemoryRow): GlobalMemoryEntry {
  const audience: GlobalMemoryAudience =
    row.audience === 'collaborators' ? 'collaborators' : 'coordinators';
  return {
    id: row.id,
    key: row.key,
    title: row.title,
    summary: row.summary,
    content: row.content,
    audience,
    revision: Number(row.revision),
    ...(row.updated_by ? { updatedBy: row.updated_by } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.deleted_at ? { deletedAt: row.deleted_at } : {}),
  };
}

export function mapGlobalMemorySyncRow(row: GlobalMemorySyncRow): GlobalMemorySyncState {
  return {
    sessionId: row.session_id,
    seenRevision: Number(row.seen_revision),
    ...(row.last_request_id ? { lastRequestId: row.last_request_id } : {}),
    ...(row.last_previous_revision !== null && row.last_previous_revision !== undefined
      ? { lastPreviousRevision: Number(row.last_previous_revision) }
      : {}),
    updatedAt: row.updated_at,
  };
}

export {
  countActiveGlobalMemoriesSqlite,
  deleteGlobalMemorySqlite,
  ensureGlobalMemoryTablesSqlite,
  getGlobalMemoryRevisionSqlite,
  getGlobalMemorySqlite,
  getSessionGlobalMemorySyncSqlite,
  listGlobalMemoriesSqlite,
  listGlobalMemoryChangesSinceSqlite,
  listSessionGlobalMemorySyncSqlite,
  markSessionGlobalMemorySeenSqlite,
  upsertGlobalMemorySqlite,
} from './store-global-memory-sqlite.ts';
export {
  countActiveGlobalMemoriesPostgres,
  deleteGlobalMemoryPostgres,
  getGlobalMemoryPostgres,
  getGlobalMemoryRevisionPostgres,
  getSessionGlobalMemorySyncPostgres,
  listGlobalMemoriesPostgres,
  listGlobalMemoryChangesSincePostgres,
  listSessionGlobalMemorySyncPostgres,
  markSessionGlobalMemorySeenPostgres,
  migrateGlobalMemoryPostgresV15,
  upsertGlobalMemoryPostgres,
} from './store-global-memory-postgres.ts';
