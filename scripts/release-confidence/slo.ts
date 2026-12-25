// Pure SLO evaluation and reporting primitives for the Release Confidence Pipeline.

export interface SloMetrics {
  idleCpuPercent: number;
  idleRcharMbPerSec: number | null;
  rssMb: number;
  spuriousEventsDelta: number;
  coreApi5xxCount: number;
  sessionsColdP95Ms: number;
  sessionsHotP95Ms: number;
  mattersWorkspaceInitialP95Ms: number;
  mattersWorkspaceRevalidateP95Ms: number;
  mattersWorkspaceBytes: number;
  mattersWorkspaceEtagSupported: boolean;
  mattersWorkspace304Hit: boolean;
  worldSnapshotStatus: number;
  worldSnapshotError: string | null;
  worldSnapshotMs: number;
  worldReadCursorHit: boolean;
  worldReadCursorDegraded: boolean;
  typingSetItemCalls: number;
  typingKeyCalls: number;
  typingKeystrokeP95Ms: number;
  typingDroppedChars: number;
}

export interface SloThresholds {
  mode: 'strict' | 'baseline';
  maxCoreApi5xx: number;
  maxSpuriousEvents: number;
  maxIdleCpuPercent: number;
  maxIdleRcharMbPerSec: number;
  maxSessionsHotP95Ms: number;
  maxMattersRevalidateP95Ms: number;
  requireMatters304: boolean;
  maxTypingSetItemCalls: number;
  maxTypingKeystrokeP95Ms: number;
  maxTypingDroppedChars: number;
  requireWorldSnapshotOk: boolean;
  requireWorldReadCursorOk: boolean;
}

export interface SloViolation {
  metric: keyof SloMetrics;
  actual: number | boolean | string | null;
  limit: number | boolean | string;
  message: string;
}

export interface SloEvaluationResult {
  passed: boolean;
  mode: SloThresholds['mode'];
  violations: SloViolation[];
  summary: string;
}

export const STRICT_SLO_THRESHOLDS: SloThresholds = {
  mode: 'strict',
  maxCoreApi5xx: 0,
  maxSpuriousEvents: 0,
  maxIdleCpuPercent: 10,
  maxIdleRcharMbPerSec: 2,
  maxSessionsHotP95Ms: 50,
  maxMattersRevalidateP95Ms: 15,
  requireMatters304: true,
  maxTypingSetItemCalls: 5,
  maxTypingKeystrokeP95Ms: 25,
  maxTypingDroppedChars: 0,
  requireWorldSnapshotOk: true,
  requireWorldReadCursorOk: true,
};

export const BASELINE_SANITY_THRESHOLDS: SloThresholds = {
  mode: 'baseline',
  maxCoreApi5xx: 0,
  maxSpuriousEvents: 100_000,
  maxIdleCpuPercent: 400,
  maxIdleRcharMbPerSec: 500,
  maxSessionsHotP95Ms: 10_000,
  maxMattersRevalidateP95Ms: 10_000,
  requireMatters304: false,
  maxTypingSetItemCalls: 10_000,
  maxTypingKeystrokeP95Ms: 2_000,
  maxTypingDroppedChars: 0,
  requireWorldSnapshotOk: false,
  requireWorldReadCursorOk: false,
};

export function computePercentile(values: readonly number[], percentile: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const clamped = Math.max(0, Math.min(100, percentile));
  const index = Math.min(sorted.length - 1, Math.ceil((clamped / 100) * sorted.length) - 1);
  return Number(sorted[Math.max(0, index)]!.toFixed(2));
}

