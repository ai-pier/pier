import type { DatabaseSync } from 'node:sqlite';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import type { CaptainWatchCursorRecord, CaptainWatchScopeKind } from '../model.ts';
import type { CaptainPgTables } from './migrations.ts';

export interface ListWatchCursorsFilter {
  captainId?: string;
  onlyPending?: boolean;
  limit?: number;
}

export interface UpsertWatchCursorInput {
  captainId: string;
  sessionId: string;
  scopeKind: CaptainWatchScopeKind;
  matterId?: string | null;
  lastNotifiedTurnId?: string | null;
  lastNotifiedAt?: string | null;
  pendingCallbackRequestId?: string | null;
  pendingOutcome?: 'completed' | 'failed' | null;
}

export interface ClaimWatchCursorPendingInput {
  captainId: string;
  sessionId: string;
  scopeKind: CaptainWatchScopeKind;
  matterId?: string;
  callbackRequestId: string;
  outcome: 'completed' | 'failed';
  forceReplaceRequestId?: boolean;
}

export interface SettleWatchCursorInput {
  captainId: string;
  sessionId: string;
  scopeKind: CaptainWatchScopeKind;
  matterId?: string;
  lastNotifiedTurnId?: string;
  lastNotifiedAt: string;
}

export interface CaptainWatchCursorStore {
  getWatchCursor(
    captainId: string,
    sessionId: string,
  ): CaptainWatchCursorRecord | undefined | Promise<CaptainWatchCursorRecord | undefined>;
  listWatchCursors(
    filter?: ListWatchCursorsFilter,
  ): CaptainWatchCursorRecord[] | Promise<CaptainWatchCursorRecord[]>;
  upsertWatchCursor(
    input: UpsertWatchCursorInput,
  ): CaptainWatchCursorRecord | Promise<CaptainWatchCursorRecord>;
  claimWatchCursorPending(
    input: ClaimWatchCursorPendingInput,
  ): CaptainWatchCursorRecord | Promise<CaptainWatchCursorRecord>;
  settleWatchCursor(
    input: SettleWatchCursorInput,
  ): CaptainWatchCursorRecord | Promise<CaptainWatchCursorRecord>;
}

interface RawWatchCursorRow extends Record<string, unknown> {
  captain_id: string;
  session_id: string;
  scope_kind: string;
  matter_id: string | null;
  last_notified_turn_id: string | null;
  last_notified_at: string | null;
  pending_callback_request_id: string | null;
  pending_outcome: string | null;
  updated_at: string;
}

function mapWatchCursorRow(row: RawWatchCursorRow): CaptainWatchCursorRecord {
  return {
    captainId: row.captain_id,
    sessionId: row.session_id,
    scopeKind: row.scope_kind === 'matter_lead' ? 'matter_lead' : 'standalone',
    ...(row.matter_id && { matterId: row.matter_id }),
    ...(row.last_notified_turn_id && { lastNotifiedTurnId: row.last_notified_turn_id }),
    ...(row.last_notified_at && { lastNotifiedAt: row.last_notified_at }),
    ...(row.pending_callback_request_id && {
      pendingCallbackRequestId: row.pending_callback_request_id,
    }),
    ...(row.pending_outcome && {
      pendingOutcome: row.pending_outcome === 'failed' ? 'failed' : 'completed',
    }),
    updatedAt: row.updated_at,
  };
}

export class SqliteCaptainWatchCursorRepo {
  private readonly db: DatabaseSync;
  private readonly bumpRevision: () => number;

  constructor(db: DatabaseSync, bumpRevision: () => number) {
    this.db = db;
    this.bumpRevision = bumpRevision;
  }

