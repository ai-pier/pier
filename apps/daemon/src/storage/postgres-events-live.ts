import type {
  Detail,
  LiveConversation,
  Message,
  NativeLiveText,
  NativeStreamUpdate,
  PierEvent,
  Session,
} from '@ai-pier/core';
import { canonicalMessage, projectLiveTranscript } from '@ai-pier/core/live';
import {
  buildLiveRows,
  evaluateNativeTextUpdate,
  MAX_LIVE_MESSAGE_BYTES,
  type EventEmission,
  type LiveRow,
  type StoredLiveItem,
  type StoredLiveSubmission,
} from './event-logic.ts';
import type { EventSessionScope, EventStoreListener, StoredEventRow } from './event-types.ts';
import { advisoryLockKey } from './postgres-schema.ts';
import type { PostgresEventTableNames } from './postgres-events-schema.ts';
import type { PgRunner } from './postgres.ts';
import type { SqlExecutor } from './types.ts';

export interface TxNotificationBatch {
  rows: StoredEventRow[];
  directoryRevision?: number;
}

type LiveItemRow = {
  turn: string;
  item: string;
  observer: string;
  input_id: string | null;
  from_start: boolean;
  text: string;
  at: string;
  phase: Message['phase'] | null;
};

function mapLiveItem(row: LiveItemRow): StoredLiveItem {
  return {
    turn: row.turn,
    item: row.item,
    observer: row.observer,
    inputId: row.input_id ?? undefined,
    fromStart: Boolean(row.from_start),
    text: row.text,
    at: row.at,
    phase: row.phase ?? null,
  };
}

/**
 * Shared PostgreSQL transaction/notification primitives and live-text stream projection
 * (`stream`, `nativeText`, `readLive`, `read`, `overlay`) for `PostgresEventStorage`.
 */
export abstract class PostgresEventLiveStorage {
  private streamsStopped = false;
  stopStreams() {
    this.streamsStopped = true;
  }
  protected closed = false;
  protected readonly runner: PgRunner;
  protected readonly tables: PostgresEventTableNames;
  protected readonly listeners = new Set<EventStoreListener>();
  protected readonly directoryListeners = new Set<(revision: number) => void>();

  constructor(runner: PgRunner, tables: PostgresEventTableNames) {
    this.runner = runner;
    this.tables = tables;
  }

  abstract get epoch(): string;

  protected notify(rows: readonly StoredEventRow[]): void {
    if (!rows.length || !this.listeners.size) return;
    for (const row of rows) {
      for (const listener of [...this.listeners]) {
        try {
          listener(row);
        } catch {
          /* Isolate listener failures from durable event persistence. */
        }
      }
    }
  }

  protected notifyDirectory(revision: number): void {
    if (!this.directoryListeners.size) return;
    for (const listener of [...this.directoryListeners]) {
      try {
        listener(revision);
      } catch {
        /* Isolate listener failures from durable directory updates. */
      }
    }
  }

  protected async txWithNotifications<T>(
    fn: (tx: SqlExecutor, batch: TxNotificationBatch) => Promise<T>,
  ): Promise<T> {
    const batch: TxNotificationBatch = { rows: [] };
    const result = await this.runner.transaction((tx) => fn(tx, batch));
    if (batch.rows.length) this.notify(batch.rows);
    if (batch.directoryRevision !== undefined) this.notifyDirectory(batch.directoryRevision);
    return result;
  }

  /**
   * Serialize events-sequence allocation with the commit that advances `events_last_id`.
   * Without this, concurrent BIGSERIAL inserts can allocate ids out of commit order and a
   * higher id can become the replay head before a lower id commits, skipping that event for
   * cursors that already advanced. The xact lock is reentrant and released at commit/rollback.
   */
  protected async lockEventSequenceInTx(tx: SqlExecutor): Promise<void> {
    await tx.query('SELECT pg_advisory_xact_lock($1::bigint)', [
      advisoryLockKey('ai-pier:event-sequence', this.tables.schema),
    ]);
  }

