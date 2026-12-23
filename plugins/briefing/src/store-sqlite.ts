import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { PierError } from '@ai-pier/core';
import {
  briefingLimits,
  GLOBAL_COORDINATOR_ID,
  type BriefingAuditRecord,
  type BriefingBufferEntry,
  type BriefingCoordinator,
  type BriefingCounts,
  type BriefingDigestState,
  type BriefingItem,
  type BriefingItemStatus,
  type BriefingMemoryEntry,
  type BriefingOwnerPrefs,
  type BriefingSource,
  type BriefingWatermark,
} from './model.ts';
import {
  rowToAudit,
  rowToBuffer,
  rowToItem,
  rowToMemory,
  rowToWatermark,
  type AppendBufferInput,
  type BriefingAuditRow,
  type BriefingBufferRow,
  type BriefingItemRow,
  type BriefingMemoryRow,
  type BriefingStoreLike,
  type BriefingWatermarkRow,
  type ListBriefingItemsQuery,
  type RecordAuditInput,
  type UpsertBriefingItemInput,
  type UpsertMemoryInput,
} from './store-schema.ts';
import {
  initSqliteBriefingSchema,
  SqliteBriefingCoordinatorRepo,
} from './store-sqlite-coordinators.ts';

const PRIORITY_ORDER_SQL =
  "CASE priority WHEN 'urgent' THEN 0 WHEN 'failed' THEN 1 WHEN 'review' THEN 2 ELSE 3 END";

export class SqliteBriefingStore implements BriefingStoreLike {
  private readonly db: DatabaseSync;
  private readonly coords: SqliteBriefingCoordinatorRepo;
  private closed = false;

  constructor(stateDir: string) {
    const dir = join(stateDir, 'plugins', 'briefing');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(dir, 'briefing.sqlite'));
    this.db.exec(
      'PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;',
    );
    initSqliteBriefingSchema(this.db);
    this.coords = new SqliteBriefingCoordinatorRepo(this.db);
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

  getOwnerPrefs(ownerId: string): BriefingOwnerPrefs {
    this.ensureOpen();
    return this.coords.getOwnerPrefs(ownerId);
  }

  saveOwnerPrefs(prefs: BriefingOwnerPrefs): BriefingOwnerPrefs {
    this.ensureOpen();
    return this.coords.saveOwnerPrefs(prefs);
  }

  listKnownOwners(): string[] {
    this.ensureOpen();
    return this.coords.listKnownOwners();
  }

  listCoordinators(ownerId: string): BriefingCoordinator[] {
    this.ensureOpen();
    return this.coords.listCoordinators(ownerId);
  }

  listAllCoordinators(): BriefingCoordinator[] {
    this.ensureOpen();
    return this.coords.listAllCoordinators();
  }

  getCoordinator(ownerId: string, id: string): BriefingCoordinator | undefined {
    this.ensureOpen();
    return this.coords.getCoordinator(ownerId, id);
  }

  findCoordinatorsBySessionId(sessionId: string): BriefingCoordinator[] {
    this.ensureOpen();
    return this.coords.findCoordinatorsBySessionId(sessionId);
  }

  saveCoordinator(coord: BriefingCoordinator): BriefingCoordinator {
    this.ensureOpen();
    return this.coords.saveCoordinator(coord);
  }

  deleteCoordinator(ownerId: string, id: string): boolean {
    this.ensureOpen();
    return this.coords.deleteCoordinator(ownerId, id);
  }

  getDigestState(ownerId: string, coordinatorId: string): BriefingDigestState {
    this.ensureOpen();
    return this.coords.getDigestState(ownerId, coordinatorId);
  }

  saveDigestState(coordinatorId: string, state: BriefingDigestState): BriefingDigestState {
    this.ensureOpen();
    return this.coords.saveDigestState(coordinatorId, state);
  }

