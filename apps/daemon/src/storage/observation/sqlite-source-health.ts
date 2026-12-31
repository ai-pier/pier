import type { DatabaseSync } from 'node:sqlite';
import type { SourceIssue } from '@ai-pier/core';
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
    upsertSqliteSourceHealthRecords(db, reconciled.changedRecords);
  }

  return reconciled;
}

function upsertSqliteSourceHealthRecords(
  db: DatabaseSync,
  records: readonly SourceHealthRecord[],
): void {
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
  for (const rec of records) {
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

function parseStoredCatalogIssues(raw: string | undefined): SourceIssue[] {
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

export function clearSqliteTransientRestartSourceHealthInTx(
  db: DatabaseSync,
  options?: { workspaceId?: string; deviceId?: string; nowIso?: string },
): { clearedCount: number; statusChanges: SourceStatusChangePayload[]; issuesMutated: boolean } {
  const workspaceId = options?.workspaceId ?? DEFAULT_SOURCE_HEALTH_WORKSPACE;
  const deviceId = options?.deviceId ?? DEFAULT_SOURCE_HEALTH_DEVICE;
  const existing = loadSqliteSourceHealth(db, workspaceId, deviceId);
  const cleared = clearTransientRestartHealthRecords(existing, options?.nowIso);
  if (cleared.changedRecords.length > 0) {
    upsertSqliteSourceHealthRecords(db, cleared.changedRecords);
  }

  const priorRow = db
    .prepare("SELECT value FROM event_settings WHERE key='catalog_issues'")
    .get() as { value?: string } | undefined;
  const priorRaw = priorRow?.value ?? '[]';
  const priorIssues = parseStoredCatalogIssues(priorRaw);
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
    db.prepare(
      `INSERT INTO event_settings VALUES('catalog_issues', ?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value<>excluded.value`,
    ).run(nextRaw);
  }
  const clearedCount = Math.max(
    cleared.clearedSources.length,
    hasTransientInSetting ? priorIssues.length - nextIssues.length : 0,
  );
  return { clearedCount, statusChanges: cleared.statusChanges, issuesMutated };
}
