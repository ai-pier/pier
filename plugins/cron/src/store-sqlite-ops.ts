import { RUN_LEASE_MS, SQLITE_NOW_MS } from './run-lease.ts';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { cronLimits, type CronJob, type CronRun } from './model.ts';
import { planRunClaim, type ClaimInput } from './claim-plan.ts';
import { computeJobSettlementPlan } from './retry-policy.ts';
import {
  rowToCronJob,
  rowToCronRun,
  type ClaimDueOccurrenceResult,
  type CronJobRow,
  type CronRunRow,
  type RebindSessionJobsInput,
  type ReboundCronJob,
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
 * Initialize SQLite cron tables, indexes, and idempotent additive column
 * migrations so legacy databases upgrade seamlessly without data loss.
 */
export function initCronSqliteSchema(db: DatabaseSync): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS cron_jobs (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      kind TEXT NOT NULL CHECK(kind IN ('cron', 'once')),
      cron_expr TEXT,
      run_at TEXT,
      timezone TEXT NOT NULL,
      target_mode TEXT NOT NULL CHECK(target_mode IN ('existing-session', 'new-session')),
      session_id TEXT,
      agent TEXT,
      cwd TEXT,
      device_id TEXT,
      prompt TEXT NOT NULL,
      permission_mode TEXT,
      max_runs INTEGER,
      run_count INTEGER NOT NULL DEFAULT 0,
      retry_count INTEGER NOT NULL DEFAULT 0,
      misfire_policy TEXT NOT NULL DEFAULT 'skip' CHECK(misfire_policy IN ('skip', 'run-once')),
      next_run_at TEXT,
      last_run_at TEXT,
      last_status TEXT CHECK(last_status IS NULL OR last_status IN ('running', 'succeeded', 'failed', 'skipped')),
      last_error TEXT,
      owner_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cron_runs (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES cron_jobs(id) ON DELETE CASCADE,
      trigger TEXT NOT NULL CHECK(trigger IN ('schedule', 'manual')),
      status TEXT NOT NULL CHECK(status IN ('running', 'succeeded', 'failed', 'skipped')),
      session_id TEXT,
      request_id TEXT,
      scheduled_at TEXT,
      payload_json TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      duration_ms INTEGER,
      error TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_cron_jobs_enabled_next
      ON cron_jobs(enabled, next_run_at);

    CREATE INDEX IF NOT EXISTS idx_cron_runs_job_started
      ON cron_runs(job_id, started_at DESC);
  `);

  db.exec('BEGIN IMMEDIATE');
  try {
    const jobColumns = db.prepare('PRAGMA table_info(cron_jobs)').all() as Array<{ name: string }>;
    if (!jobColumns.some((col) => col.name === 'retry_count')) {
      db.exec('ALTER TABLE cron_jobs ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0');
    }

    const runColumns = db.prepare('PRAGMA table_info(cron_runs)').all() as Array<{ name: string }>;
    if (!runColumns.some((col) => col.name === 'scheduled_at')) {
      db.exec('ALTER TABLE cron_runs ADD COLUMN scheduled_at TEXT');
    }
    if (!runColumns.some((col) => col.name === 'payload_json')) {
      db.exec('ALTER TABLE cron_runs ADD COLUMN payload_json TEXT');
    }
    if (!runColumns.some((col) => col.name === 'lease_owner')) {
      db.exec('ALTER TABLE cron_runs ADD COLUMN lease_owner TEXT');
    }
    if (!runColumns.some((col) => col.name === 'lease_until')) {
      db.exec('ALTER TABLE cron_runs ADD COLUMN lease_until INTEGER');
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_cron_runs_active
        ON cron_runs(lease_owner) WHERE status = 'running';
      CREATE UNIQUE INDEX IF NOT EXISTS idx_cron_runs_job_scheduled_unique
        ON cron_runs(job_id, scheduled_at)
        WHERE scheduled_at IS NOT NULL;
      COMMIT;
    `);
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw err;
  }
}

