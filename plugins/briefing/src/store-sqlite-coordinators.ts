import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { PierError } from '@ai-pier/core';
import {
  createDefaultDigestState,
  type BriefingAuditRecord,
  type BriefingCoordinator,
  type BriefingDigestState,
  type BriefingMemoryEntry,
  type BriefingOwnerPrefs,
} from './model.ts';
import {
  SQLITE_MIGRATE_V1_TO_V2_SQL,
  SQLITE_MIGRATE_V2_TO_V3_SQL,
  SQLITE_V2_SCHEMA_SQL,
} from './store-migrations.ts';
import { SQLITE_MIGRATE_V3_TO_V4_STATEMENTS } from './store-migrations-v4.ts';
import {
  SQLITE_MIGRATE_V4_TO_V5_STATEMENTS,
  SQLITE_MIGRATE_V5_TO_V6_STATEMENTS,
  SQLITE_MIGRATE_V6_TO_V7_STATEMENTS,
  SQLITE_MIGRATE_V7_TO_V8_STATEMENTS,
} from './store-migrations-v5.ts';
import {
  memoryCreateCandidateKey,
  rowToAudit,
  rowToCoordinator,
  rowToDigestState,
  rowToMemory,
  rowToOwnerPrefs,
  type BriefingAuditRow,
  type BriefingCoordinatorRow,
  type BriefingDigestRow,
  type BriefingMemoryRow,
  type BriefingOwnerPrefsRow,
  type RecordAuditInput,
  type UpsertMemoryInput,
} from './store-schema.ts';

