import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  Activity,
  Agent,
  Detail,
  EventKind,
  HistoryObservation,
  NativeLiveText,
  NativeStreamUpdate,
  NativeTransition,
  ObservedTurn,
  PierEvent,
  Session,
  SessionList,
} from '@ai-pier/core';
import { SessionOwnershipPublicationGate } from './session-ownership-publication.ts';
import {
  buildPluginEventBody,
  classifyDeviceCatalogSessionEvent,
  type EventEmission,
} from './storage/event-logic.ts';
import type {
  CatalogScanOptions,
  DeviceCatalogSync,
  EventSessionScope as Scope,
  EventStoreListener,
  ObservationWork,
  StoredEventRow,
} from './storage/event-types.ts';
import type { SqliteEventContext } from './storage/sqlite-event-context.ts';
import { SqliteEventLive } from './storage/sqlite-event-live.ts';
import {
  advanceSqliteCatalogLogFloor,
  recordSqliteCatalogChanges,
} from './storage/sqlite-catalog-changelog.ts';
import type { PendingCatalogChange } from './storage/catalog-change-log.ts';
import { SqliteEventObservations } from './storage/sqlite-event-observations.ts';
import { purgeSqliteDeviceData } from './storage/sqlite-event-upsert.ts';
import { initializeEventSchema } from './storage/sqlite-event-schema.ts';
import { MarkBaselineCache } from './mark-baseline-cache.ts';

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
  private readonly markBaselines = new MarkBaselineCache();
  private readonly live: SqliteEventLive;
  private readonly observations: SqliteEventObservations;
  private pendingNotifications: StoredEventRow[] | null = null;
  private pendingDirectoryRevision: number | undefined;
  private streamsStopped = false;
  stopStreams() {
    this.streamsStopped = true;
  }
  private closed = false;
  readonly collectorLock: DatabaseSync;
  readonly epoch: string;
  constructor(dir: string) {
    this.db = new DatabaseSync(join(dir, 'events.sqlite'));
    this.collectorLock = new DatabaseSync(join(dir, 'observer-lock.sqlite'));
    initializeEventSchema(this.db);
    this.db.prepare('INSERT OR IGNORE INTO event_settings VALUES(?,?)').run('epoch', randomUUID());
    this.epoch = String(
      this.db.prepare('SELECT value FROM event_settings WHERE key=?').get('epoch')!.value,
    );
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
  }
  maintainMarks() {
    return this.observations.maintainMarks();
  }
  private deviceCursor(device: string, epoch: string) {
    return Number(
      this.db
        .prepare('SELECT cursor FROM remote_cursors WHERE device=? AND epoch=?')
        .get(device, epoch)?.cursor ?? 0,
    );
  }
  private saveDeviceCursor(device: string, epoch: string, cursor: number) {
    this.db
      .prepare(
        `INSERT INTO remote_cursors VALUES(?,?,?)
      ON CONFLICT(device,epoch) DO UPDATE SET cursor=excluded.cursor`,
      )
      .run(device, epoch, cursor);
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
      } catch {
        /* Isolate listener failures from durable directory updates. */
      }
    }
  }
  private notify(rows: readonly StoredEventRow[]) {
    if (!rows.length || !this.listeners.size) return;
    for (const row of rows) {
      for (const listener of [...this.listeners]) {
        try {
          listener(row);
        } catch {
          /* Isolate listener failures from durable event persistence. */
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
    return this.transaction(() => {
      let cursor = this.deviceCursor(device, epoch);
      const insert = this.db.prepare(
        'INSERT OR IGNORE INTO events(session,agent,cwd,at,payload) VALUES(?,?,?,?,?)',
      );
      for (const { cwd, event } of rows) {
        if (event.cursor <= cursor) continue;
        const { cursor: sourceCursor, sessionId, agent, observedAt, ...rest } = event;
        const resolvedOwnerId = ownerId ?? rest.ownerId;
        const payload = resolvedOwnerId ? { ...rest, ownerId: resolvedOwnerId } : rest;
        const fullSessionId = 'device.' + device + '.' + sessionId;
        const result = insert.run(fullSessionId, agent, cwd, observedAt, JSON.stringify(payload));
        if (Number(result.changes) > 0) {
          this.enqueueNotification({
            cwd,
            event: {
              ...payload,
              cursor: Number(result.lastInsertRowid),
              sessionId: fullSessionId,
              agent,
              observedAt,
            } as PierEvent,
          });
        }
        cursor = sourceCursor;
      }
      this.saveDeviceCursor(device, epoch, cursor);
      return cursor;
    });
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
  catalogChangesSince(sinceRevision: number, limit?: number) {
    return this.observations.catalogChangesSince(sinceRevision, limit);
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
      // Write-through mark updates may have mutated in-memory baselines; the
      // rollback undoes their rows, so drop baselines and reload from disk.
      this.markBaselines.clear();
      this.db.exec('ROLLBACK');
      throw err;
    } finally {
      this.publicationGate?.reset();
    }
  }
  alignSourceAgents(sources: ReadonlyArray<{ prefix: string; agent: Agent }>) {
    return this.transaction(() => {
      const catalog = this.db.prepare('UPDATE observed SET agent=? WHERE id GLOB ? AND agent<>?');
      const replay = this.db.prepare('UPDATE events SET agent=? WHERE session GLOB ? AND agent<>?');
      const summaries = this.db
        .prepare(`UPDATE local_catalog SET payload=json_set(payload,'$.agent',?)
        WHERE id GLOB ? AND json_extract(payload,'$.agent')<>?`);
      let changed = 0;
      for (const { prefix, agent } of sources) {
        const pattern = prefix + '.*';
        changed += Number(catalog.run(agent, pattern, agent).changes);
        changed += Number(replay.run(agent, pattern, agent).changes);
        if (summaries.run(agent, pattern, agent).changes) this.observations.bumpCatalog();
      }
      return changed;
    });
  }
  publishPluginEvent(
    pluginId: string,
    input: {
      type: string;
      resourceId?: string;
      sessionId?: string;
      ownerId?: string;
      payload?: Record<string, unknown>;
    },
  ): PierEvent {
    const body = buildPluginEventBody(pluginId, input);
    return this.transaction(() => {
      const at = new Date().toISOString();
      const sessionId = input.sessionId?.trim() ?? '';
      const result = this.db
        .prepare('INSERT INTO events(session,agent,cwd,at,payload) VALUES (?,?,?,?,?)')
        .run(sessionId, pluginId, '', at, JSON.stringify(body));
      const event: PierEvent = {
        ...body,
        cursor: Number(result.lastInsertRowid),
        sessionId,
        agent: pluginId,
        observedAt: at,
      };
      this.enqueueNotification({ cwd: '', event });
      return event;
    });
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
    this.db
      .prepare(
        `INSERT INTO history_work SELECT id,?,1 FROM observed WHERE id=?
      ON CONFLICT(session,turn_id) DO UPDATE SET revision=revision+1`,
      )
      .run(turnId, id);
  }
  historyWork(id: string): ObservationWork {
    const checkpoint = this.db
      .prepare('SELECT turns FROM history_checkpoints WHERE session=?')
      .get(id);
    const pending = this.db
      .prepare('SELECT turn_id AS turnId,revision FROM history_work WHERE session=?')
      .all(id) as ObservationWork['pending'];
    return {
      checkpoint: checkpoint ? (JSON.parse(String(checkpoint.turns)) as ObservedTurn[]) : undefined,
      changedTurns: pending.map(({ turnId }) => turnId).filter(Boolean),
      rewritten: pending.some(({ turnId }) => !turnId),
      pending,
    };
  }
  /** An observed source change invalidates a snapshot immediately, even during a catalog scan. */
  publishHints(hints: ReadonlyMap<string, 'session' | 'messages'>) {
    this.transaction(() => {
      this.publicationGate?.assert();
      const find = this.db.prepare('SELECT id,cwd,agent FROM observed WHERE id=?');
      const insert = this.db.prepare(
        'INSERT INTO events(session,agent,cwd,at,payload) VALUES(?,?,?,?,?)',
      );
      for (const [id, scope] of hints) {
        const session = find.get(id);
        if (
          !session ||
          (this.publicationPolicy && !this.publicationPolicy(id, String(session.cwd)))
        )
          continue;
        const at = new Date().toISOString();
        const payload = {
          type: (scope === 'session' ? 'session.updated' : 'transcript.changed') as EventKind,
          source: 'native' as const,
        };
        const result = insert.run(id, session.agent, session.cwd, at, JSON.stringify(payload));
        this.enqueueNotification({
          cwd: String(session.cwd),
          event: {
            ...payload,
            cursor: Number(result.lastInsertRowid),
            sessionId: id,
            agent: session.agent as Agent,
            observedAt: at,
          } as PierEvent,
        });
      }
    });
  }
  deviceCatalog(
    deviceId: string,
    previous: Session[],
    current: Session[],
    sync: DeviceCatalogSync = {},
  ) {
    this.transaction(() => {
      const { baseline } = sync;
      const expiredReplay =
        !!baseline && baseline.cursor > this.deviceCursor(deviceId, baseline.epoch);
      // A gap invalidates open transcripts even when every session summary is identical.
      // The replay checkpoint and those invalidations must survive together.
      if (expiredReplay) this.saveDeviceCursor(deviceId, baseline.epoch, baseline.cursor);
      const force = Boolean(sync.force || expiredReplay);
      const directoryChanged = Boolean(sync.directoryChanged);
      const old = new Map(previous.map((session) => [session.id, session]));
      let changed = force || directoryChanged;
      const ownerField = sync.ownerId ? { ownerId: sync.ownerId } : {};
      const pendingChanges: PendingCatalogChange[] = [];
      for (const session of current) {
        const prior = old.get(session.id);
        old.delete(session.id);
        const eventType = classifyDeviceCatalogSessionEvent(prior, session, {
          force,
          directoryChanged,
        });
        if (eventType) {
          changed = true;
          const { device: _strippedDevice, ...localFields } = session;
          const remoteSession = { ...localFields, id: `device.${deviceId}.${session.id}` };
          this.emit(remoteSession, { type: eventType, ...ownerField });
          pendingChanges.push({
            op: 'upsert',
            sessionId: remoteSession.id,
            cwd: remoteSession.cwd,
            session: remoteSession,
          });
        }
      }
      for (const session of old.values()) {
        const remoteId = `device.${deviceId}.${session.id}`;
        this.emit({ ...session, id: remoteId }, { type: 'session.removed', ...ownerField });
        pendingChanges.push({ op: 'remove', sessionId: remoteId, cwd: session.cwd });
      }
      if (changed || old.size) {
        const rev = this.bumpDirectory();
        if (directoryChanged || force) advanceSqliteCatalogLogFloor(this.db, rev);
        else recordSqliteCatalogChanges(this.db, rev, pendingChanges);
      }
    });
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
  detail(detail: Detail, history?: HistoryObservation, work?: ObservationWork) {
    this.observations.detail(detail, history, work);
  }
  bounds() {
    const row = this.db
      .prepare(
        "SELECT (SELECT min(id) FROM events) AS first,(SELECT seq FROM sqlite_sequence WHERE name='events') AS last",
      )
      .get()!;
    const last = Number(row.last ?? 0);
    return { first: Number(row.first ?? (last ? last + 1 : 0)), last };
  }
  replay(after: number, sessionId?: string) {
    return this.transaction(() => {
      const { first, last } = this.bounds();
      const reset = after < first - 1 || after > last ? last : undefined;
      return { head: last, reset, rows: reset === undefined ? this.page(after, sessionId) : [] };
    }, false);
  }
  page(after: number, sessionId?: string) {
    const sql =
      'SELECT id,session,agent,cwd,at,payload FROM events WHERE id>?' +
      (sessionId ? ' AND session=?' : '') +
      ' ORDER BY id LIMIT 128';
    return this.db
      .prepare(sql)
      .all(after, ...(sessionId ? [sessionId] : []))
      .map((row) => ({
        cwd: String(row.cwd),
        event: {
          ...JSON.parse(String(row.payload)),
          cursor: Number(row.id),
          sessionId: String(row.session),
          agent: row.agent,
          observedAt: String(row.at),
        } as PierEvent,
      }));
  }
  lastCompletedTimestamps(): Map<string, string> {
    const rows = this.db
      .prepare(
        `SELECT session, MAX(at) AS last_at
         FROM events
         WHERE json_extract(payload, '$.type') = 'turn.completed' AND session != ''
         GROUP BY session`,
      )
      .all() as Array<{ session?: string; last_at?: string }>;
    const map = new Map<string, string>();
    for (const row of rows) {
      if (row.session && row.last_at) map.set(String(row.session), String(row.last_at));
    }
    return map;
  }
  completedTurnsSince(sinceIso: string, maxRows = 50_000): Array<{ session: string; at: string }> {
    const limit = Math.max(1, Math.min(50_000, Math.trunc(maxRows)));
    const rows = this.db
      .prepare(
        `SELECT session, at
         FROM events
         WHERE json_extract(payload, '$.type') = 'turn.completed' AND session != '' AND at >= ?
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(sinceIso, limit) as Array<{ session?: string; at?: string }>;
    const result: Array<{ session: string; at: string }> = [];
    for (const row of rows) {
      if (row.session && row.at) result.push({ session: String(row.session), at: String(row.at) });
    }
    return result;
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
    } catch {
      return false;
    }
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.observations.close();
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // Best-effort WAL checkpoint during shutdown.
    }
    this.collectorLock.close();
    this.db.close();
  }
}
