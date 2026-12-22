import type { DatabaseSync } from 'node:sqlite';
import { PierError } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import type { PostgresMattersTables } from './store-postgres-schema.ts';
import type {
  HabitLearningRow,
  MatterHabitLearningRecord,
  MatterHabitLearningStatus,
} from './store-types.ts';

function mapHabitLearning(row: HabitLearningRow): MatterHabitLearningRecord {
  return {
    matterId: row.matter_id,
    operationId: row.operation_id,
    ...(row.session_id && { sessionId: row.session_id }),
    status: row.status as MatterHabitLearningStatus,
    ...(row.error_message && { errorMessage: row.error_message }),
    startedAt: row.started_at,
    updatedAt: row.updated_at,
  };
}

function isStaleStarting(startedAt: string, nowIso: string, staleStartingMs: number): boolean {
  const startedMs = Date.parse(startedAt);
  const nowMs = Date.parse(nowIso);
  if (Number.isNaN(startedMs) || Number.isNaN(nowMs)) return false;
  return nowMs - startedMs >= staleStartingMs;
}

// ---------------------------------------------------------------------------
// SQLite habit-learning durable state
// ---------------------------------------------------------------------------

export function getHabitLearningSqlite(
  db: DatabaseSync,
  matterId: string,
): MatterHabitLearningRecord | undefined {
  const row = db
    .prepare('SELECT * FROM matter_habit_learning WHERE matter_id = ?')
    .get(matterId) as HabitLearningRow | undefined;
  return row ? mapHabitLearning(row) : undefined;
}

export function findHabitLearningBySessionSqlite(
  db: DatabaseSync,
  sessionId: string,
): MatterHabitLearningRecord | undefined {
  const row = db
    .prepare('SELECT * FROM matter_habit_learning WHERE session_id = ? LIMIT 1')
    .get(sessionId) as HabitLearningRow | undefined;
  return row ? mapHabitLearning(row) : undefined;
}

export function claimHabitLearningSqlite(
  db: DatabaseSync,
  matterId: string,
  input: { operationId: string; nowIso: string; staleStartingMs: number },
):
  | { acquired: true; record: MatterHabitLearningRecord }
  | { acquired: false; existing: MatterHabitLearningRecord } {
  db.exec('BEGIN IMMEDIATE');
  try {
    const existing = db
      .prepare('SELECT * FROM matter_habit_learning WHERE matter_id = ?')
      .get(matterId) as HabitLearningRow | undefined;
    if (!existing) {
      const inserted = db
        .prepare(
          `INSERT INTO matter_habit_learning(matter_id, operation_id, session_id, status, error_message, started_at, updated_at)
           VALUES(?, ?, NULL, 'starting', NULL, ?, ?)
           RETURNING *`,
        )
        .get(matterId, input.operationId, input.nowIso, input.nowIso) as HabitLearningRow;
      db.exec('COMMIT');
      return { acquired: true, record: mapHabitLearning(inserted) };
    }

    const canTakeover =
      existing.status === 'completed' ||
      existing.status === 'failed' ||
      (existing.status === 'starting' &&
        isStaleStarting(existing.started_at, input.nowIso, input.staleStartingMs));
    if (!canTakeover) {
      db.exec('COMMIT');
      return { acquired: false, existing: mapHabitLearning(existing) };
    }

    const updated = db
      .prepare(
        `UPDATE matter_habit_learning
         SET operation_id = ?, session_id = NULL, status = 'starting', error_message = NULL,
             started_at = ?, updated_at = ?
         WHERE matter_id = ? AND operation_id = ?
         RETURNING *`,
      )
      .get(input.operationId, input.nowIso, input.nowIso, matterId, existing.operation_id) as
      | HabitLearningRow
      | undefined;
    db.exec('COMMIT');
    if (updated) return { acquired: true, record: mapHabitLearning(updated) };
    return { acquired: false, existing: mapHabitLearning(existing) };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function markHabitLearningRunningSqlite(
  db: DatabaseSync,
  matterId: string,
  operationId: string,
  sessionId: string,
  nowIso: string,
): boolean {
  const res = db
    .prepare(
      `UPDATE matter_habit_learning
       SET session_id = ?, status = 'running', error_message = NULL, updated_at = ?
       WHERE matter_id = ? AND operation_id = ? AND status = 'starting'`,
    )
    .run(sessionId, nowIso, matterId, operationId);
  return Number(res.changes) > 0;
}

export function settleHabitLearningSqlite(
  db: DatabaseSync,
  matterId: string,
  operationId: string,
  status: 'completed' | 'failed',
  nowIso: string,
  errorMessage?: string,
  expectedStatus?: 'starting' | 'running',
): boolean {
  const res = expectedStatus
    ? db
        .prepare(
          `UPDATE matter_habit_learning
           SET status = ?, error_message = ?, updated_at = ?
           WHERE matter_id = ? AND operation_id = ? AND status = ?`,
        )
        .run(
          status,
          errorMessage?.slice(0, 500) ?? null,
          nowIso,
          matterId,
          operationId,
          expectedStatus,
        )
    : db
        .prepare(
          `UPDATE matter_habit_learning
           SET status = ?, error_message = ?, updated_at = ?
           WHERE matter_id = ? AND operation_id = ?`,
        )
        .run(status, errorMessage?.slice(0, 500) ?? null, nowIso, matterId, operationId);
  return Number(res.changes) > 0;
}

// ---------------------------------------------------------------------------
// PostgreSQL habit-learning durable state (symmetric with SQLite)
// ---------------------------------------------------------------------------

export async function getHabitLearningPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  matterId: string,
): Promise<MatterHabitLearningRecord | undefined> {
  const res = await db.query<HabitLearningRow>(
    `SELECT * FROM ${tables.habitLearning} WHERE matter_id = $1`,
    [matterId],
  );
  return res.rows[0] ? mapHabitLearning(res.rows[0]) : undefined;
}

export async function findHabitLearningBySessionPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  sessionId: string,
): Promise<MatterHabitLearningRecord | undefined> {
  const res = await db.query<HabitLearningRow>(
    `SELECT * FROM ${tables.habitLearning} WHERE session_id = $1 LIMIT 1`,
    [sessionId],
  );
  return res.rows[0] ? mapHabitLearning(res.rows[0]) : undefined;
}

