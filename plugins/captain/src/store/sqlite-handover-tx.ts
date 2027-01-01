import type { DatabaseSync } from 'node:sqlite';
import type {
  AllocateNextGenerationInput,
  AllocateNextGenerationResult,
  CommitHandoverGenerationInput,
  CommitHandoverGenerationResult,
} from './contract.ts';
import {
  mapCaptainRow,
  mapGenerationRow,
  type RawCaptainRow,
  type RawGenerationRow,
} from './mappers.ts';

function rollbackSqliteTransaction(db: DatabaseSync): void {
  try {
    db.exec('ROLLBACK');
  } catch (rollbackErr) {
    console.warn(
      '[pier.captain] SQLite transaction rollback failed:',
      rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
    );
  }
}

export function allocateNextCaptainGenerationSqlite(
  db: DatabaseSync,
  input: AllocateNextGenerationInput,
): AllocateNextGenerationResult {
  db.exec('BEGIN IMMEDIATE');
  let settled = false;
  try {
    const captainRow = db
      .prepare('SELECT generation FROM captains WHERE id = ?')
      .get(input.captainId) as { generation: number | string } | undefined;
    if (!captainRow) {
      db.exec('ROLLBACK');
      settled = true;
      return { status: 'captain_not_found' };
    }
    const fromGeneration = Number(captainRow.generation);

    const existingByReq = db
      .prepare('SELECT * FROM captain_generations WHERE create_request_id = ?')
      .get(input.createRequestId) as RawGenerationRow | undefined;
    if (existingByReq) {
      db.exec('ROLLBACK');
      settled = true;
      return {
        status: 'existing_request',
        generation: mapGenerationRow(existingByReq),
        fromGeneration,
      };
    }

    const inFlightRow = db
      .prepare(
        "SELECT * FROM captain_generations WHERE captain_id = ? AND state = 'starting' ORDER BY generation DESC LIMIT 1",
      )
      .get(input.captainId) as RawGenerationRow | undefined;
    if (inFlightRow) {
      db.exec('ROLLBACK');
      settled = true;
      return {
        status: 'in_flight',
        generation: mapGenerationRow(inFlightRow),
        fromGeneration,
      };
    }

    const maxRow = db
      .prepare(
        'SELECT COALESCE(MAX(generation), 0) AS max_gen FROM captain_generations WHERE captain_id = ?',
      )
      .get(input.captainId) as { max_gen: number | string } | undefined;
    const nextGeneration = Math.max(fromGeneration, Number(maxRow?.max_gen ?? 0)) + 1;
    const now = new Date().toISOString();
    const channelOverrideJson = input.channelOverride
      ? JSON.stringify(input.channelOverride)
      : null;
    db.prepare(
      `INSERT INTO captain_generations (
         captain_id, generation, create_request_id, session_id, state,
         channel_override_json, seeded_at, retired_at, created_at, updated_at
       ) VALUES (?, ?, ?, NULL, 'starting', ?, NULL, NULL, ?, ?)`,
    ).run(input.captainId, nextGeneration, input.createRequestId, channelOverrideJson, now, now);

    const inserted = db
      .prepare('SELECT * FROM captain_generations WHERE captain_id = ? AND generation = ?')
      .get(input.captainId, nextGeneration) as unknown as RawGenerationRow;
    db.exec('COMMIT');
    settled = true;
    return {
      status: 'allocated',
      generation: mapGenerationRow(inserted),
      fromGeneration,
    };
  } catch (error) {
    if (!settled) rollbackSqliteTransaction(db);
    throw error;
  }
}

