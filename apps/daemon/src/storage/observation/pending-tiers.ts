import type { DatabaseSync } from 'node:sqlite';
import type { Agent } from '@ai-pier/core';
import type { CatalogChangeLogPage, CatalogChangeReadOptions } from '../catalog-change-log.ts';
import type {
  EventStorage,
  PendingObservationReason,
  PendingPageRequest,
  PendingSessionEntry,
  PendingTierSummary,
} from '../event-types.ts';
import type { PostgresEventTableNames } from '../postgres-events-schema.ts';
import type { SqlExecutor } from '../types.ts';
import type { SourceHealthRecord } from './source-health.ts';

export function classifyPendingReason(input: {
  fresh: boolean;
  working: boolean;
  failedWithoutFailureRecord: boolean;
  changed: boolean;
}): PendingObservationReason | null {
  if (input.fresh || input.working || input.failedWithoutFailureRecord) {
    return 'active';
  }
  if (input.changed) {
    return 'explicit_mutation';
  }
  return null;
}

export function normalizePendingReason(raw: unknown): PendingObservationReason {
  if (raw === 'active' || raw === 'explicit_mutation' || raw === 'history_backfill') {
    return raw;
  }
  return 'unknown';
}

/** SQL expression prioritizing active > explicit_mutation > history_backfill > unknown. */
export function mergePendingReasonSql(existingExpr: string, incomingExpr: string): string {
  return `CASE
    WHEN COALESCE(${existingExpr}, '') = 'active' OR COALESCE(${incomingExpr}, '') = 'active' THEN 'active'
    WHEN COALESCE(${existingExpr}, '') = 'explicit_mutation' OR COALESCE(${incomingExpr}, '') = 'explicit_mutation' THEN 'explicit_mutation'
    WHEN COALESCE(${existingExpr}, '') = 'history_backfill' OR COALESCE(${incomingExpr}, '') = 'history_backfill' THEN 'history_backfill'
    ELSE COALESCE(${incomingExpr}, ${existingExpr})
  END`;
}

