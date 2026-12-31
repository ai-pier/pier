import type { DatabaseSync } from 'node:sqlite';
import type {
  Detail,
  LiveConversation,
  Message,
  NativeLiveText,
  NativeStreamUpdate,
} from '@ai-pier/core';
import { projectLiveTranscript } from '@ai-pier/core/live';
import {
  buildLiveRows,
  evaluateNativeTextUpdate,
  reconciledLiveRows,
  retiredLiveItems,
  type LiveItemKey,
  type StoredLiveSubmission,
} from './event-logic.ts';
import type { EventSessionScope as Scope } from './event-types.ts';
import type { SqliteEventContext } from './sqlite-event-context.ts';
import { sqliteStream } from './sqlite-stream.ts';
import { messageSlot, StreamOrderError } from './stream-order.ts';

type LiveItem = {
  turn: string;
  item: string;
  observer: string;
  input_id: string | null;
  from_start: number;
  text: string;
  at: string;
  phase: Message['phase'] | null;
};

export class SqliteEventLive {
  private readonly db: DatabaseSync;
  private readonly epoch: string;
  private readonly context: SqliteEventContext;

  constructor(db: DatabaseSync, epoch: string, context: SqliteEventContext) {
    this.db = db;
    this.epoch = epoch;
    this.context = context;
  }