  protected async recordLastEventCursor(tx: SqlExecutor, cursor: number): Promise<void> {
    if (cursor <= 0) return;
    await tx.query(
      `INSERT INTO ${this.tables.settings} (key, value) VALUES ('events_last_id', $1)
       ON CONFLICT (key) DO UPDATE
         SET value = GREATEST(CAST(${this.tables.settings}.value AS BIGINT), CAST(EXCLUDED.value AS BIGINT))::text`,
      [String(cursor)],
    );
  }

  protected async emitInTx(
    tx: SqlExecutor,
    batch: TxNotificationBatch,
    session: EventSessionScope,
    event: EventEmission,
    source: 'snapshot' | 'native' = 'snapshot',
    ignoreDuplicate = false,
  ): Promise<PierEvent | undefined> {
    await this.lockEventSequenceInTx(tx);
    const at = new Date().toISOString();
    const payload = { ...event, source };
    const res = await tx.query<{ id: number | string }>(
      ignoreDuplicate
        ? `INSERT INTO ${this.tables.events} (session, agent, cwd, at, payload)
           VALUES ($1, $2, $3, $4, $5::jsonb)
           ON CONFLICT DO NOTHING
           RETURNING id`
        : `INSERT INTO ${this.tables.events} (session, agent, cwd, at, payload)
           VALUES ($1, $2, $3, $4, $5::jsonb)
           RETURNING id`,
      [session.id, session.agent, session.cwd, at, JSON.stringify(payload)],
    );
    if (!res.rows.length) return undefined;
    const cursor = Number(res.rows[0].id);
    await this.recordLastEventCursor(tx, cursor);
    const full = {
      ...payload,
      cursor,
      sessionId: session.id,
      agent: session.agent,
      observedAt: at,
    } as PierEvent;
    batch.rows.push({ cwd: session.cwd, event: full });
    return full;
  }

  protected async saveSummaryInTx(tx: SqlExecutor, session: Session): Promise<number> {
    const res = await tx.query(
      `INSERT INTO ${this.tables.localCatalog} (id, payload) VALUES ($1, $2::jsonb)
       ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload
       WHERE ${this.tables.localCatalog}.payload <> EXCLUDED.payload`,
      [session.id, JSON.stringify(session)],
    );
    return res.rowCount ?? 0;
  }

  protected async bumpDirectoryInTx(tx: SqlExecutor, batch: TxNotificationBatch): Promise<number> {
    const res = await tx.query<{ value: string }>(
      `INSERT INTO ${this.tables.settings} (key, value) VALUES ('directory_revision', '1')
       ON CONFLICT (key) DO UPDATE SET value = (CAST(${this.tables.settings}.value AS BIGINT) + 1)::text
       RETURNING value`,
    );
    const revision = Number(res.rows[0].value);
    batch.directoryRevision = revision;
    return revision;
  }

  protected async bumpCatalogInTx(tx: SqlExecutor, batch: TxNotificationBatch): Promise<number> {
    await tx.query(
      `INSERT INTO ${this.tables.settings} (key, value) VALUES ('catalog_revision', '1')
       ON CONFLICT (key) DO UPDATE SET value = (CAST(${this.tables.settings}.value AS BIGINT) + 1)::text`,
    );
    return this.bumpDirectoryInTx(tx, batch);
  }

  protected async advanceLiveInTx(tx: SqlExecutor, id: string): Promise<void> {
    await tx.query(
      `INSERT INTO ${this.tables.liveVersions} (session, sequence) VALUES ($1, 1)
       ON CONFLICT (session) DO UPDATE SET sequence = ${this.tables.liveVersions}.sequence + 1`,
      [id],
    );
  }

  protected async liveRows(id: string): Promise<{
    sessionId: string;
    version: { epoch: string; sequence: number };
    messages: LiveRow[];
  }> {
    return this.runner.transaction(async (tx) => {
      const seqRes = await tx.query<{ sequence: number | string }>(
        `SELECT sequence FROM ${this.tables.liveVersions} WHERE session = $1`,
        [id],
      );
      const sequence = Number(seqRes.rows[0]?.sequence ?? 0);
      const itemRes = await tx.query<LiveItemRow>(
        `SELECT turn, item, observer, from_start, text, at, phase, input_id
           FROM ${this.tables.liveItems}
          WHERE session = $1
          ORDER BY seq ASC`,
        [id],
      );
      const subRes = await tx.query<StoredLiveSubmission>(
        `SELECT request, message, source, text, at, interrupted
           FROM ${this.tables.liveMessages}
          WHERE session = $1
          ORDER BY seq ASC`,
        [id],
      );
      const messages = buildLiveRows(itemRes.rows.map(mapLiveItem), subRes.rows);
      return { sessionId: id, version: { epoch: this.epoch, sequence }, messages };
    });
  }

