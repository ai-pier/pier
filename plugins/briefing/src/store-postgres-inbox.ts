import { randomUUID } from 'node:crypto';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import { parseAncestorGroupIdsFromMetadataJson } from './coordinator-mutex.ts';
import {
  GLOBAL_COORDINATOR_ID,
  matchesCoordinatorScope,
  priorityToBucket,
  type BriefingCoordinatorScope,
  type BriefingQueueItemStatus,
  type BriefingTriageQueueEntry,
  type InboxFilterRule,
} from './model.ts';
import type { PostgresBriefingV4Tables } from './store-migrations-v4.ts';
import {
  inboxRuleToConfigJson,
  rowToInboxRule,
  rowToItem,
  rowToTriageQueueEntry,
  type BriefingInboxRuleRow,
  type BriefingItemRow,
  type BriefingTriageQueueRow,
  type EnqueueTriageInput,
  type IngestInboxMessageResult,
  type SkipQueuedTriageBySessionOptions,
  type TriageQueueCounts,
  type UpsertBriefingItemInput,
} from './store-schema.ts';

export class PostgresBriefingInboxRepo {
  private readonly db: PluginPostgresDatabaseContext;
  private readonly t: PostgresBriefingV4Tables;

  constructor(db: PluginPostgresDatabaseContext, tables: PostgresBriefingV4Tables) {
    this.db = db;
    this.t = tables;
  }

