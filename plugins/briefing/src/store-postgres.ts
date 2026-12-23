import { createHash, randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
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
import { buildPostgresInitialStatements, type PostgresBriefingTables } from './store-migrations.ts';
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
  private initialized = false;
  private closed = false;

  constructor(db: PluginPostgresDatabaseContext) {
    this.db = db;
    this.schema = validateSchema(db.schema);
    this.migrationsTable = qt(this.schema, 'pier_plugin_migrations');
    this.t = {
      configs: qt(this.schema, 'pier_briefing_configs'),
      digests: qt(this.schema, 'pier_briefing_digests'),
      items: qt(this.schema, 'pier_briefing_items'),
      watermarks: qt(this.schema, 'pier_briefing_watermarks'),
      buffer: qt(this.schema, 'pier_briefing_buffer'),
      memories: qt(this.schema, 'pier_briefing_memories'),
      audits: qt(this.schema, 'pier_briefing_audits'),
    };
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
      const applied = await tx.query<{ version: number | string }>(
        `SELECT version FROM ${this.migrationsTable} WHERE plugin_id = 'briefing' AND version = 1`,
      );
      if (applied.rows.length === 0) {
        for (const stmt of buildPostgresInitialStatements(this.t)) {
          await tx.query(stmt);
        }
        await tx.query(
          `INSERT INTO ${this.migrationsTable} (plugin_id, version, name)
           VALUES ('briefing', 1, '001_briefing_initial')
           ON CONFLICT (plugin_id, version) DO NOTHING`,
        );
      }
    });
    this.initialized = true;
  }

  close(): void {
    this.closed = true;
  }

  async getConfig(ownerId: string): Promise<BriefingConfig> {
    this.ensureOpen();
    const res = await this.db.query<BriefingConfigRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.configs} WHERE owner_id = $1`,
      [ownerId],
    );
    return res.rows[0]
      ? rowToConfig(res.rows[0])
      : createDefaultBriefingConfig(ownerId, new Date().toISOString());
  }

  async saveConfig(config: BriefingConfig): Promise<BriefingConfig> {
    this.ensureOpen();
    await this.db.query(
      `INSERT INTO ${this.t.configs} (
        owner_id, coordinator_session_id, deterministic_only, debounce_seconds,
        morning_enabled, morning_time, evening_enabled, evening_time,
        custom_cron, timezone, notify_digest_enabled, default_prompt, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      ON CONFLICT (owner_id) DO UPDATE SET
        coordinator_session_id = EXCLUDED.coordinator_session_id,
        deterministic_only = EXCLUDED.deterministic_only,
        debounce_seconds = EXCLUDED.debounce_seconds,
        morning_enabled = EXCLUDED.morning_enabled,
        morning_time = EXCLUDED.morning_time,
        evening_enabled = EXCLUDED.evening_enabled,
        evening_time = EXCLUDED.evening_time,
        custom_cron = EXCLUDED.custom_cron,
        timezone = EXCLUDED.timezone,
        notify_digest_enabled = EXCLUDED.notify_digest_enabled,
        default_prompt = EXCLUDED.default_prompt,
        updated_at = EXCLUDED.updated_at`,
      [
        config.ownerId,
        config.coordinatorSessionId ?? null,
        config.deterministicOnly,
        config.debounceSeconds,
        config.morningEnabled,
        config.morningTime,
        config.eveningEnabled,
        config.eveningTime,
        config.customCron ?? null,
        config.timezone,
        config.notifyDigestEnabled,
        config.defaultPrompt,
        config.updatedAt,
      ],
    );
    return this.getConfig(config.ownerId);
  }

  async listConfiguredOwners(): Promise<string[]> {
    this.ensureOpen();
    const res = await this.db.query<{ owner_id: string }>(
      `SELECT owner_id FROM ${this.t.configs} ORDER BY owner_id ASC`,
    );
    return res.rows.map((r) => r.owner_id);
  }

  async getDigestState(ownerId: string): Promise<BriefingDigestState> {
    this.ensureOpen();
    const res = await this.db.query<BriefingDigestRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.digests} WHERE owner_id = $1`,
      [ownerId],
    );
    return res.rows[0]
      ? rowToDigestState(res.rows[0])
      : createDefaultDigestState(ownerId, new Date().toISOString());
  }

  async saveDigestState(state: BriefingDigestState): Promise<BriefingDigestState> {
    this.ensureOpen();
    await this.db.query(
      `INSERT INTO ${this.t.digests} (
        owner_id, status, last_run_at, last_success_at, last_trigger,
        last_error, last_error_code, consecutive_failures, pending_buffer_count,
        next_scheduled_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      ON CONFLICT (owner_id) DO UPDATE SET
        status = EXCLUDED.status,
        last_run_at = EXCLUDED.last_run_at,
        last_success_at = EXCLUDED.last_success_at,
        last_trigger = EXCLUDED.last_trigger,
        last_error = EXCLUDED.last_error,
        last_error_code = EXCLUDED.last_error_code,
        consecutive_failures = EXCLUDED.consecutive_failures,
        pending_buffer_count = EXCLUDED.pending_buffer_count,
        next_scheduled_at = EXCLUDED.next_scheduled_at,
        updated_at = EXCLUDED.updated_at`,
      [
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
      ],
    );
    return this.getDigestState(state.ownerId);
  }

  async upsertItem(input: UpsertBriefingItemInput): Promise<BriefingItem> {
    this.ensureOpen();
    const now = new Date().toISOString();
    const res = await this.db.query<BriefingItemRow & Record<string, unknown>>(
      `INSERT INTO ${this.t.items} (
        id, owner_id, dedupe_key, session_id, session_title, group_id, group_title,
        source, priority, reason, title, summary, suggested_options_json,
        recommended_action, status, metadata_json, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'open', $15, $16, $16)
      ON CONFLICT (owner_id, dedupe_key) DO UPDATE SET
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
        status = CASE WHEN $17::boolean AND ${this.t.items}.status IN ('resolved', 'dismissed') THEN 'open' ELSE ${this.t.items}.status END,
        snoozed_until = CASE WHEN $17::boolean AND ${this.t.items}.status IN ('resolved', 'dismissed') THEN NULL ELSE ${this.t.items}.snoozed_until END,
        resolved_at = CASE WHEN $17::boolean AND ${this.t.items}.status IN ('resolved', 'dismissed') THEN NULL ELSE ${this.t.items}.resolved_at END,
        resolved_by = CASE WHEN $17::boolean AND ${this.t.items}.status IN ('resolved', 'dismissed') THEN NULL ELSE ${this.t.items}.resolved_by END,
        metadata_json = COALESCE(EXCLUDED.metadata_json, ${this.t.items}.metadata_json),
        updated_at = EXCLUDED.updated_at
      RETURNING *`,
      [
        randomUUID(),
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

  async listItems(query: ListBriefingItemsQuery): Promise<BriefingItem[]> {
    this.ensureOpen();
    const params: unknown[] = [query.ownerId];
    const clauses = ['owner_id = $1'];
    const addParam = (v: unknown) => {
      params.push(v);
      return `$${params.length}`;
    };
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

  async countItems(ownerId: string): Promise<BriefingCounts> {
    this.ensureOpen();
    const res = await this.db.query<{ status: string; priority: string; cnt: string | number }>(
      `SELECT status, priority, COUNT(*) AS cnt
         FROM ${this.t.items}
        WHERE owner_id = $1 AND status IN ('open', 'snoozed')
        GROUP BY status, priority`,
      [ownerId],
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

  async getWatermark(ownerId: string, sessionId: string): Promise<BriefingWatermark | undefined> {
    this.ensureOpen();
    const res = await this.db.query<BriefingWatermarkRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.watermarks} WHERE owner_id = $1 AND session_id = $2`,
      [ownerId, sessionId],
    );
    return res.rows[0] ? rowToWatermark(res.rows[0]) : undefined;
  }

  async setWatermark(
    ownerId: string,
    sessionId: string,
    lastProcessedTurnId: string,
    lastEventAt: string,
  ): Promise<BriefingWatermark> {
    this.ensureOpen();
    const res = await this.db.query<BriefingWatermarkRow & Record<string, unknown>>(
      `INSERT INTO ${this.t.watermarks} (owner_id, session_id, last_processed_turn_id, last_event_at, updated_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (owner_id, session_id) DO UPDATE SET
         last_processed_turn_id = EXCLUDED.last_processed_turn_id,
         last_event_at = EXCLUDED.last_event_at,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [ownerId, sessionId, lastProcessedTurnId, lastEventAt, new Date().toISOString()],
    );
    return rowToWatermark(res.rows[0]!);
  }

  async appendBuffer(
    input: AppendBufferInput,
  ): Promise<{ inserted: boolean; entry?: BriefingBufferEntry }> {
    this.ensureOpen();
    const res = await this.db.query<BriefingBufferRow & Record<string, unknown>>(
      `INSERT INTO ${this.t.buffer} (
        id, owner_id, session_id, session_title, group_id, group_title,
        turn_id, excerpt, event_at, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      ON CONFLICT (owner_id, session_id, turn_id) DO NOTHING RETURNING *`,
      [
        randomUUID(),
        input.ownerId,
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

  async listUnconsumedBuffer(ownerId: string, limit = 50): Promise<BriefingBufferEntry[]> {
    this.ensureOpen();
    const res = await this.db.query<BriefingBufferRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.buffer}
        WHERE owner_id = $1 AND consumed_at IS NULL
        ORDER BY created_at ASC LIMIT $2`,
      [ownerId, Math.max(1, Math.min(200, limit))],
    );
    return res.rows.map(rowToBuffer);
  }

  async countUnconsumedBuffer(ownerId: string): Promise<number> {
    this.ensureOpen();
    const res = await this.db.query<{ cnt: string | number }>(
      `SELECT COUNT(*) AS cnt FROM ${this.t.buffer} WHERE owner_id = $1 AND consumed_at IS NULL`,
      [ownerId],
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  async markBufferConsumed(
    ownerId: string,
    ids: readonly string[],
    consumedAt: string,
  ): Promise<number> {
    this.ensureOpen();
    if (ids.length === 0) return 0;
    const placeholders = ids.map((_, idx) => `$${idx + 3}`).join(', ');
    const res = await this.db.query(
      `UPDATE ${this.t.buffer} SET consumed_at = $1
        WHERE owner_id = $2 AND consumed_at IS NULL AND id IN (${placeholders})`,
      [consumedAt, ownerId, ...ids],
    );
    return res.rowCount ?? 0;
  }

  async listMemories(ownerId: string): Promise<BriefingMemoryEntry[]> {
    this.ensureOpen();
    const res = await this.db.query<BriefingMemoryRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.memories} WHERE owner_id = $1 ORDER BY updated_at DESC, key ASC`,
      [ownerId],
    );
    return res.rows.map(rowToMemory);
  }

  async upsertMemory(input: UpsertMemoryInput): Promise<BriefingMemoryEntry> {
    this.ensureOpen();
    const now = new Date().toISOString();
    const res = await this.db.query<BriefingMemoryRow & Record<string, unknown>>(
      `INSERT INTO ${this.t.memories} (id, owner_id, key, title, content, updated_by, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
       ON CONFLICT (owner_id, key) DO UPDATE SET
         title = EXCLUDED.title, content = EXCLUDED.content,
         updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [randomUUID(), input.ownerId, input.key, input.title, input.content, input.updatedBy, now],
    );
    return rowToMemory(res.rows[0]!);
  }

  async deleteMemory(ownerId: string, key: string): Promise<boolean> {
    this.ensureOpen();
    const res = await this.db.query(
      `DELETE FROM ${this.t.memories} WHERE owner_id = $1 AND key = $2`,
      [ownerId, key],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async recordAudit(input: RecordAuditInput): Promise<BriefingAuditRecord> {
    this.ensureOpen();
    const res = await this.db.query<BriefingAuditRow & Record<string, unknown>>(
      `INSERT INTO ${this.t.audits} (id, owner_id, session_id, session_title, action, summary, request_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [
        randomUUID(),
        input.ownerId,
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

  async listAudits(ownerId: string, limit = 50): Promise<BriefingAuditRecord[]> {
    this.ensureOpen();
    const res = await this.db.query<BriefingAuditRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.audits} WHERE owner_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [ownerId, Math.max(1, Math.min(200, limit))],
    );
    return res.rows.map(rowToAudit);
  }
}
