import { LRUCache } from 'lru-cache';

export interface StoredMarkRow {
  id: string;
  digest: string;
  status: string | null;
  turn_id: string | null;
}

/**
 * In-memory baseline of `marks` rows per session.
 *
 * The hot observation path re-diffs every message against the session's mark
 * rows; loading tens of thousands of rows from SQLite on every scan dominated
 * that path. The cache stores the full session map once and is kept current by
 * write-through mutations; session-wide deletes evict the entry.
 */
export class MarkBaselineCache {
  private readonly sessions = new LRUCache<string, Map<string, StoredMarkRow>>({
    max: 32,
  });

  get(sessionId: string): Map<string, StoredMarkRow> | undefined {
    return this.sessions.get(sessionId);
  }

  set(sessionId: string, marks: Map<string, StoredMarkRow>): void {
    this.sessions.set(sessionId, marks);
  }

  delete(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  deletePrefix(prefix: string): void {
    for (const sessionId of this.sessions.keys()) {
      if (sessionId.startsWith(prefix)) this.sessions.delete(sessionId);
    }
  }

  clear(): void {
    this.sessions.clear();
  }
}

/**
 * Reproduces the history-subset predicate used by the baseline SELECT:
 * `turn_id IS NULL OR turn_id IN (readTurns) OR turn_id NOT IN (coverageIds)`.
 */
export function markInHistoryScope(
  mark: StoredMarkRow,
  readTurnIds: ReadonlySet<string>,
  coverageTurnIds: ReadonlySet<string>,
): boolean {
  const turnId = mark.turn_id;
  return turnId === null || readTurnIds.has(turnId) || !coverageTurnIds.has(turnId);
}
