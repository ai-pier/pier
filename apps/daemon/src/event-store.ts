import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  Activity,
  Agent,
  Detail,
  HistoryObservation,
  NativeLiveText,
  NativeStreamUpdate,
  NativeTransition,
  PierEvent,
  Session,
  SessionList,
} from '@ai-pier/core';
import { MarkBaselineCache } from './mark-baseline-cache.ts';
import { ListenerErrorTracker } from './observation-budget/event-dispatcher.ts';
import { SessionOwnershipPublicationGate } from './session-ownership-publication.ts';
import type { CatalogChangeReadOptions } from './storage/catalog-change-log.ts';
import {
  buildCoreBusEventBody,
  buildPluginEventBody,
  type EventEmission,
} from './storage/event-logic.ts';
import type { CoreBusEventPublishInput, PluginEventPublishInput } from './storage/event-types.ts';
import type {
  CatalogScanOptions,
  DeviceCatalogSync,
  EventSessionScope as Scope,
  EventStoreListener,
  ObservationWork,
  PendingPageRequest,
  PendingSessionEntry,
  PendingTierSummary,
  StoredEventRow,
} from './storage/event-types.ts';
import type {
  LiveRetentionOptions,
  LiveRetentionSweepResult,
} from './storage/observation/live-retention.ts';
import {
  mergePendingReasonSql,
  normalizePendingReason,
  registerSqliteWave8Bridge,
  unregisterSqliteWave8Bridge,
  type EventStoreWave8Bridge,
} from './storage/observation/pending-tiers.ts';
import type { SourceHealthRecord } from './storage/observation/source-health.ts';
import {
  alignSqliteSourceAgentsInTx,
  appendSqliteDeviceEventsInTx,
  publishSqliteHintsInTx,
  readSqliteCompletedTurnsSince,
  readSqliteEventBounds,
  readSqliteEventPage,
  readSqliteHistoryWork,
  readSqliteLastCompletedTimestamps,
  reconcileSqliteDeviceCatalogInTx,
} from './storage/observation/sqlite-event-helpers.ts';
import { migrateSqliteSummaryFormat } from './storage/observation/sqlite-summary-migration.ts';
import type { SummaryMigrationStats } from './storage/observation/summary-format.ts';
import {
  advanceSqliteCatalogLogFloor,
  recordSqliteCatalogChanges,
} from './storage/sqlite-catalog-changelog.ts';
import type { SqliteEventContext } from './storage/sqlite-event-context.ts';
import { SqliteEventLive } from './storage/sqlite-event-live.ts';
import { SqliteEventObservations } from './storage/sqlite-event-observations.ts';
import { initializeEventSchema } from './storage/sqlite-event-schema.ts';
import { purgeSqliteDeviceData } from './storage/sqlite-event-upsert.ts';

export type {
  DeviceCatalogSync,
  EventStoreListener,
  StoredEventRow,
} from './storage/event-types.ts';

/** The native transcript owns history. Partial native output is retained until its transcript row is observed. */
export class EventStore {
  private readonly db: DatabaseSync;
  private publicationPolicy?: (id: string, cwd: string) => boolean;
  private publicationGate?: SessionOwnershipPublicationGate;
  configureSessionPublicationPolicy(
    visible: (id: string, cwd: string) => boolean,
    expectedGeneration?: () => number | undefined,
  ) {
    this.publicationPolicy = visible;
    this.publicationGate = new SessionOwnershipPublicationGate(this.db, expectedGeneration);
  }
  private readonly listeners = new Set<EventStoreListener>();
  private readonly directoryListeners = new Set<(revision: number) => void>();
  private readonly listenerErrors = new ListenerErrorTracker('sqlite-event-store');
  private readonly markBaselines = new MarkBaselineCache();
  private readonly live: SqliteEventLive;
  private readonly observations: SqliteEventObservations;
  private readonly wave8Bridge: EventStoreWave8Bridge;
  private pendingNotifications: StoredEventRow[] | null = null;
  private pendingDirectoryRevision: number | undefined;
  private streamsStopped = false;
  stopStreams() {
    this.streamsStopped = true;
  }
  private closed = false;
  readonly collectorLock: DatabaseSync;
  readonly epoch: string;
  readonly summaryMigrationStats: SummaryMigrationStats;

