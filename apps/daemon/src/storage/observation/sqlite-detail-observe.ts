import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  waitingSignature,
  type Detail,
  type HistoryObservation,
  type Session,
} from '@ai-pier/core';
import { hasUnavailableCatalogIssueForAgent } from '../../catalog-changelog-continuity.ts';
import {
  digestMessage,
  type MarkBaselineCache,
  type StoredMarkRow,
} from '../../mark-baseline-cache.ts';
import type { PendingCatalogChange } from '../catalog-change-log.ts';
import {
  compactionEvent,
  detailCapabilitiesHash,
  extractStoredSessionFailure,
  extractStoredTransientNoticeSignature,
  isStaleCatalogUpsert,
  sessionFailedEmission,
  sessionSummaryHash as summaryHash,
  TOOL_STATUS_EVENTS as toolEvent,
  withStoredSessionMetadata,
} from '../event-logic.ts';
import type { ObservationWork } from '../event-types.ts';
import type { SqliteEventContext } from '../sqlite-event-context.ts';
import {
  finishSqliteObservedDetail,
  type StoredSqliteObservedSession as StoredSession,
} from '../sqlite-event-upsert.ts';
import {
  loadOversizedScopedBaseline,
  removeUnconsumedOversizedMarks,
} from '../sqlite-oversized-marks.ts';
import {
  isMarkBaselineVisibleInWindow,
  isMarkRemovableInWindow,
  loadSqliteTruncatedWindowMarks,
  resolveMarkDiffWindow,
} from './marks-diff.ts';
import { isSqliteSourceDegraded } from './sqlite-source-health.ts';
import { assertSqliteSummaryFormatReady } from './sqlite-summary-migration.ts';
import { extractStoredSessionArchived } from './summary-format.ts';

export interface SqliteDetailObserveDeps {
  db: DatabaseSync;
  stmt: (sql: string) => StatementSync;
  context: SqliteEventContext;
  markBaselines: MarkBaselineCache;
  loadFullMarkBaseline: (sessionId: string) => Map<string, StoredMarkRow> | undefined;
  readStoredPayload: (id: string) => unknown;
  saveSummary: (session: Session) => number;
  announceSummary: (
    session: Session,
    old: StoredSession | undefined,
    signature: string,
    waitSig: string,
    priorArchived?: boolean,
    priorNoticeSig?: string,
  ) => void;
  bumpCatalog: (changes?: readonly PendingCatalogChange[]) => void;
  clearFastPath: (sessionId: string) => void;
  reconcileLiveItems: (detail: Detail) => void;
}

/**
 * Observes a session detail snapshot in SQLite with:
 * - Unified catalog change-log commit on summary changes (never bare `bumpCatalog()`)
 * - Truncated-window and changed-turn scoped `marks` diffing (zero fake historical removals)
 * - CAS `pending_generation` clearing so stale reads never erase newer pending work
 */
