import type { SourceIssue } from '@ai-pier/core';
import { advisoryLockKey, qualifiedTable, runPostgresMigrations } from '../postgres-schema.ts';
import {
  POSTGRES_EVENT_MIGRATIONS,
  postgresCatalogChangeLogStatements,
  type PostgresEventTableNames,
} from '../postgres-events-schema.ts';
import type { PgRunner } from '../postgres.ts';
import type { SqlExecutor } from '../types.ts';
import {
  DEFAULT_SOURCE_HEALTH_DEVICE,
  DEFAULT_SOURCE_HEALTH_WORKSPACE,
  clearTransientRestartHealthRecords,
  isTransientBrokerConnectionIssue,
  reconcileSourceHealth,
  type ReconcileSourceHealthInput,
  type ReconcileSourceHealthResult,
  type SourceHealthCategory,
  type SourceHealthRecord,
  type SourceHealthStatus,
  type SourceStatusChangePayload,
} from './source-health.ts';

type PgSourceHealthRow = {
  workspace_id: string;
  device_id: string;
  source_key: string;
  status: string;
  category: string;
  severity: string;
  published_code: string;
  published_message: string;
  last_error_code: string | null;
  last_error_message: string | null;
  failure_count: number | string;
  consecutive_failures: number | string;
  consecutive_successes: number | string;
  last_scan_seq: number | string;
  state_version: number | string;
  first_failed_at: string | null;
  last_failed_at: string | null;
  last_succeeded_at: string | null;
  updated_at: string;
};

export function postgresSourceHealthTable(schema: string): string {
  return qualifiedTable(schema, 'pier_event_source_health');
}

function mapPgSourceHealthRow(row: PgSourceHealthRow): SourceHealthRecord {
  return {
    workspaceId: row.workspace_id,
    deviceId: row.device_id,
    sourceKey: row.source_key,
    status: row.status as SourceHealthStatus,
    category: row.category as SourceHealthCategory,
    severity: row.severity as SourceHealthRecord['severity'],
    publishedCode: row.published_code,
    publishedMessage: row.published_message,
    lastErrorCode: row.last_error_code ?? null,
    lastErrorMessage: row.last_error_message ?? null,
    failureCount: Number(row.failure_count ?? 0),
    consecutiveFailures: Number(row.consecutive_failures ?? 0),
    consecutiveSuccesses: Number(row.consecutive_successes ?? 0),
    lastScanSeq: Number(row.last_scan_seq ?? 0),
    stateVersion: Number(row.state_version ?? 1),
    firstFailedAt: row.first_failed_at ?? null,
    lastFailedAt: row.last_failed_at ?? null,
    lastSucceededAt: row.last_succeeded_at ?? null,
    updatedAt: row.updated_at,
  };
}

/**
 * Idempotently provisions all PostgreSQL event migrations (single source of truth with
 * `createPostgresHubStorage`) plus observation schema extensions (pending tiers/CAS columns,
 * `marks(session, turn_id, id)` covering index, `source_health` table, and `source.status`
 * CHECK constraint on `catalog_change_log`) under schema-scoped advisory locks.
 */
export async function ensurePostgresWave8EventSchema(
  runner: PgRunner,
  tables: PostgresEventTableNames,
): Promise<void> {
  return ensurePostgresEventSchema(runner, tables);
}

