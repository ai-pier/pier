import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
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
import type { CaptainPgTables } from './migrations.ts';

export async function allocateNextCaptainGenerationPostgres(
  db: PluginPostgresDatabaseContext,
  tables: CaptainPgTables,
  input: AllocateNextGenerationInput,
): Promise<AllocateNextGenerationResult> {
  return db.transaction(async (tx) => {
    const capRes = await tx.query<{ generation: number | string }>(
      `SELECT generation FROM ${tables.captains} WHERE id = $1 FOR UPDATE`,
      [input.captainId],
    );
    if (!capRes.rows[0]) return { status: 'captain_not_found' };
    const fromGeneration = Number(capRes.rows[0].generation);

    const existingByReq = await tx.query<RawGenerationRow>(
      `SELECT * FROM ${tables.generations} WHERE create_request_id = $1`,
      [input.createRequestId],
    );
    if (existingByReq.rows[0]) {
      return {
        status: 'existing_request',
        generation: mapGenerationRow(existingByReq.rows[0]),
        fromGeneration,
      };
    }

    const inFlightRes = await tx.query<RawGenerationRow>(
      `SELECT * FROM ${tables.generations}
       WHERE captain_id = $1 AND state = 'starting'
       ORDER BY generation DESC LIMIT 1`,
      [input.captainId],
    );
    if (inFlightRes.rows[0]) {
      return {
        status: 'in_flight',
        generation: mapGenerationRow(inFlightRes.rows[0]),
        fromGeneration,
      };
    }

    const maxRes = await tx.query<{ max_gen: number | string }>(
      `SELECT COALESCE(MAX(generation), 0) AS max_gen
       FROM ${tables.generations}
       WHERE captain_id = $1`,
      [input.captainId],
    );
    const nextGeneration = Math.max(fromGeneration, Number(maxRes.rows[0]?.max_gen ?? 0)) + 1;
    const now = new Date().toISOString();
    const channelOverrideJson = input.channelOverride
      ? JSON.stringify(input.channelOverride)
      : null;
    const inserted = await tx.query<RawGenerationRow>(
      `INSERT INTO ${tables.generations} (
         captain_id, generation, create_request_id, session_id, state,
         channel_override_json, seeded_at, retired_at, created_at, updated_at
       ) VALUES ($1, $2, $3, NULL, 'starting', $4, NULL, NULL, $5, $6)
       RETURNING *`,
      [input.captainId, nextGeneration, input.createRequestId, channelOverrideJson, now, now],
    );
    return {
      status: 'allocated',
      generation: mapGenerationRow(inserted.rows[0]!),
      fromGeneration,
    };
  });
}

