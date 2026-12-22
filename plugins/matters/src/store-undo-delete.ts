import type { DatabaseSync } from 'node:sqlite';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import type { PostgresMattersTables } from './store-postgres-schema.ts';

export interface AtomicUndoDeleteGuard {
  ifUnusedForSession: string;
  expectedUpdatedAt: string;
}

export type AtomicUndoDeleteReason =
  | 'not_found'
  | 'matter_modified'
  | 'has_children'
  | 'has_memory'
  | 'has_delegations'
  | 'has_grants'
  | 'has_project_roots'
  | 'has_habit_learning'
  | 'has_intakes'
  | 'has_context_packs'
  | 'has_other_members'
  | 'session_modified';

export type AtomicUndoDeleteResult =
  | { deleted: true }
  | { deleted: false; reason: AtomicUndoDeleteReason };

type UndoMatterRow = {
  id: string;
  status: string;
  context_packs_json: string | null;
  updated_at: string;
};

type UndoSessionRow = {
  session_id: string;
  work_state: string;
  summary: string | null;
  tags_json: string | null;
  indexed_at: string | null;
  receipt_json: string | null;
  handed_over_to: string | null;
};

function hasNonEmptyContextPacks(raw: string | null): boolean {
  if (!raw || !raw.trim()) return false;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Boolean(parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0);
  } catch {
    return true;
  }
}

function hasNonEmptyTags(raw: string | null): boolean {
  if (!raw || !raw.trim()) return false;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.length > 0 : true;
  } catch {
    return true;
  }
}

function evaluateMatterRow(
  row: UndoMatterRow | undefined,
  guard: AtomicUndoDeleteGuard,
): AtomicUndoDeleteReason | null {
  if (!row) return 'not_found';
  if (row.status !== 'active' || row.updated_at !== guard.expectedUpdatedAt) {
    return 'matter_modified';
  }
  if (hasNonEmptyContextPacks(row.context_packs_json)) {
    return 'has_context_packs';
  }
  return null;
}

function evaluateSessionRows(
  rows: readonly UndoSessionRow[],
  expectedSessionId: string,
): AtomicUndoDeleteReason | null {
  if (rows.length === 0) return 'session_modified';
  for (const row of rows) {
    if (row.session_id !== expectedSessionId) return 'has_other_members';
    if (
      row.work_state !== 'active' ||
      Boolean(row.summary && row.summary.trim()) ||
      hasNonEmptyTags(row.tags_json) ||
      row.indexed_at !== null ||
      row.receipt_json !== null ||
      row.handed_over_to !== null
    ) {
      return 'session_modified';
    }
  }
  return null;
}

/**
 * Atomically deletes a newly quick-promoted matter inside a single SQLite
 * `BEGIN IMMEDIATE` transaction only if the matter is still untouched and bound
 * solely to the expected pristine session. Eliminates TOCTOU races.
 */