  constructor(dir: string) {
    this.db = new DatabaseSync(join(dir, 'events.sqlite'));
    this.collectorLock = new DatabaseSync(join(dir, 'observer-lock.sqlite'));
    try {
      initializeEventSchema(this.db);
      this.summaryMigrationStats = migrateSqliteSummaryFormat(this.db);
      this.db
        .prepare('INSERT OR IGNORE INTO event_settings VALUES(?,?)')
        .run('epoch', randomUUID());
      this.epoch = String(
        this.db.prepare('SELECT value FROM event_settings WHERE key=?').get('epoch')!.value,
      );
    } catch (error) {
      this.collectorLock.close();
      this.db.close();
      throw error;
    }
    const context: SqliteEventContext = {
      transaction: (work, write) => this.transaction(work, write),
      assertPublication: (id) => this.publicationGate?.assert(id),
      visible: (id, cwd) => this.publicationPolicy?.(id, cwd) ?? true,
      emit: (session, event, source, ignoreDuplicate) =>
        this.emit(session, event, source, ignoreDuplicate),
    };
    this.live = new SqliteEventLive(this.db, this.epoch, context);
    this.observations = new SqliteEventObservations(
      this.db,
      context,
      this.markBaselines,
      () => this.bumpDirectory(),
      (detail) => this.live.reconcileObservedItems(detail),
    );
    this.wave8Bridge = {
      isOpen: () => !this.closed && this.db.isOpen,
      pendingPage: async (req) => this.pendingPage(req),
      pendingSummary: async () => this.pendingSummary(),
      pendingBackgroundSources: async () => this.pendingBackgroundSources(),
      sourceHealth: async () => this.sourceHealth(),
      catalogChangesSince: async (since, limit, opts) =>
        this.catalogChangesSince(since, limit, opts),
    };
    registerSqliteWave8Bridge(this.epoch, this.wave8Bridge);
  }

