import type { StatementSync } from 'node:sqlite';
import type { Detail, HistoryObservation, Message } from '@ai-pier/core';
import type { StoredMarkRow } from '../../mark-baseline-cache.ts';
import { validateHistoryCoverage } from '../event-logic.ts';
import type { ObservationWork } from '../event-types.ts';
import type { SqlExecutor } from '../types.ts';

export interface ResolvedMarkDiffWindow {
  /** True when `detail.history?.before` proves the payload is a truncated tail window. */
  truncatedWindow: boolean;
  /** Turn IDs actually observed in this payload. */
  readTurnIds: ReadonlySet<string> | null;
  /** Authoritative full-session turn inventory; null when truncated or absent. */
  fullCoverageTurnIds: ReadonlySet<string> | null;
  /** Turn IDs whose unconsumed marks may be removed (never historical turns outside a truncated window). */
  removableTurnIds: ReadonlySet<string> | null;
  /** True when removals can safely inspect all unconsumed marks in the session. */
  allowUnscopedRemovals: boolean;
}

/**
 * Computes exact, truncation-safe diff scope for `marks` across both SQLite and PostgreSQL.
 *
 * Guarantees:
 * - A truncated tail snapshot (`detail.history?.before` set) NEVER deletes or emits
 *   `message.removed` for historical turns outside the observed window.
 * - An incremental `HistoryObservation` with `readTurns` only diffs the read turns
 *   (and explicitly removed turns absent from the authoritative full turn inventory).
 */
export function resolveMarkDiffWindow(
  detail: Pick<Detail, 'messages' | 'turns' | 'history'>,
  history?: HistoryObservation,
  work?: ObservationWork,
): ResolvedMarkDiffWindow {
  const truncatedWindow = Boolean(detail.history?.before);
  if (history) {
    const ids = validateHistoryCoverage(detail.messages, history, work);
    const readTurnIds = new Set(history.readTurns.map((id) => String(id)));
    if (truncatedWindow) {
      return {
        truncatedWindow: true,
        readTurnIds,
        fullCoverageTurnIds: null,
        removableTurnIds: new Set(),
        allowUnscopedRemovals: false,
      };
    }
    return {
      truncatedWindow: false,
      readTurnIds,
      fullCoverageTurnIds: new Set(ids.map((id) => String(id))),
      removableTurnIds: readTurnIds,
      allowUnscopedRemovals: false,
    };
  }

  if (truncatedWindow) {
    const windowTurns = new Set<string>();
    for (const turn of detail.turns ?? []) {
      if (turn.id) windowTurns.add(String(turn.id));
    }
    for (const msg of detail.messages) {
      if (msg.turnId) windowTurns.add(String(msg.turnId));
    }
    return {
      truncatedWindow: true,
      readTurnIds: windowTurns,
      fullCoverageTurnIds: null,
      removableTurnIds: new Set(),
      allowUnscopedRemovals: false,
    };
  }

  return {
    truncatedWindow: false,
    readTurnIds: null,
    fullCoverageTurnIds: null,
    removableTurnIds: null,
    allowUnscopedRemovals: true,
  };
}

export function isMarkRemovableInWindow(
  row: Pick<StoredMarkRow, 'turn_id'>,
  scope: ResolvedMarkDiffWindow,
): boolean {
  if (scope.allowUnscopedRemovals) return true;
  if (scope.truncatedWindow) {
    if (row.turn_id === null) return false;
    return scope.removableTurnIds?.has(row.turn_id) ?? false;
  }
  const turnId = row.turn_id;
  if (turnId === null) return true;
  if (scope.readTurnIds?.has(turnId)) return true;
  if (scope.fullCoverageTurnIds && !scope.fullCoverageTurnIds.has(turnId)) return true;
  return false;
}

/**
 * Returns true when a stored mark row may serve as the prior baseline `before` for
 * an incoming message in `detail.messages`. Truncated tail windows still compare
 * against loaded window marks so unchanged messages do not re-emit events or rewrite
 * `marks`, while `isMarkRemovableInWindow` stays strict for unconsumed deletions.
 */
export function isMarkBaselineVisibleInWindow(
  row: Pick<StoredMarkRow, 'turn_id'>,
  scope: ResolvedMarkDiffWindow,
): boolean {
  return scope.truncatedWindow || isMarkRemovableInWindow(row, scope);
}

/**
 * Loads only the marks belonging to `readTurnIds` (plus PK point lookups for incoming
 * message IDs) via the `(session, turn_id, id)` index for truncated-window observations.
 */
export function loadSqliteTruncatedWindowMarks(
  stmt: (sql: string) => StatementSync,
  sessionId: string,
  messages: readonly Message[],
  windowTurnIds: ReadonlySet<string>,
): Map<string, StoredMarkRow> {
  const baseline = new Map<string, StoredMarkRow>();
  const byTurn = stmt(
    'SELECT id,digest,status,turn_id FROM marks WHERE session=? AND turn_id=? ORDER BY id',
  );
  const byId = stmt('SELECT id,digest,status,turn_id FROM marks WHERE session=? AND id=?');
  for (const turnId of windowTurnIds) {
    const rows = byTurn.all(sessionId, turnId) as unknown as StoredMarkRow[];
    for (const row of rows) baseline.set(String(row.id), row);
  }
  for (const m of messages) {
    const id = String(m.id);
    if (baseline.has(id)) continue;
    const row = byId.get(sessionId, id) as unknown as StoredMarkRow | undefined;
    if (row) baseline.set(id, row);
  }
  return baseline;
}

type PgMarkRow = {
  id: string;
  digest: string;
  status: string | null;
  turn_id: string | null;
};

/**
 * PostgreSQL counterpart of {@link loadSqliteTruncatedWindowMarks} using the
 * `(session, turn_id, id)` index so truncated windows never pull the full session.
 */
export async function loadPostgresScopedMarks(
  tx: SqlExecutor,
  marksTable: string,
  sessionId: string,
  messages: readonly Message[],
  scope: ResolvedMarkDiffWindow,
): Promise<StoredMarkRow[]> {
  if (scope.allowUnscopedRemovals) {
    const res = await tx.query<PgMarkRow>(
      `SELECT id, digest, status, turn_id FROM ${marksTable} WHERE session = $1`,
      [sessionId],
    );
    return [...res.rows];
  }

  if (scope.truncatedWindow) {
    const turnIds = [...(scope.readTurnIds ?? [])];
    const messageIds = [...new Set(messages.map((m) => String(m.id)))];
    if (turnIds.length === 0 && messageIds.length === 0) return [];
    const res = await tx.query<PgMarkRow>(
      `SELECT id, digest, status, turn_id
         FROM ${marksTable}
        WHERE session = $1
          AND (
            (CARDINALITY($2::text[]) > 0 AND turn_id = ANY($2::text[]))
            OR (CARDINALITY($3::text[]) > 0 AND id = ANY($3::text[]))
          )`,
      [sessionId, turnIds, messageIds],
    );
    return [...res.rows];
  }

  const readTurns = [...(scope.readTurnIds ?? [])];
  const coverageTurns = [...(scope.fullCoverageTurnIds ?? [])];
  const res = await tx.query<PgMarkRow>(
    `SELECT id, digest, status, turn_id
       FROM ${marksTable}
      WHERE session = $1
        AND (
          turn_id IS NULL
          OR turn_id = ANY($2::text[])
          OR NOT (turn_id = ANY($3::text[]))
        )`,
    [sessionId, readTurns, coverageTurns],
  );
  return [...res.rows];
}
