import type { PluginPostgresDatabaseContext, PluginSqlExecutor } from '@ai-pier/core/plugin';
import type { SuccessionProposal, SuccessionProposalStatus } from './model.ts';
import {
  clampMonotonicCreatedAt,
  isActiveProposalUniqueViolation,
  isClaimTargetEligible,
  isManuallyResumableProposal,
  isResumableFailedProposal,
  latestProposalNotExistsSql,
  mapProposalRow,
  type ProposalRow,
} from './store-helpers.ts';
import type {
  ClaimProposalOptions,
  CreateAutoProposalOptions,
  CreateAutoProposalResult,
  CreateManualProposalOptions,
  CreateProposalInput,
} from './store-types.ts';

export async function insertPostgresProposalRow(
  exec: PluginSqlExecutor,
  proposalsTable: string,
  input: CreateProposalInput,
): Promise<SuccessionProposal> {
  const now = input.createdAt ?? new Date().toISOString();
  const res = await exec.query<ProposalRow>(
    `INSERT INTO ${proposalsTable} (
       id, session_id, group_id, group_title, owner_id, status, reason,
       profile_id, profile_mode, calibration_status,
       triggered_reasons_json, health_snapshot_json, reminded_at, auto_execute_at,
       execution_request_id, failure_count, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, 'reminded', $6, $7, $8, $9, $10, $11, $12, $13, $14, 0, $15, $16)
     RETURNING *`,
    [
      input.id,
      input.sessionId,
      input.groupId,
      input.groupTitle,
      input.ownerId ?? null,
      input.reason,
      input.profileId ?? null,
      input.profileMode ?? null,
      input.calibrationStatus ?? null,
      JSON.stringify(input.triggeredReasons),
      input.healthSnapshot ? JSON.stringify(input.healthSnapshot) : null,
      input.remindedAt,
      input.autoExecuteAt,
      input.executionRequestId,
      now,
      now,
    ],
  );
  return mapProposalRow(res.rows[0]!);
}

async function readLatestPostgresRow(
  exec: PluginSqlExecutor,
  proposalsTable: string,
  sessionId: string,
): Promise<ProposalRow | undefined> {
  const res = await exec.query<ProposalRow>(
    `SELECT * FROM ${proposalsTable}
     WHERE session_id = $1
     ORDER BY created_at DESC, seq DESC
     LIMIT 1`,
    [sessionId],
  );
  return res.rows[0];
}

async function readActivePostgresRow(
  exec: PluginSqlExecutor,
  proposalsTable: string,
  sessionId: string,
): Promise<ProposalRow | undefined> {
  const res = await exec.query<ProposalRow>(
    `SELECT * FROM ${proposalsTable}
     WHERE session_id = $1 AND status IN ('reminded', 'snoozed', 'executing')
     ORDER BY updated_at DESC, seq DESC
     LIMIT 1`,
    [sessionId],
  );
  return res.rows[0];
}

/**
 * Single-point historical self-healing boundary: close any strictly older zombie
 * `reminded`/`snoozed` rows (by `(created_at, seq)`) that would otherwise block the
 * session active unique index when resuming or creating a newer proposal.
 */
async function healOlderPostgresZombieActiveProposals(
  tx: PluginSqlExecutor,
  proposalsTable: string,
  sessionId: string,
  latestCreatedAt: string,
  latestSeq: number,
  nowIso: string,
): Promise<void> {
  await tx.query(
    `UPDATE ${proposalsTable}
     SET status = 'skipped',
         updated_at = $1,
         completed_at = COALESCE(completed_at, $1)
     WHERE session_id = $2
       AND status IN ('reminded', 'snoozed')
       AND (
         created_at < $3
         OR (created_at = $3 AND seq < $4)
       )`,
    [nowIso, sessionId, latestCreatedAt, latestSeq],
  );
}