  upsertItem(input: UpsertBriefingItemInput): BriefingItem {
    this.ensureOpen();
    const now = new Date().toISOString();
    const coordId =
      input.source === 'deterministic'
        ? GLOBAL_COORDINATOR_ID
        : (input.coordinatorId ?? GLOBAL_COORDINATOR_ID);
    const existing = this.queryOne<BriefingItemRow>(
      'SELECT * FROM briefing_items WHERE owner_id = ? AND coordinator_id = ? AND dedupe_key = ?',
      input.ownerId,
      coordId,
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
          id, owner_id, coordinator_id, dedupe_key, session_id, session_title, group_id, group_title,
          source, priority, reason, title, summary, suggested_options_json,
          recommended_action, status, metadata_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
      )
      .run(
        id,
        input.ownerId,
        coordId,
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
    if (query.coordinatorId !== undefined) {
      clauses.push('coordinator_id = ?');
      params.push(query.coordinatorId);
    } else if (query.coordinatorIds && query.coordinatorIds.length > 0) {
      clauses.push(`coordinator_id IN (${query.coordinatorIds.map(() => '?').join(', ')})`);
      params.push(...query.coordinatorIds);
    }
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

  countItems(ownerId: string, options?: { source?: BriefingSource }): BriefingCounts {
    this.ensureOpen();
    const clauses = ['owner_id = ?', "status IN ('open', 'snoozed')"];
    const params: SQLInputValue[] = [ownerId];
    if (options?.source) {
      clauses.push('source = ?');
      params.push(options.source);
    }
    const rows = this.queryAll<{ status: string; priority: string; cnt: number }>(
      `SELECT status, priority, COUNT(*) AS cnt
         FROM briefing_items
        WHERE ${clauses.join(' AND ')}
        GROUP BY status, priority`,
      ...params,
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

  getWatermark(
    ownerId: string,
    coordinatorId: string,
    sessionId: string,
  ): BriefingWatermark | undefined {
    this.ensureOpen();
    const row = this.queryOne<BriefingWatermarkRow>(
      'SELECT * FROM briefing_watermarks WHERE owner_id = ? AND coordinator_id = ? AND session_id = ?',
      ownerId,
      coordinatorId,
      sessionId,
    );
    return row ? rowToWatermark(row) : undefined;
  }

  setWatermark(
    ownerId: string,
    coordinatorId: string,
    sessionId: string,
    lastProcessedTurnId: string,
    lastEventAt: string,
  ): BriefingWatermark {
    this.ensureOpen();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO briefing_watermarks (owner_id, coordinator_id, session_id, last_processed_turn_id, last_event_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(coordinator_id, session_id) DO UPDATE SET
           owner_id = excluded.owner_id,
           last_processed_turn_id = excluded.last_processed_turn_id,
           last_event_at = excluded.last_event_at,
           updated_at = excluded.updated_at`,
      )
      .run(ownerId, coordinatorId, sessionId, lastProcessedTurnId, lastEventAt, now);
    return this.getWatermark(ownerId, coordinatorId, sessionId)!;
  }

  appendBuffer(input: AppendBufferInput): { inserted: boolean; entry?: BriefingBufferEntry } {
    this.ensureOpen();
    const id = randomUUID();
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO briefing_buffer (
          id, owner_id, coordinator_id, session_id, session_title, group_id, group_title,
          turn_id, excerpt, event_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.ownerId,
        input.coordinatorId,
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

  listUnconsumedBuffer(ownerId: string, coordinatorId: string, limit = 50): BriefingBufferEntry[] {
    this.ensureOpen();
    return this.queryAll<BriefingBufferRow>(
      `SELECT * FROM briefing_buffer
        WHERE owner_id = ? AND coordinator_id = ? AND consumed_at IS NULL
        ORDER BY created_at ASC
        LIMIT ?`,
      ownerId,
      coordinatorId,
      Math.max(1, Math.min(200, limit)),
    ).map(rowToBuffer);
  }

  countUnconsumedBuffer(ownerId: string, coordinatorId: string): number {
    this.ensureOpen();
    const row = this.queryOne<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM briefing_buffer WHERE owner_id = ? AND coordinator_id = ? AND consumed_at IS NULL',
      ownerId,
      coordinatorId,
    );
    return Number(row?.cnt ?? 0);
  }

  markBufferConsumed(
    ownerId: string,
    coordinatorId: string,
    ids: readonly string[],
    consumedAt: string,
  ): number {
    this.ensureOpen();
    if (ids.length === 0) return 0;
    const placeholders = ids.map(() => '?').join(', ');
    const res = this.db
      .prepare(
        `UPDATE briefing_buffer
            SET consumed_at = ?
          WHERE owner_id = ? AND coordinator_id = ? AND consumed_at IS NULL AND id IN (${placeholders})`,
      )
      .run(consumedAt, ownerId, coordinatorId, ...ids);
    return Number(res.changes ?? 0);
  }

  listMemories(ownerId: string, coordinatorId: string): BriefingMemoryEntry[] {
    this.ensureOpen();
    return this.queryAll<BriefingMemoryRow>(
      'SELECT * FROM briefing_memories WHERE owner_id = ? AND coordinator_id = ? ORDER BY updated_at DESC, key ASC',
      ownerId,
      coordinatorId,
    ).map(rowToMemory);
  }

  upsertMemory(input: UpsertMemoryInput): BriefingMemoryEntry {
    this.ensureOpen();
    const now = new Date().toISOString();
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
    this.ensureOpen();
    const res = this.db
      .prepare(
        'DELETE FROM briefing_memories WHERE owner_id = ? AND coordinator_id = ? AND key = ?',
      )
      .run(ownerId, coordinatorId, key);
    return Number(res.changes ?? 0) > 0;
  }

  recordAudit(input: RecordAuditInput): BriefingAuditRecord {
    this.ensureOpen();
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
    this.ensureOpen();
    return this.queryAll<BriefingAuditRow>(
      'SELECT * FROM briefing_audits WHERE owner_id = ? AND coordinator_id = ? ORDER BY created_at DESC LIMIT ?',
      ownerId,
      coordinatorId,
      Math.max(1, Math.min(200, limit)),
    ).map(rowToAudit);
  }
}
