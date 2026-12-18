/**
 * Source-issue severity taxonomy.
 *
 * - `error` (P0/P1): a real failure. P1 partial source degradation is still
 *   surfaced as a low-disturbance notice; P0 total link loss keeps the blocking
 *   alert.
 * - `warning` (P2): an optional capability is absent on this machine (for
 *   example the runtime CLI binary is not installed). The main catalog stays
 *   healthy and the sidebar stays quiet.
 *
 * Severity is optional on the wire for backward compatibility: nodes older
 * than this change never send it, and the normalization below treats an
 * unknown/missing severity as `error` unless the canonical
 * `cli_not_installed` code identifies the warning case.
 */
export type SourceIssueSeverity = 'error' | 'warning';

/** Canonical code for "the optional runtime CLI is not installed on this host". */
export const CLI_NOT_INSTALLED_CODE = 'cli_not_installed';

export function normalizeSourceIssueSeverity(
  code: string,
  severity?: SourceIssueSeverity,
): SourceIssueSeverity {
  if (severity === 'warning' || severity === 'error') return severity;
  return code === CLI_NOT_INSTALLED_CODE ? 'warning' : 'error';
}

export function isWarningSourceIssue(issue: {
  code: string;
  severity?: SourceIssueSeverity;
}): boolean {
  return normalizeSourceIssueSeverity(issue.code, issue.severity) === 'warning';
}
