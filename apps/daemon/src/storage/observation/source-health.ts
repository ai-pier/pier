import {
  isIncompleteCatalogIssue,
  normalizeSourceIssueSeverity,
  type Agent,
  type SourceIssue,
  type SourceIssueSeverity,
} from '@ai-pier/core';
import {
  buildEffectiveIssuesFromRecords,
  isDaemonRestartSourceIssue,
  isTransientBrokerConnectionIssue,
  reconcileSuppressedRestartSource,
} from './restart-source-issues.ts';

export {
  clearTransientRestartHealthRecords,
  filterDaemonRestartIssues,
  isDaemonRestartSourceIssue,
  isTransientBrokerConnectionIssue,
  type ClearTransientRestartHealthResult,
} from './restart-source-issues.ts';

export const DEFAULT_SOURCE_HEALTH_WORKSPACE = 'local';
export const DEFAULT_SOURCE_HEALTH_DEVICE = 'local';
/** Number of consecutive independent complete healthy scans required to exit `degraded`. */
export const SOURCE_HEALTH_RECOVERY_THRESHOLD = 2;

export type SourceHealthStatus = 'healthy' | 'degraded' | 'warning';

export type SourceHealthCategory =
  | 'healthy'
  | 'transient'
  | 'partial'
  | 'auth_required'
  | 'permanent_missing_tool'
  | 'permanent_config';

export interface SourceHealthRecord {
  workspaceId: string;
  deviceId: string;
  sourceKey: string;
  status: SourceHealthStatus;
  category: SourceHealthCategory;
  severity: SourceIssueSeverity | 'info';
  publishedCode: string;
  publishedMessage: string;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  failureCount: number;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  lastScanSeq: number;
  stateVersion: number;
  firstFailedAt: string | null;
  lastFailedAt: string | null;
  lastSucceededAt: string | null;
  updatedAt: string;
}

export interface SourceStatusChangePayload {
  workspaceId: string;
  deviceId: string;
  sourceKey: string;
  status: SourceHealthStatus;
  category: SourceHealthCategory;
  severity: SourceIssueSeverity | 'info';
  code: string;
  stateVersion: number;
}

export interface ReconcileSourceHealthInput {
  workspaceId?: string;
  deviceId?: string;
  agents: readonly Agent[];
  issues: readonly SourceIssue[];
  completeScan: boolean;
  scanSeq?: number;
  nowIso?: string;
  recoveryThreshold?: number;
}

export interface ReconcileSourceHealthResult {
  nextRecords: SourceHealthRecord[];
  changedRecords: SourceHealthRecord[];
  statusChanges: SourceStatusChangePayload[];
  effectiveIssues: SourceIssue[];
  degradedSources: Set<string>;
  suppressedRestartSources: Set<string>;
  publishedChanged: boolean;
}

const MISSING_TOOL_CODES = new Set([
  'cli_not_installed',
  'binary_not_found',
  'runtime_not_installed',
  'tool_not_found',
  'enoent',
]);

const CONFIG_ERROR_CODES = new Set([
  'invalid_config',
  'config_error',
  'unsupported_runtime',
  'invalid_profile',
  'profile_not_found',
]);

const AUTH_ERROR_CODES = new Set([
  'auth_required',
  'unauthorized',
  'login_required',
  'token_expired',
  'unauthenticated',
  'forbidden',
]);

export function classifySourceIssueCategory(
  code: string,
  severity: SourceIssueSeverity,
): SourceHealthCategory {
  const normalized = code.trim().toLowerCase();
  if (MISSING_TOOL_CODES.has(normalized)) return 'permanent_missing_tool';
  if (CONFIG_ERROR_CODES.has(normalized)) return 'permanent_config';
  if (AUTH_ERROR_CODES.has(normalized)) return 'auth_required';
  if (severity === 'warning') {
    return isIncompleteCatalogIssue({ code, severity }) ? 'partial' : 'permanent_missing_tool';
  }
  return 'transient';
}

function sanitizePublishedCode(code: string): string {
  const trimmed = code.trim();
  if (!trimmed) return 'source_unavailable';
  // Keep normalized public error codes; strip accidental paths or whitespace.
  return /^[a-z0-9_.:-]{1,64}$/i.test(trimmed) ? trimmed : 'source_unavailable';
}

function isSameScanOrder(prior: SourceHealthRecord | undefined, scanSeq?: number): boolean {
  if (!prior || scanSeq === undefined || scanSeq <= 0 || prior.lastScanSeq <= 0) return false;
  return scanSeq < prior.lastScanSeq;
}

