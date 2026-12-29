import type { DatabaseSync } from 'node:sqlite';
import type { SuccessionProposal, SuccessionProposalStatus } from './model.ts';
import {
  clampMonotonicCreatedAt,
  isActiveProposalUniqueViolation,
  isClaimTargetEligible,
  isManuallyResumableProposal,
  isResumableFailedProposal,
  latestProposalNotExistsSql,
  mapProposalRow,
  resolveProposalUpdateFields,
  type ProposalRow,
} from './store-helpers.ts';
import type {
  ClaimProposalOptions,
  CreateAutoProposalOptions,
  CreateAutoProposalResult,
  CreateManualProposalOptions,
  CreateManualProposalResult,
  CreateProposalInput,
  ReopenExpiredSnoozedPatch,
  UpdateProposalPatch,
} from './store-types.ts';

export function runSqliteInTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function nextSqliteSeq(db: DatabaseSync): number {
  const row = db
    .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM succession_proposals')
    .get() as { next_seq: number } | undefined;
  return Number(row?.next_seq ?? 1);
}

export function insertSqliteProposalRow(
  db: DatabaseSync,
  input: CreateProposalInput,
): SuccessionProposal {
  const now = input.createdAt ?? new Date().toISOString();
  const seq = nextSqliteSeq(db);
  const row = db
    .prepare(
      `INSERT INTO succession_proposals (
         id, seq, session_id, group_id, group_title, owner_id, status, reason,
         profile_id, profile_mode, calibration_status,
         triggered_reasons_json, health_snapshot_json, reminded_at, auto_execute_at,
         execution_request_id, failure_count, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'reminded', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
       RETURNING *`,
    )
    .get(
      input.id,
      seq,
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
    ) as unknown as ProposalRow;
  return mapProposalRow(row);
}

function readLatestSqliteRow(db: DatabaseSync, sessionId: string): ProposalRow | undefined {
  return db
    .prepare(
      `SELECT * FROM succession_proposals
       WHERE session_id = ?
       ORDER BY created_at DESC, seq DESC
       LIMIT 1`,
    )
    .get(sessionId) as ProposalRow | undefined;
}

function readCompletedSqliteRow(db: DatabaseSync, sessionId: string): ProposalRow | undefined {
  return db
    .prepare(
      `SELECT * FROM succession_proposals
       WHERE session_id = ? AND status = 'completed'
       ORDER BY created_at DESC, seq DESC
       LIMIT 1`,
    )
    .get(sessionId) as ProposalRow | undefined;
}

function readActiveSqliteRow(db: DatabaseSync, sessionId: string): ProposalRow | undefined {
  return db
    .prepare(
      `SELECT * FROM succession_proposals
       WHERE session_id = ? AND status IN ('reminded', 'snoozed', 'executing')
       ORDER BY updated_at DESC, seq DESC
       LIMIT 1`,
    )
    .get(sessionId) as ProposalRow | undefined;
}

/**
 * Single-point historical self-healing boundary: close any strictly older zombie
 * `reminded`/`snoozed` rows (by `(created_at, seq)`) that would otherwise block the
 * session active unique index when resuming or creating a newer proposal.
 */
function healOlderSqliteZombieActiveProposals(
  db: DatabaseSync,
  sessionId: string,
  latestCreatedAt: string,
  latestSeq: number,
  nowIso: string,
): void {
  db.prepare(
    `UPDATE succession_proposals
     SET status = 'skipped',
         updated_at = ?,
         completed_at = COALESCE(completed_at, ?)
     WHERE session_id = ?
       AND status IN ('reminded', 'snoozed')
       AND (
         created_at < ?
         OR (created_at = ? AND seq < ?)
       )`,
  ).run(nowIso, nowIso, sessionId, latestCreatedAt, latestCreatedAt, latestSeq);
}

