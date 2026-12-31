import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  normalizeActivityTransientNotice,
  transientNoticeSignature,
  type Activity,
  type Agent,
  type Detail,
  type HistoryObservation,
  type NativeTransition,
  type PierEvent,
  type Session,
  type SessionList,
} from '@ai-pier/core';
import { hasUnavailableCatalogIssueForAgent } from '../catalog-changelog-continuity.ts';
import {
  type MarkBaselineCache,
  type StoredMarkRow,
  MARK_MAINTENANCE_INTERVAL_MS,
  pruneMarksChunked,
  type MarkPruneResult,
} from '../mark-baseline-cache.ts';
import type { CatalogChangeReadOptions, PendingCatalogChange } from './catalog-change-log.ts';
import type {
  CatalogMetaSnapshot,
  CatalogScanOptions,
  EventStoreListener,
  ObservationWork,
  PendingPageRequest,
  PendingSessionEntry,
  PendingTierSummary,
} from './event-types.ts';
import {
  sweepSqliteLiveMessages,
  type LiveRetentionOptions,
  type LiveRetentionSweepResult,
} from './observation/live-retention.ts';
import {
  listSqlitePendingBackgroundSources,
  querySqlitePendingPage,
  querySqlitePendingSummary,
} from './observation/pending-tiers.ts';
import { reconcileSqliteCatalog } from './observation/sqlite-catalog-reconcile.ts';
import { observeSqliteDetail } from './observation/sqlite-detail-observe.ts';
import {
  clearSqliteTransientRestartSourceHealthInTx,
  isSqliteSourceDegraded,
  listSqliteSourceHealth,
} from './observation/sqlite-source-health.ts';
import { buildSourceStatusCatalogChanges } from './observation/restart-source-issues.ts';
import type { SourceHealthRecord } from './observation/source-health.ts';
import { buildSessionUpdatedPayload } from './observation/summary-format.ts';
import {
  recordSqliteCatalogChanges,
  readSqliteCatalogChangesSince,
} from './sqlite-catalog-changelog.ts';
import { SqliteCatalogFastPath } from './sqlite-catalog-fastpath.ts';
import type { SqliteEventContext } from './sqlite-event-context.ts';
import {
  purgeSqliteInvisibleSession,
  upsertSqliteCatalogSession,
  type StoredSqliteObservedSession as StoredSession,
} from './sqlite-event-upsert.ts';
import { runIncrementalEventVacuum } from './sqlite-event-vacuum.ts';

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
   * Bounded retention sweep for reconstructible marks and `live_messages` baselines.
   * Never throws into background timer callers.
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
        this.maintainLiveMessages();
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

  maintainLiveMessages(options?: LiveRetentionOptions): LiveRetentionSweepResult | undefined {
    if (this.closed) return undefined;
    try {
      return sweepSqliteLiveMessages(this.db, options);
    } catch (error) {
      console.warn(
        'pier.live_messages.sweep.failed',
        error instanceof Error ? error.name : 'unknown',
      );
      return undefined;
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

  sourceHealth(): SourceHealthRecord[] {
    return listSqliteSourceHealth(this.db);
  }

  clearTransientRestartIssues(): number {
    return this.context.transaction(() => {
      const res = clearSqliteTransientRestartSourceHealthInTx(this.db);
      if (res.clearedCount > 0 || res.issuesMutated) {
        this.bumpCatalog(buildSourceStatusCatalogChanges(res.statusChanges));
      }
      return res.clearedCount;
    });
  }

  private readStoredPayload(id: string): unknown {
    return this.stmt('SELECT payload FROM local_catalog WHERE id=?').get(id)?.payload;
  }

  private saveSummary(session: Session): number {
    this.context.assertPublication(session.id);
    if (!this.context.visible(session.id, session.cwd)) return 0;
    return Number(
      this.stmt(
        `INSERT INTO local_catalog VALUES(?,?)
        ON CONFLICT(id) DO UPDATE SET payload=excluded.payload WHERE payload<>excluded.payload`,
      ).run(session.id, JSON.stringify(session)).changes,
    );
  }

  bumpCatalog(changes?: readonly PendingCatalogChange[]) {
    this.db.exec(`INSERT INTO event_settings VALUES('catalog_revision','1')
      ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1`);
    const dirRev = this.bumpDirectory();
    recordSqliteCatalogChanges(this.db, dirRev, changes ?? []);
  }

  catalogChangesSince(sinceRevision: number, limit?: number, options?: CatalogChangeReadOptions) {
    return this.context.transaction(
      () => readSqliteCatalogChangesSince(this.db, sinceRevision, limit, options),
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
        saveSummary: (s) => this.saveSummary(s),
        announceSummary: (s, old, sig, waitSig, priorArchived, priorNoticeSig) =>
          this.announceSummary(s, old, sig, waitSig, priorArchived, priorNoticeSig),
        bumpCatalog: (changes) => {
          const issuesRow = changes?.length
            ? (this.stmt("SELECT value FROM event_settings WHERE key='catalog_issues'").get() as
                | { value?: string }
                | undefined)
            : undefined;
          const degraded =
            changes?.length &&
            (isSqliteSourceDegraded(this.db, session.agent) ||
              hasUnavailableCatalogIssueForAgent(issuesRow?.value, session.agent));
          this.bumpCatalog(degraded ? [] : changes);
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
    reconcileSqliteCatalog(
      {
        db: this.db,
        stmt: (sql) => this.stmt(sql),
        context: this.context,
        markBaselines: this.markBaselines,
        catalogFastPath: this.catalogFastPath,
        saveSummary: (s) => this.saveSummary(s),
        announceSummary: (s, old, sig, waitSig, priorArchived, priorNoticeSig) =>
          this.announceSummary(s, old, sig, waitSig, priorArchived, priorNoticeSig),
        purgeInvisibleSession: (id) => this.purgeInvisibleSession(id),
        bumpCatalog: (changes) => this.bumpCatalog(changes),
      },
      list,
      visible,
      agents,
      scan,
    );
  }

  private announceSummary(
    s: Session,
    old: StoredSession | undefined,
    signature: string,
    waitSig: string,
    priorArchived?: boolean,
    priorNoticeSig?: string,
  ) {
    const activity = s.activity;
    if (!old) {
      this.context.emit(s, { type: 'session.discovered', activity });
      return;
    }
    const waitChanged = (old.wait_signature ?? '') !== waitSig;
    const noticeChanged =
      priorNoticeSig !== undefined &&
      priorNoticeSig !== transientNoticeSignature(normalizeActivityTransientNotice(activity));
    if (old.state !== activity.state || waitChanged || noticeChanged) {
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
    }
    const nextArchived = typeof s.archived === 'boolean' ? s.archived : undefined;
    const archivedChanged = priorArchived !== nextArchived;
    if (old.summary !== signature || archivedChanged) {
      const payload = buildSessionUpdatedPayload(s);
      this.context.emit(s, {
        type: 'session.updated',
        ...(payload && { payload }),
      });
    }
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

  pendingPage(request: PendingPageRequest): PendingSessionEntry[] {
    return querySqlitePendingPage(this.db, request);
  }

  pendingSummary(): PendingTierSummary {
    return querySqlitePendingSummary(this.db);
  }

  pendingBackgroundSources(): string[] {
    return listSqlitePendingBackgroundSources(this.db);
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
    observeSqliteDetail(
      {
        db: this.db,
        stmt: (sql) => this.stmt(sql),
        context: this.context,
        markBaselines: this.markBaselines,
        loadFullMarkBaseline: (sessionId) => this.loadMarkBaseline(sessionId),
        readStoredPayload: (id) => this.readStoredPayload(id),
        saveSummary: (s) => this.saveSummary(s),
        announceSummary: (s, old, sig, waitSig, priorArchived, priorNoticeSig) =>
          this.announceSummary(s, old, sig, waitSig, priorArchived, priorNoticeSig),
        bumpCatalog: (changes) => this.bumpCatalog(changes),
        clearFastPath: (id) => this.catalogFastPath.delete(id),
        reconcileLiveItems: this.reconcileLiveItems,
      },
      detail,
      history,
      work,
    );
  }
}
