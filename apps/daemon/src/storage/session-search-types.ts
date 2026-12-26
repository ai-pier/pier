import type { SearchableMessageRow } from './session-search-text.ts';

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

export interface SessionSearchStorage {
  init?(): Promise<void>;
  getIndexedUpdatedAt(sessionId: string): Promise<string | undefined>;
  countIndexedSessions(visibleSessionIds: ReadonlySet<string>): Promise<number>;
  upsertSession(
    sessionId: string,
    sessionUpdatedAt: string,
    messages: readonly SearchableMessageRow[],
  ): Promise<boolean>;
  deleteSession(sessionId: string): Promise<void>;
  search(options: SessionSearchQueryOptions): Promise<SessionSearchQueryResult>;
  getRevision(): Promise<string>;
  close(): Promise<void>;
}

const MAX_HITS_PER_SESSION = 3;

/**
 * Diversify hits so distinct matching sessions surface first, then allow
 * up to `MAX_HITS_PER_SESSION` hits per session to fill remaining slots.
 */
export function selectBalancedSearchHits(
  rows: readonly SessionSearchHit[],
  limit: number,
): SessionSearchHit[] {
  if (limit <= 0 || rows.length === 0) return [];
  const selected: SessionSearchHit[] = [];
  const pickedKeys = new Set<string>();
  const perSession = new Map<string, number>();

  for (const row of rows) {
    if (selected.length >= limit) return selected;
    if (perSession.has(row.sessionId)) continue;
    perSession.set(row.sessionId, 1);
    pickedKeys.add(`${row.sessionId}\0${row.messageId}`);
    selected.push(row);
  }

  for (const row of rows) {
    if (selected.length >= limit) return selected;
    const key = `${row.sessionId}\0${row.messageId}`;
    if (pickedKeys.has(key)) continue;
    const count = perSession.get(row.sessionId) ?? 0;
    if (count >= MAX_HITS_PER_SESSION) continue;
    perSession.set(row.sessionId, count + 1);
    pickedKeys.add(key);
    selected.push(row);
  }

  return selected;
}
