import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { PierError } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import {
  defaultMatterContextMode,
  matterContextModes,
  matterSessionRoles,
  type AssignMatterSessionInput,
  type CreateMatterInput,
  type Matter,
  type MatterSessionBinding,
} from './model.ts';
import { prepareCreateMatterValues } from './store-context-packs.ts';
import { cleanRequired, mapBinding, mapMatter } from './store-logic.ts';
import type { PostgresMattersTables } from './store-postgres-schema.ts';
import type {
  AtomicAssignSessionResult,
  BindingRow,
  HabitLearningRow,
  MatterHabitLearningRecord,
  MatterHabitLearningStatus,
  MatterRow,
  SourceGroupScope,
} from './store-types.ts';

function normalizeScopeField(value: string | null | undefined): string {
  return value?.trim() || '';
}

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

function isUniqueConstraintError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = 'code' in error ? String((error as { code?: unknown }).code) : '';
  const message = 'message' in error ? String((error as { message?: unknown }).message) : '';
  return (
    code === '23505' ||
    code === 'SQLITE_CONSTRAINT_UNIQUE' ||
    /UNIQUE constraint failed|duplicate key value violates unique constraint/i.test(message)
  );
}

// ---------------------------------------------------------------------------
// SQLite atomic operations
// ---------------------------------------------------------------------------

export function findMatterBySourceGroupSqlite(
  db: DatabaseSync,
  sourceGroupKey: string,
  scope?: SourceGroupScope,
): Matter | undefined {
  const key = sourceGroupKey.trim();
  if (!key) return undefined;
  const owner = normalizeScopeField(scope?.ownerId);
  const scopeKey = normalizeScopeField(scope?.scopeKey);
  const row = db
    .prepare(
      `SELECT * FROM matters
       WHERE COALESCE(owner_id, '') = ?
         AND COALESCE(scope_key, '') = ?
         AND source_group_key = ?
       LIMIT 1`,
    )
    .get(owner, scopeKey, key) as MatterRow | undefined;
  return row ? mapMatter(row) : undefined;
}

