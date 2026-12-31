import { RUN_LEASE_MS, SQLITE_NOW_MS, type RecoveryCandidate } from './run-lease.ts';
import { manualClaimResult } from './claim-plan.ts';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { PierError } from '@ai-pier/core';
import {
  cronLimits,
  type CronJob,
  type CronJobsListQuery,
  type CronRun,
  type CronRunStatus,
} from './model.ts';
import {
  jobUpdateColumns,
  rowToCronJob,
  rowToCronRun,
  type ClaimDueOccurrenceInput,
  type ClaimDueOccurrenceResult,
  type ClaimManualRunInput,
  type ClaimManualRunResult,
  type CronJobRow,
  type CronRunRow,
  type InsertJobRecord,
  type InsertRunRecord,
  type RebindSessionJobsInput,
  type ReboundCronJob,
  type SettleRunningRunInput,
  type SettleRunningRunResult,
  type UpdateJobRecord,
} from './store-types.ts';
import {
  claimRunSqlite,
  initCronSqliteSchema,
  rebindEnabledJobsForSessionsSqlite,
  settleRunningRunSqlite,
} from './store-sqlite-ops.ts';

export type { InsertJobRecord, InsertRunRecord, UpdateJobRecord } from './store-types.ts';

export const cronDatabaseFile = 'cron.sqlite';

function rowToJob(row: CronJobRow): CronJob {
  return rowToCronJob(row);
}

function rowToRun(row: CronRunRow): CronRun {
  return rowToCronRun(row);
}

export function resolveCronDataDir(stateDir: string, overrideDir?: string): string {
  if (overrideDir) {
    const dir = resolve(overrideDir);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') chmodSync(dir, 0o700);
    return dir;
  }
  const pluginDataRoot = resolve(stateDir, 'plugin-data');
  const dir = resolve(pluginDataRoot, 'cron');
  mkdirSync(pluginDataRoot, { recursive: true, mode: 0o700 });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    chmodSync(pluginDataRoot, 0o700);
    chmodSync(dir, 0o700);
  }
  return dir;
}

export class CronStore {
  readonly dataDir: string;
  readonly file: string;
  private readonly db: DatabaseSync;
  private readonly leaseOwner = randomUUID();
  private closed = false;

  constructor(stateDir: string, options?: { dataDir?: string }) {
    this.dataDir = resolveCronDataDir(stateDir, options?.dataDir);
    this.file = join(this.dataDir, cronDatabaseFile);
    this.db = new DatabaseSync(this.file);
    initCronSqliteSchema(this.db);
    this.ensurePrivateFileMode();
  }

