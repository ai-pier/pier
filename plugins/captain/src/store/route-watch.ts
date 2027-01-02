import type { DatabaseSync } from 'node:sqlite';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import type { CaptainRouteCallbackOutcome, CaptainRouteRecord } from '../model.ts';
import { mapRouteRow, type RawRouteRow } from './mappers.ts';
import type { CaptainPgTables } from './migrations.ts';

export interface ArmRouteWatchInput {
  routeId: string;
  watchMergeKey: string;
  watchBaselineAt: string;
  watchBaselineTurnId?: string;
}

export interface ListWatchingRoutesFilter {
  captainId?: string;
  targetMatterId?: string;
  watchMergeKey?: string;
  limit?: number;
}

export interface ClaimWatchingRoutesCallbackInput {
  routeIds: readonly string[];
  callbackRequestId: string;
  forceReplaceRequestId?: boolean;
}

export interface SettleWatchingRoutesInput {
  routeIds?: readonly string[];
  captainId?: string;
  targetMatterId?: string;
  watchMergeKey?: string;
  callbackOutcome: CaptainRouteCallbackOutcome;
  settledAt?: string;
}

export function buildRouteWatchMergeKey(captainId: string, targetMatterId: string): string {
  return `${captainId}:${targetMatterId}`;
}

function dedupeIds(ids: readonly string[] | undefined): string[] {
  if (!ids?.length) return [];
  return [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
}

export class SqliteCaptainRouteWatchRepo {
  private readonly db: DatabaseSync;
  private readonly bumpRevision: () => number;

  constructor(db: DatabaseSync, bumpRevision: () => number) {
    this.db = db;
    this.bumpRevision = bumpRevision;
  }

  armRouteWatch(input: ArmRouteWatchInput): CaptainRouteRecord | undefined {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE captain_routes
         SET watch_state = 'watching',
             watch_merge_key = ?,
             watch_baseline_at = ?,
             watch_baseline_turn_id = ?,
             version = version + 1,
             updated_at = ?
         WHERE id = ? AND state = 'delivered' AND watch_state IS NULL`,
      )
      .run(
        input.watchMergeKey,
        input.watchBaselineAt,
        input.watchBaselineTurnId ?? null,
        now,
        input.routeId,
      );
    if (Number(res.changes) === 1) {
      // Refresh watch_baseline_at for sibling un-claimed watching routes in the same merge group
      // so consecutive dispatches share the latest baseline watermark even across restarts.
      this.db
        .prepare(
          `UPDATE captain_routes
           SET watch_baseline_at = ?,
               watch_baseline_turn_id = COALESCE(?, watch_baseline_turn_id),
               updated_at = ?
           WHERE watch_merge_key = ?
             AND watch_state = 'watching'
             AND callback_request_id IS NULL
             AND id != ?`,
        )
        .run(
          input.watchBaselineAt,
          input.watchBaselineTurnId ?? null,
          now,
          input.watchMergeKey,
          input.routeId,
        );
      this.bumpRevision();
    }
    const row = this.db.prepare('SELECT * FROM captain_routes WHERE id = ?').get(input.routeId) as
      | RawRouteRow
      | undefined;
    return row ? mapRouteRow(row) : undefined;
  }

  listWatchingRoutes(filter?: ListWatchingRoutesFilter): CaptainRouteRecord[] {
    const clauses: string[] = ["watch_state = 'watching'"];
    const params: Array<string | number> = [];
    if (filter?.captainId) {
      clauses.push('captain_id = ?');
      params.push(filter.captainId);
    }
    if (filter?.targetMatterId) {
      clauses.push('target_matter_id = ?');
      params.push(filter.targetMatterId);
    }
    if (filter?.watchMergeKey) {
      clauses.push('watch_merge_key = ?');
      params.push(filter.watchMergeKey);
    }
    const limit = Math.max(1, Math.min(500, filter?.limit ?? 200));
    params.push(limit);
    const rows = this.db
      .prepare(
        `SELECT * FROM captain_routes
         WHERE ${clauses.join(' AND ')}
         ORDER BY created_at ASC, id ASC
         LIMIT ?`,
      )
      .all(...params) as unknown as RawRouteRow[];
    return rows.map(mapRouteRow);
  }

  claimWatchingRoutesCallback(input: ClaimWatchingRoutesCallbackInput): CaptainRouteRecord[] {
    const ids = dedupeIds(input.routeIds);
    if (!ids.length) return [];
    const placeholders = ids.map(() => '?').join(', ');
    const now = new Date().toISOString();
    const setReqExpr = input.forceReplaceRequestId
      ? 'callback_request_id = ?'
      : 'callback_request_id = COALESCE(callback_request_id, ?)';
    const res = this.db
      .prepare(
        `UPDATE captain_routes
         SET ${setReqExpr},
             version = version + 1,
             updated_at = ?
         WHERE id IN (${placeholders}) AND watch_state = 'watching'`,
      )
      .run(input.callbackRequestId, now, ...ids);
    if (Number(res.changes) > 0) {
      this.bumpRevision();
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM captain_routes
         WHERE id IN (${placeholders}) AND watch_state = 'watching'
         ORDER BY created_at ASC, id ASC`,
      )
      .all(...ids) as unknown as RawRouteRow[];
    return rows.map(mapRouteRow);
  }

  settleWatchingRoutes(input: SettleWatchingRoutesInput): CaptainRouteRecord[] {
    const ids = dedupeIds(input.routeIds);
    const clauses: string[] = ["watch_state = 'watching'"];
    const params: string[] = [];
    if (ids.length) {
      clauses.push(`id IN (${ids.map(() => '?').join(', ')})`);
      params.push(...ids);
    }
    if (input.captainId) {
      clauses.push('captain_id = ?');
      params.push(input.captainId);
    }
    if (input.targetMatterId) {
      clauses.push('target_matter_id = ?');
      params.push(input.targetMatterId);
    }
    if (input.watchMergeKey) {
      clauses.push('watch_merge_key = ?');
      params.push(input.watchMergeKey);
    }
    if (clauses.length === 1) return [];

    const existing = this.db
      .prepare(
        `SELECT id FROM captain_routes
         WHERE ${clauses.join(' AND ')}
         ORDER BY created_at ASC, id ASC`,
      )
      .all(...params) as Array<{ id: string }>;
    if (!existing.length) return [];

    const targetIds = existing.map((r) => r.id);
    const placeholders = targetIds.map(() => '?').join(', ');
    const settledAt = input.settledAt ?? new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE captain_routes
         SET watch_state = 'settled',
             callback_outcome = ?,
             settled_at = ?,
             version = version + 1,
             updated_at = ?
         WHERE id IN (${placeholders}) AND watch_state = 'watching'`,
      )
      .run(input.callbackOutcome, settledAt, settledAt, ...targetIds);
    if (Number(res.changes) === 0) return [];
    this.bumpRevision();
    const settledRows = this.db
      .prepare(
        `SELECT * FROM captain_routes
         WHERE id IN (${placeholders})
         ORDER BY created_at ASC, id ASC`,
      )
      .all(...targetIds) as unknown as RawRouteRow[];
    return settledRows.map(mapRouteRow);
  }
}

export class PostgresCaptainRouteWatchRepo {
  private readonly db: PluginPostgresDatabaseContext;
  private readonly tables: CaptainPgTables;
  private readonly bumpRevision: () => Promise<number>;

  constructor(
    db: PluginPostgresDatabaseContext,
    tables: CaptainPgTables,
    bumpRevision: () => Promise<number>,
  ) {
    this.db = db;
    this.tables = tables;
    this.bumpRevision = bumpRevision;
  }

  async armRouteWatch(input: ArmRouteWatchInput): Promise<CaptainRouteRecord | undefined> {
    const now = new Date().toISOString();
    const res = await this.db.query<RawRouteRow>(
      `UPDATE ${this.tables.routes}
       SET watch_state = 'watching',
           watch_merge_key = $1,
           watch_baseline_at = $2,
           watch_baseline_turn_id = $3,
           version = version + 1,
           updated_at = $4
       WHERE id = $5 AND state = 'delivered' AND watch_state IS NULL
       RETURNING *`,
      [
        input.watchMergeKey,
        input.watchBaselineAt,
        input.watchBaselineTurnId ?? null,
        now,
        input.routeId,
      ],
    );
    if (res.rows[0]) {
      await this.db.query(
        `UPDATE ${this.tables.routes}
         SET watch_baseline_at = $1,
             watch_baseline_turn_id = COALESCE($2, watch_baseline_turn_id),
             updated_at = $3
         WHERE watch_merge_key = $4
           AND watch_state = 'watching'
           AND callback_request_id IS NULL
           AND id <> $5`,
        [
          input.watchBaselineAt,
          input.watchBaselineTurnId ?? null,
          now,
          input.watchMergeKey,
          input.routeId,
        ],
      );
      await this.bumpRevision();
      return mapRouteRow(res.rows[0]);
    }
    const existing = await this.db.query<RawRouteRow>(
      `SELECT * FROM ${this.tables.routes} WHERE id = $1`,
      [input.routeId],
    );
    return existing.rows[0] ? mapRouteRow(existing.rows[0]) : undefined;
  }

  async listWatchingRoutes(filter?: ListWatchingRoutesFilter): Promise<CaptainRouteRecord[]> {
    const clauses: string[] = ["watch_state = 'watching'"];
    const params: unknown[] = [];
    if (filter?.captainId) {
      params.push(filter.captainId);
      clauses.push(`captain_id = $${params.length}`);
    }
    if (filter?.targetMatterId) {
      params.push(filter.targetMatterId);
      clauses.push(`target_matter_id = $${params.length}`);
    }
    if (filter?.watchMergeKey) {
      params.push(filter.watchMergeKey);
      clauses.push(`watch_merge_key = $${params.length}`);
    }
    const limit = Math.max(1, Math.min(500, filter?.limit ?? 200));
    params.push(limit);
    const res = await this.db.query<RawRouteRow>(
      `SELECT * FROM ${this.tables.routes}
       WHERE ${clauses.join(' AND ')}
       ORDER BY created_at ASC, id ASC
       LIMIT $${params.length}`,
      params,
    );
    return res.rows.map(mapRouteRow);
  }

  async claimWatchingRoutesCallback(
    input: ClaimWatchingRoutesCallbackInput,
  ): Promise<CaptainRouteRecord[]> {
    const ids = dedupeIds(input.routeIds);
    if (!ids.length) return [];
    const now = new Date().toISOString();
    const params: unknown[] = [input.callbackRequestId, now];
    const placeholders = ids.map((id) => {
      params.push(id);
      return `$${params.length}`;
    });
    const setReqExpr = input.forceReplaceRequestId
      ? 'callback_request_id = $1'
      : 'callback_request_id = COALESCE(callback_request_id, $1)';
    const res = await this.db.query<RawRouteRow>(
      `UPDATE ${this.tables.routes}
       SET ${setReqExpr},
           version = version + 1,
           updated_at = $2
       WHERE id IN (${placeholders.join(', ')}) AND watch_state = 'watching'
       RETURNING *`,
      params,
    );
    if (res.rows.length > 0) {
      await this.bumpRevision();
    }
    return res.rows
      .map(mapRouteRow)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  async settleWatchingRoutes(input: SettleWatchingRoutesInput): Promise<CaptainRouteRecord[]> {
    const ids = dedupeIds(input.routeIds);
    const settledAt = input.settledAt ?? new Date().toISOString();
    const clauses: string[] = ["watch_state = 'watching'"];
    const params: unknown[] = [input.callbackOutcome, settledAt, settledAt];
    if (ids.length) {
      const placeholders = ids.map((id) => {
        params.push(id);
        return `$${params.length}`;
      });
      clauses.push(`id IN (${placeholders.join(', ')})`);
    }
    if (input.captainId) {
      params.push(input.captainId);
      clauses.push(`captain_id = $${params.length}`);
    }
    if (input.targetMatterId) {
      params.push(input.targetMatterId);
      clauses.push(`target_matter_id = $${params.length}`);
    }
    if (input.watchMergeKey) {
      params.push(input.watchMergeKey);
      clauses.push(`watch_merge_key = $${params.length}`);
    }
    if (clauses.length === 1) return [];

    const res = await this.db.query<RawRouteRow>(
      `UPDATE ${this.tables.routes}
       SET watch_state = 'settled',
           callback_outcome = $1,
           settled_at = $2,
           version = version + 1,
           updated_at = $3
       WHERE ${clauses.join(' AND ')}
       RETURNING *`,
      params,
    );
    if (res.rows.length > 0) {
      await this.bumpRevision();
    }
    return res.rows
      .map(mapRouteRow)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }
}
