import { randomUUID } from 'node:crypto';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import {
  briefingLimits,
  createEmptyBriefingCounts,
  GLOBAL_COORDINATOR_ID,
  priorityToBucket,
  type BriefingCounts,
  type BriefingItem,
  type BriefingItemStatus,
  type BriefingSource,
} from './model.ts';
import type { PostgresBriefingV4Tables } from './store-migrations-v4.ts';
import {
  rowToItem,
  type BriefingItemRow,
  type CountBriefingItemsQuery,
  type ListBriefingItemsQuery,
  type MarkReviewItemsDoneResult,
  type ResolveItemsBySessionOptions,
  type UpdateItemTriagePatch,
  type UpsertBriefingItemInput,
} from './store-schema.ts';

const BUCKET_ORDER_SQL =
  "CASE bucket WHEN 'action_needed' THEN 0 WHEN 'review' THEN 1 WHEN 'filtered' THEN 2 ELSE 3 END";

export class PostgresBriefingItemsRepo {
  private readonly db: PluginPostgresDatabaseContext;
  private readonly t: PostgresBriefingV4Tables;

  constructor(db: PluginPostgresDatabaseContext, tables: PostgresBriefingV4Tables) {
    this.db = db;
    this.t = tables;
  }

  async upsertItem(input: UpsertBriefingItemInput): Promise<BriefingItem> {
    const now = new Date().toISOString();
    const coordId = input.coordinatorId ?? GLOBAL_COORDINATOR_ID;
    const bucket = input.bucket ?? priorityToBucket(input.priority);
    const triageStatus = input.triageStatus ?? 'triaged';
    const res = await this.db.query<BriefingItemRow & Record<string, unknown>>(
      `INSERT INTO ${this.t.items} (
        id, owner_id, coordinator_id, dedupe_key, session_id, session_title, group_id, group_title, turn_id,
        source, bucket, priority, reason, title, summary, raw_text, triage_status, triage_reason,
        matched_rule_id, triage_error, suggested_options_json, recommended_action, status,
        active_since, event_cursor, metadata_json, created_at, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,'open',$27,$28,$23,$24,$24)
      ON CONFLICT (owner_id, coordinator_id, dedupe_key) DO UPDATE SET
        session_id = EXCLUDED.session_id, session_title = EXCLUDED.session_title,
        group_id = EXCLUDED.group_id, group_title = EXCLUDED.group_title,
        turn_id = COALESCE(EXCLUDED.turn_id, ${this.t.items}.turn_id),
        source = EXCLUDED.source, bucket = EXCLUDED.bucket, priority = EXCLUDED.priority,
        reason = EXCLUDED.reason, title = EXCLUDED.title, summary = EXCLUDED.summary,
        raw_text = COALESCE(EXCLUDED.raw_text, ${this.t.items}.raw_text),
        triage_status = EXCLUDED.triage_status,
        triage_reason = COALESCE(EXCLUDED.triage_reason, ${this.t.items}.triage_reason),
        matched_rule_id = COALESCE(EXCLUDED.matched_rule_id, ${this.t.items}.matched_rule_id),
        triage_error = CASE WHEN $26::boolean THEN EXCLUDED.triage_error ELSE ${this.t.items}.triage_error END,
        suggested_options_json = EXCLUDED.suggested_options_json,
        recommended_action = EXCLUDED.recommended_action,
        status = CASE WHEN $25::boolean AND ${this.t.items}.status IN ('resolved', 'dismissed') THEN 'open' ELSE ${this.t.items}.status END,
        snoozed_until = CASE WHEN $25::boolean AND ${this.t.items}.status IN ('resolved', 'dismissed') THEN NULL ELSE ${this.t.items}.snoozed_until END,
        resolved_at = CASE WHEN $25::boolean AND ${this.t.items}.status IN ('resolved', 'dismissed') THEN NULL ELSE ${this.t.items}.resolved_at END,
        resolved_by = CASE WHEN $25::boolean AND ${this.t.items}.status IN ('resolved', 'dismissed') THEN NULL ELSE ${this.t.items}.resolved_by END,
        active_since = CASE WHEN $25::boolean AND ${this.t.items}.status IN ('resolved', 'dismissed') THEN COALESCE(EXCLUDED.active_since, EXCLUDED.updated_at) ELSE COALESCE(EXCLUDED.active_since, ${this.t.items}.active_since) END,
        event_cursor = COALESCE(EXCLUDED.event_cursor, ${this.t.items}.event_cursor),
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
        input.turnId ?? null,
        input.source,
        bucket,
        input.priority,
        input.reason,
        input.title,
        input.summary,
        input.rawText ?? null,
        triageStatus,
        input.triageReason ?? null,
        input.matchedRuleId ?? null,
        input.triageError ?? null,
        JSON.stringify(input.suggestedOptions ?? []),
        input.recommendedAction ?? null,
        input.metadata ? JSON.stringify(input.metadata) : null,
        now,
        Boolean(input.reopenIfClosed),
        input.triageError !== undefined,
        input.activeSince ?? null,
        input.eventCursor ?? null,
      ],
    );
    return rowToItem(res.rows[0]!);
  }

  async getItem(ownerId: string, id: string): Promise<BriefingItem | undefined> {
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
    const res = await this.db.query<BriefingItemRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.items} WHERE owner_id = $1 AND coordinator_id = $2 AND dedupe_key = $3`,
      [ownerId, coordinatorId, dedupeKey],
    );
    return res.rows[0] ? rowToItem(res.rows[0]) : undefined;
  }