  private ensurePrivateFileMode(): void {
    if (process.platform === 'win32') return;
    chmodSync(this.file, 0o600);
    for (const suffix of ['-wal', '-shm']) {
      try {
        chmodSync(this.file + suffix, 0o600);
      } catch (err) {
        // SQLite can remove these sidecars when another connection closes.
        if (!(err instanceof Error && 'code' in err && err.code === 'ENOENT')) throw err;
      }
    }
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new PierError('cron_store_closed', 'Cron store is already closed.', 500);
    }
  }

  /** Legacy unleased rows only. Claimed runs require journal-aware recovery. */
  recoverStaleRuns(nowIso: string): number {
    this.ensureOpen();
    const res = this.db
      .prepare(
        `UPDATE cron_runs
         SET status = 'failed',
             finished_at = COALESCE(finished_at, ?),
             duration_ms = COALESCE(duration_ms, 0),
             error = COALESCE(error, 'Interrupted by daemon restart')
         WHERE status = 'running' AND lease_owner IS NULL`,
      )
      .run(nowIso);
    this.db
      .prepare(
        `UPDATE cron_jobs
         SET last_status = 'failed',
             last_error = COALESCE(last_error, 'Interrupted by daemon restart'),
             enabled = CASE WHEN kind = 'once' AND next_run_at IS NULL THEN 0 ELSE enabled END,
             updated_at = ?
         WHERE last_status = 'running' AND NOT EXISTS (
           SELECT 1 FROM cron_runs WHERE job_id = cron_jobs.id AND status = 'running'
         )`,
      )
      .run(nowIso);
    return Number(res.changes);
  }

  countJobs(): number {
    this.ensureOpen();
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM cron_jobs').get() as {
      count: number;
    };
    return Number(row?.count ?? 0);
  }

  listJobs(query: CronJobsListQuery = {}): CronJob[] {
    this.ensureOpen();
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (query.enabled !== undefined) {
      clauses.push('enabled = ?');
      params.push(query.enabled ? 1 : 0);
    }
    if (query.sessionId) {
      clauses.push('session_id = ?');
      params.push(query.sessionId);
    }
    if (query.kind) {
      clauses.push('kind = ?');
      params.push(query.kind);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(
        `SELECT * FROM cron_jobs ${where}
         ORDER BY enabled DESC, COALESCE(next_run_at, '9999-12-31T23:59:59.999Z') ASC, created_at DESC`,
      )
      .all(...params) as unknown as CronJobRow[];
    return rows.map(rowToJob);
  }

  getJob(id: string): CronJob | undefined {
    this.ensureOpen();
    const row = this.db.prepare('SELECT * FROM cron_jobs WHERE id = ?').get(id) as unknown as
      | CronJobRow
      | undefined;
    return row ? rowToJob(row) : undefined;
  }

  requireJob(id: string): CronJob {
    const job = this.getJob(id);
    if (!job) {
      throw new PierError('cron_job_not_found', `Cron job "${id}" was not found.`, 404);
    }
    return job;
  }

  getEarliestScheduledJob(): CronJob | undefined {
    this.ensureOpen();
    const row = this.db
      .prepare(
        `SELECT * FROM cron_jobs
         WHERE enabled = 1 AND next_run_at IS NOT NULL
         ORDER BY next_run_at ASC
         LIMIT 1`,
      )
      .get() as unknown as CronJobRow | undefined;
    return row ? rowToJob(row) : undefined;
  }

  listDueJobs(nowIso: string): CronJob[] {
    this.ensureOpen();
    const rows = this.db
      .prepare(
        `SELECT * FROM cron_jobs
         WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
         ORDER BY next_run_at ASC`,
      )
      .all(nowIso) as unknown as CronJobRow[];
    return rows.map(rowToJob);
  }

  insertJob(input: InsertJobRecord): CronJob {
    this.ensureOpen();
    if (this.countJobs() >= cronLimits.maxJobs) {
      throw new PierError(
        'cron_job_limit',
        `Maximum of ${cronLimits.maxJobs} scheduled jobs reached.`,
        409,
      );
    }
    const id = input.id ?? randomUUID();
    this.db
      .prepare(
        `INSERT INTO cron_jobs (
          id, name, enabled, kind, cron_expr, run_at, timezone,
          target_mode, session_id, agent, cwd, device_id, prompt,
          permission_mode, max_runs, run_count, retry_count, misfire_policy,
          next_run_at, last_run_at, last_status, last_error, owner_id,
          created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, 0, 0, ?,
          ?, NULL, NULL, NULL, ?,
          ?, ?
        )`,
      )
      .run(
        id,
        input.name,
        input.enabled ? 1 : 0,
        input.kind,
        input.cron,
        input.runAt,
        input.timezone,
        input.targetMode,
        input.sessionId,
        input.agent,
        input.cwd,
        input.deviceId,
        input.prompt,
        input.permissionMode,
        input.maxRuns,
        input.misfirePolicy,
        input.nextRunAt,
        input.ownerId,
        input.nowIso,
        input.nowIso,
      );
    this.ensurePrivateFileMode();
    return this.requireJob(id);
  }

  updateJob(id: string, input: UpdateJobRecord): CronJob {
    this.ensureOpen();
    const columns = jobUpdateColumns(input);
    const sets = columns.map(([key]) => `${key} = ?`);
    const params = columns.map(([, value]) => (typeof value === 'boolean' ? Number(value) : value));
    const res = this.db
      .prepare(`UPDATE cron_jobs SET ${sets.join(', ')} WHERE id = ?`)
      .run(...params, id);
    if (Number(res.changes) === 0) {
      throw new PierError('cron_job_not_found', `Cron job "${id}" was not found.`, 404);
    }
    return this.requireJob(id);
  }

  updateJobRuntimeState(
    id: string,
    patch: {
      enabled?: boolean;
      runCount?: number;
      retryCount?: number;
      nextRunAt?: string | null;
      lastRunAt?: string | null;
      lastStatus?: CronRunStatus | null;
      lastError?: string | null;
      updatedAt: string;
    },
  ): CronJob | undefined {
    this.ensureOpen();
    const sets: string[] = [];
    const params: SQLInputValue[] = [];
    if (patch.enabled !== undefined) {
      sets.push('enabled = ?');
      params.push(patch.enabled ? 1 : 0);
    }
    if (patch.runCount !== undefined) {
      sets.push('run_count = ?');
      params.push(patch.runCount);
    }
    if (patch.retryCount !== undefined) {
      sets.push('retry_count = ?');
      params.push(patch.retryCount);
    }
    if (patch.nextRunAt !== undefined) {
      sets.push('next_run_at = ?');
      params.push(patch.nextRunAt);
    }
    if (patch.lastRunAt !== undefined) {
      sets.push('last_run_at = ?');
      params.push(patch.lastRunAt);
    }
    if (patch.lastStatus !== undefined) {
      sets.push('last_status = ?');
      params.push(patch.lastStatus);
    }
    if (patch.lastError !== undefined) {
      sets.push('last_error = ?');
      params.push(patch.lastError);
    }
    sets.push('updated_at = ?');
    params.push(patch.updatedAt);
    params.push(id);
    this.db.prepare(`UPDATE cron_jobs SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    return this.getJob(id);
  }

  rebindEnabledJobsForSessions(input: RebindSessionJobsInput): ReboundCronJob[] {
    this.ensureOpen();
    return rebindEnabledJobsForSessionsSqlite(this.db, input);
  }

  deleteJob(id: string): boolean {
    this.ensureOpen();
    const res = this.db.prepare('DELETE FROM cron_jobs WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  claimDueOccurrence(input: ClaimDueOccurrenceInput): ClaimDueOccurrenceResult {
    this.ensureOpen();
    return claimRunSqlite(this.db, input, this.leaseOwner);
  }

  claimManualRun(input: ClaimManualRunInput): ClaimManualRunResult {
    this.ensureOpen();
    return manualClaimResult(claimRunSqlite(this.db, input, this.leaseOwner));
  }

  settleRunningRun(input: SettleRunningRunInput): SettleRunningRunResult {
    this.ensureOpen();
    return settleRunningRunSqlite(this.db, input, this.leaseOwner);
  }

  listRecoveryCandidates(): RecoveryCandidate[] {
    this.ensureOpen();
    return this.db
      .prepare(
        `SELECT id, job_id, lease_until - ${SQLITE_NOW_MS} AS wait_ms FROM cron_runs
       WHERE status = 'running' ORDER BY started_at, rowid`,
      )
      .all() as unknown as RecoveryCandidate[];
  }

  claimOrphanRun(runId: string): CronRun | undefined {
    this.ensureOpen();
    const row = this.db
      .prepare(
        `UPDATE cron_runs SET lease_owner = ?, lease_until = ${SQLITE_NOW_MS} + ${RUN_LEASE_MS}
       WHERE id = ? AND status = 'running'
         AND (lease_owner IS NULL OR lease_until <= ${SQLITE_NOW_MS})
       RETURNING *`,
      )
      .get(this.leaseOwner, runId) as unknown as CronRunRow | undefined;
    return row ? rowToRun(row) : undefined;
  }

  renewRunLease(runId: string): boolean {
    this.ensureOpen();
    const result = this.db
      .prepare(
        `UPDATE cron_runs SET lease_until = ${SQLITE_NOW_MS} + ${RUN_LEASE_MS}
       WHERE id = ? AND status = 'running' AND lease_owner = ? AND lease_until > ${SQLITE_NOW_MS}`,
      )
      .run(runId, this.leaseOwner);
    return Number(result.changes) === 1;
  }

  listRunningRuns(): CronRun[] {
    this.ensureOpen();
    const rows = this.db
      .prepare(
        `SELECT * FROM cron_runs
         WHERE status = 'running'
         ORDER BY started_at ASC, rowid ASC`,
      )
      .all() as unknown as CronRunRow[];
    return rows.map(rowToRun);
  }

  insertRun(input: InsertRunRecord): CronRun {
    this.ensureOpen();
    const id = input.id ?? randomUUID();
    const payloadJson = input.payload ? JSON.stringify(input.payload) : null;
    this.db
      .prepare(
        `INSERT INTO cron_runs (
          id, job_id, trigger, status, session_id, request_id,
          scheduled_at, payload_json, started_at, finished_at, duration_ms, error
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.jobId,
        input.trigger,
        input.status,
        input.sessionId,
        input.requestId,
        input.scheduledAt ?? null,
        payloadJson,
        input.startedAt,
        input.finishedAt,
        input.durationMs,
        input.error,
      );

    // Rolling cap: keep only the latest 50 runs per job to prevent unbounded DB growth.
    this.db
      .prepare(
        `DELETE FROM cron_runs
         WHERE job_id = ?
           AND status <> 'running' AND rowid NOT IN (
             SELECT rowid FROM cron_runs
             WHERE job_id = ?
             ORDER BY started_at DESC, rowid DESC
             LIMIT ?
           )`,
      )
      .run(input.jobId, input.jobId, cronLimits.maxRunsRetainedPerJob);

    return this.getRun(id)!;
  }

  finishRun(
    runId: string,
    patch: {
      status: Exclude<CronRunStatus, 'running'>;
      sessionId?: string | null;
      requestId?: string | null;
      finishedAt: string;
      durationMs: number;
      error: string | null;
    },
  ): CronRun | undefined {
    this.ensureOpen();
    const result = this.db
      .prepare(
        `UPDATE cron_runs
         SET status = ?,
             session_id = COALESCE(?, session_id),
             request_id = COALESCE(?, request_id),
             finished_at = ?,
             duration_ms = ?,
             error = ?
         WHERE id = ? AND status = 'running' AND lease_owner IS NULL`,
      )
      .run(
        patch.status,
        patch.sessionId ?? null,
        patch.requestId ?? null,
        patch.finishedAt,
        patch.durationMs,
        patch.error,
        runId,
      );
    return Number(result.changes) === 1 ? this.getRun(runId) : undefined;
  }

  getRun(id: string): CronRun | undefined {
    this.ensureOpen();
    const row = this.db.prepare('SELECT * FROM cron_runs WHERE id = ?').get(id) as unknown as
      | CronRunRow
      | undefined;
    return row ? rowToRun(row) : undefined;
  }

  listRuns(jobId: string, limit: number = cronLimits.defaultHistoryLimit): CronRun[] {
    this.ensureOpen();
    const clamped = Math.max(1, Math.min(cronLimits.maxRunsRetainedPerJob, Math.trunc(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM cron_runs
         WHERE job_id = ?
         ORDER BY started_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(jobId, clamped) as unknown as CronRunRow[];
    return rows.map(rowToRun);
  }

  isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db
        .prepare(
          `UPDATE cron_runs SET lease_until = 0
        WHERE status = 'running' AND lease_owner = ?`,
        )
        .run(this.leaseOwner);
    } finally {
      this.db.close();
    }
  }
}
