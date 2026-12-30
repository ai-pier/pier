import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { parseAncestorGroupIdsFromMetadataJson } from './coordinator-mutex.ts';
import {
  GLOBAL_COORDINATOR_ID,
  matchesCoordinatorScope,
  type BriefingCoordinatorScope,
  type BriefingQueueItemStatus,
  type BriefingTriageQueueEntry,
  type InboxFilterRule,
} from './model.ts';
import {
  inboxRuleToConfigJson,
  rowToInboxRule,
  rowToTriageQueueEntry,
  type BriefingInboxRuleRow,
  type BriefingTriageQueueRow,
  type EnqueueTriageInput,
  type SkipQueuedTriageBySessionOptions,
  type TriageQueueCounts,
} from './store-schema.ts';

export class SqliteBriefingInboxRepo {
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

  listInboxRules(ownerId: string): InboxFilterRule[] {
    return this.queryAll<BriefingInboxRuleRow>(
      'SELECT * FROM briefing_inbox_rules WHERE owner_id = ? ORDER BY priority ASC, created_at ASC, id ASC',
      ownerId,
    ).map(rowToInboxRule);
  }

  listAllInboxRules(): InboxFilterRule[] {
    return this.queryAll<BriefingInboxRuleRow>(
      'SELECT * FROM briefing_inbox_rules ORDER BY owner_id ASC, priority ASC, created_at ASC, id ASC',
    ).map(rowToInboxRule);
  }

  getInboxRulesVersion(ownerId?: string): string {
    const row = ownerId
      ? this.queryOne<{
          cnt: number;
          max_updated_at: string;
          enabled_cnt: number;
          raw: string;
        }>(
          `SELECT COUNT(*) AS cnt,
                  COALESCE(MAX(updated_at), '') AS max_updated_at,
                  COALESCE(SUM(CASE WHEN enabled = 1 THEN 1 ELSE 0 END), 0) AS enabled_cnt,
                  COALESCE(GROUP_CONCAT(
                    owner_id || ':' || id || ':' || name || ':' || enabled || ':' || priority || ':' ||
                    source_mode || ':' || action || ':' || coordinator_id || ':' || updated_at || ':' ||
                    COALESCE(config_json, ''),
                    CHAR(31)
                  ), '') AS raw
             FROM (
               SELECT owner_id, id, name, enabled, priority, source_mode, action, coordinator_id, updated_at, config_json
                 FROM briefing_inbox_rules
                WHERE owner_id = ?
                ORDER BY owner_id ASC, id ASC
             )`,
          ownerId,
        )
      : this.queryOne<{
          cnt: number;
          max_updated_at: string;
          enabled_cnt: number;
          raw: string;
        }>(
          `SELECT COUNT(*) AS cnt,
                  COALESCE(MAX(updated_at), '') AS max_updated_at,
                  COALESCE(SUM(CASE WHEN enabled = 1 THEN 1 ELSE 0 END), 0) AS enabled_cnt,
                  COALESCE(GROUP_CONCAT(
                    owner_id || ':' || id || ':' || name || ':' || enabled || ':' || priority || ':' ||
                    source_mode || ':' || action || ':' || coordinator_id || ':' || updated_at || ':' ||
                    COALESCE(config_json, ''),
                    CHAR(31)
                  ), '') AS raw
             FROM (
               SELECT owner_id, id, name, enabled, priority, source_mode, action, coordinator_id, updated_at, config_json
                 FROM briefing_inbox_rules
                ORDER BY owner_id ASC, id ASC
             )`,
        );
    const cnt = Number(row?.cnt ?? 0);
    const maxUpdated = row?.max_updated_at ?? '';
    const enabledCnt = Number(row?.enabled_cnt ?? 0);
    const digest = createHash('sha256')
      .update(row?.raw ?? '')
      .digest('hex')
      .slice(0, 32);
    return `${cnt}:${maxUpdated}:${enabledCnt}:${digest}`;
  }

  getInboxRule(ownerId: string, id: string): InboxFilterRule | undefined {
    const row = this.queryOne<BriefingInboxRuleRow>(
      'SELECT * FROM briefing_inbox_rules WHERE owner_id = ? AND id = ?',
      ownerId,
      id,
    );
    return row ? rowToInboxRule(row) : undefined;
  }