export function findOrCreateMatterBySourceGroupSqlite(
  db: DatabaseSync,
  input: CreateMatterInput & { sourceGroupKey: string },
): { matter: Matter; created: boolean } {
  const v = prepareCreateMatterValues(input);
  if (!v.sourceGroupKey) {
    throw new PierError('invalid_request', '来源分组标识不能为空。', 400);
  }
  const owner = normalizeScopeField(v.ownerId);
  const scopeKey = normalizeScopeField(v.scopeKey);
  db.exec('BEGIN IMMEDIATE');
  try {
    const existing = db
      .prepare(
        `SELECT * FROM matters
         WHERE COALESCE(owner_id, '') = ?
           AND COALESCE(scope_key, '') = ?
           AND source_group_key = ?
         LIMIT 1`,
      )
      .get(owner, scopeKey, v.sourceGroupKey) as MatterRow | undefined;
    if (existing) {
      db.exec('COMMIT');
      return { matter: mapMatter(existing), created: false };
    }
    const id = randomUUID();
    const now = new Date().toISOString();
    try {
      db.prepare(
        `INSERT INTO matters(
           id, parent_id, title, summary, status, owner_id, scope_key, source_group_key,
           default_max_auto_rounds, auto_wake_supervisors, default_permission_mode,
           callback_batch_window_ms, context_packs_json, created_at, updated_at
         ) VALUES(?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        v.parentId,
        v.title,
        v.summary,
        v.ownerId,
        v.scopeKey,
        v.sourceGroupKey,
        v.defaultMaxAutoRounds,
        v.autoWakeSupervisors ? 1 : 0,
        v.defaultPermissionMode,
        v.callbackBatchWindowMs,
        v.contextPacksJson,
        now,
        now,
      );
      const inserted = db.prepare('SELECT * FROM matters WHERE id = ?').get(id) as MatterRow;
      db.exec('COMMIT');
      return { matter: mapMatter(inserted), created: true };
    } catch (error) {
      if (!isUniqueConstraintError(error)) throw error;
      const raced = db
        .prepare(
          `SELECT * FROM matters
           WHERE COALESCE(owner_id, '') = ?
             AND COALESCE(scope_key, '') = ?
             AND source_group_key = ?
           LIMIT 1`,
        )
        .get(owner, scopeKey, v.sourceGroupKey) as MatterRow | undefined;
      if (!raced) throw error;
      db.exec('COMMIT');
      return { matter: mapMatter(raced), created: false };
    }
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function assignSessionIfEligibleSqlite(
  db: DatabaseSync,
  matterId: string,
  input: AssignMatterSessionInput & { reassign?: boolean; expectedPreviousMatterId?: string },
): AtomicAssignSessionResult {
  const sessionId = cleanRequired(input.sessionId, '会话 ID', 200);
  const role = input.role ?? 'member';
  const contextMode = input.contextMode ?? defaultMatterContextMode(role);
  if (!matterSessionRoles.includes(role)) {
    throw new PierError('invalid_request', '会话角色无效。', 400);
  }
  if (!matterContextModes.includes(contextMode)) {
    throw new PierError('invalid_request', '上下文协作模式无效。', 400);
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    const matterRow = db.prepare('SELECT id FROM matters WHERE id = ?').get(matterId);
    if (!matterRow) {
      throw new PierError('matter_not_found', '未找到指定的事项分组。', 404);
    }
    const now = new Date().toISOString();

    if (input.reassign && input.expectedPreviousMatterId) {
      const updated = db
        .prepare(
          `UPDATE matter_sessions
           SET matter_id = ?, role = ?, context_mode = ?, handed_over_to = NULL, updated_at = ?
           WHERE session_id = ? AND matter_id = ?
           RETURNING *`,
        )
        .get(matterId, role, contextMode, now, sessionId, input.expectedPreviousMatterId) as
        | BindingRow
        | undefined;
      if (updated) {
        db.exec('COMMIT');
        return { status: 'assigned', binding: mapBinding(updated), currentMatterId: matterId };
      }
    }

    // For reassign=false, or reassign=true when session was unbound at check time (or released in the meantime):
    const inserted = db
      .prepare(
        `INSERT INTO matter_sessions(session_id, matter_id, role, context_mode, joined_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO NOTHING
         RETURNING *`,
      )
      .get(sessionId, matterId, role, contextMode, now, now) as BindingRow | undefined;
    if (inserted) {
      db.exec('COMMIT');
      return { status: 'assigned', binding: mapBinding(inserted), currentMatterId: matterId };
    }

    const current = db
      .prepare('SELECT * FROM matter_sessions WHERE session_id = ?')
      .get(sessionId) as BindingRow | undefined;
    db.exec('COMMIT');
    if (current && current.matter_id === matterId) {
      return {
        status: 'already_in_target',
        binding: mapBinding(current),
        currentMatterId: current.matter_id,
      };
    }
    return { status: 'skipped_conflict', ...(current && { currentMatterId: current.matter_id }) };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function getHabitLearningSqlite(
  db: DatabaseSync,
  matterId: string,
): MatterHabitLearningRecord | undefined {
  const row = db
    .prepare('SELECT * FROM matter_habit_learning WHERE matter_id = ?')
    .get(matterId) as HabitLearningRow | undefined;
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
): MatterHabitLearningRecord | undefined {
  const row = db
    .prepare(
      `UPDATE matter_habit_learning
       SET session_id = ?, status = 'running', error_message = NULL, updated_at = ?
       WHERE matter_id = ? AND operation_id = ?
       RETURNING *`,
    )
    .get(sessionId, nowIso, matterId, operationId) as HabitLearningRow | undefined;
  return row ? mapHabitLearning(row) : undefined;
}

export function settleHabitLearningSqlite(
  db: DatabaseSync,
  matterId: string,
  operationId: string,
  status: 'completed' | 'failed',
  nowIso: string,
  errorMessage?: string,
): boolean {
  const res = db
    .prepare(
      `UPDATE matter_habit_learning
       SET status = ?, error_message = ?, updated_at = ?
       WHERE matter_id = ? AND operation_id = ?`,
    )
    .run(status, errorMessage?.slice(0, 500) ?? null, nowIso, matterId, operationId);
  return Number(res.changes) > 0;
}

// ---------------------------------------------------------------------------
// PostgreSQL atomic operations (symmetric with SQLite)
// ---------------------------------------------------------------------------

export async function findMatterBySourceGroupPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  sourceGroupKey: string,
  scope?: SourceGroupScope,
): Promise<Matter | undefined> {
  const key = sourceGroupKey.trim();
  if (!key) return undefined;
  const owner = normalizeScopeField(scope?.ownerId);
  const scopeKey = normalizeScopeField(scope?.scopeKey);
  const res = await db.query<MatterRow>(
    `SELECT * FROM ${tables.matters}
      WHERE COALESCE(owner_id, '') = $1
        AND COALESCE(scope_key, '') = $2
        AND source_group_key = $3
      LIMIT 1`,
    [owner, scopeKey, key],
  );
  return res.rows[0] ? mapMatter(res.rows[0]) : undefined;
}

export async function findOrCreateMatterBySourceGroupPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  input: CreateMatterInput & { sourceGroupKey: string },
): Promise<{ matter: Matter; created: boolean }> {
  const v = prepareCreateMatterValues(input);
  if (!v.sourceGroupKey) {
    throw new PierError('invalid_request', '来源分组标识不能为空。', 400);
  }
  const owner = normalizeScopeField(v.ownerId);
  const scopeKey = normalizeScopeField(v.scopeKey);
  return db.transaction(async (tx) => {
    const id = randomUUID();
    const now = new Date().toISOString();
    const inserted = await tx.query<MatterRow>(
      `INSERT INTO ${tables.matters} (
        id, parent_id, title, summary, status, owner_id, scope_key, source_group_key,
        default_max_auto_rounds, auto_wake_supervisors, default_permission_mode,
        callback_batch_window_ms, context_packs_json, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, 'active', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
      ON CONFLICT (COALESCE(owner_id, ''), COALESCE(scope_key, ''), source_group_key)
        WHERE source_group_key IS NOT NULL
      DO NOTHING
      RETURNING *`,
      [
        id,
        v.parentId,
        v.title,
        v.summary,
        v.ownerId,
        v.scopeKey,
        v.sourceGroupKey,
        v.defaultMaxAutoRounds,
        v.autoWakeSupervisors,
        v.defaultPermissionMode,
        v.callbackBatchWindowMs,
        v.contextPacksJson,
        now,
        now,
      ],
    );
    if (inserted.rows[0]) {
      return { matter: mapMatter(inserted.rows[0]), created: true };
    }
    const existing = await tx.query<MatterRow>(
      `SELECT * FROM ${tables.matters}
        WHERE COALESCE(owner_id, '') = $1
          AND COALESCE(scope_key, '') = $2
          AND source_group_key = $3
        LIMIT 1`,
      [owner, scopeKey, v.sourceGroupKey],
    );
    if (!existing.rows[0]) {
      throw new PierError('matter_not_found', '无法定位并发创建的事项。', 500);
    }
    return { matter: mapMatter(existing.rows[0]), created: false };
  });
}

export async function assignSessionIfEligiblePostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  matterId: string,
  input: AssignMatterSessionInput & { reassign?: boolean; expectedPreviousMatterId?: string },
): Promise<AtomicAssignSessionResult> {
  const sessionId = cleanRequired(input.sessionId, '会话 ID', 200);
  const role = input.role ?? 'member';
  const contextMode = input.contextMode ?? defaultMatterContextMode(role);
  if (!matterSessionRoles.includes(role)) {
    throw new PierError('invalid_request', '会话角色无效。', 400);
  }
  if (!matterContextModes.includes(contextMode)) {
    throw new PierError('invalid_request', '上下文协作模式无效。', 400);
  }

  return db.transaction(async (tx) => {
    const matterRes = await tx.query<{ id: string }>(
      `SELECT id FROM ${tables.matters} WHERE id = $1`,
      [matterId],
    );
    if (!matterRes.rows[0]) {
      throw new PierError('matter_not_found', '未找到指定的事项分组。', 404);
    }
    const now = new Date().toISOString();

    if (input.reassign && input.expectedPreviousMatterId) {
      const updated = await tx.query<BindingRow>(
        `UPDATE ${tables.sessions}
            SET matter_id = $1, role = $2, context_mode = $3, handed_over_to = NULL, updated_at = $4
          WHERE session_id = $5 AND matter_id = $6
         RETURNING *`,
        [matterId, role, contextMode, now, sessionId, input.expectedPreviousMatterId],
      );
      if (updated.rows[0]) {
        return {
          status: 'assigned',
          binding: mapBinding(updated.rows[0]),
          currentMatterId: matterId,
        };
      }
    }

    const inserted = await tx.query<BindingRow>(
      `INSERT INTO ${tables.sessions}
         (session_id, matter_id, role, context_mode, joined_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (session_id) DO NOTHING
       RETURNING *`,
      [sessionId, matterId, role, contextMode, now, now],
    );
    if (inserted.rows[0]) {
      return {
        status: 'assigned',
        binding: mapBinding(inserted.rows[0]),
        currentMatterId: matterId,
      };
    }

    const cur = await tx.query<BindingRow>(
      `SELECT * FROM ${tables.sessions} WHERE session_id = $1`,
      [sessionId],
    );
    const current = cur.rows[0];
    if (current && current.matter_id === matterId) {
      return {
        status: 'already_in_target',
        binding: mapBinding(current),
        currentMatterId: current.matter_id,
      };
    }
    return { status: 'skipped_conflict', ...(current && { currentMatterId: current.matter_id }) };
  });
}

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
): Promise<MatterHabitLearningRecord | undefined> {
  const res = await db.query<HabitLearningRow>(
    `UPDATE ${tables.habitLearning}
        SET session_id = $1, status = 'running', error_message = NULL, updated_at = $2
      WHERE matter_id = $3 AND operation_id = $4
     RETURNING *`,
    [sessionId, nowIso, matterId, operationId],
  );
  return res.rows[0] ? mapHabitLearning(res.rows[0]) : undefined;
}

export async function settleHabitLearningPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  matterId: string,
  operationId: string,
  status: 'completed' | 'failed',
  nowIso: string,
  errorMessage?: string,
): Promise<boolean> {
  const res = await db.query(
    `UPDATE ${tables.habitLearning}
        SET status = $1, error_message = $2, updated_at = $3
      WHERE matter_id = $4 AND operation_id = $5`,
    [status, errorMessage?.slice(0, 500) ?? null, nowIso, matterId, operationId],
  );
  return (res.rowCount ?? 0) > 0;
}
