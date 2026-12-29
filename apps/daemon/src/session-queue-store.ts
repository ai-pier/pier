import type { DatabaseSync } from 'node:sqlite';
import { PierError, sessionQueueLimits, type Receipt } from '@ai-pier/core';
import {
  assertExistingQueueRowMatches,
  effectiveQueueOperationId,
  generateQueuedMessageId,
  mapSessionQueueRow,
  matchesAttemptGuard,
  serializeQueuePayload,
  withPayloadActiveRequestId,
  withPayloadReceipt,
  type CancelQueuedMessageOutcome,
  type ClaimQueuedMessageByIdResult,
  type EnqueueSessionMessageInput,
  type EnqueueSessionMessageResult,
  type MarkDeliveredOptions,
  type PrioritizeQueuedMessageOutcome,
  type QueueAttemptGuard,
  type RawSessionQueueRow,
  type SessionQueueStore,
  type StoredQueuedMessageRow,
} from './session-queue-types.ts';

export class SqliteSessionQueueStore implements SessionQueueStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private findRawByRequestId(requestId: string): RawSessionQueueRow | undefined {
    return this.db
      .prepare(
        `SELECT id, session_id, request_id, owner_id, seq, payload_json, status,
                error_code, error_message, created_at, updated_at
         FROM session_message_queue
         WHERE request_id = ?`,
      )
      .get(requestId) as unknown as RawSessionQueueRow | undefined;
  }

  private computePosition(sessionId: string, seq: number): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS pos
         FROM session_message_queue
         WHERE session_id = ? AND status IN ('queued', 'dispatching') AND seq <= ?`,
      )
      .get(sessionId, seq) as { pos?: number } | undefined;
    return Math.max(1, Number(row?.pos ?? 1));
  }

  async enqueue(input: EnqueueSessionMessageInput): Promise<EnqueueSessionMessageResult> {
    const { json, bytes } = serializeQueuePayload(input.payload);
    return this.transaction(() => {
      const existingRaw = this.findRawByRequestId(input.requestId);
      if (existingRaw) {
        const existing = mapSessionQueueRow(existingRaw);
        assertExistingQueueRowMatches(
          existing,
          input.sessionId,
          input.payload.digest,
          input.legacyDigest,
          input.payload.settings,
        );
        const position =
          existing.status === 'delivered' ? 0 : this.computePosition(input.sessionId, existing.seq);
        return { row: existing, position, deduplicated: true };
      }

      const activeStats = this.db
        .prepare(
          `SELECT COUNT(*) AS count, COALESCE(SUM(LENGTH(CAST(payload_json AS BLOB))), 0) AS total_bytes
           FROM session_message_queue
           WHERE session_id = ? AND status IN ('queued', 'dispatching')`,
        )
        .get(input.sessionId) as { count?: number; total_bytes?: number } | undefined;
      const activeCount = Number(activeStats?.count ?? 0);
      const activeBytes = Number(activeStats?.total_bytes ?? 0);
      if (activeCount >= sessionQueueLimits.maxPerSession) {
        throw new PierError(
          'queue_full',
          `该会话排队消息已达上限（最多 ${sessionQueueLimits.maxPerSession} 条），请等待发送或取消部分排队消息后再试。`,
          429,
        );
      }
      if (activeBytes + bytes > sessionQueueLimits.maxSessionBytes) {
        throw new PierError(
          'queue_full',
          '该会话待发队列总容量已达上限，请等待部分消息发出后再继续排队。',
          429,
        );
      }

      const seqRow = this.db
        .prepare(
          `SELECT COALESCE(MAX(seq), 0) AS max_seq
           FROM session_message_queue
           WHERE session_id = ?`,
        )
        .get(input.sessionId) as { max_seq?: number } | undefined;
      const seq = Number(seqRow?.max_seq ?? 0) + 1;
      const id = generateQueuedMessageId();
      const now = new Date().toISOString();

      this.db
        .prepare(
          `INSERT INTO session_message_queue
             (id, session_id, request_id, owner_id, seq, payload_json, status, error_code, error_message, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'queued', NULL, NULL, ?, ?)`,
        )
        .run(id, input.sessionId, input.requestId, input.ownerId ?? null, seq, json, now, now);

      const inserted = mapSessionQueueRow({
        id,
        session_id: input.sessionId,
        request_id: input.requestId,
        owner_id: input.ownerId ?? null,
        seq,
        payload_json: json,
        status: 'queued',
        error_code: null,
        error_message: null,
        created_at: now,
        updated_at: now,
      });
      return {
        row: inserted,
        position: activeCount + 1,
        deduplicated: false,
      };
    });
  }

  async listActive(sessionId: string): Promise<StoredQueuedMessageRow[]> {
    const rows = this.db
      .prepare(
        `SELECT id, session_id, request_id, owner_id, seq, payload_json, status,
                error_code, error_message, created_at, updated_at
         FROM session_message_queue
         WHERE session_id = ? AND status IN ('queued', 'dispatching')
         ORDER BY seq ASC`,
      )
      .all(sessionId) as unknown as RawSessionQueueRow[];
    return rows.map(mapSessionQueueRow);
  }

  async listQueuedSessionIds(): Promise<string[]> {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT session_id
         FROM session_message_queue
         WHERE status = 'queued'
         ORDER BY session_id ASC`,
      )
      .all() as Array<{ session_id: string }>;
    return rows.map((row) => String(row.session_id));
  }

  async listDispatching(): Promise<StoredQueuedMessageRow[]> {
    const rows = this.db
      .prepare(
        `SELECT id, session_id, request_id, owner_id, seq, payload_json, status,
                error_code, error_message, created_at, updated_at
         FROM session_message_queue
         WHERE status = 'dispatching'
         ORDER BY session_id ASC, seq ASC`,
      )
      .all() as unknown as RawSessionQueueRow[];
    return rows.map(mapSessionQueueRow);
  }

  async listDispatchingSessions(): Promise<string[]> {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT session_id
         FROM session_message_queue
         WHERE status = 'dispatching'
         ORDER BY session_id ASC`,
      )
      .all() as Array<{ session_id: string }>;
    return rows.map((row) => String(row.session_id));
  }

  async listDispatchingForDevice(deviceId: string): Promise<StoredQueuedMessageRow[]> {
    const prefix = `device.${deviceId}.`;
    const rows = this.db
      .prepare(
        `SELECT id, session_id, request_id, owner_id, seq, payload_json, status,
                error_code, error_message, created_at, updated_at
         FROM session_message_queue
         WHERE status = 'dispatching' AND substr(session_id, 1, ?) = ?
         ORDER BY session_id ASC, seq ASC`,
      )
      .all(prefix.length, prefix) as unknown as RawSessionQueueRow[];
    return rows.map(mapSessionQueueRow);
  }

  async listDispatchingForSession(sessionId: string): Promise<StoredQueuedMessageRow[]> {
    const rows = this.db
      .prepare(
        `SELECT id, session_id, request_id, owner_id, seq, payload_json, status,
                error_code, error_message, created_at, updated_at
         FROM session_message_queue
         WHERE status = 'dispatching' AND session_id = ?
         ORDER BY seq ASC`,
      )
      .all(sessionId) as unknown as RawSessionQueueRow[];
    return rows.map(mapSessionQueueRow);
  }

  async hasActive(sessionId: string): Promise<boolean> {
    const row = this.db
      .prepare(
        `SELECT 1 AS ok
         FROM session_message_queue
         WHERE session_id = ? AND status IN ('queued', 'dispatching')
         LIMIT 1`,
      )
      .get(sessionId);
    return Boolean(row);
  }

  async findByRequestId(requestId: string): Promise<StoredQueuedMessageRow | undefined> {
    const raw = this.findRawByRequestId(requestId);
    return raw ? mapSessionQueueRow(raw) : undefined;
  }

  async findById(sessionId: string, id: string): Promise<StoredQueuedMessageRow | undefined> {
    const raw = this.db
      .prepare(
        `SELECT id, session_id, request_id, owner_id, seq, payload_json, status,
                error_code, error_message, created_at, updated_at
         FROM session_message_queue
         WHERE id = ? AND session_id = ?`,
      )
      .get(id, sessionId) as unknown as RawSessionQueueRow | undefined;
    return raw ? mapSessionQueueRow(raw) : undefined;
  }

  async findFailedUnknownByOperationId(
    operationId: string,
  ): Promise<StoredQueuedMessageRow | undefined> {
    const rows = this.db
      .prepare(
        `SELECT id, session_id, request_id, owner_id, seq, payload_json, status,
                error_code, error_message, created_at, updated_at
         FROM session_message_queue
         WHERE status = 'failed' AND error_code = 'delivery_unknown'
         ORDER BY updated_at DESC`,
      )
      .all() as unknown as RawSessionQueueRow[];
    for (const raw of rows) {
      const mapped = mapSessionQueueRow(raw);
      if (mapped.requestId === operationId || effectiveQueueOperationId(mapped) === operationId) {
        return mapped;
      }
    }
    return undefined;
  }

  async claimNext(sessionId: string): Promise<StoredQueuedMessageRow | undefined> {
    return this.transaction(() => {
      const dispatching = this.db
        .prepare(
          `SELECT 1 AS ok
           FROM session_message_queue
           WHERE session_id = ? AND status = 'dispatching'
           LIMIT 1`,
        )
        .get(sessionId);
      if (dispatching) return undefined;

      const head = this.db
        .prepare(
          `SELECT id, session_id, request_id, owner_id, seq, payload_json, status,
                  error_code, error_message, created_at, updated_at
           FROM session_message_queue
           WHERE session_id = ? AND status = 'queued'
           ORDER BY seq ASC
           LIMIT 1`,
        )
        .get(sessionId) as unknown as RawSessionQueueRow | undefined;
      if (!head) return undefined;

      const now = new Date().toISOString();
      const nextPayloadJson = withPayloadActiveRequestId(
        String(head.payload_json),
        String(head.request_id),
        { incrementAttemptVersion: true },
      );
      const updated = this.db
        .prepare(
          `UPDATE session_message_queue
           SET status = 'dispatching', payload_json = ?, updated_at = ?
           WHERE id = ? AND status = 'queued'`,
        )
        .run(nextPayloadJson, now, head.id);
      if (!updated.changes) return undefined;

      return mapSessionQueueRow({
        ...head,
        payload_json: nextPayloadJson,
        status: 'dispatching',
        updated_at: now,
      });
    });
  }

  async claimById(
    sessionId: string,
    id: string,
    activeRequestId?: string,
  ): Promise<ClaimQueuedMessageByIdResult> {
    return this.transaction(() => {
      const target = this.db
        .prepare(
          `SELECT id, session_id, request_id, owner_id, seq, payload_json, status,
                  error_code, error_message, created_at, updated_at
           FROM session_message_queue
           WHERE id = ? AND session_id = ?`,
        )
        .get(id, sessionId) as unknown as RawSessionQueueRow | undefined;
      if (!target) return { outcome: 'not_found' };
      if (target.status === 'dispatching') return { outcome: 'already_dispatching' };
      if (target.status !== 'queued') return { outcome: 'already_settled' };

      const otherDispatching = this.db
        .prepare(
          `SELECT 1 AS ok
           FROM session_message_queue
           WHERE session_id = ? AND status = 'dispatching'
           LIMIT 1`,
        )
        .get(sessionId);
      if (otherDispatching) return { outcome: 'session_dispatching' };

      const now = new Date().toISOString();
      const nextPayloadJson = withPayloadActiveRequestId(
        String(target.payload_json),
        activeRequestId ?? String(target.request_id),
        { incrementAttemptVersion: true },
      );
      const updated = this.db
        .prepare(
          `UPDATE session_message_queue
           SET status = 'dispatching', payload_json = ?, updated_at = ?
           WHERE id = ? AND session_id = ? AND status = 'queued'`,
        )
        .run(nextPayloadJson, now, id, sessionId);
      if (!updated.changes) return { outcome: 'already_settled' };

      return {
        outcome: 'claimed',
        row: mapSessionQueueRow({
          ...target,
          payload_json: nextPayloadJson,
          status: 'dispatching',
          updated_at: now,
        }),
      };
    });
  }

  async setActiveRequestId(id: string, activeRequestId?: string): Promise<boolean> {
    return this.transaction(() => {
      const target = this.db
        .prepare(
          `SELECT payload_json
           FROM session_message_queue
           WHERE id = ? AND status = 'dispatching'`,
        )
        .get(id) as { payload_json?: string } | undefined;
      if (!target?.payload_json) return false;
      const now = new Date().toISOString();
      const nextPayloadJson = withPayloadActiveRequestId(
        String(target.payload_json),
        activeRequestId,
      );
      const res = this.db
        .prepare(
          `UPDATE session_message_queue
           SET payload_json = ?, updated_at = ?
           WHERE id = ? AND status = 'dispatching'`,
        )
        .run(nextPayloadJson, now, id);
      return Number(res.changes) > 0;
    });
  }

  async prioritize(sessionId: string, id: string): Promise<PrioritizeQueuedMessageOutcome> {
    return this.transaction(() => {
      const target = this.db
        .prepare(
          `SELECT status, seq
           FROM session_message_queue
           WHERE id = ? AND session_id = ?`,
        )
        .get(id, sessionId) as { status?: string; seq?: number } | undefined;
      if (!target) return 'not_found';
      if (target.status === 'dispatching') return 'already_dispatching';
      if (target.status !== 'queued') return 'already_settled';

      const targetSeq = Number(target.seq ?? 0);
      const minRow = this.db
        .prepare(
          `SELECT MIN(seq) AS min_seq,
                  SUM(CASE WHEN seq <= ? THEN 1 ELSE 0 END) AS at_or_before
           FROM session_message_queue
           WHERE session_id = ? AND status IN ('queued', 'dispatching')`,
        )
        .get(targetSeq, sessionId) as
        | { min_seq?: number | null; at_or_before?: number | null }
        | undefined;
      const minSeq = minRow?.min_seq != null ? Number(minRow.min_seq) : targetSeq;
      const alreadyStrictlyFirst = targetSeq === minSeq && Number(minRow?.at_or_before ?? 0) === 1;
      const nextSeq = alreadyStrictlyFirst ? targetSeq : minSeq - 1;

      const now = new Date().toISOString();
      const updated = this.db
        .prepare(
          `UPDATE session_message_queue
           SET seq = ?, updated_at = ?
           WHERE id = ? AND session_id = ? AND status = 'queued'`,
        )
        .run(nextSeq, now, id, sessionId);
      return Number(updated.changes) > 0 ? 'prioritized' : 'already_settled';
    });
  }

  async requeue(id: string, guard?: QueueAttemptGuard): Promise<boolean> {
    return this.transaction(() => {
      const target = this.db
        .prepare(
          `SELECT id, session_id, request_id, owner_id, seq, payload_json, status,
                  error_code, error_message, created_at, updated_at
           FROM session_message_queue
           WHERE id = ? AND status = 'dispatching'`,
        )
        .get(id) as unknown as RawSessionQueueRow | undefined;
      if (!target) return false;
      const mapped = mapSessionQueueRow(target);
      if (!matchesAttemptGuard(mapped, guard)) return false;
      const now = new Date().toISOString();
      const nextPayloadJson = withPayloadActiveRequestId(String(target.payload_json), undefined, {
        clearClaimLease: true,
      });
      const res = this.db
        .prepare(
          `UPDATE session_message_queue
           SET status = 'queued', payload_json = ?, updated_at = ?
           WHERE id = ? AND status = 'dispatching' AND payload_json = ?`,
        )
        .run(nextPayloadJson, now, id, target.payload_json);
      return Number(res.changes) === 1;
    });
  }

  async markDelivered(
    id: string,
    receipt?: Receipt,
    guard?: QueueAttemptGuard,
    options?: MarkDeliveredOptions,
  ): Promise<boolean> {
    return this.transaction(() => {
      const target = this.db
        .prepare(
          `SELECT id, session_id, request_id, owner_id, seq, payload_json, status,
                  error_code, error_message, created_at, updated_at
           FROM session_message_queue
           WHERE id = ?`,
        )
        .get(id) as unknown as RawSessionQueueRow | undefined;
      if (!target) return false;
      const canUpgradeUnknown =
        options?.allowUpgradeFromUnknownFailed === true &&
        target.status === 'failed' &&
        target.error_code === 'delivery_unknown';
      const allowedStatus = guard
        ? target.status === 'dispatching' || canUpgradeUnknown
        : target.status === 'dispatching' || target.status === 'queued' || canUpgradeUnknown;
      if (!allowedStatus) return false;
      const mapped = mapSessionQueueRow(target);
      if (!matchesAttemptGuard(mapped, guard)) return false;
      const now = new Date().toISOString();
      const nextPayloadJson = withPayloadReceipt(String(target.payload_json), receipt);
      const res = this.db
        .prepare(
          `UPDATE session_message_queue
           SET status = 'delivered', payload_json = ?, error_code = NULL, error_message = NULL, updated_at = ?
           WHERE id = ? AND status = ? AND payload_json = ?`,
        )
        .run(nextPayloadJson, now, id, target.status, target.payload_json);
      return Number(res.changes) === 1;
    });
  }

  async markFailed(
    id: string,
    errorCode: string,
    errorMessage: string,
    guard?: QueueAttemptGuard,
  ): Promise<boolean> {
    return this.transaction(() => {
      const target = this.db
        .prepare(
          `SELECT id, session_id, request_id, owner_id, seq, payload_json, status,
                  error_code, error_message, created_at, updated_at
           FROM session_message_queue
           WHERE id = ?`,
        )
        .get(id) as unknown as RawSessionQueueRow | undefined;
      if (!target) return false;
      const allowedStatus = guard
        ? target.status === 'dispatching'
        : target.status === 'dispatching' || target.status === 'queued';
      if (!allowedStatus) return false;
      const mapped = mapSessionQueueRow(target);
      if (!matchesAttemptGuard(mapped, guard)) return false;
      const now = new Date().toISOString();
      const res = this.db
        .prepare(
          `UPDATE session_message_queue
           SET status = 'failed', error_code = ?, error_message = ?, updated_at = ?
           WHERE id = ? AND status = ? AND payload_json = ?`,
        )
        .run(errorCode, errorMessage, now, id, target.status, target.payload_json);
      return Number(res.changes) === 1;
    });
  }

  async cancel(sessionId: string, id: string): Promise<CancelQueuedMessageOutcome> {
    return this.transaction(() => {
      const existing = this.db
        .prepare(
          `SELECT status
           FROM session_message_queue
           WHERE id = ? AND session_id = ?`,
        )
        .get(id, sessionId) as { status?: string } | undefined;
      if (!existing) return 'not_found';
      if (existing.status === 'dispatching') return 'already_dispatching';
      if (existing.status !== 'queued') return 'already_settled';

      const now = new Date().toISOString();
      const updated = this.db
        .prepare(
          `UPDATE session_message_queue
           SET status = 'cancelled', updated_at = ?
           WHERE id = ? AND session_id = ? AND status = 'queued'`,
        )
        .run(now, id, sessionId);
      return Number(updated.changes) > 0 ? 'cancelled' : 'already_settled';
    });
  }

  async activeCounts(): Promise<Map<string, number>> {
    const rows = this.db
      .prepare(
        `SELECT session_id, COUNT(*) AS cnt
         FROM session_message_queue
         WHERE status IN ('queued', 'dispatching')
         GROUP BY session_id`,
      )
      .all() as Array<{ session_id?: string; cnt?: number }>;
    const counts = new Map<string, number>();
    for (const row of rows) {
      const count = Number(row.cnt ?? 0);
      if (row.session_id && count > 0) counts.set(String(row.session_id), count);
    }
    return counts;
  }

  async pruneHistory(maxAgeMs: number): Promise<number> {
    const cutoff = new Date(Date.now() - Math.max(0, maxAgeMs)).toISOString();
    const res = this.db
      .prepare(
        `DELETE FROM session_message_queue
         WHERE status IN ('delivered', 'cancelled', 'failed') AND updated_at < ?`,
      )
      .run(cutoff);
    return Number(res.changes);
  }
}
