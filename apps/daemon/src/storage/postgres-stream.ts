import type { NativeStreamUpdate } from '@ai-pier/core';
import { MAX_LIVE_MESSAGE_BYTES } from './event-logic.ts';
import type { PostgresEventTableNames } from './postgres-events-schema.ts';
import { advisoryLockKey } from './postgres-schema.ts';
import {
  messageSlot,
  planFrame,
  stopProjection,
  publishedFrame,
  type StreamProjection,
} from './stream-order.ts';
import type { SqlExecutor } from './types.ts';

export async function postgresStream(
  tx: SqlExecutor,
  t: PostgresEventTableNames,
  session: string,
  request: string,
  update: NativeStreamUpdate,
  broker: boolean,
): Promise<StreamProjection> {
  // A missing message has no row to lock. Serialize the check and transition
  // with request stops and other writers on separate pool connections.
  await tx.query('SELECT pg_advisory_xact_lock($1::bigint)', [
    advisoryLockKey('ai-pier:stream', JSON.stringify([t.schema, session, request])),
  ]);
  if (update.type === 'interrupted' || update.type === 'turnFailed') {
    const first = await tx.query(
      `INSERT INTO ${t.streamEnds}(session,request,slot,outcome) VALUES($1,$2,'request',$3) ON CONFLICT(session,request,slot) DO NOTHING RETURNING slot`,
      [session, request, update.type === 'interrupted' ? 'interrupted' : 'failed'],
    );
    if (!first.rows.length) return {};
    const stopped = await tx.query(
      `UPDATE ${t.liveMessages} SET interrupted=TRUE WHERE session=$1 AND request=$2 AND interrupted=FALSE AND source IS NULL`,
      [session, request],
    );
    return stopProjection(request, update, !!stopped.rowCount);
  }
  const key = [session, request, update.messageId];
  if (update.type !== 'start') {
    const changed =
      update.type === 'delta'
        ? await tx.query(
            `UPDATE ${t.liveMessages} SET text=text || $4 WHERE session=$1 AND request=$2 AND message=$3 AND source IS NULL AND interrupted=FALSE AND char_length(text)+char_length($4)<=$5`,
            [...key, update.text, MAX_LIVE_MESSAGE_BYTES],
          )
        : await tx.query(
            `UPDATE ${t.liveMessages} SET source=$4 WHERE session=$1 AND request=$2 AND message=$3 AND source IS NULL AND interrupted=FALSE`,
            [...key, update.sourceMessageId],
          );
    if (changed.rowCount) return publishedFrame(request, update);
  }
  const [row] = (
    await tx.query<{ source: string | null; interrupted: boolean; over_cap: boolean }>(
      `SELECT source,interrupted,char_length(text)+char_length($4)>$5 AS over_cap FROM ${t.liveMessages}
      WHERE session=$1 AND request=$2 AND message=$3 FOR UPDATE`,
      [...key, update.type === 'delta' ? update.text : '', MAX_LIVE_MESSAGE_BYTES],
    )
  ).rows;
  const slot = messageSlot(update.messageId);
  const end = !row
    ? (
        await tx.query(
          `SELECT outcome FROM ${t.streamEnds} WHERE session=$1 AND request=$2 AND slot IN ($3,'request') ORDER BY (slot='request') LIMIT 1`,
          [session, request, slot],
        )
      ).rows[0]
    : undefined;
  const { mutation, projection } = planFrame(request, update, broker, row, end?.outcome);
  if (mutation.type === 'start') {
    await tx.query(
      `INSERT INTO ${t.liveMessages}(session,request,message,text,at) VALUES($1,$2,$3,$4,$5)`,
      [...key, mutation.text, new Date().toISOString()],
    );
  } else if (mutation.type === 'interrupt') {
    await tx.query(
      `UPDATE ${t.liveMessages} SET interrupted=TRUE WHERE session=$1 AND request=$2 AND message=$3 AND source IS NULL AND interrupted=FALSE`,
      key,
    );
  } else if (mutation.type === 'fail') {
    await tx.query(
      `INSERT INTO ${t.streamEnds}(session,request,slot,outcome) VALUES($1,$2,$3,'failed')`,
      [session, request, slot],
    );
  }
  return projection;
}
