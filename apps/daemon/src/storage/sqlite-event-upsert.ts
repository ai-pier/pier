import type { DatabaseSync } from 'node:sqlite';
import { waitingSignature, type Agent, type Session } from '@ai-pier/core';
import type { MarkBaselineCache } from '../mark-baseline-cache.ts';
import {
  isStaleCatalogUpsert,
  isWorkingActivityState as working,
  sessionSummaryHash as summaryHash,
  withStoredSessionMetadata,
} from './event-logic.ts';
import type { PendingCatalogChange } from './catalog-change-log.ts';
import type { SqliteEventContext } from './sqlite-event-context.ts';

export type StoredSqliteObservedSession = {
  id: string;
  cwd: string;
  agent: Agent;
  summary: string;
  state: string;
  wait_signature?: string;
  seen: number;
  pending: number;
  fresh: number;
  marks_resync?: number;
};

const SESSION_KEYED_TABLES = [
  'marks',
  'history_checkpoints',
  'history_work',
  'capabilities',
  'live_items',
  'live_messages',
  'stream_ends',
  'live_versions',
  'native_queue',
] as const;

export function purgeSqliteInvisibleSession(
  db: DatabaseSync,
  markBaselines: MarkBaselineCache,
  id: string,
): number {
  const removedCatalog = Number(db.prepare('DELETE FROM local_catalog WHERE id=?').run(id).changes);
  for (const table of SESSION_KEYED_TABLES) {
    db.prepare(`DELETE FROM ${table} WHERE session=?`).run(id);
  }
  markBaselines.delete(id);
  db.prepare('DELETE FROM observed WHERE id=?').run(id);
  return removedCatalog;
}

export function purgeSqliteDeviceData(
  db: DatabaseSync,
  markBaselines: MarkBaselineCache,
  deviceId: string,
  sessions: readonly Session[],
  emit: SqliteEventContext['emit'],
  bumpDirectory: (changes?: readonly PendingCatalogChange[]) => number,
  ownerId?: string,
): void {
  const prefix = 'device.' + deviceId + '.';
  const ownerField = ownerId ? { ownerId } : {};
  markBaselines.deletePrefix(prefix);
  const deleteBySessionPrefix = (table: string) =>
    db.prepare(`DELETE FROM ${table} WHERE substr(session,1,?)=?`).run(prefix.length, prefix);
  for (const table of ['events', ...SESSION_KEYED_TABLES]) {
    deleteBySessionPrefix(table);
  }
  db.prepare('DELETE FROM observed WHERE substr(id,1,?)=?').run(prefix.length, prefix);
  db.prepare('DELETE FROM local_catalog WHERE substr(id,1,?)=?').run(prefix.length, prefix);
  db.prepare('DELETE FROM remote_cursors WHERE device=?').run(deviceId);
  const removedChanges: PendingCatalogChange[] = [];
  for (const session of sessions) {
    const remoteId = prefix + session.id;
    emit({ ...session, id: remoteId }, { type: 'session.removed', ...ownerField });
    removedChanges.push({ op: 'remove', sessionId: remoteId, cwd: session.cwd });
  }
  bumpDirectory(removedChanges);
}

export interface SqliteUpsertCatalogDeps {
  db: DatabaseSync;
  context: SqliteEventContext;
  saveSummary: (session: Session) => number;
  announceSummary: (
    session: Session,
    old: StoredSqliteObservedSession | undefined,
    signature: string,
    waitSig: string,
  ) => void;
  bumpCatalog: (changes?: readonly PendingCatalogChange[]) => void;
}

/**
 * Atomically upsert a single local session into `local_catalog` + `observed` and
 * advance `catalog_revision` + `directory_revision` without running a full catalog reconcile.
 */
export function upsertSqliteCatalogSession(deps: SqliteUpsertCatalogDeps, session: Session): void {
  const { db, context, saveSummary, announceSummary, bumpCatalog } = deps;
  context.transaction(() => {
    context.assertPublication(session.id);
    if (!context.visible(session.id, session.cwd)) return;
    const old = db.prepare('SELECT * FROM observed WHERE id=?').get(session.id) as unknown as
      | StoredSqliteObservedSession
      | undefined;
    const priorPayload = db
      .prepare('SELECT payload FROM local_catalog WHERE id=?')
      .get(session.id)?.payload;
    if (isStaleCatalogUpsert(session, priorPayload)) return;
    const summarySession = withStoredSessionMetadata(session, priorPayload, old?.state);
    saveSummary(summarySession);
    const knownSource = Boolean(
      db.prepare('SELECT 1 FROM sources WHERE agent=?').get(summarySession.agent),
    );
    const signature = summaryHash(summarySession);
    const activity = summarySession.activity;
    const waitSig = waitingSignature(activity.waiting);
    const fresh = !old && knownSource;
    announceSummary(summarySession, old, signature, waitSig);
    const pending = Boolean(
      fresh ||
      working(activity.state) ||
      (activity.state === 'failed' && !summarySession.lastFailure) ||
      (old &&
        (old.summary !== signature ||
          old.state !== activity.state ||
          (old.wait_signature ?? '') !== waitSig)),
    );
    db.prepare(
      `INSERT INTO observed(id,cwd,agent,summary,state,wait_signature,pending,fresh) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET cwd=excluded.cwd,summary=excluded.summary,state=excluded.state,
      wait_signature=excluded.wait_signature,
      pending=max(observed.pending,excluded.pending)
      WHERE observed.cwd IS NOT excluded.cwd
         OR observed.summary IS NOT excluded.summary
         OR observed.state IS NOT excluded.state
         OR observed.wait_signature IS NOT excluded.wait_signature
         OR excluded.pending > observed.pending`,
    ).run(
      summarySession.id,
      summarySession.cwd,
      summarySession.agent,
      signature,
      activity.state,
      waitSig,
      +pending,
      +fresh,
    );
    db.prepare(
      `INSERT INTO event_settings VALUES('catalog_observed_at',?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
    ).run(new Date().toISOString());
    bumpCatalog([
      {
        op: 'upsert',
        sessionId: summarySession.id,
        cwd: summarySession.cwd,
        session: summarySession,
      },
    ]);
  });
}

export function finishSqliteObservedDetail(
  db: DatabaseSync,
  session: Session,
  staleSummary: boolean,
  waitSig: string,
  signature: string,
): void {
  if (staleSummary) {
    db.prepare('UPDATE observed SET seen=1,pending=0,fresh=0,marks_resync=0 WHERE id=?').run(
      session.id,
    );
    return;
  }
  db.prepare(
    'UPDATE observed SET seen=1,pending=0,fresh=0,state=?,wait_signature=?,cwd=?,summary=?,marks_resync=0 WHERE id=?',
  ).run(session.activity.state, waitSig, session.cwd, signature, session.id);
}
