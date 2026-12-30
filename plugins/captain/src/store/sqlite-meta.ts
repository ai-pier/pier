import type { DatabaseSync } from 'node:sqlite';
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

export class SqliteCaptainMetaRepo {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  createTurn(input: CreateTurnInput): CaptainTurnRecord {
    const existing = this.getTurnByRequestId(input.inputRequestId);
    if (existing) return existing;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO captain_turns (
           id, captain_id, generation, source_turn_id, input_request_id, input_ref, state, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.captainId,
        input.generation,
        input.sourceTurnId,
        input.inputRequestId,
        input.inputRef,
        input.state ?? 'open',
        now,
        now,
      );
    return this.getTurnByRequestId(input.inputRequestId)!;
  }

  getTurnByRequestId(inputRequestId: string): CaptainTurnRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM captain_turns WHERE input_request_id = ?')
      .get(inputRequestId) as RawTurnRow | undefined;
    return row ? mapTurnRow(row) : undefined;
  }

  getTurnBySourceTurnId(
    captainId: string,
    generation: number,
    sourceTurnId: string,
  ): CaptainTurnRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM captain_turns
         WHERE captain_id = ? AND generation = ? AND source_turn_id = ?
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(captainId, generation, sourceTurnId) as RawTurnRow | undefined;
    return row ? mapTurnRow(row) : undefined;
  }

  getLatestTurn(captainId: string, generation: number): CaptainTurnRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM captain_turns
         WHERE captain_id = ? AND generation = ?
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(captainId, generation) as RawTurnRow | undefined;
    return row ? mapTurnRow(row) : undefined;
  }

  updateTurnState(id: string, state: CaptainTurnState): CaptainTurnRecord | undefined {
    const now = new Date().toISOString();
    const res = this.db
      .prepare('UPDATE captain_turns SET state = ?, updated_at = ? WHERE id = ?')
      .run(state, now, id);
    if (Number(res.changes) !== 1) return undefined;
    const row = this.db
      .prepare('SELECT * FROM captain_turns WHERE id = ?')
      .get(id) as unknown as RawTurnRow;
    return mapTurnRow(row);
  }

  getCursor(workspaceId: string, consumer: string): CaptainCursorRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM captain_cursors WHERE workspace_id = ? AND consumer = ?')
      .get(workspaceId, consumer) as RawCursorRow | undefined;
    return row ? mapCursorRow(row) : undefined;
  }

  saveCursor(
    workspaceId: string,
    consumer: string,
    epoch: string,
    cursor: number,
  ): CaptainCursorRecord {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO captain_cursors (workspace_id, consumer, epoch, cursor, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (workspace_id, consumer) DO UPDATE SET
           epoch = excluded.epoch,
           cursor = excluded.cursor,
           updated_at = excluded.updated_at`,
      )
      .run(workspaceId, consumer, epoch, cursor, now);
    return this.getCursor(workspaceId, consumer)!;
  }

  recordOutbox(input: {
    eventKey: string;
    ownerId: string;
    type: CaptainEventType;
    resourceId: string;
    revision: number;
    payload: Record<string, unknown>;
  }): CaptainOutboxRecord {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO captain_outbox (
           event_key, owner_id, type, resource_id, revision, payload_json, state, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(
        input.eventKey,
        input.ownerId,
        input.type,
        input.resourceId,
        input.revision,
        JSON.stringify(input.payload),
        now,
        now,
      );
    const row = this.db
      .prepare('SELECT * FROM captain_outbox WHERE event_key = ?')
      .get(input.eventKey) as unknown as RawOutboxRow;
    return mapOutboxRow(row);
  }

  markOutboxPublished(eventKey: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare("UPDATE captain_outbox SET state = 'published', updated_at = ? WHERE event_key = ?")
      .run(now, eventKey);
  }
}
