import {
  waitingSignature,
  type Agent,
  type Detail,
  type HistoryObservation,
  type Session,
} from '@ai-pier/core';
import { hasUnavailableCatalogIssueForAgent } from '../../catalog-changelog-continuity.ts';
import { digestMessage } from '../../mark-baseline-cache.ts';
import type { PendingCatalogChange } from '../catalog-change-log.ts';
import {
  compactionEvent,
  detailCapabilitiesHash,
  extractStoredSessionFailure,
  extractStoredTransientNoticeSignature,
  isStaleCatalogUpsert,
  sessionFailedEmission,
  sessionSummaryHash,
  TOOL_STATUS_EVENTS,
  withStoredSessionMetadata,
  type EventEmission,
  type StoredObservedSession,
} from '../event-logic.ts';
import type { EventSessionScope, ObservationWork } from '../event-types.ts';
import type { TxNotificationBatch } from '../postgres-events-live.ts';
import type { PostgresEventTableNames } from '../postgres-events-schema.ts';
import type { SqlExecutor } from '../types.ts';
import {
  isMarkBaselineVisibleInWindow,
  isMarkRemovableInWindow,
  loadPostgresScopedMarks,
  resolveMarkDiffWindow,
} from './marks-diff.ts';
import { isPostgresSourceDegraded } from './postgres-source-health.ts';
import { assertPostgresSummaryFormatReadyInTx } from './postgres-summary-migration.ts';
import { extractStoredSessionArchived } from './summary-format.ts';

type ObservedRow = {
  id: string;
  cwd: string;
  agent: Agent;
  summary: string;
  state: string;
  wait_signature: string | null;
  seen: boolean;
  pending: boolean;
  fresh: boolean;
  marks_resync: number | string | null;
  pending_generation?: number | string | null;
};

export interface PostgresDetailObserveDeps {
  tables: PostgresEventTableNames;
  txWithNotifications: <T>(
    fn: (tx: SqlExecutor, batch: TxNotificationBatch) => Promise<T>,
  ) => Promise<T>;
  saveSummaryInTx: (tx: SqlExecutor, session: Session) => Promise<number>;
  bumpCatalogInTx: (
    tx: SqlExecutor,
    batch: TxNotificationBatch,
    changes?: readonly PendingCatalogChange[],
  ) => Promise<number>;
  announceSummaryInTx: (
    tx: SqlExecutor,
    batch: TxNotificationBatch,
    session: Session,
    old: StoredObservedSession | undefined,
    signature: string,
    waitSig: string,
    priorArchived?: boolean,
    priorNoticeSig?: string,
  ) => Promise<void>;
  emitInTx: (
    tx: SqlExecutor,
    batch: TxNotificationBatch,
    session: EventSessionScope,
    event: EventEmission,
    source?: 'snapshot' | 'native',
    ignoreDuplicate?: boolean,
  ) => Promise<unknown>;
  reconcileObservedItems: (detail: Detail) => Promise<void>;
}

/**
 * PostgreSQL counterpart of {@link observeSqliteDetail}:
 * - Commits `detail` summary updates through unified `catalog_change_log` (no bare floor bump)
 * - Scopes `marks` diffs to observed window / changed turns (zero fake historical removals)
 * - Uses CAS `pending_generation` clearing so stale reads never clear newer pending tasks
 */
