import {
  recordSqliteCatalogChanges,
  readSqliteCatalogChangesSince,
} from './sqlite-catalog-changelog.ts';
import { hasUnavailableCatalogIssueForAgent } from '../catalog-changelog-continuity.ts';
import type { PendingCatalogChange } from './catalog-change-log.ts';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  isIncompleteCatalogIssue,
  normalizeSourceIssueSeverity,
  waitingSignature,
  type Activity,
  type Agent,
  type Detail,
  type HistoryObservation,
  type NativeTransition,
  type PierEvent,
  type Session,
  type SessionList,
} from '@ai-pier/core';
import {
  digestMessage,
  type MarkBaselineCache,
  markInHistoryScope,
  type StoredMarkRow,
  MARK_MAINTENANCE_INTERVAL_MS,
  pruneMarksChunked,
  type MarkPruneResult,
} from '../mark-baseline-cache.ts';
import {
  compactionEvent,
  detailCapabilitiesHash,
  extractStoredSessionFailure,
  isStaleCatalogUpsert,
  isWorkingActivityState as working,
  sessionFailedEmission,
  sessionSummaryHash as summaryHash,
  TOOL_STATUS_EVENTS as toolEvent,
  validateHistoryCoverage,
  withStoredSessionMetadata,
} from './event-logic.ts';
import type {
  CatalogMetaSnapshot,
  CatalogScanOptions,
  EventStoreListener,
  ObservationWork,
} from './event-types.ts';
import { buildIncomingCatalogInputKey, SqliteCatalogFastPath } from './sqlite-catalog-fastpath.ts';
import type { SqliteEventContext } from './sqlite-event-context.ts';
import {
  finishSqliteObservedDetail,
  purgeSqliteInvisibleSession,
  upsertSqliteCatalogSession,
  type StoredSqliteObservedSession as StoredSession,
} from './sqlite-event-upsert.ts';
import { runIncrementalEventVacuum } from './sqlite-event-vacuum.ts';
import {
  loadOversizedScopedBaseline,
  removeUnconsumedOversizedMarks,
} from './sqlite-oversized-marks.ts';

export class SqliteEventObservations {
  private readonly db: DatabaseSync;
  private readonly context: SqliteEventContext;
  private readonly markBaselines: MarkBaselineCache;
  private readonly bumpDirectory: () => number;
  private readonly reconcileLiveItems: (detail: Detail) => void;
  private closed = false;
  private maintainingMarks = false;
  private markMaintenanceTimer?: ReturnType<typeof setInterval>;
  private markInitialPruneTimer?: ReturnType<typeof setTimeout>;
  // Prepared statements reused across hot catalog and detail observation paths.
  private readonly stmts = new Map<string, StatementSync>();
  private readonly catalogFastPath: SqliteCatalogFastPath;

  private stmt(sql: string): StatementSync {
    let cached = this.stmts.get(sql);
    if (!cached) {
      cached = this.db.prepare(sql);
      this.stmts.set(sql, cached);
    }
    return cached;
  }

  constructor(
    db: DatabaseSync,
    context: SqliteEventContext,
    markBaselines: MarkBaselineCache,
    bumpDirectory: () => number,
    reconcileLiveItems: (detail: Detail) => void,
  ) {
    this.db = db;
    this.context = context;
    this.markBaselines = markBaselines;
    this.bumpDirectory = bumpDirectory;
    this.reconcileLiveItems = reconcileLiveItems;
    this.catalogFastPath = new SqliteCatalogFastPath(db);
    // Reap stale baselines after startup and periodically. Both timers are unref'd so
    // test/short-lived stores never keep the process alive.
    this.markInitialPruneTimer = setTimeout(() => {
      void this.maintainMarks();
    }, 10_000);
    this.markInitialPruneTimer.unref?.();
    this.markMaintenanceTimer = setInterval(() => {
      void this.maintainMarks();
    }, MARK_MAINTENANCE_INTERVAL_MS);
    this.markMaintenanceTimer.unref?.();
  }