export function deleteMatterIfUnusedSqlite(
  db: DatabaseSync,
  id: string,
  guard: AtomicUndoDeleteGuard,
): AtomicUndoDeleteResult {
  db.exec('BEGIN IMMEDIATE');
  try {
    const matterRow = db
      .prepare('SELECT id, status, context_packs_json, updated_at FROM matters WHERE id = ?')
      .get(id) as unknown as UndoMatterRow | undefined;
    const matterFailure = evaluateMatterRow(matterRow, guard);
    if (matterFailure) {
      db.exec('ROLLBACK');
      return { deleted: false, reason: matterFailure };
    }

    const checks: ReadonlyArray<readonly [string, unknown[], AtomicUndoDeleteReason]> = [
      ['SELECT 1 FROM matters WHERE parent_id = ? LIMIT 1', [id], 'has_children'],
      ['SELECT 1 FROM matter_memory WHERE matter_id = ? LIMIT 1', [id], 'has_memory'],
      ['SELECT 1 FROM matter_delegations WHERE matter_id = ? LIMIT 1', [id], 'has_delegations'],
      ['SELECT 1 FROM matter_grants WHERE matter_id = ? LIMIT 1', [id], 'has_grants'],
      ['SELECT 1 FROM matter_project_roots WHERE matter_id = ? LIMIT 1', [id], 'has_project_roots'],
      [
        'SELECT 1 FROM matter_habit_learning WHERE matter_id = ? LIMIT 1',
        [id],
        'has_habit_learning',
      ],
      [
        'SELECT 1 FROM matter_intakes WHERE (target_matter_id = ? OR created_matter_id = ?) AND undone_at IS NULL LIMIT 1',
        [id, id],
        'has_intakes',
      ],
      ['SELECT 1 FROM matter_intake_roots WHERE matter_id = ? LIMIT 1', [id], 'has_intakes'],
    ];

    for (const [sql, params, reason] of checks) {
      if (db.prepare(sql).get(...(params as string[]))) {
        db.exec('ROLLBACK');
        return { deleted: false, reason };
      }
    }

    const sessionRows = db
      .prepare(
        `SELECT session_id, work_state, summary, tags_json, indexed_at, receipt_json, handed_over_to
           FROM matter_sessions WHERE matter_id = ?`,
      )
      .all(id) as unknown as UndoSessionRow[];
    const sessionFailure = evaluateSessionRows(sessionRows, guard.ifUnusedForSession);
    if (sessionFailure) {
      db.exec('ROLLBACK');
      return { deleted: false, reason: sessionFailure };
    }

    db.prepare('DELETE FROM matters WHERE id = ?').run(id);
    db.exec('COMMIT');
    return { deleted: true };
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * PostgreSQL counterpart to `deleteMatterIfUnusedSqlite`, locking the matter
 * and its session rows with `FOR UPDATE` inside a single transaction.
 */
export async function deleteMatterIfUnusedPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  id: string,
  guard: AtomicUndoDeleteGuard,
): Promise<AtomicUndoDeleteResult> {
  return await db.transaction(async (tx) => {
    const matterRes = await tx.query<UndoMatterRow>(
      `SELECT id, status, context_packs_json, updated_at
         FROM ${tables.matters} WHERE id = $1 FOR UPDATE`,
      [id],
    );
    const matterFailure = evaluateMatterRow(matterRes.rows[0], guard);
    if (matterFailure) {
      return { deleted: false, reason: matterFailure };
    }

    const checks: ReadonlyArray<readonly [string, unknown[], AtomicUndoDeleteReason]> = [
      [`SELECT 1 FROM ${tables.matters} WHERE parent_id = $1 LIMIT 1`, [id], 'has_children'],
      [`SELECT 1 FROM ${tables.memory} WHERE matter_id = $1 LIMIT 1`, [id], 'has_memory'],
      [`SELECT 1 FROM ${tables.delegations} WHERE matter_id = $1 LIMIT 1`, [id], 'has_delegations'],
      [`SELECT 1 FROM ${tables.grants} WHERE matter_id = $1 LIMIT 1`, [id], 'has_grants'],
      [
        `SELECT 1 FROM ${tables.projectRoots} WHERE matter_id = $1 LIMIT 1`,
        [id],
        'has_project_roots',
      ],
      [
        `SELECT 1 FROM ${tables.habitLearning} WHERE matter_id = $1 LIMIT 1`,
        [id],
        'has_habit_learning',
      ],
      [
        `SELECT 1 FROM ${tables.intakes} WHERE (target_matter_id = $1 OR created_matter_id = $2) AND undone_at IS NULL LIMIT 1`,
        [id, id],
        'has_intakes',
      ],
      [`SELECT 1 FROM ${tables.intakeRoots} WHERE matter_id = $1 LIMIT 1`, [id], 'has_intakes'],
    ];

    for (const [sql, params, reason] of checks) {
      const hit = await tx.query(sql, params);
      if (hit.rows.length > 0) {
        return { deleted: false, reason };
      }
    }

    const sessionRes = await tx.query<UndoSessionRow>(
      `SELECT session_id, work_state, summary, tags_json, indexed_at, receipt_json, handed_over_to
         FROM ${tables.sessions} WHERE matter_id = $1 FOR UPDATE`,
      [id],
    );
    const sessionFailure = evaluateSessionRows(sessionRes.rows, guard.ifUnusedForSession);
    if (sessionFailure) {
      return { deleted: false, reason: sessionFailure };
    }

    await tx.query(`DELETE FROM ${tables.matters} WHERE id = $1`, [id]);
    return { deleted: true };
  });
}