  saveInboxRule(rule: InboxFilterRule): InboxFilterRule {
    this.db
      .prepare(
        `INSERT INTO briefing_inbox_rules (
          id, owner_id, name, enabled, priority, source_mode, config_json, action, coordinator_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(owner_id, id) DO UPDATE SET
          name = excluded.name,
          enabled = excluded.enabled,
          priority = excluded.priority,
          source_mode = excluded.source_mode,
          config_json = excluded.config_json,
          action = excluded.action,
          coordinator_id = excluded.coordinator_id,
          updated_at = excluded.updated_at`,
      )
      .run(
        rule.id,
        rule.ownerId,
        rule.name,
        rule.enabled ? 1 : 0,
        rule.priority,
        rule.sourceMode,
        inboxRuleToConfigJson(rule),
        rule.action,
        rule.coordinatorId,
        rule.createdAt,
        rule.updatedAt,
      );
    return this.getInboxRule(rule.ownerId, rule.id)!;
  }

  deleteInboxRule(ownerId: string, id: string): boolean {
    const res = this.db
      .prepare('DELETE FROM briefing_inbox_rules WHERE owner_id = ? AND id = ?')
      .run(ownerId, id);
    return Number(res.changes ?? 0) > 0;
  }

  enqueueTriageItem(input: EnqueueTriageInput): {
    inserted: boolean;
    entry?: BriefingTriageQueueEntry;
  } {
    const id = randomUUID();
    const nextSeqRow = this.queryOne<{ next_seq: number }>(
      'SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM briefing_triage_queue',
    );
    const seq = Number(nextSeqRow?.next_seq ?? 1);
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO briefing_triage_queue (
          id, seq, owner_id, coordinator_id, item_id, session_id, turn_id,
          status, available_at, enqueued_at, attempts, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, 0, ?)`,
      )
      .run(
        id,
        seq,
        input.ownerId,
        input.coordinatorId,
        input.itemId,
        input.sessionId,
        input.turnId,
        input.availableAt,
        input.enqueuedAt,
        input.enqueuedAt,
      );
    if (!res.changes) return { inserted: false };
    const row = this.queryOne<BriefingTriageQueueRow>(
      'SELECT * FROM briefing_triage_queue WHERE id = ?',
      id,
    )!;
    return { inserted: true, entry: rowToTriageQueueEntry(row) };
  }

  listTriageQueue(
    ownerId: string,
    coordinatorId: string,
    statuses?: readonly BriefingQueueItemStatus[],
    limit = 50,
  ): BriefingTriageQueueEntry[] {
    const clauses = ['owner_id = ?', 'coordinator_id = ?'];
    const params: SQLInputValue[] = [ownerId, coordinatorId];
    if (statuses && statuses.length > 0) {
      clauses.push(`status IN (${statuses.map(() => '?').join(', ')})`);
      params.push(...statuses);
    }
    params.push(Math.max(1, Math.min(200, limit)));
    return this.queryAll<BriefingTriageQueueRow>(
      `SELECT * FROM briefing_triage_queue
        WHERE ${clauses.join(' AND ')}
        ORDER BY enqueued_at ASC, seq ASC, id ASC
        LIMIT ?`,
      ...params,
    ).map(rowToTriageQueueEntry);
  }

  listTriageBatchByBatchId(ownerId: string, batchId: string): BriefingTriageQueueEntry[] {
    return this.queryAll<BriefingTriageQueueRow>(
      `SELECT * FROM briefing_triage_queue
        WHERE owner_id = ? AND batch_id = ?
        ORDER BY enqueued_at ASC, seq ASC, id ASC`,
      ownerId,
      batchId,
    ).map(rowToTriageQueueEntry);
  }

  listStaleProcessingEntries(): BriefingTriageQueueEntry[] {
    return this.queryAll<BriefingTriageQueueRow>(
      `SELECT * FROM briefing_triage_queue
        WHERE status = 'processing'
        ORDER BY enqueued_at ASC, seq ASC, id ASC`,
    ).map(rowToTriageQueueEntry);
  }

  getTriageQueueCounts(ownerId: string, coordinatorId: string): TriageQueueCounts {
    const rows = this.queryAll<{ status: string; cnt: number }>(
      `SELECT status, COUNT(*) AS cnt FROM briefing_triage_queue
        WHERE owner_id = ? AND coordinator_id = ? AND status IN ('queued', 'processing', 'failed')
        GROUP BY status`,
      ownerId,
      coordinatorId,
    );
    let queued = 0;
    let processing = 0;
    let failed = 0;
    for (const r of rows) {
      if (r.status === 'queued') queued = Number(r.cnt);
      else if (r.status === 'processing') processing = Number(r.cnt);
      else if (r.status === 'failed') failed = Number(r.cnt);
    }
    const agg = this.queryOne<{
      oldest_enqueued: string | null;
      earliest_available: string | null;
    }>(
      `SELECT MIN(enqueued_at) AS oldest_enqueued, MIN(available_at) AS earliest_available
         FROM briefing_triage_queue
        WHERE owner_id = ? AND coordinator_id = ? AND status = 'queued'`,
      ownerId,
      coordinatorId,
    );
    return {
      queued,
      processing,
      failed,
      ...(agg?.oldest_enqueued ? { oldestEnqueuedAt: agg.oldest_enqueued } : {}),
      ...(agg?.earliest_available ? { earliestAvailableAt: agg.earliest_available } : {}),
    };
  }

  listDistinctQueuedCoordinators(): Array<{ ownerId: string; coordinatorId: string }> {
    return this.queryAll<{ owner_id: string; coordinator_id: string }>(
      `SELECT DISTINCT owner_id, coordinator_id FROM briefing_triage_queue WHERE status = 'queued'`,
    ).map((r) => ({ ownerId: r.owner_id, coordinatorId: r.coordinator_id }));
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
    const safeLimit = Math.max(1, Math.min(50, limit));
    const ignoreAvailable = Boolean(options?.ignoreAvailableAt);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const candidates = ignoreAvailable
        ? this.queryAll<BriefingTriageQueueRow>(
            `SELECT * FROM briefing_triage_queue
              WHERE owner_id = ? AND coordinator_id = ? AND status = 'queued'
              ORDER BY enqueued_at ASC, seq ASC, id ASC
              LIMIT ?`,
            ownerId,
            coordinatorId,
            safeLimit,
          )
        : this.queryAll<BriefingTriageQueueRow>(
            `SELECT * FROM briefing_triage_queue
              WHERE owner_id = ? AND coordinator_id = ? AND status = 'queued' AND available_at <= ?
              ORDER BY enqueued_at ASC, seq ASC, id ASC
              LIMIT ?`,
            ownerId,
            coordinatorId,
            nowIso,
            safeLimit,
          );
      if (candidates.length === 0) {
        this.db.exec('COMMIT');
        return [];
      }
      const ids = candidates.map((c) => c.id);
      const placeholders = ids.map(() => '?').join(', ');
      this.db
        .prepare(
          `UPDATE briefing_triage_queue
              SET status = 'processing', batch_id = ?, dispatch_request_id = ?, attempts = attempts + 1, updated_at = ?
            WHERE id IN (${placeholders})`,
        )
        .run(batchId, dispatchRequestId, nowIso, ...ids);
      const claimed = this.queryAll<BriefingTriageQueueRow>(
        `SELECT * FROM briefing_triage_queue
          WHERE id IN (${placeholders})
          ORDER BY enqueued_at ASC, seq ASC, id ASC`,
        ...ids,
      ).map(rowToTriageQueueEntry);
      this.db.exec('COMMIT');
      return claimed;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  completeTriageBatch(
    ownerId: string,
    coordinatorId: string,
    ids: readonly string[],
    nowIso: string,
    status: 'done' | 'skipped' = 'done',
  ): number {
    if (ids.length === 0) return 0;
    const placeholders = ids.map(() => '?').join(', ');
    const guardSql =
      status === 'done' ? "status = 'processing'" : "status IN ('queued', 'processing')";
    const res = this.db
      .prepare(
        `UPDATE briefing_triage_queue
            SET status = ?, last_error = NULL, updated_at = ?
          WHERE owner_id = ? AND coordinator_id = ? AND ${guardSql} AND id IN (${placeholders})`,
      )
      .run(status, nowIso, ownerId, coordinatorId, ...ids);
    return Number(res.changes ?? 0);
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
    if (ids.length === 0) return { requeued: [], failed: [] };
    const placeholders = ids.map(() => '?').join(', ');
    const rows = this.queryAll<BriefingTriageQueueRow>(
      `SELECT * FROM briefing_triage_queue
        WHERE owner_id = ? AND coordinator_id = ? AND status = 'processing' AND id IN (${placeholders})`,
      ownerId,
      coordinatorId,
      ...ids,
    );
    const requeued: string[] = [];
    const failed: string[] = [];
    for (const row of rows) {
      if (Number(row.attempts) >= maxAttempts) {
        const res = this.db
          .prepare(
            `UPDATE briefing_triage_queue
                SET status = 'failed', last_error = ?, updated_at = ?
              WHERE id = ? AND status = 'processing'`,
          )
          .run(error, nowIso, row.id);
        if (Number(res.changes ?? 0) > 0) failed.push(row.item_id);
      } else {
        const res = this.db
          .prepare(
            `UPDATE briefing_triage_queue
                SET status = 'queued', batch_id = NULL, available_at = ?, last_error = ?, updated_at = ?
              WHERE id = ? AND status = 'processing'`,
          )
          .run(nextAvailableAt, error, nowIso, row.id);
        if (Number(res.changes ?? 0) > 0) requeued.push(row.item_id);
      }
    }
    return { requeued, failed };
  }

  skipQueuedTriageBySession(
    ownerId: string,
    sessionId: string,
    nowIso: string,
    options?: SkipQueuedTriageBySessionOptions,
  ): number {
    const clauses = ['owner_id = ?', 'session_id = ?', "status IN ('queued', 'processing')"];
    const params: SQLInputValue[] = [nowIso, ownerId, sessionId];
    if (options?.excludeTurnId) {
      clauses.push('turn_id != ?');
      params.push(options.excludeTurnId);
    }
    const res = this.db
      .prepare(
        `UPDATE briefing_triage_queue
            SET status = 'skipped', updated_at = ?
          WHERE ${clauses.join(' AND ')}`,
      )
      .run(...params);
    return Number(res.changes ?? 0);
  }

  skipQueuedTriageByItem(
    ownerId: string,
    itemId: string,
    nowIso: string,
    options?: { onlyQueued?: boolean },
  ): number {
    const statusSql = options?.onlyQueued
      ? "status = 'queued'"
      : "status IN ('queued', 'processing')";
    const res = this.db
      .prepare(
        `UPDATE briefing_triage_queue
            SET status = 'skipped', updated_at = ?
          WHERE owner_id = ? AND item_id = ? AND ${statusSql}`,
      )
      .run(nowIso, ownerId, itemId);
    return Number(res.changes ?? 0);
  }

  rebindUnassignedTriageQueue(
    ownerId: string,
    targetCoordinatorId: string,
    nowIso: string,
    scope?: BriefingCoordinatorScope,
  ): number {
    if (!scope || scope.kind === 'all') {
      const res = this.db
        .prepare(
          `UPDATE briefing_triage_queue
              SET coordinator_id = ?, updated_at = ?
            WHERE owner_id = ? AND coordinator_id = ? AND status = 'queued'`,
        )
        .run(targetCoordinatorId, nowIso, ownerId, GLOBAL_COORDINATOR_ID);
      this.db
        .prepare(
          `UPDATE briefing_items
              SET coordinator_id = ?, updated_at = ?
            WHERE owner_id = ? AND coordinator_id = ? AND source = 'lead_inbox'`,
        )
        .run(targetCoordinatorId, nowIso, ownerId, GLOBAL_COORDINATOR_ID);
      return Number(res.changes ?? 0);
    }

    const unassignedItems = this.queryAll<{
      id: string;
      group_id: string | null;
      metadata_json: string | null;
    }>(
      `SELECT id, group_id, metadata_json
         FROM briefing_items
        WHERE owner_id = ? AND coordinator_id = ? AND source = 'lead_inbox'`,
      ownerId,
      GLOBAL_COORDINATOR_ID,
    );
    const matchedItemIds: string[] = [];
    for (const row of unassignedItems) {
      const meta = parseAncestorGroupIdsFromMetadataJson(row.metadata_json);
      if (meta.parseError) {
        console.warn(
          `[pier.briefing] Skipped rebind for item=${row.id} due to malformed metadata_json: ${meta.parseError}`,
        );
        continue;
      }
      if (
        matchesCoordinatorScope(scope, {
          ...(row.group_id ? { groupId: row.group_id } : {}),
          ...(meta.ancestorGroupIds ? { ancestorGroupIds: meta.ancestorGroupIds } : {}),
        })
      ) {
        matchedItemIds.push(row.id);
      }
    }
    if (matchedItemIds.length === 0) return 0;

    let reboundQueue = 0;
    const updateQueueStmt = this.db.prepare(
      `UPDATE briefing_triage_queue
          SET coordinator_id = ?, updated_at = ?
        WHERE owner_id = ? AND coordinator_id = ? AND status = 'queued' AND item_id = ?`,
    );
    const updateItemStmt = this.db.prepare(
      `UPDATE briefing_items
          SET coordinator_id = ?, updated_at = ?
        WHERE owner_id = ? AND coordinator_id = ? AND id = ?`,
    );
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const itemId of matchedItemIds) {
        const qr = updateQueueStmt.run(
          targetCoordinatorId,
          nowIso,
          ownerId,
          GLOBAL_COORDINATOR_ID,
          itemId,
        );
        reboundQueue += Number(qr.changes ?? 0);
        updateItemStmt.run(targetCoordinatorId, nowIso, ownerId, GLOBAL_COORDINATOR_ID, itemId);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return reboundQueue;
  }

  recoverStaleProcessingTriage(
    maxAttempts: number,
    nowIso: string,
  ): { recovered: number; failedItemIds: Array<{ ownerId: string; itemId: string }> } {
    const stale = this.queryAll<BriefingTriageQueueRow>(
      `SELECT * FROM briefing_triage_queue WHERE status = 'processing'`,
    );
    let recovered = 0;
    const failedItemIds: Array<{ ownerId: string; itemId: string }> = [];
    for (const row of stale) {
      if (Number(row.attempts) >= maxAttempts) {
        this.db
          .prepare(
            `UPDATE briefing_triage_queue
                SET status = 'failed', last_error = 'Recovered after restart: max attempts exceeded', updated_at = ?
              WHERE id = ?`,
          )
          .run(nowIso, row.id);
        failedItemIds.push({ ownerId: row.owner_id, itemId: row.item_id });
      } else {
        this.db
          .prepare(
            `UPDATE briefing_triage_queue
                SET status = 'queued', batch_id = NULL, available_at = ?, updated_at = ?
              WHERE id = ?`,
          )
          .run(nowIso, nowIso, row.id);
        recovered += 1;
      }
    }
    return { recovered, failedItemIds };
  }

  retryTriageItem(ownerId: string, itemId: string, coordinatorId: string, nowIso: string): boolean {
    const existing = this.queryOne<BriefingTriageQueueRow>(
      `SELECT * FROM briefing_triage_queue WHERE owner_id = ? AND item_id = ? ORDER BY updated_at DESC LIMIT 1`,
      ownerId,
      itemId,
    );
    if (existing) {
      this.db
        .prepare(
          `UPDATE briefing_triage_queue
              SET coordinator_id = ?, status = 'queued', batch_id = NULL, attempts = 0,
                  available_at = ?, enqueued_at = ?, last_error = NULL, updated_at = ?
            WHERE id = ?`,
        )
        .run(coordinatorId, nowIso, nowIso, nowIso, existing.id);
      return true;
    }
    return false;
  }

  pruneCompletedTriageQueue(olderThanIso: string): number {
    const res = this.db
      .prepare(
        `DELETE FROM briefing_triage_queue
          WHERE status IN ('done', 'skipped') AND updated_at < ?`,
      )
      .run(olderThanIso);
    return Number(res.changes ?? 0);
  }
}
