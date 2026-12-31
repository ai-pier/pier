import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  isIncompleteCatalogIssue,
  normalizeSourceIssueSeverity,
  waitingSignature,
  type Agent,
  type Session,
  type SessionList,
} from '@ai-pier/core';
import type { MarkBaselineCache } from '../../mark-baseline-cache.ts';
import type { PendingCatalogChange } from '../catalog-change-log.ts';
import {
  extractStoredTransientNoticeSignature,
  isWorkingActivityState as working,
  sessionSummaryHash as summaryHash,
  withStoredSessionMetadata,
} from '../event-logic.ts';
import type { CatalogScanOptions } from '../event-types.ts';
import {
  buildIncomingCatalogInputKey,
  type SqliteCatalogFastPath,
} from '../sqlite-catalog-fastpath.ts';
import type { SqliteEventContext } from '../sqlite-event-context.ts';
import type { StoredSqliteObservedSession as StoredSession } from '../sqlite-event-upsert.ts';
import { classifyPendingReason, mergePendingReasonSql } from './pending-tiers.ts';
import { reconcileSqliteSourceHealthInTx } from './sqlite-source-health.ts';
import { assertSqliteSummaryFormatReady } from './sqlite-summary-migration.ts';
import { extractStoredSessionArchived } from './summary-format.ts';

export interface SqliteCatalogReconcileDeps {
  db: DatabaseSync;
  stmt: (sql: string) => StatementSync;
  context: SqliteEventContext;
  markBaselines: MarkBaselineCache;
  catalogFastPath: SqliteCatalogFastPath;
  saveSummary: (session: Session) => number;
  announceSummary: (
    session: Session,
    old: StoredSession | undefined,
    signature: string,
    waitSig: string,
    priorArchived?: boolean,
    priorNoticeSig?: string,
  ) => void;
  purgeInvisibleSession: (id: string) => number;
  bumpCatalog: (changes?: readonly PendingCatalogChange[]) => void;
}

