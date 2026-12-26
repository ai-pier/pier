import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { PierError } from '@ai-pier/core';
import {
  cronLimits,
  type CronJob,
  type CronJobKind,
  type CronJobsListQuery,
  type CronMisfirePolicy,
  type CronRun,
  type CronRunStatus,
  type CronRunTrigger,
  type CronTargetMode,
} from './model.ts';
import type {
  ClaimDueOccurrenceInput,
  ClaimDueOccurrenceResult,
  RebindSessionJobsInput,
  ReboundCronJob,
} from './store-types.ts';

export const cronDatabaseFile = 'cron.sqlite';

interface CronJobRow {
  id: string;
  name: string;
  enabled: number;
  kind: CronJobKind;
  cron_expr: string | null;
  run_at: string | null;
  timezone: string;
  target_mode: CronTargetMode;
  session_id: string | null;
  agent: string | null;
  cwd: string | null;
  device_id: string | null;
  prompt: string;
  permission_mode: string | null;
  max_runs: number | null;
  run_count: number;
  misfire_policy: CronMisfirePolicy;
  next_run_at: string | null;
  last_run_at: string | null;
  last_status: CronRunStatus | null;
  last_error: string | null;
  owner_id: string | null;
  created_at: string;
  updated_at: string;
}

interface CronRunRow {
  id: string;
  job_id: string;
  trigger: CronRunTrigger;
  status: CronRunStatus;
  session_id: string | null;
  request_id: string | null;
  started_at: string;
  finished_at: string | null;
  duration_ms: number | null;
  error: string | null;
}

function rowToJob(row: CronJobRow): CronJob {
  return {
    id: row.id,
    name: row.name,
    enabled: row.enabled !== 0,
    kind: row.kind,
    cron: row.cron_expr,
    runAt: row.run_at,
    timezone: row.timezone,
    targetMode: row.target_mode,
    sessionId: row.session_id,
    agent: row.agent,
    cwd: row.cwd,
    deviceId: row.device_id,
    prompt: row.prompt,
    permissionMode: row.permission_mode,
    maxRuns: row.max_runs,
    runCount: row.run_count,
    misfirePolicy: row.misfire_policy,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    lastStatus: row.last_status,
    lastError: row.last_error,
    ownerId: row.owner_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToRun(row: CronRunRow): CronRun {
  return {
    id: row.id,
    jobId: row.job_id,
    trigger: row.trigger,
    status: row.status,
    sessionId: row.session_id,
    requestId: row.request_id,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    durationMs: row.duration_ms,
    error: row.error,
  };
}

export function resolveCronDataDir(stateDir: string, overrideDir?: string): string {
  if (overrideDir) {
    const dir = resolve(overrideDir);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Ignore platforms without POSIX chmod
    }
    return dir;
  }
  const pluginDataRoot = resolve(stateDir, 'plugin-data');
  const dir = resolve(pluginDataRoot, 'cron');
  mkdirSync(pluginDataRoot, { recursive: true, mode: 0o700 });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(pluginDataRoot, 0o700);
    chmodSync(dir, 0o700);
  } catch {
    // Ignore platforms without POSIX chmod
  }
  return dir;
}

export interface InsertJobRecord {
  id?: string;
  name: string;
  enabled: boolean;
  kind: CronJobKind;
  cron: string | null;
  runAt: string | null;
  timezone: string;
  targetMode: CronTargetMode;
  sessionId: string | null;
  agent: string | null;
  cwd: string | null;
  deviceId: string | null;
  prompt: string;
  permissionMode: string | null;
  maxRuns: number | null;
  misfirePolicy: CronMisfirePolicy;
  nextRunAt: string | null;
  ownerId: string | null;
  nowIso: string;
}

export interface UpdateJobRecord {
  name: string;
  enabled: boolean;
  kind: CronJobKind;
  cron: string | null;
  runAt: string | null;
  timezone: string;
  targetMode: CronTargetMode;
  sessionId: string | null;
  agent: string | null;
  cwd: string | null;
  deviceId: string | null;
  prompt: string;
  permissionMode: string | null;
  maxRuns: number | null;
  misfirePolicy: CronMisfirePolicy;
  nextRunAt: string | null;
  nowIso: string;
}

export interface InsertRunRecord {
  id?: string;
  jobId: string;
  trigger: CronRunTrigger;
  status: CronRunStatus;
  sessionId: string | null;
  requestId: string | null;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  error: string | null;
}

export class CronStore {
  readonly dataDir: string;
  readonly file: string;
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(stateDir: string, options?: { dataDir?: string }) {
    this.dataDir = resolveCronDataDir(stateDir, options?.dataDir);
    this.file = join(this.dataDir, cronDatabaseFile);
    this.db = new DatabaseSync(this.file);
    this.db.exec(`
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

    const runColumns = this.db.prepare('PRAGMA table_info(cron_runs)').all() as Array<{
      name: string;
    }>;
    if (!runColumns.some((col) => col.name === 'scheduled_at')) {
      this.db.exec('ALTER TABLE cron_runs ADD COLUMN scheduled_at TEXT');
    }
    this.db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_cron_runs_job_scheduled_unique
        ON cron_runs(job_id, scheduled_at)
        WHERE scheduled_at IS NOT NULL;
    `);

    this.ensurePrivateFileMode();
  }