export async function commitCaptainHandoverGenerationPostgres(
  db: PluginPostgresDatabaseContext,
  tables: CaptainPgTables,
  input: CommitHandoverGenerationInput,
): Promise<CommitHandoverGenerationResult> {
  const now = input.now ?? new Date().toISOString();
  return db.transaction(async (tx) => {
    const capRes = await tx.query<RawCaptainRow>(
      `SELECT * FROM ${tables.captains} WHERE id = $1 FOR UPDATE`,
      [input.captainId],
    );
    const captainRow = capRes.rows[0];
    if (!captainRow) return { status: 'not_found' };

    const genRes = await tx.query<RawGenerationRow>(
      `SELECT * FROM ${tables.generations}
       WHERE captain_id = $1 AND generation = $2 FOR UPDATE`,
      [input.captainId, input.targetGeneration],
    );
    const targetGenRow = genRes.rows[0];
    if (!targetGenRow) return { status: 'not_found' };

    const currentGeneration = Number(captainRow.generation);
    if (
      currentGeneration === input.targetGeneration &&
      captainRow.session_id === input.newSessionId &&
      targetGenRow.state === 'active'
    ) {
      await tx.query(
        `INSERT INTO ${tables.turns} (
           id, captain_id, generation, source_turn_id, input_request_id, input_ref, state, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, 'open', $7, $8)
         ON CONFLICT (input_request_id) DO NOTHING`,
        [
          input.initialTurn.id,
          input.captainId,
          input.targetGeneration,
          input.initialTurn.sourceTurnId,
          input.initialTurn.inputRequestId,
          input.initialTurn.inputRef,
          now,
          now,
        ],
      );
      return {
        status: 'already_committed',
        captain: mapCaptainRow(captainRow),
        generation: mapGenerationRow(targetGenRow),
      };
    }

    if (currentGeneration !== input.expectedFromGeneration) {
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
      return {
        status: 'conflict',
        reason: 'invalid_generation_state',
        currentGeneration,
        expectedFromGeneration: input.expectedFromGeneration,
        captain: mapCaptainRow(captainRow),
      };
    }

    const conflictingGen = await tx.query<{ captain_id: string }>(
      `SELECT captain_id FROM ${tables.generations}
       WHERE session_id = $1 AND NOT (captain_id = $2 AND generation = $3)
       LIMIT 1`,
      [input.newSessionId, input.captainId, input.targetGeneration],
    );
    const conflictingCap = await tx.query<{ id: string }>(
      `SELECT id FROM ${tables.captains}
       WHERE session_id = $1 AND id <> $2
       LIMIT 1`,
      [input.newSessionId, input.captainId],
    );
    if (conflictingGen.rows[0] || conflictingCap.rows[0]) {
      return {
        status: 'conflict',
        reason: 'session_conflict',
        currentGeneration,
        expectedFromGeneration: input.expectedFromGeneration,
        captain: mapCaptainRow(captainRow),
      };
    }

    await tx.query(
      `UPDATE ${tables.generations}
       SET state = 'retired', retired_at = COALESCE(retired_at, $1), updated_at = $2
       WHERE captain_id = $3 AND generation <> $4 AND (state = 'active' OR generation = $5)`,
      [now, now, input.captainId, input.targetGeneration, input.expectedFromGeneration],
    );

    const nextOverrideJson =
      input.channel.channelOverride === undefined
        ? (targetGenRow.channel_override_json ?? null)
        : input.channel.channelOverride === null
          ? null
          : JSON.stringify(input.channel.channelOverride);
    const updatedGenRes = await tx.query<RawGenerationRow>(
      `UPDATE ${tables.generations}
       SET session_id = $1, state = 'active', channel_override_json = $2,
           seeded_at = COALESCE(seeded_at, $3), updated_at = $4
       WHERE captain_id = $5 AND generation = $6
       RETURNING *`,
      [input.newSessionId, nextOverrideJson, now, now, input.captainId, input.targetGeneration],
    );

    const updatedCapRes = await tx.query<RawCaptainRow>(
      `UPDATE ${tables.captains}
       SET agent = $1, provider = $2, model = $3, effort = $4, permission_mode = $5, cwd = $6,
           session_id = $7, generation = $8, version = version + 1, updated_at = $9
       WHERE workspace_id = $10 AND owner_id = $11 AND id = $12 AND generation = $13
       RETURNING *`,
      [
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
      ],
    );
    if (!updatedCapRes.rows[0]) {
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
      await tx.query(
        `INSERT INTO ${tables.subjects} (captain_id, subject_id, subject_role, subject_metadata, captured_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (captain_id) DO UPDATE SET
           subject_id = EXCLUDED.subject_id,
           subject_role = EXCLUDED.subject_role,
           subject_metadata = EXCLUDED.subject_metadata,
           captured_at = EXCLUDED.captured_at`,
        [input.captainId, input.subject.id, input.subject.role, metadataJson, now],
      );
    }

    await tx.query(
      `INSERT INTO ${tables.turns} (
         id, captain_id, generation, source_turn_id, input_request_id, input_ref, state, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, 'open', $7, $8)
       ON CONFLICT (input_request_id) DO NOTHING`,
      [
        input.initialTurn.id,
        input.captainId,
        input.targetGeneration,
        input.initialTurn.sourceTurnId,
        input.initialTurn.inputRequestId,
        input.initialTurn.inputRef,
        now,
        now,
      ],
    );

    await tx.query(
      `INSERT INTO ${tables.meta} (key, value) VALUES ('revision', '2')
       ON CONFLICT (key) DO UPDATE SET value = ((${tables.meta}.value)::BIGINT + 1)::TEXT`,
    );

    return {
      status: 'committed',
      captain: mapCaptainRow(updatedCapRes.rows[0]),
      generation: mapGenerationRow(updatedGenRes.rows[0]!),
    };
  });
}
