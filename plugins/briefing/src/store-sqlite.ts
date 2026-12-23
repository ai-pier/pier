import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { PierError } from '@ai-pier/core';
import {
  briefingLimits,
  createDefaultBriefingConfig,
  createDefaultDigestState,
  type BriefingAuditRecord,
  type BriefingBufferEntry,
  type BriefingConfig,
  type BriefingCounts,
  type BriefingDigestState,
  type BriefingItem,
  type BriefingItemStatus,
  type BriefingMemoryEntry,
  type BriefingSource,
  type BriefingWatermark,
} from './model.ts';
import { SQLITE_MIGRATION_SQL } from './store-migrations.ts';
import {
  rowToAudit,
  rowToBuffer,
  rowToConfig,
  rowToDigestState,
  rowToItem,
  rowToMemory,
  rowToWatermark,
  type AppendBufferInput,
  type BriefingAuditRow,
  type BriefingBufferRow,
  type BriefingConfigRow,
  type BriefingDigestRow,
  type BriefingItemRow,
  type BriefingMemoryRow,
  type BriefingStoreLike,
  type BriefingWatermarkRow,
  type ListBriefingItemsQuery,
  type RecordAuditInput,
  type UpsertBriefingItemInput,
  type UpsertMemoryInput,
} from './store-schema.ts';

const PRIORITY_ORDER_SQL =
  "CASE priority WHEN 'urgent' THEN 0 WHEN 'failed' THEN 1 WHEN 'review' THEN 2 ELSE 3 END";

