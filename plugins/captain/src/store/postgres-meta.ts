import type { PluginPostgresDatabaseContext, PluginSubject } from '@ai-pier/core/plugin';
import type {
  CaptainChannelOverride,
  CaptainCursorRecord,
  CaptainEventType,
  CaptainGeneration,
  CaptainGenerationState,
  CaptainOutboxRecord,
  CaptainPolicyEntry,
  CaptainSubjectRecord,
  CaptainTurnRecord,
  CaptainTurnState,
} from '../model.ts';
import type {
  AllocateNextGenerationInput,
  AllocateNextGenerationResult,
  CommitHandoverGenerationInput,
  CommitHandoverGenerationResult,
  CreateGenerationInput,
  CreateTurnInput,
} from './contract.ts';
import {
  mapCursorRow,
  mapGenerationRow,
  mapOutboxRow,
  mapPolicyRow,
  mapSubjectRow,
  mapTurnRow,
  type RawCursorRow,
  type RawGenerationRow,
  type RawOutboxRow,
  type RawPolicyRow,
  type RawSubjectRow,
  type RawTurnRow,
} from './mappers.ts';
import type { CaptainPgTables } from './migrations.ts';
import {
  allocateNextCaptainGenerationPostgres,
  commitCaptainHandoverGenerationPostgres,
} from './postgres-handover-tx.ts';

export class PostgresCaptainMetaRepo {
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

  async createGeneration(input: CreateGenerationInput): Promise<CaptainGeneration> {
    const now = new Date().toISOString();
    const channelOverrideJson = input.channelOverride
      ? JSON.stringify(input.channelOverride)
      : null;
    const res = await this.db.query<RawGenerationRow>(
      `INSERT INTO ${this.tables.generations} (
         captain_id, generation, create_request_id, session_id, state,
         channel_override_json, seeded_at, retired_at, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, $8, $9)
       RETURNING *`,
      [
        input.captainId,
        input.generation,
        input.createRequestId,
        input.sessionId ?? null,
        input.state,
        channelOverrideJson,
        input.seededAt ?? null,
        now,
        now,
      ],
    );
    return mapGenerationRow(res.rows[0]!);
  }

  async allocateNextGeneration(
    input: AllocateNextGenerationInput,
  ): Promise<AllocateNextGenerationResult> {
    return allocateNextCaptainGenerationPostgres(this.db, this.tables, input);
  }

  async commitHandoverGeneration(
    input: CommitHandoverGenerationInput,
  ): Promise<CommitHandoverGenerationResult> {
    return commitCaptainHandoverGenerationPostgres(this.db, this.tables, input);
  }

  async getGenerationByRequestId(createRequestId: string): Promise<CaptainGeneration | undefined> {
    const res = await this.db.query<RawGenerationRow>(
      `SELECT * FROM ${this.tables.generations} WHERE create_request_id = $1`,
      [createRequestId],
    );
    return res.rows[0] ? mapGenerationRow(res.rows[0]) : undefined;
  }

  async getGenerationBySessionId(sessionId: string): Promise<CaptainGeneration | undefined> {
    const res = await this.db.query<RawGenerationRow>(
      `SELECT * FROM ${this.tables.generations} WHERE session_id = $1`,
      [sessionId],
    );
    return res.rows[0] ? mapGenerationRow(res.rows[0]) : undefined;
  }

  async listGenerations(captainId: string): Promise<CaptainGeneration[]> {
    const res = await this.db.query<RawGenerationRow>(
      `SELECT * FROM ${this.tables.generations} WHERE captain_id = $1 ORDER BY generation DESC`,
      [captainId],
    );
    return res.rows.map(mapGenerationRow);
  }

  async listAllCaptainSessionIds(): Promise<string[]> {
    const res = await this.db.query<{ session_id: string }>(
      `SELECT session_id FROM ${this.tables.generations} WHERE session_id IS NOT NULL
       UNION
       SELECT session_id FROM ${this.tables.captains} WHERE session_id IS NOT NULL`,
    );
    return res.rows.map((r) => r.session_id);
  }

