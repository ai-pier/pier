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
  normalizeSourceIssueSeverity,
  waitingSignature,
} from '@ai-pier/core';
import {
  compactionEvent,
  detailCapabilitiesHash,
  EVENT_RETENTION_LIMIT,
  extractStoredSessionFailure,
  isStaleCatalogUpsert,
  isWorkingActivityState,
  sessionFailedEmission,
  sessionSummaryHash,
  TOOL_STATUS_EVENTS,
  validateHistoryCoverage,
  withStoredSessionMetadata,
  type StoredObservedSession,
} from './event-logic.ts';
import { digestMessage } from '../mark-baseline-cache.ts';
import type { CatalogScanOptions, EventSessionScope, ObservationWork } from './event-types.ts';
import { PostgresEventLiveStorage, type TxNotificationBatch } from './postgres-events-live.ts';
import { hasUnavailableCatalogIssueForAgent } from '../catalog-changelog-continuity.ts';
import type { PendingCatalogChange } from './catalog-change-log.ts';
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
  marks_resync: number | string | null;
};

type MarkRow = {
  id: string;
  digest: string;
  status: string | null;
  turn_id: string | null;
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
 * PostgreSQL catalog reconciliation, history checkpoints, and observed session diffing
 * (`catalog`, `detail`, `historyWork`, `alignSourceAgents`, `trackedScope`, `known`, `pending`).
 */
export abstract class PostgresEventObserverStorage extends PostgresEventLiveStorage {
  async trackedScope(id: string): Promise<EventSessionScope | undefined> {
    const res = await this.runner.query<EventSessionScope>(
      `SELECT id, cwd, agent FROM ${this.tables.observed} WHERE id = $1`,
      [id],
    );
    return res.rows[0];
  }

  async alignSourceAgents(
    sources: ReadonlyArray<{ prefix: string; agent: Agent }>,
  ): Promise<number> {
    return this.txWithNotifications(async (tx, batch) => {
      let changed = 0;
      for (const { prefix, agent } of sources) {
        const prefixDot = prefix + '.';
        const r1 = await tx.query(
          `UPDATE ${this.tables.observed} SET agent = $1 WHERE LEFT(id, $2) = $3 AND agent <> $1`,
          [agent, prefixDot.length, prefixDot],
        );
        const r2 = await tx.query(
          `UPDATE ${this.tables.events} SET agent = $1 WHERE LEFT(session, $2) = $3 AND agent <> $1`,
          [agent, prefixDot.length, prefixDot],
        );
        const r3 = await tx.query(
          `UPDATE ${this.tables.localCatalog}
              SET payload = jsonb_set(payload, '{agent}', to_jsonb($1::text))
            WHERE LEFT(id, $2) = $3 AND COALESCE(payload->>'agent', '') <> $1`,
          [agent, prefixDot.length, prefixDot],
        );
        changed += (r1.rowCount ?? 0) + (r2.rowCount ?? 0);
        if (r3.rowCount) await this.bumpCatalogInTx(tx, batch);
      }
      return changed;
    });
  }

  async queueHistory(id: string, turnId: string): Promise<void> {
    await this.runner.query(
      `INSERT INTO ${this.tables.historyWork} (session, turn_id, revision)
       SELECT id, $1, 1 FROM ${this.tables.observed} WHERE id = $2
       ON CONFLICT (session, turn_id) DO UPDATE
         SET revision = ${this.tables.historyWork}.revision + 1`,
      [turnId, id],
    );
  }

  async historyWork(id: string): Promise<ObservationWork> {
    const cpRes = await this.runner.query<{ turns: string }>(
      `SELECT turns FROM ${this.tables.historyCheckpoints} WHERE session = $1`,
      [id],
    );
    const pendingRes = await this.runner.query<{ turn_id: string; revision: number | string }>(
      `SELECT turn_id, revision FROM ${this.tables.historyWork} WHERE session = $1`,
      [id],
    );
    const pending = pendingRes.rows.map((r) => ({
      turnId: r.turn_id,
      revision: Number(r.revision),
    }));
    const checkpoint = cpRes.rows[0]
      ? (JSON.parse(cpRes.rows[0].turns) as ObservedTurn[])
      : undefined;
    return {
      checkpoint,
      changedTurns: pending.map(({ turnId }) => turnId).filter(Boolean),
      rewritten: pending.some(({ turnId }) => !turnId),
      pending,
    };
  }

  protected async announceSummaryInTx(
    tx: SqlExecutor,
    batch: TxNotificationBatch,
    session: Session,
    old: StoredObservedSession | undefined,
    signature: string,
    waitSig: string,
  ): Promise<void> {
    const activity = session.activity;
    if (!old) {
      await this.emitInTx(tx, batch, session, { type: 'session.discovered', activity });
      return;
    }
    const waitChanged = (old.waitSignature ?? '') !== waitSig;
    if (old.state !== activity.state || waitChanged) {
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
    if (old.summary !== signature) {
      await this.emitInTx(tx, batch, session, { type: 'session.updated' });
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
      const priorIssuesRes = await tx.query<{ value: string }>(
        `SELECT value FROM ${this.tables.settings} WHERE key = 'catalog_issues'`,
      );
      const nextIssuesJson = JSON.stringify(list.issues);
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
      const healthy = agents.filter(
        (a) =>
          !list.issues.some(
            (i) => i.agent === a && normalizeSourceIssueSeverity(i.code, i.severity) === 'error',
          ),
      );
      const complete = new Set(
        agents.filter(
          (a) => !list.issues.some((i) => i.agent === a && isIncompleteCatalogIssue(i)),
        ),
      );

      const unavailableAgents = new Set(
        list.issues
          .filter((i) => normalizeSourceIssueSeverity(i.code, i.severity) === 'error')
          .map((i) => i.agent),
      );
      const purged = new Set<string>();
      const pendingChanges: PendingCatalogChange[] = [];
      let forceFullSync = issuesMutated;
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
          if (removed > 0) forceFullSync = true;
          continue;
        }
        const old = previous.get(s.id);
        previous.delete(s.id);
        const summarySession = withStoredSessionMetadata(s, priorCatalog.get(s.id), old?.state);
        const saved = await this.saveSummaryInTx(tx, summarySession);
        changed += saved;
        if (saved > 0) {
          if (unavailableAgents.has(summarySession.agent)) forceFullSync = true;
          else
            pendingChanges.push({
              op: 'upsert',
              sessionId: summarySession.id,
              cwd: summarySession.cwd,
              session: summarySession,
            });
        }
        const signature = sessionSummaryHash(summarySession);
        const activity = summarySession.activity;
        const waitSig = waitingSignature(activity.waiting);
        const fresh = !old && known.has(summarySession.agent);
        await this.announceSummaryInTx(tx, batch, summarySession, old, signature, waitSig);
        const pending = Boolean(
          fresh ||
          isWorkingActivityState(activity.state) ||
          (activity.state === 'failed' && !summarySession.lastFailure) ||
          (old &&
            (old.summary !== signature ||
              old.state !== activity.state ||
              (old.waitSignature ?? '') !== waitSig)),
        );
        await tx.query(
          `INSERT INTO ${this.tables.observed}
             (id, cwd, agent, summary, state, wait_signature, pending, fresh)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (id) DO UPDATE SET
             cwd = EXCLUDED.cwd,
             summary = EXCLUDED.summary,
             state = EXCLUDED.state,
             wait_signature = EXCLUDED.wait_signature,
             pending = (${this.tables.observed}.pending OR EXCLUDED.pending)`,
          [s.id, s.cwd, s.agent, signature, activity.state, waitSig, pending, fresh],
        );
      }

      // Partial indexed scans may omit sessions that are still live in the full store;
      // only full reconciliation (or callers omitting scan metadata) may emit session.removed.
      // Proven visibility/ownership revocations are cleaned up immediately, while cold-start
      // unverified sessions omitted by an indexed scan keep their durable baselines.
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
          if (removed > 0) forceFullSync = true;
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
          if (removed > 0) forceFullSync = true;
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
      if (changed) await this.bumpCatalogInTx(tx, batch, forceFullSync ? [] : pendingChanges);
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
          announceSummaryInTx: (exec, b, s, old, sig, waitSig) =>
            this.announceSummaryInTx(exec, b, s, old, sig, waitSig),
          bumpCatalogInTx: async (exec, b, changes) => {
            if (!changes?.length) return this.bumpCatalogInTx(exec, b, changes);
            const res = await exec.query<{ value: string }>(
              `SELECT value FROM ${this.tables.settings} WHERE key = 'catalog_issues'`,
            );
            return this.bumpCatalogInTx(
              exec,
              b,
              hasUnavailableCatalogIssueForAgent(res.rows[0]?.value, session.agent) ? [] : changes,
            );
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

  async detail(
    detail: Detail,
    history?: HistoryObservation,
    work?: ObservationWork,
  ): Promise<void> {
    const { session, messages } = detail;
    const recorded = await this.txWithNotifications(async (tx, batch) => {
      const obsRes = await tx.query<ObservedRow>(
        `SELECT id, cwd, agent, summary, state, wait_signature, seen, pending, fresh, marks_resync
           FROM ${this.tables.observed}
          WHERE id = $1
          FOR UPDATE`,
        [session.id],
      );
      if (!obsRes.rows[0]) return false;
      const observed = mapObserved(obsRes.rows[0]);
      // A retention sweep dropped this session's baseline while it was idle.
      // Rebuild silently and emit one coarse reload instead of replaying every
      // message as synthetic message.added events (mirrors the SQLite store).
      const coarseResync = Number(obsRes.rows[0].marks_resync ?? 0) === 1;
      const priorCat = await tx.query<{ payload: unknown }>(
        `SELECT payload FROM ${this.tables.localCatalog} WHERE id = $1 FOR UPDATE`,
        [session.id],
      );
      const priorPayload = priorCat.rows[0]?.payload;
      const staleSummary = isStaleCatalogUpsert(session, priorPayload);
      const priorFailure = extractStoredSessionFailure(priorPayload);
      const summarySession = withStoredSessionMetadata(
        session,
        priorPayload,
        observed.state,
        detail,
      );
      const activity = summarySession.activity;
      const signature = sessionSummaryHash(summarySession);
      const waitSig = waitingSignature(activity.waiting);
      if (!staleSummary) {
        if (!summarySession.device && (await this.saveSummaryInTx(tx, summarySession))) {
          await this.bumpCatalogInTx(tx, batch);
        }
        await this.announceSummaryInTx(tx, batch, summarySession, observed, signature, waitSig);
      }
      const failedEvent = sessionFailedEmission(detail, priorFailure);
      if (failedEvent) await this.emitInTx(tx, batch, summarySession, failedEvent);

      const caps = detailCapabilitiesHash(detail);
      const capRes = await tx.query<{ digest: string }>(
        `SELECT digest FROM ${this.tables.capabilities} WHERE session = $1`,
        [session.id],
      );
      if (capRes.rows[0]?.digest !== caps) {
        if (capRes.rows[0] || detail.pendingQuestions?.length)
          await this.emitInTx(tx, batch, session, { type: 'session.capabilities' });
        await tx.query(
          `INSERT INTO ${this.tables.capabilities} (session, digest) VALUES ($1, $2)
           ON CONFLICT (session) DO UPDATE SET digest = EXCLUDED.digest`,
          [session.id, caps],
        );
      }

      let priorMarks: readonly MarkRow[];
      if (history) {
        const ids = validateHistoryCoverage(messages, history, work);
        const marksRes = await tx.query<MarkRow>(
          `SELECT id, digest, status, turn_id
             FROM ${this.tables.marks}
            WHERE session = $1
              AND (
                turn_id IS NULL
                OR turn_id = ANY($2::text[])
                OR NOT (turn_id = ANY($3::text[]))
              )`,
          [session.id, history.readTurns, ids],
        );
        priorMarks = marksRes.rows;
        await tx.query(
          `INSERT INTO ${this.tables.historyCheckpoints} (session, turns) VALUES ($1, $2)
           ON CONFLICT (session) DO UPDATE SET turns = EXCLUDED.turns
           WHERE ${this.tables.historyCheckpoints}.turns <> EXCLUDED.turns`,
          [session.id, JSON.stringify(history.turns)],
        );
      } else {
        const marksRes = await tx.query<MarkRow>(
          `SELECT id, digest, status, turn_id FROM ${this.tables.marks} WHERE session = $1`,
          [session.id],
        );
        priorMarks = marksRes.rows;
        await tx.query(`DELETE FROM ${this.tables.historyCheckpoints} WHERE session = $1`, [
          session.id,
        ]);
      }

      const old = new Map(priorMarks.map((row) => [row.id, row]));
      const announce = observed.seen || observed.fresh;
      for (const m of messages) {
        const before = old.get(m.id);
        old.delete(m.id);
        const digest = digestMessage(m);
        const tool = m.presentation?.kind === 'tool' ? m.presentation : undefined;
        const turnId = m.turnId ?? null;
        if (before?.digest === digest) {
          if (before.turn_id !== turnId) {
            await tx.query(
              `INSERT INTO ${this.tables.marks} (session, id, digest, status, turn_id)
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
            if (compacted) await this.emitInTx(tx, batch, session, compacted);
          }
          const type = tool
            ? before?.status === tool.status
              ? 'tool.updated'
              : (TOOL_STATUS_EVENTS[tool.status] ?? 'tool.updated')
            : before
              ? 'message.updated'
              : 'message.added';
          await this.emitInTx(tx, batch, session, {
            type,
            messageId: m.id,
            nativeType: m.nativeType,
            turnId: m.turnId,
            ...(tool && { tool: { name: tool.name, callId: tool.callId, status: tool.status } }),
          });
        }
        await tx.query(
          `INSERT INTO ${this.tables.marks} (session, id, digest, status, turn_id)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (session, id) DO UPDATE SET
             digest = EXCLUDED.digest, status = EXCLUDED.status, turn_id = EXCLUDED.turn_id`,
          [session.id, m.id, digest, tool?.status ?? null, turnId],
        );
      }

      for (const [id, row] of old) {
        if (!coarseResync) {
          await this.emitInTx(tx, batch, session, {
            type: 'message.removed',
            messageId: id,
            ...(typeof row.turn_id === 'string' && { turnId: row.turn_id }),
          });
        }
        await tx.query(`DELETE FROM ${this.tables.marks} WHERE session = $1 AND id = $2`, [
          session.id,
          id,
        ]);
      }

      const orderChanged = history?.turns.some(
        ({ id }, i) => work?.checkpoint?.[i] && work.checkpoint[i].id !== id,
      );
      if (coarseResync || !observed.seen || work?.rewritten || orderChanged) {
        await this.emitInTx(tx, batch, session, { type: 'transcript.changed' });
      }
      for (const { turnId, revision } of work?.pending ?? []) {
        await tx.query(
          `DELETE FROM ${this.tables.historyWork} WHERE session = $1 AND turn_id = $2 AND revision = $3`,
          [session.id, turnId, revision],
        );
      }
      if (staleSummary) {
        await tx.query(
          `UPDATE ${this.tables.observed}
              SET seen = TRUE, pending = FALSE, fresh = FALSE, marks_resync = 0
            WHERE id = $1`,
          [session.id],
        );
      } else {
        await tx.query(
          `UPDATE ${this.tables.observed}
              SET seen = TRUE, pending = FALSE, fresh = FALSE, state = $1,
                  wait_signature = $2, cwd = $3, summary = $4, marks_resync = 0
            WHERE id = $5`,
          [activity.state, waitSig, session.cwd, signature, session.id],
        );
      }
      return true;
    });
    // Native text writes lock the item before the event sequence.
    // Reconcile after publishing history to keep that lock order.
    if (recorded) await this.reconcileObservedItems(detail);
  }
}
