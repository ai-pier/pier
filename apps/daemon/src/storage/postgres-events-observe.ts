import type {
  Activity,
  Agent,
  Detail,
  HistoryObservation,
  ObservedTurn,
  Session,
  SessionList,
} from '@ai-pier/core';
import {
  isIncompleteCatalogIssue,
  normalizeActivityTransientNotice,
  normalizeSourceIssueSeverity,
  transientNoticeSignature,
  waitingSignature,
} from '@ai-pier/core';
import { hasUnavailableCatalogIssueForAgent } from '../catalog-changelog-continuity.ts';
import type { PendingCatalogChange } from './catalog-change-log.ts';
import {
  EVENT_RETENTION_LIMIT,
  extractStoredTransientNoticeSignature,
  isWorkingActivityState,
  sessionSummaryHash,
  withStoredSessionMetadata,
  type StoredObservedSession,
} from './event-logic.ts';
import type {
  CatalogScanOptions,
  EventSessionScope,
  ObservationWork,
  PendingPageRequest,
  PendingSessionEntry,
  PendingTierSummary,
} from './event-types.ts';
import {
  classifyPendingReason,
  listPostgresPendingBackgroundSources,
  mergePendingReasonSql,
  normalizePendingReason,
  queryPostgresPendingPage,
  queryPostgresPendingSummary,
} from './observation/pending-tiers.ts';
import { alignPostgresSourceAgentsInTx } from './observation/postgres-device-events.ts';
import { observePostgresDetail } from './observation/postgres-detail-observe.ts';
import {
  clearPostgresTransientRestartSourceHealthInTx,
  isPostgresSourceDegraded,
  listPostgresSourceHealth,
  reconcilePostgresSourceHealthInTx,
} from './observation/postgres-source-health.ts';
import { buildSourceStatusCatalogChanges } from './observation/restart-source-issues.ts';
import type { SourceHealthRecord } from './observation/source-health.ts';
import { assertPostgresSummaryFormatReadyInTx } from './observation/postgres-summary-migration.ts';
import {
  buildSessionUpdatedPayload,
  extractStoredSessionArchived,
} from './observation/summary-format.ts';
import { PostgresEventLiveStorage, type TxNotificationBatch } from './postgres-events-live.ts';
import { upsertPostgresCatalogSessionInTx } from './postgres-events-upsert.ts';
import type { SqlExecutor } from './types.ts';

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
  marks_resync?: number | string | null;
};

function mapObserved(row: ObservedRow): StoredObservedSession {
  return {
    id: row.id,
    cwd: row.cwd,
    agent: row.agent,
    summary: row.summary,
    state: row.state,
    waitSignature: row.wait_signature ?? '',
    seen: Boolean(row.seen),
    pending: Boolean(row.pending),
    fresh: Boolean(row.fresh),
  };
}

/**
 * PostgreSQL catalog reconciliation, durable source_health, tiered pending scheduling,
 * history checkpoints, and observed session diffing.
 */
export abstract class PostgresEventObserverStorage extends PostgresEventLiveStorage {
  async trackedScope(id: string): Promise<EventSessionScope | undefined> {
    const res = await this.runner.query<EventSessionScope>(
      `SELECT id, cwd, agent FROM ${this.tables.observed} WHERE id = $1`,
      [id],
    );
    return res.rows[0];
  }

  async sourceHealth(): Promise<SourceHealthRecord[]> {
    return listPostgresSourceHealth(this.runner, this.tables.schema);
  }

  async clearTransientRestartIssues(): Promise<number> {
    return this.txWithNotifications(async (tx, batch) => {
      const res = await clearPostgresTransientRestartSourceHealthInTx(
        tx,
        this.tables.schema,
        this.tables.settings,
      );
      if (res.clearedCount > 0 || res.issuesMutated) {
        await this.bumpCatalogInTx(tx, batch, buildSourceStatusCatalogChanges(res.statusChanges));
      }
      return res.clearedCount;
    });
  }

  async alignSourceAgents(
    sources: ReadonlyArray<{ prefix: string; agent: Agent }>,
  ): Promise<number> {
    return this.txWithNotifications((tx, batch) =>
      alignPostgresSourceAgentsInTx(
        tx,
        this.tables,
        (changes) => this.bumpCatalogInTx(tx, batch, changes).then(() => undefined),
        sources,
      ),
    );
  }

