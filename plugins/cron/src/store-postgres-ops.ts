import { POSTGRES_NOW_MS, RUN_LEASE_MS } from './run-lease.ts';
import { createHash } from 'node:crypto';
import type { PluginPostgresDatabaseContext, PluginSqlExecutor } from '@ai-pier/core/plugin';
import { cronLimits } from './model.ts';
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

export const CRON_RUN_COLUMNS =
  'id, job_id, trigger, status, session_id, request_id, scheduled_at, payload_json, started_at, finished_at, duration_ms, error';

export interface PostgresCronTables {
  readonly schema: string;
  readonly migrationsTable: string;
  readonly jobsTable: string;
  readonly runsTable: string;
}

export function advisoryLockKey(namespace: string, scope: string): string {
  const digest = createHash('sha256').update(`${namespace}:${scope}`).digest();
  return digest.readBigInt64BE(0).toString();
}

export async function migratePostgresCronSchema(
  db: PluginPostgresDatabaseContext,
  tables: PostgresCronTables,
): Promise<void> {
  const lockKey = advisoryLockKey('ai-pier:plugin:cron:migrations', tables.schema);
  await db.transaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockKey]);
    if (tables.schema !== 'public') {
      await tx.query(`CREATE SCHEMA IF NOT EXISTS "${tables.schema}"`);
    }
    await tx.query(
      `CREATE TABLE IF NOT EXISTS ${tables.migrationsTable} (
        plugin_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        name TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (plugin_id, version)
      )`,
    );

    const appliedV1 = await tx.query<{ version: number | string }>(
      `SELECT version FROM ${tables.migrationsTable} WHERE plugin_id = 'cron' AND version = 1`,
    );
    if (appliedV1.rows.length === 0) {
      await tx.query(
        `CREATE TABLE IF NOT EXISTS ${tables.jobsTable} (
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
        `CREATE TABLE IF NOT EXISTS ${tables.runsTable} (
          seq BIGSERIAL UNIQUE NOT NULL,
          id TEXT PRIMARY KEY,
          job_id TEXT NOT NULL REFERENCES ${tables.jobsTable}(id) ON DELETE CASCADE,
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
          ON ${tables.jobsTable} (enabled, next_run_at)`,
      );
      await tx.query(
        `CREATE INDEX IF NOT EXISTS idx_pier_cron_jobs_owner
          ON ${tables.jobsTable} (owner_id)`,
      );
      await tx.query(
        `CREATE INDEX IF NOT EXISTS idx_pier_cron_runs_job_started
          ON ${tables.runsTable} (job_id, started_at DESC, seq DESC)`,
      );
      await tx.query(
        `INSERT INTO ${tables.migrationsTable} (plugin_id, version, name)
         VALUES ('cron', 1, '001_cron_initial')
         ON CONFLICT (plugin_id, version) DO NOTHING`,
      );
    }

    const appliedV2 = await tx.query<{ version: number | string }>(
      `SELECT version FROM ${tables.migrationsTable} WHERE plugin_id = 'cron' AND version = 2`,
    );
    if (appliedV2.rows.length === 0) {
      await tx.query(`ALTER TABLE ${tables.runsTable} ADD COLUMN IF NOT EXISTS scheduled_at TEXT`);
      await tx.query(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_pier_cron_runs_job_scheduled_unique
          ON ${tables.runsTable} (job_id, scheduled_at)
          WHERE scheduled_at IS NOT NULL`,
      );
      await tx.query(
        `INSERT INTO ${tables.migrationsTable} (plugin_id, version, name)
         VALUES ('cron', 2, '002_cron_atomic_claim')
         ON CONFLICT (plugin_id, version) DO NOTHING`,
      );
    }

    const appliedV3 = await tx.query<{ version: number | string }>(
      `SELECT version FROM ${tables.migrationsTable} WHERE plugin_id = 'cron' AND version = 3`,
    );
    if (appliedV3.rows.length === 0) {
      await tx.query(`ALTER TABLE ${tables.runsTable} ADD COLUMN IF NOT EXISTS payload_json TEXT`);
      await tx.query(
        `INSERT INTO ${tables.migrationsTable} (plugin_id, version, name)
         VALUES ('cron', 3, '003_cron_run_payload_snapshot')
         ON CONFLICT (plugin_id, version) DO NOTHING`,
      );
    }

    const appliedV4 = await tx.query<{ version: number | string }>(
      `SELECT version FROM ${tables.migrationsTable} WHERE plugin_id = 'cron' AND version = 4`,
    );
    if (appliedV4.rows.length === 0) {
      await tx.query(
        `ALTER TABLE ${tables.jobsTable} ADD COLUMN IF NOT EXISTS retry_count INTEGER NOT NULL DEFAULT 0`,
      );
      await tx.query(
        `INSERT INTO ${tables.migrationsTable} (plugin_id, version, name)
         VALUES ('cron', 4, '004_cron_once_busy_retry')
         ON CONFLICT (plugin_id, version) DO NOTHING`,
      );
    }

    const appliedV5 = await tx.query(
      `SELECT version FROM ${tables.migrationsTable} WHERE plugin_id = 'cron' AND version = 5`,
    );
    if (appliedV5.rows.length === 0) {
      await tx.query(`ALTER TABLE ${tables.runsTable}
        ADD COLUMN IF NOT EXISTS lease_owner TEXT,
        ADD COLUMN IF NOT EXISTS lease_until BIGINT`);
      await tx.query(`CREATE INDEX IF NOT EXISTS idx_pier_cron_runs_active
        ON ${tables.runsTable} (lease_owner) WHERE status = 'running'`);
      await tx.query(`INSERT INTO ${tables.migrationsTable} (plugin_id, version, name)
        VALUES ('cron', 5, '005_cron_run_lease')`);
    }
  });
}

