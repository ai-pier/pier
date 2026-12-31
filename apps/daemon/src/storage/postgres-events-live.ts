import type {
  Detail,
  LiveConversation,
  Message,
  NativeLiveText,
  NativeStreamUpdate,
  PierEvent,
  Session,
} from '@ai-pier/core';
import { projectLiveTranscript } from '@ai-pier/core/live';
import {
  buildLiveRows,
  evaluateNativeTextUpdate,
  reconciledLiveRows,
  retiredLiveItems,
  type EventEmission,
  type LiveItemKey,
  type LiveRow,
  type StoredLiveItem,
  type StoredLiveSubmission,
} from './event-logic.ts';
import type { EventSessionScope, EventStoreListener, StoredEventRow } from './event-types.ts';
import { ListenerErrorTracker } from '../observation-budget/event-dispatcher.ts';
import { advisoryLockKey } from './postgres-schema.ts';
import type { PendingCatalogChange } from './catalog-change-log.ts';
import { recordPostgresCatalogChangesInTx } from './postgres-catalog-changelog.ts';
import type { PostgresEventTableNames } from './postgres-events-schema.ts';
import type { PgRunner } from './postgres.ts';
import type { SqlExecutor } from './types.ts';
import { postgresStream } from './postgres-stream.ts';
import { messageSlot, StreamOrderError } from './stream-order.ts';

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
  private publicationPolicy?: (id: string, cwd: string) => boolean;
  configureSessionPublicationPolicy(
    visible: (id: string, cwd: string) => boolean,
    _expectedGeneration?: () => number | undefined,
  ): void {
    this.publicationPolicy = visible;
  }
  protected isSessionVisible(id: string, cwd: string): boolean {
    return this.publicationPolicy?.(id, cwd) ?? true;
  }
  private streamsStopped = false;
  stopStreams() {
    this.streamsStopped = true;
  }
  protected closed = false;
  protected readonly runner: PgRunner;
  protected readonly tables: PostgresEventTableNames;
  protected readonly listeners = new Set<EventStoreListener>();
  protected readonly directoryListeners = new Set<(revision: number) => void>();
  protected readonly listenerErrors = new ListenerErrorTracker('postgres-event-store');
  protected readonly directoryListenerErrors = new ListenerErrorTracker(
    'postgres-directory-listener',
  );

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
        } catch (error) {
          this.listenerErrors.record(error, { eventType: row.event.type });
        }
      }
    }
  }

  protected notifyDirectory(revision: number): void {
    if (!this.directoryListeners.size) return;
    for (const listener of [...this.directoryListeners]) {
      try {
        listener(revision);
      } catch (error) {
        this.directoryListenerErrors.record(error, { revision });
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
    if (!this.isSessionVisible(session.id, session.cwd)) return undefined;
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
    if (!this.isSessionVisible(session.id, session.cwd)) return 0;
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

  protected async bumpCatalogInTx(
    tx: SqlExecutor,
    batch: TxNotificationBatch,
    changes?: readonly PendingCatalogChange[],
  ): Promise<number> {
    await tx.query(
      `INSERT INTO ${this.tables.settings} (key, value) VALUES ('catalog_revision', '1')
       ON CONFLICT (key) DO UPDATE SET value = (CAST(${this.tables.settings}.value AS BIGINT) + 1)::text`,
    );
    const rev = await this.bumpDirectoryInTx(tx, batch);
    await recordPostgresCatalogChangesInTx(tx, this.tables, rev, changes ?? []);
    return rev;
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
    if (!this.isSessionVisible(session.id, session.cwd)) return false;
    const result = await this.txWithNotifications(async (tx, batch) => {
      if (!this.isSessionVisible(session.id, session.cwd)) return false;
      if (cursor && !(await this.advanceCursor(tx, cursor.epoch, cursor.seq))) return false;
      const { changed, event, error } = await postgresStream(
        tx,
        this.tables,
        session.id,
        request,
        update,
        !!cursor,
      );
      if (changed) await this.advanceLiveInTx(tx, session.id);
      if (event)
        await this.emitInTx(
          tx,
          batch,
          session,
          event,
          update.type === 'interrupted' ? 'snapshot' : 'native',
          event.type === 'turn.failed',
        );
      return error ?? true;
    });
    if (result instanceof StreamOrderError) throw result;
    return result;
  }

  async nativeText(session: EventSessionScope, sample: NativeLiveText): Promise<void> {
    await this.txWithNotifications(async (tx, batch) => {
      if (!this.isSessionVisible(session.id, session.cwd)) return;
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

  private async deleteLiveItems(tx: SqlExecutor, session: string, items: readonly LiveItemKey[]) {
    if (!items.length) return 0;
    // The first observation timestamp is immutable for the lifetime of a row.
    const result = await tx.query(
      `DELETE FROM ${this.tables.liveItems} AS live
        USING unnest($2::text[], $3::text[], $4::text[]) AS retired(turn, item, at)
        WHERE live.session = $1 AND live.turn = retired.turn AND live.item = retired.item
          AND live.at = retired.at`,
      [
        session,
        items.map(({ turn }) => turn),
        items.map(({ item }) => item),
        items.map(({ at }) => at),
      ],
    );
    return result.rowCount ?? 0;
  }

  protected async reconcileObservedItems(detail: Detail) {
    if (detail.session.device) return;
    const session = detail.session.id;
    const [{ rows: itemRows }, { rows: subRows }] = await Promise.all([
      this.runner.query<LiveItemKey>(
        `SELECT turn, item, at FROM ${this.tables.liveItems} WHERE session = $1 ORDER BY seq`,
        [session],
      ),
      this.runner.query<StoredLiveSubmission>(
        `SELECT request, message, source, text, at, interrupted
           FROM ${this.tables.liveMessages}
          WHERE session = $1
          ORDER BY seq`,
        [session],
      ),
    ]);
    const retired = retiredLiveItems(detail, itemRows);
    const retiredSubmissions = subRows.length
      ? reconciledLiveRows(detail, buildLiveRows([], subRows))
      : [];
    if (!retired.length && !retiredSubmissions.length) return;
    await this.runner.transaction(async (tx) => {
      let removed = await this.deleteLiveItems(tx, session, retired);
      for (const row of retiredSubmissions) {
        if (row.anchor !== 'submission') continue;
        const res = await tx.query(
          `DELETE FROM ${this.tables.liveMessages}
            WHERE session = $1 AND request = $2 AND message = $3 AND at = $4`,
          [session, row.turnId, row.item, row.at],
        );
        if (res.rowCount) {
          await tx.query(
            `INSERT INTO ${this.tables.streamEnds}(session,request,slot,outcome)
             VALUES($1,$2,$3,'completed')
             ON CONFLICT(session,request,slot) DO NOTHING`,
            [session, row.turnId, messageSlot(row.item)],
          );
        }
        removed += res.rowCount ?? 0;
      }
      if (removed) await this.advanceLiveInTx(tx, session);
    });
  }

  private async overlayWithLive(
    detail: Detail,
    live: { sessionId: string; version: { epoch: string; sequence: number }; messages: LiveRow[] },
  ): Promise<Detail> {
    if (detail.session.device) return detail;
    const reconciled = reconciledLiveRows(detail, live.messages);
    if (reconciled.length) {
      await this.runner.transaction(async (tx) => {
        const session = detail.session.id;
        let removed = await this.deleteLiveItems(
          tx,
          session,
          reconciled.flatMap(({ anchor, turnId, item, at }) =>
            anchor === 'turn' ? [{ turn: turnId, item, at }] : [],
          ),
        );
        for (const row of reconciled) {
          if (row.anchor !== 'submission') continue;
          const res = await tx.query(
            `DELETE FROM ${this.tables.liveMessages}
                    WHERE session = $1 AND request = $2 AND message = $3 AND at = $4`,
            [session, row.turnId, row.item, row.at],
          );
          if (res.rowCount) {
            await tx.query(
              `INSERT INTO ${this.tables.streamEnds}(session,request,slot,outcome)
               VALUES($1,$2,$3,'completed')
               ON CONFLICT(session,request,slot) DO NOTHING`,
              [session, row.turnId, messageSlot(row.item)],
            );
          }
          removed += res.rowCount ?? 0;
        }
        if (removed) await this.advanceLiveInTx(tx, session);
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
