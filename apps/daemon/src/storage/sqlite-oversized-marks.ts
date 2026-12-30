import type { StatementSync } from 'node:sqlite';
import type { Message } from '@ai-pier/core';
import type { StoredMarkRow } from '../mark-baseline-cache.ts';

export interface OversizedMarksLoadResult {
  baseline: Map<string, StoredMarkRow>;
  /**
   * When `history` is absent on an oversized session, `baseline` only holds
   * point-looked-up rows for `messages` (to avoid loading 100k+ rows into RAM),
   * paired with `dbRowCountBefore` so removal detection stays O(|messages|)
   * whenever no rows were deleted.
   */
  fullScopeLoaded: boolean;
  dbRowCountBefore: number;
  matchedExistingCount: number;
}

const OVERSIZED_POINT_LOOKUP_MAX_MESSAGES = 2_000;

/**
 * Loads only the minimal SQL-scoped mark rows needed to diff an oversized
 * session (> `MARK_BASELINE_MAX_TOTAL_ROWS`) without pulling 100k+ rows into
 * memory on every observation.
 *
 * - With `history`: uses the `(session, turn_id)` covering index to load only
 *   `turn_id IS NULL`, `readTurnIds`, orphan turns (`turn_id NOT IN coverage`),
 *   plus point lookups for any incoming message IDs from other turns.
 * - Without `history`: uses PK point lookups `(session, id)` when the incoming
 *   window is small (`<= 2,000` messages), and falls back to a single
 *   sequential `SELECT` scan (without retaining it in LRU) for huge full
 *   snapshots so 100k full observations never regress behind sequential scans.
 */
export function loadOversizedScopedBaseline(
  stmt: (sql: string) => StatementSync,
  sessionId: string,
  messages: readonly Message[],
  readTurnIds: ReadonlySet<string> | null,
  coverageTurnIds: ReadonlySet<string> | null,
): OversizedMarksLoadResult {
  const baseline = new Map<string, StoredMarkRow>();
  const byId = stmt('SELECT id,digest,status,turn_id FROM marks WHERE session=? AND id=?');

  if (readTurnIds && coverageTurnIds) {
    const byTurn = stmt('SELECT id,digest,status,turn_id FROM marks WHERE session=? AND turn_id=?');
    const nullTurnRows = stmt(
      'SELECT id,digest,status,turn_id FROM marks WHERE session=? AND turn_id IS NULL',
    ).all(sessionId) as unknown as StoredMarkRow[];
    for (const row of nullTurnRows) baseline.set(String(row.id), row);

    const turnsToLoad = new Set<string>(readTurnIds);
    // Loose index scan over marks_session_turn(session, turn_id): seeks once per distinct turn
    // instead of scanning all 100k+ index rows cold on oversized sessions.
    const distinctTurns = stmt(
      `WITH RECURSIVE distinct_turns(turn_id) AS (
         SELECT MIN(turn_id) FROM marks WHERE session=? AND turn_id IS NOT NULL
         UNION ALL
         SELECT (SELECT MIN(turn_id) FROM marks WHERE session=? AND turn_id > distinct_turns.turn_id)
         FROM distinct_turns
         WHERE distinct_turns.turn_id IS NOT NULL
       )
       SELECT turn_id FROM distinct_turns WHERE turn_id IS NOT NULL`,
    ).all(sessionId, sessionId) as unknown as Array<{ turn_id: string }>;
    for (const row of distinctTurns) {
      const turnId = String(row.turn_id);
      if (!coverageTurnIds.has(turnId)) turnsToLoad.add(turnId);
    }
    for (const turnId of turnsToLoad) {
      const rows = byTurn.all(sessionId, turnId) as unknown as StoredMarkRow[];
      for (const row of rows) baseline.set(String(row.id), row);
    }
    for (const m of messages) {
      const id = String(m.id);
      if (baseline.has(id)) continue;
      const row = byId.get(sessionId, id) as unknown as StoredMarkRow | undefined;
      if (row) baseline.set(id, row);
    }
    return {
      baseline,
      fullScopeLoaded: true,
      dbRowCountBefore: 0,
      matchedExistingCount: 0,
    };
  }

  if (messages.length > OVERSIZED_POINT_LOOKUP_MAX_MESSAGES) {
    const allRows = stmt('SELECT id,digest,status,turn_id FROM marks WHERE session=?').all(
      sessionId,
    ) as unknown as StoredMarkRow[];
    for (const row of allRows) baseline.set(String(row.id), row);
    return {
      baseline,
      fullScopeLoaded: true,
      dbRowCountBefore: 0,
      matchedExistingCount: 0,
    };
  }

  const dbRowCountBefore = Number(
    stmt('SELECT COUNT(*) AS c FROM marks WHERE session=?').get(sessionId)?.c ?? 0,
  );
  const seen = new Set<string>();
  for (const m of messages) {
    const id = String(m.id);
    if (seen.has(id)) continue;
    seen.add(id);
    const row = byId.get(sessionId, id) as unknown as StoredMarkRow | undefined;
    if (row) baseline.set(id, row);
  }
  return {
    baseline,
    fullScopeLoaded: false,
    dbRowCountBefore,
    matchedExistingCount: baseline.size,
  };
}

/**
 * Deletes and reports removed mark rows for an oversized non-windowed session
 * only when `matchedExistingCount < dbRowCountBefore` proves at least one row
 * disappeared from the snapshot.
 */
export function removeUnconsumedOversizedMarks(
  stmt: (sql: string) => StatementSync,
  sessionId: string,
  consumedMessageIds: ReadonlySet<string>,
  onRemoved: (id: string, turnId: string | null) => void,
): number {
  const deleteMark = stmt('DELETE FROM marks WHERE session=? AND id=?');
  const rows = stmt('SELECT id, turn_id FROM marks WHERE session=?').all(
    sessionId,
  ) as unknown as Array<{
    id: string;
    turn_id: string | null;
  }>;
  let removed = 0;
  for (const row of rows) {
    const id = String(row.id);
    if (consumedMessageIds.has(id)) continue;
    onRemoved(id, row.turn_id);
    deleteMark.run(sessionId, id);
    removed += 1;
  }
  return removed;
}