  async brokerCursor(epoch: string): Promise<number> {
    const res = await this.runner.query<{ value: string }>(
      `SELECT value FROM ${this.tables.settings} WHERE key = $1`,
      ['broker_cursor:' + epoch],
    );
    return Number(res.rows[0]?.value ?? 0);
  }

  private async advanceCursor(tx: SqlExecutor, epoch: string, seq: number): Promise<boolean> {
    if (seq <= 0) return false;
    const res = await tx.query(
      `INSERT INTO ${this.tables.settings} AS s (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
       WHERE s.value::bigint < EXCLUDED.value::bigint RETURNING value`,
      ['broker_cursor:' + epoch, String(seq)],
    );
    return res.rows.length > 0;
  }

  advanceBrokerCursor(epoch: string, seq: number): Promise<boolean> {
    return this.advanceCursor(this.runner, epoch, seq);
  }

  applyBrokerStream(
    epoch: string,
    seq: number,
    session: EventSessionScope,
    request: string,
    update: NativeStreamUpdate,
  ): Promise<boolean> {
    return this.writeStream(session, request, update, { epoch, seq });
  }

  async stream(
    session: EventSessionScope,
    request: string,
    update: NativeStreamUpdate,
  ): Promise<void> {
    await this.writeStream(session, request, update);
  }

  private async writeStream(
    session: EventSessionScope,
    request: string,
    update: NativeStreamUpdate,
    cursor?: { epoch: string; seq: number },
  ): Promise<boolean> {
    if (this.streamsStopped || this.closed) return false;
    return this.txWithNotifications(async (tx, batch) => {
      if (cursor && !(await this.advanceCursor(tx, cursor.epoch, cursor.seq))) return false;
      if (update.type === 'interrupted' || update.type === 'turnFailed') {
        const stopped = await tx.query(
          `UPDATE ${this.tables.liveMessages} SET interrupted = TRUE WHERE session = $1 AND request = $2 AND interrupted = FALSE AND source IS NULL`,
          [session.id, request],
        );
        if (stopped.rowCount) await this.advanceLiveInTx(tx, session.id);
        if (update.type === 'turnFailed') {
          await this.emitInTx(
            tx,
            batch,
            session,
            { type: 'turn.failed', turnId: update.turnId },
            'native',
            true,
          );
        } else {
          await this.emitInTx(tx, batch, session, { type: 'message.failed' });
        }
        return true;
      }
      if (update.type === 'start') {
        await tx.query(
          `INSERT INTO ${this.tables.liveMessages} (session, request, message, text, at)
           VALUES ($1, $2, $3, $4, $5)`,
          [
            session.id,
            request,
            update.messageId,
            (update.text ?? '').slice(0, MAX_LIVE_MESSAGE_BYTES),
            new Date().toISOString(),
          ],
        );
      } else if (update.type === 'delta') {
        const res = await tx.query(
          `UPDATE ${this.tables.liveMessages}
              SET text = text || $1
            WHERE session = $2 AND request = $3 AND message = $4
              AND source IS NULL
              AND char_length(text) + char_length($1) <= $5`,
          [update.text, session.id, request, update.messageId, MAX_LIVE_MESSAGE_BYTES],
        );
        if (!res.rowCount) {
          const open = await tx.query(
            `SELECT 1 FROM ${this.tables.liveMessages}
              WHERE session = $1 AND request = $2 AND message = $3 AND source IS NULL`,
            [session.id, request, update.messageId],
          );
          if (open.rows.length > 0) return true;
          throw new Error('Stream delta has no open message');
        }
      } else {
        const res = await tx.query(
          `UPDATE ${this.tables.liveMessages}
              SET source = $1
            WHERE session = $2 AND request = $3 AND message = $4 AND source IS NULL`,
          [update.sourceMessageId, session.id, request, update.messageId],
        );
        if (!res.rowCount) throw new Error('Stream completion has no open message');
      }
      await this.advanceLiveInTx(tx, session.id);
      await this.emitInTx(
        tx,
        batch,
        session,
        {
          type:
            update.type === 'complete'
              ? 'message.completed'
              : update.type === 'start'
                ? 'message.started'
                : 'message.delta',
          messageId: update.messageId,
        },
        'native',
      );
      return true;
    });
  }