export function initSqliteBriefingSchema(db: DatabaseSync): void {
  const hasCoordinators = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'briefing_coordinators'",
    )
    .get() as { name?: string } | undefined;
  const hasLegacyConfigs = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'briefing_configs'")
    .get() as { name?: string } | undefined;

  if (!hasCoordinators && hasLegacyConfigs) {
    db.exec(SQLITE_MIGRATE_V1_TO_V2_SQL);
  } else {
    db.exec(SQLITE_V2_SCHEMA_SQL);
  }

  const prefsCols = db.prepare('PRAGMA table_info(briefing_owner_prefs)').all() as Array<{
    name?: string;
  }>;
  const hasOverviewEnabled = prefsCols.some((c) => c.name === 'overview_enabled');
  if (!hasOverviewEnabled) {
    db.exec('BEGIN');
    try {
      db.exec(SQLITE_MIGRATE_V2_TO_V3_SQL);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  const itemCols = db.prepare('PRAGMA table_info(briefing_items)').all() as Array<{
    name?: string;
  }>;
  const hasBucket = itemCols.some((c) => c.name === 'bucket');
  if (!hasBucket) {
    db.exec('BEGIN');
    try {
      for (const stmt of SQLITE_MIGRATE_V3_TO_V4_STATEMENTS) {
        db.exec(stmt);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  const queueCols = db.prepare('PRAGMA table_info(briefing_triage_queue)').all() as Array<{
    name?: string;
  }>;
  const hasSeq = queueCols.some((c) => c.name === 'seq');
  if (!hasSeq) {
    db.exec('BEGIN');
    try {
      for (const stmt of SQLITE_MIGRATE_V4_TO_V5_STATEMENTS) {
        db.exec(stmt);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  const itemColsV6 = db.prepare('PRAGMA table_info(briefing_items)').all() as Array<{
    name?: string;
  }>;
  const hasActiveSince = itemColsV6.some((c) => c.name === 'active_since');
  const hasEventCursor = itemColsV6.some((c) => c.name === 'event_cursor');
  if (!hasActiveSince || !hasEventCursor) {
    db.exec('BEGIN');
    try {
      if (!hasActiveSince) db.exec(SQLITE_MIGRATE_V5_TO_V6_STATEMENTS[0]!);
      if (!hasEventCursor) db.exec(SQLITE_MIGRATE_V5_TO_V6_STATEMENTS[1]!);
      db.exec(SQLITE_MIGRATE_V5_TO_V6_STATEMENTS[2]!);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  for (const stmt of SQLITE_MIGRATE_V6_TO_V7_STATEMENTS) {
    db.exec(stmt);
  }

  for (const stmt of SQLITE_MIGRATE_V7_TO_V8_STATEMENTS) {
    db.exec(stmt);
  }
}

export class SqliteBriefingCoordinatorRepo {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  private queryOne<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...params) as unknown as T | undefined;
  }

  private queryAll<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...params) as unknown as T[];
  }

  getOwnerPrefs(ownerId: string): BriefingOwnerPrefs {
    const row = this.queryOne<BriefingOwnerPrefsRow>(
      'SELECT * FROM briefing_owner_prefs WHERE owner_id = ?',
      ownerId,
    );
    return row
      ? rowToOwnerPrefs(row)
      : { ownerId, overviewEnabled: false, updatedAt: new Date().toISOString() };
  }

  saveOwnerPrefs(prefs: BriefingOwnerPrefs): BriefingOwnerPrefs {
    this.db
      .prepare(
        `INSERT INTO briefing_owner_prefs (owner_id, overview_enabled, hint_dismissed_at, default_coordinator_id, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(owner_id) DO UPDATE SET
           overview_enabled = excluded.overview_enabled,
           hint_dismissed_at = excluded.hint_dismissed_at,
           default_coordinator_id = excluded.default_coordinator_id,
           updated_at = excluded.updated_at`,
      )
      .run(
        prefs.ownerId,
        prefs.overviewEnabled ? 1 : 0,
        prefs.hintDismissedAt ?? null,
        prefs.defaultCoordinatorId ?? null,
        prefs.updatedAt,
      );
    return this.getOwnerPrefs(prefs.ownerId);
  }

  listKnownOwners(): string[] {
    const rows = this.queryAll<{ owner_id: string }>(
      `SELECT owner_id FROM briefing_owner_prefs
       UNION
       SELECT owner_id FROM briefing_coordinators
       UNION
       SELECT owner_id FROM briefing_items
       ORDER BY owner_id ASC`,
    );
    return rows.map((r) => r.owner_id);
  }

  listCoordinators(ownerId: string): BriefingCoordinator[] {
    return this.queryAll<BriefingCoordinatorRow>(
      'SELECT * FROM briefing_coordinators WHERE owner_id = ? ORDER BY created_at ASC, id ASC',
      ownerId,
    ).map(rowToCoordinator);
  }

  listAllCoordinators(): BriefingCoordinator[] {
    return this.queryAll<BriefingCoordinatorRow>(
      'SELECT * FROM briefing_coordinators ORDER BY owner_id ASC, created_at ASC, id ASC',
    ).map(rowToCoordinator);
  }

  getCoordinator(ownerId: string, id: string): BriefingCoordinator | undefined {
    const row = this.queryOne<BriefingCoordinatorRow>(
      'SELECT * FROM briefing_coordinators WHERE owner_id = ? AND id = ?',
      ownerId,
      id,
    );
    return row ? rowToCoordinator(row) : undefined;
  }

  findCoordinatorsBySessionId(sessionId: string): BriefingCoordinator[] {
    return this.queryAll<BriefingCoordinatorRow>(
      'SELECT * FROM briefing_coordinators WHERE coordinator_session_id = ? ORDER BY created_at ASC',
      sessionId,
    ).map(rowToCoordinator);
  }

  saveCoordinator(coord: BriefingCoordinator): BriefingCoordinator {
    this.db
      .prepare(
        `INSERT INTO briefing_coordinators (
          id, owner_id, name, enabled, scope_json, coordinator_session_id,
          deterministic_only, default_prompt, debounce_seconds,
          max_wait_seconds, max_batch_size, allow_auto_reply,
          morning_enabled, morning_time, evening_enabled, evening_time,
          custom_cron, timezone, notify_digest_enabled,
          last_digest_at, last_digest_status, last_digest_error, last_digest_error_code,
          consecutive_failures, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          enabled = excluded.enabled,
          scope_json = excluded.scope_json,
          coordinator_session_id = excluded.coordinator_session_id,
          deterministic_only = excluded.deterministic_only,
          default_prompt = excluded.default_prompt,
          debounce_seconds = excluded.debounce_seconds,
          max_wait_seconds = excluded.max_wait_seconds,
          max_batch_size = excluded.max_batch_size,
          allow_auto_reply = excluded.allow_auto_reply,
          morning_enabled = excluded.morning_enabled,
          morning_time = excluded.morning_time,
          evening_enabled = excluded.evening_enabled,
          evening_time = excluded.evening_time,
          custom_cron = excluded.custom_cron,
          timezone = excluded.timezone,
          notify_digest_enabled = excluded.notify_digest_enabled,
          last_digest_at = excluded.last_digest_at,
          last_digest_status = excluded.last_digest_status,
          last_digest_error = excluded.last_digest_error,
          last_digest_error_code = excluded.last_digest_error_code,
          consecutive_failures = excluded.consecutive_failures,
          updated_at = excluded.updated_at`,
      )
      .run(
        coord.id,
        coord.ownerId,
        coord.name,
        coord.enabled ? 1 : 0,
        JSON.stringify(coord.scope),
        coord.coordinatorSessionId ?? null,
        coord.deterministicOnly ? 1 : 0,
        coord.defaultPrompt,
        coord.debounceSeconds,
        coord.maxWaitSeconds,
        coord.maxBatchSize,
        coord.allowAutoReply ? 1 : 0,
        coord.morningEnabled ? 1 : 0,
        coord.morningTime,
        coord.eveningEnabled ? 1 : 0,
        coord.eveningTime,
        coord.customCron ?? null,
        coord.timezone,
        coord.notifyDigestEnabled ? 1 : 0,
        coord.lastDigestAt ?? null,
        coord.lastDigestStatus,
        coord.lastDigestError ?? null,
        coord.lastDigestErrorCode ?? null,
        coord.consecutiveFailures,
        coord.createdAt,
        coord.updatedAt,
      );
    return this.getCoordinator(coord.ownerId, coord.id)!;
  }

  deleteCoordinator(ownerId: string, id: string): boolean {
    const existing = this.getCoordinator(ownerId, id);
    if (!existing) return false;
    const nowIso = new Date().toISOString();
    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(
          `UPDATE briefing_triage_queue
              SET status = 'failed', last_error = 'coordinator_not_found', updated_at = ?
            WHERE owner_id = ? AND coordinator_id = ? AND status IN ('queued', 'processing')`,
        )
        .run(nowIso, ownerId, id);
      this.db
        .prepare(
          `UPDATE briefing_items
              SET triage_status = 'failed', triage_error = 'coordinator_not_found', updated_at = ?
            WHERE owner_id = ? AND coordinator_id = ? AND source = 'lead_inbox'
              AND status = 'open' AND triage_status IN ('pending', 'queued', 'triaging')`,
        )
        .run(nowIso, ownerId, id);
      this.db
        .prepare(
          `DELETE FROM briefing_items
            WHERE owner_id = ? AND coordinator_id = ? AND source != 'lead_inbox'`,
        )
        .run(ownerId, id);
      this.db
        .prepare('DELETE FROM briefing_watermarks WHERE owner_id = ? AND coordinator_id = ?')
        .run(ownerId, id);
      this.db
        .prepare('DELETE FROM briefing_buffer WHERE owner_id = ? AND coordinator_id = ?')
        .run(ownerId, id);
      this.db
        .prepare('DELETE FROM briefing_memories WHERE owner_id = ? AND coordinator_id = ?')
        .run(ownerId, id);
      this.db
        .prepare('DELETE FROM briefing_audits WHERE owner_id = ? AND coordinator_id = ?')
        .run(ownerId, id);
      this.db
        .prepare('DELETE FROM briefing_digests WHERE owner_id = ? AND coordinator_id = ?')
        .run(ownerId, id);
      this.db
        .prepare('DELETE FROM briefing_coordinators WHERE owner_id = ? AND id = ?')
        .run(ownerId, id);
      this.db
        .prepare(
          `UPDATE briefing_owner_prefs
              SET default_coordinator_id = NULL, updated_at = ?
            WHERE owner_id = ? AND default_coordinator_id = ?`,
        )
        .run(nowIso, ownerId, id);
      this.db.exec('COMMIT');
      return true;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  getDigestState(ownerId: string, coordinatorId: string): BriefingDigestState {
    const row = this.queryOne<BriefingDigestRow>(
      'SELECT * FROM briefing_digests WHERE owner_id = ? AND coordinator_id = ?',
      ownerId,
      coordinatorId,
    );
    return row
      ? rowToDigestState(row)
      : createDefaultDigestState(ownerId, new Date().toISOString(), coordinatorId);
  }

  saveDigestState(coordinatorId: string, state: BriefingDigestState): BriefingDigestState {
    this.db
      .prepare(
        `INSERT INTO briefing_digests (
          coordinator_id, owner_id, status, last_run_at, last_success_at, last_trigger,
          last_error, last_error_code, consecutive_failures, pending_buffer_count,
          next_scheduled_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(coordinator_id) DO UPDATE SET
          status = excluded.status,
          last_run_at = excluded.last_run_at,
          last_success_at = excluded.last_success_at,
          last_trigger = excluded.last_trigger,
          last_error = excluded.last_error,
          last_error_code = excluded.last_error_code,
          consecutive_failures = excluded.consecutive_failures,
          pending_buffer_count = excluded.pending_buffer_count,
          next_scheduled_at = excluded.next_scheduled_at,
          updated_at = excluded.updated_at`,
      )
      .run(
        coordinatorId,
        state.ownerId,
        state.status,
        state.lastRunAt ?? null,
        state.lastSuccessAt ?? null,
        state.lastTrigger ?? null,
        state.lastError ?? null,
        state.lastErrorCode ?? null,
        state.consecutiveFailures,
        state.pendingBufferCount,
        state.nextScheduledAt ?? null,
        state.updatedAt,
      );
    this.db
      .prepare(
        `UPDATE briefing_coordinators SET
          last_digest_at = ?,
          last_digest_status = ?,
          last_digest_error = ?,
          last_digest_error_code = ?,
          consecutive_failures = ?,
          updated_at = ?
        WHERE owner_id = ? AND id = ?`,
      )
      .run(
        state.lastRunAt ?? null,
        state.status,
        state.lastError ?? null,
        state.lastErrorCode ?? null,
        state.consecutiveFailures,
        state.updatedAt,
        state.ownerId,
        coordinatorId,
      );
    return this.getDigestState(state.ownerId, coordinatorId);
  }

  listMemories(ownerId: string, coordinatorId: string): BriefingMemoryEntry[] {
    return this.queryAll<BriefingMemoryRow>(
      'SELECT * FROM briefing_memories WHERE owner_id = ? AND coordinator_id = ? ORDER BY updated_at DESC, key ASC',
      ownerId,
      coordinatorId,
    ).map(rowToMemory);
  }

  upsertMemory(input: UpsertMemoryInput): BriefingMemoryEntry {
    const now = new Date().toISOString();
    if (input.createOnly) {
      const stmt = this.db.prepare(
        `INSERT OR IGNORE INTO briefing_memories (id, owner_id, coordinator_id, key, title, content, updated_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (let attempt = 0; attempt < 64; attempt += 1) {
        const candidateKey = memoryCreateCandidateKey(input.key, attempt);
        const id = randomUUID();
        const res = stmt.run(
          id,
          input.ownerId,
          input.coordinatorId,
          candidateKey,
          input.title,
          input.content,
          input.updatedBy,
          now,
          now,
        );
        if (Number(res.changes ?? 0) > 0) {
          return rowToMemory(
            this.queryOne<BriefingMemoryRow>('SELECT * FROM briefing_memories WHERE id = ?', id)!,
          );
        }
      }
      throw new PierError('conflict', 'Unable to allocate a unique memory key.', 409);
    }
    const existing = this.queryOne<BriefingMemoryRow>(
      'SELECT * FROM briefing_memories WHERE owner_id = ? AND coordinator_id = ? AND key = ?',
      input.ownerId,
      input.coordinatorId,
      input.key,
    );
    if (existing) {
      this.db
        .prepare(
          'UPDATE briefing_memories SET title = ?, content = ?, updated_by = ?, updated_at = ? WHERE id = ?',
        )
        .run(input.title, input.content, input.updatedBy, now, existing.id);
      return rowToMemory(
        this.queryOne<BriefingMemoryRow>(
          'SELECT * FROM briefing_memories WHERE id = ?',
          existing.id,
        )!,
      );
    }
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO briefing_memories (id, owner_id, coordinator_id, key, title, content, updated_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.ownerId,
        input.coordinatorId,
        input.key,
        input.title,
        input.content,
        input.updatedBy,
        now,
        now,
      );
    return rowToMemory(
      this.queryOne<BriefingMemoryRow>('SELECT * FROM briefing_memories WHERE id = ?', id)!,
    );
  }

  deleteMemory(ownerId: string, coordinatorId: string, key: string): boolean {
    const res = this.db
      .prepare(
        'DELETE FROM briefing_memories WHERE owner_id = ? AND coordinator_id = ? AND key = ?',
      )
      .run(ownerId, coordinatorId, key);
    return Number(res.changes ?? 0) > 0;
  }

  recordAudit(input: RecordAuditInput): BriefingAuditRecord {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO briefing_audits (id, owner_id, coordinator_id, session_id, session_title, action, summary, request_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.ownerId,
        input.coordinatorId,
        input.sessionId ?? null,
        input.sessionTitle ?? null,
        input.action,
        input.summary,
        input.requestId ?? null,
        now,
      );
    return rowToAudit(
      this.queryOne<BriefingAuditRow>('SELECT * FROM briefing_audits WHERE id = ?', id)!,
    );
  }

  listAudits(ownerId: string, coordinatorId: string, limit = 50): BriefingAuditRecord[] {
    return this.queryAll<BriefingAuditRow>(
      'SELECT * FROM briefing_audits WHERE owner_id = ? AND coordinator_id = ? ORDER BY created_at DESC LIMIT ?',
      ownerId,
      coordinatorId,
      Math.max(1, Math.min(200, limit)),
    ).map(rowToAudit);
  }
}
