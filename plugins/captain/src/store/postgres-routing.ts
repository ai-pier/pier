import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import type {
  CaptainChoiceRecord,
  CaptainChoiceState,
  CaptainRouteAction,
  CaptainRouteRecord,
  CaptainRouteState,
} from '../model.ts';
import type { CreateChoiceInput, CreateRouteInput, UpdateRouteInput } from './contract.ts';
import { mapChoiceRow, mapRouteRow, type RawChoiceRow, type RawRouteRow } from './mappers.ts';
import type { CaptainPgTables } from './migrations.ts';

export class PostgresCaptainRoutingRepo {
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

  async createRoute(
    input: CreateRouteInput,
  ): Promise<{ route: CaptainRouteRecord; created: boolean }> {
    const existing = await this.getRouteByKey(
      input.captainId,
      input.generation,
      input.sourceTurnId,
      input.itemKey,
    );
    if (existing) return { route: existing, created: false };

    const now = new Date().toISOString();
    const res = await this.db.query<RawRouteRow>(
      `INSERT INTO ${this.tables.routes} (
         id, captain_id, generation, source_turn_id, item_key, action, state,
         intent_ref, target_matter_id, target_session_id, request_id, version,
         created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 1, $12, $13)
       ON CONFLICT (captain_id, generation, source_turn_id, item_key) DO NOTHING
       RETURNING *`,
      [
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
      ],
    );
    if (res.rows[0]) {
      await this.bumpRevision();
      return { route: mapRouteRow(res.rows[0]), created: true };
    }
    const raced = (await this.getRouteByKey(
      input.captainId,
      input.generation,
      input.sourceTurnId,
      input.itemKey,
    ))!;
    return { route: raced, created: false };
  }

  async getRoute(id: string): Promise<CaptainRouteRecord | undefined> {
    const res = await this.db.query<RawRouteRow>(
      `SELECT * FROM ${this.tables.routes} WHERE id = $1`,
      [id],
    );
    return res.rows[0] ? mapRouteRow(res.rows[0]) : undefined;
  }

  async getRouteByKey(
    captainId: string,
    generation: number,
    sourceTurnId: string,
    itemKey: string,
  ): Promise<CaptainRouteRecord | undefined> {
    const res = await this.db.query<RawRouteRow>(
      `SELECT * FROM ${this.tables.routes}
       WHERE captain_id = $1 AND generation = $2 AND source_turn_id = $3 AND item_key = $4`,
      [captainId, generation, sourceTurnId, itemKey],
    );
    return res.rows[0] ? mapRouteRow(res.rows[0]) : undefined;
  }

  async getRouteByRequestId(requestId: string): Promise<CaptainRouteRecord | undefined> {
    const res = await this.db.query<RawRouteRow>(
      `SELECT * FROM ${this.tables.routes} WHERE request_id = $1`,
      [requestId],
    );
    return res.rows[0] ? mapRouteRow(res.rows[0]) : undefined;
  }

  async listRoutes(filter?: {
    captainId?: string;
    captainIds?: readonly string[];
    states?: readonly CaptainRouteState[];
    limit?: number;
  }): Promise<CaptainRouteRecord[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter?.captainId) {
      params.push(filter.captainId);
      clauses.push(`captain_id = $${params.length}`);
    }
    if (filter?.captainIds !== undefined) {
      const uniqueIds = [...new Set(filter.captainIds)];
      if (!uniqueIds.length) return [];
      const placeholders = uniqueIds.map((cid) => {
        params.push(cid);
        return `$${params.length}`;
      });
      clauses.push(`captain_id IN (${placeholders.join(', ')})`);
    }
    if (filter?.states?.length) {
      const placeholders = filter.states.map((state) => {
        params.push(state);
        return `$${params.length}`;
      });
      clauses.push(`state IN (${placeholders.join(', ')})`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(200, filter?.limit ?? 50));
    params.push(limit);
    const res = await this.db.query<RawRouteRow>(
      `SELECT * FROM ${this.tables.routes} ${where} ORDER BY created_at DESC LIMIT $${params.length}`,
      params,
    );
    return res.rows.map(mapRouteRow);
  }

  async claimRoute(
    id: string,
    expectedVersion: number,
    patch: {
      state: 'claimed' | 'dispatching';
      requestId?: string;
      action?: CaptainRouteAction;
      targetMatterId?: string;
      targetSessionId?: string;
    },
  ): Promise<CaptainRouteRecord | undefined> {
    const now = new Date().toISOString();
    const res = await this.db.query<RawRouteRow>(
      `UPDATE ${this.tables.routes}
       SET state = $1,
           request_id = COALESCE($2, request_id),
           action = COALESCE($3, action),
           target_matter_id = COALESCE($4, target_matter_id),
           target_session_id = COALESCE($5, target_session_id),
           version = version + 1,
           updated_at = $6
       WHERE id = $7 AND version = $8
       RETURNING *`,
      [
        patch.state,
        patch.requestId ?? null,
        patch.action ?? null,
        patch.targetMatterId ?? null,
        patch.targetSessionId ?? null,
        now,
        id,
        expectedVersion,
      ],
    );
    if (!res.rows[0]) return undefined;
    await this.bumpRevision();
    return mapRouteRow(res.rows[0]);
  }