export function commitCaptainHandoverGenerationSqlite(
  db: DatabaseSync,
  bumpRevision: () => number,
  input: CommitHandoverGenerationInput,
): CommitHandoverGenerationResult {
  const now = input.now ?? new Date().toISOString();
  db.exec('BEGIN IMMEDIATE');
  let settled = false;
  try {
    const captainRow = db.prepare('SELECT * FROM captains WHERE id = ?').get(input.captainId) as
      | RawCaptainRow
      | undefined;
    if (!captainRow) {
      db.exec('ROLLBACK');
      settled = true;
      return { status: 'not_found' };
    }
    const targetGenRow = db
      .prepare('SELECT * FROM captain_generations WHERE captain_id = ? AND generation = ?')
      .get(input.captainId, input.targetGeneration) as RawGenerationRow | undefined;
    if (!targetGenRow) {
      db.exec('ROLLBACK');
      settled = true;
      return { status: 'not_found' };
    }

    const currentGeneration = Number(captainRow.generation);
    if (
      currentGeneration === input.targetGeneration &&
      captainRow.session_id === input.newSessionId &&
      targetGenRow.state === 'active'
    ) {
      db.prepare(
        `INSERT OR IGNORE INTO captain_turns (
           id, captain_id, generation, source_turn_id, input_request_id, input_ref, state, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
      ).run(
        input.initialTurn.id,
        input.captainId,
        input.targetGeneration,
        input.initialTurn.sourceTurnId,
        input.initialTurn.inputRequestId,
        input.initialTurn.inputRef,
        now,
        now,
      );
      db.exec('COMMIT');
      settled = true;
      return {
        status: 'already_committed',
        captain: mapCaptainRow(captainRow),
        generation: mapGenerationRow(targetGenRow),
      };
    }

    if (currentGeneration !== input.expectedFromGeneration) {
      db.exec('ROLLBACK');
      settled = true;
      return {
        status: 'conflict',
        reason: 'generation_mismatch',
        currentGeneration,
        expectedFromGeneration: input.expectedFromGeneration,
        captain: mapCaptainRow(captainRow),
      };
    }

    const isRecoverablePartialActive =
      targetGenRow.state === 'active' &&
      targetGenRow.session_id === input.newSessionId &&
      currentGeneration < input.targetGeneration;
    if (targetGenRow.state !== 'starting' && !isRecoverablePartialActive) {
      db.exec('ROLLBACK');
      settled = true;
      return {
        status: 'conflict',
        reason: 'invalid_generation_state',
        currentGeneration,
        expectedFromGeneration: input.expectedFromGeneration,
        captain: mapCaptainRow(captainRow),
      };
    }

    const conflictingGen = db
      .prepare(
        `SELECT captain_id, generation FROM captain_generations
         WHERE session_id = ? AND NOT (captain_id = ? AND generation = ?)`,
      )
      .get(input.newSessionId, input.captainId, input.targetGeneration) as
      | { captain_id: string; generation: number }
      | undefined;
    const conflictingCaptain = db
      .prepare('SELECT id FROM captains WHERE session_id = ? AND id <> ?')
      .get(input.newSessionId, input.captainId) as { id: string } | undefined;
    if (conflictingGen || conflictingCaptain) {
      db.exec('ROLLBACK');
      settled = true;
      return {
        status: 'conflict',
        reason: 'session_conflict',
        currentGeneration,
        expectedFromGeneration: input.expectedFromGeneration,
        captain: mapCaptainRow(captainRow),
      };
    }

    db.prepare(
      `UPDATE captain_generations
       SET state = 'retired', retired_at = COALESCE(retired_at, ?), updated_at = ?
       WHERE captain_id = ? AND generation <> ? AND (state = 'active' OR generation = ?)`,
    ).run(now, now, input.captainId, input.targetGeneration, input.expectedFromGeneration);

    const nextOverrideJson =
      input.channel.channelOverride === undefined
        ? (targetGenRow.channel_override_json ?? null)
        : input.channel.channelOverride === null
          ? null
          : JSON.stringify(input.channel.channelOverride);
    db.prepare(
      `UPDATE captain_generations
       SET session_id = ?, state = 'active', channel_override_json = ?,
           seeded_at = COALESCE(seeded_at, ?), updated_at = ?
       WHERE captain_id = ? AND generation = ?`,
    ).run(input.newSessionId, nextOverrideJson, now, now, input.captainId, input.targetGeneration);

    const capUpdate = db
      .prepare(
        `UPDATE captains
         SET agent = ?, provider = ?, model = ?, effort = ?, permission_mode = ?, cwd = ?,
             session_id = ?, generation = ?, version = version + 1, updated_at = ?
         WHERE workspace_id = ? AND owner_id = ? AND id = ? AND generation = ?`,
      )
      .run(
        input.channel.agent,
        input.channel.provider,
        input.channel.model,
        input.channel.effort,
        input.channel.permissionMode,
        input.channel.cwd,
        input.newSessionId,
        input.targetGeneration,
        now,
        captainRow.workspace_id,
        captainRow.owner_id,
        input.captainId,
        input.expectedFromGeneration,
      );
    if (Number(capUpdate.changes) !== 1) {
      db.exec('ROLLBACK');
      settled = true;
      return {
        status: 'conflict',
        reason: 'generation_mismatch',
        currentGeneration,
        expectedFromGeneration: input.expectedFromGeneration,
        captain: mapCaptainRow(captainRow),
      };
    }

    if (input.subject) {
      const metadataJson = input.subject.metadata ? JSON.stringify(input.subject.metadata) : null;
      db.prepare(
        `INSERT INTO captain_subjects (captain_id, subject_id, subject_role, subject_metadata, captured_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (captain_id) DO UPDATE SET
           subject_id = excluded.subject_id,
           subject_role = excluded.subject_role,
           subject_metadata = excluded.subject_metadata,
           captured_at = excluded.captured_at`,
      ).run(input.captainId, input.subject.id, input.subject.role, metadataJson, now);
    }

    db.prepare(
      `INSERT OR IGNORE INTO captain_turns (
         id, captain_id, generation, source_turn_id, input_request_id, input_ref, state, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
    ).run(
      input.initialTurn.id,
      input.captainId,
      input.targetGeneration,
      input.initialTurn.sourceTurnId,
      input.initialTurn.inputRequestId,
      input.initialTurn.inputRef,
      now,
      now,
    );

    bumpRevision();

    const updatedCaptain = db
      .prepare('SELECT * FROM captains WHERE id = ?')
      .get(input.captainId) as unknown as RawCaptainRow;
    const updatedGen = db
      .prepare('SELECT * FROM captain_generations WHERE captain_id = ? AND generation = ?')
      .get(input.captainId, input.targetGeneration) as unknown as RawGenerationRow;

    db.exec('COMMIT');
    settled = true;
    return {
      status: 'committed',
      captain: mapCaptainRow(updatedCaptain),
      generation: mapGenerationRow(updatedGen),
    };
  } catch (error) {
    if (!settled) rollbackSqliteTransaction(db);
    throw error;
  }
}