  writeStream(
    session: Scope,
    request: string,
    update: NativeStreamUpdate,
    advanceCursor?: () => boolean,
  ) {
    const result = this.context.transaction(() => {
      this.context.assertPublication(session.id);
      if (!this.context.visible(session.id, session.cwd)) return false;
      if (advanceCursor && !advanceCursor()) return false;
      const { changed, event, error } = sqliteStream(
        this.db,
        session.id,
        request,
        update,
        !!advanceCursor,
      );
      if (changed) this.advanceLive(session.id);
      if (event)
        this.context.emit(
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
  nativeText(session: Scope, sample: NativeLiveText) {
    this.context.transaction(() => {
      this.context.assertPublication(session.id);
      if (!this.context.visible(session.id, session.cwd)) return;
      const { turnId, itemId, observerId, fromStart, phase } = sample;
      const args = [session.id, turnId, itemId] as const;
      const previous = this.db
        .prepare('SELECT * FROM live_items WHERE session=? AND turn=? AND item=?')
        .get(...args) as LiveItem | undefined;
      const text = evaluateNativeTextUpdate(
        previous
          ? {
              turn: previous.turn,
              item: previous.item,
              observer: previous.observer,
              inputId: previous.input_id ?? undefined,
              fromStart: Boolean(previous.from_start),
              text: previous.text,
              at: previous.at,
              phase: previous.phase,
            }
          : undefined,
        sample,
      );
      if (text === undefined) return;
      this.db
        .prepare(
          `INSERT INTO live_items(session,turn,item,observer,from_start,text,at,phase,input_id) VALUES(?,?,?,?,?,?,?,?,?)
        ON CONFLICT(session,turn,item) DO UPDATE SET observer=excluded.observer, from_start=excluded.from_start,
          text=excluded.text, input_id=COALESCE(excluded.input_id,live_items.input_id), phase=COALESCE(excluded.phase,live_items.phase)`,
        )
        .run(
          ...args,
          observerId,
          +fromStart,
          text,
          previous?.at ?? new Date().toISOString(),
          phase ?? null,
          sample.inputId ?? null,
        );
      this.advanceLive(session.id);
      this.context.emit(
        session,
        {
          type: 'message.delta',
          turnId,
          itemId,
          messageId: `live:${turnId}:${itemId}`,
          ...(sample.inputId && !previous?.input_id && { inputId: sample.inputId }),
        },
        'native',
      );
    });
  }
  private advanceLive(id: string) {
    this.db
      .prepare(
        `INSERT INTO live_versions VALUES(?,1)
      ON CONFLICT(session) DO UPDATE SET sequence=sequence+1`,
      )
      .run(id);
  }
  private liveRows(id: string) {
    return this.context.transaction(() => {
      const sequence = Number(
        this.db.prepare('SELECT sequence FROM live_versions WHERE session=?').get(id)?.sequence ??
          0,
      );
      const items = this.db
        .prepare('SELECT * FROM live_items WHERE session=? ORDER BY rowid')
        .all(id) as unknown as LiveItem[];
      const submissions = this.db
        .prepare(
          'SELECT request,message,source,text,at,interrupted FROM live_messages WHERE session=? ORDER BY rowid',
        )
        .all(id) as unknown as StoredLiveSubmission[];
      const messages = buildLiveRows(
        items.map((row) => ({
          ...row,
          inputId: row.input_id ?? undefined,
          fromStart: Boolean(row.from_start),
        })),
        submissions,
      );
      return { sessionId: id, version: { epoch: this.epoch, sequence }, messages };
    }, false);
  }
  readLive(id: string): LiveConversation {
    const snapshot = this.liveRows(id);
    return {
      ...snapshot,
      messages: snapshot.messages.filter(({ text }) => text).map(({ item, ...message }) => message),
    };
  }
  /** Sample live state before starting the native read. A slow read cannot claim a later live revision. */
  async read(id: string, load: () => Promise<Detail>): Promise<Detail> {
    const live = this.liveRows(id);
    return this.overlay(await load(), live);
  }
  private deleteLiveItems(session: string, items: readonly LiveItemKey[]) {
    if (!items.length) return 0;
    // First observation time distinguishes the row read from a later insert.
    const remove = this.db.prepare(
      'DELETE FROM live_items WHERE session=? AND turn=? AND item=? AND at=?',
    );
    let removed = 0;
    for (const { turn, item, at } of items)
      removed += Number(remove.run(session, turn, item, at).changes);
    return removed;
  }

  reconcileObservedItems(detail: Detail) {
    if (detail.session.device) return;
    const session = detail.session.id;
    const items = this.db
      .prepare('SELECT turn,item,at FROM live_items WHERE session=?')
      .all(session) as unknown as LiveItemKey[];
    const retired = retiredLiveItems(detail, items);
    const submissions = this.db
      .prepare(
        'SELECT request,message,source,text,at,interrupted FROM live_messages WHERE session=? ORDER BY rowid',
      )
      .all(session) as unknown as StoredLiveSubmission[];
    const retiredSubmissions = submissions.length
      ? reconciledLiveRows(detail, buildLiveRows([], submissions))
      : [];
    if (!retired.length && !retiredSubmissions.length) return;
    this.context.transaction(() => {
      this.context.assertPublication(session);
      let removed = this.deleteLiveItems(session, retired);
      if (retiredSubmissions.length) {
        const removeSubmission = this.db.prepare(
          'DELETE FROM live_messages WHERE session=? AND request=? AND message=? AND at=?',
        );
        const recordEnd = this.db.prepare(
          "INSERT INTO stream_ends(session,request,slot,outcome) VALUES(?,?,?,'completed') ON CONFLICT(session,request,slot) DO NOTHING",
        );
        for (const row of retiredSubmissions) {
          if (row.anchor !== 'submission') continue;
          const result = removeSubmission.run(session, row.turnId, row.item, row.at);
          if (result.changes) {
            recordEnd.run(session, row.turnId, messageSlot(row.item));
          }
          removed += Number(result.changes);
        }
      }
      if (removed) this.advanceLive(session);
    });
  }

  overlay(detail: Detail, live?: ReturnType<SqliteEventLive['liveRows']>): Detail {
    // The source device has already projected and versioned its own transcript.
    if (detail.session.device) return detail;
    live ??= this.liveRows(detail.session.id);
    const reconciled = reconciledLiveRows(detail, live.messages);
    if (reconciled.length)
      this.context.transaction(() => {
        const session = detail.session.id;
        let removed = this.deleteLiveItems(
          session,
          reconciled.flatMap(({ anchor, turnId, item, at }) =>
            anchor === 'turn' ? [{ turn: turnId, item, at }] : [],
          ),
        );
        const removeSubmission = this.db.prepare(
          'DELETE FROM live_messages WHERE session=? AND request=? AND message=? AND at=?',
        );
        const recordEnd = this.db.prepare(
          "INSERT INTO stream_ends(session,request,slot,outcome) VALUES(?,?,?,'completed') ON CONFLICT(session,request,slot) DO NOTHING",
        );
        for (const row of reconciled) {
          if (row.anchor !== 'submission') continue;
          const result = removeSubmission.run(session, row.turnId, row.item, row.at);
          if (result.changes) {
            recordEnd.run(session, row.turnId, messageSlot(row.item));
          }
          removed += Number(result.changes);
        }
        if (removed) this.advanceLive(session);
      });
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
