import { randomUUID } from 'node:crypto';
import type {
  Activity,
  EventKind,
  NativeTransition,
  PierEvent,
  Session,
  SessionList,
} from '@ai-pier/core';
import { MARK_MAINTENANCE_INTERVAL_MS, type MarkPruneResult } from '../mark-baseline-cache.ts';
import type { CatalogChangeReadOptions } from './catalog-change-log.ts';
import {
  buildCoreBusEventBody,
  buildPluginEventBody,
  EVENT_PAGE_LIMIT,
  formatStoredEventRow,
} from './event-logic.ts';
import type {
  CatalogMetaSnapshot,
  CatalogWorkState,
  CoreBusEventPublishInput,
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
import type {
  LiveRetentionOptions,
  LiveRetentionSweepResult,
} from './observation/live-retention.ts';
import {
  appendPostgresDeviceEventsInTx,
  publishPostgresNativeInTx,
  reconcilePostgresDeviceCatalogInTx,
  removePostgresDeviceInTx,
} from './observation/postgres-device-events.ts';
import { sweepPostgresLiveMessages } from './observation/postgres-live-retention.ts';
import { ensurePostgresEventSchema } from './observation/postgres-source-health.ts';
import { migratePostgresSummaryFormat } from './observation/postgres-summary-migration.ts';
import type { SummaryMigrationStats } from './observation/summary-format.ts';
import {
  advancePostgresCatalogLogFloorInTx,
  readPostgresCatalogChangesSince,
} from './postgres-catalog-changelog.ts';
import { prunePostgresMarks } from './postgres-events-maintenance.ts';
import { PostgresEventObserverStorage } from './postgres-events-observe.ts';
import type { PostgresEventTableNames } from './postgres-events-schema.ts';
import { advisoryLockKey } from './postgres-schema.ts';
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
  private _summaryMigrationStats?: SummaryMigrationStats;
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

  get summaryMigrationStats(): SummaryMigrationStats | undefined {
    return this._summaryMigrationStats;
  }

  async init(): Promise<void> {
    await ensurePostgresEventSchema(this.runner, this.tables);
    this._summaryMigrationStats = await migratePostgresSummaryFormat(this.runner, this.tables);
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
   * Bounded retention sweep for reconstructible marks and `live_messages` baselines.
   * Best-effort background maintenance; never throws into the timer caller.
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
      if (!this.closed) {
        await this.maintainLiveMessages();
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

  async maintainLiveMessages(
    options?: LiveRetentionOptions,
  ): Promise<LiveRetentionSweepResult | undefined> {
    if (this.closed) return undefined;
    try {
      return await sweepPostgresLiveMessages(this.runner, this.tables, options);
    } catch (error) {
      console.warn(
        'pier.live_messages.sweep.failed',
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

  async appendDeviceEvents(
    device: string,
    epoch: string,
    rows: { cwd: string; event: PierEvent }[],
    ownerId?: string,
  ): Promise<number> {
    return this.txWithNotifications((tx, batch) =>
      appendPostgresDeviceEventsInTx(
        tx,
        this.tables,
        batch,
        (exec) => this.lockEventSequenceInTx(exec),
        (exec, cursor) => this.recordLastEventCursor(exec, cursor),
        device,
        epoch,
        rows,
        ownerId,
      ),
    );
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

  async catalogChangesSince(
    sinceRevision: number,
    limit?: number,
    options?: CatalogChangeReadOptions,
  ) {
    return readPostgresCatalogChangesSince(this.runner, this.tables, sinceRevision, limit, options);
  }

  async notifyDirectoryChange(): Promise<number> {
    return this.txWithNotifications(async (tx, batch) => {
      const rev = await this.bumpDirectoryInTx(tx, batch);
      await advancePostgresCatalogLogFloorInTx(tx, this.tables, rev);
      return rev;
    });
  }

  async publishPluginEvent(pluginId: string, input: PluginEventPublishInput): Promise<PierEvent> {
    return this.insertBusEvent(
      input.sessionId?.trim() ?? '',
      pluginId,
      buildPluginEventBody(pluginId, input),
    );
  }

  async publishCoreEvent(input: CoreBusEventPublishInput): Promise<PierEvent> {
    return this.insertBusEvent(
      input.sessionId?.trim() ?? '',
      input.agent?.trim() || 'core',
      buildCoreBusEventBody(input),
    );
  }

  private async insertBusEvent(
    sessionId: string,
    agent: string,
    body: ReturnType<typeof buildPluginEventBody> | ReturnType<typeof buildCoreBusEventBody>,
  ): Promise<PierEvent> {
    return this.txWithNotifications(async (tx, batch) => {
      const at = new Date().toISOString();
      await this.lockEventSequenceInTx(tx);
      const res = await tx.query<{ id: number | string }>(
        `INSERT INTO ${this.tables.events} (session, agent, cwd, at, payload)
         VALUES ($1, $2, '', $3, $4::jsonb)
         RETURNING id`,
        [sessionId, agent, at, JSON.stringify(body)],
      );
      const cursor = Number(res.rows[0].id);
      await this.recordLastEventCursor(tx, cursor);
      const event: PierEvent = {
        ...body,
        cursor,
        sessionId,
        agent,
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
    await this.txWithNotifications((tx, batch) =>
      reconcilePostgresDeviceCatalogInTx(
        tx,
        this.tables,
        batch,
        (exec, b, session, event) => this.emitInTx(exec, b, session, event),
        (exec, b) => this.bumpDirectoryInTx(exec, b),
        deviceId,
        previous,
        current,
        sync,
      ),
    );
  }

  async removeDevice(deviceId: string, sessions: Session[], ownerId?: string): Promise<void> {
    await this.txWithNotifications((tx, batch) =>
      removePostgresDeviceInTx(
        tx,
        this.tables,
        batch,
        (exec, b, session, event) => this.emitInTx(exec, b, session, event),
        (exec, b) => this.bumpDirectoryInTx(exec, b),
        deviceId,
        sessions,
        ownerId,
      ),
    );
  }

  async publishNative(): Promise<void> {
    await this.txWithNotifications((tx, batch) =>
      publishPostgresNativeInTx(
        tx,
        this.tables,
        batch,
        (id, cwd) => this.isSessionVisible(id, cwd),
        (exec) => this.lockEventSequenceInTx(exec),
        (exec, cursor) => this.recordLastEventCursor(exec, cursor),
        formatStoredEventRow,
      ),
    );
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