async function trimRetainedRunsPostgres(
  tx: PluginSqlExecutor,
  tables: PostgresCronTables,
  jobId: string,
): Promise<void> {
  await tx.query(
    `DELETE FROM ${tables.runsTable}
      WHERE job_id = $1
        AND status <> 'running'
        AND seq NOT IN (
          SELECT seq FROM ${tables.runsTable}
           WHERE job_id = $1
           ORDER BY started_at DESC, seq DESC
           LIMIT $2
        )`,
    [jobId, cronLimits.maxRunsRetainedPerJob],
  );
}

/** All triggers serialize on the same job row, including across processes. */
export async function claimRunPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresCronTables,
  input: ClaimInput,
  owner: string,
): Promise<ClaimDueOccurrenceResult> {
  return db.transaction<ClaimDueOccurrenceResult>(async (tx) => {
    const locked = await tx.query<CronJobRow>(
      `SELECT * FROM ${tables.jobsTable} WHERE id = $1 FOR UPDATE`,
      [input.jobId],
    );
    if (!locked.rows[0]) return { claimed: false };

    // Use a fresh statement after the lock to see the preceding owner's committed run.
    const active = await tx.query<{ present: number }>(
      `SELECT 1 AS present FROM ${tables.runsTable} WHERE job_id = $1 AND status = 'running' LIMIT 1`,
      [input.jobId],
    );
    const plan = planRunClaim(rowToCronJob(locked.rows[0]), input, active.rows.length > 0, owner);
    if (!plan) return { claimed: false };

    const inserted = await tx.query<CronRunRow>(
      `INSERT INTO ${tables.runsTable} (${CRON_RUN_COLUMNS}, lease_owner, lease_until)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,
         CASE WHEN $13::text IS NOT NULL THEN ${POSTGRES_NOW_MS} + ${RUN_LEASE_MS} END)
       ON CONFLICT (job_id, scheduled_at) WHERE scheduled_at IS NOT NULL DO NOTHING
       RETURNING ${CRON_RUN_COLUMNS}`,
      plan.runValues,
    );
    if (!inserted.rows[0]) return { claimed: false };
    const updated = await tx.query<CronJobRow>(
      `UPDATE ${tables.jobsTable}
          SET enabled = $1, next_run_at = $2, run_count = run_count + $3,
              last_run_at = $4, last_status = $5, last_error = $6, updated_at = $4
        WHERE id = $7 RETURNING *`,
      [
        plan.enabled,
        plan.nextRunAt,
        plan.increment,
        input.startedAt,
        plan.status,
        plan.error,
        input.jobId,
      ],
    );
    if (!updated.rows[0]) throw new Error('Locked cron job disappeared during claim');
    await trimRetainedRunsPostgres(tx, tables, input.jobId);
    return {
      claimed: true,
      job: rowToCronJob(updated.rows[0]),
      run: rowToCronRun(inserted.rows[0]),
    };
  });
}