  async updateGeneration(
    captainId: string,
    generation: number,
    patch: {
      sessionId?: string;
      state?: CaptainGenerationState;
      channelOverride?: CaptainChannelOverride | null;
      seededAt?: string;
      retiredAt?: string;
    },
  ): Promise<CaptainGeneration | undefined> {
    const existing = await this.db.query<RawGenerationRow>(
      `SELECT * FROM ${this.tables.generations} WHERE captain_id = $1 AND generation = $2`,
      [captainId, generation],
    );
    if (!existing.rows[0]) return undefined;
    const current = mapGenerationRow(existing.rows[0]);
    const now = new Date().toISOString();
    const nextOverrideJson =
      patch.channelOverride === undefined
        ? (existing.rows[0].channel_override_json ?? null)
        : patch.channelOverride === null
          ? null
          : JSON.stringify(patch.channelOverride);
    const res = await this.db.query<RawGenerationRow>(
      `UPDATE ${this.tables.generations}
       SET session_id = $1, state = $2, channel_override_json = $3, seeded_at = $4, retired_at = $5, updated_at = $6
       WHERE captain_id = $7 AND generation = $8
       RETURNING *`,
      [
        patch.sessionId ?? current.sessionId ?? null,
        patch.state ?? current.state,
        nextOverrideJson,
        patch.seededAt ?? current.seededAt ?? null,
        patch.retiredAt ?? current.retiredAt ?? null,
        now,
        captainId,
        generation,
      ],
    );
    return res.rows[0] ? mapGenerationRow(res.rows[0]) : undefined;
  }

  async saveSubject(captainId: string, subject: PluginSubject): Promise<CaptainSubjectRecord> {
    const now = new Date().toISOString();
    const metadataJson = subject.metadata ? JSON.stringify(subject.metadata) : null;
    const res = await this.db.query<RawSubjectRow>(
      `INSERT INTO ${this.tables.subjects} (captain_id, subject_id, subject_role, subject_metadata, captured_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (captain_id) DO UPDATE SET
         subject_id = EXCLUDED.subject_id,
         subject_role = EXCLUDED.subject_role,
         subject_metadata = EXCLUDED.subject_metadata,
         captured_at = EXCLUDED.captured_at
       RETURNING *`,
      [captainId, subject.id, subject.role, metadataJson, now],
    );
    return mapSubjectRow(res.rows[0]!);
  }

  async getSubject(captainId: string): Promise<CaptainSubjectRecord | undefined> {
    const res = await this.db.query<RawSubjectRow>(
      `SELECT * FROM ${this.tables.subjects} WHERE captain_id = $1`,
      [captainId],
    );
    return res.rows[0] ? mapSubjectRow(res.rows[0]) : undefined;
  }

  async listPolicies(captainId: string): Promise<CaptainPolicyEntry[]> {
    const res = await this.db.query<RawPolicyRow>(
      `SELECT * FROM ${this.tables.policies} WHERE captain_id = $1 ORDER BY key ASC`,
      [captainId],
    );
    return res.rows.map(mapPolicyRow);
  }

  async upsertPolicy(captainId: string, key: string, value: string): Promise<CaptainPolicyEntry> {
    const now = new Date().toISOString();
    const res = await this.db.query<RawPolicyRow>(
      `INSERT INTO ${this.tables.policies} (captain_id, key, value, revision, updated_at)
       VALUES ($1, $2, $3, 1, $4)
       ON CONFLICT (captain_id, key) DO UPDATE SET
         value = EXCLUDED.value,
         revision = ${this.tables.policies}.revision + 1,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [captainId, key, value, now],
    );
    await this.bumpRevision();
    return mapPolicyRow(res.rows[0]!);
  }

  async deletePolicy(captainId: string, key: string): Promise<boolean> {
    const res = await this.db.query(
      `DELETE FROM ${this.tables.policies} WHERE captain_id = $1 AND key = $2`,
      [captainId, key],
    );
    if ((res.rowCount ?? 0) > 0) {
      await this.bumpRevision();
      return true;
    }
    return false;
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
