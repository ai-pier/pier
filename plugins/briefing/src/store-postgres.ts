import { createHash, randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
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
import type { PostgresBriefingV4Tables } from './store-migrations-v4.ts';
import {
  PostgresBriefingCoordinatorRepo,
  runPostgresBriefingMigrations,
} from './store-postgres-coordinators.ts';
import { PostgresBriefingInboxRepo } from './store-postgres-inbox.ts';
import { PostgresBriefingItemsRepo } from './store-postgres-items.ts';
import {
  memoryCreateCandidateKey,
  rowToAudit,
  rowToBuffer,
  rowToMemory,
  rowToWatermark,
  type AppendBufferInput,
  type BriefingAuditRow,
  type BriefingBufferRow,
  type BriefingMemoryRow,
  type BriefingStoreLike,
  type BriefingWatermarkRow,
  type CountBriefingItemsQuery,
  type EnqueueTriageInput,
  type IngestInboxMessageResult,
  type ListBriefingItemsQuery,
  type RecordAuditInput,
  type ResolveItemsBySessionOptions,
  type SkipQueuedTriageBySessionOptions,
  type TriageQueueCounts,
  type UpdateItemTriagePatch,
  type UpsertBriefingItemInput,
  type UpsertMemoryInput,
} from './store-schema.ts';

const VALID_SCHEMA_RE = /^[a-z_][a-z0-9_]{0,62}$/i;

function validateSchema(raw: string): string {
  const trimmed = raw.trim();
  if (!VALID_SCHEMA_RE.test(trimmed)) {
    throw new Error(`Invalid PostgreSQL schema "${raw}" for briefing plugin`);
  }
  return trimmed;
}

function qt(schema: string, table: string): string {
  return `"${schema}"."${table}"`;
}

function advisoryLockKey(scope: string): string {
  const digest = createHash('sha256').update(`ai-pier:plugin:briefing:${scope}`).digest();
  return digest.readBigInt64BE(0).toString();
}

export class PostgresBriefingStore implements BriefingStoreLike {
  private readonly db: PluginPostgresDatabaseContext;
  private readonly schema: string;
  private readonly migrationsTable: string;
  private readonly t: PostgresBriefingV4Tables;
  private readonly coords: PostgresBriefingCoordinatorRepo;
  private readonly items: PostgresBriefingItemsRepo;
  private readonly inbox: PostgresBriefingInboxRepo;
  private initialized = false;
  private closed = false;

  constructor(db: PluginPostgresDatabaseContext) {
    this.db = db;
    this.schema = validateSchema(db.schema);
    this.migrationsTable = qt(this.schema, 'pier_plugin_migrations');
    this.t = {
      configs: qt(this.schema, 'pier_briefing_configs'),
      ownerPrefs: qt(this.schema, 'pier_briefing_owner_prefs'),
      coordinators: qt(this.schema, 'pier_briefing_coordinators'),
      digests: qt(this.schema, 'pier_briefing_digests'),
      items: qt(this.schema, 'pier_briefing_items'),
      watermarks: qt(this.schema, 'pier_briefing_watermarks'),
      buffer: qt(this.schema, 'pier_briefing_buffer'),
      memories: qt(this.schema, 'pier_briefing_memories'),
      audits: qt(this.schema, 'pier_briefing_audits'),
      inboxRules: qt(this.schema, 'pier_briefing_inbox_rules'),
      triageQueue: qt(this.schema, 'pier_briefing_triage_queue'),
    };
    this.coords = new PostgresBriefingCoordinatorRepo(db, this.t);
    this.items = new PostgresBriefingItemsRepo(db, this.t);
    this.inbox = new PostgresBriefingInboxRepo(db, this.t);
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new PierError('briefing_store_closed', 'Briefing store is already closed.', 500);
    }
    if (!this.initialized) {
      throw new Error('PostgresBriefingStore has not been initialized; call await store.init()');
    }
  }

  async init(): Promise<void> {
    if (this.closed) {
      throw new PierError('briefing_store_closed', 'Briefing store is already closed.', 500);
    }
    if (this.initialized) return;
    const lockKey = advisoryLockKey(`migrations:${this.schema}`);
    await this.db.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockKey]);
      if (this.schema !== 'public') {
        await tx.query(`CREATE SCHEMA IF NOT EXISTS "${this.schema}"`);
      }
      await tx.query(
        `CREATE TABLE IF NOT EXISTS ${this.migrationsTable} (
          plugin_id TEXT NOT NULL, version INTEGER NOT NULL, name TEXT NOT NULL,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (plugin_id, version)
        )`,
      );
      await runPostgresBriefingMigrations(tx, this.migrationsTable, this.t);
    });
    this.initialized = true;
  }

  close(): void {
    this.closed = true;
  }

  getOwnerPrefs(ownerId: string): Promise<BriefingOwnerPrefs> {
    this.ensureOpen();
    return this.coords.getOwnerPrefs(ownerId);
  }
  saveOwnerPrefs(prefs: BriefingOwnerPrefs): Promise<BriefingOwnerPrefs> {
    this.ensureOpen();
    return this.coords.saveOwnerPrefs(prefs);
  }
  listKnownOwners(): Promise<string[]> {
    this.ensureOpen();
    return this.coords.listKnownOwners();
  }
  listCoordinators(ownerId: string): Promise<BriefingCoordinator[]> {
    this.ensureOpen();
    return this.coords.listCoordinators(ownerId);
  }
  listAllCoordinators(): Promise<BriefingCoordinator[]> {
    this.ensureOpen();
    return this.coords.listAllCoordinators();
  }
  getCoordinator(ownerId: string, id: string): Promise<BriefingCoordinator | undefined> {
    this.ensureOpen();
    return this.coords.getCoordinator(ownerId, id);
  }
  findCoordinatorsBySessionId(sessionId: string): Promise<BriefingCoordinator[]> {
    this.ensureOpen();
    return this.coords.findCoordinatorsBySessionId(sessionId);
  }
  saveCoordinator(coord: BriefingCoordinator): Promise<BriefingCoordinator> {
    this.ensureOpen();
    return this.coords.saveCoordinator(coord);
  }
  deleteCoordinator(ownerId: string, id: string): Promise<boolean> {
    this.ensureOpen();
    return this.coords.deleteCoordinator(ownerId, id);
  }
  getDigestState(ownerId: string, coordinatorId: string): Promise<BriefingDigestState> {
    this.ensureOpen();
    return this.coords.getDigestState(ownerId, coordinatorId);
  }
  saveDigestState(coordinatorId: string, state: BriefingDigestState): Promise<BriefingDigestState> {
    this.ensureOpen();
    return this.coords.saveDigestState(coordinatorId, state);
  }

  upsertItem(input: UpsertBriefingItemInput): Promise<BriefingItem> {
    this.ensureOpen();
    return this.items.upsertItem(input);
  }
  getItem(ownerId: string, id: string): Promise<BriefingItem | undefined> {
    this.ensureOpen();
    return this.items.getItem(ownerId, id);
  }
  getItemByDedupeKey(
    ownerId: string,
    coordinatorId: string,
    dedupeKey: string,
  ): Promise<BriefingItem | undefined> {
    this.ensureOpen();
    return this.items.getItemByDedupeKey(ownerId, coordinatorId, dedupeKey);
  }
  listItems(query: ListBriefingItemsQuery): Promise<BriefingItem[]> {
    this.ensureOpen();
    return this.items.listItems(query);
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
  ): Promise<BriefingItem | undefined> {
    this.ensureOpen();
    return this.items.updateItemStatus(ownerId, id, patch);
  }
  updateItemTriage(
    ownerId: string,
    id: string,
    patch: UpdateItemTriagePatch,
  ): Promise<BriefingItem | undefined> {
    this.ensureOpen();
    return this.items.updateItemTriage(ownerId, id, patch);
  }
  resolveItemsBySession(
    ownerId: string,
    sessionId: string,
    resolvedBy: string,
    options?: ResolveItemsBySessionOptions,
  ): Promise<number> {
    this.ensureOpen();
    return this.items.resolveItemsBySession(ownerId, sessionId, resolvedBy, options);
  }
  markReviewItemsDone(ownerId: string, coordinatorIds?: readonly string[]): Promise<number> {
    this.ensureOpen();
    return this.items.markReviewItemsDone(ownerId, coordinatorIds);
  }
  wakeSnoozedItems(ownerId: string, nowIso: string): Promise<number> {
    this.ensureOpen();
    return this.items.wakeSnoozedItems(ownerId, nowIso);
  }
  countItems(ownerId: string, options?: { source?: BriefingSource }): Promise<BriefingCounts> {
    this.ensureOpen();
    return this.items.countItems(ownerId, options);
  }
  countItemsScoped(query: CountBriefingItemsQuery): Promise<BriefingCounts> {
    this.ensureOpen();
    return this.items.countItemsScoped(query);
  }
  ingestInboxMessage(
    itemInput: UpsertBriefingItemInput,
    queueInput?: Omit<EnqueueTriageInput, 'itemId'>,
  ): Promise<IngestInboxMessageResult> {
    this.ensureOpen();
    return this.inbox.ingestInboxMessage(itemInput, queueInput);
  }

  listInboxRules(ownerId: string): Promise<InboxFilterRule[]> {
    this.ensureOpen();
    return this.inbox.listInboxRules(ownerId);
  }
  listAllInboxRules(): Promise<InboxFilterRule[]> {
    this.ensureOpen();
    return this.inbox.listAllInboxRules();
  }
  getInboxRule(ownerId: string, id: string): Promise<InboxFilterRule | undefined> {
    this.ensureOpen();
    return this.inbox.getInboxRule(ownerId, id);
  }
  saveInboxRule(rule: InboxFilterRule): Promise<InboxFilterRule> {
    this.ensureOpen();
    return this.inbox.saveInboxRule(rule);
  }
  deleteInboxRule(ownerId: string, id: string): Promise<boolean> {
    this.ensureOpen();
    return this.inbox.deleteInboxRule(ownerId, id);
  }
  enqueueTriageItem(
    input: EnqueueTriageInput,
  ): Promise<{ inserted: boolean; entry?: BriefingTriageQueueEntry }> {
    this.ensureOpen();
    return this.inbox.enqueueTriageItem(input);
  }
  listTriageQueue(
    ownerId: string,
    coordinatorId: string,
    statuses?: readonly BriefingQueueItemStatus[],
    limit?: number,
  ): Promise<BriefingTriageQueueEntry[]> {
    this.ensureOpen();
    return this.inbox.listTriageQueue(ownerId, coordinatorId, statuses, limit);
  }
  getTriageQueueCounts(ownerId: string, coordinatorId: string): Promise<TriageQueueCounts> {
    this.ensureOpen();
    return this.inbox.getTriageQueueCounts(ownerId, coordinatorId);
  }
  listDistinctQueuedCoordinators(): Promise<Array<{ ownerId: string; coordinatorId: string }>> {
    this.ensureOpen();
    return this.inbox.listDistinctQueuedCoordinators();
  }
  listTriageBatchByBatchId(ownerId: string, batchId: string): Promise<BriefingTriageQueueEntry[]> {
    this.ensureOpen();
    return this.inbox.listTriageBatchByBatchId(ownerId, batchId);
  }
  listStaleProcessingEntries(): Promise<BriefingTriageQueueEntry[]> {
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
  ): Promise<BriefingTriageQueueEntry[]> {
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
  ): Promise<number> {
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
  ): Promise<{ requeued: string[]; failed: string[] }> {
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
  ): Promise<number> {
    this.ensureOpen();
    return this.inbox.skipQueuedTriageBySession(ownerId, sessionId, nowIso, options);
  }
  skipQueuedTriageByItem(ownerId: string, itemId: string, nowIso: string): Promise<number> {
    this.ensureOpen();
    return this.inbox.skipQueuedTriageByItem(ownerId, itemId, nowIso);
  }
  rebindUnassignedTriageQueue(
    ownerId: string,
    targetCoordinatorId: string,
    nowIso: string,
    scope?: BriefingCoordinatorScope,
  ): Promise<number> {
    this.ensureOpen();
    return this.inbox.rebindUnassignedTriageQueue(ownerId, targetCoordinatorId, nowIso, scope);
  }
  recoverStaleProcessingTriage(
    maxAttempts: number,
    nowIso: string,
  ): Promise<{ recovered: number; failedItemIds: Array<{ ownerId: string; itemId: string }> }> {
    this.ensureOpen();
    return this.inbox.recoverStaleProcessingTriage(maxAttempts, nowIso);
  }
  retryTriageItem(
    ownerId: string,
    itemId: string,
    coordinatorId: string,
    nowIso: string,
  ): Promise<boolean> {
    this.ensureOpen();
    return this.inbox.retryTriageItem(ownerId, itemId, coordinatorId, nowIso);
  }

  async getWatermark(
    ownerId: string,
    coordinatorId: string,
    sessionId: string,
  ): Promise<BriefingWatermark | undefined> {
    this.ensureOpen();
    const res = await this.db.query<BriefingWatermarkRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.watermarks} WHERE owner_id = $1 AND coordinator_id = $2 AND session_id = $3`,
      [ownerId, coordinatorId, sessionId],
    );
    return res.rows[0] ? rowToWatermark(res.rows[0]) : undefined;
  }

  async setWatermark(
    ownerId: string,
    coordinatorId: string,
    sessionId: string,
    lastProcessedTurnId: string,
    lastEventAt: string,
  ): Promise<BriefingWatermark> {
    this.ensureOpen();
    const res = await this.db.query<BriefingWatermarkRow & Record<string, unknown>>(
      `INSERT INTO ${this.t.watermarks} (owner_id, coordinator_id, session_id, last_processed_turn_id, last_event_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (coordinator_id, session_id) DO UPDATE SET
         owner_id = EXCLUDED.owner_id, last_processed_turn_id = EXCLUDED.last_processed_turn_id,
         last_event_at = EXCLUDED.last_event_at, updated_at = EXCLUDED.updated_at RETURNING *`,
      [
        ownerId,
        coordinatorId,
        sessionId,
        lastProcessedTurnId,
        lastEventAt,
        new Date().toISOString(),
      ],
    );
    return rowToWatermark(res.rows[0]!);
  }

  async appendBuffer(
    input: AppendBufferInput,
  ): Promise<{ inserted: boolean; entry?: BriefingBufferEntry }> {
    this.ensureOpen();
    const res = await this.db.query<BriefingBufferRow & Record<string, unknown>>(
      `INSERT INTO ${this.t.buffer} (id, owner_id, coordinator_id, session_id, session_title, group_id, group_title, turn_id, excerpt, event_at, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (coordinator_id, session_id, turn_id) DO NOTHING RETURNING *`,
      [
        randomUUID(),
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
      ],
    );
    return res.rows[0] ? { inserted: true, entry: rowToBuffer(res.rows[0]) } : { inserted: false };
  }

  async listUnconsumedBuffer(
    ownerId: string,
    coordinatorId: string,
    limit = 50,
  ): Promise<BriefingBufferEntry[]> {
    this.ensureOpen();
    const res = await this.db.query<BriefingBufferRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.buffer} WHERE owner_id = $1 AND coordinator_id = $2 AND consumed_at IS NULL ORDER BY created_at ASC LIMIT $3`,
      [ownerId, coordinatorId, Math.max(1, Math.min(200, limit))],
    );
    return res.rows.map(rowToBuffer);
  }

  async countUnconsumedBuffer(ownerId: string, coordinatorId: string): Promise<number> {
    this.ensureOpen();
    const res = await this.db.query<{ cnt: string | number }>(
      `SELECT COUNT(*) AS cnt FROM ${this.t.buffer} WHERE owner_id = $1 AND coordinator_id = $2 AND consumed_at IS NULL`,
      [ownerId, coordinatorId],
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  async markBufferConsumed(
    ownerId: string,
    coordinatorId: string,
    ids: readonly string[],
    consumedAt: string,
  ): Promise<number> {
    this.ensureOpen();
    if (ids.length === 0) return 0;
    const ph = ids.map((_, idx) => `$${idx + 4}`).join(', ');
    const res = await this.db.query(
      `UPDATE ${this.t.buffer} SET consumed_at = $1 WHERE owner_id = $2 AND coordinator_id = $3 AND consumed_at IS NULL AND id IN (${ph})`,
      [consumedAt, ownerId, coordinatorId, ...ids],
    );
    return res.rowCount ?? 0;
  }

  async listMemories(ownerId: string, coordinatorId: string): Promise<BriefingMemoryEntry[]> {
    this.ensureOpen();
    const res = await this.db.query<BriefingMemoryRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.memories} WHERE owner_id = $1 AND coordinator_id = $2 ORDER BY updated_at DESC, key ASC`,
      [ownerId, coordinatorId],
    );
    return res.rows.map(rowToMemory);
  }

  async upsertMemory(input: UpsertMemoryInput): Promise<BriefingMemoryEntry> {
    this.ensureOpen();
    const now = new Date().toISOString();
    if (input.createOnly) {
      for (let attempt = 0; attempt < 64; attempt += 1) {
        const candidateKey = memoryCreateCandidateKey(input.key, attempt);
        const res = await this.db.query<BriefingMemoryRow & Record<string, unknown>>(
          `INSERT INTO ${this.t.memories} (id, owner_id, coordinator_id, key, title, content, updated_by, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)
           ON CONFLICT (owner_id, coordinator_id, key) DO NOTHING RETURNING *`,
          [
            randomUUID(),
            input.ownerId,
            input.coordinatorId,
            candidateKey,
            input.title,
            input.content,
            input.updatedBy,
            now,
          ],
        );
        if (res.rows[0]) return rowToMemory(res.rows[0]);
      }
      throw new PierError('conflict', 'Unable to allocate a unique memory key.', 409);
    }
    const res = await this.db.query<BriefingMemoryRow & Record<string, unknown>>(
      `INSERT INTO ${this.t.memories} (id, owner_id, coordinator_id, key, title, content, updated_by, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)
       ON CONFLICT (owner_id, coordinator_id, key) DO UPDATE SET
         title = EXCLUDED.title, content = EXCLUDED.content, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at RETURNING *`,
      [
        randomUUID(),
        input.ownerId,
        input.coordinatorId,
        input.key,
        input.title,
        input.content,
        input.updatedBy,
        now,
      ],
    );
    return rowToMemory(res.rows[0]!);
  }

  async deleteMemory(ownerId: string, coordinatorId: string, key: string): Promise<boolean> {
    this.ensureOpen();
    const res = await this.db.query(
      `DELETE FROM ${this.t.memories} WHERE owner_id = $1 AND coordinator_id = $2 AND key = $3`,
      [ownerId, coordinatorId, key],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async recordAudit(input: RecordAuditInput): Promise<BriefingAuditRecord> {
    this.ensureOpen();
    const res = await this.db.query<BriefingAuditRow & Record<string, unknown>>(
      `INSERT INTO ${this.t.audits} (id, owner_id, coordinator_id, session_id, session_title, action, summary, request_id, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [
        randomUUID(),
        input.ownerId,
        input.coordinatorId,
        input.sessionId ?? null,
        input.sessionTitle ?? null,
        input.action,
        input.summary,
        input.requestId ?? null,
        new Date().toISOString(),
      ],
    );
    return rowToAudit(res.rows[0]!);
  }

  async listAudits(
    ownerId: string,
    coordinatorId: string,
    limit = 50,
  ): Promise<BriefingAuditRecord[]> {
    this.ensureOpen();
    const res = await this.db.query<BriefingAuditRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.audits} WHERE owner_id = $1 AND coordinator_id = $2 ORDER BY created_at DESC LIMIT $3`,
      [ownerId, coordinatorId, Math.max(1, Math.min(200, limit))],
    );
    return res.rows.map(rowToAudit);
  }
}