  maintainMarks() {
    return this.observations.maintainMarks();
  }
  maintainLiveMessages(options?: LiveRetentionOptions): LiveRetentionSweepResult | undefined {
    return this.observations.maintainLiveMessages(options);
  }
  subscribe(listener: EventStoreListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  subscribeDirectoryChanges(listener: (revision: number) => void): () => void {
    this.directoryListeners.add(listener);
    return () => {
      this.directoryListeners.delete(listener);
    };
  }
  private notifyDirectory(revision: number) {
    if (!this.directoryListeners.size) return;
    for (const listener of [...this.directoryListeners]) {
      try {
        listener(revision);
      } catch (error) {
        this.listenerErrors.record(error, { channel: 'directory', revision });
      }
    }
  }
  private notify(rows: readonly StoredEventRow[]) {
    if (!rows.length || !this.listeners.size) return;
    for (const row of rows) {
      for (const listener of [...this.listeners]) {
        try {
          listener(row);
        } catch (error) {
          this.listenerErrors.record(error, {
            channel: 'event',
            eventType: row.event.type,
            sessionId: row.event.sessionId,
          });
        }
      }
    }
  }
  private enqueueNotification(row: StoredEventRow) {
    if (this.pendingNotifications) this.pendingNotifications.push(row);
    else this.notify([row]);
  }
  appendDeviceEvents(
    device: string,
    epoch: string,
    rows: { cwd: string; event: PierEvent }[],
    ownerId?: string,
  ) {
    return this.transaction(() =>
      appendSqliteDeviceEventsInTx(
        this.db,
        (row) => this.enqueueNotification(row),
        device,
        epoch,
        rows,
        ownerId,
      ),
    );
  }
  brokerCursor(epoch: string) {
    return this.settingNumber('broker_cursor:' + epoch);
  }
  advanceBrokerCursor(epoch: string, seq: number) {
    if (seq <= 0) return false;
    const result = this.db
      .prepare(
        `INSERT INTO event_settings VALUES(?,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value
         WHERE CAST(value AS INTEGER)<CAST(excluded.value AS INTEGER)`,
      )
      .run('broker_cursor:' + epoch, String(seq));
    return result.changes > 0;
  }
  applyBrokerStream(
    epoch: string,
    seq: number,
    session: Scope,
    request: string,
    update: NativeStreamUpdate,
  ) {
    if (this.streamsStopped || this.closed || !this.db.isOpen) return false;
    return this.live.writeStream(session, request, update, () =>
      this.advanceBrokerCursor(epoch, seq),
    );
  }
  stream(session: Scope, request: string, update: NativeStreamUpdate) {
    if (this.streamsStopped || this.closed || !this.db.isOpen) return;
    this.live.writeStream(session, request, update);
  }
  trackedScope(id: string): Scope | undefined {
    return this.db.prepare('SELECT id,cwd,agent FROM observed WHERE id=?').get(id) as
      | Scope
      | undefined;
  }
  observedActivityState(id: string): Activity['state'] | undefined {
    const row = this.db.prepare('SELECT state FROM observed WHERE id=?').get(id) as
      | { state?: string }
      | undefined;
    return row?.state as Activity['state'] | undefined;
  }
  notifySessionCapabilities(session: Scope) {
    this.transaction(() => {
      this.emit(session, { type: 'session.capabilities' });
    });
  }
  requestCatalog() {
    return this.observations.requestCatalog();
  }
  catalogWork() {
    return this.observations.catalogWork();
  }
  catalogNeedsScan() {
    return this.observations.catalogNeedsScan();
  }
  directoryRevision() {
    return this.settingNumber('directory_revision');
  }
  private settingNumber(key: string) {
    return Number(
      this.db.prepare('SELECT value FROM event_settings WHERE key=?').get(key)?.value ?? 0,
    );
  }
  catalogMeta() {
    return this.observations.catalogMeta();
  }
  /** One SQLite snapshot of the local summaries and their source health. */
  catalogAfter(revision: number) {
    return this.observations.catalogAfter(revision);
  }
  catalogChangesSince(sinceRevision: number, limit?: number, options?: CatalogChangeReadOptions) {
    return this.observations.catalogChangesSince(sinceRevision, limit, options);
  }
  sourceHealth(): SourceHealthRecord[] {
    return this.observations.sourceHealth();
  }
  clearTransientRestartIssues(): number {
    return this.observations.clearTransientRestartIssues();
  }
  notifyDirectoryChange(): number {
    return this.transaction(() => {
      const rev = this.bumpDirectory();
      advanceSqliteCatalogLogFloor(this.db, rev);
      return rev;
    });
  }
  private bumpDirectory(): number {
    const row = this.db
      .prepare(
        `INSERT INTO event_settings VALUES('directory_revision','1')
      ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1 RETURNING value`,
      )
      .get();
    const revision = Number(row?.value ?? 0);
    if (this.pendingNotifications) this.pendingDirectoryRevision = revision;
    else this.notifyDirectory(revision);
    return revision;
  }
  nativeText(session: Scope, sample: NativeLiveText) {
    this.live.nativeText(session, sample);
  }
  readLive(id: string) {
    return this.live.readLive(id);
  }
  read(id: string, load: () => Promise<Detail>) {
    return this.live.read(id, load);
  }
  overlay(detail: Detail) {
    return this.live.overlay(detail);
  }
  private transaction<T>(work: () => T, write = true): T {
    this.db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    this.publicationGate?.reset();
    const batch = write ? ([] as StoredEventRow[]) : null;
    if (batch) {
      this.pendingNotifications = batch;
      this.pendingDirectoryRevision = undefined;
    }
    try {
      const result = work();
      this.db.exec('COMMIT');
      const dirRev = this.pendingDirectoryRevision;
      if (batch) {
        this.pendingNotifications = null;
        this.pendingDirectoryRevision = undefined;
      }
      if (batch?.length) this.notify(batch);
      if (dirRev !== undefined) this.notifyDirectory(dirRev);
      return result;
    } catch (err) {
      if (batch) {
        this.pendingNotifications = null;
        this.pendingDirectoryRevision = undefined;
      }
      this.markBaselines.clear();
      this.db.exec('ROLLBACK');
      throw err;
    } finally {
      this.publicationGate?.reset();
    }
  }
  alignSourceAgents(sources: ReadonlyArray<{ prefix: string; agent: Agent }>) {
    return this.transaction(() =>
      alignSqliteSourceAgentsInTx(
        this.db,
        (changes) => this.observations.bumpCatalog(changes),
        sources,
      ),
    );
  }
  private insertBusEvent(
    sessionId: string,
    agent: string,
    body: ReturnType<typeof buildPluginEventBody> | ReturnType<typeof buildCoreBusEventBody>,
  ): PierEvent {
    return this.transaction(() => {
      const at = new Date().toISOString();
      const result = this.db
        .prepare('INSERT INTO events(session,agent,cwd,at,payload) VALUES (?,?,?,?,?)')
        .run(sessionId, agent, '', at, JSON.stringify(body));
      const event: PierEvent = {
        ...body,
        cursor: Number(result.lastInsertRowid),
        sessionId,
        agent,
        observedAt: at,
      };
      this.enqueueNotification({ cwd: '', event });
      return event;
    });
  }
  publishPluginEvent(pluginId: string, input: PluginEventPublishInput): PierEvent {
    return this.insertBusEvent(
      input.sessionId?.trim() ?? '',
      pluginId,
      buildPluginEventBody(pluginId, input),
    );
  }
  publishCoreEvent(input: CoreBusEventPublishInput): PierEvent {
    return this.insertBusEvent(
      input.sessionId?.trim() ?? '',
      input.agent?.trim() || 'core',
      buildCoreBusEventBody(input),
    );
  }
  private emit(
    session: Pick<Session, 'id' | 'agent' | 'cwd'>,
    event: EventEmission,
    source: 'snapshot' | 'native' = 'snapshot',
    ignoreDuplicate = false,
  ) {
    this.publicationGate?.assert(session.id);
    if (this.publicationPolicy && !this.publicationPolicy(session.id, session.cwd)) return;
    const at = new Date().toISOString();
    const payload = { ...event, source };
    const result = this.db
      .prepare(
        ignoreDuplicate
          ? 'INSERT INTO events(session,agent,cwd,at,payload) VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING'
          : 'INSERT INTO events(session,agent,cwd,at,payload) VALUES (?,?,?,?,?)',
      )
      .run(session.id, session.agent, session.cwd, at, JSON.stringify(payload));
    if (ignoreDuplicate && !result.changes) return;
    this.enqueueNotification({
      cwd: session.cwd,
      event: {
        ...payload,
        cursor: Number(result.lastInsertRowid),
        sessionId: session.id,
        agent: session.agent,
        observedAt: at,
      } as PierEvent,
    });
  }
  queueNative(id: string, fact: NativeTransition) {
    this.observations.queueNative(id, fact);
  }
  queueHistory(id: string, turnId: string) {
    const mergedReasonSql = mergePendingReasonSql('pending_reason', "'explicit_mutation'");
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO history_work SELECT id,?,1 FROM observed WHERE id=?
           ON CONFLICT(session,turn_id) DO UPDATE SET revision=revision+1`,
        )
        .run(turnId, id);
      this.db
        .prepare(
          `UPDATE observed
              SET pending_reason = ${mergedReasonSql},
                  pending_generation = pending_generation + 1,
                  pending_updated_at = ?
            WHERE id = ?`,
        )
        .run(Date.now(), id);
    });
  }
  historyWork(id: string): ObservationWork {
    return readSqliteHistoryWork(this.db, id, normalizePendingReason);
  }
  /** An observed source change invalidates a snapshot immediately, even during a catalog scan. */
  publishHints(hints: ReadonlyMap<string, 'session' | 'messages'>) {
    this.transaction(() => {
      this.publicationGate?.assert();
      publishSqliteHintsInTx(
        this.db,
        hints,
        (id, cwd) => !this.publicationPolicy || this.publicationPolicy(id, cwd),
        (row) => this.enqueueNotification(row),
      );
    });
  }
  deviceCatalog(
    deviceId: string,
    previous: Session[],
    current: Session[],
    sync: DeviceCatalogSync = {},
  ) {
    this.transaction(() =>
      reconcileSqliteDeviceCatalogInTx(
        this.db,
        (session, event) => this.emit(session, event),
        () => this.bumpDirectory(),
        deviceId,
        previous,
        current,
        sync,
      ),
    );
  }
  removeDevice(deviceId: string, sessions: Session[], ownerId?: string) {
    this.transaction(() => {
      purgeSqliteDeviceData(
        this.db,
        this.markBaselines,
        deviceId,
        sessions,
        (session, event, source, ignoreDuplicate) =>
          this.emit(session, event, source, ignoreDuplicate),
        (changes) => {
          const rev = this.bumpDirectory();
          recordSqliteCatalogChanges(this.db, rev, changes ?? []);
          return rev;
        },
        ownerId,
      );
    });
  }
  publishNative() {
    this.observations.publishNative((row) => this.enqueueNotification(row));
  }
  catalog(
    list: SessionList,
    visible: (id: string, cwd: string) => boolean,
    agents: Agent[],
    scan?: CatalogScanOptions,
  ) {
    this.observations.catalog(list, visible, agents, scan);
  }
  upsertCatalogSession(session: Session) {
    this.observations.upsertCatalogSession(session);
  }
  known(id: string) {
    return this.observations.known(id);
  }
  pending() {
    return this.observations.pending();
  }
  pendingPage(request: PendingPageRequest): PendingSessionEntry[] {
    return this.observations.pendingPage(request);
  }
  pendingSummary(): PendingTierSummary {
    return this.observations.pendingSummary();
  }
  pendingBackgroundSources(): string[] {
    return this.observations.pendingBackgroundSources();
  }
  detail(detail: Detail, history?: HistoryObservation, work?: ObservationWork) {
    this.observations.detail(detail, history, work);
  }
  bounds() {
    return readSqliteEventBounds(this.db);
  }
  replay(after: number, sessionId?: string) {
    return this.transaction(() => {
      const { first, last } = this.bounds();
      const reset = after < first - 1 || after > last ? last : undefined;
      return { head: last, reset, rows: reset === undefined ? this.page(after, sessionId) : [] };
    }, false);
  }
  page(after: number, sessionId?: string) {
    return readSqliteEventPage(this.db, after, sessionId);
  }
  lastCompletedTimestamps(): Map<string, string> {
    return readSqliteLastCompletedTimestamps(this.db);
  }
  completedTurnsSince(sinceIso: string, maxRows = 50_000): Array<{ session: string; at: string }> {
    return readSqliteCompletedTurnsSince(this.db, sinceIso, maxRows);
  }
  async withCollectorLock<T>(
    fn: () => Promise<T>,
  ): Promise<{ acquired: true; value: T } | { acquired: false }> {
    try {
      this.collectorLock.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (error instanceof Error && 'errcode' in error && error.errcode === 5) {
        return { acquired: false };
      }
      throw error;
    }
    try {
      const value = await fn();
      return { acquired: true, value };
    } finally {
      this.collectorLock.exec('ROLLBACK');
    }
  }
  ping(): boolean {
    if (this.closed) return false;
    try {
      return Boolean(this.db.prepare('SELECT 1 AS ok').get());
    } catch (error) {
      this.listenerErrors.record(error, { channel: 'ping' });
      return false;
    }
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    unregisterSqliteWave8Bridge(this.epoch, this.wave8Bridge);
    this.observations.close();
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch (error) {
      console.warn(
        'pier.events.wal_checkpoint_failed',
        error instanceof Error ? error.name : 'unknown',
      );
    }
    this.collectorLock.close();
    this.db.close();
  }
}
