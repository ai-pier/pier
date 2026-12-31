import type { DatabaseSync } from 'node:sqlite';
import type {
  CaptainChoiceRecord,
  CaptainChoiceState,
  CaptainRouteAction,
  CaptainRouteRecord,
  CaptainRouteState,
} from '../model.ts';
import type { CreateChoiceInput, CreateRouteInput, UpdateRouteInput } from './contract.ts';
import { mapChoiceRow, mapRouteRow, type RawChoiceRow, type RawRouteRow } from './mappers.ts';

export class SqliteCaptainRoutingRepo {
  private readonly db: DatabaseSync;
  private readonly bumpRevision: () => number;

  constructor(db: DatabaseSync, bumpRevision: () => number) {
    this.db = db;
    this.bumpRevision = bumpRevision;
  }

  createRoute(input: CreateRouteInput): { route: CaptainRouteRecord; created: boolean } {
    const existing = this.getRouteByKey(
      input.captainId,
      input.generation,
      input.sourceTurnId,
      input.itemKey,
    );
    if (existing) return { route: existing, created: false };

    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO captain_routes (
           id, captain_id, generation, source_turn_id, item_key, action, state,
           intent_ref, target_matter_id, target_session_id, request_id, version,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(
        input.id,
        input.captainId,
        input.generation,
        input.sourceTurnId,
        input.itemKey,
        input.action,
        input.state,
        input.intentRef,
        input.targetMatterId ?? null,
        input.targetSessionId ?? null,
        input.requestId ?? null,
        now,
        now,
      );
    if (Number(res.changes) > 0) {
      this.bumpRevision();
      return { route: this.getRoute(input.id)!, created: true };
    }
    const raced = this.getRouteByKey(
      input.captainId,
      input.generation,
      input.sourceTurnId,
      input.itemKey,
    )!;
    return { route: raced, created: false };
  }

  getRoute(id: string): CaptainRouteRecord | undefined {
    const row = this.db.prepare('SELECT * FROM captain_routes WHERE id = ?').get(id) as
      | RawRouteRow
      | undefined;
    return row ? mapRouteRow(row) : undefined;
  }

  getRouteByKey(
    captainId: string,
    generation: number,
    sourceTurnId: string,
    itemKey: string,
  ): CaptainRouteRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM captain_routes
         WHERE captain_id = ? AND generation = ? AND source_turn_id = ? AND item_key = ?`,
      )
      .get(captainId, generation, sourceTurnId, itemKey) as RawRouteRow | undefined;
    return row ? mapRouteRow(row) : undefined;
  }

  getRouteByRequestId(requestId: string): CaptainRouteRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM captain_routes WHERE request_id = ?')
      .get(requestId) as RawRouteRow | undefined;
    return row ? mapRouteRow(row) : undefined;
  }

  listRoutes(filter?: {
    captainId?: string;
    captainIds?: readonly string[];
    states?: readonly CaptainRouteState[];
    limit?: number;
  }): CaptainRouteRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.captainId) {
      clauses.push('captain_id = ?');
      params.push(filter.captainId);
    }
    if (filter?.captainIds !== undefined) {
      const uniqueIds = [...new Set(filter.captainIds)];
      if (!uniqueIds.length) return [];
      clauses.push(`captain_id IN (${uniqueIds.map(() => '?').join(', ')})`);
      params.push(...uniqueIds);
    }
    if (filter?.states?.length) {
      clauses.push(`state IN (${filter.states.map(() => '?').join(', ')})`);
      params.push(...filter.states);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(200, filter?.limit ?? 50));
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM captain_routes ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params) as unknown as RawRouteRow[];
    return rows.map(mapRouteRow);
  }

  claimRoute(
    id: string,
    expectedVersion: number,
    patch: {
      state: 'claimed' | 'dispatching';
      requestId?: string;
      action?: CaptainRouteAction;
      targetMatterId?: string;
      targetSessionId?: string;
    },
  ): CaptainRouteRecord | undefined {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE captain_routes
         SET state = ?,
             request_id = COALESCE(?, request_id),
             action = COALESCE(?, action),
             target_matter_id = COALESCE(?, target_matter_id),
             target_session_id = COALESCE(?, target_session_id),
             version = version + 1,
             updated_at = ?
         WHERE id = ? AND version = ?`,
      )
      .run(
        patch.state,
        patch.requestId ?? null,
        patch.action ?? null,
        patch.targetMatterId ?? null,
        patch.targetSessionId ?? null,
        now,
        id,
        expectedVersion,
      );
    if (Number(res.changes) !== 1) return undefined;
    this.bumpRevision();
    return this.getRoute(id);
  }

  updateRoute(id: string, patch: UpdateRouteInput): CaptainRouteRecord | undefined {
    const current = this.getRoute(id);
    if (!current || current.version !== patch.expectedVersion) return undefined;
    const now = new Date().toISOString();
    const nextState = patch.state ?? current.state;
    const nextAction = patch.action ?? current.action;
    const nextMatterId =
      patch.targetMatterId === undefined ? (current.targetMatterId ?? null) : patch.targetMatterId;
    const nextSessionId =
      patch.targetSessionId === undefined
        ? (current.targetSessionId ?? null)
        : patch.targetSessionId;
    const nextRequestId = patch.requestId ?? current.requestId ?? null;
    const nextReceiptJson =
      patch.receipt === undefined
        ? current.receipt
          ? JSON.stringify(current.receipt)
          : null
        : patch.receipt
          ? JSON.stringify(patch.receipt)
          : null;
    const nextErrorCode =
      patch.errorCode === undefined ? (current.errorCode ?? null) : patch.errorCode;
    const nextErrorMessage =
      patch.errorMessage === undefined ? (current.errorMessage ?? null) : patch.errorMessage;

    const res = this.db
      .prepare(
        `UPDATE captain_routes
         SET state = ?,
             action = ?,
             target_matter_id = ?,
             target_session_id = ?,
             request_id = ?,
             receipt_json = ?,
             error_code = ?,
             error_message = ?,
             version = version + 1,
             updated_at = ?
         WHERE id = ? AND version = ?`,
      )
      .run(
        nextState,
        nextAction,
        nextMatterId,
        nextSessionId,
        nextRequestId,
        nextReceiptJson,
        nextErrorCode,
        nextErrorMessage,
        now,
        id,
        patch.expectedVersion,
      );
    if (Number(res.changes) !== 1) return undefined;
    this.bumpRevision();
    return this.getRoute(id);
  }

  createChoice(input: CreateChoiceInput): CaptainChoiceRecord {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO captain_choices (
           id, route_id, captain_id, source_turn_id, options_json,
           selected_option_id, reason, state, version, expires_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, NULL, ?, 'pending', 1, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.routeId,
        input.captainId,
        input.sourceTurnId,
        JSON.stringify(input.options),
        input.reason,
        input.expiresAt ?? null,
        now,
        now,
      );
    this.bumpRevision();
    return this.getChoice(input.id)!;
  }

  getChoice(id: string): CaptainChoiceRecord | undefined {
    const row = this.db.prepare('SELECT * FROM captain_choices WHERE id = ?').get(id) as
      | RawChoiceRow
      | undefined;
    return row ? mapChoiceRow(row) : undefined;
  }

  getPendingChoiceByRouteId(routeId: string): CaptainChoiceRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM captain_choices WHERE route_id = ? AND state = 'pending'")
      .get(routeId) as RawChoiceRow | undefined;
    return row ? mapChoiceRow(row) : undefined;
  }

  listChoices(filter?: {
    captainId?: string;
    captainIds?: readonly string[];
    state?: CaptainChoiceState;
    limit?: number;
  }): CaptainChoiceRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.captainId) {
      clauses.push('captain_id = ?');
      params.push(filter.captainId);
    }
    if (filter?.captainIds !== undefined) {
      const uniqueIds = [...new Set(filter.captainIds)];
      if (!uniqueIds.length) return [];
      clauses.push(`captain_id IN (${uniqueIds.map(() => '?').join(', ')})`);
      params.push(...uniqueIds);
    }
    if (filter?.state) {
      clauses.push('state = ?');
      params.push(filter.state);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(200, filter?.limit ?? 100));
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM captain_choices ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params) as unknown as RawChoiceRow[];
    return rows.map(mapChoiceRow);
  }

  claimChoice(
    id: string,
    captainId: string,
    optionId: string,
    expectedVersion: number,
  ): CaptainChoiceRecord | undefined {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE captain_choices
         SET state = 'claimed',
             selected_option_id = ?,
             version = version + 1,
             updated_at = ?
         WHERE id = ? AND captain_id = ? AND state = 'pending' AND version = ?`,
      )
      .run(optionId, now, id, captainId, expectedVersion);
    if (Number(res.changes) !== 1) return undefined;
    this.bumpRevision();
    return this.getChoice(id);
  }

  settleChoice(
    id: string,
    expectedVersion: number,
    state: 'resolved' | 'cancelled' | 'expired',
  ): CaptainChoiceRecord | undefined {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE captain_choices
         SET state = ?, version = version + 1, updated_at = ?
         WHERE id = ? AND version = ?`,
      )
      .run(state, now, id, expectedVersion);
    if (Number(res.changes) !== 1) return undefined;
    this.bumpRevision();
    return this.getChoice(id);
  }
}
