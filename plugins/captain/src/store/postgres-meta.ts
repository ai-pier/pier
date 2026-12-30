import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import type {
  CaptainCursorRecord,
  CaptainEventType,
  CaptainOutboxRecord,
  CaptainTurnRecord,
  CaptainTurnState,
} from '../model.ts';
import type { CreateTurnInput } from './contract.ts';
import {
  mapCursorRow,
  mapOutboxRow,
  mapTurnRow,
  type RawCursorRow,
  type RawOutboxRow,
  type RawTurnRow,
} from './mappers.ts';
import type { CaptainPgTables } from './migrations.ts';

export class PostgresCaptainMetaRepo {
  private readonly db: PluginPostgresDatabaseContext;
  private readonly tables: CaptainPgTables;

  constructor(db: PluginPostgresDatabaseContext, tables: CaptainPgTables) {
    this.db = db;
    this.tables = tables;
  }

  async createTurn(input: CreateTurnInput): Promise<CaptainTurnRecord> {
    const existing = await this.getTurnByRequestId(input.inputRequestId);
    if (existing) return existing;
    const now = new Date().toISOString();
    await this.db.query(
      `INSERT INTO ${this.tables.turns} (
         id, captain_id, generation, source_turn_id, input_request_id, input_ref, state, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (input_request_id) DO NOTHING`,
      [
        input.id,
        input.captainId,
        input.generation,
        input.sourceTurnId,
        input.inputRequestId,
        input.inputRef,
        input.state ?? 'open',
        now,
        now,
      ],
    );
    return (await this.getTurnByRequestId(input.inputRequestId))!;
  }

  async getTurnByRequestId(inputRequestId: string): Promise<CaptainTurnRecord | undefined> {
    const res = await this.db.query<RawTurnRow>(
      `SELECT * FROM ${this.tables.turns} WHERE input_request_id = $1`,
      [inputRequestId],
    );
    return res.rows[0] ? mapTurnRow(res.rows[0]) : undefined;
  }

  async getTurnBySourceTurnId(
    captainId: string,
    generation: number,
    sourceTurnId: string,
  ): Promise<CaptainTurnRecord | undefined> {
    const res = await this.db.query<RawTurnRow>(
      `SELECT * FROM ${this.tables.turns}
       WHERE captain_id = $1 AND generation = $2 AND source_turn_id = $3
       ORDER BY created_at DESC LIMIT 1`,
      [captainId, generation, sourceTurnId],
    );
    return res.rows[0] ? mapTurnRow(res.rows[0]) : undefined;
  }

  async getLatestTurn(
    captainId: string,
    generation: number,
  ): Promise<CaptainTurnRecord | undefined> {
    const res = await this.db.query<RawTurnRow>(
      `SELECT * FROM ${this.tables.turns}
       WHERE captain_id = $1 AND generation = $2
       ORDER BY created_at DESC LIMIT 1`,
      [captainId, generation],
    );
    return res.rows[0] ? mapTurnRow(res.rows[0]) : undefined;
  }

  async updateTurnState(
    id: string,
    state: CaptainTurnState,
  ): Promise<CaptainTurnRecord | undefined> {
    const now = new Date().toISOString();
    const res = await this.db.query<RawTurnRow>(
      `UPDATE ${this.tables.turns} SET state = $1, updated_at = $2 WHERE id = $3 RETURNING *`,
      [state, now, id],
    );
    return res.rows[0] ? mapTurnRow(res.rows[0]) : undefined;
  }

  async getCursor(workspaceId: string, consumer: string): Promise<CaptainCursorRecord | undefined> {
    const res = await this.db.query<RawCursorRow>(
      `SELECT * FROM ${this.tables.cursors} WHERE workspace_id = $1 AND consumer = $2`,
      [workspaceId, consumer],
    );
    return res.rows[0] ? mapCursorRow(res.rows[0]) : undefined;
  }

  async saveCursor(
    workspaceId: string,
    consumer: string,
    epoch: string,
    cursor: number,
  ): Promise<CaptainCursorRecord> {
    const now = new Date().toISOString();
    const res = await this.db.query<RawCursorRow>(
      `INSERT INTO ${this.tables.cursors} (workspace_id, consumer, epoch, cursor, updated_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (workspace_id, consumer) DO UPDATE SET
         epoch = EXCLUDED.epoch,
         cursor = EXCLUDED.cursor,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [workspaceId, consumer, epoch, cursor, now],
    );
    return mapCursorRow(res.rows[0]!);
  }

  async recordOutbox(input: {
    eventKey: string;
    ownerId: string;
    type: CaptainEventType;
    resourceId: string;
    revision: number;
    payload: Record<string, unknown>;
  }): Promise<CaptainOutboxRecord> {
    const now = new Date().toISOString();
    await this.db.query(
      `INSERT INTO ${this.tables.outbox} (
         event_key, owner_id, type, resource_id, revision, payload_json, state, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7, $8)
       ON CONFLICT (event_key) DO NOTHING`,
      [
        input.eventKey,
        input.ownerId,
        input.type,
        input.resourceId,
        input.revision,
        JSON.stringify(input.payload),
        now,
        now,
      ],
    );
    const res = await this.db.query<RawOutboxRow>(
      `SELECT * FROM ${this.tables.outbox} WHERE event_key = $1`,
      [input.eventKey],
    );
    return mapOutboxRow(res.rows[0]!);
  }

  async markOutboxPublished(eventKey: string): Promise<void> {
    const now = new Date().toISOString();
    await this.db.query(
      `UPDATE ${this.tables.outbox} SET state = 'published', updated_at = $1 WHERE event_key = $2`,
      [now, eventKey],
    );
  }
}