export async function createPostgresAutoProposalIfEligible(
  db: PluginPostgresDatabaseContext,
  proposalsTable: string,
  input: CreateProposalInput,
  options: CreateAutoProposalOptions,
): Promise<CreateAutoProposalResult> {
  return db.transaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [input.sessionId]);

    const lookback = Math.max(1, Math.min(200, options.lookbackLimit ?? 20));
    const recentRes = await tx.query<ProposalRow>(
      `SELECT * FROM ${proposalsTable}
       WHERE session_id = $1
       ORDER BY created_at DESC, seq DESC
       LIMIT $2`,
      [input.sessionId, lookback],
    );
    const recentRows = recentRes.rows;
    const recent = recentRows.map(mapProposalRow);
    const latestRow = recentRows[0];
    const latest = recent[0];
    const rawNowIso =
      options.resolveNowIso?.() ?? input.createdAt ?? new Date(options.nowMs).toISOString();

    const activeRow = await readActivePostgresRow(tx, proposalsTable, input.sessionId);
    if (activeRow) {
      if (!latestRow || activeRow.id === latestRow.id || activeRow.status === 'executing') {
        return { status: 'active_exists', proposal: mapProposalRow(activeRow) };
      }
      await healOlderPostgresZombieActiveProposals(
        tx,
        proposalsTable,
        input.sessionId,
        latestRow.created_at,
        Number(latestRow.seq ?? 0),
        rawNowIso,
      );
    }

    if (latest?.status === 'skipped') {
      return { status: 'skipped_recently' };
    }

    if (options.isBackoffActive(recent, options.nowMs)) {
      return { status: 'backoff_active' };
    }

    // P0-A: If the latest failed proposal carries an unsettled creation fact, reopen it
    // in place (preserving id, executionRequestId, toSessionId, and failureCount).
    if (latest && isResumableFailedProposal(latest)) {
      const reopenedRes = await tx.query<ProposalRow>(
        `UPDATE ${proposalsTable}
         SET status = 'reminded',
             profile_id = $1,
             profile_mode = $2,
             calibration_status = $3,
             triggered_reasons_json = $4,
             health_snapshot_json = $5,
             reminded_at = $6,
             auto_execute_at = $7,
             snoozed_until = NULL,
             updated_at = $8,
             completed_at = NULL
         WHERE id = $9 AND status = 'failed'
         RETURNING *`,
        [
          input.profileId ?? latest.profileId ?? null,
          input.profileMode ?? latest.profileMode ?? null,
          input.calibrationStatus ?? latest.calibrationStatus ?? null,
          JSON.stringify(input.triggeredReasons),
          input.healthSnapshot
            ? JSON.stringify(input.healthSnapshot)
            : latest.healthSnapshot
              ? JSON.stringify(latest.healthSnapshot)
              : null,
          input.remindedAt,
          input.autoExecuteAt,
          rawNowIso,
          latest.id,
        ],
      );
      if (reopenedRes.rows[0]) {
        return { status: 'created', proposal: mapProposalRow(reopenedRes.rows[0]) };
      }
    }

    const effectiveCreatedAt = clampMonotonicCreatedAt(rawNowIso, latest?.createdAt);
    const effectiveRemindedAt = clampMonotonicCreatedAt(
      options.resolveNowIso ? effectiveCreatedAt : input.remindedAt,
      latest?.createdAt,
    );
    return {
      status: 'created',
      proposal: await insertPostgresProposalRow(tx, proposalsTable, {
        ...input,
        createdAt: effectiveCreatedAt,
        remindedAt: effectiveRemindedAt,
      }),
    };
  });
}

export async function createPostgresOrReuseManualProposal(
  db: PluginPostgresDatabaseContext,
  proposalsTable: string,
  input: CreateProposalInput,
  options?: CreateManualProposalOptions,
): Promise<SuccessionProposal> {
  return db.transaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [input.sessionId]);

    const latestRow = await readLatestPostgresRow(tx, proposalsTable, input.sessionId);
    const activeRow = await readActivePostgresRow(tx, proposalsTable, input.sessionId);
    const rawNowIso = options?.resolveNowIso?.() ?? input.createdAt ?? new Date().toISOString();

    if (activeRow) {
      if (!latestRow || activeRow.id === latestRow.id || activeRow.status === 'executing') {
        return mapProposalRow(activeRow);
      }
      await healOlderPostgresZombieActiveProposals(
        tx,
        proposalsTable,
        input.sessionId,
        latestRow.created_at,
        Number(latestRow.seq ?? 0),
        rawNowIso,
      );
    }

    const latest = latestRow ? mapProposalRow(latestRow) : undefined;
    if (latest && isManuallyResumableProposal(latest)) {
      return latest;
    }

    const effectiveCreatedAt = clampMonotonicCreatedAt(rawNowIso, latest?.createdAt);
    const effectiveRemindedAt = clampMonotonicCreatedAt(
      options?.resolveNowIso ? effectiveCreatedAt : input.remindedAt,
      latest?.createdAt,
    );
    const effectiveAutoExecuteAt =
      input.autoExecuteAt === null
        ? null
        : clampMonotonicCreatedAt(
            options?.resolveNowIso ? effectiveCreatedAt : input.autoExecuteAt,
            latest?.createdAt,
          );
    return insertPostgresProposalRow(tx, proposalsTable, {
      ...input,
      createdAt: effectiveCreatedAt,
      remindedAt: effectiveRemindedAt,
      autoExecuteAt: effectiveAutoExecuteAt,
    });
  });
}