export async function ensurePostgresEventSchema(
  runner: PgRunner,
  tables: PostgresEventTableNames,
): Promise<void> {
  await runPostgresMigrations(
    (fn) => runner.transaction(fn),
    tables.schema,
    POSTGRES_EVENT_MIGRATIONS,
  );
  const sourceHealth = postgresSourceHealthTable(tables.schema);
  const lockKey = advisoryLockKey('ai-pier:wave8-event-schema', tables.schema);
  await runner.transaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockKey]);
    await tx.query(`ALTER TABLE ${tables.observed} ADD COLUMN IF NOT EXISTS pending_reason TEXT`);
    await tx.query(
      `ALTER TABLE ${tables.observed} ADD COLUMN IF NOT EXISTS pending_generation BIGINT NOT NULL DEFAULT 0`,
    );
    await tx.query(
      `ALTER TABLE ${tables.observed} ADD COLUMN IF NOT EXISTS pending_content_revision TEXT`,
    );
    await tx.query(
      `ALTER TABLE ${tables.observed} ADD COLUMN IF NOT EXISTS pending_updated_at BIGINT NOT NULL DEFAULT 0`,
    );
    await tx.query(
      `CREATE INDEX IF NOT EXISTS pier_event_observed_pending_tier_idx
         ON ${tables.observed} (pending_reason, agent, id)
         WHERE pending = TRUE`,
    );
    await tx.query(
      `CREATE INDEX IF NOT EXISTS pier_event_marks_session_turn_id
         ON ${tables.marks} (session, turn_id, id)`,
    );
    await tx.query(
      `CREATE TABLE IF NOT EXISTS ${sourceHealth} (
         workspace_id TEXT NOT NULL DEFAULT 'local',
         device_id TEXT NOT NULL DEFAULT 'local',
         source_key TEXT NOT NULL,
         status TEXT NOT NULL CHECK (status IN ('healthy', 'degraded', 'warning')),
         category TEXT NOT NULL DEFAULT 'healthy',
         severity TEXT NOT NULL DEFAULT 'info',
         published_code TEXT NOT NULL DEFAULT '',
         published_message TEXT NOT NULL DEFAULT '',
         last_error_code TEXT,
         last_error_message TEXT,
         failure_count INTEGER NOT NULL DEFAULT 0,
         consecutive_failures INTEGER NOT NULL DEFAULT 0,
         consecutive_successes INTEGER NOT NULL DEFAULT 0,
         last_scan_seq BIGINT NOT NULL DEFAULT 0,
         state_version INTEGER NOT NULL DEFAULT 1,
         first_failed_at TEXT,
         last_failed_at TEXT,
         last_succeeded_at TEXT,
         updated_at TEXT NOT NULL,
         PRIMARY KEY (workspace_id, device_id, source_key)
       )`,
    );
    const catalogLogReg = await tx.query<{ rel: string | null }>(`SELECT to_regclass($1) AS rel`, [
      tables.catalogChangeLog,
    ]);
    if (!catalogLogReg.rows[0]?.rel) {
      for (const statement of postgresCatalogChangeLogStatements(tables.schema)) {
        await tx.query(statement);
      }
    }
    // Widen `catalog_change_log.op` CHECK constraint idempotently to allow `'source.status'`.
    const checkRes = await tx.query<{ conname: string; def: string }>(
      `SELECT c.conname, pg_get_constraintdef(c.oid) AS def
         FROM pg_constraint c
         JOIN pg_class r ON r.oid = c.conrelid
         JOIN pg_namespace n ON n.oid = r.relnamespace
        WHERE n.nspname = $1
          AND r.relname = 'pier_event_catalog_change_log'
          AND c.contype = 'c'`,
      [tables.schema],
    );
    const hasSourceStatusCheck = checkRes.rows.some((row) => row.def.includes('source.status'));
    if (!hasSourceStatusCheck) {
      for (const row of checkRes.rows) {
        if (row.def.includes('op')) {
          await tx.query(
            `ALTER TABLE ${tables.catalogChangeLog} DROP CONSTRAINT IF EXISTS "${row.conname.replace(/"/g, '""')}"`,
          );
        }
      }
      await tx.query(
        `ALTER TABLE ${tables.catalogChangeLog}
           ADD CONSTRAINT pier_event_catalog_change_log_op_check
           CHECK (op IN ('upsert', 'remove', 'source.status'))`,
      );
    }
  });
}

