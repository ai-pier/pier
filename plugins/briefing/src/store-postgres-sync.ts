import { randomUUID } from 'node:crypto';
import type { PluginPostgresDatabaseContext, PluginSqlExecutor } from '@ai-pier/core/plugin';
import { priorityToBucket, type BriefingItem, type BriefingTriageQueueEntry } from './model.ts';
import type { PostgresBriefingV4Tables } from './store-migrations-v4.ts';
import {
  rowToItem,
  rowToTriageQueueEntry,
  type BriefingItemRow,
  type BriefingTriageQueueRow,
  type EnqueueTriageInput,
  type ExpectedActiveItemTarget,
  type IngestInboxMessageResult,
  type UpsertBriefingItemInput,
} from './store-schema.ts';

interface SessionWatermarkRow {
  last_cursor: string | number | null;
  last_event_at: string | null;
  last_turn_id: string | null;
}

function parseMs(raw?: string | null): number | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : undefined;
}

function maxTimestampIso(a?: string | null, b?: string | null): string | null {
  const aMs = parseMs(a);
  const bMs = parseMs(b);
  if (aMs !== undefined && bMs !== undefined) {
    return new Date(Math.max(aMs, bMs)).toISOString();
  }
  if (aMs !== undefined) return new Date(aMs).toISOString();
  if (bMs !== undefined) return new Date(bMs).toISOString();
  return null;
}

function buildSkippedPlaceholderItem(input: UpsertBriefingItemInput, now: string): BriefingItem {
  return {
    id: '',
    ownerId: input.ownerId,
    ...(input.coordinatorId ? { coordinatorId: input.coordinatorId } : {}),
    dedupeKey: input.dedupeKey,
    sessionId: input.sessionId,
    sessionTitle: input.sessionTitle,
    ...(input.turnId ? { turnId: input.turnId } : {}),
    source: input.source,
    bucket: input.bucket ?? priorityToBucket(input.priority),
    priority: input.priority,
    reason: input.reason,
    title: input.title,
    summary: input.summary,
    triageStatus: 'triaged',
    suggestedOptions: [],
    status: 'resolved',
    createdAt: now,
    updatedAt: now,
  };
}

export class PostgresBriefingSyncRepo {
  private readonly db: PluginPostgresDatabaseContext;
  private readonly t: PostgresBriefingV4Tables;

  constructor(db: PluginPostgresDatabaseContext, tables: PostgresBriefingV4Tables) {
    this.db = db;
    this.t = tables;
  }

  /**
   * Optimistically resolves active items only when `COALESCE(active_since, created_at)` still
   * matches the caller's snapshot, and skips triage queue rows ONLY for items actually updated.
   */
  async resolveItemsByIds(
    ownerId: string,
    targets: readonly ExpectedActiveItemTarget[],
    resolvedBy: string,
    resolvedAt: string,
  ): Promise<{ resolved: number; skippedQueue: number }> {
    if (targets.length === 0) return { resolved: 0, skippedQueue: 0 };
    const now = new Date().toISOString();
    return this.db.transaction(async (tx) => {
      let resolved = 0;
      let skippedQueue = 0;
      for (let i = 0; i < targets.length; i += 200) {
        const chunk = targets.slice(i, i + 200);
        const ids = chunk.map((t) => t.id);
        const versions = chunk.map((t) => t.expectedActiveSince);
        const r1 = await tx.query<{ id: string }>(
          `UPDATE ${this.t.items} AS bi
              SET status = 'resolved', snoozed_until = NULL, resolved_at = $1, resolved_by = $2, updated_at = $3
             FROM UNNEST($5::text[], $6::text[]) AS v(id, expected_active_since)
            WHERE bi.owner_id = $4
              AND bi.id = v.id
              AND bi.status IN ('open', 'snoozed')
              AND COALESCE(bi.active_since, bi.created_at) = v.expected_active_since
           RETURNING bi.id`,
          [resolvedAt, resolvedBy, now, ownerId, ids, versions],
        );
        const updatedIds = r1.rows.map((r) => r.id);
        resolved += updatedIds.length;
        if (updatedIds.length > 0) {
          const phQ = updatedIds.map((_, idx) => `$${idx + 3}`).join(', ');
          const r2 = await tx.query(
            `UPDATE ${this.t.triageQueue}
                SET status = 'skipped', updated_at = $1
              WHERE owner_id = $2 AND status IN ('queued', 'processing') AND item_id IN (${phQ})`,
            [now, ownerId, ...updatedIds],
          );
          skippedQueue += r2.rowCount ?? 0;
        }
      }
      return { resolved, skippedQueue };
    });
  }

