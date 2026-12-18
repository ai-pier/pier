import { normalizeSourceIssueSeverity, type SourceIssue } from '@ai-pier/core';

export function doctorHasBlockingFailure(
  issues: readonly SourceIssue[],
  pluginIssues: readonly unknown[],
  runtimeFailures: readonly unknown[],
): boolean {
  return (
    issues.some((issue) => normalizeSourceIssueSeverity(issue.code, issue.severity) === 'error') ||
    pluginIssues.length > 0 ||
    runtimeFailures.length > 0
  );
}
