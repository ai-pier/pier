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
} from '../session-queue-types.ts';
import { advisoryLockKey, type PostgresTableNames } from './postgres-schema.ts';
import type { PgRunner } from './postgres.ts';
import type { SqlExecutor } from './types.ts';

export class PostgresSessionQueueStore implements SessionQueueStore {
  readonly sharedMultiInstance = true;
  private readonly runner: PgRunner;
  private readonly tables: PostgresTableNames;

  constructor(runner: PgRunner, tables: PostgresTableNames) {
    this.runner = runner;
    this.tables = tables;
  }

  private async lockSessionInTx(sessionId: string, tx: SqlExecutor): Promise<void> {
    const lockKey = advisoryLockKey(`ai-pier:session-queue:${this.tables.schema}`, sessionId);
    await tx.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockKey]);
  }

  private async findRawByRequestId(
    executor: SqlExecutor,
    requestId: string,
  ): Promise<RawSessionQueueRow | undefined> {
    const res = await executor.query<RawSessionQueueRow & Record<string, unknown>>(
      `SELECT id, session_id, request_id, owner_id, seq, payload_json, status,
              error_code, error_message, created_at, updated_at
       FROM ${this.tables.sessionMessageQueue}
       WHERE request_id = $1`,
      [requestId],
    );
    return res.rows[0];
  }

  private async computePosition(
    executor: SqlExecutor,
    sessionId: string,
    seq: number,
  ): Promise<number> {
    const res = await executor.query<{ pos: number | string }>(
      `SELECT COUNT(*)::int AS pos
       FROM ${this.tables.sessionMessageQueue}
       WHERE session_id = $1 AND status IN ('queued', 'dispatching') AND seq <= $2`,
      [sessionId, seq],
    );
    return Math.max(1, Number(res.rows[0]?.pos ?? 1));
  }

  async enqueue(input: EnqueueSessionMessageInput): Promise<EnqueueSessionMessageResult> {
    const { json, bytes } = serializeQueuePayload(input.payload);
    return this.runner.transaction(async (tx) => {
      await this.lockSessionInTx(input.sessionId, tx);

      const existingRaw = await this.findRawByRequestId(tx, input.requestId);
      if (existingRaw) {
        const existing = mapSessionQueueRow(existingRaw);
        assertExistingQueueRowMatches(
          existing,
          input.sessionId,
          input.payload.digest,
          input.legacyDigest,
        );
        const position =
          existing.status === 'delivered'
            ? 0
            : await this.computePosition(tx, input.sessionId, existing.seq);
        return { row: existing, position, deduplicated: true };
      }

      const activeRes = await tx.query<{ count: number | string; total_bytes: number | string }>(
        `SELECT COUNT(*)::int AS count,
                COALESCE(SUM(octet_length(payload_json)), 0)::bigint AS total_bytes
         FROM ${this.tables.sessionMessageQueue}
         WHERE session_id = $1 AND status IN ('queued', 'dispatching')`,
        [input.sessionId],
      );
      const activeCount = Number(activeRes.rows[0]?.count ?? 0);
      const activeBytes = Number(activeRes.rows[0]?.total_bytes ?? 0);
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

      const seqRes = await tx.query<{ max_seq: number | string }>(
        `SELECT COALESCE(MAX(seq), 0)::bigint AS max_seq
         FROM ${this.tables.sessionMessageQueue}
         WHERE session_id = $1`,
        [input.sessionId],
      );
      const seq = Number(seqRes.rows[0]?.max_seq ?? 0) + 1;
      const id = generateQueuedMessageId();
      const now = new Date().toISOString();

      const insertedRes = await tx.query<RawSessionQueueRow & Record<string, unknown>>(
        `INSERT INTO ${this.tables.sessionMessageQueue}
           (id, session_id, request_id, owner_id, seq, payload_json, status, error_code, error_message, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'queued', NULL, NULL, $7, $8)
         ON CONFLICT (request_id) DO NOTHING
         RETURNING id, session_id, request_id, owner_id, seq, payload_json, status,
                   error_code, error_message, created_at, updated_at`,
        [id, input.sessionId, input.requestId, input.ownerId ?? null, seq, json, now, now],
      );
      if (!insertedRes.rows.length) {
        // Concurrent requestId race across sessions: re-read and validate strictly.
        const raced = await this.findRawByRequestId(tx, input.requestId);
        if (!raced) {
          throw new PierError('request_conflict', '这个请求标识已用于另一次操作。', 409);
        }
        const existing = mapSessionQueueRow(raced);
        assertExistingQueueRowMatches(existing, input.sessionId, input.payload.digest);
        const position =
          existing.status === 'delivered'
            ? 0
            : await this.computePosition(tx, input.sessionId, existing.seq);
        return { row: existing, position, deduplicated: true };
      }

      return {
        row: mapSessionQueueRow(insertedRes.rows[0]!),
        position: activeCount + 1,
        deduplicated: false,
      };
    });
  }

  async listActive(sessionId: string): Promise<StoredQueuedMessageRow[]> {
    const res = await this.runner.query<RawSessionQueueRow & Record<string, unknown>>(
      `SELECT id, session_id, request_id, owner_id, seq, payload_json, status,
              error_code, error_message, created_at, updated_at
       FROM ${this.tables.sessionMessageQueue}
       WHERE session_id = $1 AND status IN ('queued', 'dispatching')
       ORDER BY seq ASC`,
      [sessionId],
    );
    return res.rows.map(mapSessionQueueRow);
  }

  async listQueuedSessionIds(): Promise<string[]> {
    const res = await this.runner.query<{ session_id: string }>(
      `SELECT DISTINCT session_id
       FROM ${this.tables.sessionMessageQueue}
       WHERE status = 'queued'
       ORDER BY session_id ASC`,
    );
    return res.rows.map((row) => String(row.session_id));
  }

  async listDispatching(): Promise<StoredQueuedMessageRow[]> {
    const res = await this.runner.query<RawSessionQueueRow & Record<string, unknown>>(
      `SELECT id, session_id, request_id, owner_id, seq, payload_json, status,
              error_code, error_message, created_at, updated_at
       FROM ${this.tables.sessionMessageQueue}
       WHERE status = 'dispatching'
       ORDER BY session_id ASC, seq ASC`,
    );
    return res.rows.map(mapSessionQueueRow);
  }

  async listDispatchingSessions(): Promise<string[]> {
    const res = await this.runner.query<{ session_id: string }>(
      `SELECT DISTINCT session_id
       FROM ${this.tables.sessionMessageQueue}
       WHERE status = 'dispatching'
       ORDER BY session_id ASC`,
    );
    return res.rows.map((row) => String(row.session_id));
  }

  async listDispatchingForDevice(deviceId: string): Promise<StoredQueuedMessageRow[]> {
    const prefix = `device.${deviceId}.`;
    const res = await this.runner.query<RawSessionQueueRow & Record<string, unknown>>(
      `SELECT id, session_id, request_id, owner_id, seq, payload_json, status,
              error_code, error_message, created_at, updated_at
       FROM ${this.tables.sessionMessageQueue}
       WHERE status = 'dispatching' AND LEFT(session_id, $1) = $2
       ORDER BY session_id ASC, seq ASC`,
      [prefix.length, prefix],
    );
    return res.rows.map(mapSessionQueueRow);
  }

  async listDispatchingForSession(sessionId: string): Promise<StoredQueuedMessageRow[]> {
    const res = await this.runner.query<RawSessionQueueRow & Record<string, unknown>>(
      `SELECT id, session_id, request_id, owner_id, seq, payload_json, status,
              error_code, error_message, created_at, updated_at
       FROM ${this.tables.sessionMessageQueue}
       WHERE status = 'dispatching' AND session_id = $1
       ORDER BY seq ASC`,
      [sessionId],
    );
    return res.rows.map(mapSessionQueueRow);
  }

  async hasActive(sessionId: string): Promise<boolean> {
    const res = await this.runner.query<{ ok: number }>(
      `SELECT 1 AS ok
       FROM ${this.tables.sessionMessageQueue}
       WHERE session_id = $1 AND status IN ('queued', 'dispatching')
       LIMIT 1`,
      [sessionId],
    );
    return res.rows.length > 0;
  }

  async findByRequestId(requestId: string): Promise<StoredQueuedMessageRow | undefined> {
    const raw = await this.findRawByRequestId(this.runner, requestId);
    return raw ? mapSessionQueueRow(raw) : undefined;
  }

  async findById(sessionId: string, id: string): Promise<StoredQueuedMessageRow | undefined> {
    const res = await this.runner.query<RawSessionQueueRow & Record<string, unknown>>(
      `SELECT id, session_id, request_id, owner_id, seq, payload_json, status,
              error_code, error_message, created_at, updated_at
       FROM ${this.tables.sessionMessageQueue}
       WHERE id = $1 AND session_id = $2`,
      [id, sessionId],
    );
    return res.rows[0] ? mapSessionQueueRow(res.rows[0]) : undefined;
  }

  async findFailedUnknownByOperationId(
    operationId: string,
  ): Promise<StoredQueuedMessageRow | undefined> {
    const res = await this.runner.query<RawSessionQueueRow & Record<string, unknown>>(
      `SELECT id, session_id, request_id, owner_id, seq, payload_json, status,
              error_code, error_message, created_at, updated_at
       FROM ${this.tables.sessionMessageQueue}
       WHERE status = 'failed' AND error_code = 'delivery_unknown'
       ORDER BY updated_at DESC`,
    );
    for (const raw of res.rows) {
      const mapped = mapSessionQueueRow(raw);
      if (mapped.requestId === operationId || effectiveQueueOperationId(mapped) === operationId) {
        return mapped;
      }
    }
    return undefined;
  }

  async claimNext(sessionId: string): Promise<StoredQueuedMessageRow | undefined> {
    return this.runner.transaction(async (tx) => {
      await this.lockSessionInTx(sessionId, tx);
      const dispatching = await tx.query<{ ok: number }>(
        `SELECT 1 AS ok
         FROM ${this.tables.sessionMessageQueue}
         WHERE session_id = $1 AND status = 'dispatching'
         LIMIT 1`,
        [sessionId],
      );
      if (dispatching.rows.length > 0) return undefined;

      const headRes = await tx.query<RawSessionQueueRow & Record<string, unknown>>(
        `SELECT id, session_id, request_id, owner_id, seq, payload_json, status,
                error_code, error_message, created_at, updated_at
         FROM ${this.tables.sessionMessageQueue}
         WHERE session_id = $1 AND status = 'queued'
         ORDER BY seq ASC
         LIMIT 1
         FOR UPDATE`,
        [sessionId],
      );
      const head = headRes.rows[0];
      if (!head) return undefined;

      const now = new Date().toISOString();
      const nextPayloadJson = withPayloadActiveRequestId(
        String(head.payload_json),
        String(head.request_id),
        { incrementAttemptVersion: true },
      );
      const updated = await tx.query<{ id: string }>(
        `UPDATE ${this.tables.sessionMessageQueue}
         SET status = 'dispatching', payload_json = $1, updated_at = $2
         WHERE id = $3 AND status = 'queued'
         RETURNING id`,
        [nextPayloadJson, now, head.id],
      );
      if (!updated.rows.length) return undefined;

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
    return this.runner.transaction(async (tx) => {
      await this.lockSessionInTx(sessionId, tx);
      const targetRes = await tx.query<RawSessionQueueRow & Record<string, unknown>>(
        `SELECT id, session_id, request_id, owner_id, seq, payload_json, status,
                error_code, error_message, created_at, updated_at
         FROM ${this.tables.sessionMessageQueue}
         WHERE id = $1 AND session_id = $2
         FOR UPDATE`,
        [id, sessionId],
      );
      const target = targetRes.rows[0];
      if (!target) return { outcome: 'not_found' };
      if (target.status === 'dispatching') return { outcome: 'already_dispatching' };
      if (target.status !== 'queued') return { outcome: 'already_settled' };

      const otherDispatching = await tx.query<{ ok: number }>(
        `SELECT 1 AS ok
         FROM ${this.tables.sessionMessageQueue}
         WHERE session_id = $1 AND status = 'dispatching'
         LIMIT 1`,
        [sessionId],
      );
      if (otherDispatching.rows.length > 0) return { outcome: 'session_dispatching' };

      const now = new Date().toISOString();
      const nextPayloadJson = withPayloadActiveRequestId(
        String(target.payload_json),
        activeRequestId ?? String(target.request_id),
        { incrementAttemptVersion: true },
      );
      const updated = await tx.query<{ id: string }>(
        `UPDATE ${this.tables.sessionMessageQueue}
         SET status = 'dispatching', payload_json = $1, updated_at = $2
         WHERE id = $3 AND session_id = $4 AND status = 'queued'
         RETURNING id`,
        [nextPayloadJson, now, id, sessionId],
      );
      if (!updated.rows.length) return { outcome: 'already_settled' };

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
    return this.runner.transaction(async (tx) => {
      const targetRes = await tx.query<{ payload_json: string }>(
        `SELECT payload_json
         FROM ${this.tables.sessionMessageQueue}
         WHERE id = $1 AND status = 'dispatching'
         FOR UPDATE`,
        [id],
      );
      const target = targetRes.rows[0];
      if (!target) return false;
      const now = new Date().toISOString();
      const nextPayloadJson = withPayloadActiveRequestId(
        String(target.payload_json),
        activeRequestId,
      );
      const res = await tx.query<{ id: string }>(
        `UPDATE ${this.tables.sessionMessageQueue}
         SET payload_json = $1, updated_at = $2
         WHERE id = $3 AND status = 'dispatching'
         RETURNING id`,
        [nextPayloadJson, now, id],
      );
      return res.rows.length > 0;
    });
  }

  async prioritize(sessionId: string, id: string): Promise<PrioritizeQueuedMessageOutcome> {
    return this.runner.transaction(async (tx) => {
      await this.lockSessionInTx(sessionId, tx);
      const targetRes = await tx.query<{ status: string; seq: number | string }>(
        `SELECT status, seq
         FROM ${this.tables.sessionMessageQueue}
         WHERE id = $1 AND session_id = $2
         FOR UPDATE`,
        [id, sessionId],
      );
      const target = targetRes.rows[0];
      if (!target) return 'not_found';
      if (target.status === 'dispatching') return 'already_dispatching';
      if (target.status !== 'queued') return 'already_settled';

      const targetSeq = Number(target.seq ?? 0);
      const minRes = await tx.query<{
        min_seq: number | string | null;
        at_or_before: number | string | null;
      }>(
        `SELECT MIN(seq)::bigint AS min_seq,
                COUNT(*) FILTER (WHERE seq <= $1)::int AS at_or_before
         FROM ${this.tables.sessionMessageQueue}
         WHERE session_id = $2 AND status IN ('queued', 'dispatching')`,
        [targetSeq, sessionId],
      );
      const minSeq = minRes.rows[0]?.min_seq != null ? Number(minRes.rows[0].min_seq) : targetSeq;
      const alreadyStrictlyFirst =
        targetSeq === minSeq && Number(minRes.rows[0]?.at_or_before ?? 0) === 1;
      const nextSeq = alreadyStrictlyFirst ? targetSeq : minSeq - 1;

      const now = new Date().toISOString();
      const updated = await tx.query<{ id: string }>(
        `UPDATE ${this.tables.sessionMessageQueue}
         SET seq = $1, updated_at = $2
         WHERE id = $3 AND session_id = $4 AND status = 'queued'
         RETURNING id`,
        [nextSeq, now, id, sessionId],
      );
      return updated.rows.length > 0 ? 'prioritized' : 'already_settled';
    });
  }

  async requeue(id: string, guard?: QueueAttemptGuard): Promise<boolean> {
    return this.runner.transaction(async (tx) => {
      const targetRes = await tx.query<RawSessionQueueRow & Record<string, unknown>>(
        `SELECT id, session_id, request_id, owner_id, seq, payload_json, status,
                error_code, error_message, created_at, updated_at
         FROM ${this.tables.sessionMessageQueue}
         WHERE id = $1 AND status = 'dispatching'
         FOR UPDATE`,
        [id],
      );
      const target = targetRes.rows[0];
      if (!target) return false;
      const mapped = mapSessionQueueRow(target);
      if (!matchesAttemptGuard(mapped, guard)) return false;
      const now = new Date().toISOString();
      const nextPayloadJson = withPayloadActiveRequestId(String(target.payload_json), undefined);
      const res = await tx.query<{ id: string }>(
        `UPDATE ${this.tables.sessionMessageQueue}
         SET status = 'queued', payload_json = $1, updated_at = $2
         WHERE id = $3 AND status = 'dispatching' AND payload_json = $4
         RETURNING id`,
        [nextPayloadJson, now, id, target.payload_json],
      );
      return res.rows.length === 1;
    });
  }

  async markDelivered(
    id: string,
    receipt?: Receipt,
    guard?: QueueAttemptGuard,
    options?: MarkDeliveredOptions,
  ): Promise<boolean> {
    return this.runner.transaction(async (tx) => {
      const targetRes = await tx.query<RawSessionQueueRow & Record<string, unknown>>(
        `SELECT id, session_id, request_id, owner_id, seq, payload_json, status,
                error_code, error_message, created_at, updated_at
         FROM ${this.tables.sessionMessageQueue}
         WHERE id = $1
         FOR UPDATE`,
        [id],
      );
      const target = targetRes.rows[0];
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
      const res = await tx.query<{ id: string }>(
        `UPDATE ${this.tables.sessionMessageQueue}
         SET status = 'delivered', payload_json = $1, error_code = NULL, error_message = NULL, updated_at = $2
         WHERE id = $3 AND status = $4 AND payload_json = $5
         RETURNING id`,
        [nextPayloadJson, now, id, target.status, target.payload_json],
      );
      return res.rows.length === 1;
    });
  }

  async markFailed(
    id: string,
    errorCode: string,
    errorMessage: string,
    guard?: QueueAttemptGuard,
  ): Promise<boolean> {
    return this.runner.transaction(async (tx) => {
      const targetRes = await tx.query<RawSessionQueueRow & Record<string, unknown>>(
        `SELECT id, session_id, request_id, owner_id, seq, payload_json, status,
                error_code, error_message, created_at, updated_at
         FROM ${this.tables.sessionMessageQueue}
         WHERE id = $1
         FOR UPDATE`,
        [id],
      );
      const target = targetRes.rows[0];
      if (!target) return false;
      const allowedStatus = guard
        ? target.status === 'dispatching'
        : target.status === 'dispatching' || target.status === 'queued';
      if (!allowedStatus) return false;
      const mapped = mapSessionQueueRow(target);
      if (!matchesAttemptGuard(mapped, guard)) return false;
      const now = new Date().toISOString();
      const res = await tx.query<{ id: string }>(
        `UPDATE ${this.tables.sessionMessageQueue}
         SET status = 'failed', error_code = $1, error_message = $2, updated_at = $3
         WHERE id = $4 AND status = $5 AND payload_json = $6
         RETURNING id`,
        [errorCode, errorMessage, now, id, target.status, target.payload_json],
      );
      return res.rows.length === 1;
    });
  }

  async cancel(sessionId: string, id: string): Promise<CancelQueuedMessageOutcome> {
    return this.runner.transaction(async (tx) => {
      await this.lockSessionInTx(sessionId, tx);
      const existing = await tx.query<{ status: string }>(
        `SELECT status
         FROM ${this.tables.sessionMessageQueue}
         WHERE id = $1 AND session_id = $2
         FOR UPDATE`,
        [id, sessionId],
      );
      const row = existing.rows[0];
      if (!row) return 'not_found';
      if (row.status === 'dispatching') return 'already_dispatching';
      if (row.status !== 'queued') return 'already_settled';

      const now = new Date().toISOString();
      const updated = await tx.query<{ id: string }>(
        `UPDATE ${this.tables.sessionMessageQueue}
         SET status = 'cancelled', updated_at = $1
         WHERE id = $2 AND session_id = $3 AND status = 'queued'
         RETURNING id`,
        [now, id, sessionId],
      );
      return updated.rows.length > 0 ? 'cancelled' : 'already_settled';
    });
  }

  async activeCounts(): Promise<Map<string, number>> {
    const res = await this.runner.query<{ session_id: string; cnt: number | string }>(
      `SELECT session_id, COUNT(*)::int AS cnt
       FROM ${this.tables.sessionMessageQueue}
       WHERE status IN ('queued', 'dispatching')
       GROUP BY session_id`,
    );
    const counts = new Map<string, number>();
    for (const row of res.rows) {
      const count = Number(row.cnt ?? 0);
      if (row.session_id && count > 0) counts.set(row.session_id, count);
    }
    return counts;
  }

  async pruneHistory(maxAgeMs: number): Promise<number> {
    const cutoff = new Date(Date.now() - Math.max(0, maxAgeMs)).toISOString();
    const res = await this.runner.query<{ id: string }>(
      `DELETE FROM ${this.tables.sessionMessageQueue}
       WHERE status IN ('delivered', 'cancelled', 'failed') AND updated_at < $1
       RETURNING id`,
      [cutoff],
    );
    return res.rows.length;
  }
}