export function createSqliteAutoProposalIfEligible(
  db: DatabaseSync,
  input: CreateProposalInput,
  options: CreateAutoProposalOptions,
): CreateAutoProposalResult {
  return runSqliteInTransaction(db, () => {
    const lookback = Math.max(1, Math.min(200, options.lookbackLimit ?? 20));
    const recentRows = db
      .prepare(
        `SELECT * FROM succession_proposals
         WHERE session_id = ?
         ORDER BY created_at DESC, seq DESC
         LIMIT ?`,
      )
      .all(input.sessionId, lookback) as unknown as ProposalRow[];
    const recent = recentRows.map(mapProposalRow);
    const latestRow = recentRows[0];
    const latest = recent[0];
    const completedRow =
      latestRow?.status === 'completed' ? latestRow : readCompletedSqliteRow(db, input.sessionId);
    if (completedRow) {
      return { status: 'already_completed', proposal: mapProposalRow(completedRow) };
    }

    const rawNowIso =
      options.resolveNowIso?.() ?? input.createdAt ?? new Date(options.nowMs).toISOString();

    const activeRow = readActiveSqliteRow(db, input.sessionId);
    if (activeRow) {
      if (!latestRow || activeRow.id === latestRow.id || activeRow.status === 'executing') {
        return { status: 'active_exists', proposal: mapProposalRow(activeRow) };
      }
      healOlderSqliteZombieActiveProposals(
        db,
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
    // If the reopen CAS misses 0 rows, abort immediately and NEVER fall through to INSERT!
    if (latest && isResumableFailedProposal(latest)) {
      const reopened = db
        .prepare(
          `UPDATE succession_proposals
           SET status = 'reminded',
               profile_id = ?,
               profile_mode = ?,
               calibration_status = ?,
               triggered_reasons_json = ?,
               health_snapshot_json = ?,
               reminded_at = ?,
               auto_execute_at = ?,
               snoozed_until = NULL,
               updated_at = ?,
               completed_at = NULL
           WHERE id = ?
             AND status = 'failed'
             AND ${latestProposalNotExistsSql('succession_proposals', 'succession_proposals')}
           RETURNING *`,
        )
        .get(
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
        ) as unknown as ProposalRow | undefined;
      if (!reopened) return { status: 'reopen_missed' };
      return { status: 'created', proposal: mapProposalRow(reopened) };
    }

    const effectiveCreatedAt = clampMonotonicCreatedAt(rawNowIso, latest?.createdAt);
    const effectiveRemindedAt = clampMonotonicCreatedAt(
      options.resolveNowIso ? effectiveCreatedAt : input.remindedAt,
      latest?.createdAt,
    );
    return {
      status: 'created',
      proposal: insertSqliteProposalRow(db, {
        ...input,
        createdAt: effectiveCreatedAt,
        remindedAt: effectiveRemindedAt,
      }),
    };
  });
}

export function createSqliteOrReuseManualProposal(
  db: DatabaseSync,
  input: CreateProposalInput,
  options?: CreateManualProposalOptions,
): CreateManualProposalResult {
  return runSqliteInTransaction(db, () => {
    const latestRow = readLatestSqliteRow(db, input.sessionId);
    const completedRow =
      latestRow?.status === 'completed' ? latestRow : readCompletedSqliteRow(db, input.sessionId);
    if (completedRow) {
      return { proposal: mapProposalRow(completedRow), reused: true };
    }

    const activeRow = readActiveSqliteRow(db, input.sessionId);
    const rawNowIso = options?.resolveNowIso?.() ?? input.createdAt ?? new Date().toISOString();

    if (activeRow) {
      if (!latestRow || activeRow.id === latestRow.id || activeRow.status === 'executing') {
        return { proposal: mapProposalRow(activeRow), reused: true };
      }
      healOlderSqliteZombieActiveProposals(
        db,
        input.sessionId,
        latestRow.created_at,
        Number(latestRow.seq ?? 0),
        rawNowIso,
      );
    }

    const latest = latestRow ? mapProposalRow(latestRow) : undefined;
    if (latest && isManuallyResumableProposal(latest)) {
      return { proposal: latest, reused: true };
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
    return {
      proposal: insertSqliteProposalRow(db, {
        ...input,
        createdAt: effectiveCreatedAt,
        remindedAt: effectiveRemindedAt,
        autoExecuteAt: effectiveAutoExecuteAt,
      }),
      reused: false,
    };
  });
}

export function updateSqliteProposal(
  db: DatabaseSync,
  id: string,
  patch: UpdateProposalPatch,
): SuccessionProposal | undefined {
  return runSqliteInTransaction(db, () => {
    const existingRow = db.prepare('SELECT * FROM succession_proposals WHERE id = ?').get(id) as
      | ProposalRow
      | undefined;
    if (!existingRow) return undefined;
    const existing = mapProposalRow(existingRow);
    const f = resolveProposalUpdateFields(existing, patch, new Date().toISOString());
    const row = db
      .prepare(
        `UPDATE succession_proposals
         SET status = ?, profile_id = ?, profile_mode = ?, calibration_status = ?,
             auto_execute_at = ?, snoozed_until = ?, triggered_reasons_json = ?,
             health_snapshot_json = ?, to_session_id = ?, distilled = ?, distill_status = ?,
             degraded_reason = ?, fallback_summary_used = ?, transferred_work_count = ?,
             rebound_directory_count = ?, verification_receipt_json = ?, error_code = ?,
             error_message = ?, failure_count = ?, updated_at = ?, completed_at = ?
         WHERE id = ?
         RETURNING *`,
      )
      .get(
        f.status,
        f.profileId,
        f.profileMode,
        f.calibrationStatus,
        f.autoExecuteAt,
        f.snoozedUntil,
        f.triggeredReasonsJson,
        f.healthSnapshotJson,
        f.toSessionId,
        f.distilled === null ? null : f.distilled ? 1 : 0,
        f.distillStatus,
        f.degradedReason,
        f.fallbackSummaryUsed === null ? null : f.fallbackSummaryUsed ? 1 : 0,
        f.transferredWorkCount,
        f.reboundDirectoryCount,
        f.verificationReceiptJson,
        f.errorCode,
        f.errorMessage,
        f.failureCount,
        f.updatedAt,
        f.completedAt,
        id,
      ) as unknown as ProposalRow | undefined;
    return row ? mapProposalRow(row) : undefined;
  });
}

export function claimSqliteProposalForExecution(
  db: DatabaseSync,
  id: string,
  expectedStatuses: readonly SuccessionProposalStatus[],
  options?: ClaimProposalOptions,
): SuccessionProposal | undefined {
  if (expectedStatuses.length === 0) return undefined;
  const now = options?.nowIso ?? new Date().toISOString();
  const placeholders = expectedStatuses.map(() => '?').join(', ');
  const resetReqId = options?.resetExecutionRequestId ?? null;
  const expectedReqId = options?.expectedExecutionRequestId ?? null;
  try {
    return runSqliteInTransaction(db, () => {
      const target = db.prepare('SELECT * FROM succession_proposals WHERE id = ?').get(id) as
        | ProposalRow
        | undefined;
      if (!target || !isClaimTargetEligible(target, expectedStatuses, expectedReqId)) {
        return undefined;
      }
      const latestRow = readLatestSqliteRow(db, target.session_id);
      if (!latestRow || latestRow.id !== target.id) {
        return undefined;
      }
      healOlderSqliteZombieActiveProposals(
        db,
        target.session_id,
        target.created_at,
        Number(target.seq ?? 0),
        now,
      );
      const row = db
        .prepare(
          `UPDATE succession_proposals
           SET status = 'executing',
               execution_request_id = CASE
                 WHEN status = 'failed'
                   AND to_session_id IS NULL
                   AND COALESCE(error_code, '') <> 'delivery_unknown'
                   AND ? IS NOT NULL
                 THEN ?
                 ELSE execution_request_id
               END,
               updated_at = ?
           WHERE id = ?
             AND status IN (${placeholders})
             AND (
               status <> 'skipped'
               OR to_session_id IS NOT NULL
               OR COALESCE(error_code, '') = 'delivery_unknown'
             )
             AND ${latestProposalNotExistsSql('succession_proposals', 'succession_proposals')}
             AND (? IS NULL OR execution_request_id = ?)
           RETURNING *`,
        )
        .get(
          resetReqId,
          resetReqId,
          now,
          id,
          ...expectedStatuses,
          expectedReqId,
          expectedReqId,
        ) as unknown as ProposalRow | undefined;
      return row ? mapProposalRow(row) : undefined;
    });
  } catch (error) {
    if (isActiveProposalUniqueViolation(error)) return undefined;
    throw error;
  }
}

export function snoozeSqliteProposal(
  db: DatabaseSync,
  id: string,
  input: { snoozedUntil: string; nowIso?: string },
): SuccessionProposal | undefined {
  const now = input.nowIso ?? new Date().toISOString();
  try {
    return runSqliteInTransaction(db, () => {
      const row = db
        .prepare(
          `UPDATE succession_proposals
           SET status = 'snoozed',
               snoozed_until = ?,
               auto_execute_at = CASE WHEN auto_execute_at IS NOT NULL THEN ? ELSE NULL END,
               updated_at = ?
           WHERE id = ?
             AND status IN ('reminded', 'snoozed')
             AND ${latestProposalNotExistsSql('succession_proposals', 'succession_proposals')}
           RETURNING *`,
        )
        .get(input.snoozedUntil, input.snoozedUntil, now, id) as unknown as ProposalRow | undefined;
      return row ? mapProposalRow(row) : undefined;
    });
  } catch (error) {
    if (isActiveProposalUniqueViolation(error)) return undefined;
    throw error;
  }
}

export function skipSqliteProposal(
  db: DatabaseSync,
  id: string,
  input?: { nowIso?: string },
): SuccessionProposal | undefined {
  const now = input?.nowIso ?? new Date().toISOString();
  return runSqliteInTransaction(db, () => {
    const row = db
      .prepare(
        `UPDATE succession_proposals
         SET status = 'skipped',
             updated_at = ?,
             completed_at = COALESCE(completed_at, ?)
         WHERE id = ?
           AND status IN ('reminded', 'snoozed', 'failed', 'skipped')
           AND ${latestProposalNotExistsSql('succession_proposals', 'succession_proposals')}
         RETURNING *`,
      )
      .get(now, now, id) as unknown as ProposalRow | undefined;
    return row ? mapProposalRow(row) : undefined;
  });
}

export function reopenExpiredSnoozedSqliteProposal(
  db: DatabaseSync,
  id: string,
  sessionId: string,
  nowIso: string,
  patch?: ReopenExpiredSnoozedPatch,
): SuccessionProposal | undefined {
  try {
    return runSqliteInTransaction(db, () => {
      const target = db
        .prepare('SELECT * FROM succession_proposals WHERE id = ? AND session_id = ?')
        .get(id, sessionId) as ProposalRow | undefined;
      if (!target) return undefined;
      const existing = mapProposalRow(target);
      const nextAutoExecuteAt =
        patch?.autoExecuteAt === undefined ? existing.autoExecuteAt : patch.autoExecuteAt;
      const nextHealthJson =
        patch?.healthSnapshot !== undefined
          ? JSON.stringify(patch.healthSnapshot)
          : existing.healthSnapshot
            ? JSON.stringify(existing.healthSnapshot)
            : null;
      const row = db
        .prepare(
          `UPDATE succession_proposals
           SET status = 'reminded',
               snoozed_until = NULL,
               profile_id = ?,
               profile_mode = ?,
               calibration_status = ?,
               auto_execute_at = ?,
               triggered_reasons_json = ?,
               health_snapshot_json = ?,
               updated_at = ?
           WHERE id = ?
             AND session_id = ?
             AND status = 'snoozed'
             AND snoozed_until IS NOT NULL
             AND snoozed_until <= ?
             AND ${latestProposalNotExistsSql('succession_proposals', 'succession_proposals')}
           RETURNING *`,
        )
        .get(
          patch?.profileId ?? existing.profileId ?? null,
          patch?.profileMode ?? existing.profileMode ?? null,
          patch?.calibrationStatus ?? existing.calibrationStatus ?? null,
          nextAutoExecuteAt,
          JSON.stringify(patch?.triggeredReasons ?? existing.triggeredReasons),
          nextHealthJson,
          nowIso,
          id,
          sessionId,
          nowIso,
        ) as unknown as ProposalRow | undefined;
      return row ? mapProposalRow(row) : undefined;
    });
  } catch (error) {
    if (isActiveProposalUniqueViolation(error)) return undefined;
    throw error;
  }
}