export function rebindEnabledJobsForSessionsSqlite(
  db: DatabaseSync,
  input: RebindSessionJobsInput,
): ReboundCronJob[] {
  const fromIds = [...new Set(input.fromSessionIds.filter((id) => id && id !== input.toSessionId))];
  if (fromIds.length === 0) return [];

  const placeholders = fromIds.map(() => '?').join(', ');
  const ownerClause = input.ownerId !== null ? 'owner_id = ?' : 'owner_id IS NULL';
  const baseParams: SQLInputValue[] =
    input.ownerId !== null ? [...fromIds, input.ownerId] : [...fromIds];

  db.exec('BEGIN IMMEDIATE');
  try {
    const matched = db
      .prepare(
        `SELECT id, session_id
         FROM cron_jobs
         WHERE enabled = 1
           AND target_mode = 'existing-session'
           AND session_id IN (${placeholders})
           AND ${ownerClause}
         ORDER BY created_at ASC, id ASC`,
      )
      .all(...baseParams) as Array<{ id: string; session_id: string }>;

    if (matched.length === 0) {
      db.exec('COMMIT');
      return [];
    }

    const updateStmt = db.prepare(
      `UPDATE cron_jobs
       SET session_id = ?, updated_at = ?
       WHERE id = ?`,
    );
    for (const row of matched) {
      updateStmt.run(input.toSessionId, input.nowIso, row.id);
    }
    db.exec('COMMIT');
    return matched.map((row) => ({
      jobId: row.id,
      fromSessionId: row.session_id,
      toSessionId: input.toSessionId,
    }));
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function trimRetainedRunsSqlite(db: DatabaseSync, jobId: string): void {
  db.prepare(
    `DELETE FROM cron_runs
     WHERE job_id = ?
       AND status <> 'running'
       AND rowid NOT IN (
         SELECT rowid FROM cron_runs
         WHERE job_id = ?
         ORDER BY started_at DESC, rowid DESC
         LIMIT ?
       )`,
  ).run(jobId, jobId, cronLimits.maxRunsRetainedPerJob);
}

/** BEGIN IMMEDIATE serializes both triggers before reading the job and its runs. */
export function claimRunSqlite(
  db: DatabaseSync,
  input: ClaimInput,
  owner: string,
): ClaimDueOccurrenceResult {
  db.exec('BEGIN IMMEDIATE');
  try {
    const job = getJobRow(db, input.jobId);
    if (!job) {
      db.exec('ROLLBACK');
      return { claimed: false };
    }
    const active = db
      .prepare(`SELECT 1 FROM cron_runs WHERE job_id = ? AND status = 'running' LIMIT 1`)
      .get(input.jobId);
    const plan = planRunClaim(job, input, active !== undefined, owner);
    if (!plan) {
      db.exec('ROLLBACK');
      return { claimed: false };
    }

    const inserted = db
      .prepare(
        `INSERT INTO cron_runs (
        id, job_id, trigger, status, session_id, request_id,
        scheduled_at, payload_json, started_at, finished_at, duration_ms, error, lease_owner, lease_until
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?13,
          CASE WHEN ?13 IS NOT NULL THEN ${SQLITE_NOW_MS} + ${RUN_LEASE_MS} END)
      ON CONFLICT (job_id, scheduled_at) WHERE scheduled_at IS NOT NULL DO NOTHING
      RETURNING *`,
      )
      .get(...plan.runValues) as unknown as CronRunRow | undefined;
    if (!inserted) {
      db.exec('ROLLBACK');
      return { claimed: false };
    }
    const updated = db
      .prepare(
        `UPDATE cron_jobs
          SET enabled = ?, next_run_at = ?, run_count = run_count + ?,
              last_run_at = ?, last_status = ?, last_error = ?, updated_at = ?
        WHERE id = ? RETURNING *`,
      )
      .get(
        Number(plan.enabled),
        plan.nextRunAt,
        plan.increment,
        input.startedAt,
        plan.status,
        plan.error,
        input.startedAt,
        input.jobId,
      ) as unknown as CronJobRow | undefined;
    if (!updated) throw new Error('Locked cron job disappeared during claim');
    trimRetainedRunsSqlite(db, input.jobId);
    db.exec('COMMIT');
    return { claimed: true, job: rowToCronJob(updated), run: rowToCronRun(inserted) };
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw err;
  }
}

/**
 * Atomically transition a `running` cron_runs row to a terminal status and apply
 * `run_count` / `retry_count` / `maxRuns` / `enabled` / `next_run_at` / `last_status`
 * updates to `cron_jobs` in one SQLite transaction, strictly guarded by
 * `WHERE id = ? AND status = 'running'`.
 */
export function settleRunningRunSqlite(
  db: DatabaseSync,
  input: SettleRunningRunInput,
  owner: string,
): SettleRunningRunResult {
  db.exec('BEGIN IMMEDIATE');
  try {
    const existingRun = getRunRow(db, input.runId);
    if (!existingRun || existingRun.status !== 'running') {
      const existingJob = existingRun ? getJobRow(db, existingRun.jobId) : undefined;
      db.exec('ROLLBACK');
      return { settled: false, run: existingRun, job: existingJob, retryScheduled: false };
    }

    const job = getJobRow(db, existingRun.jobId);
    const plan = job ? computeJobSettlementPlan(job, existingRun, input) : undefined;
    const runError = plan ? plan.runError : input.error;

    const res = db
      .prepare(
        `UPDATE cron_runs
         SET status = ?,
             session_id = COALESCE(?, session_id),
             request_id = COALESCE(?, request_id),
             finished_at = ?,
             duration_ms = ?,
             error = ?, lease_owner = NULL, lease_until = NULL
         WHERE id = ? AND status = 'running'
           AND lease_owner = ? AND lease_until > ${SQLITE_NOW_MS}`,
      )
      .run(
        input.status,
        input.sessionId ?? null,
        input.requestId ?? null,
        input.finishedAt,
        input.durationMs,
        runError,
        input.runId,
        owner,
      );

    if (Number(res.changes) !== 1) {
      const currentRun = getRunRow(db, input.runId);
      const currentJob = currentRun ? getJobRow(db, currentRun.jobId) : undefined;
      db.exec('ROLLBACK');
      return { settled: false, run: currentRun, job: currentJob, retryScheduled: false };
    }

    const settledRun = getRunRow(db, input.runId);
    if (!settledRun) {
      db.exec('ROLLBACK');
      return { settled: false, retryScheduled: false };
    }

    let updatedJob = job;
    if (job && plan) {
      db.prepare(
        `UPDATE cron_jobs
         SET run_count = ?,
             retry_count = ?,
             last_status = ?,
             last_error = ?,
             enabled = ?,
             next_run_at = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(
        plan.nextRunCount,
        plan.nextRetryCount,
        plan.lastStatus,
        plan.lastError,
        plan.nextEnabled ? 1 : 0,
        plan.nextRunAt,
        input.finishedAt,
        job.id,
      );
      updatedJob = getJobRow(db, job.id) ?? job;
    }

    db.exec('COMMIT');
    return {
      settled: true,
      run: settledRun,
      job: updatedJob,
      retryScheduled: plan?.retryScheduled ?? false,
    };
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw err;
  }
}
