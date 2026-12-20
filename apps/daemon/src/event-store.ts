import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { SessionOwnershipPublicationGate } from './session-ownership-publication.ts';
import type {
  CatalogScan,
  Activity,
  Agent,
  Detail,
  PierEvent,
  EventKind,
  HistoryObservation,
  HistoryObservationRequest,
  Message,
  LiveConversation,
  NativeLiveText,
  NativeTransition,
  NativeStreamUpdate,
  ObservedTurn,
  Session,
  SessionList,
} from '@ai-pier/core';
import { normalizeSourceIssueSeverity, waitingSignature } from '@ai-pier/core';
import { canonicalMessage, projectLiveTranscript } from '@ai-pier/core/live';
import {
  buildLiveRows,
  buildPluginEventBody,
  detailCapabilitiesHash,
  evaluateNativeTextUpdate,
  isWorkingActivityState,
  sessionSummaryHash,
  TOOL_STATUS_EVENTS,
  validateHistoryCoverage,
} from './storage/event-logic.ts';
import {
  digestMessage,
  MARK_MAINTENANCE_INTERVAL_MS,
  MarkBaselineCache,
  markInHistoryScope,
  pruneMarksChunked,
} from './mark-baseline-cache.ts';
import type { MarkPruneResult, StoredMarkRow } from './mark-baseline-cache.ts';