  async nativeText(session: EventSessionScope, sample: NativeLiveText): Promise<void> {
    await this.txWithNotifications(async (tx, batch) => {
      const { turnId, itemId, observerId, fromStart, phase } = sample;
      const prevRes = await tx.query<LiveItemRow>(
        `SELECT turn, item, observer, from_start, text, at, phase, input_id
           FROM ${this.tables.liveItems}
          WHERE session = $1 AND turn = $2 AND item = $3
          FOR UPDATE`,
        [session.id, turnId, itemId],
      );
      const previous = prevRes.rows[0] ? mapLiveItem(prevRes.rows[0]) : undefined;
      const text = evaluateNativeTextUpdate(previous, sample);
      if (text === undefined) return;
      await tx.query(
        `INSERT INTO ${this.tables.liveItems}
           (session, turn, item, observer, from_start, text, at, phase, input_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (session, turn, item) DO UPDATE SET
           observer = EXCLUDED.observer,
           from_start = EXCLUDED.from_start,
           text = EXCLUDED.text,
           input_id = COALESCE(EXCLUDED.input_id, ${this.tables.liveItems}.input_id),
           phase = COALESCE(EXCLUDED.phase, ${this.tables.liveItems}.phase)`,
        [
          session.id,
          turnId,
          itemId,
          observerId,
          fromStart,
          text,
          previous?.at ?? new Date().toISOString(),
          phase ?? null,
          sample.inputId ?? null,
        ],
      );
      await this.advanceLiveInTx(tx, session.id);
      await this.emitInTx(
        tx,
        batch,
        session,
        {
          type: 'message.delta',
          turnId,
          itemId,
          messageId: `live:${turnId}:${itemId}`,
          ...(sample.inputId && !previous?.inputId && { inputId: sample.inputId }),
        },
        'native',
      );
    });
  }

  async readLive(id: string): Promise<LiveConversation> {
    const snapshot = await this.liveRows(id);
    return {
      ...snapshot,
      messages: snapshot.messages.filter(({ text }) => text).map(({ item: _item, ...msg }) => msg),
    };
  }

  async read(id: string, load: () => Promise<Detail>): Promise<Detail> {
    const live = await this.liveRows(id);
    return this.overlayWithLive(await load(), live);
  }

  async overlay(detail: Detail): Promise<Detail> {
    if (detail.session.device) return detail;
    const live = await this.liveRows(detail.session.id);
    return this.overlayWithLive(detail, live);
  }

  private async overlayWithLive(
    detail: Detail,
    live: { sessionId: string; version: { epoch: string; sequence: number }; messages: LiveRow[] },
  ): Promise<Detail> {
    if (detail.session.device) return detail;
    const reconciled = live.messages.filter((row) => canonicalMessage(detail.messages, row));
    if (reconciled.length) {
      await this.runner.transaction(async (tx) => {
        let removed = 0;
        for (const row of reconciled) {
          const res =
            row.anchor === 'turn'
              ? await tx.query(
                  `DELETE FROM ${this.tables.liveItems} WHERE session = $1 AND turn = $2 AND item = $3`,
                  [detail.session.id, row.turnId, row.item],
                )
              : await tx.query(
                  `DELETE FROM ${this.tables.liveMessages}
                    WHERE session = $1 AND request = $2 AND message = $3 AND source = $4`,
                  [detail.session.id, row.turnId, row.item, row.sourceMessageId!],
                );
          removed += res.rowCount ?? 0;
        }
        if (removed) await this.advanceLiveInTx(tx, detail.session.id);
      });
    }
    return {
      ...detail,
      liveVersion: live.version,
      ...projectLiveTranscript(
        detail,
        live.messages.map(({ item, ...message }) => message),
      ),
    };
  }
}
