import { randomUUID } from 'node:crypto';
import type {
  Activity,
  EventKind,
  NativeTransition,
  PierEvent,
  Session,
  SessionList,
} from '@ai-pier/core';
import {
  buildPluginEventBody,
  classifyDeviceCatalogSessionEvent,
  EVENT_PAGE_LIMIT,
  formatStoredEventRow,
} from './event-logic.ts';
import type {
  CatalogMetaSnapshot,
  CatalogWorkState,
  DeviceCatalogSync,
  EventBounds,
  EventReplayResult,
  EventSessionScope,
  EventStorage,
  EventStoreListener,
  PluginEventPublishInput,
  PublishedCatalogSnapshot,
  StoredEventRow,
} from './event-types.ts';
import type { PendingCatalogChange } from './catalog-change-log.ts';
import {
  advancePostgresCatalogLogFloorInTx,
  readPostgresCatalogChangesSince,
  recordPostgresCatalogChangesInTx,
} from './postgres-catalog-changelog.ts';
import { PostgresEventObserverStorage } from './postgres-events-observe.ts';
import { prunePostgresMarks } from './postgres-events-maintenance.ts';
import type { PostgresEventTableNames } from './postgres-events-schema.ts';
import { advisoryLockKey } from './postgres-schema.ts';
import { MARK_MAINTENANCE_INTERVAL_MS, type MarkPruneResult } from '../mark-baseline-cache.ts';
import type { PgRunner } from './postgres.ts';
import type { SqlExecutor } from './types.ts';

type EventRow = {
  id: number | string;
  session: string;
  agent: string;
  cwd: string;
  at: string;
  payload: unknown;
};

export class PostgresEventStorage extends PostgresEventObserverStorage implements EventStorage {
  private _epoch?: string;
  private collectorRunning = false;
  private markInitialPruneTimer?: ReturnType<typeof setTimeout>;
  private markMaintenanceTimer?: ReturnType<typeof setInterval>;

  constructor(runner: PgRunner, tables: PostgresEventTableNames) {
    super(runner, tables);
  }

  get epoch(): string {
    if (!this._epoch) {
      throw new Error('PostgresEventStorage has not been initialized; call await storage.init()');
    }
    return this._epoch;
  }