  private async getSessionWatermarkInTx(
    tx: PluginSqlExecutor,
    ownerId: string,
    sessionId: string,
  ): Promise<SessionWatermarkRow | undefined> {
    const res = await tx.query<SessionWatermarkRow & Record<string, unknown>>(
      `SELECT last_cursor, last_event_at, last_turn_id FROM ${this.t.sessionWatermarks} WHERE owner_id = $1 AND session_id = $2`,
      [ownerId, sessionId],
    );
    return res.rows[0];
  }

  private async upsertSessionWatermarkInTx(
    tx: PluginSqlExecutor,
    ownerId: string,
    sessionId: string,
    input: { cursor?: number; eventAt?: string; turnId?: string },
    nowIso: string,
  ): Promise<void> {
    const prev = await this.getSessionWatermarkInTx(tx, ownerId, sessionId);
    const prevCursor =
      prev?.last_cursor !== null && prev?.last_cursor !== undefined
        ? Number(prev.last_cursor)
        : undefined;
    const nextCursor =
      input.cursor !== undefined
        ? prevCursor !== undefined
          ? Math.max(prevCursor, input.cursor)
          : input.cursor
        : (prevCursor ?? null);
    const nextEventAt = maxTimestampIso(prev?.last_event_at, input.eventAt);
    const nextTurnId = input.turnId?.trim() || prev?.last_turn_id || null;
    await tx.query(
      `INSERT INTO ${this.t.sessionWatermarks} (owner_id, session_id, last_cursor, last_event_at, last_turn_id, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (owner_id, session_id) DO UPDATE SET
         last_cursor = EXCLUDED.last_cursor,
         last_event_at = EXCLUDED.last_event_at,
         last_turn_id = EXCLUDED.last_turn_id,
         updated_at = EXCLUDED.updated_at`,
      [ownerId, sessionId, nextCursor, nextEventAt, nextTurnId, nowIso],
    );
  }

  private async getMaxEventCursorInTx(
    tx: PluginSqlExecutor,
    ownerId: string,
    sessionId: string,
  ): Promise<number | undefined> {
    const res = await tx.query<{ max_cursor: string | number | null }>(
      `SELECT MAX(event_cursor) AS max_cursor FROM ${this.t.items} WHERE owner_id = $1 AND session_id = $2 AND event_cursor IS NOT NULL`,
      [ownerId, sessionId],
    );
    const val = res.rows[0]?.max_cursor;
    return val !== null && val !== undefined ? Number(val) : undefined;
  }

  private async resolveEarlierTurnsInTx(
    tx: PluginSqlExecutor,
    ownerId: string,
    sessionId: string,
    trimmedTurnId: string,
    resolvedBy: string,
    nowIso: string,
    positiveCursor?: number,
  ): Promise<{ resolved: number; skippedQueue: number }> {
    const params: unknown[] = [ownerId, sessionId, trimmedTurnId];
    const cursorClause =
      positiveCursor !== undefined ? ` AND (event_cursor IS NULL OR event_cursor < $4)` : '';
    if (positiveCursor !== undefined) params.push(positiveCursor);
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
  }