  getWatchCursor(captainId: string, sessionId: string): CaptainWatchCursorRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM captain_watch_cursors WHERE captain_id = ? AND session_id = ?')
      .get(captainId, sessionId) as RawWatchCursorRow | undefined;
    return row ? mapWatchCursorRow(row) : undefined;
  }

  listWatchCursors(filter?: ListWatchCursorsFilter): CaptainWatchCursorRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.captainId) {
      clauses.push('captain_id = ?');
      params.push(filter.captainId);
    }
    if (filter?.onlyPending) {
      clauses.push('pending_callback_request_id IS NOT NULL');
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(500, filter?.limit ?? 200));
    params.push(limit);
    const rows = this.db
      .prepare(
        `SELECT * FROM captain_watch_cursors ${where} ORDER BY updated_at ASC, session_id ASC LIMIT ?`,
      )
      .all(...params) as unknown as RawWatchCursorRow[];
    return rows.map(mapWatchCursorRow);
  }

  upsertWatchCursor(input: UpsertWatchCursorInput): CaptainWatchCursorRecord {
    const existing = this.getWatchCursor(input.captainId, input.sessionId);
    const now = new Date().toISOString();
    const matterId = input.matterId === undefined ? (existing?.matterId ?? null) : input.matterId;
    const lastTurnId =
      input.lastNotifiedTurnId === undefined
        ? (existing?.lastNotifiedTurnId ?? null)
        : input.lastNotifiedTurnId;
    const lastAt =
      input.lastNotifiedAt === undefined
        ? (existing?.lastNotifiedAt ?? null)
        : input.lastNotifiedAt;
    const pendingReqId =
      input.pendingCallbackRequestId === undefined
        ? (existing?.pendingCallbackRequestId ?? null)
        : input.pendingCallbackRequestId;
    const pendingOutcome =
      input.pendingOutcome === undefined
        ? (existing?.pendingOutcome ?? null)
        : input.pendingOutcome;

    this.db
      .prepare(
        `INSERT INTO captain_watch_cursors (
           captain_id, session_id, scope_kind, matter_id, last_notified_turn_id,
           last_notified_at, pending_callback_request_id, pending_outcome, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (captain_id, session_id) DO UPDATE SET
           scope_kind = excluded.scope_kind,
           matter_id = excluded.matter_id,
           last_notified_turn_id = excluded.last_notified_turn_id,
           last_notified_at = excluded.last_notified_at,
           pending_callback_request_id = excluded.pending_callback_request_id,
           pending_outcome = excluded.pending_outcome,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.captainId,
        input.sessionId,
        input.scopeKind,
        matterId,
        lastTurnId,
        lastAt,
        pendingReqId,
        pendingOutcome,
        now,
      );
    this.bumpRevision();
    return this.getWatchCursor(input.captainId, input.sessionId)!;
  }

  claimWatchCursorPending(input: ClaimWatchCursorPendingInput): CaptainWatchCursorRecord {
    const existing = this.getWatchCursor(input.captainId, input.sessionId);
    const effectiveReqId =
      !input.forceReplaceRequestId && existing?.pendingCallbackRequestId
        ? existing.pendingCallbackRequestId
        : input.callbackRequestId;
    return this.upsertWatchCursor({
      captainId: input.captainId,
      sessionId: input.sessionId,
      scopeKind: input.scopeKind,
      ...(input.matterId !== undefined && { matterId: input.matterId }),
      pendingCallbackRequestId: effectiveReqId,
      pendingOutcome: input.outcome,
    });
  }

  settleWatchCursor(input: SettleWatchCursorInput): CaptainWatchCursorRecord {
    return this.upsertWatchCursor({
      captainId: input.captainId,
      sessionId: input.sessionId,
      scopeKind: input.scopeKind,
      ...(input.matterId !== undefined && { matterId: input.matterId }),
      ...(input.lastNotifiedTurnId !== undefined && {
        lastNotifiedTurnId: input.lastNotifiedTurnId,
      }),
      lastNotifiedAt: input.lastNotifiedAt,
      pendingCallbackRequestId: null,
      pendingOutcome: null,
    });
  }
}

export class PostgresCaptainWatchCursorRepo {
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

  async getWatchCursor(
    captainId: string,
    sessionId: string,
  ): Promise<CaptainWatchCursorRecord | undefined> {
    const res = await this.db.query<RawWatchCursorRow>(
      `SELECT * FROM ${this.tables.watchCursors} WHERE captain_id = $1 AND session_id = $2`,
      [captainId, sessionId],
    );
    return res.rows[0] ? mapWatchCursorRow(res.rows[0]) : undefined;
  }

  async listWatchCursors(filter?: ListWatchCursorsFilter): Promise<CaptainWatchCursorRecord[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter?.captainId) {
      params.push(filter.captainId);
      clauses.push(`captain_id = $${params.length}`);
    }
    if (filter?.onlyPending) {
      clauses.push('pending_callback_request_id IS NOT NULL');
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(500, filter?.limit ?? 200));
    params.push(limit);
    const res = await this.db.query<RawWatchCursorRow>(
      `SELECT * FROM ${this.tables.watchCursors} ${where} ORDER BY updated_at ASC, session_id ASC LIMIT $${params.length}`,
      params,
    );
    return res.rows.map(mapWatchCursorRow);
  }

  async upsertWatchCursor(input: UpsertWatchCursorInput): Promise<CaptainWatchCursorRecord> {
    const existing = await this.getWatchCursor(input.captainId, input.sessionId);
    const now = new Date().toISOString();
    const matterId = input.matterId === undefined ? (existing?.matterId ?? null) : input.matterId;
    const lastTurnId =
      input.lastNotifiedTurnId === undefined
        ? (existing?.lastNotifiedTurnId ?? null)
        : input.lastNotifiedTurnId;
    const lastAt =
      input.lastNotifiedAt === undefined
        ? (existing?.lastNotifiedAt ?? null)
        : input.lastNotifiedAt;
    const pendingReqId =
      input.pendingCallbackRequestId === undefined
        ? (existing?.pendingCallbackRequestId ?? null)
        : input.pendingCallbackRequestId;
    const pendingOutcome =
      input.pendingOutcome === undefined
        ? (existing?.pendingOutcome ?? null)
        : input.pendingOutcome;

    const res = await this.db.query<RawWatchCursorRow>(
      `INSERT INTO ${this.tables.watchCursors} (
         captain_id, session_id, scope_kind, matter_id, last_notified_turn_id,
         last_notified_at, pending_callback_request_id, pending_outcome, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (captain_id, session_id) DO UPDATE SET
         scope_kind = EXCLUDED.scope_kind,
         matter_id = EXCLUDED.matter_id,
         last_notified_turn_id = EXCLUDED.last_notified_turn_id,
         last_notified_at = EXCLUDED.last_notified_at,
         pending_callback_request_id = EXCLUDED.pending_callback_request_id,
         pending_outcome = EXCLUDED.pending_outcome,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [
        input.captainId,
        input.sessionId,
        input.scopeKind,
        matterId,
        lastTurnId,
        lastAt,
        pendingReqId,
        pendingOutcome,
        now,
      ],
    );
    await this.bumpRevision();
    return mapWatchCursorRow(res.rows[0]!);
  }

  async claimWatchCursorPending(
    input: ClaimWatchCursorPendingInput,
  ): Promise<CaptainWatchCursorRecord> {
    const existing = await this.getWatchCursor(input.captainId, input.sessionId);
    const effectiveReqId =
      !input.forceReplaceRequestId && existing?.pendingCallbackRequestId
        ? existing.pendingCallbackRequestId
        : input.callbackRequestId;
    return this.upsertWatchCursor({
      captainId: input.captainId,
      sessionId: input.sessionId,
      scopeKind: input.scopeKind,
      ...(input.matterId !== undefined && { matterId: input.matterId }),
      pendingCallbackRequestId: effectiveReqId,
      pendingOutcome: input.outcome,
    });
  }

  async settleWatchCursor(input: SettleWatchCursorInput): Promise<CaptainWatchCursorRecord> {
    return this.upsertWatchCursor({
      captainId: input.captainId,
      sessionId: input.sessionId,
      scopeKind: input.scopeKind,
      ...(input.matterId !== undefined && { matterId: input.matterId }),
      ...(input.lastNotifiedTurnId !== undefined && {
        lastNotifiedTurnId: input.lastNotifiedTurnId,
      }),
      lastNotifiedAt: input.lastNotifiedAt,
      pendingCallbackRequestId: null,
      pendingOutcome: null,
    });
  }
}