  async listInboxRules(ownerId: string): Promise<InboxFilterRule[]> {
    const res = await this.db.query<BriefingInboxRuleRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.inboxRules} WHERE owner_id = $1 ORDER BY priority ASC, created_at ASC, id ASC`,
      [ownerId],
    );
    return res.rows.map(rowToInboxRule);
  }

  async listAllInboxRules(): Promise<InboxFilterRule[]> {
    const res = await this.db.query<BriefingInboxRuleRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.inboxRules} ORDER BY owner_id ASC, priority ASC, created_at ASC, id ASC`,
    );
    return res.rows.map(rowToInboxRule);
  }

  async getInboxRule(ownerId: string, id: string): Promise<InboxFilterRule | undefined> {
    const res = await this.db.query<BriefingInboxRuleRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.inboxRules} WHERE owner_id = $1 AND id = $2`,
      [ownerId, id],
    );
    return res.rows[0] ? rowToInboxRule(res.rows[0]) : undefined;
  }

  async saveInboxRule(rule: InboxFilterRule): Promise<InboxFilterRule> {
    await this.db.query(
      `INSERT INTO ${this.t.inboxRules} (
        id, owner_id, name, enabled, priority, source_mode, config_json, action, coordinator_id, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      ON CONFLICT (owner_id, id) DO UPDATE SET
        name = EXCLUDED.name,
        enabled = EXCLUDED.enabled,
        priority = EXCLUDED.priority,
        source_mode = EXCLUDED.source_mode,
        config_json = EXCLUDED.config_json,
        action = EXCLUDED.action,
        coordinator_id = EXCLUDED.coordinator_id,
        updated_at = EXCLUDED.updated_at`,
      [
        rule.id,
        rule.ownerId,
        rule.name,
        rule.enabled,
        rule.priority,
        rule.sourceMode,
        inboxRuleToConfigJson(rule),
        rule.action,
        rule.coordinatorId,
        rule.createdAt,
        rule.updatedAt,
      ],
    );
    return (await this.getInboxRule(rule.ownerId, rule.id))!;
  }

  async deleteInboxRule(ownerId: string, id: string): Promise<boolean> {
    const res = await this.db.query(
      `DELETE FROM ${this.t.inboxRules} WHERE owner_id = $1 AND id = $2`,
      [ownerId, id],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async enqueueTriageItem(
    input: EnqueueTriageInput,
  ): Promise<{ inserted: boolean; entry?: BriefingTriageQueueEntry }> {
    const res = await this.db.query<BriefingTriageQueueRow & Record<string, unknown>>(
      `INSERT INTO ${this.t.triageQueue} (
        id, owner_id, coordinator_id, item_id, session_id, turn_id,
        status, available_at, enqueued_at, attempts, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, 'queued', $7, $8, 0, $8)
      ON CONFLICT (owner_id, coordinator_id, item_id) DO NOTHING
      RETURNING *`,
      [
        randomUUID(),
        input.ownerId,
        input.coordinatorId,
        input.itemId,
        input.sessionId,
        input.turnId,
        input.availableAt,
        input.enqueuedAt,
      ],
    );
    return res.rows[0]
      ? { inserted: true, entry: rowToTriageQueueEntry(res.rows[0]) }
      : { inserted: false };
  }

  async listTriageQueue(
    ownerId: string,
    coordinatorId: string,
    statuses?: readonly BriefingQueueItemStatus[],
    limit = 50,
  ): Promise<BriefingTriageQueueEntry[]> {
    const params: unknown[] = [ownerId, coordinatorId];
    const clauses = ['owner_id = $1', 'coordinator_id = $2'];
    if (statuses && statuses.length > 0) {
      const ph = statuses.map((s) => {
        params.push(s);
        return `$${params.length}`;
      });
      clauses.push(`status IN (${ph.join(', ')})`);
    }
    params.push(Math.max(1, Math.min(200, limit)));
    const res = await this.db.query<BriefingTriageQueueRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.triageQueue}
        WHERE ${clauses.join(' AND ')}
        ORDER BY enqueued_at ASC, seq ASC, id ASC
        LIMIT $${params.length}`,
      params,
    );
    return res.rows.map(rowToTriageQueueEntry);
  }

  async listTriageBatchByBatchId(
    ownerId: string,
    batchId: string,
  ): Promise<BriefingTriageQueueEntry[]> {
    const res = await this.db.query<BriefingTriageQueueRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.triageQueue}
        WHERE owner_id = $1 AND batch_id = $2
        ORDER BY enqueued_at ASC, seq ASC, id ASC`,
      [ownerId, batchId],
    );
    return res.rows.map(rowToTriageQueueEntry);
  }

  async listStaleProcessingEntries(): Promise<BriefingTriageQueueEntry[]> {
    const res = await this.db.query<BriefingTriageQueueRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.triageQueue}
        WHERE status = 'processing'
        ORDER BY enqueued_at ASC, seq ASC, id ASC`,
    );
    return res.rows.map(rowToTriageQueueEntry);
  }

  async getTriageQueueCounts(ownerId: string, coordinatorId: string): Promise<TriageQueueCounts> {
    const res = await this.db.query<{ status: string; cnt: string | number }>(
      `SELECT status, COUNT(*) AS cnt FROM ${this.t.triageQueue}
        WHERE owner_id = $1 AND coordinator_id = $2 AND status IN ('queued', 'processing', 'failed')
        GROUP BY status`,
      [ownerId, coordinatorId],
    );
    let queued = 0;
    let processing = 0;
    let failed = 0;
    for (const r of res.rows) {
      if (r.status === 'queued') queued = Number(r.cnt);
      else if (r.status === 'processing') processing = Number(r.cnt);
      else if (r.status === 'failed') failed = Number(r.cnt);
    }
    const agg = await this.db.query<{
      oldest_enqueued: string | null;
      earliest_available: string | null;
    }>(
      `SELECT MIN(enqueued_at) AS oldest_enqueued, MIN(available_at) AS earliest_available
         FROM ${this.t.triageQueue}
        WHERE owner_id = $1 AND coordinator_id = $2 AND status = 'queued'`,
      [ownerId, coordinatorId],
    );
    const row = agg.rows[0];
    return {
      queued,
      processing,
      failed,
      ...(row?.oldest_enqueued ? { oldestEnqueuedAt: row.oldest_enqueued } : {}),
      ...(row?.earliest_available ? { earliestAvailableAt: row.earliest_available } : {}),
    };
  }

  async listDistinctQueuedCoordinators(): Promise<
    Array<{ ownerId: string; coordinatorId: string }>
  > {
    const res = await this.db.query<{ owner_id: string; coordinator_id: string }>(
      `SELECT DISTINCT owner_id, coordinator_id FROM ${this.t.triageQueue} WHERE status = 'queued'`,
    );
    return res.rows.map((r) => ({ ownerId: r.owner_id, coordinatorId: r.coordinator_id }));
  }

  async claimTriageBatch(
    ownerId: string,
    coordinatorId: string,
    batchId: string,
    dispatchRequestId: string,
    limit: number,
    nowIso: string,
    options?: { ignoreAvailableAt?: boolean },
  ): Promise<BriefingTriageQueueEntry[]> {
    const safeLimit = Math.max(1, Math.min(50, limit));
    const ignoreAvailable = Boolean(options?.ignoreAvailableAt);
    return this.db.transaction(async (tx) => {
      const candidates = ignoreAvailable
        ? await tx.query<BriefingTriageQueueRow & Record<string, unknown>>(
            `SELECT * FROM ${this.t.triageQueue}
              WHERE owner_id = $1 AND coordinator_id = $2 AND status = 'queued'
              ORDER BY enqueued_at ASC, seq ASC, id ASC
              LIMIT $3
              FOR UPDATE SKIP LOCKED`,
            [ownerId, coordinatorId, safeLimit],
          )
        : await tx.query<BriefingTriageQueueRow & Record<string, unknown>>(
            `SELECT * FROM ${this.t.triageQueue}
              WHERE owner_id = $1 AND coordinator_id = $2 AND status = 'queued' AND available_at <= $3
              ORDER BY enqueued_at ASC, seq ASC, id ASC
              LIMIT $4
              FOR UPDATE SKIP LOCKED`,
            [ownerId, coordinatorId, nowIso, safeLimit],
          );
      if (candidates.rows.length === 0) return [];
      const ids = candidates.rows.map((c) => c.id);
      const ph = ids.map((_, idx) => `$${idx + 4}`).join(', ');
      const updated = await tx.query<BriefingTriageQueueRow & Record<string, unknown>>(
        `UPDATE ${this.t.triageQueue}
            SET status = 'processing', batch_id = $1, dispatch_request_id = $2, attempts = attempts + 1, updated_at = $3
          WHERE id IN (${ph})
          RETURNING *`,
        [batchId, dispatchRequestId, nowIso, ...ids],
      );
      return updated.rows
        .map(rowToTriageQueueEntry)
        .sort(
          (a, b) =>
            a.enqueuedAt.localeCompare(b.enqueuedAt) || a.seq - b.seq || a.id.localeCompare(b.id),
        );
    });
  }

  async completeTriageBatch(
    ownerId: string,
    coordinatorId: string,
    ids: readonly string[],
    nowIso: string,
    status: 'done' | 'skipped' = 'done',
  ): Promise<number> {
    if (ids.length === 0) return 0;
    const ph = ids.map((_, idx) => `$${idx + 5}`).join(', ');
    const res = await this.db.query(
      `UPDATE ${this.t.triageQueue}
          SET status = $1, last_error = NULL, updated_at = $2
        WHERE owner_id = $3 AND coordinator_id = $4 AND id IN (${ph})`,
      [status, nowIso, ownerId, coordinatorId, ...ids],
    );
    return res.rowCount ?? 0;
  }

  async requeueOrFailTriageBatch(
    ownerId: string,
    coordinatorId: string,
    ids: readonly string[],
    error: string,
    maxAttempts: number,
    nextAvailableAt: string,
    nowIso: string,
  ): Promise<{ requeued: string[]; failed: string[] }> {
    if (ids.length === 0) return { requeued: [], failed: [] };
    const ph = ids.map((_, idx) => `$${idx + 3}`).join(', ');
    const res = await this.db.query<BriefingTriageQueueRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.triageQueue}
        WHERE owner_id = $1 AND coordinator_id = $2 AND id IN (${ph})`,
      [ownerId, coordinatorId, ...ids],
    );
    const requeued: string[] = [];
    const failed: string[] = [];
    for (const row of res.rows) {
      if (Number(row.attempts) >= maxAttempts) {
        await this.db.query(
          `UPDATE ${this.t.triageQueue}
              SET status = 'failed', last_error = $1, updated_at = $2
            WHERE id = $3`,
          [error, nowIso, row.id],
        );
        failed.push(row.item_id);
      } else {
        await this.db.query(
          `UPDATE ${this.t.triageQueue}
              SET status = 'queued', batch_id = NULL, available_at = $1, last_error = $2, updated_at = $3
            WHERE id = $4`,
          [nextAvailableAt, error, nowIso, row.id],
        );
        requeued.push(row.item_id);
      }
    }
    return { requeued, failed };
  }

  async skipQueuedTriageBySession(
    ownerId: string,
    sessionId: string,
    nowIso: string,
    options?: SkipQueuedTriageBySessionOptions,
  ): Promise<number> {
    const params: unknown[] = [nowIso, ownerId, sessionId];
    const clauses = ['owner_id = $2', 'session_id = $3', "status = 'queued'"];
    const addParam = (v: unknown) => {
      params.push(v);
      return `$${params.length}`;
    };
    if (options?.excludeTurnId) clauses.push(`turn_id != ${addParam(options.excludeTurnId)}`);
    if (options?.upToIso) clauses.push(`enqueued_at <= ${addParam(options.upToIso)}`);
    const res = await this.db.query(
      `UPDATE ${this.t.triageQueue}
          SET status = 'skipped', updated_at = $1
        WHERE ${clauses.join(' AND ')}`,
      params,
    );
    return res.rowCount ?? 0;
  }

  async skipQueuedTriageByItem(ownerId: string, itemId: string, nowIso: string): Promise<number> {
    const res = await this.db.query(
      `UPDATE ${this.t.triageQueue}
          SET status = 'skipped', updated_at = $1
        WHERE owner_id = $2 AND item_id = $3 AND status = 'queued'`,
      [nowIso, ownerId, itemId],
    );
    return res.rowCount ?? 0;
  }

  async rebindUnassignedTriageQueue(
    ownerId: string,
    targetCoordinatorId: string,
    nowIso: string,
    scope?: BriefingCoordinatorScope,
  ): Promise<number> {
    if (!scope || scope.kind === 'all') {
      const res = await this.db.query(
        `UPDATE ${this.t.triageQueue}
            SET coordinator_id = $1, updated_at = $2
          WHERE owner_id = $3 AND coordinator_id = $4 AND status = 'queued'`,
        [targetCoordinatorId, nowIso, ownerId, GLOBAL_COORDINATOR_ID],
      );
      await this.db.query(
        `UPDATE ${this.t.items}
            SET coordinator_id = $1, updated_at = $2
          WHERE owner_id = $3 AND coordinator_id = $4 AND source = 'lead_inbox'`,
        [targetCoordinatorId, nowIso, ownerId, GLOBAL_COORDINATOR_ID],
      );
      return res.rowCount ?? 0;
    }

    return this.db.transaction(async (tx) => {
      const itemsRes = await tx.query<{
        id: string;
        group_id: string | null;
        metadata_json: string | null;
      }>(
        `SELECT id, group_id, metadata_json
           FROM ${this.t.items}
          WHERE owner_id = $1 AND coordinator_id = $2 AND source = 'lead_inbox'`,
        [ownerId, GLOBAL_COORDINATOR_ID],
      );
      const matchedItemIds: string[] = [];
      for (const row of itemsRes.rows) {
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

      const placeholders = matchedItemIds.map((_, idx) => `$${idx + 5}`).join(', ');
      const qr = await tx.query(
        `UPDATE ${this.t.triageQueue}
            SET coordinator_id = $1, updated_at = $2
          WHERE owner_id = $3 AND coordinator_id = $4 AND status = 'queued' AND item_id IN (${placeholders})`,
        [targetCoordinatorId, nowIso, ownerId, GLOBAL_COORDINATOR_ID, ...matchedItemIds],
      );
      await tx.query(
        `UPDATE ${this.t.items}
            SET coordinator_id = $1, updated_at = $2
          WHERE owner_id = $3 AND coordinator_id = $4 AND id IN (${placeholders})`,
        [targetCoordinatorId, nowIso, ownerId, GLOBAL_COORDINATOR_ID, ...matchedItemIds],
      );
      return qr.rowCount ?? 0;
    });
  }

  async recoverStaleProcessingTriage(
    maxAttempts: number,
    nowIso: string,
  ): Promise<{ recovered: number; failedItemIds: Array<{ ownerId: string; itemId: string }> }> {
    const stale = await this.db.query<BriefingTriageQueueRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.triageQueue} WHERE status = 'processing'`,
    );
    let recovered = 0;
    const failedItemIds: Array<{ ownerId: string; itemId: string }> = [];
    for (const row of stale.rows) {
      if (Number(row.attempts) >= maxAttempts) {
        await this.db.query(
          `UPDATE ${this.t.triageQueue}
              SET status = 'failed', last_error = 'Recovered after restart: max attempts exceeded', updated_at = $1
            WHERE id = $2`,
          [nowIso, row.id],
        );
        failedItemIds.push({ ownerId: row.owner_id, itemId: row.item_id });
      } else {
        await this.db.query(
          `UPDATE ${this.t.triageQueue}
              SET status = 'queued', batch_id = NULL, available_at = $1, updated_at = $1
            WHERE id = $2`,
          [nowIso, row.id],
        );
        recovered += 1;
      }
    }
    return { recovered, failedItemIds };
  }

  async retryTriageItem(
    ownerId: string,
    itemId: string,
    coordinatorId: string,
    nowIso: string,
  ): Promise<boolean> {
    const res = await this.db.query<BriefingTriageQueueRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.triageQueue} WHERE owner_id = $1 AND item_id = $2 ORDER BY updated_at DESC LIMIT 1`,
      [ownerId, itemId],
    );
    const existing = res.rows[0];
    if (!existing) return false;
    await this.db.query(
      `UPDATE ${this.t.triageQueue}
          SET coordinator_id = $1, status = 'queued', batch_id = NULL, dispatch_request_id = NULL, attempts = 0,
              available_at = $2, enqueued_at = $2, last_error = NULL, updated_at = $2
        WHERE id = $3`,
      [coordinatorId, nowIso, existing.id],
    );
    return true;
  }

  async ingestInboxMessage(
    itemInput: UpsertBriefingItemInput,
    queueInput?: Omit<EnqueueTriageInput, 'itemId'>,
  ): Promise<IngestInboxMessageResult> {
    return this.db.transaction(async (tx) => {
      const coordId = itemInput.coordinatorId ?? '';
      const existingRes = await tx.query<BriefingItemRow & Record<string, unknown>>(
        `SELECT * FROM ${this.t.items} WHERE owner_id = $1 AND coordinator_id = $2 AND dedupe_key = $3`,
        [itemInput.ownerId, coordId, itemInput.dedupeKey],
      );
      if (existingRes.rows[0]) {
        return { inserted: false, item: rowToItem(existingRes.rows[0]) };
      }
      const now = new Date().toISOString();
      const bucket = itemInput.bucket ?? priorityToBucket(itemInput.priority);
      const triageStatus = itemInput.triageStatus ?? 'triaged';
      const ins = await tx.query<BriefingItemRow & Record<string, unknown>>(
        `INSERT INTO ${this.t.items} (
          id, owner_id, coordinator_id, dedupe_key, session_id, session_title, group_id, group_title, turn_id,
          source, bucket, priority, reason, title, summary, raw_text, triage_status, triage_reason,
          matched_rule_id, triage_error, suggested_options_json, recommended_action, status,
          metadata_json, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,'open',$23,$24,$24)
        ON CONFLICT (owner_id, coordinator_id, dedupe_key) DO NOTHING
        RETURNING *`,
        [
          randomUUID(),
          itemInput.ownerId,
          coordId,
          itemInput.dedupeKey,
          itemInput.sessionId,
          itemInput.sessionTitle,
          itemInput.groupId ?? null,
          itemInput.groupTitle ?? null,
          itemInput.turnId ?? null,
          itemInput.source,
          bucket,
          itemInput.priority,
          itemInput.reason,
          itemInput.title,
          itemInput.summary,
          itemInput.rawText ?? null,
          triageStatus,
          itemInput.triageReason ?? null,
          itemInput.matchedRuleId ?? null,
          itemInput.triageError ?? null,
          JSON.stringify(itemInput.suggestedOptions ?? []),
          itemInput.recommendedAction ?? null,
          itemInput.metadata ? JSON.stringify(itemInput.metadata) : null,
          now,
        ],
      );
      if (!ins.rows[0]) {
        const raced = await tx.query<BriefingItemRow & Record<string, unknown>>(
          `SELECT * FROM ${this.t.items} WHERE owner_id = $1 AND coordinator_id = $2 AND dedupe_key = $3`,
          [itemInput.ownerId, coordId, itemInput.dedupeKey],
        );
        return { inserted: false, item: rowToItem(raced.rows[0]!) };
      }
      const item = rowToItem(ins.rows[0]);
      let queueEntry: BriefingTriageQueueEntry | undefined;
      if (queueInput) {
        const qRes = await tx.query<BriefingTriageQueueRow & Record<string, unknown>>(
          `INSERT INTO ${this.t.triageQueue} (
            id, owner_id, coordinator_id, item_id, session_id, turn_id,
            status, available_at, enqueued_at, attempts, updated_at
          ) VALUES ($1,$2,$3,$4,$5,$6,'queued',$7,$8,0,$8)
          ON CONFLICT (owner_id, coordinator_id, item_id) DO NOTHING
          RETURNING *`,
          [
            randomUUID(),
            queueInput.ownerId,
            queueInput.coordinatorId,
            item.id,
            queueInput.sessionId,
            queueInput.turnId,
            queueInput.availableAt,
            queueInput.enqueuedAt,
          ],
        );
        if (qRes.rows[0]) queueEntry = rowToTriageQueueEntry(qRes.rows[0]);
      }
      return { inserted: true, item, ...(queueEntry && { queueEntry }) };
    });
  }
}