export function querySqlitePendingPage(
  db: DatabaseSync,
  request: PendingPageRequest,
): PendingSessionEntry[] {
  const limit = Math.max(1, Math.min(256, Math.trunc(request.limit)));
  const afterId = request.afterId ?? '';

  if (request.tier === 'active') {
    const rows = db
      .prepare(
        `SELECT id, agent, pending_reason, pending_generation, pending_content_revision, pending_updated_at
           FROM observed
          WHERE pending = 1
            AND id NOT LIKE 'device.%'
            AND (
              COALESCE(pending_reason, '') = 'active'
              OR COALESCE(state, '') IN ('running', 'waiting-input', 'waiting-approval')
              OR COALESCE(fresh, 0) = 1
            )
            AND id > ?
          ORDER BY id ASC
          LIMIT ?`,
      )
      .all(afterId, limit) as Array<{
      id: string;
      agent: Agent;
      pending_reason: string | null;
      pending_generation: number;
      pending_content_revision: string | null;
      pending_updated_at: number;
    }>;
    return rows.map((row) => ({
      id: String(row.id),
      agent: row.agent,
      tier: 'active',
      reason: 'active',
      generation: Number(row.pending_generation ?? 0),
      ...(row.pending_content_revision && {
        contentRevision: String(row.pending_content_revision),
      }),
      updatedAtMs: Number(row.pending_updated_at ?? 0),
    }));
  }

  if (request.tier === 'explicit_mutation') {
    const rows = db
      .prepare(
        `SELECT o.id, o.agent, o.pending_reason, o.pending_generation,
                o.pending_content_revision, o.pending_updated_at
           FROM observed o
          WHERE o.id NOT LIKE 'device.%'
            AND NOT (
              COALESCE(o.pending, 0) = 1
              AND (
                COALESCE(o.pending_reason, '') = 'active'
                OR COALESCE(o.state, '') IN ('running', 'waiting-input', 'waiting-approval')
                OR COALESCE(o.fresh, 0) = 1
              )
            )
            AND (
              (COALESCE(o.pending, 0) = 1 AND COALESCE(o.pending_reason, '') = 'explicit_mutation')
              OR EXISTS (SELECT 1 FROM history_work w WHERE w.session = o.id)
            )
            AND o.id > ?
          ORDER BY o.id ASC
          LIMIT ?`,
      )
      .all(afterId, limit) as Array<{
      id: string;
      agent: Agent;
      pending_reason: string | null;
      pending_generation: number;
      pending_content_revision: string | null;
      pending_updated_at: number;
    }>;
    return rows.map((row) => ({
      id: String(row.id),
      agent: row.agent,
      tier: 'explicit_mutation',
      reason: 'explicit_mutation',
      generation: Number(row.pending_generation ?? 0),
      ...(row.pending_content_revision && {
        contentRevision: String(row.pending_content_revision),
      }),
      updatedAtMs: Number(row.pending_updated_at ?? 0),
    }));
  }

  const agentFilter = request.agent?.trim();
  const rows = (
    agentFilter
      ? db
          .prepare(
            `SELECT o.id, o.agent, o.pending_reason, o.pending_generation,
                    o.pending_content_revision, o.pending_updated_at
               FROM observed o
              WHERE o.pending = 1
                AND o.id NOT LIKE 'device.%'
                AND o.agent = ?
                AND COALESCE(o.fresh, 0) <> 1
                AND COALESCE(o.state, '') NOT IN ('running', 'waiting-input', 'waiting-approval')
                AND COALESCE(o.pending_reason, '') NOT IN ('active', 'explicit_mutation')
                AND NOT EXISTS (SELECT 1 FROM history_work w WHERE w.session = o.id)
                AND o.id > ?
              ORDER BY o.id ASC
              LIMIT ?`,
          )
          .all(agentFilter, afterId, limit)
      : db
          .prepare(
            `SELECT o.id, o.agent, o.pending_reason, o.pending_generation,
                    o.pending_content_revision, o.pending_updated_at
               FROM observed o
              WHERE o.pending = 1
                AND o.id NOT LIKE 'device.%'
                AND COALESCE(o.fresh, 0) <> 1
                AND COALESCE(o.state, '') NOT IN ('running', 'waiting-input', 'waiting-approval')
                AND COALESCE(o.pending_reason, '') NOT IN ('active', 'explicit_mutation')
                AND NOT EXISTS (SELECT 1 FROM history_work w WHERE w.session = o.id)
                AND o.id > ?
              ORDER BY o.id ASC
              LIMIT ?`,
          )
          .all(afterId, limit)
  ) as Array<{
    id: string;
    agent: Agent;
    pending_reason: string | null;
    pending_generation: number;
    pending_content_revision: string | null;
    pending_updated_at: number;
  }>;
  return rows.map((row) => ({
    id: String(row.id),
    agent: row.agent,
    tier: 'background_history',
    reason: normalizePendingReason(row.pending_reason),
    generation: Number(row.pending_generation ?? 0),
    ...(row.pending_content_revision && {
      contentRevision: String(row.pending_content_revision),
    }),
    updatedAtMs: Number(row.pending_updated_at ?? 0),
  }));
}