  async updateRoute(id: string, patch: UpdateRouteInput): Promise<CaptainRouteRecord | undefined> {
    const current = await this.getRoute(id);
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

    const res = await this.db.query<RawRouteRow>(
      `UPDATE ${this.tables.routes}
       SET state = $1,
           action = $2,
           target_matter_id = $3,
           target_session_id = $4,
           request_id = $5,
           receipt_json = $6,
           error_code = $7,
           error_message = $8,
           version = version + 1,
           updated_at = $9
       WHERE id = $10 AND version = $11
       RETURNING *`,
      [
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
      ],
    );
    if (!res.rows[0]) return undefined;
    await this.bumpRevision();
    return mapRouteRow(res.rows[0]);
  }

  async createChoice(input: CreateChoiceInput): Promise<CaptainChoiceRecord> {
    const now = new Date().toISOString();
    const res = await this.db.query<RawChoiceRow>(
      `INSERT INTO ${this.tables.choices} (
         id, route_id, captain_id, source_turn_id, options_json,
         selected_option_id, reason, state, version, expires_at, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, NULL, $6, 'pending', 1, $7, $8, $9)
       RETURNING *`,
      [
        input.id,
        input.routeId,
        input.captainId,
        input.sourceTurnId,
        JSON.stringify(input.options),
        input.reason,
        input.expiresAt ?? null,
        now,
        now,
      ],
    );
    await this.bumpRevision();
    return mapChoiceRow(res.rows[0]!);
  }

  async getChoice(id: string): Promise<CaptainChoiceRecord | undefined> {
    const res = await this.db.query<RawChoiceRow>(
      `SELECT * FROM ${this.tables.choices} WHERE id = $1`,
      [id],
    );
    return res.rows[0] ? mapChoiceRow(res.rows[0]) : undefined;
  }

  async getPendingChoiceByRouteId(routeId: string): Promise<CaptainChoiceRecord | undefined> {
    const res = await this.db.query<RawChoiceRow>(
      `SELECT * FROM ${this.tables.choices} WHERE route_id = $1 AND state = 'pending'`,
      [routeId],
    );
    return res.rows[0] ? mapChoiceRow(res.rows[0]) : undefined;
  }

  async listChoices(filter?: {
    captainId?: string;
    captainIds?: readonly string[];
    state?: CaptainChoiceState;
    limit?: number;
  }): Promise<CaptainChoiceRecord[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter?.captainId) {
      params.push(filter.captainId);
      clauses.push(`captain_id = $${params.length}`);
    }
    if (filter?.captainIds !== undefined) {
      const uniqueIds = [...new Set(filter.captainIds)];
      if (!uniqueIds.length) return [];
      const placeholders = uniqueIds.map((cid) => {
        params.push(cid);
        return `$${params.length}`;
      });
      clauses.push(`captain_id IN (${placeholders.join(', ')})`);
    }
    if (filter?.state) {
      params.push(filter.state);
      clauses.push(`state = $${params.length}`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(200, filter?.limit ?? 100));
    params.push(limit);
    const res = await this.db.query<RawChoiceRow>(
      `SELECT * FROM ${this.tables.choices} ${where} ORDER BY created_at DESC LIMIT $${params.length}`,
      params,
    );
    return res.rows.map(mapChoiceRow);
  }

  async claimChoice(
    id: string,
    captainId: string,
    optionId: string,
    expectedVersion: number,
  ): Promise<CaptainChoiceRecord | undefined> {
    const now = new Date().toISOString();
    const res = await this.db.query<RawChoiceRow>(
      `UPDATE ${this.tables.choices}
       SET state = 'claimed',
           selected_option_id = $1,
           version = version + 1,
           updated_at = $2
       WHERE id = $3 AND captain_id = $4 AND state = 'pending' AND version = $5
       RETURNING *`,
      [optionId, now, id, captainId, expectedVersion],
    );
    if (!res.rows[0]) return undefined;
    await this.bumpRevision();
    return mapChoiceRow(res.rows[0]);
  }

  async settleChoice(
    id: string,
    expectedVersion: number,
    state: 'resolved' | 'cancelled' | 'expired',
  ): Promise<CaptainChoiceRecord | undefined> {
    const now = new Date().toISOString();
    const res = await this.db.query<RawChoiceRow>(
      `UPDATE ${this.tables.choices}
       SET state = $1, version = version + 1, updated_at = $2
       WHERE id = $3 AND version = $4
       RETURNING *`,
      [state, now, id, expectedVersion],
    );
    if (!res.rows[0]) return undefined;
    await this.bumpRevision();
    return mapChoiceRow(res.rows[0]);
  }
}
