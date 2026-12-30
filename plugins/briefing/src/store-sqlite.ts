import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { PierError } from '@ai-pier/core';
import type {
  BriefingAuditRecord,
  BriefingBufferEntry,
  BriefingCoordinator,
  BriefingCoordinatorScope,
  BriefingCounts,
  BriefingDigestState,
  BriefingItem,
  BriefingItemStatus,
  BriefingMemoryEntry,
  BriefingOwnerPrefs,
  BriefingQueueItemStatus,
  BriefingSource,
  BriefingTriageQueueEntry,
  BriefingWatermark,
  InboxFilterRule,
} from './model.ts';
import {
  rowToBuffer,
  rowToWatermark,
  type AppendBufferInput,
  type BriefingBufferRow,
  type BriefingStoreLike,
  type BriefingWatermarkRow,
  type CountBriefingItemsQuery,
  type EnqueueTriageInput,
  type ExpectedActiveItemTarget,
  type IngestInboxMessageResult,
  type ListBriefingItemsQuery,
  type MarkReviewItemsDoneResult,
  type RecordAuditInput,
  type ResolveItemsBySessionOptions,
  type SkipQueuedTriageBySessionOptions,
  type TriageQueueCounts,
  type UpdateItemTriagePatch,
  type UpsertBriefingItemInput,
  type UpsertMemoryInput,
} from './store-schema.ts';
import {
  initSqliteBriefingSchema,
  SqliteBriefingCoordinatorRepo,
} from './store-sqlite-coordinators.ts';
import { SqliteBriefingInboxRepo } from './store-sqlite-inbox.ts';
import { SqliteBriefingItemsRepo } from './store-sqlite-items.ts';
import { SqliteBriefingSyncRepo } from './store-sqlite-sync.ts';