export async function claimHabitLearningPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  matterId: string,
  input: { operationId: string; nowIso: string; staleStartingMs: number },
): Promise<
  | { acquired: true; record: MatterHabitLearningRecord }
  | { acquired: false; existing: MatterHabitLearningRecord }
> {
  return db.transaction(async (tx) => {
    const inserted = await tx.query<HabitLearningRow>(
      `INSERT INTO ${tables.habitLearning}
         (matter_id, operation_id, session_id, status, error_message, started_at, updated_at)
       VALUES ($1, $2, NULL, 'starting', NULL, $3, $4)
       ON CONFLICT (matter_id) DO NOTHING
       RETURNING *`,
      [matterId, input.operationId, input.nowIso, input.nowIso],
    );
    if (inserted.rows[0]) {
      return { acquired: true, record: mapHabitLearning(inserted.rows[0]) };
    }

    const curRes = await tx.query<HabitLearningRow>(
      `SELECT * FROM ${tables.habitLearning} WHERE matter_id = $1 FOR UPDATE`,
      [matterId],
    );
    const existing = curRes.rows[0];
    if (!existing) {
      throw new PierError('matter_not_found', '无法锁定习惯学习记录。', 500);
    }

    const canTakeover =
      existing.status === 'completed' ||
      existing.status === 'failed' ||
      (existing.status === 'starting' &&
        isStaleStarting(existing.started_at, input.nowIso, input.staleStartingMs));
    if (!canTakeover) {
      return { acquired: false, existing: mapHabitLearning(existing) };
    }

    const updated = await tx.query<HabitLearningRow>(
      `UPDATE ${tables.habitLearning}
          SET operation_id = $1, session_id = NULL, status = 'starting', error_message = NULL,
              started_at = $2, updated_at = $3
        WHERE matter_id = $4 AND operation_id = $5
       RETURNING *`,
      [input.operationId, input.nowIso, input.nowIso, matterId, existing.operation_id],
    );
    if (updated.rows[0]) {
      return { acquired: true, record: mapHabitLearning(updated.rows[0]) };
    }
    return { acquired: false, existing: mapHabitLearning(existing) };
  });
}

export async function markHabitLearningRunningPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  matterId: string,
  operationId: string,
  sessionId: string,
  nowIso: string,
): Promise<boolean> {
  const res = await db.query(
    `UPDATE ${tables.habitLearning}
        SET session_id = $1, status = 'running', error_message = NULL, updated_at = $2
      WHERE matter_id = $3 AND operation_id = $4 AND status = 'starting'`,
    [sessionId, nowIso, matterId, operationId],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function settleHabitLearningPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  matterId: string,
  operationId: string,
  status: 'completed' | 'failed',
  nowIso: string,
  errorMessage?: string,
  expectedStatus?: 'starting' | 'running',
): Promise<boolean> {
  const res = expectedStatus
    ? await db.query(
        `UPDATE ${tables.habitLearning}
            SET status = $1, error_message = $2, updated_at = $3
          WHERE matter_id = $4 AND operation_id = $5 AND status = $6`,
        [
          status,
          errorMessage?.slice(0, 500) ?? null,
          nowIso,
          matterId,
          operationId,
          expectedStatus,
        ],
      )
    : await db.query(
        `UPDATE ${tables.habitLearning}
            SET status = $1, error_message = $2, updated_at = $3
          WHERE matter_id = $4 AND operation_id = $5`,
        [status, errorMessage?.slice(0, 500) ?? null, nowIso, matterId, operationId],
      );
  return (res.rowCount ?? 0) > 0;
}
