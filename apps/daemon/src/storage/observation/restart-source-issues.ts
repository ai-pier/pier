import type { Agent, SessionList, SourceIssue } from '@ai-pier/core';
import { BROKER_DETACHED_MESSAGE } from '../../runtime-broker-protocol.ts';
import type { PendingCatalogChange } from '../catalog-change-log.ts';
import type { SourceHealthRecord, SourceStatusChangePayload } from './source-health.ts';

export function buildSourceStatusCatalogChanges(
  statusChanges: readonly SourceStatusChangePayload[],
): PendingCatalogChange[] {
  return statusChanges.map((sourceStatus) => ({
    op: 'source.status',
    sessionId: `source:${sourceStatus.sourceKey}`,
    cwd: '',
    sourceStatus,
  }));
}

export interface ClearTransientRestartHealthResult {
  nextRecords: SourceHealthRecord[];
  changedRecords: SourceHealthRecord[];
  statusChanges: SourceStatusChangePayload[];
  effectiveIssues: SourceIssue[];
  clearedSources: string[];
}

const DAEMON_RESTART_ISSUE_CODES = new Set([
  'daemon_restarting',
  'daemon_restarting_for_update',
  'service_restarting',
  'server_shutting_down',
  'broker_detached',
]);

/**
 * Daemon-shutdown / restart maintenance errors are carried by dedicated lifecycle
 * maintenance banners and must never pollute per-runtime `catalog.issues` or
 * durable `source_health`.
 */
export function isDaemonRestartSourceIssue(
  issue: Pick<SourceIssue, 'code'> & { message?: string | null },
): boolean {
  const code = issue.code.trim().toLowerCase();
  if (DAEMON_RESTART_ISSUE_CODES.has(code)) return true;
  if (code === 'delivery_unknown') {
    const msg = typeof issue.message === 'string' ? issue.message.trim() : '';
    return msg === BROKER_DETACHED_MESSAGE || msg.includes(BROKER_DETACHED_MESSAGE);
  }
  return false;
}

/**
 * Transient broker/daemon connection errors that must converge immediately once a
 * fresh daemon starts up or the runtime broker handshake succeeds.
 */
export function isTransientBrokerConnectionIssue(
  issue: Pick<SourceIssue, 'code'> & { message?: string | null },
): boolean {
  if (isDaemonRestartSourceIssue(issue)) return true;
  return issue.code.trim().toLowerCase() === 'delivery_unknown';
}

export function filterDaemonRestartIssues(issues: readonly SourceIssue[]): SourceIssue[] {
  return issues.filter((issue) => !isDaemonRestartSourceIssue(issue));
}

export function partitionCatalogRestartIssues(
  list: SessionList,
  agents: readonly Agent[],
): {
  observedAgents: Agent[];
  actionableIssues: SourceIssue[];
  allSuppressed: boolean;
  effectiveList: SessionList;
} {
  const restartedAgents = new Set(
    list.issues.filter(isDaemonRestartSourceIssue).map((issue) => issue.agent),
  );
  if (restartedAgents.size === 0) {
    return {
      observedAgents: [...agents],
      actionableIssues: list.issues,
      allSuppressed: false,
      effectiveList: list,
    };
  }
  const observedAgents = agents.filter((agent) => !restartedAgents.has(agent));
  const actionableIssues = filterDaemonRestartIssues(list.issues);
  return {
    observedAgents,
    actionableIssues,
    allSuppressed: observedAgents.length === 0,
    effectiveList: { ...list, issues: actionableIssues },
  };
}

