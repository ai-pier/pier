import { randomUUID } from 'node:crypto';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import { priorityToBucket, type BriefingTriageQueueEntry } from './model.ts';
import type { PostgresBriefingV4Tables } from './store-migrations-v4.ts';
import {
  rowToItem,
  rowToTriageQueueEntry,
  type BriefingItemRow,
  type BriefingTriageQueueRow,
  type EnqueueTriageInput,
  type IngestInboxMessageResult,
  type UpsertBriefingItemInput,
} from './store-schema.ts';

export class PostgresBriefingSyncRepo {
  private readonly db: PluginPostgresDatabaseContext;
  private readonly t: PostgresBriefingV4Tables;

  constructor(db: PluginPostgresDatabaseContext, tables: PostgresBriefingV4Tables) {
    this.db = db;
    this.t = tables;
  }

  async resolveItemsByIds(
    ownerId: string,
    ids: readonly string[],
    resolvedBy: string,
    resolvedAt: string,
  ): Promise<{ resolved: number; skippedQueue: number }> {
    if (ids.length === 0) return { resolved: 0, skippedQueue: 0 };
    const now = new Date().toISOString();
    return this.db.transaction(async (tx) => {
      let resolved = 0;
      let skippedQueue = 0;
      for (let i = 0; i < ids.length; i += 200) {
        const chunk = ids.slice(i, i + 200);
        const phItems = chunk.map((_, idx) => `$${idx + 5}`).join(', ');
        const r1 = await tx.query(
          `UPDATE ${this.t.items}
              SET status = 'resolved', snoozed_until = NULL, resolved_at = $1, resolved_by = $2, updated_at = $3
            WHERE owner_id = $4 AND status IN ('open', 'snoozed') AND id IN (${phItems})`,
          [resolvedAt, resolvedBy, now, ownerId, ...chunk],
        );
        resolved += r1.rowCount ?? 0;
        const phQ = chunk.map((_, idx) => `$${idx + 3}`).join(', ');
        const r2 = await tx.query(
          `UPDATE ${this.t.triageQueue}
              SET status = 'skipped', updated_at = $1
            WHERE owner_id = $2 AND status IN ('queued', 'processing') AND item_id IN (${phQ})`,
          [now, ownerId, ...chunk],
        );
        skippedQueue += r2.rowCount ?? 0;
      }
      return { resolved, skippedQueue };
    });
  }

  async progressSessionTurn(
    ownerId: string,
    sessionId: string,
    newTurnId: string,
    resolvedBy: string,
    nowIso: string,
    options?: { eventCursor?: number },
  ): Promise<{ resolved: number; skippedQueue: number }> {
    const trimmedTurnId = newTurnId.trim();
    if (!trimmedTurnId) return { resolved: 0, skippedQueue: 0 };
    const eventCursor = options?.eventCursor;
    const hasPositiveCursor =
      typeof eventCursor === 'number' && Number.isFinite(eventCursor) && eventCursor > 0;
    return this.db.transaction(async (tx) => {
      if (hasPositiveCursor) {
        const maxRes = await tx.query<{ max_cursor: string | number | null }>(
          `SELECT MAX(event_cursor) AS max_cursor FROM ${this.t.items} WHERE owner_id = $1 AND session_id = $2 AND event_cursor IS NOT NULL`,
          [ownerId, sessionId],
        );
        const maxVal = maxRes.rows[0]?.max_cursor;
        if (maxVal !== null && maxVal !== undefined && Number(maxVal) >= eventCursor) {
          return { resolved: 0, skippedQueue: 0 };
        }
      } else {
        const seen = await tx.query<{ id: string }>(
          `SELECT id FROM ${this.t.items} WHERE owner_id = $1 AND session_id = $2 AND turn_id = $3 LIMIT 1`,
          [ownerId, sessionId, trimmedTurnId],
        );
        if (seen.rows[0]) return { resolved: 0, skippedQueue: 0 };
      }
      const params: unknown[] = [ownerId, sessionId, trimmedTurnId];
      const cursorClause = hasPositiveCursor
        ? ` AND (event_cursor IS NULL OR event_cursor < $4)`
        : '';
      if (hasPositiveCursor) params.push(eventCursor);
      const targets = await tx.query<{ id: string }>(
        `SELECT id FROM ${this.t.items} WHERE owner_id = $1 AND session_id = $2 AND status IN ('open', 'snoozed') AND (turn_id IS NULL OR turn_id != $3)${cursorClause}`,
        params,
      );
      if (targets.rows.length === 0) return { resolved: 0, skippedQueue: 0 };
      const ids = targets.rows.map((r) => r.id);
      const phItems = ids.map((_, idx) => `$${idx + 4}`).join(', ');
      const r1 = await tx.query(
        `UPDATE ${this.t.items}
            SET status = 'resolved', snoozed_until = NULL, resolved_at = $1, resolved_by = $2, updated_at = $1
          WHERE owner_id = $3 AND status IN ('open', 'snoozed') AND id IN (${phItems})`,
        [nowIso, resolvedBy, ownerId, ...ids],
      );
      const phQ = ids.map((_, idx) => `$${idx + 3}`).join(', ');
      const r2 = await tx.query(
        `UPDATE ${this.t.triageQueue}
            SET status = 'skipped', updated_at = $1
          WHERE owner_id = $2 AND status IN ('queued', 'processing') AND item_id IN (${phQ})`,
        [nowIso, ownerId, ...ids],
      );
      return { resolved: r1.rowCount ?? 0, skippedQueue: r2.rowCount ?? 0 };
    });
  }

