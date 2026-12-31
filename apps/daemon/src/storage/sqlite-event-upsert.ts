import type { DatabaseSync } from 'node:sqlite';
import { waitingSignature, type Agent, type Session } from '@ai-pier/core';
import type { MarkBaselineCache } from '../mark-baseline-cache.ts';
import {
  extractStoredTransientNoticeSignature,
  isStaleCatalogUpsert,
  isWorkingActivityState as working,
  sessionSummaryHash as summaryHash,
  withStoredSessionMetadata,
} from './event-logic.ts';
import type { PendingCatalogChange } from './catalog-change-log.ts';
import type { SqliteEventContext } from './sqlite-event-context.ts';
import { classifyPendingReason, mergePendingReasonSql } from './observation/pending-tiers.ts';
import { assertSqliteSummaryFormatReady } from './observation/sqlite-summary-migration.ts';
import { extractStoredSessionArchived } from './observation/summary-format.ts';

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
  pending_reason?: string | null;
  pending_generation?: number;
  pending_content_revision?: string | null;
  pending_updated_at?: number;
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
    priorArchived?: boolean,
    priorNoticeSig?: string,
  ) => void;
  bumpCatalog: (changes?: readonly PendingCatalogChange[]) => void;
}

/**
 * Atomically upsert a single local session into `local_catalog` + `observed` and
 * advance `catalog_revision` + `directory_revision` only when the stored summary changed.
 */
export function upsertSqliteCatalogSession(deps: SqliteUpsertCatalogDeps, session: Session): void {
  const { db, context, saveSummary, announceSummary, bumpCatalog } = deps;
  context.transaction(() => {
    context.assertPublication(session.id);
    assertSqliteSummaryFormatReady(db);
    if (!context.visible(session.id, session.cwd)) return;
    const old = db.prepare('SELECT * FROM observed WHERE id=?').get(session.id) as unknown as
      | StoredSqliteObservedSession
      | undefined;
    const priorPayload = db
      .prepare('SELECT payload FROM local_catalog WHERE id=?')
      .get(session.id)?.payload;
    if (isStaleCatalogUpsert(session, priorPayload)) return;
    const priorArchived = extractStoredSessionArchived(priorPayload);
    const priorNoticeSig = extractStoredTransientNoticeSignature(priorPayload);
    const summarySession = withStoredSessionMetadata(session, priorPayload, old?.state);
    const saved = saveSummary(summarySession);
    const knownSource = Boolean(
      db.prepare('SELECT 1 FROM sources WHERE agent=?').get(summarySession.agent),
    );
    const signature = summaryHash(summarySession);
    const activity = summarySession.activity;
    const waitSig = waitingSignature(activity.waiting);
    const fresh = !old && knownSource;
    announceSummary(summarySession, old, signature, waitSig, priorArchived, priorNoticeSig);
    const isWorking = working(activity.state);
    const failedWithoutFailureRecord = activity.state === 'failed' && !summarySession.lastFailure;
    const changedObserved = Boolean(
      old &&
      (old.summary !== signature ||
        old.state !== activity.state ||
        (old.wait_signature ?? '') !== waitSig),
    );
    const pendingReason = classifyPendingReason({
      fresh,
      working: isWorking,
      failedWithoutFailureRecord,
      changed: changedObserved,
    });
    const pending = pendingReason !== null;
    const nowMs = Date.now();
    const mergedReasonSql = mergePendingReasonSql(
      'observed.pending_reason',
      'excluded.pending_reason',
    );
    db.prepare(
      `INSERT INTO observed(
         id,cwd,agent,summary,state,wait_signature,pending,fresh,
         pending_reason,pending_generation,pending_content_revision,pending_updated_at
       ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        cwd=excluded.cwd,
        summary=excluded.summary,
        state=excluded.state,
        wait_signature=excluded.wait_signature,
        pending=max(observed.pending,excluded.pending),
        pending_reason=CASE WHEN excluded.pending=1 THEN ${mergedReasonSql} ELSE observed.pending_reason END,
        pending_generation=CASE WHEN excluded.pending=1 THEN observed.pending_generation+1 ELSE observed.pending_generation END,
        pending_content_revision=CASE WHEN excluded.pending=1 THEN excluded.pending_content_revision ELSE observed.pending_content_revision END,
        pending_updated_at=CASE WHEN excluded.pending=1 THEN excluded.pending_updated_at ELSE observed.pending_updated_at END
      WHERE observed.cwd IS NOT excluded.cwd
         OR observed.summary IS NOT excluded.summary
         OR observed.state IS NOT excluded.state
         OR observed.wait_signature IS NOT excluded.wait_signature
         OR excluded.pending > observed.pending
         OR (excluded.pending = 1 AND (${mergedReasonSql}) IS NOT observed.pending_reason)`,
    ).run(
      summarySession.id,
      summarySession.cwd,
      summarySession.agent,
      signature,
      activity.state,
      waitSig,
      +pending,
      +fresh,
      pendingReason,
      pending ? 1 : 0,
      pending ? signature : null,
      pending ? nowMs : 0,
    );
    if (saved > 0) {
      db.prepare(
        `INSERT INTO event_settings VALUES('catalog_observed_at',?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      ).run(new Date(nowMs).toISOString());
      bumpCatalog([
        {
          op: 'upsert',
          sessionId: summarySession.id,
          cwd: summarySession.cwd,
          session: summarySession,
        },
      ]);
    }
  });
}

export function finishSqliteObservedDetail(
  db: DatabaseSync,
  session: Session,
  staleSummary: boolean,
  waitSig: string,
  signature: string,
  expectedPendingGeneration?: number,
): void {
  if (staleSummary) {
    if (expectedPendingGeneration !== undefined) {
      db.prepare(
        `UPDATE observed
            SET seen=1,
                pending=CASE WHEN pending_generation=? THEN 0 ELSE pending END,
                pending_reason=CASE WHEN pending_generation=? THEN NULL ELSE pending_reason END,
                fresh=0,
                marks_resync=0
          WHERE id=?`,
      ).run(expectedPendingGeneration, expectedPendingGeneration, session.id);
      return;
    }
    db.prepare(
      'UPDATE observed SET seen=1,pending=0,pending_reason=NULL,fresh=0,marks_resync=0 WHERE id=?',
    ).run(session.id);
    return;
  }
  if (expectedPendingGeneration !== undefined) {
    db.prepare(
      `UPDATE observed
          SET seen=1,
              pending=CASE WHEN pending_generation=? THEN 0 ELSE pending END,
              pending_reason=CASE WHEN pending_generation=? THEN NULL ELSE pending_reason END,
              fresh=0,
              state=?,
              wait_signature=?,
              cwd=?,
              summary=?,
              marks_resync=0
        WHERE id=?`,
    ).run(
      expectedPendingGeneration,
      expectedPendingGeneration,
      session.activity.state,
      waitSig,
      session.cwd,
      signature,
      session.id,
    );
    return;
  }
  db.prepare(
    `UPDATE observed
        SET seen=1,pending=0,pending_reason=NULL,fresh=0,state=?,wait_signature=?,cwd=?,summary=?,marks_resync=0
      WHERE id=?`,
  ).run(session.activity.state, waitSig, session.cwd, signature, session.id);
}