export class SqliteBriefingStore implements BriefingStoreLike {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(stateDir: string) {
    const dir = join(stateDir, 'plugins', 'briefing');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(dir, 'briefing.sqlite'));
    this.db.exec(
      'PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;',
    );
    this.db.exec(SQLITE_MIGRATION_SQL);
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new PierError('briefing_store_closed', 'Briefing store is already closed.', 500);
    }
  }

  private queryOne<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...params) as unknown as T | undefined;
  }

  private queryAll<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...params) as unknown as T[];
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  getConfig(ownerId: string): BriefingConfig {
    this.ensureOpen();
    const row = this.queryOne<BriefingConfigRow>(
      'SELECT * FROM briefing_configs WHERE owner_id = ?',
      ownerId,
    );
    return row ? rowToConfig(row) : createDefaultBriefingConfig(ownerId, new Date().toISOString());
  }

  saveConfig(config: BriefingConfig): BriefingConfig {
    this.ensureOpen();
    this.db
      .prepare(
        `INSERT INTO briefing_configs (
          owner_id, coordinator_session_id, deterministic_only, debounce_seconds,
          morning_enabled, morning_time, evening_enabled, evening_time,
          custom_cron, timezone, notify_digest_enabled, default_prompt, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(owner_id) DO UPDATE SET
          coordinator_session_id = excluded.coordinator_session_id,
          deterministic_only = excluded.deterministic_only,
          debounce_seconds = excluded.debounce_seconds,
          morning_enabled = excluded.morning_enabled,
          morning_time = excluded.morning_time,
          evening_enabled = excluded.evening_enabled,
          evening_time = excluded.evening_time,
          custom_cron = excluded.custom_cron,
          timezone = excluded.timezone,
          notify_digest_enabled = excluded.notify_digest_enabled,
          default_prompt = excluded.default_prompt,
          updated_at = excluded.updated_at`,
      )
      .run(
        config.ownerId,
        config.coordinatorSessionId ?? null,
        config.deterministicOnly ? 1 : 0,
        config.debounceSeconds,
        config.morningEnabled ? 1 : 0,
        config.morningTime,
        config.eveningEnabled ? 1 : 0,
        config.eveningTime,
        config.customCron ?? null,
        config.timezone,
        config.notifyDigestEnabled ? 1 : 0,
        config.defaultPrompt,
        config.updatedAt,
      );
    return this.getConfig(config.ownerId);
  }

  listConfiguredOwners(): string[] {
    this.ensureOpen();
    return this.queryAll<{ owner_id: string }>(
      'SELECT owner_id FROM briefing_configs ORDER BY owner_id ASC',
    ).map((r) => r.owner_id);
  }

  getDigestState(ownerId: string): BriefingDigestState {
    this.ensureOpen();
    const row = this.queryOne<BriefingDigestRow>(
      'SELECT * FROM briefing_digests WHERE owner_id = ?',
      ownerId,
    );
    return row
      ? rowToDigestState(row)
      : createDefaultDigestState(ownerId, new Date().toISOString());
  }

  saveDigestState(state: BriefingDigestState): BriefingDigestState {
    this.ensureOpen();
    this.db
      .prepare(
        `INSERT INTO briefing_digests (
          owner_id, status, last_run_at, last_success_at, last_trigger,
          last_error, last_error_code, consecutive_failures, pending_buffer_count,
          next_scheduled_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(owner_id) DO UPDATE SET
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
    return this.getDigestState(state.ownerId);
  }

  upsertItem(input: UpsertBriefingItemInput): BriefingItem {
    this.ensureOpen();
    const now = new Date().toISOString();
    const existing = this.queryOne<BriefingItemRow>(
      'SELECT * FROM briefing_items WHERE owner_id = ? AND dedupe_key = ?',
      input.ownerId,
      input.dedupeKey,
    );
    const optionsJson = JSON.stringify(input.suggestedOptions ?? []);
    const metadataJson = input.metadata ? JSON.stringify(input.metadata) : null;
    if (existing) {
      const nextStatus =
        input.reopenIfClosed && (existing.status === 'resolved' || existing.status === 'dismissed')
          ? 'open'
          : existing.status;
      this.db
        .prepare(
          `UPDATE briefing_items SET
            session_id = ?, session_title = ?, group_id = ?, group_title = ?,
            source = ?, priority = ?, reason = ?, title = ?, summary = ?,
            suggested_options_json = ?, recommended_action = ?, status = ?,
            snoozed_until = CASE WHEN ? = 'open' AND status != 'open' THEN NULL ELSE snoozed_until END,
            resolved_at = CASE WHEN ? = 'open' THEN NULL ELSE resolved_at END,
            resolved_by = CASE WHEN ? = 'open' THEN NULL ELSE resolved_by END,
            metadata_json = COALESCE(?, metadata_json),
            updated_at = ?
          WHERE id = ?`,
        )
        .run(
          input.sessionId,
          input.sessionTitle,
          input.groupId ?? null,
          input.groupTitle ?? null,
          input.source,
          input.priority,
          input.reason,
          input.title,
          input.summary,
          optionsJson,
          input.recommendedAction ?? null,
          nextStatus,
          nextStatus,
          nextStatus,
          nextStatus,
          metadataJson,
          now,
          existing.id,
        );
      return this.getItem(input.ownerId, existing.id)!;
    }
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO briefing_items (
          id, owner_id, dedupe_key, session_id, session_title, group_id, group_title,
          source, priority, reason, title, summary, suggested_options_json,
          recommended_action, status, metadata_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
      )
      .run(
        id,
        input.ownerId,
        input.dedupeKey,
        input.sessionId,
        input.sessionTitle,
        input.groupId ?? null,
        input.groupTitle ?? null,
        input.source,
        input.priority,
        input.reason,
        input.title,
        input.summary,
        optionsJson,
        input.recommendedAction ?? null,
        metadataJson,
        now,
        now,
      );
    return this.getItem(input.ownerId, id)!;
  }

  getItem(ownerId: string, id: string): BriefingItem | undefined {
    this.ensureOpen();
    const row = this.queryOne<BriefingItemRow>(
      'SELECT * FROM briefing_items WHERE owner_id = ? AND id = ?',
      ownerId,
      id,
    );
    return row ? rowToItem(row) : undefined;
  }

  listItems(query: ListBriefingItemsQuery): BriefingItem[] {
    this.ensureOpen();
    const clauses = ['owner_id = ?'];
    const params: SQLInputValue[] = [query.ownerId];
    if (query.statuses && query.statuses.length > 0) {
      clauses.push(`status IN (${query.statuses.map(() => '?').join(', ')})`);
      params.push(...query.statuses);
    }
    if (query.priority) {
      clauses.push('priority = ?');
      params.push(query.priority);
    }
    if (query.source) {
      clauses.push('source = ?');
      params.push(query.source);
    }
    if (query.groupId) {
      clauses.push('group_id = ?');
      params.push(query.groupId);
    }
    if (query.sessionId) {
      clauses.push('session_id = ?');
      params.push(query.sessionId);
    }
    params.push(Math.max(1, Math.min(briefingLimits.maxListLimit, query.limit ?? 100)));
    return this.queryAll<BriefingItemRow>(
      `SELECT * FROM briefing_items
        WHERE ${clauses.join(' AND ')}
        ORDER BY ${PRIORITY_ORDER_SQL} ASC, updated_at DESC
        LIMIT ?`,
      ...params,
    ).map(rowToItem);
  }

  updateItemStatus(
    ownerId: string,
    id: string,
    patch: {
      status: BriefingItemStatus;
      snoozedUntil?: string | null;
      resolvedAt?: string | null;
      resolvedBy?: string | null;
      lastRequestId?: string | null;
    },
  ): BriefingItem | undefined {
    this.ensureOpen();
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE briefing_items SET
          status = ?, snoozed_until = ?, resolved_at = ?, resolved_by = ?,
          last_request_id = COALESCE(?, last_request_id), updated_at = ?
        WHERE owner_id = ? AND id = ?`,
      )
      .run(
        patch.status,
        patch.snoozedUntil ?? null,
        patch.resolvedAt ?? null,
        patch.resolvedBy ?? null,
        patch.lastRequestId ?? null,
        now,
        ownerId,
        id,
      );
    return res.changes ? this.getItem(ownerId, id) : undefined;
  }

  resolveItemsBySession(
    ownerId: string,
    sessionId: string,
    resolvedBy: string,
    options?: { reasons?: readonly string[]; onlySource?: BriefingSource },
  ): number {
    this.ensureOpen();
    const now = new Date().toISOString();
    const clauses = ['owner_id = ?', 'session_id = ?', "status IN ('open', 'snoozed')"];
    const params: SQLInputValue[] = [now, resolvedBy, now, ownerId, sessionId];
    if (options?.onlySource) {
      clauses.push('source = ?');
      params.push(options.onlySource);
    }
    if (options?.reasons && options.reasons.length > 0) {
      clauses.push(`reason IN (${options.reasons.map(() => '?').join(', ')})`);
      params.push(...options.reasons);
    }
    const res = this.db
      .prepare(
        `UPDATE briefing_items
            SET status = 'resolved', snoozed_until = NULL, resolved_at = ?, resolved_by = ?, updated_at = ?
          WHERE ${clauses.join(' AND ')}`,
      )
      .run(...params);
    return Number(res.changes ?? 0);
  }

  wakeSnoozedItems(ownerId: string, nowIso: string): number {
    this.ensureOpen();
    const res = this.db
      .prepare(
        `UPDATE briefing_items
            SET status = 'open', snoozed_until = NULL, updated_at = ?
          WHERE owner_id = ? AND status = 'snoozed' AND snoozed_until IS NOT NULL AND snoozed_until <= ?`,
      )
      .run(nowIso, ownerId, nowIso);
    return Number(res.changes ?? 0);
  }

  countItems(ownerId: string): BriefingCounts {
    this.ensureOpen();
    const rows = this.queryAll<{ status: string; priority: string; cnt: number }>(
      `SELECT status, priority, COUNT(*) AS cnt
         FROM briefing_items
        WHERE owner_id = ? AND status IN ('open', 'snoozed')
        GROUP BY status, priority`,
      ownerId,
    );
    const counts: BriefingCounts = {
      urgent: 0,
      review: 0,
      failed: 0,
      digest: 0,
      snoozed: 0,
      actionable: 0,
    };
    for (const row of rows) {
      const n = Number(row.cnt);
      if (row.status === 'snoozed') counts.snoozed += n;
      else if (row.priority === 'urgent') counts.urgent += n;
      else if (row.priority === 'review') counts.review += n;
      else if (row.priority === 'failed') counts.failed += n;
      else if (row.priority === 'digest') counts.digest += n;
    }
    counts.actionable = counts.urgent + counts.review + counts.failed;
    return counts;
  }

  getWatermark(ownerId: string, sessionId: string): BriefingWatermark | undefined {
    this.ensureOpen();
    const row = this.queryOne<BriefingWatermarkRow>(
      'SELECT * FROM briefing_watermarks WHERE owner_id = ? AND session_id = ?',
      ownerId,
      sessionId,
    );
    return row ? rowToWatermark(row) : undefined;
  }

  setWatermark(
    ownerId: string,
    sessionId: string,
    lastProcessedTurnId: string,
    lastEventAt: string,
  ): BriefingWatermark {
    this.ensureOpen();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO briefing_watermarks (owner_id, session_id, last_processed_turn_id, last_event_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(owner_id, session_id) DO UPDATE SET
           last_processed_turn_id = excluded.last_processed_turn_id,
           last_event_at = excluded.last_event_at,
           updated_at = excluded.updated_at`,
      )
      .run(ownerId, sessionId, lastProcessedTurnId, lastEventAt, now);
    return this.getWatermark(ownerId, sessionId)!;
  }

  appendBuffer(input: AppendBufferInput): { inserted: boolean; entry?: BriefingBufferEntry } {
    this.ensureOpen();
    const id = randomUUID();
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO briefing_buffer (
          id, owner_id, session_id, session_title, group_id, group_title,
          turn_id, excerpt, event_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.ownerId,
        input.sessionId,
        input.sessionTitle,
        input.groupId ?? null,
        input.groupTitle ?? null,
        input.turnId,
        input.excerpt,
        input.eventAt,
        now,
      );
    if (!res.changes) return { inserted: false };
    const row = this.queryOne<BriefingBufferRow>('SELECT * FROM briefing_buffer WHERE id = ?', id)!;
    return { inserted: true, entry: rowToBuffer(row) };
  }

  listUnconsumedBuffer(ownerId: string, limit = 50): BriefingBufferEntry[] {
    this.ensureOpen();
    return this.queryAll<BriefingBufferRow>(
      `SELECT * FROM briefing_buffer
        WHERE owner_id = ? AND consumed_at IS NULL
        ORDER BY created_at ASC
        LIMIT ?`,
      ownerId,
      Math.max(1, Math.min(200, limit)),
    ).map(rowToBuffer);
  }

  countUnconsumedBuffer(ownerId: string): number {
    this.ensureOpen();
    const row = this.queryOne<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM briefing_buffer WHERE owner_id = ? AND consumed_at IS NULL',
      ownerId,
    );
    return Number(row?.cnt ?? 0);
  }

  markBufferConsumed(ownerId: string, ids: readonly string[], consumedAt: string): number {
    this.ensureOpen();
    if (ids.length === 0) return 0;
    const placeholders = ids.map(() => '?').join(', ');
    const res = this.db
      .prepare(
        `UPDATE briefing_buffer
            SET consumed_at = ?
          WHERE owner_id = ? AND consumed_at IS NULL AND id IN (${placeholders})`,
      )
      .run(consumedAt, ownerId, ...ids);
    return Number(res.changes ?? 0);
  }

  listMemories(ownerId: string): BriefingMemoryEntry[] {
    this.ensureOpen();
    return this.queryAll<BriefingMemoryRow>(
      'SELECT * FROM briefing_memories WHERE owner_id = ? ORDER BY updated_at DESC, key ASC',
      ownerId,
    ).map(rowToMemory);
  }

  upsertMemory(input: UpsertMemoryInput): BriefingMemoryEntry {
    this.ensureOpen();
    const now = new Date().toISOString();
    const existing = this.queryOne<BriefingMemoryRow>(
      'SELECT * FROM briefing_memories WHERE owner_id = ? AND key = ?',
      input.ownerId,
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
        `INSERT INTO briefing_memories (id, owner_id, key, title, content, updated_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.ownerId, input.key, input.title, input.content, input.updatedBy, now, now);
    return rowToMemory(
      this.queryOne<BriefingMemoryRow>('SELECT * FROM briefing_memories WHERE id = ?', id)!,
    );
  }

  deleteMemory(ownerId: string, key: string): boolean {
    this.ensureOpen();
    const res = this.db
      .prepare('DELETE FROM briefing_memories WHERE owner_id = ? AND key = ?')
      .run(ownerId, key);
    return Number(res.changes ?? 0) > 0;
  }

  recordAudit(input: RecordAuditInput): BriefingAuditRecord {
    this.ensureOpen();
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO briefing_audits (id, owner_id, session_id, session_title, action, summary, request_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.ownerId,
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

  listAudits(ownerId: string, limit = 50): BriefingAuditRecord[] {
    this.ensureOpen();
    return this.queryAll<BriefingAuditRow>(
      'SELECT * FROM briefing_audits WHERE owner_id = ? ORDER BY created_at DESC LIMIT ?',
      ownerId,
      Math.max(1, Math.min(200, limit)),
    ).map(rowToAudit);
  }
}
