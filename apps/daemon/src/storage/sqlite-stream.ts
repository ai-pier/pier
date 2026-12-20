import type { DatabaseSync } from 'node:sqlite';
import type { NativeStreamUpdate } from '@ai-pier/core';
import { MAX_LIVE_MESSAGE_BYTES } from './event-logic.ts';
import {
  messageSlot,
  planFrame,
  stopProjection,
  publishedFrame,
  type StreamProjection,
} from './stream-order.ts';

/** Invoked under the store's BEGIN IMMEDIATE, including publication and broker cursor. */
export function sqliteStream(
  db: DatabaseSync,
  session: string,
  request: string,
  update: NativeStreamUpdate,
  broker: boolean,
): StreamProjection {
  if (update.type === 'interrupted' || update.type === 'turnFailed') {
    const first = db
      .prepare(
        "INSERT INTO stream_ends(session,request,slot,outcome) VALUES(?,?,'request',?) ON CONFLICT(session,request,slot) DO NOTHING",
      )
      .run(session, request, update.type === 'interrupted' ? 'interrupted' : 'failed');
    if (!first.changes) return {};
    const stopped = db
      .prepare(
        'UPDATE live_messages SET interrupted=1 WHERE session=? AND request=? AND interrupted=0 AND source IS NULL',
      )
      .run(session, request);
    return stopProjection(request, update, !!stopped.changes);
  }
  const key = [session, request, update.messageId] as const;
  if (update.type !== 'start') {
    const changed =
      update.type === 'delta'
        ? db
            .prepare(
              'UPDATE live_messages SET text=text || ? WHERE session=? AND request=? AND message=? AND source IS NULL AND interrupted=0 AND length(text)+length(?)<=?',
            )
            .run(update.text, ...key, update.text, MAX_LIVE_MESSAGE_BYTES)
        : db
            .prepare(
              'UPDATE live_messages SET source=? WHERE session=? AND request=? AND message=? AND source IS NULL AND interrupted=0',
            )
            .run(update.sourceMessageId, ...key);
    if (changed.changes) return publishedFrame(request, update);
  }
  const row = db
    .prepare(
      'SELECT source,interrupted,length(text)+length(?)>? AS over_cap FROM live_messages WHERE session=? AND request=? AND message=?',
    )
    .get(update.type === 'delta' ? update.text : '', MAX_LIVE_MESSAGE_BYTES, ...key);
  const slot = messageSlot(update.messageId);
  const end = !row
    ? db
        .prepare(
          "SELECT outcome FROM stream_ends WHERE session=? AND request=? AND slot IN (?,'request') ORDER BY (slot='request') LIMIT 1",
        )
        .get(session, request, slot)
    : undefined;
  const { mutation, projection } = planFrame(
    request,
    update,
    broker,
    row && { source: row.source, interrupted: row.interrupted, over_cap: row.over_cap },
    end?.outcome,
  );
  if (mutation.type === 'start') {
    db.prepare('INSERT INTO live_messages(session,request,message,text,at) VALUES(?,?,?,?,?)').run(
      ...key,
      mutation.text,
      new Date().toISOString(),
    );
  } else if (mutation.type === 'interrupt') {
    db.prepare(
      'UPDATE live_messages SET interrupted=1 WHERE session=? AND request=? AND message=? AND source IS NULL AND interrupted=0',
    ).run(...key);
  } else if (mutation.type === 'fail') {
    db.prepare("INSERT INTO stream_ends(session,request,slot,outcome) VALUES(?,?,?,'failed')").run(
      session,
      request,
      slot,
    );
  }
  return projection;
}