export function evaluateSloReport(
  metrics: SloMetrics,
  thresholds: SloThresholds = STRICT_SLO_THRESHOLDS,
): SloEvaluationResult {
  const violations: SloViolation[] = [];

  if (metrics.coreApi5xxCount > thresholds.maxCoreApi5xx) {
    violations.push({
      metric: 'coreApi5xxCount',
      actual: metrics.coreApi5xxCount,
      limit: thresholds.maxCoreApi5xx,
      message: `Core API returned ${metrics.coreApi5xxCount} HTTP 5xx response(s) (limit ${thresholds.maxCoreApi5xx})`,
    });
  }

  if (metrics.worldSnapshotStatus >= 500) {
    violations.push({
      metric: 'worldSnapshotStatus',
      actual: metrics.worldSnapshotStatus,
      limit: 200,
      message: `GET /api/plugins/world/snapshot failed with HTTP ${metrics.worldSnapshotStatus}`,
    });
  }

  if (metrics.spuriousEventsDelta > thresholds.maxSpuriousEvents) {
    violations.push({
      metric: 'spuriousEventsDelta',
      actual: metrics.spuriousEventsDelta,
      limit: thresholds.maxSpuriousEvents,
      message: `Spurious steady-state events delta ${metrics.spuriousEventsDelta} exceeded limit ${thresholds.maxSpuriousEvents}`,
    });
  }

  if (metrics.idleCpuPercent > thresholds.maxIdleCpuPercent) {
    violations.push({
      metric: 'idleCpuPercent',
      actual: metrics.idleCpuPercent,
      limit: thresholds.maxIdleCpuPercent,
      message: `Idle CPU ${metrics.idleCpuPercent.toFixed(2)}% exceeded limit ${thresholds.maxIdleCpuPercent}%`,
    });
  }

  if (
    metrics.idleRcharMbPerSec !== null &&
    metrics.idleRcharMbPerSec > thresholds.maxIdleRcharMbPerSec
  ) {
    violations.push({
      metric: 'idleRcharMbPerSec',
      actual: metrics.idleRcharMbPerSec,
      limit: thresholds.maxIdleRcharMbPerSec,
      message: `Idle /proc/io rchar ${metrics.idleRcharMbPerSec.toFixed(2)} MB/s exceeded limit ${thresholds.maxIdleRcharMbPerSec} MB/s`,
    });
  }

  if (metrics.sessionsHotP95Ms > thresholds.maxSessionsHotP95Ms) {
    violations.push({
      metric: 'sessionsHotP95Ms',
      actual: metrics.sessionsHotP95Ms,
      limit: thresholds.maxSessionsHotP95Ms,
      message: `GET /api/sessions hot P95 ${metrics.sessionsHotP95Ms.toFixed(2)}ms exceeded limit ${thresholds.maxSessionsHotP95Ms}ms`,
    });
  }

  if (thresholds.requireMatters304 && !metrics.mattersWorkspace304Hit) {
    violations.push({
      metric: 'mattersWorkspace304Hit',
      actual: metrics.mattersWorkspace304Hit,
      limit: true,
      message: 'GET /api/matters/workspace did not return HTTP 304 on If-None-Match revalidation',
    });
  }

  if (metrics.mattersWorkspaceRevalidateP95Ms > thresholds.maxMattersRevalidateP95Ms) {
    violations.push({
      metric: 'mattersWorkspaceRevalidateP95Ms',
      actual: metrics.mattersWorkspaceRevalidateP95Ms,
      limit: thresholds.maxMattersRevalidateP95Ms,
      message: `GET /api/matters/workspace revalidate P95 ${metrics.mattersWorkspaceRevalidateP95Ms.toFixed(2)}ms exceeded limit ${thresholds.maxMattersRevalidateP95Ms}ms`,
    });
  }

  if (metrics.typingSetItemCalls > thresholds.maxTypingSetItemCalls) {
    violations.push({
      metric: 'typingSetItemCalls',
      actual: metrics.typingSetItemCalls,
      limit: thresholds.maxTypingSetItemCalls,
      message: `Typing localStorage.setItem count ${metrics.typingSetItemCalls} exceeded limit ${thresholds.maxTypingSetItemCalls}`,
    });
  }

  if (metrics.typingKeystrokeP95Ms > thresholds.maxTypingKeystrokeP95Ms) {
    violations.push({
      metric: 'typingKeystrokeP95Ms',
      actual: metrics.typingKeystrokeP95Ms,
      limit: thresholds.maxTypingKeystrokeP95Ms,
      message: `Typing keystroke P95 ${metrics.typingKeystrokeP95Ms.toFixed(2)}ms exceeded limit ${thresholds.maxTypingKeystrokeP95Ms}ms`,
    });
  }

  if (metrics.typingDroppedChars > thresholds.maxTypingDroppedChars) {
    violations.push({
      metric: 'typingDroppedChars',
      actual: metrics.typingDroppedChars,
      limit: thresholds.maxTypingDroppedChars,
      message: `Typing dropped ${metrics.typingDroppedChars} character(s) (limit ${thresholds.maxTypingDroppedChars})`,
    });
  }

  if (thresholds.requireWorldSnapshotOk) {
    if (metrics.worldSnapshotStatus !== 200 && metrics.worldSnapshotStatus < 500) {
      violations.push({
        metric: 'worldSnapshotStatus',
        actual: metrics.worldSnapshotStatus,
        limit: 200,
        message: `GET /api/plugins/world/snapshot returned HTTP ${metrics.worldSnapshotStatus} (expected 200)`,
      });
    }
    if (metrics.worldSnapshotError) {
      violations.push({
        metric: 'worldSnapshotError',
        actual: metrics.worldSnapshotError,
        limit: 'none',
        message: `GET /api/plugins/world/snapshot reported error: ${metrics.worldSnapshotError}`,
      });
    }
  }

  if (thresholds.requireWorldReadCursorOk) {
    if (!metrics.worldReadCursorHit) {
      violations.push({
        metric: 'worldReadCursorHit',
        actual: metrics.worldReadCursorHit,
        limit: true,
        message:
          'GET /api/plugins/world/snapshot did not reflect seeded read cursor (silent >500 degradation)',
      });
    }
    if (metrics.worldReadCursorDegraded) {
      violations.push({
        metric: 'worldReadCursorDegraded',
        actual: metrics.worldReadCursorDegraded,
        limit: false,
        message: 'Daemon logs reported host.readSessionReadCursors degraded',
      });
    }
  }

  const passed = violations.length === 0;
  const summary = passed
    ? `SLO check PASSED (${thresholds.mode} mode)`
    : `SLO check FAILED (${thresholds.mode} mode): ${violations.length} violation(s)`;

  return {
    passed,
    mode: thresholds.mode,
    violations,
    summary,
  };
}

