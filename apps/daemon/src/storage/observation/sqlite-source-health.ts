import type { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_SOURCE_HEALTH_DEVICE,
  DEFAULT_SOURCE_HEALTH_WORKSPACE,
  reconcileSourceHealth,
  type ReconcileSourceHealthInput,
  type ReconcileSourceHealthResult,
  type SourceHealthCategory,
  type SourceHealthRecord,
  type SourceHealthStatus,
} from './source-health.ts';

interface SqliteSourceHealthRow {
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
  failure_count: number;
  consecutive_failures: number;
  consecutive_successes: number;
  last_scan_seq: number;
  state_version: number;
  first_failed_at: string | null;
  last_failed_at: string | null;
  last_succeeded_at: string | null;
  updated_at: string;
}

function mapSqliteSourceHealthRow(row: SqliteSourceHealthRow): SourceHealthRecord {
  return {
    workspaceId: String(row.workspace_id),
    deviceId: String(row.device_id),
    sourceKey: String(row.source_key),
    status: row.status as SourceHealthStatus,
    category: row.category as SourceHealthCategory,
    severity: row.severity as SourceHealthRecord['severity'],
    publishedCode: String(row.published_code),
    publishedMessage: String(row.published_message),
    lastErrorCode: row.last_error_code == null ? null : String(row.last_error_code),
    lastErrorMessage: row.last_error_message == null ? null : String(row.last_error_message),
    failureCount: Number(row.failure_count ?? 0),
    consecutiveFailures: Number(row.consecutive_failures ?? 0),
    consecutiveSuccesses: Number(row.consecutive_successes ?? 0),
    lastScanSeq: Number(row.last_scan_seq ?? 0),
    stateVersion: Number(row.state_version ?? 1),
    firstFailedAt: row.first_failed_at == null ? null : String(row.first_failed_at),
    lastFailedAt: row.last_failed_at == null ? null : String(row.last_failed_at),
    lastSucceededAt: row.last_succeeded_at == null ? null : String(row.last_succeeded_at),
    updatedAt: String(row.updated_at),
  };
}

export function loadSqliteSourceHealth(
  db: DatabaseSync,
  workspaceId = DEFAULT_SOURCE_HEALTH_WORKSPACE,
  deviceId = DEFAULT_SOURCE_HEALTH_DEVICE,
): Map<string, SourceHealthRecord> {
  const rows = db
    .prepare(
      `SELECT workspace_id, device_id, source_key, status, category, severity,
              published_code, published_message, last_error_code, last_error_message,
              failure_count, consecutive_failures, consecutive_successes,
              last_scan_seq, state_version, first_failed_at, last_failed_at,
              last_succeeded_at, updated_at
         FROM source_health
        WHERE workspace_id = ? AND device_id = ?`,
    )
    .all(workspaceId, deviceId) as unknown as SqliteSourceHealthRow[];
  const map = new Map<string, SourceHealthRecord>();
  for (const row of rows) {
    const mapped = mapSqliteSourceHealthRow(row);
    map.set(mapped.sourceKey, mapped);
  }
  return map;
}

export function listSqliteSourceHealth(
  db: DatabaseSync,
  workspaceId = DEFAULT_SOURCE_HEALTH_WORKSPACE,
  deviceId = DEFAULT_SOURCE_HEALTH_DEVICE,
): SourceHealthRecord[] {
  return [...loadSqliteSourceHealth(db, workspaceId, deviceId).values()].sort((a, b) =>
    a.sourceKey.localeCompare(b.sourceKey),
  );
}

export function isSqliteSourceDegraded(
  db: DatabaseSync,
  sourceKey: string,
  workspaceId = DEFAULT_SOURCE_HEALTH_WORKSPACE,
  deviceId = DEFAULT_SOURCE_HEALTH_DEVICE,
): boolean {
  const row = db
    .prepare(
      `SELECT status FROM source_health
        WHERE workspace_id = ? AND device_id = ? AND source_key = ?`,
    )
    .get(workspaceId, deviceId, sourceKey) as { status?: string } | undefined;
  return row?.status === 'degraded';
}

export function reconcileSqliteSourceHealthInTx(
  db: DatabaseSync,
  input: ReconcileSourceHealthInput,
): ReconcileSourceHealthResult {
  const workspaceId = input.workspaceId ?? DEFAULT_SOURCE_HEALTH_WORKSPACE;
  const deviceId = input.deviceId ?? DEFAULT_SOURCE_HEALTH_DEVICE;
  const existing = loadSqliteSourceHealth(db, workspaceId, deviceId);
  const reconciled = reconcileSourceHealth(existing, { ...input, workspaceId, deviceId });

  if (reconciled.changedRecords.length > 0) {
    const upsert = db.prepare(
      `INSERT INTO source_health (
         workspace_id, device_id, source_key, status, category, severity,
         published_code, published_message, last_error_code, last_error_message,
         failure_count, consecutive_failures, consecutive_successes,
         last_scan_seq, state_version, first_failed_at, last_failed_at,
         last_succeeded_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, device_id, source_key) DO UPDATE SET
         status = excluded.status,
         category = excluded.category,
         severity = excluded.severity,
         published_code = excluded.published_code,
         published_message = excluded.published_message,
         last_error_code = excluded.last_error_code,
         last_error_message = excluded.last_error_message,
         failure_count = excluded.failure_count,
         consecutive_failures = excluded.consecutive_failures,
         consecutive_successes = excluded.consecutive_successes,
         last_scan_seq = excluded.last_scan_seq,
         state_version = excluded.state_version,
         first_failed_at = excluded.first_failed_at,
         last_failed_at = excluded.last_failed_at,
         last_succeeded_at = excluded.last_succeeded_at,
         updated_at = excluded.updated_at`,
    );
    for (const rec of reconciled.changedRecords) {
      upsert.run(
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
      );
    }
  }

  return reconciled;
}
