import type { CatalogChangeEntry, CatalogFullSyncReason, Session } from '@ai-pier/core';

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

export interface CatalogChangeLogPage {
  baseRevision: number;
  revision: number;
  changes: CatalogChangeEntry[];
  fullSyncRequired: boolean;
  reason?: CatalogFullSyncReason;
}

export interface PendingCatalogChange {
  op: 'upsert' | 'remove';
  sessionId: string;
  cwd: string;
  session?: Session;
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
