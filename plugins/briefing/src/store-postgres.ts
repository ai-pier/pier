import { createHash, randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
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
import type { PostgresBriefingTables } from './store-migrations.ts';
import {
  PostgresBriefingCoordinatorRepo,
  runPostgresBriefingMigrations,
} from './store-postgres-coordinators.ts';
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

const VALID_SCHEMA_RE = /^[a-z_][a-z0-9_]{0,62}$/i;
const PRIORITY_ORDER_SQL =
  "CASE priority WHEN 'urgent' THEN 0 WHEN 'failed' THEN 1 WHEN 'review' THEN 2 ELSE 3 END";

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
  private readonly t: PostgresBriefingTables;
  private readonly coords: PostgresBriefingCoordinatorRepo;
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
    };
    this.coords = new PostgresBriefingCoordinatorRepo(db, this.t);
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
          plugin_id TEXT NOT NULL,
          version INTEGER NOT NULL,
          name TEXT NOT NULL,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (plugin_id, version)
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

  async upsertItem(input: UpsertBriefingItemInput): Promise<BriefingItem> {
    this.ensureOpen();
    const now = new Date().toISOString();
    const coordId =
      input.source === 'deterministic'
        ? GLOBAL_COORDINATOR_ID
        : (input.coordinatorId ?? GLOBAL_COORDINATOR_ID);
    const res = await this.db.query<BriefingItemRow & Record<string, unknown>>(
      `INSERT INTO ${this.t.items} (
        id, owner_id, coordinator_id, dedupe_key, session_id, session_title, group_id, group_title,
        source, priority, reason, title, summary, suggested_options_json,
        recommended_action, status, metadata_json, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, 'open', $16, $17, $17)
      ON CONFLICT (owner_id, coordinator_id, dedupe_key) DO UPDATE SET
        session_id = EXCLUDED.session_id,
        session_title = EXCLUDED.session_title,
        group_id = EXCLUDED.group_id,
        group_title = EXCLUDED.group_title,
        source = EXCLUDED.source,
        priority = EXCLUDED.priority,
        reason = EXCLUDED.reason,
        title = EXCLUDED.title,
        summary = EXCLUDED.summary,
        suggested_options_json = EXCLUDED.suggested_options_json,
        recommended_action = EXCLUDED.recommended_action,
        status = CASE WHEN $18::boolean AND ${this.t.items}.status IN ('resolved', 'dismissed') THEN 'open' ELSE ${this.t.items}.status END,
        snoozed_until = CASE WHEN $18::boolean AND ${this.t.items}.status IN ('resolved', 'dismissed') THEN NULL ELSE ${this.t.items}.snoozed_until END,
        resolved_at = CASE WHEN $18::boolean AND ${this.t.items}.status IN ('resolved', 'dismissed') THEN NULL ELSE ${this.t.items}.resolved_at END,
        resolved_by = CASE WHEN $18::boolean AND ${this.t.items}.status IN ('resolved', 'dismissed') THEN NULL ELSE ${this.t.items}.resolved_by END,
        metadata_json = COALESCE(EXCLUDED.metadata_json, ${this.t.items}.metadata_json),
        updated_at = EXCLUDED.updated_at
      RETURNING *`,
      [
        randomUUID(),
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
        JSON.stringify(input.suggestedOptions ?? []),
        input.recommendedAction ?? null,
        input.metadata ? JSON.stringify(input.metadata) : null,
        now,
        Boolean(input.reopenIfClosed),
      ],
    );
    return rowToItem(res.rows[0]!);
  }

  async getItem(ownerId: string, id: string): Promise<BriefingItem | undefined> {
    this.ensureOpen();
    const res = await this.db.query<BriefingItemRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.items} WHERE owner_id = $1 AND id = $2`,
      [ownerId, id],
    );
    return res.rows[0] ? rowToItem(res.rows[0]) : undefined;
  }

  async getItemByDedupeKey(
    ownerId: string,
    coordinatorId: string,
    dedupeKey: string,
  ): Promise<BriefingItem | undefined> {
    this.ensureOpen();
    const res = await this.db.query<BriefingItemRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.items} WHERE owner_id = $1 AND coordinator_id = $2 AND dedupe_key = $3`,
      [ownerId, coordinatorId, dedupeKey],
    );
    return res.rows[0] ? rowToItem(res.rows[0]) : undefined;
  }

  async listActiveDeterministicItems(ownerId: string): Promise<BriefingItem[]> {
    this.ensureOpen();
    const res = await this.db.query<BriefingItemRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.items} WHERE owner_id = $1 AND coordinator_id = $2 AND source = 'deterministic' AND status IN ('open', 'snoozed') ORDER BY updated_at DESC`,
      [ownerId, GLOBAL_COORDINATOR_ID],
    );
    return res.rows.map(rowToItem);
  }

  async listItems(query: ListBriefingItemsQuery): Promise<BriefingItem[]> {
    this.ensureOpen();
    const params: unknown[] = [query.ownerId];
    const clauses = ['owner_id = $1'];
    const addParam = (v: unknown) => {
      params.push(v);
      return `$${params.length}`;
    };
    if (query.coordinatorId !== undefined) {
      clauses.push(`coordinator_id = ${addParam(query.coordinatorId)}`);
    } else if (query.coordinatorIds?.length) {
      clauses.push(
        `coordinator_id IN (${query.coordinatorIds.map((c) => addParam(c)).join(', ')})`,
      );
    }
    if (query.statuses?.length) {
      clauses.push(`status IN (${query.statuses.map((s) => addParam(s)).join(', ')})`);
    }
    if (query.priority) clauses.push(`priority = ${addParam(query.priority)}`);
    if (query.source) clauses.push(`source = ${addParam(query.source)}`);
    if (query.groupId) clauses.push(`group_id = ${addParam(query.groupId)}`);
    if (query.sessionId) clauses.push(`session_id = ${addParam(query.sessionId)}`);
    const limitParam = addParam(
      Math.max(1, Math.min(briefingLimits.maxListLimit, query.limit ?? 100)),
    );
    const res = await this.db.query<BriefingItemRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.items}
        WHERE ${clauses.join(' AND ')}
        ORDER BY ${PRIORITY_ORDER_SQL} ASC, updated_at DESC
        LIMIT ${limitParam}`,
      params,
    );
    return res.rows.map(rowToItem);
  }

  async updateItemStatus(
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
    const res = await this.db.query<BriefingItemRow & Record<string, unknown>>(
      `UPDATE ${this.t.items} SET
        status = $1, snoozed_until = $2, resolved_at = $3, resolved_by = $4,
        last_request_id = COALESCE($5, last_request_id), updated_at = $6
      WHERE owner_id = $7 AND id = $8 RETURNING *`,
      [
        patch.status,
        patch.snoozedUntil ?? null,
        patch.resolvedAt ?? null,
        patch.resolvedBy ?? null,
        patch.lastRequestId ?? null,
        new Date().toISOString(),
        ownerId,
        id,
      ],
    );
    return res.rows[0] ? rowToItem(res.rows[0]) : undefined;
  }

  async resolveItemsBySession(
    ownerId: string,
    sessionId: string,
    resolvedBy: string,
    options?: { reasons?: readonly string[]; onlySource?: BriefingSource },
  ): Promise<number> {
    this.ensureOpen();
    const params: unknown[] = [new Date().toISOString(), resolvedBy, ownerId, sessionId];
    const clauses = ['owner_id = $3', 'session_id = $4', "status IN ('open', 'snoozed')"];
    const addParam = (v: unknown) => {
      params.push(v);
      return `$${params.length}`;
    };
    if (options?.onlySource) clauses.push(`source = ${addParam(options.onlySource)}`);
    if (options?.reasons?.length) {
      clauses.push(`reason IN (${options.reasons.map((r) => addParam(r)).join(', ')})`);
    }
    const res = await this.db.query(
      `UPDATE ${this.t.items}
          SET status = 'resolved', snoozed_until = NULL, resolved_at = $1, resolved_by = $2, updated_at = $1
        WHERE ${clauses.join(' AND ')}`,
      params,
    );
    return res.rowCount ?? 0;
  }

  async wakeSnoozedItems(ownerId: string, nowIso: string): Promise<number> {
    this.ensureOpen();
    const res = await this.db.query(
      `UPDATE ${this.t.items}
          SET status = 'open', snoozed_until = NULL, updated_at = $1
        WHERE owner_id = $2 AND status = 'snoozed' AND snoozed_until IS NOT NULL AND snoozed_until <= $1`,
      [nowIso, ownerId],
    );
    return res.rowCount ?? 0;
  }

  async countItems(
    ownerId: string,
    options?: { source?: BriefingSource },
  ): Promise<BriefingCounts> {
    this.ensureOpen();
    const params: unknown[] = [ownerId];
    const clauses = ['owner_id = $1', "status IN ('open', 'snoozed')"];
    if (options?.source) {
      params.push(options.source);
      clauses.push(`source = $${params.length}`);
    }
    const res = await this.db.query<{ status: string; priority: string; cnt: string | number }>(
      `SELECT status, priority, COUNT(*) AS cnt
         FROM ${this.t.items}
        WHERE ${clauses.join(' AND ')}
        GROUP BY status, priority`,
      params,
    );
    const counts: BriefingCounts = {
      urgent: 0,
      review: 0,
      failed: 0,
      digest: 0,
      snoozed: 0,
      actionable: 0,
    };
    for (const row of res.rows) {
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
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (coordinator_id, session_id) DO UPDATE SET
         owner_id = EXCLUDED.owner_id,
         last_processed_turn_id = EXCLUDED.last_processed_turn_id,
         last_event_at = EXCLUDED.last_event_at,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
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
      `INSERT INTO ${this.t.buffer} (
        id, owner_id, coordinator_id, session_id, session_title, group_id, group_title,
        turn_id, excerpt, event_at, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      ON CONFLICT (coordinator_id, session_id, turn_id) DO NOTHING RETURNING *`,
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
      `SELECT * FROM ${this.t.buffer}
        WHERE owner_id = $1 AND coordinator_id = $2 AND consumed_at IS NULL
        ORDER BY created_at ASC LIMIT $3`,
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
    const placeholders = ids.map((_, idx) => `$${idx + 4}`).join(', ');
    const res = await this.db.query(
      `UPDATE ${this.t.buffer} SET consumed_at = $1
        WHERE owner_id = $2 AND coordinator_id = $3 AND consumed_at IS NULL AND id IN (${placeholders})`,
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
    const res = await this.db.query<BriefingMemoryRow & Record<string, unknown>>(
      `INSERT INTO ${this.t.memories} (id, owner_id, coordinator_id, key, title, content, updated_by, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)
       ON CONFLICT (owner_id, coordinator_id, key) DO UPDATE SET
         title = EXCLUDED.title, content = EXCLUDED.content,
         updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at
       RETURNING *`,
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
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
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