function reconcileSingleSource(
  sourceKey: string,
  prior: SourceHealthRecord | undefined,
  issuesForSource: readonly SourceIssue[],
  params: {
    workspaceId: string;
    deviceId: string;
    completeScan: boolean;
    scanSeq: number;
    nowIso: string;
    recoveryThreshold: number;
  },
): {
  record: SourceHealthRecord;
  persistedChanged: boolean;
  publishedChanged: boolean;
  suppressedRestart: boolean;
} {
  const { workspaceId, deviceId, completeScan, scanSeq, nowIso, recoveryThreshold } = params;

  if (isSameScanOrder(prior, scanSeq)) {
    return {
      record: prior!,
      persistedChanged: false,
      publishedChanged: false,
      suppressedRestart: false,
    };
  }

  const nextScanSeq =
    scanSeq > 0 ? Math.max(prior?.lastScanSeq ?? 0, scanSeq) : (prior?.lastScanSeq ?? 0);

  const hadRestartIssue = issuesForSource.some((issue) => isDaemonRestartSourceIssue(issue));
  const actionableIssues = hadRestartIssue
    ? issuesForSource.filter((issue) => !isDaemonRestartSourceIssue(issue))
    : issuesForSource;

  const errorIssues = actionableIssues.filter(
    (issue) => normalizeSourceIssueSeverity(issue.code, issue.severity) === 'error',
  );
  const warningIssues = actionableIssues.filter(
    (issue) => normalizeSourceIssueSeverity(issue.code, issue.severity) === 'warning',
  );

  // Daemon-shutdown / restart transient interruption: never poison `source_health` as
  // degraded, and never treat the interrupted scan as a complete scan for pruning.
  if (hadRestartIssue && errorIssues.length === 0 && warningIssues.length === 0) {
    return reconcileSuppressedRestartSource(sourceKey, prior, {
      workspaceId,
      deviceId,
      nextScanSeq,
      nowIso,
    });
  }

  // Case 1: Error-severity issue -> immediately mark degraded on first failure;
  // consecutive failures update diagnostic counters without flapping published state.
  if (errorIssues.length > 0) {
    const primary = errorIssues[0]!;
    const safeCode = sanitizePublishedCode(primary.code);
    const nextCategory = classifySourceIssueCategory(safeCode, 'error');

    if (!prior || prior.status !== 'degraded') {
      const record: SourceHealthRecord = {
        workspaceId,
        deviceId,
        sourceKey,
        status: 'degraded',
        category: nextCategory,
        severity: 'error',
        publishedCode: safeCode,
        publishedMessage: primary.message,
        lastErrorCode: safeCode,
        lastErrorMessage: primary.message,
        failureCount: (prior?.failureCount ?? 0) + 1,
        consecutiveFailures: 1,
        consecutiveSuccesses: 0,
        lastScanSeq: nextScanSeq,
        stateVersion: (prior?.stateVersion ?? 0) + 1,
        firstFailedAt: prior?.firstFailedAt ?? nowIso,
        lastFailedAt: nowIso,
        lastSucceededAt: prior?.lastSucceededAt ?? null,
        updatedAt: nowIso,
      };
      return {
        record,
        persistedChanged: true,
        publishedChanged: true,
        suppressedRestart: false,
      };
    }

    const categoryShifted = prior.category !== nextCategory;
    const record: SourceHealthRecord = {
      ...prior,
      category: categoryShifted ? nextCategory : prior.category,
      publishedCode: categoryShifted ? safeCode : prior.publishedCode,
      publishedMessage: categoryShifted ? primary.message : prior.publishedMessage,
      lastErrorCode: safeCode,
      lastErrorMessage: primary.message,
      failureCount: prior.failureCount + 1,
      consecutiveFailures: prior.consecutiveFailures + 1,
      consecutiveSuccesses: 0,
      lastScanSeq: nextScanSeq,
      stateVersion: categoryShifted ? prior.stateVersion + 1 : prior.stateVersion,
      lastFailedAt: nowIso,
      updatedAt: nowIso,
    };
    return {
      record,
      persistedChanged: true,
      publishedChanged: categoryShifted,
      suppressedRestart: false,
    };
  }

  // Case 2: Warning-only issue (e.g. partial scan or optional missing CLI).
  if (warningIssues.length > 0) {
    const primary = warningIssues[0]!;
    const safeCode = sanitizePublishedCode(primary.code);
    const nextCategory = classifySourceIssueCategory(safeCode, 'warning');
    const isIncomplete = warningIssues.some((issue) => isIncompleteCatalogIssue(issue));

    // A partial / incomplete observation can never confirm recovery from `degraded`.
    if (prior?.status === 'degraded') {
      if (isIncomplete || !completeScan) {
        const record: SourceHealthRecord = {
          ...prior,
          lastScanSeq: nextScanSeq,
          updatedAt: nowIso,
        };
        return {
          record,
          persistedChanged: nextScanSeq !== prior.lastScanSeq,
          publishedChanged: false,
          suppressedRestart: false,
        };
      }
      // Permanent warning (e.g. optional tool not installed) replaces transient failure.
      const record: SourceHealthRecord = {
        ...prior,
        status: 'warning',
        category: nextCategory,
        severity: 'warning',
        publishedCode: safeCode,
        publishedMessage: primary.message,
        consecutiveFailures: 0,
        consecutiveSuccesses: 0,
        lastScanSeq: nextScanSeq,
        stateVersion: prior.stateVersion + 1,
        updatedAt: nowIso,
      };
      return {
        record,
        persistedChanged: true,
        publishedChanged: true,
        suppressedRestart: false,
      };
    }

    const warningChanged =
      !prior ||
      prior.status !== 'warning' ||
      prior.publishedCode !== safeCode ||
      prior.publishedMessage !== primary.message;
    const record: SourceHealthRecord = {
      workspaceId,
      deviceId,
      sourceKey,
      status: 'warning',
      category: nextCategory,
      severity: 'warning',
      publishedCode: safeCode,
      publishedMessage: primary.message,
      lastErrorCode: prior?.lastErrorCode ?? null,
      lastErrorMessage: prior?.lastErrorMessage ?? null,
      failureCount: prior?.failureCount ?? 0,
      consecutiveFailures: 0,
      consecutiveSuccesses: 0,
      lastScanSeq: nextScanSeq,
      stateVersion: warningChanged ? (prior?.stateVersion ?? 0) + 1 : (prior?.stateVersion ?? 1),
      firstFailedAt: prior?.firstFailedAt ?? null,
      lastFailedAt: prior?.lastFailedAt ?? null,
      lastSucceededAt: prior?.lastSucceededAt ?? null,
      updatedAt: nowIso,
    };
    return {
      record,
      persistedChanged: warningChanged || nextScanSeq !== (prior?.lastScanSeq ?? 0),
      publishedChanged: warningChanged,
      suppressedRestart: false,
    };
  }

  // Case 3: Clean scan with zero issues for this source.
  if (prior?.status === 'degraded') {
    const priorWasTransientRestart = isTransientBrokerConnectionIssue({
      code: prior.publishedCode,
      message: prior.publishedMessage,
    });
    if (priorWasTransientRestart) {
      // Transient broker/restart disconnect recovers immediately on the first healthy observation.
      const record: SourceHealthRecord = {
        ...prior,
        status: 'healthy',
        category: 'healthy',
        severity: 'info',
        publishedCode: '',
        publishedMessage: '',
        consecutiveFailures: 0,
        consecutiveSuccesses: Math.max(1, prior.consecutiveSuccesses + 1),
        lastScanSeq: nextScanSeq,
        stateVersion: prior.stateVersion + 1,
        lastSucceededAt: nowIso,
        updatedAt: nowIso,
      };
      return {
        record,
        persistedChanged: true,
        publishedChanged: true,
        suppressedRestart: false,
      };
    }
    if (!completeScan) {
      // Partial / indexed scans cannot accumulate recovery proof.
      return {
        record: prior,
        persistedChanged: false,
        publishedChanged: false,
        suppressedRestart: false,
      };
    }
    const nextSuccesses = prior.consecutiveSuccesses + 1;
    if (nextSuccesses < recoveryThreshold) {
      const record: SourceHealthRecord = {
        ...prior,
        consecutiveSuccesses: nextSuccesses,
        lastScanSeq: nextScanSeq,
        lastSucceededAt: nowIso,
        updatedAt: nowIso,
      };
      return {
        record,
        persistedChanged: true,
        publishedChanged: false,
        suppressedRestart: false,
      };
    }
    // Confirmed recovery after `recoveryThreshold` consecutive complete healthy scans.
    const record: SourceHealthRecord = {
      ...prior,
      status: 'healthy',
      category: 'healthy',
      severity: 'info',
      publishedCode: '',
      publishedMessage: '',
      consecutiveFailures: 0,
      consecutiveSuccesses: nextSuccesses,
      lastScanSeq: nextScanSeq,
      stateVersion: prior.stateVersion + 1,
      lastSucceededAt: nowIso,
      updatedAt: nowIso,
    };
    return {
      record,
      persistedChanged: true,
      publishedChanged: true,
      suppressedRestart: false,
    };
  }

  if (prior?.status === 'warning') {
    const record: SourceHealthRecord = {
      ...prior,
      status: 'healthy',
      category: 'healthy',
      severity: 'info',
      publishedCode: '',
      publishedMessage: '',
      consecutiveFailures: 0,
      consecutiveSuccesses: 1,
      lastScanSeq: nextScanSeq,
      stateVersion: prior.stateVersion + 1,
      lastSucceededAt: nowIso,
      updatedAt: nowIso,
    };
    return {
      record,
      persistedChanged: true,
      publishedChanged: true,
      suppressedRestart: false,
    };
  }

  if (!prior) {
    const record: SourceHealthRecord = {
      workspaceId,
      deviceId,
      sourceKey,
      status: 'healthy',
      category: 'healthy',
      severity: 'info',
      publishedCode: '',
      publishedMessage: '',
      lastErrorCode: null,
      lastErrorMessage: null,
      failureCount: 0,
      consecutiveFailures: 0,
      consecutiveSuccesses: completeScan ? 1 : 0,
      lastScanSeq: nextScanSeq,
      stateVersion: 1,
      firstFailedAt: null,
      lastFailedAt: null,
      lastSucceededAt: nowIso,
      updatedAt: nowIso,
    };
    return {
      record,
      persistedChanged: true,
      publishedChanged: false,
      suppressedRestart: false,
    };
  }

  return {
    record: prior,
    persistedChanged: false,
    publishedChanged: false,
    suppressedRestart: false,
  };
}

