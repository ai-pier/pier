import { createHash, randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import { cronLimits, type CronJob, type CronJobsListQuery, type CronRun } from './model.ts';
import {
  rowToCronJob,
  rowToCronRun,
  type ClaimDueOccurrenceInput,
  type ClaimDueOccurrenceResult,
  type CronJobRow,
  type CronJobRuntimePatch,
  type CronRunFinishPatch,
  type CronRunRow,
  type CronStoreLike,
  type InsertJobRecord,
  type InsertRunRecord,
  type RebindSessionJobsInput,
  type ReboundCronJob,
  type UpdateJobRecord,
} from './store-types.ts';

const VALID_SCHEMA_RE = /^[a-z_][a-z0-9_]{0,62}$/i;

function validateSchema(raw: string): string {
  const trimmed = raw.trim();
  if (!VALID_SCHEMA_RE.test(trimmed)) {
    throw new Error(`Invalid PostgreSQL schema "${raw}" for cron plugin`);
  }
  return trimmed;
}

function qualifiedTable(schema: string, table: string): string {
  return `"${schema}"."${table}"`;
}

function advisoryLockKey(namespace: string, scope: string): string {
  const digest = createHash('sha256').update(`${namespace}:${scope}`).digest();
  return digest.readBigInt64BE(0).toString();
}

export class PostgresCronStore implements CronStoreLike {
  private readonly db: PluginPostgresDatabaseContext;
  private readonly schema: string;
  private readonly migrationsTable: string;
  private readonly jobsTable: string;
  private readonly runsTable: string;
  private initialized = false;
  private closed = false;

  constructor(db: PluginPostgresDatabaseContext) {
    this.db = db;
    this.schema = validateSchema(db.schema);
    this.migrationsTable = qualifiedTable(this.schema, 'pier_plugin_migrations');
    this.jobsTable = qualifiedTable(this.schema, 'pier_cron_jobs');
    this.runsTable = qualifiedTable(this.schema, 'pier_cron_runs');
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new PierError('cron_store_closed', 'Cron store is already closed.', 500);
    }
    if (!this.initialized) {
      throw new Error('PostgresCronStore has not been initialized; call await store.init()');
    }
  }

  async init(): Promise<void> {
    if (this.closed) {
      throw new PierError('cron_store_closed', 'Cron store is already closed.', 500);
    }
    if (this.initialized) return;
    const lockKey = advisoryLockKey('ai-pier:plugin:cron:migrations', this.schema);
    await this.db.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockKey]);
      if (this.schema !== 'public') {
        await tx.query(`CREATE SCHEMA IF NOT EXISTS "${this.schema}"`);
      }
      await tx.query(
        `CREATE TABLE IF NOT EXISTS ${this.migrationsTable} (
          plugin_id TEXT NOT NULL,
          version INTEGER NOT NULL,
          name TEXT NOT NULL,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (plugin_id, version)
        )`,
      );
      const applied = await tx.query<{ version: number | string }>(
        `SELECT version FROM ${this.migrationsTable} WHERE plugin_id = 'cron' AND version = 1`,
      );
      if (applied.rows.length === 0) {
        await tx.query(
          `CREATE TABLE IF NOT EXISTS ${this.jobsTable} (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            enabled BOOLEAN NOT NULL DEFAULT TRUE,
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
          )`,
        );
        await tx.query(
          `CREATE TABLE IF NOT EXISTS ${this.runsTable} (
            seq BIGSERIAL UNIQUE NOT NULL,
            id TEXT PRIMARY KEY,
            job_id TEXT NOT NULL REFERENCES ${this.jobsTable}(id) ON DELETE CASCADE,
            trigger TEXT NOT NULL CHECK(trigger IN ('schedule', 'manual')),
            status TEXT NOT NULL CHECK(status IN ('running', 'succeeded', 'failed', 'skipped')),
            session_id TEXT,
            request_id TEXT,
            started_at TEXT NOT NULL,
            finished_at TEXT,
            duration_ms INTEGER,
            error TEXT
          )`,
        );
        await tx.query(
          `CREATE INDEX IF NOT EXISTS idx_pier_cron_jobs_enabled_next
            ON ${this.jobsTable} (enabled, next_run_at)`,
        );
        await tx.query(
          `CREATE INDEX IF NOT EXISTS idx_pier_cron_jobs_owner
            ON ${this.jobsTable} (owner_id)`,
        );
        await tx.query(
          `CREATE INDEX IF NOT EXISTS idx_pier_cron_runs_job_started
            ON ${this.runsTable} (job_id, started_at DESC, seq DESC)`,
        );
        await tx.query(
          `INSERT INTO ${this.migrationsTable} (plugin_id, version, name)
           VALUES ('cron', 1, '001_cron_initial')
           ON CONFLICT (plugin_id, version) DO NOTHING`,
        );
      }
      const appliedV2 = await tx.query<{ version: number | string }>(
        `SELECT version FROM ${this.migrationsTable} WHERE plugin_id = 'cron' AND version = 2`,
      );
      if (appliedV2.rows.length === 0) {
        await tx.query(`ALTER TABLE ${this.runsTable} ADD COLUMN IF NOT EXISTS scheduled_at TEXT`);
        await tx.query(
          `CREATE UNIQUE INDEX IF NOT EXISTS idx_pier_cron_runs_job_scheduled_unique
            ON ${this.runsTable} (job_id, scheduled_at)
            WHERE scheduled_at IS NOT NULL`,
        );
        await tx.query(
          `INSERT INTO ${this.migrationsTable} (plugin_id, version, name)
           VALUES ('cron', 2, '002_cron_atomic_claim')
           ON CONFLICT (plugin_id, version) DO NOTHING`,
        );
      }
    });
    this.initialized = true;
  }

  async recoverStaleRuns(nowIso: string): Promise<number> {
    this.ensureOpen();
    return this.db.transaction(async (tx) => {
      const res = await tx.query(
        `UPDATE ${this.runsTable}
            SET status = 'failed',
                finished_at = COALESCE(finished_at, $1),
                duration_ms = COALESCE(duration_ms, 0),
                error = COALESCE(error, 'Interrupted by daemon restart')
          WHERE status = 'running'`,
        [nowIso],
      );
      await tx.query(
        `UPDATE ${this.jobsTable}
            SET last_status = 'failed',
                last_error = COALESCE(last_error, 'Interrupted by daemon restart'),
                updated_at = $1
          WHERE last_status = 'running'`,
        [nowIso],
      );
      return res.rowCount ?? 0;
    });
  }

  async countJobs(): Promise<number> {
    this.ensureOpen();
    const res = await this.db.query<{ count: string | number }>(
      `SELECT COUNT(*) AS count FROM ${this.jobsTable}`,
    );
    return Number(res.rows[0]?.count ?? 0);
  }

  async listJobs(query: CronJobsListQuery = {}): Promise<CronJob[]> {
    this.ensureOpen();
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (query.enabled !== undefined) {
      params.push(query.enabled);
      clauses.push(`enabled = $${params.length}`);
    }
    if (query.sessionId) {
      params.push(query.sessionId);
      clauses.push(`session_id = $${params.length}`);
    }
    if (query.kind) {
      params.push(query.kind);
      clauses.push(`kind = $${params.length}`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await this.db.query<CronJobRow>(
      `SELECT * FROM ${this.jobsTable} ${where}
       ORDER BY enabled DESC, COALESCE(next_run_at, '9999-12-31T23:59:59.999Z') ASC, created_at DESC`,
      params,
    );
    return res.rows.map(rowToCronJob);
  }

  async getJob(id: string): Promise<CronJob | undefined> {
    this.ensureOpen();
    const res = await this.db.query<CronJobRow>(`SELECT * FROM ${this.jobsTable} WHERE id = $1`, [
      id,
    ]);
    return res.rows[0] ? rowToCronJob(res.rows[0]) : undefined;
  }

  async requireJob(id: string): Promise<CronJob> {
    const job = await this.getJob(id);
    if (!job) {
      throw new PierError('cron_job_not_found', `Cron job "${id}" was not found.`, 404);
    }
    return job;
  }

  async getEarliestScheduledJob(): Promise<CronJob | undefined> {
    this.ensureOpen();
    const res = await this.db.query<CronJobRow>(
      `SELECT * FROM ${this.jobsTable}
        WHERE enabled = TRUE AND next_run_at IS NOT NULL
        ORDER BY next_run_at ASC
        LIMIT 1`,
    );
    return res.rows[0] ? rowToCronJob(res.rows[0]) : undefined;
  }

  async listDueJobs(nowIso: string): Promise<CronJob[]> {
    this.ensureOpen();
    const res = await this.db.query<CronJobRow>(
      `SELECT * FROM ${this.jobsTable}
        WHERE enabled = TRUE AND next_run_at IS NOT NULL AND next_run_at <= $1
        ORDER BY next_run_at ASC`,
      [nowIso],
    );
    return res.rows.map(rowToCronJob);
  }

  async insertJob(input: InsertJobRecord): Promise<CronJob> {
    this.ensureOpen();
    const lockKey = advisoryLockKey('ai-pier:plugin:cron:insert', this.schema);
    return this.db.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockKey]);
      const countRes = await tx.query<{ count: string | number }>(
        `SELECT COUNT(*) AS count FROM ${this.jobsTable}`,
      );
      if (Number(countRes.rows[0]?.count ?? 0) >= cronLimits.maxJobs) {
        throw new PierError(
          'cron_job_limit',
          `Maximum of ${cronLimits.maxJobs} scheduled jobs reached.`,
          409,
        );
      }
      const id = input.id ?? randomUUID();
      const inserted = await tx.query<CronJobRow>(
        `INSERT INTO ${this.jobsTable} (
          id, name, enabled, kind, cron_expr, run_at, timezone,
          target_mode, session_id, agent, cwd, device_id, prompt,
          permission_mode, max_runs, run_count, misfire_policy,
          next_run_at, last_run_at, last_status, last_error, owner_id,
          created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7,
          $8, $9, $10, $11, $12, $13,
          $14, $15, 0, $16,
          $17, NULL, NULL, NULL, $18,
          $19, $20
        )
        RETURNING *`,
        [
          id,
          input.name,
          input.enabled,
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
        ],
      );
      return rowToCronJob(inserted.rows[0]);
    });
  }

  async updateJob(id: string, input: UpdateJobRecord): Promise<CronJob> {
    this.ensureOpen();
    const res = await this.db.query<CronJobRow>(
      `UPDATE ${this.jobsTable}
          SET name = $1,
              enabled = $2,
              kind = $3,
              cron_expr = $4,
              run_at = $5,
              timezone = $6,
              target_mode = $7,
              session_id = $8,
              agent = $9,
              cwd = $10,
              device_id = $11,
              prompt = $12,
              permission_mode = $13,
              max_runs = $14,
              misfire_policy = $15,
              next_run_at = $16,
              updated_at = $17
        WHERE id = $18
       RETURNING *`,
      [
        input.name,
        input.enabled,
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
      ],
    );
    if (!res.rows[0]) {
      throw new PierError('cron_job_not_found', `Cron job "${id}" was not found.`, 404);
    }
    return rowToCronJob(res.rows[0]);
  }

  async updateJobRuntimeState(
    id: string,
    patch: CronJobRuntimePatch,
  ): Promise<CronJob | undefined> {
    this.ensureOpen();
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.enabled !== undefined) {
      params.push(patch.enabled);
      sets.push(`enabled = $${params.length}`);
    }
    if (patch.runCount !== undefined) {
      params.push(patch.runCount);
      sets.push(`run_count = $${params.length}`);
    }
    if (patch.nextRunAt !== undefined) {
      params.push(patch.nextRunAt);
      sets.push(`next_run_at = $${params.length}`);
    }
    if (patch.lastRunAt !== undefined) {
      params.push(patch.lastRunAt);
      sets.push(`last_run_at = $${params.length}`);
    }
    if (patch.lastStatus !== undefined) {
      params.push(patch.lastStatus);
      sets.push(`last_status = $${params.length}`);
    }
    if (patch.lastError !== undefined) {
      params.push(patch.lastError);
      sets.push(`last_error = $${params.length}`);
    }
    params.push(patch.updatedAt);
    sets.push(`updated_at = $${params.length}`);
    params.push(id);
    const res = await this.db.query<CronJobRow>(
      `UPDATE ${this.jobsTable} SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`,
      params,
    );
    return res.rows[0] ? rowToCronJob(res.rows[0]) : undefined;
  }

  async rebindEnabledJobsForSessions(input: RebindSessionJobsInput): Promise<ReboundCronJob[]> {
    this.ensureOpen();
    const fromIds = [
      ...new Set(input.fromSessionIds.filter((id) => id && id !== input.toSessionId)),
    ];
    if (fromIds.length === 0) return [];

    return this.db.transaction(async (tx) => {
      const params: unknown[] = [fromIds];
      const ownerClause =
        input.ownerId !== null
          ? (params.push(input.ownerId), `owner_id = $${params.length}`)
          : 'owner_id IS NULL';

      const matched = await tx.query<{ id: string; session_id: string }>(
        `SELECT id, session_id
           FROM ${this.jobsTable}
          WHERE enabled = TRUE
            AND target_mode = 'existing-session'
            AND session_id = ANY($1::text[])
            AND ${ownerClause}
          ORDER BY created_at ASC, id ASC
          FOR UPDATE`,
        params,
      );

      if (matched.rows.length === 0) return [];

      const jobIds = matched.rows.map((r) => r.id);
      await tx.query(
        `UPDATE ${this.jobsTable}
            SET session_id = $1,
                updated_at = $2
          WHERE id = ANY($3::text[])`,
        [input.toSessionId, input.nowIso, jobIds],
      );

      return matched.rows.map((row) => ({
        jobId: row.id,
        fromSessionId: row.session_id,
        toSessionId: input.toSessionId,
      }));
    });
  }

  async deleteJob(id: string): Promise<boolean> {
    this.ensureOpen();
    const res = await this.db.query(`DELETE FROM ${this.jobsTable} WHERE id = $1`, [id]);
    return (res.rowCount ?? 0) > 0;
  }

  /**
   * Atomically claim a due occurrence `(jobId, scheduledAt)` across concurrent
   * scheduler instances in one PostgreSQL transaction using CAS on `(id, enabled, next_run_at)`
   * plus a unique partial index on `(job_id, scheduled_at)`.
   */
  async claimDueOccurrence(input: ClaimDueOccurrenceInput): Promise<ClaimDueOccurrenceResult> {
    this.ensureOpen();
    class DuplicateOccurrenceError extends Error {}
    try {
      return await this.db.transaction<ClaimDueOccurrenceResult>(async (tx) => {
        const updated = await tx.query<CronJobRow>(
          `UPDATE ${this.jobsTable}
              SET enabled = $1,
                  next_run_at = $2,
                  last_run_at = $3,
                  last_status = $4,
                  last_error = $5,
                  updated_at = $6
            WHERE id = $7 AND enabled = TRUE AND next_run_at = $8
           RETURNING *`,
          [
            input.nextEnabled,
            input.nextRunAt,
            input.startedAt,
            input.status,
            input.error,
            input.startedAt,
            input.jobId,
            input.scheduledAt,
          ],
        );
        if (!updated.rows[0]) {
          return { claimed: false };
        }

        const runId = randomUUID();
        const inserted = await tx.query<CronRunRow>(
          `INSERT INTO ${this.runsTable} (
            id, job_id, trigger, status, session_id, request_id,
            scheduled_at, started_at, finished_at, duration_ms, error
          ) VALUES ($1, $2, 'schedule', $3, $4, $5, $6, $7, $8, $9, $10)
          ON CONFLICT (job_id, scheduled_at) WHERE scheduled_at IS NOT NULL DO NOTHING
          RETURNING id, job_id, trigger, status, session_id, request_id, started_at, finished_at, duration_ms, error`,
          [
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
          ],
        );
        if (!inserted.rows[0]) {
          throw new DuplicateOccurrenceError();
        }

        await tx.query(
          `DELETE FROM ${this.runsTable}
            WHERE job_id = $1
              AND seq NOT IN (
                SELECT seq FROM ${this.runsTable}
                 WHERE job_id = $1
                 ORDER BY started_at DESC, seq DESC
                 LIMIT $2
              )`,
          [input.jobId, cronLimits.maxRunsRetainedPerJob],
        );

        return {
          claimed: true,
          job: rowToCronJob(updated.rows[0]),
          run: rowToCronRun(inserted.rows[0]),
        };
      });
    } catch (err) {
      if (err instanceof DuplicateOccurrenceError) {
        return { claimed: false };
      }
      throw err;
    }
  }

  async listRunningRuns(): Promise<CronRun[]> {
    this.ensureOpen();
    const res = await this.db.query<CronRunRow>(
      `SELECT id, job_id, trigger, status, session_id, request_id, started_at, finished_at, duration_ms, error
         FROM ${this.runsTable}
        WHERE status = 'running'
        ORDER BY started_at ASC, seq ASC`,
    );
    return res.rows.map(rowToCronRun);
  }

  async insertRun(input: InsertRunRecord): Promise<CronRun> {
    this.ensureOpen();
    return this.db.transaction(async (tx) => {
      const id = input.id ?? randomUUID();
      const inserted = await tx.query<CronRunRow>(
        `INSERT INTO ${this.runsTable} (
          id, job_id, trigger, status, session_id, request_id,
          started_at, finished_at, duration_ms, error
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        RETURNING id, job_id, trigger, status, session_id, request_id, started_at, finished_at, duration_ms, error`,
        [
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
        ],
      );
      await tx.query(
        `DELETE FROM ${this.runsTable}
          WHERE job_id = $1
            AND seq NOT IN (
              SELECT seq FROM ${this.runsTable}
               WHERE job_id = $1
               ORDER BY started_at DESC, seq DESC
               LIMIT $2
            )`,
        [input.jobId, cronLimits.maxRunsRetainedPerJob],
      );
      return rowToCronRun(inserted.rows[0]);
    });
  }

  async finishRun(runId: string, patch: CronRunFinishPatch): Promise<CronRun | undefined> {
    this.ensureOpen();
    const res = await this.db.query<CronRunRow>(
      `UPDATE ${this.runsTable}
          SET status = $1,
              session_id = COALESCE($2, session_id),
              request_id = COALESCE($3, request_id),
              finished_at = $4,
              duration_ms = $5,
              error = $6
        WHERE id = $7
       RETURNING id, job_id, trigger, status, session_id, request_id, started_at, finished_at, duration_ms, error`,
      [
        patch.status,
        patch.sessionId ?? null,
        patch.requestId ?? null,
        patch.finishedAt,
        patch.durationMs,
        patch.error,
        runId,
      ],
    );
    return res.rows[0] ? rowToCronRun(res.rows[0]) : undefined;
  }

  async getRun(id: string): Promise<CronRun | undefined> {
    this.ensureOpen();
    const res = await this.db.query<CronRunRow>(
      `SELECT id, job_id, trigger, status, session_id, request_id, started_at, finished_at, duration_ms, error
         FROM ${this.runsTable}
        WHERE id = $1`,
      [id],
    );
    return res.rows[0] ? rowToCronRun(res.rows[0]) : undefined;
  }

  async listRuns(
    jobId: string,
    limit: number = cronLimits.defaultHistoryLimit,
  ): Promise<CronRun[]> {
    this.ensureOpen();
    const clamped = Math.max(1, Math.min(cronLimits.maxRunsRetainedPerJob, Math.trunc(limit)));
    const res = await this.db.query<CronRunRow>(
      `SELECT id, job_id, trigger, status, session_id, request_id, started_at, finished_at, duration_ms, error
         FROM ${this.runsTable}
        WHERE job_id = $1
        ORDER BY started_at DESC, seq DESC
        LIMIT $2`,
      [jobId, clamped],
    );
    return res.rows.map(rowToCronRun);
  }

  isClosed(): boolean {
    return this.closed;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}
