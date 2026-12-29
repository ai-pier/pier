import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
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
import {
  rowToItem,
  type BriefingItemRow,
  type CountBriefingItemsQuery,
  type ListBriefingItemsQuery,
  type ResolveItemsBySessionOptions,
  type UpdateItemTriagePatch,
  type UpsertBriefingItemInput,
} from './store-schema.ts';

const BUCKET_ORDER_SQL =
  "CASE bucket WHEN 'action_needed' THEN 0 WHEN 'review' THEN 1 WHEN 'filtered' THEN 2 ELSE 3 END";

export class SqliteBriefingItemsRepo {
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

  upsertItem(input: UpsertBriefingItemInput): BriefingItem {
    const now = new Date().toISOString();
    const coordId = input.coordinatorId ?? GLOBAL_COORDINATOR_ID;
    const bucket = input.bucket ?? priorityToBucket(input.priority);
    const triageStatus = input.triageStatus ?? 'triaged';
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
            session_id = ?, session_title = ?, group_id = ?, group_title = ?, turn_id = COALESCE(?, turn_id),
            source = ?, bucket = ?, priority = ?, reason = ?, title = ?, summary = ?,
            raw_text = COALESCE(?, raw_text), triage_status = ?, triage_reason = COALESCE(?, triage_reason),
            matched_rule_id = COALESCE(?, matched_rule_id),
            triage_error = ?, suggested_options_json = ?, recommended_action = ?, status = ?,
            snoozed_until = CASE WHEN ? = 'open' AND status != 'open' THEN NULL ELSE snoozed_until END,
            resolved_at = CASE WHEN ? = 'open' THEN NULL ELSE resolved_at END,
            resolved_by = CASE WHEN ? = 'open' THEN NULL ELSE resolved_by END,
            metadata_json = COALESCE(?, metadata_json), updated_at = ?
          WHERE id = ?`,
        )
        .run(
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
          input.triageError === undefined ? (existing.triage_error ?? null) : input.triageError,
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
          id, owner_id, coordinator_id, dedupe_key, session_id, session_title, group_id, group_title, turn_id,
          source, bucket, priority, reason, title, summary, raw_text, triage_status, triage_reason,
          matched_rule_id, triage_error, suggested_options_json, recommended_action, status,
          metadata_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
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
        optionsJson,
        input.recommendedAction ?? null,
        metadataJson,
        now,
        now,
      );
    return this.getItem(input.ownerId, id)!;
  }

  getItem(ownerId: string, id: string): BriefingItem | undefined {
    const row = this.queryOne<BriefingItemRow>(
      'SELECT * FROM briefing_items WHERE owner_id = ? AND id = ?',
      ownerId,
      id,
    );
    return row ? rowToItem(row) : undefined;
  }

  getItemByDedupeKey(
    ownerId: string,
    coordinatorId: string,
    dedupeKey: string,
  ): BriefingItem | undefined {
    const row = this.queryOne<BriefingItemRow>(
      'SELECT * FROM briefing_items WHERE owner_id = ? AND coordinator_id = ? AND dedupe_key = ?',
      ownerId,
      coordinatorId,
      dedupeKey,
    );
    return row ? rowToItem(row) : undefined;
  }

  listItems(query: ListBriefingItemsQuery): BriefingItem[] {
    const clauses = ['owner_id = ?'];
    const params: SQLInputValue[] = [query.ownerId];
    if (query.coordinatorId !== undefined) {
      clauses.push('coordinator_id = ?');
      params.push(query.coordinatorId);
    } else if (query.coordinatorIds && query.coordinatorIds.length > 0) {
      clauses.push(`coordinator_id IN (${query.coordinatorIds.map(() => '?').join(', ')})`);
      params.push(...query.coordinatorIds);
    }
    if (query.activeOnly) {
      clauses.push(
        "((bucket = 'auto_handled' AND status IN ('open', 'resolved', 'dismissed')) OR (bucket != 'auto_handled' AND status = 'open'))",
      );
    } else if (query.statuses && query.statuses.length > 0) {
      clauses.push(`status IN (${query.statuses.map(() => '?').join(', ')})`);
      params.push(...query.statuses);
    }
    if (query.bucket) {
      clauses.push('bucket = ?');
      params.push(query.bucket);
    } else if (query.buckets && query.buckets.length > 0) {
      clauses.push(`bucket IN (${query.buckets.map(() => '?').join(', ')})`);
      params.push(...query.buckets);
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
    if (query.visibleSessionIds) {
      if (query.visibleSessionIds.length === 0) return [];
      clauses.push(`session_id IN (${query.visibleSessionIds.map(() => '?').join(', ')})`);
      params.push(...query.visibleSessionIds);
    }
    const safeLimit = Math.max(1, Math.min(briefingLimits.maxListLimit, query.limit ?? 100));
    const safeOffset = Math.max(0, query.offset ?? 0);
    params.push(safeLimit, safeOffset);
    return this.queryAll<BriefingItemRow>(
      `SELECT * FROM briefing_items WHERE ${clauses.join(' AND ')} ORDER BY ${BUCKET_ORDER_SQL} ASC, updated_at DESC LIMIT ? OFFSET ?`,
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
        new Date().toISOString(),
        ownerId,
        id,
      );
    return res.changes ? this.getItem(ownerId, id) : undefined;
  }

  updateItemTriage(
    ownerId: string,
    id: string,
    patch: UpdateItemTriagePatch,
  ): BriefingItem | undefined {
    const existing = this.getItem(ownerId, id);
    if (!existing) return undefined;
    const sets: string[] = [];
    const params: SQLInputValue[] = [];
    const push = (col: string, val: SQLInputValue) => {
      sets.push(`${col} = ?`);
      params.push(val);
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
    if (sets.length === 0) return existing;
    push('updated_at', new Date().toISOString());
    params.push(ownerId, id);
    this.db
      .prepare(`UPDATE briefing_items SET ${sets.join(', ')} WHERE owner_id = ? AND id = ?`)
      .run(...params);
    return this.getItem(ownerId, id);
  }

  resolveItemsBySession(
    ownerId: string,
    sessionId: string,
    resolvedBy: string,
    options?: ResolveItemsBySessionOptions,
  ): number {
    const now = new Date().toISOString();
    const resolvedAt = options?.resolvedAt ?? now;
    const clauses = ['owner_id = ?', 'session_id = ?', "status IN ('open', 'snoozed')"];
    const params: SQLInputValue[] = [resolvedAt, resolvedBy, now, ownerId, sessionId];
    if (options?.onlySource) {
      clauses.push('source = ?');
      params.push(options.onlySource);
    }
    if (options?.reasons && options.reasons.length > 0) {
      clauses.push(`reason IN (${options.reasons.map(() => '?').join(', ')})`);
      params.push(...options.reasons);
    }
    if (options?.excludeTurnId) {
      clauses.push('(turn_id IS NULL OR turn_id != ?)');
      params.push(options.excludeTurnId);
    }
    if (options?.upToIso) {
      clauses.push('created_at <= ?');
      params.push(options.upToIso);
    }
    const res = this.db
      .prepare(
        `UPDATE briefing_items SET status = 'resolved', snoozed_until = NULL, resolved_at = ?, resolved_by = ?, updated_at = ? WHERE ${clauses.join(' AND ')}`,
      )
      .run(...params);
    return Number(res.changes ?? 0);
  }

  markReviewItemsDone(ownerId: string, coordinatorIds?: readonly string[]): number {
    const now = new Date().toISOString();
    const clauses = ['owner_id = ?', "bucket = 'review'", "status = 'open'"];
    const params: SQLInputValue[] = [now, now, ownerId];
    if (coordinatorIds && coordinatorIds.length > 0) {
      clauses.push(`coordinator_id IN (${coordinatorIds.map(() => '?').join(', ')})`);
      params.push(...coordinatorIds);
    }
    const res = this.db
      .prepare(
        `UPDATE briefing_items SET status = 'resolved', resolved_at = ?, resolved_by = 'mark_review_done', updated_at = ? WHERE ${clauses.join(' AND ')}`,
      )
      .run(...params);
    return Number(res.changes ?? 0);
  }

  wakeSnoozedItems(ownerId: string, nowIso: string): number {
    const res = this.db
      .prepare(
        `UPDATE briefing_items SET status = 'open', snoozed_until = NULL, updated_at = ? WHERE owner_id = ? AND status = 'snoozed' AND snoozed_until IS NOT NULL AND snoozed_until <= ?`,
      )
      .run(nowIso, ownerId, nowIso);
    return Number(res.changes ?? 0);
  }

  countItems(ownerId: string, options?: { source?: BriefingSource }): BriefingCounts {
    return this.countItemsScoped({ ownerId, ...(options?.source && { source: options.source }) });
  }

  countItemsScoped(query: CountBriefingItemsQuery): BriefingCounts {
    const clauses = ['owner_id = ?'];
    const params: SQLInputValue[] = [query.ownerId];
    if (query.coordinatorIds && query.coordinatorIds.length > 0) {
      clauses.push(`coordinator_id IN (${query.coordinatorIds.map(() => '?').join(', ')})`);
      params.push(...query.coordinatorIds);
    }
    if (query.source) {
      clauses.push('source = ?');
      params.push(query.source);
    }
    if (query.visibleSessionIds) {
      if (query.visibleSessionIds.length === 0) return createEmptyBriefingCounts();
      clauses.push(`session_id IN (${query.visibleSessionIds.map(() => '?').join(', ')})`);
      params.push(...query.visibleSessionIds);
    }
    const rows = this.queryAll<{
      status: string;
      bucket: string;
      priority: string;
      triage_status: string;
      cnt: number;
    }>(
      `SELECT status, bucket, priority, triage_status, COUNT(*) AS cnt FROM briefing_items WHERE ${clauses.join(' AND ')} GROUP BY status, bucket, priority, triage_status`,
      ...params,
    );
    const counts = createEmptyBriefingCounts();
    for (const row of rows) {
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