export async function loadPostgresSourceHealth(
  exec: SqlExecutor,
  schema: string,
  workspaceId = DEFAULT_SOURCE_HEALTH_WORKSPACE,
  deviceId = DEFAULT_SOURCE_HEALTH_DEVICE,
): Promise<Map<string, SourceHealthRecord>> {
  const table = postgresSourceHealthTable(schema);
  const res = await exec.query<PgSourceHealthRow>(
    `SELECT workspace_id, device_id, source_key, status, category, severity,
            published_code, published_message, last_error_code, last_error_message,
            failure_count, consecutive_failures, consecutive_successes,
            last_scan_seq, state_version, first_failed_at, last_failed_at,
            last_succeeded_at, updated_at
       FROM ${table}
      WHERE workspace_id = $1 AND device_id = $2`,
    [workspaceId, deviceId],
  );
  const map = new Map<string, SourceHealthRecord>();
  for (const row of res.rows) {
    const mapped = mapPgSourceHealthRow(row);
    map.set(mapped.sourceKey, mapped);
  }
  return map;
}

export async function listPostgresSourceHealth(
  exec: SqlExecutor,
  schema: string,
  workspaceId = DEFAULT_SOURCE_HEALTH_WORKSPACE,
  deviceId = DEFAULT_SOURCE_HEALTH_DEVICE,
): Promise<SourceHealthRecord[]> {
  return [...(await loadPostgresSourceHealth(exec, schema, workspaceId, deviceId)).values()].sort(
    (a, b) => a.sourceKey.localeCompare(b.sourceKey),
  );
}

export async function isPostgresSourceDegraded(
  exec: SqlExecutor,
  schema: string,
  sourceKey: string,
  workspaceId = DEFAULT_SOURCE_HEALTH_WORKSPACE,
  deviceId = DEFAULT_SOURCE_HEALTH_DEVICE,
): Promise<boolean> {
  const table = postgresSourceHealthTable(schema);
  const res = await exec.query<{ status: string }>(
    `SELECT status FROM ${table}
      WHERE workspace_id = $1 AND device_id = $2 AND source_key = $3`,
    [workspaceId, deviceId, sourceKey],
  );
  return res.rows[0]?.status === 'degraded';
}

export async function reconcilePostgresSourceHealthInTx(
  tx: SqlExecutor,
  schema: string,
  input: ReconcileSourceHealthInput,
): Promise<ReconcileSourceHealthResult> {
  const workspaceId = input.workspaceId ?? DEFAULT_SOURCE_HEALTH_WORKSPACE;
  const deviceId = input.deviceId ?? DEFAULT_SOURCE_HEALTH_DEVICE;
  const existing = await loadPostgresSourceHealth(tx, schema, workspaceId, deviceId);
  const reconciled = reconcileSourceHealth(existing, { ...input, workspaceId, deviceId });

  if (reconciled.changedRecords.length > 0) {
    await upsertPostgresSourceHealthRecords(tx, schema, reconciled.changedRecords);
  }

  return reconciled;
}

