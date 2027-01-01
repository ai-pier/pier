import type { DatabaseSync } from 'node:sqlite';
import type { PluginSubject } from '@ai-pier/core/plugin';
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
import {
  allocateNextCaptainGenerationSqlite,
  commitCaptainHandoverGenerationSqlite,
} from './sqlite-handover-tx.ts';

export class SqliteCaptainMetaRepo {
  private readonly db: DatabaseSync;
  private readonly bumpRevision: () => number;

  constructor(db: DatabaseSync, bumpRevision: () => number) {
    this.db = db;
    this.bumpRevision = bumpRevision;
  }

  createGeneration(input: CreateGenerationInput): CaptainGeneration {
    const now = new Date().toISOString();
    const channelOverrideJson = input.channelOverride
      ? JSON.stringify(input.channelOverride)
      : null;
    this.db
      .prepare(
        `INSERT INTO captain_generations (
           captain_id, generation, create_request_id, session_id, state,
           channel_override_json, seeded_at, retired_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(
        input.captainId,
        input.generation,
        input.createRequestId,
        input.sessionId ?? null,
        input.state,
        channelOverrideJson,
        input.seededAt ?? null,
        now,
        now,
      );
    return this.getGenerationByRequestId(input.createRequestId)!;
  }

  allocateNextGeneration(input: AllocateNextGenerationInput): AllocateNextGenerationResult {
    return allocateNextCaptainGenerationSqlite(this.db, input);
  }

  commitHandoverGeneration(input: CommitHandoverGenerationInput): CommitHandoverGenerationResult {
    return commitCaptainHandoverGenerationSqlite(this.db, this.bumpRevision, input);
  }

  getGenerationByRequestId(createRequestId: string): CaptainGeneration | undefined {
    const row = this.db
      .prepare('SELECT * FROM captain_generations WHERE create_request_id = ?')
      .get(createRequestId) as RawGenerationRow | undefined;
    return row ? mapGenerationRow(row) : undefined;
  }

  getGenerationBySessionId(sessionId: string): CaptainGeneration | undefined {
    const row = this.db
      .prepare('SELECT * FROM captain_generations WHERE session_id = ?')
      .get(sessionId) as RawGenerationRow | undefined;
    return row ? mapGenerationRow(row) : undefined;
  }

  listGenerations(captainId: string): CaptainGeneration[] {
    const rows = this.db
      .prepare('SELECT * FROM captain_generations WHERE captain_id = ? ORDER BY generation DESC')
      .all(captainId) as unknown as RawGenerationRow[];
    return rows.map(mapGenerationRow);
  }

  listAllCaptainSessionIds(): string[] {
    const rows = this.db
      .prepare(
        `SELECT session_id FROM captain_generations WHERE session_id IS NOT NULL
         UNION
         SELECT session_id FROM captains WHERE session_id IS NOT NULL`,
      )
      .all() as Array<{ session_id: string }>;
    return rows.map((r) => r.session_id);
  }

  updateGeneration(
    captainId: string,
    generation: number,
    patch: {
      sessionId?: string;
      state?: CaptainGenerationState;
      channelOverride?: CaptainChannelOverride | null;
      seededAt?: string;
      retiredAt?: string;
    },
  ): CaptainGeneration | undefined {
    const row = this.db
      .prepare('SELECT * FROM captain_generations WHERE captain_id = ? AND generation = ?')
      .get(captainId, generation) as RawGenerationRow | undefined;
    if (!row) return undefined;
    const current = mapGenerationRow(row);
    const now = new Date().toISOString();
    const nextOverrideJson =
      patch.channelOverride === undefined
        ? (row.channel_override_json ?? null)
        : patch.channelOverride === null
          ? null
          : JSON.stringify(patch.channelOverride);
    this.db
      .prepare(
        `UPDATE captain_generations
         SET session_id = ?, state = ?, channel_override_json = ?, seeded_at = ?, retired_at = ?, updated_at = ?
         WHERE captain_id = ? AND generation = ?`,
      )
      .run(
        patch.sessionId ?? current.sessionId ?? null,
        patch.state ?? current.state,
        nextOverrideJson,
        patch.seededAt ?? current.seededAt ?? null,
        patch.retiredAt ?? current.retiredAt ?? null,
        now,
        captainId,
        generation,
      );
    const updated = this.db
      .prepare('SELECT * FROM captain_generations WHERE captain_id = ? AND generation = ?')
      .get(captainId, generation) as unknown as RawGenerationRow;
    return mapGenerationRow(updated);
  }

  saveSubject(captainId: string, subject: PluginSubject): CaptainSubjectRecord {
    const now = new Date().toISOString();
    const metadataJson = subject.metadata ? JSON.stringify(subject.metadata) : null;
    this.db
      .prepare(
        `INSERT INTO captain_subjects (captain_id, subject_id, subject_role, subject_metadata, captured_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (captain_id) DO UPDATE SET
           subject_id = excluded.subject_id,
           subject_role = excluded.subject_role,
           subject_metadata = excluded.subject_metadata,
           captured_at = excluded.captured_at`,
      )
      .run(captainId, subject.id, subject.role, metadataJson, now);
    return this.getSubject(captainId)!;
  }

  getSubject(captainId: string): CaptainSubjectRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM captain_subjects WHERE captain_id = ?')
      .get(captainId) as RawSubjectRow | undefined;
    return row ? mapSubjectRow(row) : undefined;
  }

  listPolicies(captainId: string): CaptainPolicyEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM captain_policies WHERE captain_id = ? ORDER BY key ASC')
      .all(captainId) as unknown as RawPolicyRow[];
    return rows.map(mapPolicyRow);
  }

  upsertPolicy(captainId: string, key: string, value: string): CaptainPolicyEntry {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO captain_policies (captain_id, key, value, revision, updated_at)
         VALUES (?, ?, ?, 1, ?)
         ON CONFLICT (captain_id, key) DO UPDATE SET
           value = excluded.value,
           revision = captain_policies.revision + 1,
           updated_at = excluded.updated_at`,
      )
      .run(captainId, key, value, now);
    this.bumpRevision();
    const row = this.db
      .prepare('SELECT * FROM captain_policies WHERE captain_id = ? AND key = ?')
      .get(captainId, key) as unknown as RawPolicyRow;
    return mapPolicyRow(row);
  }

  deletePolicy(captainId: string, key: string): boolean {
    const res = this.db
      .prepare('DELETE FROM captain_policies WHERE captain_id = ? AND key = ?')
      .run(captainId, key);
    if (Number(res.changes) > 0) {
      this.bumpRevision();
      return true;
    }
    return false;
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