export async function observePostgresDetail(
  deps: PostgresDetailObserveDeps,
  detail: Detail,
  history?: HistoryObservation,
  work?: ObservationWork,
): Promise<void> {
  const { session, messages } = detail;
  const { tables } = deps;

  const recorded = await deps.txWithNotifications(async (tx, batch) => {
    await assertPostgresSummaryFormatReadyInTx(tx, tables);

    const obsRes = await tx.query<ObservedRow>(
      `SELECT id, cwd, agent, summary, state, wait_signature, seen, pending, fresh,
              marks_resync, pending_generation
         FROM ${tables.observed}
        WHERE id = $1
        FOR UPDATE`,
      [session.id],
    );
    const obsRow = obsRes.rows[0];
    if (!obsRow) return false;
    const observed: StoredObservedSession = {
      id: obsRow.id,
      cwd: obsRow.cwd,
      agent: obsRow.agent,
      summary: obsRow.summary,
      state: obsRow.state,
      waitSignature: obsRow.wait_signature ?? '',
      seen: Boolean(obsRow.seen),
      pending: Boolean(obsRow.pending),
      fresh: Boolean(obsRow.fresh),
    };
    const coarseResync = Number(obsRow.marks_resync ?? 0) === 1;
    const priorCat = await tx.query<{ payload: unknown }>(
      `SELECT payload FROM ${tables.localCatalog} WHERE id = $1 FOR UPDATE`,
      [session.id],
    );
    const priorPayload = priorCat.rows[0]?.payload;
    const priorArchived = extractStoredSessionArchived(priorPayload);
    const priorNoticeSig = extractStoredTransientNoticeSignature(priorPayload);
    const staleSummary = isStaleCatalogUpsert(session, priorPayload);
    const priorFailure = extractStoredSessionFailure(priorPayload);
    const summarySession = withStoredSessionMetadata(session, priorPayload, observed.state, detail);
    const activity = summarySession.activity;
    const signature = sessionSummaryHash(summarySession);
    const waitSig = waitingSignature(activity.waiting);

    if (!staleSummary) {
      if (!summarySession.device && (await deps.saveSummaryInTx(tx, summarySession)) > 0) {
        const [degradedHealth, issuesRes] = await Promise.all([
          isPostgresSourceDegraded(tx, tables.schema, summarySession.agent),
          tx.query<{ value: string }>(
            `SELECT value FROM ${tables.settings} WHERE key = 'catalog_issues'`,
          ),
        ]);
        const degraded =
          degradedHealth ||
          hasUnavailableCatalogIssueForAgent(issuesRes.rows[0]?.value, summarySession.agent);
        await deps.bumpCatalogInTx(
          tx,
          batch,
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
      await deps.announceSummaryInTx(
        tx,
        batch,
        summarySession,
        observed,
        signature,
        waitSig,
        priorArchived,
        priorNoticeSig,
      );
    }

    const failedEvent = sessionFailedEmission(detail, priorFailure);
    if (failedEvent) await deps.emitInTx(tx, batch, summarySession, failedEvent);

    const caps = detailCapabilitiesHash(detail);
    const capRes = await tx.query<{ digest: string }>(
      `SELECT digest FROM ${tables.capabilities} WHERE session = $1`,
      [session.id],
    );
    if (capRes.rows[0]?.digest !== caps) {
      if (capRes.rows[0] || detail.pendingQuestions?.length) {
        await deps.emitInTx(tx, batch, session, { type: 'session.capabilities' });
      }
      await tx.query(
        `INSERT INTO ${tables.capabilities} (session, digest) VALUES ($1, $2)
         ON CONFLICT (session) DO UPDATE SET digest = EXCLUDED.digest`,
        [session.id, caps],
      );
    }

    const diffScope = resolveMarkDiffWindow(detail, history, work);
    const priorMarks = await loadPostgresScopedMarks(
      tx,
      tables.marks,
      session.id,
      messages,
      diffScope,
    );
    if (history && !diffScope.truncatedWindow) {
      await tx.query(
        `INSERT INTO ${tables.historyCheckpoints} (session, turns) VALUES ($1, $2)
         ON CONFLICT (session) DO UPDATE SET turns = EXCLUDED.turns
         WHERE ${tables.historyCheckpoints}.turns <> EXCLUDED.turns`,
        [session.id, JSON.stringify(history.turns)],
      );
    } else if (!diffScope.truncatedWindow) {
      await tx.query(`DELETE FROM ${tables.historyCheckpoints} WHERE session = $1`, [session.id]);
    }

    const old = new Map(priorMarks.map((row) => [row.id, row]));
    const announce = observed.seen || observed.fresh;
    for (const m of messages) {
      const candidate = old.get(m.id);
      old.delete(m.id);
      const before =
        candidate && isMarkBaselineVisibleInWindow(candidate, diffScope) ? candidate : undefined;
      const digest = digestMessage(m);
      const tool = m.presentation?.kind === 'tool' ? m.presentation : undefined;
      const turnId = m.turnId ?? null;
      if (before?.digest === digest) {
        if (before.turn_id !== turnId) {
          await tx.query(
            `INSERT INTO ${tables.marks} (session, id, digest, status, turn_id)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (session, id) DO UPDATE SET
               digest = EXCLUDED.digest, status = EXCLUDED.status, turn_id = EXCLUDED.turn_id`,
            [session.id, m.id, digest, tool?.status ?? null, turnId],
          );
        }
        continue;
      }
      if (!coarseResync && (announce || tool?.status === 'running')) {
        if (observed.seen && !before && !work?.rewritten) {
          const compacted = compactionEvent(m, detail, history);
          if (compacted) await deps.emitInTx(tx, batch, session, compacted);
        }
        const type = tool
          ? before?.status === tool.status
            ? 'tool.updated'
            : (TOOL_STATUS_EVENTS[tool.status] ?? 'tool.updated')
          : before
            ? 'message.updated'
            : 'message.added';
        await deps.emitInTx(tx, batch, session, {
          type,
          messageId: m.id,
          nativeType: m.nativeType,
          turnId: m.turnId,
          ...(tool && { tool: { name: tool.name, callId: tool.callId, status: tool.status } }),
        });
      }
      await tx.query(
        `INSERT INTO ${tables.marks} (session, id, digest, status, turn_id)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (session, id) DO UPDATE SET
           digest = EXCLUDED.digest, status = EXCLUDED.status, turn_id = EXCLUDED.turn_id`,
        [session.id, m.id, digest, tool?.status ?? null, turnId],
      );
    }

    for (const [id, row] of old) {
      if (!isMarkRemovableInWindow(row, diffScope)) continue;
      if (!coarseResync) {
        await deps.emitInTx(tx, batch, session, {
          type: 'message.removed',
          messageId: id,
          ...(typeof row.turn_id === 'string' && { turnId: row.turn_id }),
        });
      }
      await tx.query(`DELETE FROM ${tables.marks} WHERE session = $1 AND id = $2`, [
        session.id,
        id,
      ]);
    }

    const orderChanged = history?.turns.some(
      ({ id }, i) => work?.checkpoint?.[i] && work.checkpoint[i].id !== id,
    );
    if (coarseResync || !observed.seen || work?.rewritten || orderChanged) {
      await deps.emitInTx(tx, batch, session, { type: 'transcript.changed' });
    }
    for (const { turnId, revision } of work?.pending ?? []) {
      await tx.query(
        `DELETE FROM ${tables.historyWork} WHERE session = $1 AND turn_id = $2 AND revision = $3`,
        [session.id, turnId, revision],
      );
    }

    const expectedGen = work?.observedGeneration;
    if (staleSummary) {
      if (expectedGen !== undefined) {
        await tx.query(
          `UPDATE ${tables.observed}
              SET seen = TRUE,
                  pending = CASE WHEN pending_generation = $2 THEN FALSE ELSE pending END,
                  pending_reason = CASE WHEN pending_generation = $2 THEN NULL ELSE pending_reason END,
                  fresh = FALSE,
                  marks_resync = 0
            WHERE id = $1`,
          [session.id, expectedGen],
        );
      } else {
        await tx.query(
          `UPDATE ${tables.observed}
              SET seen = TRUE, pending = FALSE, pending_reason = NULL, fresh = FALSE, marks_resync = 0
            WHERE id = $1`,
          [session.id],
        );
      }
    } else if (expectedGen !== undefined) {
      await tx.query(
        `UPDATE ${tables.observed}
            SET seen = TRUE,
                pending = CASE WHEN pending_generation = $6 THEN FALSE ELSE pending END,
                pending_reason = CASE WHEN pending_generation = $6 THEN NULL ELSE pending_reason END,
                fresh = FALSE,
                state = $1,
                wait_signature = $2,
                cwd = $3,
                summary = $4,
                marks_resync = 0
          WHERE id = $5`,
        [activity.state, waitSig, session.cwd, signature, session.id, expectedGen],
      );
    } else {
      await tx.query(
        `UPDATE ${tables.observed}
            SET seen = TRUE, pending = FALSE, pending_reason = NULL, fresh = FALSE,
                state = $1, wait_signature = $2, cwd = $3, summary = $4, marks_resync = 0
          WHERE id = $5`,
        [activity.state, waitSig, session.cwd, signature, session.id],
      );
    }
    return true;
  });

  if (recorded) await deps.reconcileObservedItems(detail);
}
