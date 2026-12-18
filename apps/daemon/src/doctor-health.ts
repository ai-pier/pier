import { normalizeSourceIssueSeverity, type SourceIssue } from '@ai-pier/core';

function isBlockingRuntimeFailure(failure: unknown): boolean {
  if (failure && typeof failure === 'object' && 'code' in failure) {
    const code = (failure as { code?: unknown }).code;
    const severity =
      'severity' in failure ? (failure as { severity?: unknown }).severity : undefined;
    if (typeof code === 'string') {
      return (
        normalizeSourceIssueSeverity(
          code,
          severity === 'warning' || severity === 'error' ? severity : undefined,
        ) === 'error'
      );
    }
  }
  return true;
}

export function doctorHasBlockingFailure(
  issues: readonly SourceIssue[],
  pluginIssues: readonly unknown[],
  runtimeFailures: readonly unknown[],
): boolean {
  return (
    issues.some((issue) => normalizeSourceIssueSeverity(issue.code, issue.severity) === 'error') ||
    pluginIssues.length > 0 ||
    runtimeFailures.some(isBlockingRuntimeFailure)
  );
}