  async listActiveSessionIds(ownerId: string): Promise<string[]> {
    const res = await this.db.query<{ session_id: string }>(
      `SELECT DISTINCT session_id FROM ${this.t.items} WHERE owner_id = $1 AND status IN ('open', 'snoozed')`,
      [ownerId],
    );
    return res.rows.map((r) => r.session_id);
  }

  async listActiveItemsBySessionIds(
    ownerId: string,
    sessionIds: readonly string[],
  ): Promise<BriefingItem[]> {
    if (sessionIds.length === 0) return [];
    const out: BriefingItem[] = [];
    for (let i = 0; i < sessionIds.length; i += 200) {
      const chunk = sessionIds.slice(i, i + 200);
      const ph = chunk.map((_, idx) => `$${idx + 2}`).join(', ');
      const res = await this.db.query<BriefingItemRow & Record<string, unknown>>(
        `SELECT * FROM ${this.t.items} WHERE owner_id = $1 AND status IN ('open', 'snoozed') AND session_id IN (${ph})`,
        [ownerId, ...chunk],
      );
      for (const row of res.rows) out.push(rowToItem(row));
    }
    return out;
  }

  async listItems(query: ListBriefingItemsQuery): Promise<BriefingItem[]> {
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
    if (query.activeOnly) {
      clauses.push(
        "((bucket = 'auto_handled' AND status IN ('open', 'resolved', 'dismissed')) OR (bucket != 'auto_handled' AND status = 'open'))",
      );
    } else if (query.statuses?.length) {
      clauses.push(`status IN (${query.statuses.map((s) => addParam(s)).join(', ')})`);
    }
    if (query.bucket) {
      clauses.push(`bucket = ${addParam(query.bucket)}`);
    } else if (query.buckets?.length) {
      clauses.push(`bucket IN (${query.buckets.map((b) => addParam(b)).join(', ')})`);
    }
    if (query.priority) clauses.push(`priority = ${addParam(query.priority)}`);
    if (query.source) clauses.push(`source = ${addParam(query.source)}`);
    if (query.groupId) clauses.push(`group_id = ${addParam(query.groupId)}`);
    if (query.sessionId) clauses.push(`session_id = ${addParam(query.sessionId)}`);
    if (query.visibleSessionIds) {
      if (query.visibleSessionIds.length === 0) return [];
      clauses.push(`session_id IN (${query.visibleSessionIds.map((s) => addParam(s)).join(', ')})`);
    }
    const limitParam = addParam(
      Math.max(1, Math.min(briefingLimits.maxListLimit, query.limit ?? 100)),
    );
    const offsetParam = addParam(Math.max(0, query.offset ?? 0));
    const res = await this.db.query<BriefingItemRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.items} WHERE ${clauses.join(' AND ')} ORDER BY ${BUCKET_ORDER_SQL} ASC, updated_at DESC LIMIT ${limitParam} OFFSET ${offsetParam}`,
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

  async updateItemTriage(
    ownerId: string,
    id: string,
    patch: UpdateItemTriagePatch,
  ): Promise<BriefingItem | undefined> {
    const sets: string[] = [];
    const params: unknown[] = [];
    const push = (col: string, val: unknown) => {
      params.push(val);
      sets.push(`${col} = $${params.length}`);
    };
    if (patch.bucket !== undefined) push('bucket', patch.bucket);
    if (patch.priority !== undefined) push('priority', patch.priority);
    if (patch.title !== undefined) push('title', patch.title);
    if (patch.summary !== undefined) push('summary', patch.summary);
    if (patch.triageStatus !== undefined) push('triage_status', patch.triageStatus);
    if (patch.triageReason !== undefined) push('triage_reason', patch.triageReason);
    if (patch.triageError !== undefined) push('triage_error', patch.triageError);
    if (patch.suggestedOptions !== undefined) {
      push('suggested_options_json', JSON.stringify(patch.suggestedOptions));
    }
    if (patch.status !== undefined) push('status', patch.status);
    if (patch.resolvedAt !== undefined) push('resolved_at', patch.resolvedAt);
    if (patch.resolvedBy !== undefined) push('resolved_by', patch.resolvedBy);
    if (patch.activeSince !== undefined) push('active_since', patch.activeSince);
    if (sets.length === 0) {
      const existing = await this.getItem(ownerId, id);
      if (
        patch.onlyIfActive &&
        existing &&
        existing.status !== 'open' &&
        existing.status !== 'snoozed'
      ) {
        return undefined;
      }
      return existing;
    }
    push('updated_at', new Date().toISOString());
    params.push(ownerId, id);
    const guardSql = patch.onlyIfActive ? " AND status IN ('open', 'snoozed')" : '';
    const res = await this.db.query<BriefingItemRow & Record<string, unknown>>(
      `UPDATE ${this.t.items} SET ${sets.join(', ')} WHERE owner_id = $${params.length - 1} AND id = $${params.length}${guardSql} RETURNING *`,
      params,
    );
    return res.rows[0] ? rowToItem(res.rows[0]) : undefined;
  }

  async resolveItemsBySession(
    ownerId: string,
    sessionId: string,
    resolvedBy: string,
    options?: ResolveItemsBySessionOptions,
  ): Promise<number> {
    const now = new Date().toISOString();
    const resolvedAt = options?.resolvedAt ?? now;
    const params: unknown[] = [resolvedAt, resolvedBy, now, ownerId, sessionId];
    const clauses = ['owner_id = $4', 'session_id = $5', "status IN ('open', 'snoozed')"];
    const addParam = (v: unknown) => {
      params.push(v);
      return `$${params.length}`;
    };
    if (options?.onlySource) clauses.push(`source = ${addParam(options.onlySource)}`);
    if (options?.reasons?.length) {
      clauses.push(`reason IN (${options.reasons.map((r) => addParam(r)).join(', ')})`);
    }
    if (options?.excludeTurnId) {
      clauses.push(`(turn_id IS NULL OR turn_id != ${addParam(options.excludeTurnId)})`);
    }
    const res = await this.db.query(
      `UPDATE ${this.t.items} SET status = 'resolved', snoozed_until = NULL, resolved_at = $1, resolved_by = $2, updated_at = $3 WHERE ${clauses.join(' AND ')}`,
      params,
    );
    return res.rowCount ?? 0;
  }

  async markReviewItemsDone(
    ownerId: string,
    coordinatorIds?: readonly string[],
  ): Promise<MarkReviewItemsDoneResult> {
    const now = new Date().toISOString();
    const params: unknown[] = [ownerId];
    const clauses = ['owner_id = $1', "bucket = 'review'", "status = 'open'"];
    if (coordinatorIds && coordinatorIds.length > 0) {
      const ph = coordinatorIds.map((c) => {
        params.push(c);
        return `$${params.length}`;
      });
      clauses.push(`coordinator_id IN (${ph.join(', ')})`);
    }
    return this.db.transaction(async (tx) => {
      const targets = await tx.query<{ id: string; session_id: string }>(
        `SELECT id, session_id FROM ${this.t.items} WHERE ${clauses.join(' AND ')}`,
        params,
      );
      if (targets.rows.length === 0) return { updated: 0, sessionIds: [], itemIds: [] };
      const itemIds = targets.rows.map((r) => r.id);
      const sessionIds = [...new Set(targets.rows.map((r) => r.session_id))];
      let updated = 0;
      for (let i = 0; i < itemIds.length; i += 200) {
        const chunk = itemIds.slice(i, i + 200);
        const ph = chunk.map((_, idx) => `$${idx + 3}`).join(', ');
        const r1 = await tx.query(
          `UPDATE ${this.t.items}
              SET status = 'resolved', resolved_at = $1, resolved_by = 'mark_review_done', updated_at = $1
            WHERE owner_id = $2 AND status = 'open' AND id IN (${ph})`,
          [now, ownerId, ...chunk],
        );
        updated += r1.rowCount ?? 0;
        await tx.query(
          `UPDATE ${this.t.triageQueue}
              SET status = 'skipped', updated_at = $1
            WHERE owner_id = $2 AND status IN ('queued', 'processing') AND item_id IN (${ph})`,
          [now, ownerId, ...chunk],
        );
      }
      return { updated, sessionIds, itemIds };
    });
  }

  async wakeSnoozedItems(ownerId: string, nowIso: string): Promise<number> {
    const res = await this.db.query(
      `UPDATE ${this.t.items} SET status = 'open', snoozed_until = NULL, updated_at = $1 WHERE owner_id = $2 AND status = 'snoozed' AND snoozed_until IS NOT NULL AND snoozed_until <= $1`,
      [nowIso, ownerId],
    );
    return res.rowCount ?? 0;
  }

  async countItems(
    ownerId: string,
    options?: { source?: BriefingSource },
  ): Promise<BriefingCounts> {
    return this.countItemsScoped({ ownerId, ...(options?.source && { source: options.source }) });
  }

  async countItemsScoped(query: CountBriefingItemsQuery): Promise<BriefingCounts> {
    const params: unknown[] = [query.ownerId];
    const clauses = ['owner_id = $1'];
    const addParam = (v: unknown) => {
      params.push(v);
      return `$${params.length}`;
    };
    if (query.coordinatorIds && query.coordinatorIds.length > 0) {
      clauses.push(
        `coordinator_id IN (${query.coordinatorIds.map((c) => addParam(c)).join(', ')})`,
      );
    }
    if (query.source) {
      clauses.push(`source = ${addParam(query.source)}`);
    }
    if (query.visibleSessionIds) {
      if (query.visibleSessionIds.length === 0) return createEmptyBriefingCounts();
      clauses.push(`session_id IN (${query.visibleSessionIds.map((s) => addParam(s)).join(', ')})`);
    }
    const res = await this.db.query<{
      status: string;
      bucket: string;
      priority: string;
      triage_status: string;
      cnt: string | number;
    }>(
      `SELECT status, bucket, priority, triage_status, COUNT(*) AS cnt FROM ${this.t.items} WHERE ${clauses.join(' AND ')} GROUP BY status, bucket, priority, triage_status`,
      params,
    );
    const counts = createEmptyBriefingCounts();
    for (const row of res.rows) {
      const n = Number(row.cnt);
      if (row.status === 'resolved' || row.status === 'dismissed') {
        counts.done += n;
        if (row.bucket === 'auto_handled') counts.autoHandled += n;
        continue;
      }
      if (row.status === 'snoozed') {
        counts.snoozed += n;
        continue;
      }
      if (row.triage_status === 'queued' || row.triage_status === 'triaging') {
        counts.pendingTriage += n;
      }
      if (row.bucket === 'action_needed') {
        counts.actionNeeded += n;
        if (row.priority === 'failed') counts.failed += n;
        else counts.urgent += n;
      } else if (row.bucket === 'review') {
        counts.review += n;
      } else if (row.bucket === 'filtered') {
        counts.filtered += n;
        counts.digest += n;
      } else if (row.bucket === 'auto_handled') {
        counts.autoHandled += n;
      }
    }
    counts.actionable = counts.actionNeeded;
    return counts;
  }
}
