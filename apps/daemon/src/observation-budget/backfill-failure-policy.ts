/**
 * Failure classification, backoff escalation, and log-rate-limiting policy for
 * observer pending-session backfill.
 *
 * Keeps transient I/O or lock errors retrying promptly while preventing
 * deterministic unreadable/oversized/missing historical sessions from spinning
 * in 5-minute hot loops and flooding logs until the underlying session changes.
 */

export type CollectSessionOutcome =
  | boolean
  | { readonly ok: true }
  | { readonly ok: false; readonly code: string };

export type NormalizedCollectOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: string };

export const TRANSIENT_BACKFILL_BACKOFF_MS = [
  5_000, 15_000, 60_000, 300_000, 900_000, 1_800_000,
] as const;

export const DETERMINISTIC_BACKFILL_BACKOFF_MS = [
  15_000, 60_000, 300_000, 1_800_000, 7_200_000, 21_600_000,
] as const;

export const LONG_FAILING_ATTEMPT_THRESHOLD = 3;

const DETERMINISTIC_FAILURE_CODES: ReadonlySet<string> = new Set([
  'source_unavailable',
  'session_not_found',
  'ipc_frame_too_large',
  'corrupt_history',
  'invalid_history_coverage',
  'payload_too_large',
]);

export function normalizeCollectOutcome(outcome: CollectSessionOutcome): NormalizedCollectOutcome {
  if (outcome === true) return { ok: true };
  if (outcome === false) return { ok: false, code: 'unknown' };
  if (outcome.ok) return { ok: true };
  return { ok: false, code: outcome.code || 'unknown' };
}

export function isDeterministicBackfillFailure(code: string): boolean {
  return DETERMINISTIC_FAILURE_CODES.has(code);
}

export function nextBackfillDelayMs(attempts: number, code: string): number {
  const safeAttempt = Math.max(1, Math.trunc(attempts));
  const schedule = isDeterministicBackfillFailure(code)
    ? DETERMINISTIC_BACKFILL_BACKOFF_MS
    : TRANSIENT_BACKFILL_BACKOFF_MS;
  return schedule[Math.min(safeAttempt - 1, schedule.length - 1)]!;
}

/**
 * Emit a repeated-failure warning once the threshold is reached, then only on
 * failure-code changes or sparse logarithmic intervals (attempts 3, 4, 6, 8,
 * 16, 32, ...) so permanently broken historical files stay observable without
 * spamming logs every retry cycle.
 */
export function shouldWarnLongFailingBackfill(
  attempts: number,
  previousCode: string | undefined,
  nextCode: string,
): boolean {
  if (attempts < LONG_FAILING_ATTEMPT_THRESHOLD) return false;
  if (attempts === LONG_FAILING_ATTEMPT_THRESHOLD) return true;
  if (previousCode !== undefined && previousCode !== nextCode) return true;
  if (attempts === 4 || attempts === 6) return true;
  return attempts >= 8 && (attempts & (attempts - 1)) === 0;
}