  async ingestInboxMessage(
    itemInput: UpsertBriefingItemInput,
    queueInput?: Omit<EnqueueTriageInput, 'itemId'>,
  ): Promise<IngestInboxMessageResult> {
    return this.db.transaction(async (tx) => {
      const coordId = itemInput.coordinatorId ?? '';
      const existingRes = await tx.query<BriefingItemRow & Record<string, unknown>>(
        `SELECT * FROM ${this.t.items} WHERE owner_id = $1 AND dedupe_key = $2 ORDER BY (coordinator_id = $3) DESC, updated_at DESC LIMIT 1`,
        [itemInput.ownerId, itemInput.dedupeKey, coordId],
      );
      if (existingRes.rows[0]) {
        return { inserted: false, item: rowToItem(existingRes.rows[0]) };
      }
      const now = new Date().toISOString();
      const eventCursor = itemInput.eventCursor;
      const hasPositiveCursor =
        typeof eventCursor === 'number' && Number.isFinite(eventCursor) && eventCursor > 0;

      if (itemInput.supersedeEarlierTurns) {
        if (hasPositiveCursor) {
          const maxRes = await tx.query<{ max_cursor: string | number | null }>(
            `SELECT MAX(event_cursor) AS max_cursor FROM ${this.t.items} WHERE owner_id = $1 AND session_id = $2 AND event_cursor IS NOT NULL`,
            [itemInput.ownerId, itemInput.sessionId],
          );
          const maxVal = maxRes.rows[0]?.max_cursor;
          if (maxVal !== null && maxVal !== undefined && Number(maxVal) >= eventCursor) {
            const latestRes = await tx.query<BriefingItemRow & Record<string, unknown>>(
              `SELECT * FROM ${this.t.items} WHERE owner_id = $1 AND session_id = $2 ORDER BY COALESCE(event_cursor, -1) DESC, created_at DESC LIMIT 1`,
              [itemInput.ownerId, itemInput.sessionId],
            );
            if (latestRes.rows[0]) return { inserted: false, item: rowToItem(latestRes.rows[0]) };
          }
        } else if (itemInput.eventAt) {
          const evMs = Date.parse(itemInput.eventAt);
          if (Number.isFinite(evMs)) {
            const latestActive = await tx.query<BriefingItemRow & Record<string, unknown>>(
              `SELECT * FROM ${this.t.items} WHERE owner_id = $1 AND session_id = $2 AND status IN ('open', 'snoozed') ORDER BY created_at DESC LIMIT 1`,
              [itemInput.ownerId, itemInput.sessionId],
            );
            const activeRow = latestActive.rows[0];
            if (activeRow) {
              const activeMs = Date.parse(activeRow.created_at);
              if (Number.isFinite(activeMs) && evMs < activeMs) {
                return { inserted: false, item: rowToItem(activeRow) };
              }
            }
          }
        }

        if (itemInput.turnId?.trim()) {
          const supParams: unknown[] = [
            itemInput.ownerId,
            itemInput.sessionId,
            itemInput.turnId.trim(),
          ];
          const cursorClause = hasPositiveCursor
            ? ` AND (event_cursor IS NULL OR event_cursor < $4)`
            : '';
          if (hasPositiveCursor) supParams.push(eventCursor);
          const supTargets = await tx.query<{ id: string }>(
            `SELECT id FROM ${this.t.items} WHERE owner_id = $1 AND session_id = $2 AND status IN ('open', 'snoozed') AND (turn_id IS NULL OR turn_id != $3)${cursorClause}`,
            supParams,
          );
          if (supTargets.rows.length > 0) {
            const supIds = supTargets.rows.map((r) => r.id);
            const phItems = supIds.map((_, idx) => `$${idx + 3}`).join(', ');
            await tx.query(
              `UPDATE ${this.t.items}
                  SET status = 'resolved', snoozed_until = NULL, resolved_at = $1, resolved_by = 'superseded_by_newer_turn', updated_at = $1
                WHERE owner_id = $2 AND status IN ('open', 'snoozed') AND id IN (${phItems})`,
              [now, itemInput.ownerId, ...supIds],
            );
            await tx.query(
              `UPDATE ${this.t.triageQueue}
                  SET status = 'skipped', updated_at = $1
                WHERE owner_id = $2 AND status IN ('queued', 'processing') AND item_id IN (${phItems})`,
              [now, itemInput.ownerId, ...supIds],
            );
          }
        }
      }

      const bucket = itemInput.bucket ?? priorityToBucket(itemInput.priority);
      const triageStatus = itemInput.triageStatus ?? 'triaged';
      const ins = await tx.query<BriefingItemRow & Record<string, unknown>>(
        `INSERT INTO ${this.t.items} (
          id, owner_id, coordinator_id, dedupe_key, session_id, session_title, group_id, group_title, turn_id,
          source, bucket, priority, reason, title, summary, raw_text, triage_status, triage_reason,
          matched_rule_id, triage_error, suggested_options_json, recommended_action, status,
          active_since, event_cursor, metadata_json, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,'open',$25,$26,$23,$24,$24)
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
          itemInput.activeSince ?? null,
          itemInput.eventCursor ?? null,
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
