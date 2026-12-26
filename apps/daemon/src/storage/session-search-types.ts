import type { SearchableMessageRow } from './session-search-text.ts';

export const SESSION_SEARCH_DEFAULT_LIMIT = 20;
export const SESSION_SEARCH_MAX_LIMIT = 50;

export interface SessionSearchHit {
  sessionId: string;
  messageId: string;
  role: 'user' | 'assistant';
  createdAt: string;
  content: string;
}

export interface SessionSearchQueryOptions {
  query: string;
  visibleSessionIds: ReadonlySet<string>;
  limit: number;
}

export interface SessionSearchQueryResult {
  hits: SessionSearchHit[];
  revision: string;
}

export type SessionSearchCheckpointMode = 'passive' | 'truncate';

export type SessionSearchCoverage = 'full' | 'tail';

export type SessionSearchUpsertOutcome = 'applied' | 'noop' | 'rejected';

export interface IndexedSessionMeta {
  sessionUpdatedAt: string;
  sessionUpdatedAtMs: number;
  indexVersion: number;
  coverage: SessionSearchCoverage;
  contentFingerprint: string;
}

export interface SessionSearchUpsertOptions {
  /**
   * When upserting a windowed tail snapshot (`detail.history?.before` is set),
   * retain up to this many earliest existing `role = 'user'` messages already stored
   * for the session so sliding windows never evict opening prompts.
   */
  preserveHeadUserCount?: number;
  /** Hard per-session row cap when combining preserved head rows with incoming tail rows. */
  maxMessagesPerSession?: number;
  /** Snapshot coverage scope: `'full'` (complete session) or `'tail'` (windowed recent slice). */
  coverage?: SessionSearchCoverage;
  /**
   * Persisted `index_version` observed before reading this snapshot.
   * Storage rejects writes when current `index_version !== expectedIndexVersion`
   * unless `sessionUpdatedAtMs` is strictly newer than the persisted timestamp.
   */
  expectedIndexVersion?: number;
}

export interface SessionSearchStorage {
  init?(): Promise<void>;
  getIndexedUpdatedAt(sessionId: string): Promise<string | undefined>;
  getAllIndexedUpdatedAt(): Promise<Map<string, string>>;
  getIndexedSessionMeta?(sessionId: string): Promise<IndexedSessionMeta | undefined>;
  getAllIndexedMeta?(): Promise<Map<string, IndexedSessionMeta>>;
  countIndexedSessions(visibleSessionIds: ReadonlySet<string>): Promise<number>;
  upsertSession(
    sessionId: string,
    sessionUpdatedAt: string,
    messages: readonly SearchableMessageRow[],
    options?: SessionSearchUpsertOptions,
  ): Promise<boolean>;
  /**
   * Like `upsertSession`, but distinguishes an idempotent `'noop'` (storage already matches)
   * from a version/staleness `'rejected'` write so callers never poison local fingerprint caches.
   */
  upsertSessionWithOutcome?(
    sessionId: string,
    sessionUpdatedAt: string,
    messages: readonly SearchableMessageRow[],
    options?: SessionSearchUpsertOptions,
  ): Promise<SessionSearchUpsertOutcome>;
  deleteSession(sessionId: string): Promise<void>;
  search(options: SessionSearchQueryOptions): Promise<SessionSearchQueryResult>;
  getRevision(): Promise<string>;
  checkpoint?(mode?: SessionSearchCheckpointMode): Promise<void>;
  optimize?(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Deduplicate hits by `sessionId` (1 representative newest match per session)
 * and enforce the hard result cap with immediate early-stop.
 */
export function selectBalancedSearchHits(
  rows: readonly SessionSearchHit[],
  limit: number,
): SessionSearchHit[] {
  const cappedLimit = Math.min(SESSION_SEARCH_MAX_LIMIT, Math.max(0, Math.trunc(limit)));
  if (cappedLimit <= 0 || rows.length === 0) return [];
  const selected: SessionSearchHit[] = [];
  const seenSessions = new Set<string>();

  for (const row of rows) {
    if (seenSessions.has(row.sessionId)) continue;
    seenSessions.add(row.sessionId);
    selected.push(row);
    if (selected.length >= cappedLimit) break;
  }

  return selected;
}