export function listSqlitePendingBackgroundSources(db: DatabaseSync): string[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT o.agent AS agent
         FROM observed o
        WHERE o.pending = 1
          AND o.id NOT LIKE 'device.%'
          AND COALESCE(o.fresh, 0) <> 1
          AND COALESCE(o.state, '') NOT IN ('running', 'waiting-input', 'waiting-approval')
          AND COALESCE(o.pending_reason, '') NOT IN ('active', 'explicit_mutation')
          AND NOT EXISTS (SELECT 1 FROM history_work w WHERE w.session = o.id)
        ORDER BY o.agent ASC`,
    )
    .all() as Array<{ agent: string }>;
  return rows.map((row) => String(row.agent));
}

export function querySqlitePendingSummary(db: DatabaseSync): PendingTierSummary {
  const rows = db
    .prepare(
      `SELECT o.agent AS agent,
              CASE
                WHEN COALESCE(o.pending, 0) = 1 AND (
                  COALESCE(o.pending_reason, '') = 'active'
                  OR COALESCE(o.state, '') IN ('running', 'waiting-input', 'waiting-approval')
                  OR COALESCE(o.fresh, 0) = 1
                ) THEN 'active'
                WHEN (COALESCE(o.pending, 0) = 1 AND COALESCE(o.pending_reason, '') = 'explicit_mutation')
                  OR EXISTS (SELECT 1 FROM history_work w WHERE w.session = o.id) THEN 'explicit_mutation'
                ELSE 'background_history'
              END AS tier,
              COUNT(*) AS cnt
         FROM observed o
        WHERE o.id NOT LIKE 'device.%'
          AND (
            o.pending = 1
            OR EXISTS (SELECT 1 FROM history_work w WHERE w.session = o.id)
          )
        GROUP BY o.agent, tier`,
    )
    .all() as Array<{ agent: string; tier: string; cnt: number }>;

  let active = 0;
  let explicitMutation = 0;
  let backgroundHistory = 0;
  const bySource: Record<string, number> = {};
  for (const row of rows) {
    const count = Number(row.cnt ?? 0);
    if (row.tier === 'active') active += count;
    else if (row.tier === 'explicit_mutation') explicitMutation += count;
    else backgroundHistory += count;
    const key = String(row.agent);
    bySource[key] = (bySource[key] ?? 0) + count;
  }
  return {
    total: active + explicitMutation + backgroundHistory,
    active,
    explicitMutation,
    backgroundHistory,
    bySource,
  };
}

export async function queryPostgresPendingPage(
  exec: SqlExecutor,
  tables: PostgresEventTableNames,
  request: PendingPageRequest,
): Promise<PendingSessionEntry[]> {
  const limit = Math.max(1, Math.min(256, Math.trunc(request.limit)));
  const afterId = request.afterId ?? '';

  type PgPendingRow = {
    id: string;
    agent: Agent;
    pending_reason: string | null;
    pending_generation: number | string;
    pending_content_revision: string | null;
    pending_updated_at: number | string;
  };

  if (request.tier === 'active') {
    const res = await exec.query<PgPendingRow>(
      `SELECT id, agent, pending_reason, pending_generation,
              pending_content_revision, pending_updated_at
         FROM ${tables.observed}
        WHERE pending = TRUE
          AND LEFT(id, 7) <> 'device.'
          AND (
            COALESCE(pending_reason, '') = 'active'
            OR COALESCE(state, '') IN ('running', 'waiting-input', 'waiting-approval')
            OR COALESCE(fresh, FALSE) = TRUE
          )
          AND id > $1
        ORDER BY id ASC
        LIMIT $2`,
      [afterId, limit],
    );
    return res.rows.map((row) => ({
      id: row.id,
      agent: row.agent,
      tier: 'active',
      reason: 'active',
      generation: Number(row.pending_generation ?? 0),
      ...(row.pending_content_revision && { contentRevision: row.pending_content_revision }),
      updatedAtMs: Number(row.pending_updated_at ?? 0),
    }));
  }

  if (request.tier === 'explicit_mutation') {
    const res = await exec.query<PgPendingRow>(
      `SELECT o.id, o.agent, o.pending_reason, o.pending_generation,
              o.pending_content_revision, o.pending_updated_at
         FROM ${tables.observed} o
        WHERE LEFT(o.id, 7) <> 'device.'
          AND NOT (
            COALESCE(o.pending, FALSE) = TRUE
            AND (
              COALESCE(o.pending_reason, '') = 'active'
              OR COALESCE(o.state, '') IN ('running', 'waiting-input', 'waiting-approval')
              OR COALESCE(o.fresh, FALSE) = TRUE
            )
          )
          AND (
            (COALESCE(o.pending, FALSE) = TRUE AND COALESCE(o.pending_reason, '') = 'explicit_mutation')
            OR EXISTS (SELECT 1 FROM ${tables.historyWork} w WHERE w.session = o.id)
          )
          AND o.id > $1
        ORDER BY o.id ASC
        LIMIT $2`,
      [afterId, limit],
    );
    return res.rows.map((row) => ({
      id: row.id,
      agent: row.agent,
      tier: 'explicit_mutation',
      reason: 'explicit_mutation',
      generation: Number(row.pending_generation ?? 0),
      ...(row.pending_content_revision && { contentRevision: row.pending_content_revision }),
      updatedAtMs: Number(row.pending_updated_at ?? 0),
    }));
  }

  const agentFilter = request.agent?.trim();
  const res = agentFilter
    ? await exec.query<PgPendingRow>(
        `SELECT o.id, o.agent, o.pending_reason, o.pending_generation,
                o.pending_content_revision, o.pending_updated_at
           FROM ${tables.observed} o
          WHERE o.pending = TRUE
            AND LEFT(o.id, 7) <> 'device.'
            AND o.agent = $1
            AND COALESCE(o.fresh, FALSE) = FALSE
            AND COALESCE(o.state, '') NOT IN ('running', 'waiting-input', 'waiting-approval')
            AND COALESCE(o.pending_reason, '') NOT IN ('active', 'explicit_mutation')
            AND NOT EXISTS (SELECT 1 FROM ${tables.historyWork} w WHERE w.session = o.id)
            AND o.id > $2
          ORDER BY o.id ASC
          LIMIT $3`,
        [agentFilter, afterId, limit],
      )
    : await exec.query<PgPendingRow>(
        `SELECT o.id, o.agent, o.pending_reason, o.pending_generation,
                o.pending_content_revision, o.pending_updated_at
           FROM ${tables.observed} o
          WHERE o.pending = TRUE
            AND LEFT(o.id, 7) <> 'device.'
            AND COALESCE(o.fresh, FALSE) = FALSE
            AND COALESCE(o.state, '') NOT IN ('running', 'waiting-input', 'waiting-approval')
            AND COALESCE(o.pending_reason, '') NOT IN ('active', 'explicit_mutation')
            AND NOT EXISTS (SELECT 1 FROM ${tables.historyWork} w WHERE w.session = o.id)
            AND o.id > $1
          ORDER BY o.id ASC
          LIMIT $2`,
        [afterId, limit],
      );
  return res.rows.map((row) => ({
    id: row.id,
    agent: row.agent,
    tier: 'background_history',
    reason: normalizePendingReason(row.pending_reason),
    generation: Number(row.pending_generation ?? 0),
    ...(row.pending_content_revision && { contentRevision: row.pending_content_revision }),
    updatedAtMs: Number(row.pending_updated_at ?? 0),
  }));
}

export async function listPostgresPendingBackgroundSources(
  exec: SqlExecutor,
  tables: PostgresEventTableNames,
): Promise<string[]> {
  const res = await exec.query<{ agent: string }>(
    `SELECT DISTINCT o.agent AS agent
       FROM ${tables.observed} o
      WHERE o.pending = TRUE
        AND LEFT(o.id, 7) <> 'device.'
        AND COALESCE(o.fresh, FALSE) = FALSE
        AND COALESCE(o.state, '') NOT IN ('running', 'waiting-input', 'waiting-approval')
        AND COALESCE(o.pending_reason, '') NOT IN ('active', 'explicit_mutation')
        AND NOT EXISTS (SELECT 1 FROM ${tables.historyWork} w WHERE w.session = o.id)
      ORDER BY o.agent ASC`,
  );
  return res.rows.map((row) => row.agent);
}

export async function queryPostgresPendingSummary(
  exec: SqlExecutor,
  tables: PostgresEventTableNames,
): Promise<PendingTierSummary> {
  const res = await exec.query<{ agent: string; tier: string; cnt: number | string }>(
    `SELECT o.agent AS agent,
            CASE
              WHEN COALESCE(o.pending, FALSE) = TRUE AND (
                COALESCE(o.pending_reason, '') = 'active'
                OR COALESCE(o.state, '') IN ('running', 'waiting-input', 'waiting-approval')
                OR COALESCE(o.fresh, FALSE) = TRUE
              ) THEN 'active'
              WHEN (COALESCE(o.pending, FALSE) = TRUE AND COALESCE(o.pending_reason, '') = 'explicit_mutation')
                OR EXISTS (SELECT 1 FROM ${tables.historyWork} w WHERE w.session = o.id) THEN 'explicit_mutation'
              ELSE 'background_history'
            END AS tier,
            COUNT(*)::int AS cnt
       FROM ${tables.observed} o
      WHERE LEFT(o.id, 7) <> 'device.'
        AND (
          o.pending = TRUE
          OR EXISTS (SELECT 1 FROM ${tables.historyWork} w WHERE w.session = o.id)
        )
      GROUP BY o.agent, tier`,
  );
  let active = 0;
  let explicitMutation = 0;
  let backgroundHistory = 0;
  const bySource: Record<string, number> = {};
  for (const row of res.rows) {
    const count = Number(row.cnt ?? 0);
    if (row.tier === 'active') active += count;
    else if (row.tier === 'explicit_mutation') explicitMutation += count;
    else backgroundHistory += count;
    bySource[row.agent] = (bySource[row.agent] ?? 0) + count;
  }
  return {
    total: active + explicitMutation + backgroundHistory,
    active,
    explicitMutation,
    backgroundHistory,
    bySource,
  };
}

export interface EventStoreWave8Bridge {
  isOpen(): boolean;
  pendingPage(request: PendingPageRequest): Promise<PendingSessionEntry[]>;
  pendingSummary(): Promise<PendingTierSummary>;
  pendingBackgroundSources(): Promise<string[]>;
  sourceHealth(): Promise<SourceHealthRecord[]>;
  catalogChangesSince(
    sinceRevision: number,
    limit?: number,
    options?: CatalogChangeReadOptions,
  ): Promise<CatalogChangeLogPage>;
}

const sqliteBridgeByEpoch = new Map<string, EventStoreWave8Bridge>();

export function registerSqliteWave8Bridge(epoch: string, bridge: EventStoreWave8Bridge): void {
  sqliteBridgeByEpoch.set(epoch, bridge);
}

export function unregisterSqliteWave8Bridge(epoch: string, bridge: EventStoreWave8Bridge): void {
  if (sqliteBridgeByEpoch.get(epoch) === bridge) {
    sqliteBridgeByEpoch.delete(epoch);
  }
}

/**
 * Resolves Wave 8 keyset pending & source_health capabilities for either a direct
 * `EventStorage` (e.g. `PostgresEventStorage`) or a SQLite `EventStore` wrapped by
 * `asEventStorage()` without modifying `storage/sqlite.ts`.
 */
export function resolveWave8EventBridge(
  store: Pick<
    EventStorage,
    | 'epoch'
    | 'pendingPage'
    | 'pendingSummary'
    | 'pendingBackgroundSources'
    | 'sourceHealth'
    | 'catalogChangesSince'
  >,
): EventStoreWave8Bridge | undefined {
  if (
    typeof store.pendingPage === 'function' &&
    typeof store.pendingBackgroundSources === 'function' &&
    typeof store.pendingSummary === 'function'
  ) {
    return {
      isOpen: () => true,
      pendingPage: (req) => store.pendingPage!(req),
      pendingSummary: () => store.pendingSummary!(),
      pendingBackgroundSources: () => store.pendingBackgroundSources!(),
      sourceHealth: () => store.sourceHealth?.() ?? Promise.resolve([]),
      catalogChangesSince: (since, limit, opts) => store.catalogChangesSince!(since, limit, opts),
    };
  }
  const registered = sqliteBridgeByEpoch.get(store.epoch);
  return registered?.isOpen() ? registered : undefined;
}