export function reconcileSqliteCatalog(
  deps: SqliteCatalogReconcileDeps,
  list: SessionList,
  visible: (id: string, cwd: string) => boolean,
  agents: Agent[],
  scan?: CatalogScanOptions,
): void {
  deps.context.transaction(() => {
    deps.context.assertPublication();
    assertSqliteSummaryFormatReady(deps.db);

    const priorIssuesRow = deps
      .stmt("SELECT value FROM event_settings WHERE key='catalog_issues'")
      .get() as { value?: string } | undefined;
    const health = reconcileSqliteSourceHealthInTx(deps.db, {
      agents,
      issues: list.issues,
      completeScan: scan?.mode !== 'indexed',
      scanSeq: scan?.request,
    });
    const effectiveIssues = health.effectiveIssues;
    const nextIssuesJson = JSON.stringify(effectiveIssues);
    const issuesMutated = (priorIssuesRow?.value ?? '[]') !== nextIssuesJson;
    let changed = Number(
      deps
        .stmt(
          `INSERT INTO event_settings VALUES('catalog_issues',?)
          ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value<>excluded.value`,
        )
        .run(nextIssuesJson).changes,
    );
    deps.catalogFastPath.syncVersion();

    const previous = new Map(
      (
        deps.db
          .prepare("SELECT * FROM observed WHERE id NOT LIKE 'device.%'")
          .all() as unknown as StoredSession[]
      ).map((s) => [s.id, s]),
    );
    let priorCatalog: Map<string, string> | undefined;
    const getPriorPayload = (id: string): string | undefined => {
      if (!priorCatalog) {
        priorCatalog = new Map(
          (
            deps.db.prepare('SELECT id, payload FROM local_catalog').all() as Array<{
              id: string;
              payload: string;
            }>
          ).map((r) => [String(r.id), r.payload]),
        );
      }
      return priorCatalog.get(id);
    };
    const known = new Set(
      deps.db
        .prepare('SELECT agent FROM sources')
        .all()
        .map((r) => r.agent),
    );
    const unavailableAgents = new Set<string>(health.degradedSources);
    for (const issue of list.issues) {
      if (normalizeSourceIssueSeverity(issue.code, issue.severity) === 'error') {
        unavailableAgents.add(issue.agent);
      }
    }
    for (const suppressed of health.suppressedRestartSources) {
      unavailableAgents.add(suppressed);
    }
    const healthy = agents.filter((a) => !unavailableAgents.has(a));
    const complete = new Set(
      agents.filter(
        (a) =>
          !unavailableAgents.has(a) &&
          !list.issues.some((i) => i.agent === a && isIncompleteCatalogIssue(i)) &&
          !effectiveIssues.some((i) => i.agent === a && isIncompleteCatalogIssue(i)),
      ),
    );

    const purged = new Set<string>();
    const pendingChanges: PendingCatalogChange[] = [];
    let revokedInvisible = false;
    let hasDegradedUpsert = false;
    const nowMs = Date.now();
    const mergedReasonSql = mergePendingReasonSql(
      'observed.pending_reason',
      'excluded.pending_reason',
    );
    const observedSql = `INSERT INTO observed(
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
         OR (excluded.pending = 1 AND (${mergedReasonSql}) IS NOT observed.pending_reason)`;

    for (const s of list.sessions) {
      if (
        !visible(s.id, s.cwd) ||
        !deps.context.visible(s.id, s.cwd) ||
        scan?.excludedIds?.has(s.id)
      ) {
        previous.delete(s.id);
        purged.add(s.id);
        const removed = deps.purgeInvisibleSession(s.id);
        changed += removed;
        if (removed > 0) revokedInvisible = true;
        continue;
      }
      const old = previous.get(s.id);
      previous.delete(s.id);
      const inputKey = buildIncomingCatalogInputKey(s);
      if (
        old &&
        deps.catalogFastPath.matchesUnchanged(s, inputKey, old, working(s.activity.state))
      ) {
        continue;
      }
      const priorPayload = getPriorPayload(s.id);
      const priorArchived = extractStoredSessionArchived(priorPayload);
      const priorNoticeSig = extractStoredTransientNoticeSignature(priorPayload);
      const summarySession = withStoredSessionMetadata(s, priorPayload, old?.state);
      const saved = deps.saveSummary(summarySession);
      changed += saved;
      if (saved > 0) {
        if (unavailableAgents.has(summarySession.agent)) {
          hasDegradedUpsert = true;
        } else {
          pendingChanges.push({
            op: 'upsert',
            sessionId: summarySession.id,
            cwd: summarySession.cwd,
            session: summarySession,
          });
        }
      }
      const signature = summaryHash(summarySession);
      const activity = summarySession.activity;
      const waitSig = waitingSignature(activity.waiting);
      const fresh = !old && known.has(summarySession.agent);
      deps.announceSummary(summarySession, old, signature, waitSig, priorArchived, priorNoticeSig);
      const changedObserved = Boolean(
        old &&
        (old.summary !== signature ||
          old.state !== activity.state ||
          (old.wait_signature ?? '') !== waitSig),
      );
      const pendingReason = classifyPendingReason({
        fresh,
        working: working(activity.state),
        failedWithoutFailureRecord: activity.state === 'failed' && !summarySession.lastFailure,
        changed: changedObserved,
      });
      const pending = pendingReason !== null;
      deps
        .stmt(observedSql)
        .run(
          s.id,
          s.cwd,
          s.agent,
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
      deps.catalogFastPath.remember(s, inputKey, summarySession, signature, waitSig);
    }

    const canRemoveMissing = scan?.mode !== 'indexed';
    for (const s of previous.values()) {
      const canPruneAgent = canRemoveMissing && complete.has(s.agent);
      const revoked =
        scan?.excludedIds?.has(s.id) ||
        (canPruneAgent || !scan?.isRevoked
          ? !visible(s.id, s.cwd) || !deps.context.visible(s.id, s.cwd)
          : scan.isRevoked(s.id, s.cwd));
      if (revoked) {
        purged.add(s.id);
        const removed = deps.purgeInvisibleSession(s.id);
        changed += removed;
        if (removed > 0) revokedInvisible = true;
        continue;
      }
      if (!canPruneAgent) continue;
      deps.context.emit(s, { type: 'session.removed' });
      deps.catalogFastPath.delete(s.id);
      deps.db.prepare('DELETE FROM marks WHERE session=?').run(s.id);
      deps.markBaselines.delete(s.id);
      deps.db.prepare('DELETE FROM history_checkpoints WHERE session=?').run(s.id);
      deps.db.prepare('DELETE FROM history_work WHERE session=?').run(s.id);
      deps.db.prepare('DELETE FROM capabilities WHERE session=?').run(s.id);
      deps.db.prepare('DELETE FROM observed WHERE id=?').run(s.id);
      deps.db.prepare('DELETE FROM live_items WHERE session=?').run(s.id);
      const removed = Number(
        deps.db.prepare('DELETE FROM local_catalog WHERE id=?').run(s.id).changes,
      );
      changed += removed;
      if (removed > 0) pendingChanges.push({ op: 'remove', sessionId: s.id, cwd: s.cwd });
    }
    if (scan?.excludedIds) {
      for (const id of scan.excludedIds) {
        if (purged.has(id)) continue;
        purged.add(id);
        const removed = deps.purgeInvisibleSession(id);
        changed += removed;
        if (removed > 0) revokedInvisible = true;
      }
    }
    for (const agent of healthy) {
      deps.db.prepare('INSERT OR IGNORE INTO sources VALUES (?)').run(agent);
    }
    const publish = deps.db.prepare(
      `INSERT INTO event_settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
    );
    const publishedAt = new Date();
    publish.run('catalog_observed_at', publishedAt.toISOString());
    if (scan?.mode === 'reconcile') {
      publish.run('catalog_completed', String(scan.request));
      publish.run('catalog_reconciled_at', String(publishedAt.getTime()));
    }
    if (changed) {
      if (revokedInvisible || hasDegradedUpsert) {
        deps.bumpCatalog([]);
      } else if (issuesMutated) {
        if (health.statusChanges.length > 0) {
          for (const statusChange of health.statusChanges) {
            pendingChanges.push({
              op: 'source.status',
              sessionId: `source:${statusChange.sourceKey}`,
              cwd: '',
              sourceStatus: statusChange,
            });
          }
          deps.bumpCatalog(pendingChanges);
        } else {
          deps.bumpCatalog([]);
        }
      } else {
        deps.bumpCatalog(pendingChanges);
      }
    }
    deps.db.prepare('DELETE FROM events WHERE id <= (SELECT max(id)-20000 FROM events)').run();
    deps.catalogFastPath.recordVersion();
  });
}