async function upsertPostgresSourceHealthRecords(
  tx: SqlExecutor,
  schema: string,
  records: readonly SourceHealthRecord[],
): Promise<void> {
  const table = postgresSourceHealthTable(schema);
  for (const rec of records) {
    await tx.query(
      `INSERT INTO ${table} (
         workspace_id, device_id, source_key, status, category, severity,
         published_code, published_message, last_error_code, last_error_message,
         failure_count, consecutive_failures, consecutive_successes,
         last_scan_seq, state_version, first_failed_at, last_failed_at,
         last_succeeded_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
         $11, $12, $13, $14, $15, $16, $17, $18, $19
       )
       ON CONFLICT (workspace_id, device_id, source_key) DO UPDATE SET
         status = EXCLUDED.status,
         category = EXCLUDED.category,
         severity = EXCLUDED.severity,
         published_code = EXCLUDED.published_code,
         published_message = EXCLUDED.published_message,
         last_error_code = EXCLUDED.last_error_code,
         last_error_message = EXCLUDED.last_error_message,
         failure_count = EXCLUDED.failure_count,
         consecutive_failures = EXCLUDED.consecutive_failures,
         consecutive_successes = EXCLUDED.consecutive_successes,
         last_scan_seq = EXCLUDED.last_scan_seq,
         state_version = EXCLUDED.state_version,
         first_failed_at = EXCLUDED.first_failed_at,
         last_failed_at = EXCLUDED.last_failed_at,
         last_succeeded_at = EXCLUDED.last_succeeded_at,
         updated_at = EXCLUDED.updated_at`,
      [
        rec.workspaceId,
        rec.deviceId,
        rec.sourceKey,
        rec.status,
        rec.category,
        rec.severity,
        rec.publishedCode,
        rec.publishedMessage,
        rec.lastErrorCode,
        rec.lastErrorMessage,
        rec.failureCount,
        rec.consecutiveFailures,
        rec.consecutiveSuccesses,
        rec.lastScanSeq,
        rec.stateVersion,
        rec.firstFailedAt,
        rec.lastFailedAt,
        rec.lastSucceededAt,
        rec.updatedAt,
      ],
    );
  }
}

function parsePgCatalogIssues(raw: string | undefined): SourceIssue[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SourceIssue[]) : [];
  } catch (error) {
    console.warn(
      'pier.catalog_issues.parse_failed',
      error instanceof Error ? error.name : 'unknown',
    );
    return [];
  }
}

export async function clearPostgresTransientRestartSourceHealthInTx(
  tx: SqlExecutor,
  schema: string,
  settingsTable: string,
  options?: { workspaceId?: string; deviceId?: string; nowIso?: string },
): Promise<{
  clearedCount: number;
  statusChanges: SourceStatusChangePayload[];
  issuesMutated: boolean;
}> {
  const workspaceId = options?.workspaceId ?? DEFAULT_SOURCE_HEALTH_WORKSPACE;
  const deviceId = options?.deviceId ?? DEFAULT_SOURCE_HEALTH_DEVICE;
  const existing = await loadPostgresSourceHealth(tx, schema, workspaceId, deviceId);
  const cleared = clearTransientRestartHealthRecords(existing, options?.nowIso);
  if (cleared.changedRecords.length > 0) {
    await upsertPostgresSourceHealthRecords(tx, schema, cleared.changedRecords);
  }

  const priorRes = await tx.query<{ value: string }>(
    `SELECT value FROM ${settingsTable} WHERE key = 'catalog_issues'`,
  );
  const priorRaw = priorRes.rows[0]?.value ?? '[]';
  const priorIssues = parsePgCatalogIssues(priorRaw);
  const hasTransientInSetting = priorIssues.some((issue) =>
    isTransientBrokerConnectionIssue(issue),
  );
  if (cleared.changedRecords.length === 0 && !hasTransientInSetting) {
    return { clearedCount: 0, statusChanges: [], issuesMutated: false };
  }

  const nextIssues =
    cleared.changedRecords.length > 0
      ? cleared.effectiveIssues
      : priorIssues.filter((issue) => !isTransientBrokerConnectionIssue(issue));
  const nextRaw = JSON.stringify(nextIssues);
  const issuesMutated = priorRaw !== nextRaw;
  if (issuesMutated) {
    await tx.query(
      `INSERT INTO ${settingsTable} (key, value) VALUES ('catalog_issues', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
       WHERE ${settingsTable}.value <> EXCLUDED.value`,
      [nextRaw],
    );
  }
  const clearedCount = Math.max(
    cleared.clearedSources.length,
    hasTransientInSetting ? priorIssues.length - nextIssues.length : 0,
  );
  return { clearedCount, statusChanges: cleared.statusChanges, issuesMutated };
}