export function reconcileSuppressedRestartSource(
  sourceKey: string,
  prior: SourceHealthRecord | undefined,
  params: { workspaceId: string; deviceId: string; nextScanSeq: number; nowIso: string },
): {
  record: SourceHealthRecord;
  persistedChanged: boolean;
  publishedChanged: boolean;
  suppressedRestart: true;
} {
  const { workspaceId, deviceId, nextScanSeq, nowIso } = params;
  if (
    prior &&
    prior.status !== 'healthy' &&
    isDaemonRestartSourceIssue({ code: prior.publishedCode, message: prior.publishedMessage })
  ) {
    return {
      record: {
        ...prior,
        status: 'healthy',
        category: 'healthy',
        severity: 'info',
        publishedCode: '',
        publishedMessage: '',
        consecutiveFailures: 0,
        lastScanSeq: nextScanSeq,
        stateVersion: prior.stateVersion + 1,
        updatedAt: nowIso,
      },
      persistedChanged: true,
      publishedChanged: true,
      suppressedRestart: true,
    };
  }
  if (prior) {
    return {
      record: prior,
      persistedChanged: false,
      publishedChanged: false,
      suppressedRestart: true,
    };
  }
  return {
    record: {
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
      consecutiveSuccesses: 0,
      lastScanSeq: nextScanSeq,
      stateVersion: 1,
      firstFailedAt: null,
      lastFailedAt: null,
      lastSucceededAt: null,
      updatedAt: nowIso,
    },
    persistedChanged: false,
    publishedChanged: false,
    suppressedRestart: true,
  };
}

export function buildEffectiveIssuesFromRecords(
  records: readonly SourceHealthRecord[],
  degradedSources?: Set<string>,
): SourceIssue[] {
  const effectiveIssues: SourceIssue[] = [];
  for (const record of records) {
    if (record.status === 'degraded') {
      degradedSources?.add(record.sourceKey);
      effectiveIssues.push({
        agent: record.sourceKey,
        code: record.publishedCode || 'source_unavailable',
        message: record.publishedMessage || 'Source unavailable',
        severity: 'error',
      });
    } else if (record.status === 'warning') {
      effectiveIssues.push({
        agent: record.sourceKey,
        code: record.publishedCode || 'source_warning',
        message: record.publishedMessage || 'Source warning',
        severity: 'warning',
      });
    }
  }
  return effectiveIssues;
}

/**
 * Converge any persisted transient daemon-restart / broker-disconnect health rows back
 * to `healthy` once a fresh daemon boots or the runtime broker handshake succeeds.
 * Real runtime failures (e.g. `cli_not_installed`, `auth_required`, `source_timeout`)
 * remain untouched.
 */
export function clearTransientRestartHealthRecords(
  existing: ReadonlyMap<string, SourceHealthRecord>,
  nowIso = new Date().toISOString(),
): ClearTransientRestartHealthResult {
  const merged = new Map<string, SourceHealthRecord>(existing);
  const changedRecords: SourceHealthRecord[] = [];
  const statusChanges: SourceStatusChangePayload[] = [];
  const clearedSources: string[] = [];

  for (const [sourceKey, prior] of [...existing.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (prior.status === 'healthy') continue;
    if (
      !isTransientBrokerConnectionIssue({
        code: prior.publishedCode,
        message: prior.publishedMessage,
      })
    ) {
      continue;
    }
    const next: SourceHealthRecord = {
      ...prior,
      status: 'healthy',
      category: 'healthy',
      severity: 'info',
      publishedCode: '',
      publishedMessage: '',
      consecutiveFailures: 0,
      consecutiveSuccesses: Math.max(1, prior.consecutiveSuccesses),
      stateVersion: prior.stateVersion + 1,
      lastSucceededAt: nowIso,
      updatedAt: nowIso,
    };
    merged.set(sourceKey, next);
    changedRecords.push(next);
    clearedSources.push(sourceKey);
    statusChanges.push({
      workspaceId: next.workspaceId,
      deviceId: next.deviceId,
      sourceKey: next.sourceKey,
      status: 'healthy',
      category: 'healthy',
      severity: 'info',
      code: 'healthy',
      stateVersion: next.stateVersion,
    });
  }

  const nextRecords = [...merged.values()].sort((a, b) => a.sourceKey.localeCompare(b.sourceKey));
  return {
    nextRecords,
    changedRecords,
    statusChanges,
    effectiveIssues: buildEffectiveIssuesFromRecords(nextRecords),
    clearedSources,
  };
}