/**
 * Pure durable `source_health` reconciliation across all observed sources in one scan.
 *
 * - First real failure immediately marks the source `degraded`.
 * - Consecutive failures or single-scan fail/ok flapping never flip published state.
 * - Only `recoveryThreshold` (default 2) consecutive independent complete healthy scans
 *   confirm recovery to `healthy`.
 * - Unexecuted sources absent from `agents` and `issues` keep their prior state intact.
 */
export function reconcileSourceHealth(
  existing: ReadonlyMap<string, SourceHealthRecord>,
  input: ReconcileSourceHealthInput,
): ReconcileSourceHealthResult {
  const workspaceId = input.workspaceId ?? DEFAULT_SOURCE_HEALTH_WORKSPACE;
  const deviceId = input.deviceId ?? DEFAULT_SOURCE_HEALTH_DEVICE;
  const nowIso = input.nowIso ?? new Date().toISOString();
  const scanSeq = Math.max(0, Math.trunc(input.scanSeq ?? 0));
  const recoveryThreshold = Math.max(
    1,
    Math.trunc(input.recoveryThreshold ?? SOURCE_HEALTH_RECOVERY_THRESHOLD),
  );

  const issuesBySource = new Map<string, SourceIssue[]>();
  for (const issue of input.issues) {
    const list = issuesBySource.get(issue.agent);
    if (list) list.push(issue);
    else issuesBySource.set(issue.agent, [issue]);
  }

  const touchedSources = new Set<string>();
  for (const agent of input.agents) touchedSources.add(agent);
  for (const agent of issuesBySource.keys()) touchedSources.add(agent);

  const merged = new Map<string, SourceHealthRecord>(existing);
  const changedRecords: SourceHealthRecord[] = [];
  const statusChanges: SourceStatusChangePayload[] = [];
  const suppressedRestartSources = new Set<string>();
  let publishedChanged = false;

  for (const sourceKey of [...touchedSources].sort()) {
    const prior = existing.get(sourceKey);
    const step = reconcileSingleSource(sourceKey, prior, issuesBySource.get(sourceKey) ?? [], {
      workspaceId,
      deviceId,
      completeScan: input.completeScan,
      scanSeq,
      nowIso,
      recoveryThreshold,
    });
    if (step.suppressedRestart) suppressedRestartSources.add(sourceKey);
    if (prior || step.persistedChanged) merged.set(sourceKey, step.record);
    if (step.persistedChanged) changedRecords.push(step.record);
    if (step.publishedChanged) {
      publishedChanged = true;
      statusChanges.push({
        workspaceId: step.record.workspaceId,
        deviceId: step.record.deviceId,
        sourceKey: step.record.sourceKey,
        status: step.record.status,
        category: step.record.category,
        severity: step.record.severity,
        code: step.record.publishedCode || 'healthy',
        stateVersion: step.record.stateVersion,
      });
    }
  }

  const nextRecords = [...merged.values()].sort((a, b) => a.sourceKey.localeCompare(b.sourceKey));
  const degradedSources = new Set<string>();
  const effectiveIssues = buildEffectiveIssuesFromRecords(nextRecords, degradedSources);

  return {
    nextRecords,
    changedRecords,
    statusChanges,
    effectiveIssues,
    degradedSources,
    suppressedRestartSources,
    publishedChanged,
  };
}