export function observeSqliteDetail(
  deps: SqliteDetailObserveDeps,
  detail: Detail,
  history?: HistoryObservation,
  work?: ObservationWork,
): void {
  const { session, messages, pendingQuestions } = detail;
  deps.clearFastPath(session.id);

  const recorded = deps.context.transaction(() => {
    deps.context.assertPublication(session.id);
    assertSqliteSummaryFormatReady(deps.db);

    const observed = deps.stmt('SELECT * FROM observed WHERE id=?').get(session.id) as unknown as
      | StoredSession
      | undefined;
    if (!observed) return false;

    const coarseResync = Number(observed.marks_resync ?? 0) === 1;
    const priorPayload = deps.readStoredPayload(session.id);
    const priorArchived = extractStoredSessionArchived(priorPayload);
    const priorNoticeSig = extractStoredTransientNoticeSignature(priorPayload);
    const staleSummary = isStaleCatalogUpsert(session, priorPayload);
    const priorFailure = extractStoredSessionFailure(priorPayload);
    const summarySession = withStoredSessionMetadata(session, priorPayload, observed.state, detail);
    const activity = summarySession.activity;
    const signature = summaryHash(summarySession);
    const waitSig = waitingSignature(activity.waiting);

    if (!staleSummary) {
      if (!summarySession.device && deps.saveSummary(summarySession) > 0) {
        const issuesRow = deps
          .stmt("SELECT value FROM event_settings WHERE key='catalog_issues'")
          .get() as { value?: string } | undefined;
        const degraded =
          isSqliteSourceDegraded(deps.db, summarySession.agent) ||
          hasUnavailableCatalogIssueForAgent(issuesRow?.value, summarySession.agent);
        deps.bumpCatalog(
          degraded
            ? []
            : [
                {
                  op: 'upsert',
                  sessionId: summarySession.id,
                  cwd: summarySession.cwd,
                  session: summarySession,
                },
              ],
        );
      }
      deps.announceSummary(
        summarySession,
        observed,
        signature,
        waitSig,
        priorArchived,
        priorNoticeSig,
      );
    }

    const failedEvent = sessionFailedEmission(detail, priorFailure);
    if (failedEvent) deps.context.emit(summarySession, failedEvent);

    const caps = detailCapabilitiesHash(detail);
    const priorCaps = deps.stmt('SELECT digest FROM capabilities WHERE session=?').get(session.id);
    if (priorCaps?.digest !== caps) {
      if (priorCaps || pendingQuestions?.length) {
        deps.context.emit(session, { type: 'session.capabilities' });
      }
      deps.stmt('INSERT OR REPLACE INTO capabilities VALUES(?,?)').run(session.id, caps);
    }

    const diffScope = resolveMarkDiffWindow(detail, history, work);
    if (history && !diffScope.truncatedWindow) {
      deps
        .stmt(
          `INSERT INTO history_checkpoints VALUES(?,?) ON CONFLICT(session) DO UPDATE SET turns=excluded.turns
           WHERE turns<>excluded.turns`,
        )
        .run(session.id, JSON.stringify(history.turns));
    } else if (!diffScope.truncatedWindow) {
      deps.stmt('DELETE FROM history_checkpoints WHERE session=?').run(session.id);
    }

    let cachedBaseline: Map<string, StoredMarkRow> | undefined;
    let oversizedLoad: ReturnType<typeof loadOversizedScopedBaseline> | undefined;
    let baseline: Map<string, StoredMarkRow>;

    if (diffScope.truncatedWindow) {
      // Truncated tail window: load ONLY window turns via `(session, turn_id, id)` index
      // (or use already-warm in-memory baseline without pulling 17k+ cold rows).
      cachedBaseline = deps.markBaselines.get(session.id);
      baseline =
        cachedBaseline ??
        loadSqliteTruncatedWindowMarks(
          deps.stmt,
          session.id,
          messages,
          diffScope.readTurnIds ?? new Set<string>(),
        );
    } else {
      const existingCached = deps.markBaselines.get(session.id);
      const incrementalColdRead =
        !existingCached &&
        Boolean(
          history &&
          diffScope.readTurnIds &&
          diffScope.fullCoverageTurnIds &&
          diffScope.readTurnIds.size < diffScope.fullCoverageTurnIds.size,
        );
      if (incrementalColdRead) {
        oversizedLoad = loadOversizedScopedBaseline(
          deps.stmt,
          session.id,
          messages,
          diffScope.readTurnIds,
          diffScope.fullCoverageTurnIds,
        );
        baseline = oversizedLoad.baseline;
      } else {
        cachedBaseline = existingCached ?? deps.loadFullMarkBaseline(session.id);
        if (!cachedBaseline) {
          oversizedLoad = loadOversizedScopedBaseline(
            deps.stmt,
            session.id,
            messages,
            diffScope.readTurnIds,
            diffScope.fullCoverageTurnIds,
          );
        }
        baseline = cachedBaseline ?? oversizedLoad!.baseline;
      }
    }

    const announce = !!(observed.seen || observed.fresh);
    const save = deps.stmt(
      'INSERT OR REPLACE INTO marks(session,id,digest,status,turn_id) VALUES(?,?,?,?,?)',
    );
    const deleteMark = deps.stmt('DELETE FROM marks WHERE session=? AND id=?');
    const consumedMessageIds = new Set<string>();
    let baselineSizeMutated = false;
    let addedCount = 0;

    const persistMark = (
      id: string,
      digest: string,
      status: string | null,
      turnId: string | null,
    ) => {
      save.run(session.id, id, digest, status, turnId);
      if (!baseline.has(id)) {
        baselineSizeMutated = true;
        addedCount += 1;
      }
      baseline.set(id, { id, digest, status, turn_id: turnId });
    };

    for (const m of messages) {
      const id = String(m.id);
      const duplicate = consumedMessageIds.has(id);
      consumedMessageIds.add(id);
      const cached = duplicate ? undefined : baseline.get(id);
      const before =
        cached && isMarkBaselineVisibleInWindow(cached, diffScope) ? cached : undefined;
      const digest = digestMessage(m);
      const tool = m.presentation?.kind === 'tool' ? m.presentation : undefined;
      const turnId = m.turnId ?? null;
      if (before?.digest === digest) {
        if (before.turn_id !== turnId) persistMark(id, digest, tool?.status ?? null, turnId);
        continue;
      }
      if (!coarseResync && (announce || tool?.status === 'running')) {
        if (observed.seen && !before && !duplicate && !work?.rewritten) {
          const compacted = compactionEvent(m, detail, history);
          if (compacted) deps.context.emit(session, compacted);
        }
        const type = tool
          ? before?.status === tool.status
            ? 'tool.updated'
            : (toolEvent[tool.status] ?? 'tool.updated')
          : before
            ? 'message.updated'
            : 'message.added';
        deps.context.emit(session, {
          type,
          messageId: m.id,
          nativeType: m.nativeType,
          turnId: m.turnId,
          ...(tool && { tool: { name: tool.name, callId: tool.callId, status: tool.status } }),
        });
      }
      persistMark(id, digest, tool?.status ?? null, turnId);
    }

    if (diffScope.truncatedWindow) {
      // Truncated window: ONLY remove unconsumed marks strictly inside `removableTurnIds`.
      for (const [id, row] of baseline) {
        if (consumedMessageIds.has(id) || !isMarkRemovableInWindow(row, diffScope)) continue;
        if (!coarseResync) {
          deps.context.emit(session, {
            type: 'message.removed',
            messageId: id,
            ...(typeof row.turn_id === 'string' && { turnId: row.turn_id }),
          });
        }
        deleteMark.run(session.id, id);
        baseline.delete(id);
        baselineSizeMutated = true;
      }
    } else if (!oversizedLoad || oversizedLoad.fullScopeLoaded) {
      for (const [id, row] of baseline) {
        if (consumedMessageIds.has(id) || !isMarkRemovableInWindow(row, diffScope)) continue;
        if (!coarseResync) {
          deps.context.emit(session, {
            type: 'message.removed',
            messageId: id,
            ...(typeof row.turn_id === 'string' && { turnId: row.turn_id }),
          });
        }
        deleteMark.run(session.id, id);
        baseline.delete(id);
        baselineSizeMutated = true;
      }
    } else if (oversizedLoad.matchedExistingCount < oversizedLoad.dbRowCountBefore) {
      const removed = removeUnconsumedOversizedMarks(
        deps.stmt,
        session.id,
        consumedMessageIds,
        (id, turnId) => {
          if (!coarseResync) {
            deps.context.emit(session, {
              type: 'message.removed',
              messageId: id,
              ...(typeof turnId === 'string' && { turnId }),
            });
          }
        },
      );
      if (
        oversizedLoad.dbRowCountBefore - removed + addedCount <=
        deps.markBaselines.maxTotalRows
      ) {
        deps.markBaselines.delete(session.id);
      }
    }

    if (cachedBaseline && baselineSizeMutated) {
      deps.markBaselines.set(session.id, baseline);
    } else if (
      oversizedLoad?.fullScopeLoaded &&
      !history &&
      !diffScope.truncatedWindow &&
      baseline.size <= deps.markBaselines.maxTotalRows
    ) {
      deps.markBaselines.set(session.id, baseline);
    }

    const orderChanged = history?.turns.some(
      ({ id }, i) => work?.checkpoint?.[i] && work.checkpoint[i].id !== id,
    );
    if (coarseResync || !observed.seen || work?.rewritten || orderChanged) {
      deps.context.emit(session, { type: 'transcript.changed' });
    }

    const consumed = deps.stmt(
      'DELETE FROM history_work WHERE session=? AND turn_id=? AND revision=?',
    );
    for (const { turnId, revision } of work?.pending ?? []) {
      consumed.run(session.id, turnId, revision);
    }

    finishSqliteObservedDetail(
      deps.db,
      summarySession,
      staleSummary,
      waitSig,
      signature,
      work?.observedGeneration,
    );
    return true;
  });

  if (recorded) deps.reconcileLiveItems(detail);
}
