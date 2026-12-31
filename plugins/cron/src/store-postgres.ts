import { randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import { cronLimits, type CronJob, type CronJobsListQuery, type CronRun } from './model.ts';
import {
  advisoryLockKey,
  claimDueOccurrencePostgres,
  CRON_RUN_COLUMNS,
  migratePostgresCronSchema,
  rebindEnabledJobsForSessionsPostgres,
  settleRunningRunPostgres,
  type PostgresCronTables,
} from './store-postgres-ops.ts';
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
  type SettleRunningRunInput,
  type SettleRunningRunResult,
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

export class PostgresCronStore implements CronStoreLike {
  private readonly db: PluginPostgresDatabaseContext;
  private readonly tables: PostgresCronTables;
  private initialized = false;
  private closed = false;

  constructor(db: PluginPostgresDatabaseContext) {
    this.db = db;
    const schema = validateSchema(db.schema);
    this.tables = {
      schema,
      migrationsTable: qualifiedTable(schema, 'pier_plugin_migrations'),
      jobsTable: qualifiedTable(schema, 'pier_cron_jobs'),
      runsTable: qualifiedTable(schema, 'pier_cron_runs'),
    };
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
    await migratePostgresCronSchema(this.db, this.tables);
    this.initialized = true;
  }

  async recoverStaleRuns(nowIso: string): Promise<number> {
    this.ensureOpen();
    return this.db.transaction(async (tx) => {
      const res = await tx.query(
        `UPDATE ${this.tables.runsTable}
            SET status = 'failed',
                finished_at = COALESCE(finished_at, $1),
                duration_ms = COALESCE(duration_ms, 0),
                error = COALESCE(error, 'Interrupted by daemon restart')
          WHERE status = 'running'`,
        [nowIso],
      );
      await tx.query(
        `UPDATE ${this.tables.jobsTable}
            SET last_status = 'failed',
                last_error = COALESCE(last_error, 'Interrupted by daemon restart'),
                enabled = CASE WHEN kind = 'once' AND next_run_at IS NULL THEN FALSE ELSE enabled END,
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
      `SELECT COUNT(*) AS count FROM ${this.tables.jobsTable}`,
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
      `SELECT * FROM ${this.tables.jobsTable} ${where}
       ORDER BY enabled DESC, COALESCE(next_run_at, '9999-12-31T23:59:59.999Z') ASC, created_at DESC`,
      params,
    );
    return res.rows.map(rowToCronJob);
  }

  async getJob(id: string): Promise<CronJob | undefined> {
    this.ensureOpen();
    const res = await this.db.query<CronJobRow>(
      `SELECT * FROM ${this.tables.jobsTable} WHERE id = $1`,
      [id],
    );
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
      `SELECT * FROM ${this.tables.jobsTable}
        WHERE enabled = TRUE AND next_run_at IS NOT NULL
        ORDER BY next_run_at ASC
        LIMIT 1`,
    );
    return res.rows[0] ? rowToCronJob(res.rows[0]) : undefined;
  }

  async listDueJobs(nowIso: string): Promise<CronJob[]> {
    this.ensureOpen();
    const res = await this.db.query<CronJobRow>(
      `SELECT * FROM ${this.tables.jobsTable}
        WHERE enabled = TRUE AND next_run_at IS NOT NULL AND next_run_at <= $1
        ORDER BY next_run_at ASC`,
      [nowIso],
    );
    return res.rows.map(rowToCronJob);
  }

  async insertJob(input: InsertJobRecord): Promise<CronJob> {
    this.ensureOpen();
    const lockKey = advisoryLockKey('ai-pier:plugin:cron:insert', this.tables.schema);
    return this.db.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockKey]);
      const countRes = await tx.query<{ count: string | number }>(
        `SELECT COUNT(*) AS count FROM ${this.tables.jobsTable}`,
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
        `INSERT INTO ${this.tables.jobsTable} (
          id, name, enabled, kind, cron_expr, run_at, timezone,
          target_mode, session_id, agent, cwd, device_id, prompt,
          permission_mode, max_runs, run_count, retry_count, misfire_policy,
          next_run_at, last_run_at, last_status, last_error, owner_id,
          created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7,
          $8, $9, $10, $11, $12, $13,
          $14, $15, 0, 0, $16,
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
      `UPDATE ${this.tables.jobsTable}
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
              retry_count = COALESCE($17::integer, retry_count),
              updated_at = $18
        WHERE id = $19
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
        input.retryCount ?? null,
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
    if (patch.retryCount !== undefined) {
      params.push(patch.retryCount);
      sets.push(`retry_count = $${params.length}`);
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
      `UPDATE ${this.tables.jobsTable} SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`,
      params,
    );
    return res.rows[0] ? rowToCronJob(res.rows[0]) : undefined;
  }

  async rebindEnabledJobsForSessions(input: RebindSessionJobsInput): Promise<ReboundCronJob[]> {
    this.ensureOpen();
    return rebindEnabledJobsForSessionsPostgres(this.db, this.tables, input);
  }

  async deleteJob(id: string): Promise<boolean> {
    this.ensureOpen();
    const res = await this.db.query(`DELETE FROM ${this.tables.jobsTable} WHERE id = $1`, [id]);
    return (res.rowCount ?? 0) > 0;
  }

  async claimDueOccurrence(input: ClaimDueOccurrenceInput): Promise<ClaimDueOccurrenceResult> {
    this.ensureOpen();
    return claimDueOccurrencePostgres(this.db, this.tables, input);
  }

  async settleRunningRun(input: SettleRunningRunInput): Promise<SettleRunningRunResult> {
    this.ensureOpen();
    return settleRunningRunPostgres(this.db, this.tables, input);
  }

  async listRunningRuns(): Promise<CronRun[]> {
    this.ensureOpen();
    const res = await this.db.query<CronRunRow>(
      `SELECT ${CRON_RUN_COLUMNS}
         FROM ${this.tables.runsTable}
        WHERE status = 'running'
        ORDER BY started_at ASC, seq ASC`,
    );
    return res.rows.map(rowToCronRun);
  }

  async insertRun(input: InsertRunRecord): Promise<CronRun> {
    this.ensureOpen();
    return this.db.transaction(async (tx) => {
      const id = input.id ?? randomUUID();
      const payloadJson = input.payload ? JSON.stringify(input.payload) : null;
      const inserted = await tx.query<CronRunRow>(
        `INSERT INTO ${this.tables.runsTable} (
          id, job_id, trigger, status, session_id, request_id,
          scheduled_at, payload_json, started_at, finished_at, duration_ms, error
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        RETURNING ${CRON_RUN_COLUMNS}`,
        [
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
        ],
      );
      await tx.query(
        `DELETE FROM ${this.tables.runsTable}
          WHERE job_id = $1
            AND seq NOT IN (
              SELECT seq FROM ${this.tables.runsTable}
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
      `UPDATE ${this.tables.runsTable}
          SET status = $1,
              session_id = COALESCE($2, session_id),
              request_id = COALESCE($3, request_id),
              finished_at = $4,
              duration_ms = $5,
              error = $6
        WHERE id = $7
       RETURNING ${CRON_RUN_COLUMNS}`,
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
      `SELECT ${CRON_RUN_COLUMNS}
         FROM ${this.tables.runsTable}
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
      `SELECT ${CRON_RUN_COLUMNS}
         FROM ${this.tables.runsTable}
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