export class SqliteBriefingStore implements BriefingStoreLike {
  private readonly db: DatabaseSync;
  private readonly coords: SqliteBriefingCoordinatorRepo;
  private readonly items: SqliteBriefingItemsRepo;
  private readonly inbox: SqliteBriefingInboxRepo;
  private readonly sync: SqliteBriefingSyncRepo;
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
    this.items = new SqliteBriefingItemsRepo(this.db);
    this.inbox = new SqliteBriefingInboxRepo(this.db);
    this.sync = new SqliteBriefingSyncRepo(this.db, this.items, this.inbox);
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
    return this.items.upsertItem(input);
  }
  getItem(ownerId: string, id: string): BriefingItem | undefined {
    this.ensureOpen();
    return this.items.getItem(ownerId, id);
  }
  getItemByDedupeKey(
    ownerId: string,
    coordinatorId: string,
    dedupeKey: string,
  ): BriefingItem | undefined {
    this.ensureOpen();
    return this.items.getItemByDedupeKey(ownerId, coordinatorId, dedupeKey);
  }
  listItems(query: ListBriefingItemsQuery): BriefingItem[] {
    this.ensureOpen();
    return this.items.listItems(query);
  }
  listActiveSessionIds(ownerId: string): string[] {
    this.ensureOpen();
    return this.items.listActiveSessionIds(ownerId);
  }
  listActiveItemsBySessionIds(ownerId: string, sessionIds: readonly string[]): BriefingItem[] {
    this.ensureOpen();
    return this.items.listActiveItemsBySessionIds(ownerId, sessionIds);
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
    return this.items.updateItemStatus(ownerId, id, patch);
  }
  updateItemTriage(
    ownerId: string,
    id: string,
    patch: UpdateItemTriagePatch,
  ): BriefingItem | undefined {
    this.ensureOpen();
    return this.items.updateItemTriage(ownerId, id, patch);
  }
  resolveItemsBySession(
    ownerId: string,
    sessionId: string,
    resolvedBy: string,
    options?: ResolveItemsBySessionOptions,
  ): number {
    this.ensureOpen();
    return this.items.resolveItemsBySession(ownerId, sessionId, resolvedBy, options);
  }
  resolveItemsByIds(
    ownerId: string,
    targets: readonly ExpectedActiveItemTarget[],
    resolvedBy: string,
    resolvedAt: string,
  ): { resolved: number; skippedQueue: number } {
    this.ensureOpen();
    return this.sync.resolveItemsByIds(ownerId, targets, resolvedBy, resolvedAt);
  }
  progressSessionTurn(
    ownerId: string,
    sessionId: string,
    newTurnId: string,
    resolvedBy: string,
    nowIso: string,
    options?: { eventCursor?: number; eventAt?: string },
  ): { resolved: number; skippedQueue: number } {
    this.ensureOpen();
    return this.sync.progressSessionTurn(
      ownerId,
      sessionId,
      newTurnId,
      resolvedBy,
      nowIso,
      options,
    );
  }
  markReviewItemsDone(
    ownerId: string,
    coordinatorIds?: readonly string[],
  ): MarkReviewItemsDoneResult {
    this.ensureOpen();
    return this.items.markReviewItemsDone(ownerId, coordinatorIds);
  }
  wakeSnoozedItems(ownerId: string, nowIso: string): number {
    this.ensureOpen();
    return this.items.wakeSnoozedItems(ownerId, nowIso);
  }
  countItems(ownerId: string, options?: { source?: BriefingSource }): BriefingCounts {
    this.ensureOpen();
    return this.items.countItems(ownerId, options);
  }
  countItemsScoped(query: CountBriefingItemsQuery): BriefingCounts {
    this.ensureOpen();
    return this.items.countItemsScoped(query);
  }
  ingestInboxMessage(
    itemInput: UpsertBriefingItemInput,
    queueInput?: Omit<EnqueueTriageInput, 'itemId'>,
  ): IngestInboxMessageResult {
    this.ensureOpen();
    return this.sync.ingestInboxMessage(itemInput, queueInput);
  }

  listInboxRules(ownerId: string): InboxFilterRule[] {
    this.ensureOpen();
    return this.inbox.listInboxRules(ownerId);
  }
  listAllInboxRules(): InboxFilterRule[] {
    this.ensureOpen();
    return this.inbox.listAllInboxRules();
  }
  getInboxRulesVersion(ownerId?: string): string {
    this.ensureOpen();
    return this.inbox.getInboxRulesVersion(ownerId);
  }
  getInboxRule(ownerId: string, id: string): InboxFilterRule | undefined {
    this.ensureOpen();
    return this.inbox.getInboxRule(ownerId, id);
  }
  saveInboxRule(rule: InboxFilterRule): InboxFilterRule {
    this.ensureOpen();
    return this.inbox.saveInboxRule(rule);
  }
  deleteInboxRule(ownerId: string, id: string): boolean {
    this.ensureOpen();
    return this.inbox.deleteInboxRule(ownerId, id);
  }
  enqueueTriageItem(input: EnqueueTriageInput): {
    inserted: boolean;
    entry?: BriefingTriageQueueEntry;
  } {
    this.ensureOpen();
    return this.inbox.enqueueTriageItem(input);
  }
  listTriageQueue(
    ownerId: string,
    coordinatorId: string,
    statuses?: readonly BriefingQueueItemStatus[],
    limit?: number,
  ): BriefingTriageQueueEntry[] {
    this.ensureOpen();
    return this.inbox.listTriageQueue(ownerId, coordinatorId, statuses, limit);
  }
  getTriageQueueCounts(ownerId: string, coordinatorId: string): TriageQueueCounts {
    this.ensureOpen();
    return this.inbox.getTriageQueueCounts(ownerId, coordinatorId);
  }
  listDistinctQueuedCoordinators(): Array<{ ownerId: string; coordinatorId: string }> {
    this.ensureOpen();
    return this.inbox.listDistinctQueuedCoordinators();
  }
  listTriageBatchByBatchId(ownerId: string, batchId: string): BriefingTriageQueueEntry[] {
    this.ensureOpen();
    return this.inbox.listTriageBatchByBatchId(ownerId, batchId);
  }
  listStaleProcessingEntries(): BriefingTriageQueueEntry[] {
    this.ensureOpen();
    return this.inbox.listStaleProcessingEntries();
  }
  claimTriageBatch(
    ownerId: string,
    coordinatorId: string,
    batchId: string,
    dispatchRequestId: string,
    limit: number,
    nowIso: string,
    options?: { ignoreAvailableAt?: boolean },
  ): BriefingTriageQueueEntry[] {
    this.ensureOpen();
    return this.inbox.claimTriageBatch(
      ownerId,
      coordinatorId,
      batchId,
      dispatchRequestId,
      limit,
      nowIso,
      options,
    );
  }
  completeTriageBatch(
    ownerId: string,
    coordinatorId: string,
    ids: readonly string[],
    nowIso: string,
    status?: 'done' | 'skipped',
  ): number {
    this.ensureOpen();
    return this.inbox.completeTriageBatch(ownerId, coordinatorId, ids, nowIso, status);
  }
  requeueOrFailTriageBatch(
    ownerId: string,
    coordinatorId: string,
    ids: readonly string[],
    error: string,
    maxAttempts: number,
    nextAvailableAt: string,
    nowIso: string,
  ): { requeued: string[]; failed: string[] } {
    this.ensureOpen();
    return this.inbox.requeueOrFailTriageBatch(
      ownerId,
      coordinatorId,
      ids,
      error,
      maxAttempts,
      nextAvailableAt,
      nowIso,
    );
  }
  skipQueuedTriageBySession(
    ownerId: string,
    sessionId: string,
    nowIso: string,
    options?: SkipQueuedTriageBySessionOptions,
  ): number {
    this.ensureOpen();
    return this.inbox.skipQueuedTriageBySession(ownerId, sessionId, nowIso, options);
  }
  skipQueuedTriageByItem(
    ownerId: string,
    itemId: string,
    nowIso: string,
    options?: { onlyQueued?: boolean },
  ): number {
    this.ensureOpen();
    return this.inbox.skipQueuedTriageByItem(ownerId, itemId, nowIso, options);
  }
  pruneCompletedTriageQueue(olderThanIso: string): number {
    this.ensureOpen();
    return this.inbox.pruneCompletedTriageQueue(olderThanIso);
  }
  rebindUnassignedTriageQueue(
    ownerId: string,
    targetCoordinatorId: string,
    nowIso: string,
    scope?: BriefingCoordinatorScope,
  ): number {
    this.ensureOpen();
    return this.inbox.rebindUnassignedTriageQueue(ownerId, targetCoordinatorId, nowIso, scope);
  }
  recoverStaleProcessingTriage(
    maxAttempts: number,
    nowIso: string,
  ): { recovered: number; failedItemIds: Array<{ ownerId: string; itemId: string }> } {
    this.ensureOpen();
    return this.inbox.recoverStaleProcessingTriage(maxAttempts, nowIso);
  }
  retryTriageItem(ownerId: string, itemId: string, coordinatorId: string, nowIso: string): boolean {
    this.ensureOpen();
    return this.inbox.retryTriageItem(ownerId, itemId, coordinatorId, nowIso);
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
    this.db
      .prepare(
        `INSERT INTO briefing_watermarks (owner_id, coordinator_id, session_id, last_processed_turn_id, last_event_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(coordinator_id, session_id) DO UPDATE SET
           owner_id = excluded.owner_id, last_processed_turn_id = excluded.last_processed_turn_id,
           last_event_at = excluded.last_event_at, updated_at = excluded.updated_at`,
      )
      .run(
        ownerId,
        coordinatorId,
        sessionId,
        lastProcessedTurnId,
        lastEventAt,
        new Date().toISOString(),
      );
    return this.getWatermark(ownerId, coordinatorId, sessionId)!;
  }

  appendBuffer(input: AppendBufferInput): { inserted: boolean; entry?: BriefingBufferEntry } {
    this.ensureOpen();
    const id = randomUUID();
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
        new Date().toISOString(),
      );
    if (!res.changes) return { inserted: false };
    const row = this.queryOne<BriefingBufferRow>('SELECT * FROM briefing_buffer WHERE id = ?', id)!;
    return { inserted: true, entry: rowToBuffer(row) };
  }

  listUnconsumedBuffer(ownerId: string, coordinatorId: string, limit = 50): BriefingBufferEntry[] {
    this.ensureOpen();
    return this.queryAll<BriefingBufferRow>(
      `SELECT * FROM briefing_buffer WHERE owner_id = ? AND coordinator_id = ? AND consumed_at IS NULL ORDER BY created_at ASC LIMIT ?`,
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
    const ph = ids.map(() => '?').join(', ');
    const res = this.db
      .prepare(
        `UPDATE briefing_buffer SET consumed_at = ?
          WHERE owner_id = ? AND coordinator_id = ? AND consumed_at IS NULL AND id IN (${ph})`,
      )
      .run(consumedAt, ownerId, coordinatorId, ...ids);
    return Number(res.changes ?? 0);
  }

  listMemories(ownerId: string, coordinatorId: string): BriefingMemoryEntry[] {
    this.ensureOpen();
    return this.coords.listMemories(ownerId, coordinatorId);
  }
  upsertMemory(input: UpsertMemoryInput): BriefingMemoryEntry {
    this.ensureOpen();
    return this.coords.upsertMemory(input);
  }
  deleteMemory(ownerId: string, coordinatorId: string, key: string): boolean {
    this.ensureOpen();
    return this.coords.deleteMemory(ownerId, coordinatorId, key);
  }
  recordAudit(input: RecordAuditInput): BriefingAuditRecord {
    this.ensureOpen();
    return this.coords.recordAudit(input);
  }
  listAudits(ownerId: string, coordinatorId: string, limit = 50): BriefingAuditRecord[] {
    this.ensureOpen();
    return this.coords.listAudits(ownerId, coordinatorId, limit);
  }
}