/**
 * Atomically transition a `running` cron_runs row to a terminal status and apply
 * `run_count` / `retry_count` / `maxRuns` / `enabled` / `next_run_at` / `last_status`
 * updates to `cron_jobs` in the SAME transaction, acquiring row locks strictly in
 * `jobsTable -> runsTable` order to match `deleteJob` / `claimDueOccurrence` and
 * prevent deadlocks, strictly guarded by `status = 'running'`.
 */
export async function settleRunningRunPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresCronTables,
  input: SettleRunningRunInput,
  owner: string,
): Promise<SettleRunningRunResult> {
  return db.transaction(async (tx) => {
    const refRes = await tx.query<{ job_id: string }>(
      `SELECT job_id FROM ${tables.runsTable} WHERE id = $1`,
      [input.runId],
    );
    const jobId = refRes.rows[0]?.job_id;
    if (!jobId) {
      return { settled: false, retryScheduled: false };
    }

    const jobRes = await tx.query<CronJobRow>(
      `SELECT * FROM ${tables.jobsTable} WHERE id = $1 FOR UPDATE`,
      [jobId],
    );
    const lockedJob = jobRes.rows[0] ? rowToCronJob(jobRes.rows[0]) : undefined;

    const runRes = await tx.query<CronRunRow>(
      `SELECT ${CRON_RUN_COLUMNS} FROM ${tables.runsTable} WHERE id = $1 FOR UPDATE`,
      [input.runId],
    );
    const lockedRun = runRes.rows[0] ? rowToCronRun(runRes.rows[0]) : undefined;
    if (!lockedRun || lockedRun.status !== 'running') {
      return { settled: false, run: lockedRun, job: lockedJob, retryScheduled: false };
    }

    const plan = lockedJob ? computeJobSettlementPlan(lockedJob, lockedRun, input) : undefined;
    const runError = plan ? plan.runError : input.error;

    const updatedRunRes = await tx.query<CronRunRow>(
      `UPDATE ${tables.runsTable}
          SET status = $1,
              session_id = COALESCE($2, session_id),
              request_id = COALESCE($3, request_id),
              finished_at = $4,
              duration_ms = $5,
              error = $6, lease_owner = NULL, lease_until = NULL
        WHERE id = $7 AND status = 'running'
          AND lease_owner = $8 AND lease_until > ${POSTGRES_NOW_MS}
       RETURNING ${CRON_RUN_COLUMNS}`,
      [
        input.status,
        input.sessionId ?? null,
        input.requestId ?? null,
        input.finishedAt,
        input.durationMs,
        runError,
        input.runId,
        owner,
      ],
    );

    if (!updatedRunRes.rows[0]) {
      return { settled: false, run: lockedRun, job: lockedJob, retryScheduled: false };
    }

    const settledRun = rowToCronRun(updatedRunRes.rows[0]);
    if (!lockedJob || !plan) {
      return { settled: true, run: settledRun, job: lockedJob, retryScheduled: false };
    }

    const updatedJobRes = await tx.query<CronJobRow>(
      `UPDATE ${tables.jobsTable}
          SET run_count = $1,
              retry_count = $2,
              last_status = $3,
              last_error = $4,
              enabled = $5,
              next_run_at = $6,
              updated_at = $7
        WHERE id = $8
       RETURNING *`,
      [
        plan.nextRunCount,
        plan.nextRetryCount,
        plan.lastStatus,
        plan.lastError,
        plan.nextEnabled,
        plan.nextRunAt,
        input.finishedAt,
        lockedJob.id,
      ],
    );
    return {
      settled: true,
      run: settledRun,
      job: updatedJobRes.rows[0] ? rowToCronJob(updatedJobRes.rows[0]) : lockedJob,
      retryScheduled: plan.retryScheduled,
    };
  });
}

export async function rebindEnabledJobsForSessionsPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresCronTables,
  input: RebindSessionJobsInput,
): Promise<ReboundCronJob[]> {
  const fromIds = [...new Set(input.fromSessionIds.filter((id) => id && id !== input.toSessionId))];
  if (fromIds.length === 0) return [];

  return db.transaction(async (tx) => {
    const params: unknown[] = [fromIds];
    const ownerClause =
      input.ownerId !== null
        ? (params.push(input.ownerId), `owner_id = $${params.length}`)
        : 'owner_id IS NULL';

    const matched = await tx.query<{ id: string; session_id: string }>(
      `SELECT id, session_id
         FROM ${tables.jobsTable}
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
      `UPDATE ${tables.jobsTable}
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
