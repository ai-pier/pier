import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { priorityToBucket, type BriefingItem, type BriefingTriageQueueEntry } from './model.ts';
import type {
  EnqueueTriageInput,
  ExpectedActiveItemTarget,
  IngestInboxMessageResult,
  UpsertBriefingItemInput,
} from './store-schema.ts';
import type { SqliteBriefingInboxRepo } from './store-sqlite-inbox.ts';
import type { SqliteBriefingItemsRepo } from './store-sqlite-items.ts';

interface SessionWatermarkRow {
  last_cursor: number | null;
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

export class SqliteBriefingSyncRepo {
  private readonly db: DatabaseSync;
  private readonly items: SqliteBriefingItemsRepo;
  private readonly inbox: SqliteBriefingInboxRepo;

  constructor(db: DatabaseSync, items: SqliteBriefingItemsRepo, inbox: SqliteBriefingInboxRepo) {
    this.db = db;
    this.items = items;
    this.inbox = inbox;
  }

  private queryOne<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...params) as unknown as T | undefined;
  }

  private queryAll<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...params) as unknown as T[];
  }

  /**
   * Optimistically resolves active items only when `COALESCE(active_since, created_at)` still
   * matches the caller's snapshot, and skips triage queue rows ONLY for items actually updated.
   */
  resolveItemsByIds(
    ownerId: string,
    targets: readonly ExpectedActiveItemTarget[],
    resolvedBy: string,
    resolvedAt: string,
  ): { resolved: number; skippedQueue: number } {
    if (targets.length === 0) return { resolved: 0, skippedQueue: 0 };
    const now = new Date().toISOString();
    const updatedIds: string[] = [];
    let skippedQueue = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const updateItemStmt = this.db.prepare(
        `UPDATE briefing_items
            SET status = 'resolved', snoozed_until = NULL, resolved_at = ?, resolved_by = ?, updated_at = ?
          WHERE owner_id = ? AND id = ? AND status IN ('open', 'snoozed')
            AND COALESCE(active_since, created_at) = ?`,
      );
      for (const target of targets) {
        const res = updateItemStmt.run(
          resolvedAt,
          resolvedBy,
          now,
          ownerId,
          target.id,
          target.expectedActiveSince,
        );
        if (Number(res.changes ?? 0) > 0) updatedIds.push(target.id);
      }
      for (let i = 0; i < updatedIds.length; i += 200) {
        const chunk = updatedIds.slice(i, i + 200);
        const ph = chunk.map(() => '?').join(', ');
        const r2 = this.db
          .prepare(
            `UPDATE briefing_triage_queue
                SET status = 'skipped', updated_at = ?
              WHERE owner_id = ? AND status IN ('queued', 'processing') AND item_id IN (${ph})`,
          )
          .run(now, ownerId, ...chunk);
        skippedQueue += Number(r2.changes ?? 0);
      }
      this.db.exec('COMMIT');
      return { resolved: updatedIds.length, skippedQueue };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private getSessionWatermarkInTx(
    ownerId: string,
    sessionId: string,
  ): SessionWatermarkRow | undefined {
    return this.queryOne<SessionWatermarkRow>(
      'SELECT last_cursor, last_event_at, last_turn_id FROM briefing_session_watermarks WHERE owner_id = ? AND session_id = ?',
      ownerId,
      sessionId,
    );
  }

  private upsertSessionWatermarkInTx(
    ownerId: string,
    sessionId: string,
    input: { cursor?: number; eventAt?: string; turnId?: string },
    nowIso: string,
  ): void {
    const prev = this.getSessionWatermarkInTx(ownerId, sessionId);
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
    this.db
      .prepare(
        `INSERT INTO briefing_session_watermarks (owner_id, session_id, last_cursor, last_event_at, last_turn_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_id, session_id) DO UPDATE SET
           last_cursor = excluded.last_cursor,
           last_event_at = excluded.last_event_at,
           last_turn_id = excluded.last_turn_id,
           updated_at = excluded.updated_at`,
      )
      .run(ownerId, sessionId, nextCursor, nextEventAt, nextTurnId, nowIso);
  }

  private getMaxEventCursorForSession(ownerId: string, sessionId: string): number | undefined {
    const row = this.queryOne<{ max_cursor: number | null }>(
      'SELECT MAX(event_cursor) AS max_cursor FROM briefing_items WHERE owner_id = ? AND session_id = ? AND event_cursor IS NOT NULL',
      ownerId,
      sessionId,
    );
    return row?.max_cursor !== null && row?.max_cursor !== undefined
      ? Number(row.max_cursor)
      : undefined;
  }

  private resolveEarlierTurnsInTx(
    ownerId: string,
    sessionId: string,
    trimmedTurnId: string,
    resolvedBy: string,
    nowIso: string,
    positiveCursor?: number,
  ): { resolved: number; skippedQueue: number } {
    const clauses = [
      'owner_id = ?',
      'session_id = ?',
      "status IN ('open', 'snoozed')",
      '(turn_id IS NULL OR turn_id != ?)',
    ];
    const params: SQLInputValue[] = [ownerId, sessionId, trimmedTurnId];
    if (positiveCursor !== undefined) {
      clauses.push('(event_cursor IS NULL OR event_cursor < ?)');
      params.push(positiveCursor);
    }
    const targetRows = this.queryAll<{ id: string }>(
      `SELECT id FROM briefing_items WHERE ${clauses.join(' AND ')}`,
      ...params,
    );
    if (targetRows.length === 0) return { resolved: 0, skippedQueue: 0 };
    const ids = targetRows.map((r) => r.id);
    const ph = ids.map(() => '?').join(', ');
    const r1 = this.db
      .prepare(
        `UPDATE briefing_items
            SET status = 'resolved', snoozed_until = NULL, resolved_at = ?, resolved_by = ?, updated_at = ?
          WHERE owner_id = ? AND status IN ('open', 'snoozed') AND id IN (${ph})`,
      )
      .run(nowIso, resolvedBy, nowIso, ownerId, ...ids);
    const r2 = this.db
      .prepare(
        `UPDATE briefing_triage_queue
            SET status = 'skipped', updated_at = ?
          WHERE owner_id = ? AND status IN ('queued', 'processing') AND item_id IN (${ph})`,
      )
      .run(nowIso, ownerId, ...ids);
    return { resolved: Number(r1.changes ?? 0), skippedQueue: Number(r2.changes ?? 0) };
  }

  progressSessionTurn(
    ownerId: string,
    sessionId: string,
    newTurnId: string,
    resolvedBy: string,
    nowIso: string,
    options?: { eventCursor?: number; eventAt?: string },
  ): { resolved: number; skippedQueue: number } {
    const trimmedTurnId = newTurnId.trim();
    if (!trimmedTurnId) return { resolved: 0, skippedQueue: 0 };
    const eventCursor = options?.eventCursor;
    const positiveCursor =
      typeof eventCursor === 'number' && Number.isFinite(eventCursor) && eventCursor > 0
        ? eventCursor
        : undefined;
    const eventAtMs = parseMs(options?.eventAt);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const wm = this.getSessionWatermarkInTx(ownerId, sessionId);
      const wmCursor =
        wm?.last_cursor !== null && wm?.last_cursor !== undefined
          ? Number(wm.last_cursor)
          : undefined;
      const itemMaxCursor = this.getMaxEventCursorForSession(ownerId, sessionId);
      const effectiveCursor =
        wmCursor !== undefined && itemMaxCursor !== undefined
          ? Math.max(wmCursor, itemMaxCursor)
          : (wmCursor ?? itemMaxCursor);

      if (positiveCursor !== undefined) {
        if (effectiveCursor !== undefined && positiveCursor <= effectiveCursor) {
          this.db.exec('COMMIT');
          return { resolved: 0, skippedQueue: 0 };
        }
      } else {
        const wmEventAtMs = parseMs(wm?.last_event_at);
        if (eventAtMs !== undefined && wmEventAtMs !== undefined && eventAtMs < wmEventAtMs) {
          this.db.exec('COMMIT');
          return { resolved: 0, skippedQueue: 0 };
        }
        const seenTurn = this.queryOne<{ status: string }>(
          'SELECT status FROM briefing_items WHERE owner_id = ? AND session_id = ? AND turn_id = ? LIMIT 1',
          ownerId,
          sessionId,
          trimmedTurnId,
        );
        if (seenTurn) {
          this.db.exec('COMMIT');
          return { resolved: 0, skippedQueue: 0 };
        }
      }

      this.upsertSessionWatermarkInTx(
        ownerId,
        sessionId,
        {
          ...(positiveCursor !== undefined && { cursor: positiveCursor }),
          ...(options?.eventAt && { eventAt: options.eventAt }),
          turnId: trimmedTurnId,
        },
        nowIso,
      );
      const res = this.resolveEarlierTurnsInTx(
        ownerId,
        sessionId,
        trimmedTurnId,
        resolvedBy,
        nowIso,
        positiveCursor,
      );
      this.db.exec('COMMIT');
      return res;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  ingestInboxMessage(
    itemInput: UpsertBriefingItemInput,
    queueInput?: Omit<EnqueueTriageInput, 'itemId'>,
  ): IngestInboxMessageResult {
    const nowIso = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.items.getItemByOwnerDedupeKey(itemInput.ownerId, itemInput.dedupeKey);
      if (existing) {
        this.db.exec('COMMIT');
        return { inserted: false, item: existing };
      }
      const eventCursor = itemInput.eventCursor;
      const positiveCursor =
        typeof eventCursor === 'number' && Number.isFinite(eventCursor) && eventCursor > 0
          ? eventCursor
          : undefined;
      const trimmedTurnId = itemInput.turnId?.trim();

      if (itemInput.supersedeEarlierTurns) {
        const wm = this.getSessionWatermarkInTx(itemInput.ownerId, itemInput.sessionId);
        const wmCursor =
          wm?.last_cursor !== null && wm?.last_cursor !== undefined
            ? Number(wm.last_cursor)
            : undefined;
        const itemMaxCursor = this.getMaxEventCursorForSession(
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
            const active = this.items.listActiveItemsBySessionIds(itemInput.ownerId, [
              itemInput.sessionId,
            ]);
            let latestActiveMs: number | undefined;
            for (const cur of active) {
              const curMs = parseMs(cur.createdAt);
              if (curMs !== undefined && (latestActiveMs === undefined || curMs > latestActiveMs)) {
                latestActiveMs = curMs;
              }
            }
            const floorMs =
              wmEventAtMs !== undefined && latestActiveMs !== undefined
                ? Math.max(wmEventAtMs, latestActiveMs)
                : (wmEventAtMs ?? latestActiveMs);
            if (floorMs !== undefined && evMs < floorMs) isStale = true;
          }
        }

        if (isStale) {
          const latest = this.items.getLatestItemForSession(itemInput.ownerId, itemInput.sessionId);
          this.db.exec('COMMIT');
          return {
            inserted: false,
            item: latest ?? buildSkippedPlaceholderItem(itemInput, nowIso),
          };
        }

        if (trimmedTurnId) {
          this.resolveEarlierTurnsInTx(
            itemInput.ownerId,
            itemInput.sessionId,
            trimmedTurnId,
            'superseded_by_newer_turn',
            nowIso,
            positiveCursor,
          );
        }
      }

      const item = this.items.upsertItem(itemInput);
      if (itemInput.supersedeEarlierTurns || positiveCursor !== undefined) {
        this.upsertSessionWatermarkInTx(
          itemInput.ownerId,
          itemInput.sessionId,
          {
            ...(positiveCursor !== undefined && { cursor: positiveCursor }),
            eventAt: itemInput.eventAt ?? item.createdAt,
            ...(trimmedTurnId && { turnId: trimmedTurnId }),
          },
          nowIso,
        );
      }

      let queueEntry: BriefingTriageQueueEntry | undefined;
      if (queueInput) {
        const enq = this.inbox.enqueueTriageItem({ ...queueInput, itemId: item.id });
        queueEntry = enq.entry;
      }
      this.db.exec('COMMIT');
      return { inserted: true, item, ...(queueEntry && { queueEntry }) };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
}