  /**
   * Bounded retention sweep for the reconstructible marks baseline. Safe to call
   * directly from tests and the catalog reconcile path. Never throws into the
   * caller: retention is best-effort background maintenance.
   */
  async maintainMarks(): Promise<MarkPruneResult | undefined> {
    if (this.closed || this.maintainingMarks) return undefined;
    this.maintainingMarks = true;
    try {
      const result = await pruneMarksChunked(this.db, {
        onSessionPruned: (sessionId) => this.markBaselines.delete(sessionId),
        shouldStop: () => this.closed,
      });
      if (result.deletedMarks > 0) {
        console.warn(
          'pier.marks.prune',
          JSON.stringify({
            deletedMarks: result.deletedMarks,
            sessions: result.prunedSessions.length,
            orphanSessions: result.orphanSessions,
          }),
        );
      }
      if (!this.closed) {
        runIncrementalEventVacuum(this.db);
        this.db.exec('PRAGMA shrink_memory');
      }
      return result;
    } catch (error) {
      console.warn('pier.marks.prune.failed', error instanceof Error ? error.name : 'unknown');
      return undefined;
    } finally {
      this.maintainingMarks = false;
    }
  }
  close() {
    this.closed = true;
    if (this.markInitialPruneTimer) clearTimeout(this.markInitialPruneTimer);
    if (this.markMaintenanceTimer) clearInterval(this.markMaintenanceTimer);
    this.stmts.clear();
    this.catalogFastPath.clear();
  }