  async init(): Promise<void> {
    await this.runner.query(
      `INSERT INTO ${this.tables.settings} (key, value) VALUES ('epoch', $1)
       ON CONFLICT (key) DO NOTHING`,
      [randomUUID()],
    );
    const res = await this.runner.query<{ value: string }>(
      `SELECT value FROM ${this.tables.settings} WHERE key = 'epoch'`,
    );
    const epoch = res.rows[0]?.value;
    if (!epoch) throw new Error('Failed to load event epoch from PostgreSQL');
    this._epoch = epoch;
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
   * Bounded retention sweep for the reconstructible marks baseline. Best-effort
   * background maintenance; never throws into the timer caller.
   */
  async maintainMarks(): Promise<MarkPruneResult | undefined> {
    if (this.closed) return undefined;
    try {
      const result = await prunePostgresMarks(this.runner, this.tables);
      if (result.deletedMarks > 0) {
        console.warn(
          'pier.marks.prune',
          JSON.stringify({
            backend: 'postgres',
            deletedMarks: result.deletedMarks,
            sessions: result.prunedSessions.length,
            orphanSessions: result.orphanSessions,
          }),
        );
      }
      return result;
    } catch (error) {
      console.warn(
        'pier.marks.prune.failed',
        JSON.stringify({
          backend: 'postgres',
          error: error instanceof Error ? error.name : 'unknown',
        }),
      );
      return undefined;
    }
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

  private async deviceCursorInTx(tx: SqlExecutor, device: string, epoch: string): Promise<number> {
    const res = await tx.query<{ cursor: number | string }>(
      `SELECT cursor FROM ${this.tables.remoteCursors} WHERE device = $1 AND epoch = $2`,
      [device, epoch],
    );
    return Number(res.rows[0]?.cursor ?? 0);
  }

  private async saveDeviceCursorInTx(
    tx: SqlExecutor,
    device: string,
    epoch: string,
    cursor: number,
  ): Promise<void> {
    await tx.query(
      `INSERT INTO ${this.tables.remoteCursors} (device, epoch, cursor) VALUES ($1, $2, $3)
       ON CONFLICT (device, epoch) DO UPDATE SET cursor = EXCLUDED.cursor`,
      [device, epoch, cursor],
    );
  }

  async appendDeviceEvents(
    device: string,
    epoch: string,
    rows: { cwd: string; event: PierEvent }[],
    ownerId?: string,
  ): Promise<number> {
    return this.txWithNotifications(async (tx, batch) => {
      await this.lockEventSequenceInTx(tx);
      let cursor = await this.deviceCursorInTx(tx, device, epoch);
      let maxInsertedId = 0;
      for (const { cwd, event } of rows) {
        if (event.cursor <= cursor) continue;
        const { cursor: sourceCursor, sessionId, agent, observedAt, ...rest } = event;
        const resolvedOwnerId = ownerId ?? rest.ownerId;
        const payload = resolvedOwnerId ? { ...rest, ownerId: resolvedOwnerId } : rest;
        const fullSessionId = 'device.' + device + '.' + sessionId;
        const inserted = await tx.query<{ id: number | string }>(
          `INSERT INTO ${this.tables.events} (session, agent, cwd, at, payload)
           VALUES ($1, $2, $3, $4, $5::jsonb)
           ON CONFLICT DO NOTHING
           RETURNING id`,
          [fullSessionId, agent, cwd, observedAt, JSON.stringify(payload)],
        );
        if (inserted.rows[0]) {
          const newId = Number(inserted.rows[0].id);
          if (newId > maxInsertedId) maxInsertedId = newId;
          batch.rows.push({
            cwd,
            event: {
              ...payload,
              cursor: newId,
              sessionId: fullSessionId,
              agent,
              observedAt,
            } as PierEvent,
          });
        }
        cursor = sourceCursor;
      }
      if (maxInsertedId > 0) await this.recordLastEventCursor(tx, maxInsertedId);
      await this.saveDeviceCursorInTx(tx, device, epoch, cursor);
      return cursor;
    });
  }

  async requestCatalog(): Promise<number> {
    const res = await this.runner.query<{ value: string }>(
      `INSERT INTO ${this.tables.settings} (key, value) VALUES ('catalog_requested', '1')
       ON CONFLICT (key) DO UPDATE SET value = (CAST(${this.tables.settings}.value AS BIGINT) + 1)::text
       RETURNING value`,
    );
    return Number(res.rows[0].value);
  }

  async catalogWork(): Promise<CatalogWorkState> {
    const res = await this.runner.query<{
      requested: string | null;
      completed: string | null;
      reconciled_at: string | null;
    }>(
      `SELECT
        (SELECT value FROM ${this.tables.settings} WHERE key = 'catalog_requested') AS requested,
        (SELECT value FROM ${this.tables.settings} WHERE key = 'catalog_completed') AS completed,
        (SELECT value FROM ${this.tables.settings} WHERE key = 'catalog_reconciled_at') AS reconciled_at`,
    );
    const row = res.rows[0];
    return {
      requested: Number(row?.requested ?? 0),
      completed: Number(row?.completed ?? 0),
      reconciledAt: Number(row?.reconciled_at ?? 0),
    };
  }

  async catalogNeedsScan(): Promise<boolean> {
    const { requested, completed } = await this.catalogWork();
    return requested > completed;
  }

  async directoryRevision(): Promise<number> {
    const res = await this.runner.query<{ value: string }>(
      `SELECT value FROM ${this.tables.settings} WHERE key = 'directory_revision'`,
    );
    return Number(res.rows[0]?.value ?? 0);
  }

  async catalogMeta(): Promise<CatalogMetaSnapshot | undefined> {
    const res = await this.runner.query<{
      revision: string;
      directory_revision: string | null;
      completed: string;
      requested: string;
      observed_at: string | null;
      reconciled_at: string | null;
    }>(
      `SELECT
        value AS revision,
        (SELECT value FROM ${this.tables.settings} WHERE key = 'directory_revision') AS directory_revision,
        COALESCE((SELECT value FROM ${this.tables.settings} WHERE key = 'catalog_completed'), '0') AS completed,
        COALESCE((SELECT value FROM ${this.tables.settings} WHERE key = 'catalog_requested'), '0') AS requested,
        (SELECT value FROM ${this.tables.settings} WHERE key = 'catalog_observed_at') AS observed_at,
        (SELECT value FROM ${this.tables.settings} WHERE key = 'catalog_reconciled_at') AS reconciled_at
       FROM ${this.tables.settings}
       WHERE key = 'catalog_revision'`,
    );
    const row = res.rows[0];
    if (!row) return undefined;
    return {
      revision: Number(row.revision),
      directoryRevision: Number(row.directory_revision ?? 0),
      completed: Number(row.completed),
      requested: Number(row.requested),
      observedAt: typeof row.observed_at === 'string' ? row.observed_at : undefined,
      reconciledAt:
        row.reconciled_at == null ? undefined : new Date(Number(row.reconciled_at)).toISOString(),
    };
  }

  async catalogAfter(revision: number): Promise<PublishedCatalogSnapshot | undefined> {
    const res = await this.runner.query<{
      revision: string;
      directory_revision: string | null;
      completed: string;
      observed_at: string | null;
      reconciled_at: string | null;
      issues: string;
      sessions: unknown;
    }>(
      `SELECT
        value AS revision,
        (SELECT value FROM ${this.tables.settings} WHERE key = 'directory_revision') AS directory_revision,
        COALESCE((SELECT value FROM ${this.tables.settings} WHERE key = 'catalog_completed'), '0') AS completed,
        (SELECT value FROM ${this.tables.settings} WHERE key = 'catalog_observed_at') AS observed_at,
        (SELECT value FROM ${this.tables.settings} WHERE key = 'catalog_reconciled_at') AS reconciled_at,
        COALESCE((SELECT value FROM ${this.tables.settings} WHERE key = 'catalog_issues'), '[]') AS issues,
        COALESCE((SELECT jsonb_agg(payload) FROM ${this.tables.localCatalog}), '[]'::jsonb) AS sessions
       FROM ${this.tables.settings}
       WHERE key = 'catalog_revision' AND CAST(value AS BIGINT) > $1`,
      [revision],
    );
    const row = res.rows[0];
    if (!row) return undefined;
    const sessions =
      typeof row.sessions === 'string'
        ? (JSON.parse(row.sessions) as Session[])
        : Array.isArray(row.sessions)
          ? (row.sessions as Session[])
          : [];
    return {
      revision: Number(row.revision),
      directoryRevision: Number(row.directory_revision ?? 0),
      completed: Number(row.completed),
      observedAt: typeof row.observed_at === 'string' ? row.observed_at : undefined,
      reconciledAt:
        row.reconciled_at == null ? undefined : new Date(Number(row.reconciled_at)).toISOString(),
      list: {
        sessions,
        issues: JSON.parse(String(row.issues)),
      } as SessionList,
    };
  }

  async observedActivityState(id: string): Promise<Activity['state'] | undefined> {
    const res = await this.runner.query<{ state: string }>(
      `SELECT state FROM ${this.tables.observed} WHERE id = $1`,
      [id],
    );
    return res.rows[0]?.state as Activity['state'] | undefined;
  }

  async notifySessionCapabilities(session: EventSessionScope): Promise<void> {
    await this.txWithNotifications(async (tx, batch) => {
      await this.emitInTx(tx, batch, session, { type: 'session.capabilities' });
    });
  }

  async catalogChangesSince(sinceRevision: number, limit?: number) {
    const currentRevision = await this.directoryRevision();
    return readPostgresCatalogChangesSince(
      this.runner,
      this.tables,
      sinceRevision,
      currentRevision,
      limit,
    );
  }

  async notifyDirectoryChange(): Promise<number> {
    return this.txWithNotifications(async (tx, batch) => {
      const rev = await this.bumpDirectoryInTx(tx, batch);
      await advancePostgresCatalogLogFloorInTx(tx, this.tables, rev);
      return rev;
    });
  }

  async publishPluginEvent(pluginId: string, input: PluginEventPublishInput): Promise<PierEvent> {
    const body = buildPluginEventBody(pluginId, input);
    const sessionId = input.sessionId?.trim() ?? '';
    return this.txWithNotifications(async (tx, batch) => {
      const at = new Date().toISOString();
      await this.lockEventSequenceInTx(tx);
      const res = await tx.query<{ id: number | string }>(
        `INSERT INTO ${this.tables.events} (session, agent, cwd, at, payload)
         VALUES ($1, $2, '', $3, $4::jsonb)
         RETURNING id`,
        [sessionId, pluginId, at, JSON.stringify(body)],
      );
      const cursor = Number(res.rows[0].id);
      await this.recordLastEventCursor(tx, cursor);
      const event: PierEvent = {
        ...body,
        cursor,
        sessionId,
        agent: pluginId,
        observedAt: at,
      };
      batch.rows.push({ cwd: '', event });
      return event;
    });
  }

  async queueNative(id: string, fact: NativeTransition): Promise<void> {
    const key = JSON.stringify([id, fact.type, fact.turnId, fact.itemId]);
    await this.runner.query(
      `INSERT INTO ${this.tables.nativeQueue} (key, session, at, payload)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (key) DO NOTHING`,
      [key, id, new Date().toISOString(), JSON.stringify({ ...fact, source: 'native' })],
    );
  }

  async publishHints(hints: ReadonlyMap<string, 'session' | 'messages'>): Promise<void> {
    if (!hints.size) return;
    await this.txWithNotifications(async (tx, batch) => {
      for (const [id, scope] of hints) {
        const res = await tx.query<{ id: string; cwd: string; agent: string }>(
          `SELECT id, cwd, agent FROM ${this.tables.observed} WHERE id = $1`,
          [id],
        );
        const session = res.rows[0];
        if (!session) continue;
        await this.emitInTx(
          tx,
          batch,
          session,
          { type: (scope === 'session' ? 'session.updated' : 'transcript.changed') as EventKind },
          'native',
        );
      }
    });
  }

  async deviceCatalog(
    deviceId: string,
    previous: Session[],
    current: Session[],
    sync: DeviceCatalogSync = {},
  ): Promise<void> {
    await this.txWithNotifications(async (tx, batch) => {
      const { baseline } = sync;
      const expiredReplay =
        !!baseline && baseline.cursor > (await this.deviceCursorInTx(tx, deviceId, baseline.epoch));
      if (expiredReplay) {
        await this.saveDeviceCursorInTx(tx, deviceId, baseline.epoch, baseline.cursor);
      }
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
          const remoteSession = { ...session, id: `device.${deviceId}.${session.id}` };
          await this.emitInTx(tx, batch, remoteSession, { type: eventType, ...ownerField });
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
        await this.emitInTx(
          tx,
          batch,
          { ...session, id: remoteId },
          { type: 'session.removed', ...ownerField },
        );
        pendingChanges.push({ op: 'remove', sessionId: remoteId, cwd: session.cwd });
      }
      if (changed || old.size) {
        const rev = await this.bumpDirectoryInTx(tx, batch);
        if (directoryChanged || force) {
          await advancePostgresCatalogLogFloorInTx(tx, this.tables, rev);
        } else {
          await recordPostgresCatalogChangesInTx(tx, this.tables, rev, pendingChanges);
        }
      }
    });
  }

  async removeDevice(deviceId: string, sessions: Session[], ownerId?: string): Promise<void> {
    const prefix = 'device.' + deviceId + '.';
    const ownerField = ownerId ? { ownerId } : {};
    await this.txWithNotifications(async (tx, batch) => {
      // Remote sessions are absent from `observed`; sweep every session-keyed table by
      // the stable device prefix so no event/live/mark residue survives device removal.
      for (const table of [
        this.tables.events,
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
        await tx.query(`DELETE FROM ${table} WHERE LEFT(session, $1) = $2`, [
          prefix.length,
          prefix,
        ]);
      }
      await tx.query(`DELETE FROM ${this.tables.observed} WHERE LEFT(id, $1) = $2`, [
        prefix.length,
        prefix,
      ]);
      await tx.query(`DELETE FROM ${this.tables.localCatalog} WHERE LEFT(id, $1) = $2`, [
        prefix.length,
        prefix,
      ]);
      await tx.query(`DELETE FROM ${this.tables.remoteCursors} WHERE device = $1`, [deviceId]);
      const removedChanges: PendingCatalogChange[] = [];
      for (const session of sessions) {
        const remoteId = prefix + session.id;
        await this.emitInTx(
          tx,
          batch,
          { ...session, id: remoteId },
          { type: 'session.removed', ...ownerField },
        );
        removedChanges.push({ op: 'remove', sessionId: remoteId, cwd: session.cwd });
      }
      const rev = await this.bumpDirectoryInTx(tx, batch);
      await recordPostgresCatalogChangesInTx(tx, this.tables, rev, removedChanges);
    });
  }

  async publishNative(): Promise<void> {
    await this.txWithNotifications(async (tx, batch) => {
      const oneHourAgo = new Date(Date.now() - 3_600_000).toISOString();
      // Lock candidate observed rows (in deterministic id order, before acquiring the event
      // sequence lock to match detail()'s lock ordering) so READ COMMITTED concurrent cwd
      // updates cannot drift between visibility inspection and atomic dequeue+insert.
      const candidates = await tx.query<{ session: string; cwd: string }>(
        `SELECT s.id AS session, s.cwd
           FROM ${this.tables.observed} s
          WHERE EXISTS (
            SELECT 1 FROM ${this.tables.nativeQueue} q WHERE q.session = s.id
          )
          ORDER BY s.id ASC
          FOR SHARE OF s`,
      );
      await this.lockEventSequenceInTx(tx);
      const visibleIds: string[] = [];
      const visibleCwds: string[] = [];
      for (const candidate of candidates.rows) {
        if (this.isSessionVisible(candidate.session, candidate.cwd)) {
          visibleIds.push(candidate.session);
          visibleCwds.push(candidate.cwd);
        }
      }
      // Dequeue only visible queue entries whose observed (id, cwd) still matches the locked
      // snapshot; unverified cold-start rows stay queued until reconcile verifies or purges them,
      // while expired entries (> 1h) are always reaped.
      const inserted = await tx.query<EventRow>(
        `WITH expired AS (
           DELETE FROM ${this.tables.nativeQueue} q
            WHERE q.at < $1
         ),
         dequeued AS (
           DELETE FROM ${this.tables.nativeQueue} q
            USING ${this.tables.observed} s,
                  unnest($2::text[], $3::text[]) AS allowed(id, cwd)
            WHERE q.session = s.id
              AND allowed.id = s.id
              AND allowed.cwd = s.cwd
           RETURNING q.seq, q.session, s.agent, s.cwd, q.at, q.payload
         )
         INSERT INTO ${this.tables.events} (session, agent, cwd, at, payload)
         SELECT q.session, q.agent, q.cwd, q.at, q.payload::jsonb
           FROM dequeued q
          ORDER BY q.seq ASC
         ON CONFLICT DO NOTHING
         RETURNING id, session, agent, cwd, at, payload`,
        [oneHourAgo, visibleIds, visibleCwds],
      );
      let maxId = 0;
      for (const row of inserted.rows) {
        const formatted = formatStoredEventRow(row);
        if (formatted.event.cursor > maxId) maxId = formatted.event.cursor;
        batch.rows.push(formatted);
      }
      if (maxId > 0) await this.recordLastEventCursor(tx, maxId);
    });
  }

  private async boundsWith(executor: SqlExecutor): Promise<EventBounds> {
    const res = await executor.query<{ first: string | number | null; last: string | number }>(
      `SELECT
        (SELECT MIN(id) FROM ${this.tables.events}) AS first,
        COALESCE(
          (SELECT CAST(value AS BIGINT) FROM ${this.tables.settings} WHERE key = 'events_last_id'),
          0
        ) AS last`,
    );
    const row = res.rows[0];
    const last = Number(row?.last ?? 0);
    const first = row?.first != null ? Number(row.first) : last ? last + 1 : 0;
    return { first, last };
  }

  async bounds(): Promise<EventBounds> {
    return this.boundsWith(this.runner);
  }

  private async pageWith(
    executor: SqlExecutor,
    after: number,
    sessionId?: string,
  ): Promise<StoredEventRow[]> {
    const sql =
      `SELECT id, session, agent, cwd, at, payload FROM ${this.tables.events} WHERE id > $1` +
      (sessionId ? ' AND session = $2' : '') +
      ` ORDER BY id ASC LIMIT ${EVENT_PAGE_LIMIT}`;
    const res = await executor.query<EventRow>(sql, sessionId ? [after, sessionId] : [after]);
    return res.rows.map(formatStoredEventRow);
  }

  async page(after: number, sessionId?: string): Promise<StoredEventRow[]> {
    return this.pageWith(this.runner, after, sessionId);
  }

  async replay(after: number, sessionId?: string): Promise<EventReplayResult> {
    return this.runner.transaction(async (tx) => {
      const { first, last } = await this.boundsWith(tx);
      const reset = after < first - 1 || after > last ? last : undefined;
      return {
        head: last,
        reset,
        rows: reset === undefined ? await this.pageWith(tx, after, sessionId) : [],
      };
    });
  }

  async lastCompletedTimestamps(): Promise<Map<string, string>> {
    const res = await this.runner.query<{ session: string; last_at: string }>(
      `SELECT session, MAX(at) AS last_at
       FROM ${this.tables.events}
       WHERE payload->>'type' = 'turn.completed' AND session != ''
       GROUP BY session`,
    );
    const map = new Map<string, string>();
    for (const row of res.rows) {
      if (row.session && row.last_at) map.set(row.session, row.last_at);
    }
    return map;
  }

  async completedTurnsSince(
    sinceIso: string,
    maxRows = 50_000,
  ): Promise<Array<{ session: string; at: string }>> {
    const limit = Math.max(1, Math.min(50_000, Math.trunc(maxRows)));
    const res = await this.runner.query<{ session: string; at: string }>(
      `SELECT session, at
       FROM ${this.tables.events}
       WHERE payload->>'type' = 'turn.completed' AND session != '' AND at >= $1
       ORDER BY id DESC
       LIMIT $2`,
      [sinceIso, limit],
    );
    return res.rows.filter((row) => Boolean(row.session && row.at));
  }

  async withCollectorLock<T>(
    fn: () => Promise<T>,
  ): Promise<{ acquired: true; value: T } | { acquired: false }> {
    if (this.collectorRunning || this.closed) return { acquired: false };
    this.collectorRunning = true;
    try {
      // Cross-instance mutex: the session-level advisory lock is held on a dedicated
      // connection for the whole collection pass, mirroring the SQLite observer lock file.
      const lockKey = advisoryLockKey('ai-pier:event-collector', this.tables.schema);
      return await this.runner.withAdvisoryLock(lockKey, fn);
    } finally {
      this.collectorRunning = false;
    }
  }

  async ping(): Promise<boolean> {
    if (this.closed) return false;
    return this.runner.ping();
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.markInitialPruneTimer) clearTimeout(this.markInitialPruneTimer);
    if (this.markMaintenanceTimer) clearInterval(this.markMaintenanceTimer);
    this.markInitialPruneTimer = undefined;
    this.markMaintenanceTimer = undefined;
    this.listeners.clear();
    this.directoryListeners.clear();
  }
}