export interface CanaryHealthReport {
  verdict: 'PASS' | 'FAIL';
  mode: 'synthetic' | 'source-state';
  strictSlo: boolean;
  durationSec: number;
  port: number;
  startupMs: number;
  shutdownMs: number;
  stderrErrorCount: number;
  steadyState: {
    idleCpuPercent: number;
    idleRcharMbPerSec: number | null;
    rssMb: number;
    totalEventsDelta: number;
    spuriousEventsDelta: number;
  };
  api: {
    coreApi5xxCount: number;
    sessionsColdP95Ms: number;
    sessionsHotP95Ms: number;
    sessionCount: number;
    mattersWorkspaceInitialP95Ms: number;
    mattersWorkspaceRevalidateP95Ms: number;
    mattersWorkspaceBytes: number;
    mattersWorkspace304Hit: boolean;
    worldSnapshotStatus: number;
    worldSnapshotMs: number;
    worldSnapshotError: string | null;
    worldReadCursorHit: boolean;
    worldReadCursorDegraded: boolean;
  };
  screenshots: string[];
  violations: string[];
}

export function formatCanaryHealthMarkdown(report: CanaryHealthReport): string {
  const rcharLabel =
    report.steadyState.idleRcharMbPerSec === null
      ? 'N/A (non-Linux)'
      : `${report.steadyState.idleRcharMbPerSec.toFixed(2)} MB/s`;
  const lines = [
    `# AI Pier Release Shadow Canary Health Card`,
    '',
    `- **Verdict**: ${report.verdict} (${report.strictSlo ? 'strict-slo' : 'baseline'} | mode=${report.mode} | window=${report.durationSec}s)`,
    `- **Lifecycle**: startup=${report.startupMs}ms | gracefulShutdown=${report.shutdownMs}ms | stderrErrors=${report.stderrErrorCount} | coreApi5xx=${report.api.coreApi5xxCount}`,
    '',
    `| Probe | Measured |`,
    `| --- | --- |`,
    `| Idle CPU | ${report.steadyState.idleCpuPercent.toFixed(2)}% |`,
    `| Idle I/O rchar | ${rcharLabel} |`,
    `| Daemon RSS | ${report.steadyState.rssMb.toFixed(1)} MB |`,
    `| Steady-state spurious events | ${report.steadyState.spuriousEventsDelta} (total delta=${report.steadyState.totalEventsDelta}) |`,
    `| GET /api/sessions (n=${report.api.sessionCount}) | cold P95=${report.api.sessionsColdP95Ms.toFixed(1)}ms / hot P95=${report.api.sessionsHotP95Ms.toFixed(1)}ms |`,
    `| GET /api/matters/workspace | init P95=${report.api.mattersWorkspaceInitialP95Ms.toFixed(1)}ms / reval P95=${report.api.mattersWorkspaceRevalidateP95Ms.toFixed(1)}ms / 304=${report.api.mattersWorkspace304Hit} / ${report.api.mattersWorkspaceBytes} B |`,
    `| GET /api/plugins/world/snapshot | HTTP ${report.api.worldSnapshotStatus} (${report.api.worldSnapshotMs.toFixed(1)}ms) cursorHit=${report.api.worldReadCursorHit} degraded=${report.api.worldReadCursorDegraded} error=${report.api.worldSnapshotError ?? 'none'} |`,
  ];

  if (report.screenshots.length > 0) {
    lines.push('', `- **Screenshots**: ${report.screenshots.join(', ')}`);
  }

  if (report.violations.length > 0) {
    lines.push('', '## Violations');
    for (const v of report.violations) {
      lines.push(`- ${v}`);
    }
  }

  return lines.join('\n');
}