  queueNative(id: string, fact: NativeTransition) {
    const key = JSON.stringify([id, fact.type, fact.turnId, fact.itemId]);
    this.db
      .prepare('INSERT OR IGNORE INTO native_queue VALUES(?,?,?,?)')
      .run(key, id, new Date().toISOString(), JSON.stringify({ ...fact, source: 'native' }));
  }
  publishNative(enqueue: EventStoreListener) {
    // Two daemon readers can hear the same native frame. Only the owning session scope
    // can publish it, and its native turn/item identity deduplicates the transition.
    this.context.transaction(() => {
      this.context.assertPublication();
      const queued = this.db
        .prepare(
          `SELECT q.session,s.agent,s.cwd,q.at,q.payload
        FROM native_queue q JOIN observed s ON s.id=q.session ORDER BY q.rowid`,
        )
        .all();
      const insert = this.db.prepare(`INSERT OR IGNORE INTO events(session,agent,cwd,at,payload)
        VALUES(?,?,?,?,?) RETURNING id,session,agent,cwd,at,payload`);
      const publishedSessions = new Set<string>();
      for (const queuedRow of queued) {
        const sessionId = String(queuedRow.session);
        if (!this.context.visible(sessionId, String(queuedRow.cwd))) continue;
        publishedSessions.add(sessionId);
        const row = insert.get(
          queuedRow.session,
          queuedRow.agent,
          queuedRow.cwd,
          queuedRow.at,
          queuedRow.payload,
        );
        if (!row) continue;
        enqueue({
          cwd: String(row.cwd),
          event: {
            ...JSON.parse(String(row.payload)),
            cursor: Number(row.id),
            sessionId: String(row.session),
            agent: row.agent as Agent,
            observedAt: String(row.at),
          } as PierEvent,
        });
      }
      if (publishedSessions.size > 0) {
        const deletePublished = this.db.prepare('DELETE FROM native_queue WHERE session=?');
        for (const sessionId of publishedSessions) deletePublished.run(sessionId);
      }
      this.db.exec(
        `DELETE FROM native_queue WHERE at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 hour');`,
      );
    });
  }
  requestCatalog() {
    const row = this.db
      .prepare(
        `INSERT INTO event_settings VALUES('catalog_requested','1')
      ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1 RETURNING value`,
      )
      .get();
    return Number(row?.value);
  }
  catalogWork() {
    const row = this.db
      .prepare(
        `SELECT
      (SELECT value FROM event_settings WHERE key='catalog_requested') AS requested,
      (SELECT value FROM event_settings WHERE key='catalog_completed') AS completed,
      (SELECT value FROM event_settings WHERE key='catalog_reconciled_at') AS reconciledAt`,
      )
      .get();
    return {
      requested: Number(row?.requested ?? 0),
      completed: Number(row?.completed ?? 0),
      reconciledAt: Number(row?.reconciledAt ?? 0),
    };
  }
  catalogNeedsScan() {
    const { requested, completed } = this.catalogWork();
    return requested > completed;
  }
  catalogMeta(): CatalogMetaSnapshot | undefined {
    const row = this.stmt(
      `SELECT value AS revision,
        (SELECT value FROM event_settings WHERE key='directory_revision') AS directoryRevision,
        COALESCE((SELECT value FROM event_settings WHERE key='catalog_completed'),'0') AS completed,
        COALESCE((SELECT value FROM event_settings WHERE key='catalog_requested'),'0') AS requested,
        (SELECT value FROM event_settings WHERE key='catalog_observed_at') AS observedAt,
        (SELECT value FROM event_settings WHERE key='catalog_reconciled_at') AS reconciledAt
        FROM event_settings WHERE key='catalog_revision'`,
    ).get();
    if (!row) return undefined;
    return {
      revision: Number(row.revision),
      directoryRevision: Number(row.directoryRevision ?? 0),
      completed: Number(row.completed),
      requested: Number(row.requested),
      observedAt: typeof row.observedAt === 'string' ? row.observedAt : undefined,
      reconciledAt:
        row.reconciledAt == null ? undefined : new Date(Number(row.reconciledAt)).toISOString(),
    };
  }
  catalogAfter(revision: number) {
    const row = this.db
      .prepare(
        `SELECT value AS revision,
      (SELECT value FROM event_settings WHERE key='directory_revision') AS directoryRevision,
      COALESCE((SELECT value FROM event_settings WHERE key='catalog_completed'),'0') AS completed,
      (SELECT value FROM event_settings WHERE key='catalog_observed_at') AS observedAt,
      (SELECT value FROM event_settings WHERE key='catalog_reconciled_at') AS reconciledAt,
      COALESCE((SELECT value FROM event_settings WHERE key='catalog_issues'),'[]') AS issues,
      (SELECT json_group_array(json(payload)) FROM local_catalog) AS sessions
      FROM event_settings WHERE key='catalog_revision' AND CAST(value AS INTEGER)>?`,
      )
      .get(revision);
    if (!row) return;
    return {
      revision: Number(row.revision),
      directoryRevision: Number(row.directoryRevision),
      completed: Number(row.completed),
      observedAt: typeof row.observedAt === 'string' ? row.observedAt : undefined,
      reconciledAt:
        row.reconciledAt == null ? undefined : new Date(Number(row.reconciledAt)).toISOString(),
      list: {
        sessions: JSON.parse(String(row.sessions)),
        issues: JSON.parse(String(row.issues)),
      } as SessionList,
    };
  }
  private readStoredPayload(id: string): unknown {
    return this.stmt('SELECT payload FROM local_catalog WHERE id=?').get(id)?.payload;
  }
  private saveSummary(session: Session) {
    this.context.assertPublication(session.id);
    if (!this.context.visible(session.id, session.cwd)) return 0;
    return this.stmt(
      `INSERT INTO local_catalog VALUES(?,?)
      ON CONFLICT(id) DO UPDATE SET payload=excluded.payload WHERE payload<>excluded.payload`,
    ).run(session.id, JSON.stringify(session)).changes;
  }
  bumpCatalog(changes?: readonly PendingCatalogChange[]) {
    this.db.exec(`INSERT INTO event_settings VALUES('catalog_revision','1')
      ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1`);
    const dirRev = this.bumpDirectory();
    recordSqliteCatalogChanges(this.db, dirRev, changes ?? []);
  }
  catalogChangesSince(sinceRevision: number, limit?: number) {
    return this.context.transaction(
      () => readSqliteCatalogChangesSince(this.db, sinceRevision, limit),
      false,
    );
  }
  private purgeInvisibleSession(id: string): number {
    this.catalogFastPath.delete(id);
    return purgeSqliteInvisibleSession(this.db, this.markBaselines, id);
  }
  upsertCatalogSession(session: Session) {
    this.catalogFastPath.delete(session.id);
    upsertSqliteCatalogSession(
      {
        db: this.db,
        context: this.context,
        saveSummary: (s) => Number(this.saveSummary(s)),
        announceSummary: (s, old, sig, waitSig) => this.announceSummary(s, old, sig, waitSig),
        bumpCatalog: (changes) => {
          const issuesRow = changes?.length
            ? (this.stmt("SELECT value FROM event_settings WHERE key='catalog_issues'").get() as
                | { value?: string }
                | undefined)
            : undefined;
          this.bumpCatalog(
            changes?.length && hasUnavailableCatalogIssueForAgent(issuesRow?.value, session.agent)
              ? []
              : changes,
          );
        },
      },
      session,
    );
  }
  catalog(
    list: SessionList,
    visible: (id: string, cwd: string) => boolean,
    agents: Agent[],
    scan?: CatalogScanOptions,
  ) {
    this.context.transaction(() => {
      this.context.assertPublication();
      const priorIssuesRow = this.stmt(
        "SELECT value FROM event_settings WHERE key='catalog_issues'",
      ).get() as { value?: string } | undefined;
      const nextIssuesJson = JSON.stringify(list.issues);
      const issuesMutated = (priorIssuesRow?.value ?? '[]') !== nextIssuesJson;
      let changed = Number(
        this.stmt(
          `INSERT INTO event_settings VALUES('catalog_issues',?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value<>excluded.value`,
        ).run(nextIssuesJson).changes,
      );
      this.catalogFastPath.syncVersion();
      const previous = new Map(
        (
          this.db
            .prepare("SELECT * FROM observed WHERE id NOT LIKE 'device.%'")
            .all() as unknown as StoredSession[]
        ).map((s) => [s.id, s]),
      );
      let priorCatalog: Map<string, string> | undefined;
      const getPriorPayload = (id: string): string | undefined => {
        if (!priorCatalog) {
          priorCatalog = new Map(
            (
              this.db.prepare('SELECT id, payload FROM local_catalog').all() as Array<{
                id: string;
                payload: string;
              }>
            ).map((r) => [String(r.id), r.payload]),
          );
        }
        return priorCatalog.get(id);
      };
      const known = new Set(
        this.db
          .prepare('SELECT agent FROM sources')
          .all()
          .map((r) => r.agent),
      );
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
      let revokedInvisible = false;
      let hasDegradedUpsert = false;
      for (const s of list.sessions) {
        if (
          !visible(s.id, s.cwd) ||
          !this.context.visible(s.id, s.cwd) ||
          scan?.excludedIds?.has(s.id)
        ) {
          previous.delete(s.id);
          purged.add(s.id);
          const removed = this.purgeInvisibleSession(s.id);
          changed += removed;
          if (removed > 0) revokedInvisible = true;
          continue;
        }
        const old = previous.get(s.id);
        previous.delete(s.id);
        const inputKey = buildIncomingCatalogInputKey(s);
        if (
          old &&
          this.catalogFastPath.matchesUnchanged(s, inputKey, old, working(s.activity.state))
        ) {
          continue;
        }
        const summarySession = withStoredSessionMetadata(s, getPriorPayload(s.id), old?.state);
        const saved = Number(this.saveSummary(summarySession));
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
        this.announceSummary(summarySession, old, signature, waitSig);
        const pending = !!(
          fresh ||
          working(activity.state) ||
          (activity.state === 'failed' && !summarySession.lastFailure) ||
          (old &&
            (old.summary !== signature ||
              old.state !== activity.state ||
              (old.wait_signature ?? '') !== waitSig))
        );
        const observedStmt = this.stmt(
          `INSERT INTO observed(id,cwd,agent,summary,state,wait_signature,pending,fresh) VALUES(?,?,?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET cwd=excluded.cwd,summary=excluded.summary,state=excluded.state,
          wait_signature=excluded.wait_signature,
          pending=max(observed.pending,excluded.pending)
          WHERE observed.cwd IS NOT excluded.cwd
             OR observed.summary IS NOT excluded.summary
             OR observed.state IS NOT excluded.state
             OR observed.wait_signature IS NOT excluded.wait_signature
             OR excluded.pending > observed.pending`,
        );
        observedStmt.run(
          s.id,
          s.cwd,
          s.agent,
          signature,
          activity.state,
          waitSig,
          +pending,
          +fresh,
        );
        this.catalogFastPath.remember(s, inputKey, summarySession, signature, waitSig);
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
            ? !visible(s.id, s.cwd) || !this.context.visible(s.id, s.cwd)
            : scan.isRevoked(s.id, s.cwd));
        if (revoked) {
          purged.add(s.id);
          const removed = this.purgeInvisibleSession(s.id);
          changed += removed;
          if (removed > 0) revokedInvisible = true;
          continue;
        }
        if (!canPruneAgent) continue;
        this.context.emit(s, { type: 'session.removed' });
        this.catalogFastPath.delete(s.id);
        this.db.prepare('DELETE FROM marks WHERE session=?').run(s.id);
        this.markBaselines.delete(s.id);
        this.db.prepare('DELETE FROM history_checkpoints WHERE session=?').run(s.id);
        this.db.prepare('DELETE FROM history_work WHERE session=?').run(s.id);
        this.db.prepare('DELETE FROM capabilities WHERE session=?').run(s.id);
        this.db.prepare('DELETE FROM observed WHERE id=?').run(s.id);
        this.db.prepare('DELETE FROM live_items WHERE session=?').run(s.id);
        const removed = Number(
          this.db.prepare('DELETE FROM local_catalog WHERE id=?').run(s.id).changes,
        );
        changed += removed;
        if (removed > 0) pendingChanges.push({ op: 'remove', sessionId: s.id, cwd: s.cwd });
      }
      if (scan?.excludedIds) {
        for (const id of scan.excludedIds) {
          if (purged.has(id)) continue;
          purged.add(id);
          const removed = this.purgeInvisibleSession(id);
          changed += removed;
          if (removed > 0) revokedInvisible = true;
        }
      }
      for (const agent of healthy)
        this.db.prepare('INSERT OR IGNORE INTO sources VALUES (?)').run(agent);
      const publish = this.db.prepare(
        `INSERT INTO event_settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      );
      const publishedAt = new Date();
      publish.run('catalog_observed_at', publishedAt.toISOString());
      if (scan?.mode === 'reconcile') {
        publish.run('catalog_completed', String(scan.request));
        publish.run('catalog_reconciled_at', String(publishedAt.getTime()));
      }
      if (changed) {
        const requiresFullSync = revokedInvisible || issuesMutated || hasDegradedUpsert;
        this.bumpCatalog(requiresFullSync ? [] : pendingChanges);
      }
      this.db.prepare('DELETE FROM events WHERE id <= (SELECT max(id)-20000 FROM events)').run();
      this.catalogFastPath.recordVersion();
    });
  }
  private announceSummary(
    s: Session,
    old: StoredSession | undefined,
    signature: string,
    waitSig: string,
  ) {
    const activity = s.activity;
    if (!old) {
      this.context.emit(s, { type: 'session.discovered', activity });
      return;
    }
    const waitChanged = (old.wait_signature ?? '') !== waitSig;
    if (old.state !== activity.state || waitChanged)
      this.context.emit(s, {
        type: 'session.activity',
        activity,
        previousState: old.state as Activity['state'],
        ...(activity.state === 'failed' &&
          s.lastFailure && {
            lastFailure: s.lastFailure,
            payload: { lastFailure: s.lastFailure },
          }),
      });
    if (old.summary !== signature) this.context.emit(s, { type: 'session.updated' });
  }
  known(id: string) {
    return !!this.stmt('SELECT 1 FROM observed WHERE id=?').get(id);
  }
  pending(): string[] {
    return this.stmt(
      `SELECT id FROM observed WHERE pending=1
        UNION SELECT session FROM history_work JOIN observed ON session=id ORDER BY id`,
    )
      .all()
      .map((s) => String(s.id));
  }
  private loadMarkBaseline(sessionId: string): Map<string, StoredMarkRow> | undefined {
    const cached = this.markBaselines.get(sessionId);
    if (cached) return cached;
    if (this.markBaselines.isOversized(sessionId)) return undefined;
    const count = Number(
      this.stmt('SELECT COUNT(*) AS c FROM marks WHERE session=?').get(sessionId)?.c ?? 0,
    );
    if (count > this.markBaselines.maxTotalRows) {
      this.markBaselines.markOversized(sessionId);
      return undefined;
    }
    const rows = this.stmt('SELECT id,digest,status,turn_id FROM marks WHERE session=?').all(
      sessionId,
    ) as unknown as StoredMarkRow[];
    const marks = new Map<string, StoredMarkRow>(rows.map((row) => [String(row.id), row]));
    this.markBaselines.set(sessionId, marks);
    return marks;
  }
  detail(detail: Detail, history?: HistoryObservation, work?: ObservationWork) {
    const { session, messages, pendingQuestions } = detail;
    this.catalogFastPath.delete(session.id);
    const recorded = this.context.transaction(() => {
      this.context.assertPublication(session.id);
      const observed = this.stmt('SELECT * FROM observed WHERE id=?').get(session.id) as unknown as
        | StoredSession
        | undefined;
      if (!observed) return false;
      // A retention sweep dropped this session's baseline while it was idle.
      // Rebuild silently and emit one coarse reload instead of replaying every
      // message as synthetic `message.added` events.
      const coarseResync = Number(observed.marks_resync ?? 0) === 1;
      const priorPayload = this.readStoredPayload(session.id);
      const staleSummary = isStaleCatalogUpsert(session, priorPayload);
      const priorFailure = extractStoredSessionFailure(priorPayload);
      const summarySession = withStoredSessionMetadata(
        session,
        priorPayload,
        observed.state,
        detail,
      );
      const activity = summarySession.activity;
      const signature = summaryHash(summarySession);
      const waitSig = waitingSignature(activity.waiting);
      if (!staleSummary) {
        if (!summarySession.device && this.saveSummary(summarySession)) this.bumpCatalog();
        this.announceSummary(summarySession, observed, signature, waitSig);
      }
      const failedEvent = sessionFailedEmission(detail, priorFailure);
      if (failedEvent) this.context.emit(summarySession, failedEvent);
      const caps = detailCapabilitiesHash(detail);
      const priorCaps = this.stmt('SELECT digest FROM capabilities WHERE session=?').get(
        session.id,
      );
      if (priorCaps?.digest !== caps) {
        if (priorCaps || pendingQuestions?.length)
          this.context.emit(session, { type: 'session.capabilities' });
        this.stmt('INSERT OR REPLACE INTO capabilities VALUES(?,?)').run(session.id, caps);
      }
      let readTurnIds: ReadonlySet<string> | null = null;
      let coverageTurnIds: ReadonlySet<string> | null = null;
      if (history) {
        const ids = validateHistoryCoverage(messages, history, work);
        readTurnIds = new Set(history.readTurns.map((id) => String(id)));
        coverageTurnIds = new Set(ids.map((id) => String(id)));
        this.stmt(
          `INSERT INTO history_checkpoints VALUES(?,?) ON CONFLICT(session) DO UPDATE SET turns=excluded.turns
          WHERE turns<>excluded.turns`,
        ).run(session.id, JSON.stringify(history.turns));
      } else {
        this.stmt('DELETE FROM history_checkpoints WHERE session=?').run(session.id);
      }
      const cachedBaseline = this.loadMarkBaseline(session.id);
      const oversizedLoad = cachedBaseline
        ? undefined
        : loadOversizedScopedBaseline(
            (sql) => this.stmt(sql),
            session.id,
            messages,
            readTurnIds,
            coverageTurnIds,
          );
      const baseline = cachedBaseline ?? oversizedLoad!.baseline;
      const inHistoryScope = (row: StoredMarkRow): boolean =>
        !history || markInHistoryScope(row, readTurnIds!, coverageTurnIds!);
      const announce = !!(observed.seen || observed.fresh);
      const save = this.stmt(
        'INSERT OR REPLACE INTO marks(session,id,digest,status,turn_id) VALUES(?,?,?,?,?)',
      );
      const deleteMark = this.stmt('DELETE FROM marks WHERE session=? AND id=?');
      // Consumed ids mirror the old `old.delete(m.id)` pass so duplicate ids in
      // one observation keep the prior first-seen semantics.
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
        const before = cached && inHistoryScope(cached) ? cached : undefined;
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
            if (compacted) this.context.emit(session, compacted);
          }
          const type = tool
            ? before?.status === tool.status
              ? 'tool.updated'
              : (toolEvent[tool.status] ?? 'tool.updated')
            : before
              ? 'message.updated'
              : 'message.added';
          this.context.emit(session, {
            type,
            messageId: m.id,
            nativeType: m.nativeType,
            turnId: m.turnId,
            ...(tool && { tool: { name: tool.name, callId: tool.callId, status: tool.status } }),
          });
        }
        persistMark(id, digest, tool?.status ?? null, turnId);
      }
      if (!oversizedLoad || oversizedLoad.fullScopeLoaded) {
        for (const [id, row] of baseline) {
          if (consumedMessageIds.has(id) || !inHistoryScope(row)) continue;
          if (!coarseResync)
            this.context.emit(session, {
              type: 'message.removed',
              messageId: id,
              ...(typeof row.turn_id === 'string' && { turnId: row.turn_id }),
            });
          deleteMark.run(session.id, id);
          baseline.delete(id);
          baselineSizeMutated = true;
        }
      } else if (oversizedLoad.matchedExistingCount < oversizedLoad.dbRowCountBefore) {
        const removed = removeUnconsumedOversizedMarks(
          (sql) => this.stmt(sql),
          session.id,
          consumedMessageIds,
          (id, turnId) => {
            if (!coarseResync)
              this.context.emit(session, {
                type: 'message.removed',
                messageId: id,
                ...(typeof turnId === 'string' && { turnId }),
              });
          },
        );
        if (
          oversizedLoad.dbRowCountBefore - removed + addedCount <=
          this.markBaselines.maxTotalRows
        ) {
          this.markBaselines.delete(session.id);
        }
      }
      if (cachedBaseline && baselineSizeMutated) {
        this.markBaselines.set(session.id, baseline);
      } else if (
        oversizedLoad?.fullScopeLoaded &&
        !history &&
        baseline.size <= this.markBaselines.maxTotalRows
      ) {
        this.markBaselines.set(session.id, baseline);
      }
      const orderChanged = history?.turns.some(
        ({ id }, i) => work?.checkpoint?.[i] && work.checkpoint[i].id !== id,
      );
      if (coarseResync || !observed.seen || work?.rewritten || orderChanged)
        this.context.emit(session, { type: 'transcript.changed' });
      const consumed = this.stmt(
        'DELETE FROM history_work WHERE session=? AND turn_id=? AND revision=?',
      );
      for (const { turnId, revision } of work?.pending ?? [])
        consumed.run(session.id, turnId, revision);
      finishSqliteObservedDetail(this.db, summarySession, staleSummary, waitSig, signature);
      return true;
    });
    if (recorded) this.reconcileLiveItems(detail);
  }
}