export async function claimPostgresProposalForExecution(
  db: PluginPostgresDatabaseContext,
  proposalsTable: string,
  id: string,
  expectedStatuses: readonly SuccessionProposalStatus[],
  options?: ClaimProposalOptions,
): Promise<SuccessionProposal | undefined> {
  if (expectedStatuses.length === 0) return undefined;
  const now = options?.nowIso ?? new Date().toISOString();
  const resetReqId = options?.resetExecutionRequestId ?? null;
  const expectedReqId = options?.expectedExecutionRequestId ?? null;
  try {
    return await db.transaction(async (tx) => {
      const lookup = await tx.query<{ session_id: string }>(
        `SELECT session_id FROM ${proposalsTable} WHERE id = $1`,
        [id],
      );
      const sessionId = lookup.rows[0]?.session_id;
      if (!sessionId) return undefined;

      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [sessionId]);

      const targetRes = await tx.query<ProposalRow>(
        `SELECT * FROM ${proposalsTable} WHERE id = $1`,
        [id],
      );
      const target = targetRes.rows[0];
      if (!target || !isClaimTargetEligible(target, expectedStatuses, expectedReqId)) {
        return undefined;
      }
      const latestRow = await readLatestPostgresRow(tx, proposalsTable, target.session_id);
      if (!latestRow || latestRow.id !== target.id) {
        return undefined;
      }
      await healOlderPostgresZombieActiveProposals(
        tx,
        proposalsTable,
        target.session_id,
        target.created_at,
        Number(target.seq ?? 0),
        now,
      );
      const res = await tx.query<ProposalRow>(
        `UPDATE ${proposalsTable} AS target
         SET status = 'executing',
             execution_request_id = CASE
               WHEN target.status = 'failed'
                 AND target.to_session_id IS NULL
                 AND COALESCE(target.error_code, '') <> 'delivery_unknown'
                 AND $1::text IS NOT NULL
               THEN $1::text
               ELSE target.execution_request_id
             END,
             updated_at = $2
         WHERE target.id = $3
           AND target.status = ANY($4::text[])
           AND (
             target.status <> 'skipped'
             OR target.to_session_id IS NOT NULL
             OR COALESCE(target.error_code, '') = 'delivery_unknown'
           )
           AND ${latestProposalNotExistsSql(proposalsTable, 'target')}
           AND ($5::text IS NULL OR target.execution_request_id = $5::text)
         RETURNING *`,
        [resetReqId, now, id, [...expectedStatuses], expectedReqId],
      );
      return res.rows[0] ? mapProposalRow(res.rows[0]) : undefined;
    });
  } catch (error) {
    if (isActiveProposalUniqueViolation(error)) return undefined;
    throw error;
  }
}

export async function snoozePostgresProposal(
  db: PluginPostgresDatabaseContext,
  proposalsTable: string,
  id: string,
  input: { snoozedUntil: string; nowIso?: string },
): Promise<SuccessionProposal | undefined> {
  const now = input.nowIso ?? new Date().toISOString();
  try {
    const res = await db.query<ProposalRow>(
      `UPDATE ${proposalsTable} AS target
       SET status = 'snoozed',
           snoozed_until = $1,
           auto_execute_at = CASE WHEN target.auto_execute_at IS NOT NULL THEN $1 ELSE NULL END,
           updated_at = $2
       WHERE target.id = $3
         AND target.status IN ('reminded', 'snoozed')
         AND ${latestProposalNotExistsSql(proposalsTable, 'target')}
       RETURNING *`,
      [input.snoozedUntil, now, id],
    );
    return res.rows[0] ? mapProposalRow(res.rows[0]) : undefined;
  } catch (error) {
    if (isActiveProposalUniqueViolation(error)) return undefined;
    throw error;
  }
}

export async function skipPostgresProposal(
  db: PluginPostgresDatabaseContext,
  proposalsTable: string,
  id: string,
  input?: { nowIso?: string },
): Promise<SuccessionProposal | undefined> {
  const now = input?.nowIso ?? new Date().toISOString();
  const res = await db.query<ProposalRow>(
    `UPDATE ${proposalsTable} AS target
     SET status = 'skipped',
         updated_at = $1,
         completed_at = COALESCE(target.completed_at, $1)
     WHERE target.id = $2
       AND target.status IN ('reminded', 'snoozed', 'failed', 'skipped')
       AND ${latestProposalNotExistsSql(proposalsTable, 'target')}
     RETURNING *`,
    [now, id],
  );
  return res.rows[0] ? mapProposalRow(res.rows[0]) : undefined;
}
