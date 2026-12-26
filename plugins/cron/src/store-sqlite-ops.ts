import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { cronLimits, type CronJob, type CronRun } from './model.ts';
import {
  rowToCronJob,
  rowToCronRun,
  snapshotJobPayload,
  type ClaimDueOccurrenceInput,
  type ClaimDueOccurrenceResult,
  type CronJobRow,
  type CronRunRow,
  type SettleRunningRunInput,
  type SettleRunningRunResult,
} from './store-types.ts';

function getJobRow(db: DatabaseSync, id: string): CronJob | undefined {
  const row = db.prepare('SELECT * FROM cron_jobs WHERE id = ?').get(id) as unknown as
    | CronJobRow
    | undefined;
  return row ? rowToCronJob(row) : undefined;
}

function getRunRow(db: DatabaseSync, id: string): CronRun | undefined {
  const row = db.prepare('SELECT * FROM cron_runs WHERE id = ?').get(id) as unknown as
    | CronRunRow
    | undefined;
  return row ? rowToCronRun(row) : undefined;
}

/**
 * Atomically claim a due occurrence `(jobId, scheduledAt)` in one SQLite
 * transaction: CAS-check `enabled = 1 AND next_run_at = scheduledAt`, advance
 * schedule state, and insert the occurrence run with unique `(job_id, scheduled_at)`
 * and immutable `payload_json`.
 */
export function claimDueOccurrenceSqlite(
  db: DatabaseSync,
  input: ClaimDueOccurrenceInput,
): ClaimDueOccurrenceResult {
  db.exec('BEGIN IMMEDIATE');
  try {
    const updated = db
      .prepare(
        `UPDATE cron_jobs
         SET enabled = ?,
             next_run_at = ?,
             last_run_at = ?,
             last_status = ?,
             last_error = ?,
             updated_at = ?
         WHERE id = ? AND enabled = 1 AND next_run_at = ?`,
      )
      .run(
        input.nextEnabled ? 1 : 0,
        input.nextRunAt,
        input.startedAt,
        input.status,
        input.error,
        input.startedAt,
        input.jobId,
        input.scheduledAt,
      );
    if (Number(updated.changes) === 0) {
      db.exec('ROLLBACK');
      return { claimed: false };
    }

    // Read the latest locked job row inside BEGIN IMMEDIATE so concurrent
    // sessionId/prompt updates (e.g. rebind/edit preserving nextRunAt) are captured
    // in the authoritative immutable run snapshot.
    const job = getJobRow(db, input.jobId);
    if (!job) {
      db.exec('ROLLBACK');
      return { claimed: false };
    }

    const runId = randomUUID();
    const resolvedSessionId =
      input.status === 'skipped' || job.targetMode === 'existing-session' ? job.sessionId : null;
    const resolvedPayload =
      input.status === 'running' ? (input.payload === null ? null : snapshotJobPayload(job)) : null;
    const payloadJson = resolvedPayload ? JSON.stringify(resolvedPayload) : null;
    try {
      db.prepare(
        `INSERT INTO cron_runs (
          id, job_id, trigger, status, session_id, request_id,
          scheduled_at, payload_json, started_at, finished_at, duration_ms, error
        ) VALUES (?, ?, 'schedule', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        runId,
        input.jobId,
        input.status,
        resolvedSessionId,
        input.operationId,
        input.scheduledAt,
        payloadJson,
        input.startedAt,
        input.finishedAt,
        input.durationMs,
        input.error,
      );
    } catch (err) {
      db.exec('ROLLBACK');
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('UNIQUE constraint failed')) {
        return { claimed: false };
      }
      throw err;
    }

    db.prepare(
      `DELETE FROM cron_runs
       WHERE job_id = ?
         AND rowid NOT IN (
           SELECT rowid FROM cron_runs
           WHERE job_id = ?
           ORDER BY started_at DESC, rowid DESC
           LIMIT ?
         )`,
    ).run(input.jobId, input.jobId, cronLimits.maxRunsRetainedPerJob);

    const run = getRunRow(db, runId);
    if (!run) {
      db.exec('ROLLBACK');
      return { claimed: false };
    }
    db.exec('COMMIT');
    return { claimed: true, job, run };
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Already rolled back.
    }
    throw err;
  }
}

/**
 * Atomically transition a `running` cron_runs row to a terminal status and apply
 * `run_count` / `maxRuns` / `last_status` updates to `cron_jobs` in one SQLite
 * transaction, strictly guarded by `WHERE id = ? AND status = 'running'`.
 */
export function settleRunningRunSqlite(
  db: DatabaseSync,
  input: SettleRunningRunInput,
): SettleRunningRunResult {
  db.exec('BEGIN IMMEDIATE');
  try {
    const res = db
      .prepare(
        `UPDATE cron_runs
         SET status = ?,
             session_id = COALESCE(?, session_id),
             request_id = COALESCE(?, request_id),
             finished_at = ?,
             duration_ms = ?,
             error = ?
         WHERE id = ? AND status = 'running'`,
      )
      .run(
        input.status,
        input.sessionId ?? null,
        input.requestId ?? null,
        input.finishedAt,
        input.durationMs,
        input.error,
        input.runId,
      );

    if (Number(res.changes) !== 1) {
      const existingRun = getRunRow(db, input.runId);
      const existingJob = existingRun ? getJobRow(db, existingRun.jobId) : undefined;
      db.exec('ROLLBACK');
      return { settled: false, run: existingRun, job: existingJob };
    }

    const settledRun = getRunRow(db, input.runId);
    if (!settledRun) {
      db.exec('ROLLBACK');
      return { settled: false };
    }

    const job = getJobRow(db, settledRun.jobId);
    let updatedJob = job;
    if (job) {
      const nextRunCount = input.incrementRunCount ? job.runCount + 1 : job.runCount;
      const reachedMax =
        input.incrementRunCount && job.maxRuns !== null && nextRunCount >= job.maxRuns;
      db.prepare(
        `UPDATE cron_jobs
         SET run_count = ?,
             last_status = ?,
             last_error = ?,
             enabled = CASE WHEN ? THEN 0 ELSE enabled END,
             next_run_at = CASE WHEN ? THEN NULL ELSE next_run_at END,
             updated_at = ?
         WHERE id = ?`,
      ).run(
        nextRunCount,
        input.status,
        input.error,
        reachedMax ? 1 : 0,
        reachedMax ? 1 : 0,
        input.finishedAt,
        job.id,
      );
      updatedJob = getJobRow(db, job.id) ?? job;
    }

    db.exec('COMMIT');
    return { settled: true, run: settledRun, job: updatedJob };
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Already rolled back.
    }
    throw err;
  }
}
