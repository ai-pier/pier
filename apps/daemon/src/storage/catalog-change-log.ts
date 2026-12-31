import type { CatalogChangeEntry, CatalogFullSyncReason, Session } from '@ai-pier/core';
import type { SourceStatusChangePayload } from './observation/source-health.ts';

export const DEFAULT_CATALOG_LOG_MAX_ROWS = 10_000;
export const DEFAULT_CATALOG_LOG_MAX_BYTES = 16 * 1024 * 1024;
export const DEFAULT_CATALOG_LOG_TTL_MS = 30 * 60 * 1000;

export interface CatalogChangeLogLimits {
  maxRows: number;
  maxBytes: number;
  ttlMs: number;
}

export const DEFAULT_CATALOG_CHANGE_LOG_LIMITS: CatalogChangeLogLimits = {
  maxRows: DEFAULT_CATALOG_LOG_MAX_ROWS,
  maxBytes: DEFAULT_CATALOG_LOG_MAX_BYTES,
  ttlMs: DEFAULT_CATALOG_LOG_TTL_MS,
};

export interface CatalogSourceStatusChange {
  revision: number;
  op: 'source.status';
  sourceKey: string;
  status: SourceStatusChangePayload;
  recordedAt: string;
}

export interface CatalogChangeLogPage {
  baseRevision: number;
  revision: number;
  changes: CatalogChangeEntry[];
  sourceStatuses?: CatalogSourceStatusChange[];
  fullSyncRequired: boolean;
  reason?: CatalogFullSyncReason;
}

export interface CatalogChangeReadOptions {
  /**
   * When true (v2 readers), `source.status` rows are returned in `sourceStatuses`
   * instead of forcing a full snapshot sync for v1 clients.
   */
  includeSourceStatus?: boolean;
}

export type CatalogFloorAdvanceReason =
  | 'revoked_invisible'
  | 'degraded_upsert'
  | 'issues_mutated'
  | 'notify_directory_change'
  | 'device_directory_changed'
  | 'device_force'
  | 'align_source_agents'
  | 'unspecified';

export interface PendingCatalogChange {
  op: 'upsert' | 'remove' | 'source.status';
  sessionId: string;
  cwd: string;
  session?: Session;
  sourceStatus?: SourceStatusChangePayload;
}

/**
 * Collapse multiple changes for the same `sessionId` within a revision window so each
 * session is emitted at most once with its latest state and highest revision.
 */
export function collapseCatalogChanges(
  entries: readonly CatalogChangeEntry[],
): CatalogChangeEntry[] {
  if (entries.length <= 1) return [...entries];
  const latestBySession = new Map<string, CatalogChangeEntry>();
  for (const entry of entries) {
    latestBySession.delete(entry.sessionId);
    latestBySession.set(entry.sessionId, entry);
  }
  return [...latestBySession.values()];
}

export function estimateCatalogChangeBytes(entry: CatalogChangeEntry): number {
  if (entry.op === 'remove') {
    return 96 + entry.sessionId.length * 2;
  }
  return Buffer.byteLength(JSON.stringify(entry.session), 'utf8') + 96;
}