type StoredSession = {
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
};
type Emission = Omit<PierEvent, 'cursor' | 'observedAt' | 'sessionId' | 'agent' | 'source'>;
type Scope = Pick<Session, 'id' | 'agent' | 'cwd'>;
type LiveItem = {
  turn: string;
  item: string;
  observer: string;
  input_id: string | null;
  from_start: number;
  text: string;
  at: string;
  phase: Message['phase'] | null;
};
type ObservationWork = HistoryObservationRequest & {
  pending: { turnId: string; revision: number }[];
};
export type DeviceCatalogSync = { force?: boolean; baseline?: { epoch: string; cursor: number } };
export interface StoredEventRow {
  cwd: string;
  event: PierEvent;
}
export type EventStoreListener = (row: StoredEventRow) => void;
const summaryHash = sessionSummaryHash;
const working = isWorkingActivityState;
const toolEvent = TOOL_STATUS_EVENTS;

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
  // Hot catalog statements are compiled once and reused across the 4s scans and detail writes;
  // preparing them per session (500 rows x 2 statements) dominated steady-state catalog CPU.
  private catalogPayloadStmt?: StatementSync;
  private observedUpsertStmt?: StatementSync;
  private pendingNotifications: StoredEventRow[] | null = null;
  private pendingDirectoryRevision: number | undefined;
  private streamsStopped = false;
  stopStreams() {
    this.streamsStopped = true;
  }
  private closed = false;
  private maintainingMarks = false;
  private markMaintenanceTimer?: ReturnType<typeof setInterval>;
  private markInitialPruneTimer?: ReturnType<typeof setTimeout>;
  readonly collectorLock: DatabaseSync;
  readonly epoch: string;
  constructor(dir: string) {
    this.db = new DatabaseSync(join(dir, 'events.sqlite'));
    this.collectorLock = new DatabaseSync(join(dir, 'observer-lock.sqlite'));
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS sources (agent TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS observed (id TEXT PRIMARY KEY, cwd TEXT, agent TEXT, summary TEXT,
        state TEXT, wait_signature TEXT, seen INTEGER DEFAULT 0, pending INTEGER DEFAULT 0, fresh INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS capabilities (session TEXT PRIMARY KEY, digest TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS marks (session TEXT, id TEXT, digest TEXT, status TEXT, turn_id TEXT, PRIMARY KEY(session,id));
      CREATE TABLE IF NOT EXISTS history_checkpoints (session TEXT PRIMARY KEY, turns TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS history_work (session TEXT NOT NULL, turn_id TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(session,turn_id));
      CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, session TEXT, agent TEXT, cwd TEXT, at TEXT, payload TEXT);
      CREATE TABLE IF NOT EXISTS native_queue (key TEXT PRIMARY KEY, session TEXT, at TEXT, payload TEXT);
      CREATE TABLE IF NOT EXISTS event_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS local_catalog (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS remote_cursors (device TEXT NOT NULL, epoch TEXT NOT NULL, cursor INTEGER NOT NULL, PRIMARY KEY(device,epoch));
      CREATE TABLE IF NOT EXISTS live_messages (session TEXT NOT NULL, request TEXT NOT NULL, message TEXT NOT NULL, source TEXT, text TEXT NOT NULL, at TEXT NOT NULL, interrupted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(session,request,message));
      CREATE TABLE IF NOT EXISTS live_items (session TEXT NOT NULL, turn TEXT NOT NULL, item TEXT NOT NULL, observer TEXT NOT NULL,
        from_start INTEGER NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL, phase TEXT, PRIMARY KEY(session,turn,item));
      CREATE TABLE IF NOT EXISTS live_versions (session TEXT PRIMARY KEY, sequence INTEGER NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS native_lifecycle_unique ON events(session,json_extract(payload,'$.type'),json_extract(payload,'$.turnId'),ifnull(json_extract(payload,'$.itemId'),''))
        WHERE json_extract(payload,'$.source')='native' AND json_extract(payload,'$.type') IN
        ('turn.started','turn.completed','turn.failed','turn.interrupted','item.started','item.completed');
      DROP INDEX IF EXISTS native_transitions;
      CREATE INDEX IF NOT EXISTS session_events ON events(session,id);`);
    this.transaction(() => {
      if (
        !this.db
          .prepare("SELECT 1 FROM pragma_table_info('live_items') WHERE name='input_id'")
          .get()
      )
        this.db.exec('ALTER TABLE live_items ADD COLUMN input_id TEXT');
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('marks') WHERE name='turn_id'").get())
        this.db.exec('ALTER TABLE marks ADD COLUMN turn_id TEXT');
      if (
        !this.db
          .prepare("SELECT 1 FROM pragma_table_info('observed') WHERE name='wait_signature'")
          .get()
      )
        this.db.exec('ALTER TABLE observed ADD COLUMN wait_signature TEXT');
      if (
        !this.db
          .prepare("SELECT 1 FROM pragma_table_info('observed') WHERE name='marks_resync'")
          .get()
      )
        this.db.exec('ALTER TABLE observed ADD COLUMN marks_resync INTEGER NOT NULL DEFAULT 0');
    });
    this.db.prepare('INSERT OR IGNORE INTO event_settings VALUES(?,?)').run('epoch', randomUUID());
    this.epoch = String(
      this.db.prepare('SELECT value FROM event_settings WHERE key=?').get('epoch')!.value,
    );
    // Reap stale mark baselines shortly after startup (so a long-lived library
    // converges once) and then on a fixed cadence. Both timers are unref'd so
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
      return result;
    } catch (error) {
      console.warn('pier.marks.prune.failed', error instanceof Error ? error.name : 'unknown');
      return undefined;
    } finally {
      this.maintainingMarks = false;
    }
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
  appendDeviceEvents(device: string, epoch: string, rows: { cwd: string; event: PierEvent }[]) {
    return this.transaction(() => {
      let cursor = this.deviceCursor(device, epoch);
      const insert = this.db.prepare(
        'INSERT OR IGNORE INTO events(session,agent,cwd,at,payload) VALUES(?,?,?,?,?)',
      );
      for (const { cwd, event } of rows) {
        if (event.cursor <= cursor) continue;
        const { cursor: sourceCursor, sessionId, agent, observedAt, ...payload } = event;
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
    return this.writeStream(session, request, update, { epoch, seq });
  }
  stream(session: Scope, request: string, update: NativeStreamUpdate) {
    this.writeStream(session, request, update);
  }
  /** Commit the cursor and the corresponding projection before delivering notifications. */
  private writeStream(
    session: Scope,
    request: string,
    update: NativeStreamUpdate,
    cursor?: { epoch: string; seq: number },
  ) {
    if (this.streamsStopped || this.closed || !this.db.isOpen) return false;
    return this.transaction(() => {
      this.publicationGate?.assert(session.id);
      if (cursor && !this.advanceBrokerCursor(cursor.epoch, cursor.seq)) return false;
      if (update.type === 'interrupted' || update.type === 'turnFailed') {
        const stopped = this.db
          .prepare(
            'UPDATE live_messages SET interrupted=1 WHERE session=? AND request=? AND interrupted=0 AND source IS NULL',
          )
          .run(session.id, request);
        if (stopped.changes) this.advanceLive(session.id);
        if (update.type === 'turnFailed') {
          this.emit(session, { type: 'turn.failed', turnId: update.turnId }, 'native', true);
        } else {
          this.emit(session, { type: 'message.failed' });
        }
        return true;
      }
      if (update.type === 'start') {
        this.db
          .prepare('INSERT INTO live_messages(session,request,message,text,at) VALUES(?,?,?,?,?)')
          .run(
            session.id,
            request,
            update.messageId,
            (update.text ?? '').slice(0, 4000000),
            new Date().toISOString(),
          );
      } else if (update.type === 'delta') {
        const changed = this.db
          .prepare(
            'UPDATE live_messages SET text=text || ? WHERE session=? AND request=? AND message=? AND source IS NULL AND length(text)+length(?)<=4000000',
          )
          .run(update.text, session.id, request, update.messageId, update.text);
        if (!changed.changes) {
          const open = this.db
            .prepare(
              'SELECT 1 FROM live_messages WHERE session=? AND request=? AND message=? AND source IS NULL',
            )
            .get(session.id, request, update.messageId);
          if (open) return true;
          throw new Error('Stream delta has no open message');
        }
      } else {
        const changed = this.db
          .prepare(
            'UPDATE live_messages SET source=? WHERE session=? AND request=? AND message=? AND source IS NULL',
          )
          .run(update.sourceMessageId, session.id, request, update.messageId);
        if (!changed.changes) throw new Error('Stream completion has no open message');
      }
      this.advanceLive(session.id);
      this.emit(
        session,
        {
          type:
            update.type === 'complete'
              ? 'message.completed'
              : update.type === 'start'
                ? 'message.started'
                : 'message.delta',
          messageId: update.messageId,
        },
        'native',
      );
      return true;
    });
  }
  trackedScope(id: string): Scope | undefined {
    return this.db.prepare('SELECT id,cwd,agent FROM observed WHERE id=?').get(id) as
      | Scope
      | undefined;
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
  directoryRevision() {
    return this.settingNumber('directory_revision');
  }
  private settingNumber(key: string) {
    return Number(
      this.db.prepare('SELECT value FROM event_settings WHERE key=?').get(key)?.value ?? 0,
    );
  }
  /** One SQLite snapshot of the local summaries and their source health. */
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
  private saveSummary(session: Session) {
    this.publicationGate?.assert(session.id);
    if (this.publicationPolicy && !this.publicationPolicy(session.id, session.cwd)) return 0;
    const stmt =
      this.catalogPayloadStmt ??
      (this.catalogPayloadStmt = this.db.prepare(
        `INSERT INTO local_catalog VALUES(?,?)
      ON CONFLICT(id) DO UPDATE SET payload=excluded.payload WHERE payload<>excluded.payload`,
      ));
    return stmt.run(session.id, JSON.stringify(session)).changes;
  }
  private bumpCatalog() {
    this.db.exec(`INSERT INTO event_settings VALUES('catalog_revision','1')
      ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1`);
    this.bumpDirectory();
  }
  notifyDirectoryChange(): number {
    return this.bumpDirectory();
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
    this.transaction(() => {
      this.publicationGate?.assert(session.id);
      if (this.publicationPolicy && !this.publicationPolicy(session.id, session.cwd)) return;
      const { turnId, itemId, observerId, fromStart, phase } = sample;
      const args = [session.id, turnId, itemId] as const;
      const previous = this.db
        .prepare('SELECT * FROM live_items WHERE session=? AND turn=? AND item=?')
        .get(...args) as LiveItem | undefined;
      const text = evaluateNativeTextUpdate(
        previous
          ? {
              turn: previous.turn,
              item: previous.item,
              observer: previous.observer,
              inputId: previous.input_id ?? undefined,
              fromStart: Boolean(previous.from_start),
              text: previous.text,
              at: previous.at,
              phase: previous.phase,
            }
          : undefined,
        sample,
      );
      if (text === undefined) return;
      this.db
        .prepare(
          `INSERT INTO live_items(session,turn,item,observer,from_start,text,at,phase,input_id) VALUES(?,?,?,?,?,?,?,?,?)
        ON CONFLICT(session,turn,item) DO UPDATE SET observer=excluded.observer, from_start=excluded.from_start,
          text=excluded.text, input_id=COALESCE(excluded.input_id,live_items.input_id), phase=COALESCE(excluded.phase,live_items.phase)`,
        )
        .run(
          ...args,
          observerId,
          +fromStart,
          text,
          previous?.at ?? new Date().toISOString(),
          phase ?? null,
          sample.inputId ?? null,
        );
      this.advanceLive(session.id);
      this.emit(
        session,
        {
          type: 'message.delta',
          turnId,
          itemId,
          messageId: `live:${turnId}:${itemId}`,
          ...(sample.inputId && !previous?.input_id && { inputId: sample.inputId }),
        },
        'native',
      );
    });
  }
  private advanceLive(id: string) {
    this.db
      .prepare(
        `INSERT INTO live_versions VALUES(?,1)
      ON CONFLICT(session) DO UPDATE SET sequence=sequence+1`,
      )
      .run(id);
  }
  private liveRows(id: string) {
    return this.transaction(() => {
      const sequence = Number(
        this.db.prepare('SELECT sequence FROM live_versions WHERE session=?').get(id)?.sequence ??
          0,
      );
      const items = this.db
        .prepare('SELECT * FROM live_items WHERE session=? ORDER BY rowid')
        .all(id) as unknown as LiveItem[];
      const submissions = this.db
        .prepare(
          'SELECT request,message,source,text,at,interrupted FROM live_messages WHERE session=? ORDER BY rowid',
        )
        .all(id) as unknown as {
        request: string;
        interrupted: number;
        message: string;
        source: string | null;
        text: string;
        at: string;
      }[];
      const messages = buildLiveRows(
        items.map((row) => ({
          ...row,
          inputId: row.input_id ?? undefined,
          fromStart: Boolean(row.from_start),
        })),
        submissions,
      );
      return { sessionId: id, version: { epoch: this.epoch, sequence }, messages };
    }, false);
  }
  readLive(id: string): LiveConversation {
    const snapshot = this.liveRows(id);
    return {
      ...snapshot,
      messages: snapshot.messages.filter(({ text }) => text).map(({ item, ...message }) => message),
    };
  }
  /** Sample live state before starting the native read. A slow read cannot claim a later live revision. */
  async read(id: string, load: () => Promise<Detail>): Promise<Detail> {
    const live = this.liveRows(id);
    return this.overlay(await load(), live);
  }
  overlay(detail: Detail, live = this.liveRows(detail.session.id)): Detail {
    // The source device has already projected and versioned its own transcript.
    if (detail.session.device) return detail;
    const reconciled = live.messages.filter((row) => canonicalMessage(detail.messages, row));
    if (reconciled.length)
      this.transaction(() => {
        let removed = 0;
        const removeItem = this.db.prepare(
          'DELETE FROM live_items WHERE session=? AND turn=? AND item=?',
        );
        const removeSubmission = this.db.prepare(
          'DELETE FROM live_messages WHERE session=? AND request=? AND message=? AND source=?',
        );
        for (const row of reconciled) {
          const result =
            row.anchor === 'turn'
              ? removeItem.run(detail.session.id, row.turnId, row.item)
              : removeSubmission.run(detail.session.id, row.turnId, row.item, row.sourceMessageId!);
          removed += Number(result.changes);
        }
        if (removed) this.advanceLive(detail.session.id);
      });
    return {
      ...detail,
      liveVersion: live.version,
      ...projectLiveTranscript(
        detail,
        live.messages.map(({ item, ...message }) => message),
      ),
    };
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
        if (summaries.run(agent, pattern, agent).changes) this.bumpCatalog();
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
    event: Emission,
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
    const key = JSON.stringify([id, fact.type, fact.turnId, fact.itemId]);
    this.db
      .prepare('INSERT OR IGNORE INTO native_queue VALUES(?,?,?,?)')
      .run(key, id, new Date().toISOString(), JSON.stringify({ ...fact, source: 'native' }));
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
      const force = sync.force || expiredReplay;
      const old = new Map(previous.map((session) => [session.id, session]));
      let changed = force;
      for (const session of current) {
        const prior = old.get(session.id);
        old.delete(session.id);
        if (!prior || force || JSON.stringify(prior) !== JSON.stringify(session)) {
          changed = true;
          this.emit(
            { ...session, id: `device.${deviceId}.${session.id}` },
            { type: prior ? 'session.updated' : 'session.discovered' },
          );
        }
      }
      for (const session of old.values())
        this.emit(
          { ...session, id: `device.${deviceId}.${session.id}` },
          { type: 'session.removed' },
        );
      if (changed || old.size) this.bumpDirectory();
    });
  }
  removeDevice(deviceId: string, sessions: Session[]) {
    const prefix = 'device.' + deviceId + '.';
    this.transaction(() => {
      // Remote device sessions are never written to `observed`, so the previous
      // observed-driven cleanup missed every remote table. Sweep each session-keyed
      // table directly by the stable device prefix.
      this.markBaselines.deletePrefix(prefix);
      const deleteBySessionPrefix = (table: string) =>
        this.db
          .prepare(`DELETE FROM ${table} WHERE substr(session,1,?)=?`)
          .run(prefix.length, prefix);
      for (const table of [
        'events',
        'marks',
        'history_checkpoints',
        'history_work',
        'capabilities',
        'live_items',
        'live_messages',
        'live_versions',
        'native_queue',
      ]) {
        deleteBySessionPrefix(table);
      }
      this.db.prepare('DELETE FROM observed WHERE substr(id,1,?)=?').run(prefix.length, prefix);
      this.db
        .prepare('DELETE FROM local_catalog WHERE substr(id,1,?)=?')
        .run(prefix.length, prefix);
      this.db.prepare('DELETE FROM remote_cursors WHERE device=?').run(deviceId);
      for (const session of sessions)
        this.emit({ ...session, id: prefix + session.id }, { type: 'session.removed' });
      this.bumpDirectory();
    });
  }
  publishNative() {
    // Two daemon readers can hear the same native frame. Only the owning session scope
    // can publish it, and its native turn/item identity deduplicates the transition.
    this.transaction(() => {
      this.publicationGate?.assert();
      const queued = this.db
        .prepare(
          `SELECT q.session,s.agent,s.cwd,q.at,q.payload
        FROM native_queue q JOIN observed s ON s.id=q.session ORDER BY q.rowid`,
        )
        .all();
      const insert = this.db.prepare(`INSERT OR IGNORE INTO events(session,agent,cwd,at,payload)
        VALUES(?,?,?,?,?) RETURNING id,session,agent,cwd,at,payload`);
      for (const queuedRow of queued) {
        if (
          this.publicationPolicy &&
          !this.publicationPolicy(String(queuedRow.session), String(queuedRow.cwd))
        )
          continue;
        const row = insert.get(
          queuedRow.session,
          queuedRow.agent,
          queuedRow.cwd,
          queuedRow.at,
          queuedRow.payload,
        );
        if (!row) continue;
        this.enqueueNotification({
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
      this.db.exec(`DELETE FROM native_queue WHERE session IN (SELECT id FROM observed)
          OR at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 hour');`);
    });
  }
  catalog(
    list: SessionList,
    visible: (id: string, cwd: string) => boolean,
    agents: Agent[],
    scan?: { mode: CatalogScan; request: number },
  ) {
    this.transaction(() => {
      this.publicationGate?.assert();
      let changed = Number(
        this.db
          .prepare(
            `INSERT INTO event_settings VALUES('catalog_issues',?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value<>excluded.value`,
          )
          .run(JSON.stringify(list.issues)).changes,
      );
      const previous = new Map(
        (
          this.db
            .prepare("SELECT * FROM observed WHERE id NOT LIKE 'device.%'")
            .all() as unknown as StoredSession[]
        ).map((s) => [s.id, s]),
      );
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
      for (const s of list.sessions) {
        if (!visible(s.id, s.cwd)) continue;
        changed += Number(this.saveSummary(s));
        const old = previous.get(s.id);
        previous.delete(s.id);
        const signature = summaryHash(s);
        const activity = s.activity;
        const waitSig = waitingSignature(activity.waiting);
        const fresh = !old && known.has(s.agent);
        this.announceSummary(s, old, signature, waitSig);
        const pending = !!(
          fresh ||
          working(activity.state) ||
          (old &&
            (old.summary !== signature ||
              old.state !== activity.state ||
              (old.wait_signature ?? '') !== waitSig))
        );
        const observedStmt =
          this.observedUpsertStmt ??
          (this.observedUpsertStmt = this.db.prepare(
            `INSERT INTO observed(id,cwd,agent,summary,state,wait_signature,pending,fresh) VALUES(?,?,?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET cwd=excluded.cwd,summary=excluded.summary,state=excluded.state,
          wait_signature=excluded.wait_signature,
          pending=max(observed.pending,excluded.pending)
          WHERE observed.cwd IS NOT excluded.cwd
             OR observed.summary IS NOT excluded.summary
             OR observed.state IS NOT excluded.state
             OR observed.wait_signature IS NOT excluded.wait_signature
             OR excluded.pending > observed.pending`,
          ));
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
      }
      for (const s of previous.values()) {
        if (!visible(s.id, s.cwd)) {
          changed += Number(
            this.db.prepare('DELETE FROM local_catalog WHERE id=?').run(s.id).changes,
          );
          for (const table of [
            'marks',
            'history_checkpoints',
            'history_work',
            'capabilities',
            'live_items',
            'live_messages',
            'live_versions',
            'native_queue',
          ])
            this.db.prepare(`DELETE FROM ${table} WHERE session=?`).run(s.id);
          this.markBaselines.delete(s.id);
          this.db.prepare('DELETE FROM observed WHERE id=?').run(s.id);
          continue;
        }
        if (!healthy.includes(s.agent)) continue;
        this.emit(s, { type: 'session.removed' });
        this.db.prepare('DELETE FROM marks WHERE session=?').run(s.id);
        this.markBaselines.delete(s.id);
        this.db.prepare('DELETE FROM history_checkpoints WHERE session=?').run(s.id);
        this.db.prepare('DELETE FROM history_work WHERE session=?').run(s.id);
        this.db.prepare('DELETE FROM capabilities WHERE session=?').run(s.id);
        this.db.prepare('DELETE FROM observed WHERE id=?').run(s.id);
        this.db.prepare('DELETE FROM live_items WHERE session=?').run(s.id);
        changed += Number(
          this.db.prepare('DELETE FROM local_catalog WHERE id=?').run(s.id).changes,
        );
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
      if (changed) this.bumpCatalog();
      this.db.prepare('DELETE FROM events WHERE id <= (SELECT max(id)-20000 FROM events)').run();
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
      this.emit(s, { type: 'session.discovered', activity });
      return;
    }
    const waitChanged = (old.wait_signature ?? '') !== waitSig;
    if (old.state !== activity.state || waitChanged)
      this.emit(s, {
        type: 'session.activity',
        activity,
        previousState: old.state as Activity['state'],
      });
    if (old.summary !== signature) this.emit(s, { type: 'session.updated' });
  }
  known(id: string) {
    return !!this.db.prepare('SELECT 1 FROM observed WHERE id=?').get(id);
  }
  pending(): string[] {
    return this.db
      .prepare(
        `SELECT id FROM observed WHERE pending=1
        UNION SELECT session FROM history_work JOIN observed ON session=id ORDER BY id`,
      )
      .all()
      .map((s) => String(s.id));
  }
  private loadMarkBaseline(sessionId: string): Map<string, StoredMarkRow> {
    const cached = this.markBaselines.get(sessionId);
    if (cached) return cached;
    const rows = this.db
      .prepare('SELECT id,digest,status,turn_id FROM marks WHERE session=?')
      .all(sessionId) as unknown as StoredMarkRow[];
    const marks = new Map<string, StoredMarkRow>(rows.map((row) => [String(row.id), row]));
    this.markBaselines.set(sessionId, marks);
    return marks;
  }
  detail(
    {
      session,
      messages,
      access,
      canReview,
      pendingQuestions,
      steerableTurnId,
      queueableTurnId,
      queuedMessages,
      interruptibleTurnId,
      acceptsImages,
      canConfigureReply,
      replySelection,
      lastReplyModel,
      resumesOnSend,
    }: Detail,
    history?: HistoryObservation,
    work?: ObservationWork,
  ) {
    this.transaction(() => {
      this.publicationGate?.assert(session.id);
      const observed = this.db
        .prepare('SELECT * FROM observed WHERE id=?')
        .get(session.id) as unknown as StoredSession | undefined;
      if (!observed) return;
      // A retention sweep dropped this session's baseline while it was idle.
      // Rebuild silently and emit one coarse reload instead of replaying every
      // message as synthetic `message.added` events.
      const coarseResync = Number(observed.marks_resync ?? 0) === 1;
      const activity = session.activity;
      if (!session.device && this.saveSummary(session)) this.bumpCatalog();
      const signature = summaryHash(session);
      const waitSig = waitingSignature(activity.waiting);
      this.announceSummary(session, observed, signature, waitSig);
      const caps = detailCapabilitiesHash({
        session,
        messages,
        access,
        canReview,
        pendingQuestions,
        steerableTurnId,
        queueableTurnId,
        queuedMessages,
        interruptibleTurnId,
        acceptsImages,
        canConfigureReply,
        replySelection,
        lastReplyModel,
        resumesOnSend,
      });
      const priorCaps = this.db
        .prepare('SELECT digest FROM capabilities WHERE session=?')
        .get(session.id);
      if (priorCaps?.digest !== caps) {
        if (priorCaps || pendingQuestions?.length)
          this.emit(session, { type: 'session.capabilities' });
        this.db.prepare('INSERT OR REPLACE INTO capabilities VALUES(?,?)').run(session.id, caps);
      }
      const baseline = this.loadMarkBaseline(session.id);
      let readTurnIds: ReadonlySet<string> | null = null;
      let coverageTurnIds: ReadonlySet<string> | null = null;
      if (history) {
        const ids = validateHistoryCoverage(messages, history, work);
        readTurnIds = new Set(history.readTurns.map((id) => String(id)));
        coverageTurnIds = new Set(ids.map((id) => String(id)));
        this.db
          .prepare(
            `INSERT INTO history_checkpoints VALUES(?,?) ON CONFLICT(session) DO UPDATE SET turns=excluded.turns
          WHERE turns<>excluded.turns`,
          )
          .run(session.id, JSON.stringify(history.turns));
      } else {
        this.db.prepare('DELETE FROM history_checkpoints WHERE session=?').run(session.id);
      }
      const inHistoryScope = (row: StoredMarkRow): boolean =>
        !history || markInHistoryScope(row, readTurnIds!, coverageTurnIds!);
      const announce = !!(observed.seen || observed.fresh);
      const save = this.db.prepare(
        'INSERT OR REPLACE INTO marks(session,id,digest,status,turn_id) VALUES(?,?,?,?,?)',
      );
      const deleteMark = this.db.prepare('DELETE FROM marks WHERE session=? AND id=?');
      // Consumed ids mirror the old `old.delete(m.id)` pass so duplicate ids in
      // one observation keep the prior first-seen semantics.
      const consumedMessageIds = new Set<string>();
      const persistMark = (
        id: string,
        digest: string,
        status: string | null,
        turnId: string | null,
      ) => {
        save.run(session.id, id, digest, status, turnId);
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
          const type = tool
            ? before?.status === tool.status
              ? 'tool.updated'
              : (toolEvent[tool.status] ?? 'tool.updated')
            : before
              ? 'message.updated'
              : 'message.added';
          this.emit(session, {
            type,
            messageId: m.id,
            nativeType: m.nativeType,
            turnId: m.turnId,
            ...(tool && { tool: { name: tool.name, callId: tool.callId, status: tool.status } }),
          });
        }
        persistMark(id, digest, tool?.status ?? null, turnId);
      }
      for (const [id, row] of baseline) {
        if (consumedMessageIds.has(id) || !inHistoryScope(row)) continue;
        if (!coarseResync)
          this.emit(session, {
            type: 'message.removed',
            messageId: id,
            ...(typeof row.turn_id === 'string' && { turnId: row.turn_id }),
          });
        deleteMark.run(session.id, id);
        baseline.delete(id);
      }
      const orderChanged = history?.turns.some(
        ({ id }, i) => work?.checkpoint?.[i] && work.checkpoint[i].id !== id,
      );
      if (coarseResync || !observed.seen || work?.rewritten || orderChanged)
        this.emit(session, { type: 'transcript.changed' });
      const consumed = this.db.prepare(
        'DELETE FROM history_work WHERE session=? AND turn_id=? AND revision=?',
      );
      for (const { turnId, revision } of work?.pending ?? [])
        consumed.run(session.id, turnId, revision);
      this.db
        .prepare(
          'UPDATE observed SET seen=1,pending=0,fresh=0,state=?,wait_signature=?,cwd=?,summary=?,marks_resync=0 WHERE id=?',
        )
        .run(activity.state, waitSig, session.cwd, signature, session.id);
    });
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
    if (this.markInitialPruneTimer) clearTimeout(this.markInitialPruneTimer);
    if (this.markMaintenanceTimer) clearInterval(this.markMaintenanceTimer);
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // Best-effort WAL checkpoint during shutdown.
    }
    this.collectorLock.close();
    this.db.close();
  }
}
