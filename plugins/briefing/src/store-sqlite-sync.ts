import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { BriefingItem, BriefingTriageQueueEntry } from './model.ts';
import type {
  EnqueueTriageInput,
  IngestInboxMessageResult,
  UpsertBriefingItemInput,
} from './store-schema.ts';
import type { SqliteBriefingInboxRepo } from './store-sqlite-inbox.ts';
import type { SqliteBriefingItemsRepo } from './store-sqlite-items.ts';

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

  resolveItemsByIds(
    ownerId: string,
    ids: readonly string[],
    resolvedBy: string,
    resolvedAt: string,
  ): { resolved: number; skippedQueue: number } {
    if (ids.length === 0) return { resolved: 0, skippedQueue: 0 };
    const now = new Date().toISOString();
    let resolved = 0;
    let skippedQueue = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (let i = 0; i < ids.length; i += 200) {
        const chunk = ids.slice(i, i + 200);
        const ph = chunk.map(() => '?').join(', ');
        const r1 = this.db
          .prepare(
            `UPDATE briefing_items
                SET status = 'resolved', snoozed_until = NULL, resolved_at = ?, resolved_by = ?, updated_at = ?
              WHERE owner_id = ? AND status IN ('open', 'snoozed') AND id IN (${ph})`,
          )
          .run(resolvedAt, resolvedBy, now, ownerId, ...chunk);
        resolved += Number(r1.changes ?? 0);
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
      return { resolved, skippedQueue };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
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

  private progressSessionTurnInTx(
    ownerId: string,
    sessionId: string,
    newTurnId: string,
    resolvedBy: string,
    nowIso: string,
    eventCursor?: number,
  ): { resolved: number; skippedQueue: number } {
    const trimmedTurnId = newTurnId.trim();
    if (!trimmedTurnId) return { resolved: 0, skippedQueue: 0 };
    const hasPositiveCursor =
      typeof eventCursor === 'number' && Number.isFinite(eventCursor) && eventCursor > 0;
    if (hasPositiveCursor) {
      const maxCursor = this.getMaxEventCursorForSession(ownerId, sessionId);
      if (maxCursor !== undefined && maxCursor >= eventCursor) {
        return { resolved: 0, skippedQueue: 0 };
      }
    } else {
      const seenTurn = this.queryOne<{ status: string }>(
        'SELECT status FROM briefing_items WHERE owner_id = ? AND session_id = ? AND turn_id = ? LIMIT 1',
        ownerId,
        sessionId,
        trimmedTurnId,
      );
      if (seenTurn) return { resolved: 0, skippedQueue: 0 };
    }
    const clauses = [
      'owner_id = ?',
      'session_id = ?',
      "status IN ('open', 'snoozed')",
      '(turn_id IS NULL OR turn_id != ?)',
    ];
    const params: SQLInputValue[] = [ownerId, sessionId, trimmedTurnId];
    if (hasPositiveCursor) {
      clauses.push('(event_cursor IS NULL OR event_cursor < ?)');
      params.push(eventCursor);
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
    options?: { eventCursor?: number },
  ): { resolved: number; skippedQueue: number } {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const res = this.progressSessionTurnInTx(
        ownerId,
        sessionId,
        newTurnId,
        resolvedBy,
        nowIso,
        options?.eventCursor,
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
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.items.getItemByOwnerDedupeKey(itemInput.ownerId, itemInput.dedupeKey);
      if (existing) {
        this.db.exec('COMMIT');
        return { inserted: false, item: existing };
      }
      const eventCursor = itemInput.eventCursor;
      const hasPositiveCursor =
        typeof eventCursor === 'number' && Number.isFinite(eventCursor) && eventCursor > 0;
      if (itemInput.supersedeEarlierTurns) {
        if (hasPositiveCursor) {
          const maxCursor = this.getMaxEventCursorForSession(
            itemInput.ownerId,
            itemInput.sessionId,
          );
          if (maxCursor !== undefined && maxCursor >= eventCursor) {
            const latest = this.items.getLatestItemForSession(
              itemInput.ownerId,
              itemInput.sessionId,
            );
            this.db.exec('COMMIT');
            if (latest) return { inserted: false, item: latest };
          }
        } else if (itemInput.eventAt) {
          const evMs = Date.parse(itemInput.eventAt);
          if (Number.isFinite(evMs)) {
            const active = this.items.listActiveItemsBySessionIds(itemInput.ownerId, [
              itemInput.sessionId,
            ]);
            const latestActive = active.reduce<BriefingItem | undefined>((best, cur) => {
              if (!best) return cur;
              return Date.parse(cur.createdAt) > Date.parse(best.createdAt) ? cur : best;
            }, undefined);
            if (latestActive && evMs < Date.parse(latestActive.createdAt)) {
              this.db.exec('COMMIT');
              return { inserted: false, item: latestActive };
            }
          }
        }
        if (itemInput.turnId?.trim()) {
          this.progressSessionTurnInTx(
            itemInput.ownerId,
            itemInput.sessionId,
            itemInput.turnId.trim(),
            'superseded_by_newer_turn',
            new Date().toISOString(),
            hasPositiveCursor ? eventCursor : undefined,
          );
        }
      }
      const item = this.items.upsertItem(itemInput);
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