  async progressSessionTurn(
    ownerId: string,
    sessionId: string,
    newTurnId: string,
    resolvedBy: string,
    nowIso: string,
    options?: { eventCursor?: number; eventAt?: string },
  ): Promise<{ resolved: number; skippedQueue: number }> {
    const trimmedTurnId = newTurnId.trim();
    if (!trimmedTurnId) return { resolved: 0, skippedQueue: 0 };
    const eventCursor = options?.eventCursor;
    const positiveCursor =
      typeof eventCursor === 'number' && Number.isFinite(eventCursor) && eventCursor > 0
        ? eventCursor
        : undefined;
    const eventAtMs = parseMs(options?.eventAt);

    return this.db.transaction(async (tx) => {
      const wm = await this.getSessionWatermarkInTx(tx, ownerId, sessionId);
      const wmCursor =
        wm?.last_cursor !== null && wm?.last_cursor !== undefined
          ? Number(wm.last_cursor)
          : undefined;
      const itemMaxCursor = await this.getMaxEventCursorInTx(tx, ownerId, sessionId);
      const effectiveCursor =
        wmCursor !== undefined && itemMaxCursor !== undefined
          ? Math.max(wmCursor, itemMaxCursor)
          : (wmCursor ?? itemMaxCursor);

      if (positiveCursor !== undefined) {
        if (effectiveCursor !== undefined && positiveCursor <= effectiveCursor) {
          return { resolved: 0, skippedQueue: 0 };
        }
      } else {
        const wmEventAtMs = parseMs(wm?.last_event_at);
        if (eventAtMs !== undefined && wmEventAtMs !== undefined && eventAtMs < wmEventAtMs) {
          return { resolved: 0, skippedQueue: 0 };
        }
        const seen = await tx.query<{ id: string }>(
          `SELECT id FROM ${this.t.items} WHERE owner_id = $1 AND session_id = $2 AND turn_id = $3 LIMIT 1`,
          [ownerId, sessionId, trimmedTurnId],
        );
        if (seen.rows[0]) return { resolved: 0, skippedQueue: 0 };
      }

      await this.upsertSessionWatermarkInTx(
        tx,
        ownerId,
        sessionId,
        {
          ...(positiveCursor !== undefined && { cursor: positiveCursor }),
          ...(options?.eventAt && { eventAt: options.eventAt }),
          turnId: trimmedTurnId,
        },
        nowIso,
      );
      return this.resolveEarlierTurnsInTx(
        tx,
        ownerId,
        sessionId,
        trimmedTurnId,
        resolvedBy,
        nowIso,
        positiveCursor,
      );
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
      const positiveCursor =
        typeof eventCursor === 'number' && Number.isFinite(eventCursor) && eventCursor > 0
          ? eventCursor
          : undefined;
      const trimmedTurnId = itemInput.turnId?.trim();

      if (itemInput.supersedeEarlierTurns) {
        const wm = await this.getSessionWatermarkInTx(tx, itemInput.ownerId, itemInput.sessionId);
        const wmCursor =
          wm?.last_cursor !== null && wm?.last_cursor !== undefined
            ? Number(wm.last_cursor)
            : undefined;
        const itemMaxCursor = await this.getMaxEventCursorInTx(
          tx,
          itemInput.ownerId,
          itemInput.sessionId,
        );
        const effectiveCursor =
          wmCursor !== undefined && itemMaxCursor !== undefined
            ? Math.max(wmCursor, itemMaxCursor)
            : (wmCursor ?? itemMaxCursor);

        let isStale = false;
        if (positiveCursor !== undefined) {
          if (effectiveCursor !== undefined && positiveCursor < effectiveCursor) {
            isStale = true;
          } else if (itemMaxCursor !== undefined && positiveCursor <= itemMaxCursor) {
            isStale = true;
          } else if (
            wmCursor !== undefined &&
            positiveCursor === wmCursor &&
            wm?.last_turn_id &&
            trimmedTurnId &&
            wm.last_turn_id !== trimmedTurnId
          ) {
            isStale = true;
          }
        } else {
          const evMs = parseMs(itemInput.eventAt);
          if (evMs !== undefined) {
            const wmEventAtMs = parseMs(wm?.last_event_at);
            const latestActive = await tx.query<BriefingItemRow & Record<string, unknown>>(
              `SELECT * FROM ${this.t.items} WHERE owner_id = $1 AND session_id = $2 AND status IN ('open', 'snoozed') ORDER BY created_at DESC LIMIT 1`,
              [itemInput.ownerId, itemInput.sessionId],
            );
            const activeMs = parseMs(latestActive.rows[0]?.created_at);
            const floorMs =
              wmEventAtMs !== undefined && activeMs !== undefined
                ? Math.max(wmEventAtMs, activeMs)
                : (wmEventAtMs ?? activeMs);
            if (floorMs !== undefined && evMs < floorMs) isStale = true;
          }
        }

        if (isStale) {
          const latestRes = await tx.query<BriefingItemRow & Record<string, unknown>>(
            `SELECT * FROM ${this.t.items} WHERE owner_id = $1 AND session_id = $2 ORDER BY COALESCE(event_cursor, -1) DESC, created_at DESC LIMIT 1`,
            [itemInput.ownerId, itemInput.sessionId],
          );
          return {
            inserted: false,
            item: latestRes.rows[0]
              ? rowToItem(latestRes.rows[0])
              : buildSkippedPlaceholderItem(itemInput, now),
          };
        }

        if (trimmedTurnId) {
          await this.resolveEarlierTurnsInTx(
            tx,
            itemInput.ownerId,
            itemInput.sessionId,
            trimmedTurnId,
            'superseded_by_newer_turn',
            now,
            positiveCursor,
          );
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
      if (itemInput.supersedeEarlierTurns || positiveCursor !== undefined) {
        await this.upsertSessionWatermarkInTx(
          tx,
          itemInput.ownerId,
          itemInput.sessionId,
          {
            ...(positiveCursor !== undefined && { cursor: positiveCursor }),
            eventAt: itemInput.eventAt ?? item.createdAt,
            ...(trimmedTurnId && { turnId: trimmedTurnId }),
          },
          now,
        );
      }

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