  private ensurePrivateFileMode(): void {
    for (const candidate of [this.file, `${this.file}-wal`, `${this.file}-shm`]) {
      if (existsSync(candidate)) {
        try {
          chmodSync(candidate, 0o600);
        } catch {
          // Ignore platforms without POSIX chmod
        }
      }
    }
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new PierError('cron_store_closed', 'Cron store is already closed.', 500);
    }
  }

  /** Reconcile any stale running entries left behind by an unclean process exit. */
  recoverStaleRuns(nowIso: string): number {
    this.ensureOpen();
    const res = this.db
      .prepare(
        `UPDATE cron_runs
         SET status = 'failed',
             finished_at = COALESCE(finished_at, ?),
             duration_ms = COALESCE(duration_ms, 0),
             error = COALESCE(error, 'Interrupted by daemon restart')
         WHERE status = 'running'`,
      )
      .run(nowIso);
    this.db
      .prepare(
        `UPDATE cron_jobs
         SET last_status = 'failed',
             last_error = COALESCE(last_error, 'Interrupted by daemon restart'),
             updated_at = ?
         WHERE last_status = 'running'`,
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
          permission_mode, max_runs, run_count, misfire_policy,
          next_run_at, last_run_at, last_status, last_error, owner_id,
          created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, 0, ?,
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
    const res = this.db
      .prepare(
        `UPDATE cron_jobs
         SET name = ?,
             enabled = ?,
             kind = ?,
             cron_expr = ?,
             run_at = ?,
             timezone = ?,
             target_mode = ?,
             session_id = ?,
             agent = ?,
             cwd = ?,
             device_id = ?,
             prompt = ?,
             permission_mode = ?,
             max_runs = ?,
             misfire_policy = ?,
             next_run_at = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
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
        input.nowIso,
        id,
      );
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
    const fromIds = [
      ...new Set(input.fromSessionIds.filter((id) => id && id !== input.toSessionId)),
    ];
    if (fromIds.length === 0) return [];

    const placeholders = fromIds.map(() => '?').join(', ');
    const ownerClause = input.ownerId !== null ? 'owner_id = ?' : 'owner_id IS NULL';
    const baseParams: SQLInputValue[] =
      input.ownerId !== null ? [...fromIds, input.ownerId] : [...fromIds];

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const matched = this.db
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
        this.db.exec('COMMIT');
        return [];
      }

      const updateStmt = this.db.prepare(
        `UPDATE cron_jobs
         SET session_id = ?, updated_at = ?
         WHERE id = ?`,
      );
      for (const row of matched) {
        updateStmt.run(input.toSessionId, input.nowIso, row.id);
      }
      this.db.exec('COMMIT');
      return matched.map((row) => ({
        jobId: row.id,
        fromSessionId: row.session_id,
        toSessionId: input.toSessionId,
      }));
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  deleteJob(id: string): boolean {
    this.ensureOpen();
    const res = this.db.prepare('DELETE FROM cron_jobs WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  /**
   * Atomically claim a due occurrence `(jobId, scheduledAt)` in one SQLite
   * transaction: CAS-check `enabled = 1 AND next_run_at = scheduledAt`, advance
   * schedule state, and insert the occurrence run with unique `(job_id, scheduled_at)`.
   */
  claimDueOccurrence(input: ClaimDueOccurrenceInput): ClaimDueOccurrenceResult {
    this.ensureOpen();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const updated = this.db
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
        this.db.exec('ROLLBACK');
        return { claimed: false };
      }

      const runId = randomUUID();
      try {
        this.db
          .prepare(
            `INSERT INTO cron_runs (
              id, job_id, trigger, status, session_id, request_id,
              scheduled_at, started_at, finished_at, duration_ms, error
            ) VALUES (?, ?, 'schedule', ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            runId,
            input.jobId,
            input.status,
            input.sessionId,
            input.operationId,
            input.scheduledAt,
            input.startedAt,
            input.finishedAt,
            input.durationMs,
            input.error,
          );
      } catch (err) {
        this.db.exec('ROLLBACK');
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('UNIQUE constraint failed')) {
          return { claimed: false };
        }
        throw err;
      }

      this.db
        .prepare(
          `DELETE FROM cron_runs
           WHERE job_id = ?
             AND rowid NOT IN (
               SELECT rowid FROM cron_runs
               WHERE job_id = ?
               ORDER BY started_at DESC, rowid DESC
               LIMIT ?
             )`,
        )
        .run(input.jobId, input.jobId, cronLimits.maxRunsRetainedPerJob);

      const job = this.getJob(input.jobId);
      const run = this.getRun(runId);
      if (!job || !run) {
        this.db.exec('ROLLBACK');
        return { claimed: false };
      }
      this.db.exec('COMMIT');
      return { claimed: true, job, run };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Already rolled back.
      }
      throw err;
    }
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
    this.db
      .prepare(
        `INSERT INTO cron_runs (
          id, job_id, trigger, status, session_id, request_id,
          started_at, finished_at, duration_ms, error
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.jobId,
        input.trigger,
        input.status,
        input.sessionId,
        input.requestId,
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
           AND rowid NOT IN (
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
    this.db
      .prepare(
        `UPDATE cron_runs
         SET status = ?,
             session_id = COALESCE(?, session_id),
             request_id = COALESCE(?, request_id),
             finished_at = ?,
             duration_ms = ?,
             error = ?
         WHERE id = ?`,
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
    return this.getRun(runId);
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
    this.db.close();
  }
}