  async queueHistory(id: string, turnId: string): Promise<void> {
    const mergedReasonSql = mergePendingReasonSql(
      `${this.tables.observed}.pending_reason`,
      "'explicit_mutation'",
    );
    await this.runner.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO ${this.tables.historyWork} (session, turn_id, revision)
         SELECT id, $1, 1 FROM ${this.tables.observed} WHERE id = $2
         ON CONFLICT (session, turn_id) DO UPDATE
           SET revision = ${this.tables.historyWork}.revision + 1`,
        [turnId, id],
      );
      await tx.query(
        `UPDATE ${this.tables.observed}
            SET pending_reason = ${mergedReasonSql},
                pending_generation = pending_generation + 1,
                pending_updated_at = $2
          WHERE id = $1`,
        [id, Date.now()],
      );
    });
  }

  async historyWork(id: string): Promise<ObservationWork> {
    const [cpRes, pendingRes, obsRes] = await Promise.all([
      this.runner.query<{ turns: string }>(
        `SELECT turns FROM ${this.tables.historyCheckpoints} WHERE session = $1`,
        [id],
      ),
      this.runner.query<{ turn_id: string; revision: number | string }>(
        `SELECT turn_id, revision FROM ${this.tables.historyWork} WHERE session = $1`,
        [id],
      ),
      this.runner.query<{
        pending_generation: number | string | null;
        summary: string;
        pending_reason: string | null;
      }>(
        `SELECT pending_generation, summary, pending_reason FROM ${this.tables.observed} WHERE id = $1`,
        [id],
      ),
    ]);
    const pending = pendingRes.rows.map((r) => ({
      turnId: r.turn_id,
      revision: Number(r.revision),
    }));
    const checkpoint = cpRes.rows[0]
      ? (JSON.parse(cpRes.rows[0].turns) as ObservedTurn[])
      : undefined;
    const obsRow = obsRes.rows[0];
    return {
      checkpoint,
      changedTurns: pending.map(({ turnId }) => turnId).filter(Boolean),
      rewritten: pending.some(({ turnId }) => !turnId),
      pending,
      ...(obsRow && {
        observedGeneration: Number(obsRow.pending_generation ?? 0),
        observedContentRevision: obsRow.summary,
        pendingReason: normalizePendingReason(obsRow.pending_reason),
      }),
    };
  }

  protected async announceSummaryInTx(
    tx: SqlExecutor,
    batch: TxNotificationBatch,
    session: Session,
    old: StoredObservedSession | undefined,
    signature: string,
    waitSig: string,
    priorArchived?: boolean,
    priorNoticeSig?: string,
  ): Promise<void> {
    const activity = session.activity;
    if (!old) {
      await this.emitInTx(tx, batch, session, { type: 'session.discovered', activity });
      return;
    }
    const waitChanged = (old.waitSignature ?? '') !== waitSig;
    const noticeChanged =
      priorNoticeSig !== undefined &&
      priorNoticeSig !== transientNoticeSignature(normalizeActivityTransientNotice(activity));
    if (old.state !== activity.state || waitChanged || noticeChanged) {
      await this.emitInTx(tx, batch, session, {
        type: 'session.activity',
        activity,
        previousState: old.state as Activity['state'],
        ...(activity.state === 'failed' &&
          session.lastFailure && {
            lastFailure: session.lastFailure,
            payload: { lastFailure: session.lastFailure },
          }),
      });
    }
    const nextArchived = typeof session.archived === 'boolean' ? session.archived : undefined;
    const archivedChanged = priorArchived !== nextArchived;
    if (old.summary !== signature || archivedChanged) {
      const payload = buildSessionUpdatedPayload(session);
      await this.emitInTx(tx, batch, session, {
        type: 'session.updated',
        ...(payload && { payload }),
      });
    }
  }

  private async purgeInvisibleSessionInTx(tx: SqlExecutor, id: string): Promise<number> {
    const delCat = await tx.query(`DELETE FROM ${this.tables.localCatalog} WHERE id = $1`, [id]);
    for (const table of [
      this.tables.marks,
      this.tables.historyCheckpoints,
      this.tables.historyWork,
      this.tables.capabilities,
      this.tables.liveItems,
      this.tables.liveMessages,
      this.tables.streamEnds,
      this.tables.liveVersions,
      this.tables.nativeQueue,
    ]) {
      await tx.query(`DELETE FROM ${table} WHERE session = $1`, [id]);
    }
    await tx.query(`DELETE FROM ${this.tables.observed} WHERE id = $1`, [id]);
    return delCat.rowCount ?? 0;
  }

  async catalog(
    list: SessionList,
    visible: (id: string, cwd: string) => boolean,
    agents: Agent[],
    scan?: CatalogScanOptions,
  ): Promise<void> {
    await this.txWithNotifications(async (tx, batch) => {
      await assertPostgresSummaryFormatReadyInTx(tx, this.tables);

      const priorIssuesRes = await tx.query<{ value: string }>(
        `SELECT value FROM ${this.tables.settings} WHERE key = 'catalog_issues'`,
      );
      const health = await reconcilePostgresSourceHealthInTx(tx, this.tables.schema, {
        agents,
        issues: list.issues,
        completeScan: scan?.mode !== 'indexed',
        scanSeq: scan?.request,
      });
      const effectiveIssues = health.effectiveIssues;
      const nextIssuesJson = JSON.stringify(effectiveIssues);
      const issuesMutated = (priorIssuesRes.rows[0]?.value ?? '[]') !== nextIssuesJson;
      const issuesRes = await tx.query(
        `INSERT INTO ${this.tables.settings} (key, value) VALUES ('catalog_issues', $1)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
         WHERE ${this.tables.settings}.value <> EXCLUDED.value`,
        [nextIssuesJson],
      );
      let changed = issuesRes.rowCount ?? 0;

      const prevRes = await tx.query<ObservedRow>(
        `SELECT id, cwd, agent, summary, state, wait_signature, seen, pending, fresh
           FROM ${this.tables.observed}
          WHERE LEFT(id, 7) <> 'device.'`,
      );
      const previous = new Map(prevRes.rows.map((r) => [r.id, mapObserved(r)]));
      const priorCatRes = await tx.query<{ id: string; payload: unknown }>(
        `SELECT id, payload FROM ${this.tables.localCatalog}`,
      );
      const priorCatalog = new Map(priorCatRes.rows.map((r) => [r.id, r.payload]));
      const sourcesRes = await tx.query<{ agent: string }>(
        `SELECT agent FROM ${this.tables.sources}`,
      );
      const known = new Set(sourcesRes.rows.map((r) => r.agent));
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
        `${this.tables.observed}.pending_reason`,
        'EXCLUDED.pending_reason',
      );

      for (const s of list.sessions) {
        if (
          !visible(s.id, s.cwd) ||
          !this.isSessionVisible(s.id, s.cwd) ||
          scan?.excludedIds?.has(s.id)
        ) {
          previous.delete(s.id);
          purged.add(s.id);
          const removed = await this.purgeInvisibleSessionInTx(tx, s.id);
          changed += removed;
          if (removed > 0) revokedInvisible = true;
          continue;
        }
        const old = previous.get(s.id);
        previous.delete(s.id);
        const priorPayload = priorCatalog.get(s.id);
        const priorArchived = extractStoredSessionArchived(priorPayload);
        const priorNoticeSig = extractStoredTransientNoticeSignature(priorPayload);
        const summarySession = withStoredSessionMetadata(s, priorPayload, old?.state);
        const saved = await this.saveSummaryInTx(tx, summarySession);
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
        const signature = sessionSummaryHash(summarySession);
        const activity = summarySession.activity;
        const waitSig = waitingSignature(activity.waiting);
        const fresh = !old && known.has(summarySession.agent);
        await this.announceSummaryInTx(
          tx,
          batch,
          summarySession,
          old,
          signature,
          waitSig,
          priorArchived,
          priorNoticeSig,
        );
        const changedObserved = Boolean(
          old &&
          (old.summary !== signature ||
            old.state !== activity.state ||
            (old.waitSignature ?? '') !== waitSig),
        );
        const pendingReason = classifyPendingReason({
          fresh,
          working: isWorkingActivityState(activity.state),
          failedWithoutFailureRecord: activity.state === 'failed' && !summarySession.lastFailure,
          changed: changedObserved,
        });
        const pending = pendingReason !== null;
        await tx.query(
          `INSERT INTO ${this.tables.observed}
             (id, cwd, agent, summary, state, wait_signature, pending, fresh,
              pending_reason, pending_generation, pending_content_revision, pending_updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           ON CONFLICT (id) DO UPDATE SET
             cwd = EXCLUDED.cwd,
             summary = EXCLUDED.summary,
             state = EXCLUDED.state,
             wait_signature = EXCLUDED.wait_signature,
             pending = (${this.tables.observed}.pending OR EXCLUDED.pending),
             pending_reason = CASE WHEN EXCLUDED.pending THEN ${mergedReasonSql} ELSE ${this.tables.observed}.pending_reason END,
             pending_generation = CASE WHEN EXCLUDED.pending THEN ${this.tables.observed}.pending_generation + 1 ELSE ${this.tables.observed}.pending_generation END,
             pending_content_revision = CASE WHEN EXCLUDED.pending THEN EXCLUDED.pending_content_revision ELSE ${this.tables.observed}.pending_content_revision END,
             pending_updated_at = CASE WHEN EXCLUDED.pending THEN EXCLUDED.pending_updated_at ELSE ${this.tables.observed}.pending_updated_at END
           WHERE ${this.tables.observed}.cwd IS DISTINCT FROM EXCLUDED.cwd
              OR ${this.tables.observed}.summary IS DISTINCT FROM EXCLUDED.summary
              OR ${this.tables.observed}.state IS DISTINCT FROM EXCLUDED.state
              OR ${this.tables.observed}.wait_signature IS DISTINCT FROM EXCLUDED.wait_signature
              OR (EXCLUDED.pending AND NOT ${this.tables.observed}.pending)
              OR (EXCLUDED.pending AND (${mergedReasonSql}) IS DISTINCT FROM ${this.tables.observed}.pending_reason)`,
          [
            s.id,
            s.cwd,
            s.agent,
            signature,
            activity.state,
            waitSig,
            pending,
            fresh,
            pendingReason,
            pending ? 1 : 0,
            pending ? signature : null,
            pending ? nowMs : 0,
          ],
        );
      }

      const canRemoveMissing = scan?.mode !== 'indexed';
      for (const s of previous.values()) {
        const canPruneAgent = canRemoveMissing && complete.has(s.agent);
        const revoked =
          scan?.excludedIds?.has(s.id) ||
          (canPruneAgent || !scan?.isRevoked
            ? !visible(s.id, s.cwd) || !this.isSessionVisible(s.id, s.cwd)
            : scan.isRevoked(s.id, s.cwd));
        if (revoked) {
          purged.add(s.id);
          const removed = await this.purgeInvisibleSessionInTx(tx, s.id);
          changed += removed;
          if (removed > 0) revokedInvisible = true;
          continue;
        }
        if (!canPruneAgent) continue;
        await this.emitInTx(tx, batch, s, { type: 'session.removed' });
        await tx.query(`DELETE FROM ${this.tables.marks} WHERE session = $1`, [s.id]);
        await tx.query(`DELETE FROM ${this.tables.historyCheckpoints} WHERE session = $1`, [s.id]);
        await tx.query(`DELETE FROM ${this.tables.historyWork} WHERE session = $1`, [s.id]);
        await tx.query(`DELETE FROM ${this.tables.capabilities} WHERE session = $1`, [s.id]);
        await tx.query(`DELETE FROM ${this.tables.observed} WHERE id = $1`, [s.id]);
        await tx.query(`DELETE FROM ${this.tables.liveItems} WHERE session = $1`, [s.id]);
        const delCat = await tx.query(`DELETE FROM ${this.tables.localCatalog} WHERE id = $1`, [
          s.id,
        ]);
        const removed = delCat.rowCount ?? 0;
        changed += removed;
        if (removed > 0) pendingChanges.push({ op: 'remove', sessionId: s.id, cwd: s.cwd });
      }
      if (scan?.excludedIds) {
        for (const id of scan.excludedIds) {
          if (purged.has(id)) continue;
          purged.add(id);
          const removed = await this.purgeInvisibleSessionInTx(tx, id);
          changed += removed;
          if (removed > 0) revokedInvisible = true;
        }
      }

      for (const agent of healthy) {
        await tx.query(
          `INSERT INTO ${this.tables.sources} (agent) VALUES ($1) ON CONFLICT (agent) DO NOTHING`,
          [agent],
        );
      }
      const publishedAt = new Date();
      await tx.query(
        `INSERT INTO ${this.tables.settings} (key, value) VALUES ('catalog_observed_at', $1)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [publishedAt.toISOString()],
      );
      if (scan?.mode === 'reconcile') {
        await tx.query(
          `INSERT INTO ${this.tables.settings} (key, value) VALUES ('catalog_completed', $1)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          [String(scan.request)],
        );
        await tx.query(
          `INSERT INTO ${this.tables.settings} (key, value) VALUES ('catalog_reconciled_at', $1)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          [String(publishedAt.getTime())],
        );
      }
      if (changed) {
        if (revokedInvisible || hasDegradedUpsert) {
          await this.bumpCatalogInTx(tx, batch, []);
        } else if (issuesMutated) {
          if (health.statusChanges.length > 0) {
            pendingChanges.push(...buildSourceStatusCatalogChanges(health.statusChanges));
            await this.bumpCatalogInTx(tx, batch, pendingChanges);
          } else {
            await this.bumpCatalogInTx(tx, batch, []);
          }
        } else {
          await this.bumpCatalogInTx(tx, batch, pendingChanges);
        }
      }
      await tx.query(
        `DELETE FROM ${this.tables.events}
          WHERE id <= (SELECT MAX(id) - $1 FROM ${this.tables.events})`,
        [EVENT_RETENTION_LIMIT],
      );
    });
  }

  async upsertCatalogSession(session: Session): Promise<void> {
    await this.txWithNotifications((tx, batch) =>
      upsertPostgresCatalogSessionInTx(
        {
          tx,
          batch,
          tables: this.tables,
          isSessionVisible: (id, cwd) => this.isSessionVisible(id, cwd),
          saveSummaryInTx: (exec, s) => this.saveSummaryInTx(exec, s),
          announceSummaryInTx: this.announceSummaryInTx.bind(this),
          bumpCatalogInTx: async (exec, b, changes) => {
            if (!changes?.length) return this.bumpCatalogInTx(exec, b, changes);
            const [degradedHealth, res] = await Promise.all([
              isPostgresSourceDegraded(exec, this.tables.schema, session.agent),
              exec.query<{ value: string }>(
                `SELECT value FROM ${this.tables.settings} WHERE key = 'catalog_issues'`,
              ),
            ]);
            const degraded =
              degradedHealth ||
              hasUnavailableCatalogIssueForAgent(res.rows[0]?.value, session.agent);
            return this.bumpCatalogInTx(exec, b, degraded ? [] : changes);
          },
        },
        session,
      ),
    );
  }

  async known(id: string): Promise<boolean> {
    const res = await this.runner.query<{ ok: number }>(
      `SELECT 1 AS ok FROM ${this.tables.observed} WHERE id = $1`,
      [id],
    );
    return res.rows.length > 0;
  }

  async pending(): Promise<string[]> {
    const res = await this.runner.query<{ id: string }>(
      `SELECT id FROM ${this.tables.observed} WHERE pending = TRUE
       UNION
       SELECT w.session AS id
         FROM ${this.tables.historyWork} w
         JOIN ${this.tables.observed} o ON o.id = w.session
       ORDER BY id ASC`,
    );
    return res.rows.map((r) => r.id);
  }

  async pendingPage(request: PendingPageRequest): Promise<PendingSessionEntry[]> {
    return queryPostgresPendingPage(this.runner, this.tables, request);
  }

  async pendingSummary(): Promise<PendingTierSummary> {
    return queryPostgresPendingSummary(this.runner, this.tables);
  }

  async pendingBackgroundSources(): Promise<string[]> {
    return listPostgresPendingBackgroundSources(this.runner, this.tables);
  }

  async detail(
    detail: Detail,
    history?: HistoryObservation,
    work?: ObservationWork,
  ): Promise<void> {
    await observePostgresDetail(
      {
        tables: this.tables,
        txWithNotifications: (fn) => this.txWithNotifications(fn),
        saveSummaryInTx: (tx, s) => this.saveSummaryInTx(tx, s),
        bumpCatalogInTx: (tx, batch, changes) => this.bumpCatalogInTx(tx, batch, changes),
        announceSummaryInTx: this.announceSummaryInTx.bind(this),
        emitInTx: (tx, batch, scope, ev, source, ignoreDup) =>
          this.emitInTx(tx, batch, scope, ev, source, ignoreDup),
        reconcileObservedItems: (d) => this.reconcileObservedItems(d),
      },
      detail,
      history,
      work,
    );
  }
}
