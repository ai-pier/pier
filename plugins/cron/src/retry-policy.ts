import { PierError } from '@ai-pier/core';
import {
  cronLimits,
  type CronJob,
  type CronPluginOptions,
  type CronRun,
  type CronRunStatus,
} from './model.ts';
import {
  getCronRunPayload,
  type OnceBusyRetrySpec,
  type SettleRunningRunInput,
} from './store-types.ts';

export const DEFAULT_ONCE_BUSY_RETRY_MAX_ATTEMPTS = 16;
export const DEFAULT_ONCE_BUSY_RETRY_BASE_DELAY_MS = 15_000;
export const DEFAULT_ONCE_BUSY_RETRY_MAX_DELAY_MS = 120_000;
export const DEFAULT_ONCE_BUSY_RETRY_WINDOW_MS = 30 * 60_000;

export interface OnceBusyRetryPolicy {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly windowMs: number;
}

export const DEFAULT_ONCE_BUSY_RETRY_POLICY: OnceBusyRetryPolicy = {
  maxAttempts: DEFAULT_ONCE_BUSY_RETRY_MAX_ATTEMPTS,
  baseDelayMs: DEFAULT_ONCE_BUSY_RETRY_BASE_DELAY_MS,
  maxDelayMs: DEFAULT_ONCE_BUSY_RETRY_MAX_DELAY_MS,
  windowMs: DEFAULT_ONCE_BUSY_RETRY_WINDOW_MS,
};

/**
 * Strict allowlist of deterministic pre-delivery busy/contention error codes where
 * the message is guaranteed NOT to have been delivered to the target runtime.
 * Never includes `delivery_unknown`, timeouts, 5xx errors, or permanent errors.
 */
const RETRYABLE_BUSY_ERROR_CODES: ReadonlySet<string> = new Set([
  'session_busy',
  'send_in_progress',
  'session_in_use',
  'turn_not_steerable',
  'turn_not_active',
  'turn_completed',
  'turn_not_found',
  'steer_unavailable',
]);

export function truncateCronError(raw: string): string {
  const clean = raw.replace(/[\r\n]+/g, ' ').trim();
  if (clean.length <= cronLimits.maxErrorChars) return clean;
  return clean.slice(0, cronLimits.maxErrorChars - 1) + '…';
}

export function resolveOnceBusyRetryPolicy(options: CronPluginOptions = {}): OnceBusyRetryPolicy {
  const maxAttempts =
    options.onceBusyRetryMaxAttempts !== undefined &&
    Number.isFinite(options.onceBusyRetryMaxAttempts)
      ? Math.max(0, Math.min(100, Math.trunc(options.onceBusyRetryMaxAttempts)))
      : DEFAULT_ONCE_BUSY_RETRY_MAX_ATTEMPTS;

  const baseDelayMs =
    options.onceBusyRetryBaseDelayMs !== undefined &&
    Number.isFinite(options.onceBusyRetryBaseDelayMs)
      ? Math.max(1, Math.trunc(options.onceBusyRetryBaseDelayMs))
      : DEFAULT_ONCE_BUSY_RETRY_BASE_DELAY_MS;

  const maxDelayMs =
    options.onceBusyRetryMaxDelayMs !== undefined &&
    Number.isFinite(options.onceBusyRetryMaxDelayMs)
      ? Math.max(baseDelayMs, Math.trunc(options.onceBusyRetryMaxDelayMs))
      : Math.max(baseDelayMs, DEFAULT_ONCE_BUSY_RETRY_MAX_DELAY_MS);

  const windowMs =
    options.onceBusyRetryWindowMs !== undefined && Number.isFinite(options.onceBusyRetryWindowMs)
      ? Math.max(baseDelayMs, Math.trunc(options.onceBusyRetryWindowMs))
      : DEFAULT_ONCE_BUSY_RETRY_WINDOW_MS;

  return { maxAttempts, baseDelayMs, maxDelayMs, windowMs };
}

function isSameOperationInFlightDetails(details: unknown): boolean {
  if (!details || typeof details !== 'object') return false;
  const activeOp = (details as { activeOperation?: unknown }).activeOperation;
  if (!activeOp || typeof activeOp !== 'object') return false;
  return (activeOp as { sameOperation?: unknown }).sameOperation === true;
}

/**
 * Single source of truth for classifying whether an error code/details from a
 * session dispatch attempt represents a deterministic pre-delivery busy state.
 */
export function isRetryableBusyErrorCode(code: string | undefined, details?: unknown): boolean {
  if (!code || !RETRYABLE_BUSY_ERROR_CODES.has(code)) return false;
  if (code === 'send_in_progress' && isSameOperationInFlightDetails(details)) {
    return false;
  }
  return true;
}

/** Return true iff `err` is a typed PierError representing a retryable pre-delivery busy state. */
export function isRetryableBusyError(err: unknown): boolean {
  if (!(err instanceof PierError)) return false;
  return isRetryableBusyErrorCode(err.code, err.details);
}

/** Compute the absolute retry deadline (ms since epoch) anchored on original `job.runAt`. */
export function computeOnceRetryDeadlineMs(
  job: Pick<CronJob, 'runAt'>,
  fallbackIso: string | null | undefined,
  policy: Pick<OnceBusyRetryPolicy, 'windowMs'>,
): number | null {
  const anchorRaw = job.runAt ?? fallbackIso;
  if (!anchorRaw) return null;
  const anchorMs = Date.parse(anchorRaw);
  if (!Number.isFinite(anchorMs)) return null;
  return anchorMs + policy.windowMs;
}

/** Return true when `nowMs` has already passed the retry expiry window for a one-shot job. */
export function isOnceRetryWindowExpired(
  job: Pick<CronJob, 'runAt'>,
  nowMs: number,
  policy: Pick<OnceBusyRetryPolicy, 'windowMs'>,
  fallbackIso?: string | null,
): boolean {
  const deadlineMs = computeOnceRetryDeadlineMs(job, fallbackIso, policy);
  if (deadlineMs === null) return false;
  return nowMs > deadlineMs;
}

export function formatOnceRetryWindowExpiredError(retryCount: number, rawError?: string): string {
  const suffix = rawError ? `: ${rawError}` : '';
  return truncateCronError(
    `One-shot job aborted after ${retryCount} busy retries (retry window expired)${suffix}`,
  );
}

export type OnceBusyRetryDecision =
  | {
      action: 'retry';
      retryCount: number;
      nextRunAt: string;
      delayMs: number;
      message: string;
    }
  | {
      action: 'exhausted';
      reason: 'max_attempts' | 'window_expired';
      retryCount: number;
      message: string;
    }
  | {
      action: 'fail_fast';
      message: string;
    };

/**
 * Evaluate bounded exponential backoff and expiry window for a one-shot job that
 * failed with a retryable busy error.
 */
export function evaluateOnceBusyRetry(input: {
  job: Pick<CronJob, 'runAt' | 'retryCount'>;
  run: Pick<CronRun, 'scheduledAt' | 'startedAt'>;
  finishedAtMs: number;
  spec: OnceBusyRetrySpec;
}): OnceBusyRetryDecision {
  const { job, run, finishedAtMs, spec } = input;
  const rawError = truncateCronError(spec.rawError);
  if (spec.maxAttempts <= 0) {
    return { action: 'fail_fast', message: rawError };
  }

  const nextRetryAttempt = job.retryCount + 1;
  if (nextRetryAttempt > spec.maxAttempts) {
    return {
      action: 'exhausted',
      reason: 'max_attempts',
      retryCount: job.retryCount,
      message: truncateCronError(
        `One-shot job aborted after ${job.retryCount} busy retries (limit ${spec.maxAttempts}): ${rawError}`,
      ),
    };
  }

  const shift = Math.min(30, nextRetryAttempt - 1);
  const rawDelayMs = spec.baseDelayMs * Math.pow(2, shift);
  const delayMs = Math.min(spec.maxDelayMs, Math.max(1, Math.trunc(rawDelayMs)));

  const prevScheduledMs = Date.parse(run.scheduledAt ?? run.startedAt);
  const baseMs = Number.isFinite(prevScheduledMs)
    ? Math.max(finishedAtMs, prevScheduledMs)
    : finishedAtMs;
  const nextRetryMs = baseMs + delayMs;

  const deadlineMs = computeOnceRetryDeadlineMs(job, run.scheduledAt ?? run.startedAt, spec);
  if (deadlineMs !== null && (finishedAtMs >= deadlineMs || nextRetryMs > deadlineMs)) {
    return {
      action: 'exhausted',
      reason: 'window_expired',
      retryCount: job.retryCount,
      message: formatOnceRetryWindowExpiredError(job.retryCount, rawError),
    };
  }

  const nextRunAt = new Date(nextRetryMs).toISOString();
  return {
    action: 'retry',
    retryCount: nextRetryAttempt,
    nextRunAt,
    delayMs,
    message: truncateCronError(
      `Target session busy; retry ${nextRetryAttempt}/${spec.maxAttempts} scheduled at ${nextRunAt} (${rawError})`,
    ),
  };
}

/** The receipt, independent of the turn outcome, proves delivery. */
export function deliveredTurnResult(turnFailed: boolean) {
  return {
    delivered: true,
    status: turnFailed ? ('failed' as const) : ('succeeded' as const),
    error: turnFailed ? 'Prompt delivered, but target runtime reported a failed turn.' : null,
    incrementRunCount: true,
  };
}

export interface JobSettlementPlan {
  readonly runError: string | null;
  readonly nextRunCount: number;
  readonly nextRetryCount: number;
  readonly nextEnabled: boolean;
  readonly nextRunAt: string | null;
  readonly lastStatus: CronRunStatus;
  readonly lastError: string | null;
  readonly retryScheduled: boolean;
}

/**
 * Single source of truth shared by SQLite and PostgreSQL `settleRunningRun`
 * transactions to compute the authoritative post-run job & run state against
 * the locked latest job row.
 */
export function computeJobSettlementPlan(
  job: CronJob,
  run: CronRun,
  input: SettleRunningRunInput,
): JobSettlementPlan {
  const heldNextRunAt = getCronRunPayload(run)?.heldNextRunAt ?? null;

  const once = job.kind === 'once';
  const manual = run.trigger === 'manual';
  // Manual rows created before atomic claims left their retry in next_run_at.
  const legacyRetry = manual && once && heldNextRunAt === null && job.retryCount > 0;
  const busy = !input.delivered && input.onceBusyRetry;
  if (manual && busy && (heldNextRunAt !== null || legacyRetry)) {
    // A pause, new schedule or kind change made during dispatch takes priority.
    const restore = once && job.enabled && job.nextRunAt === null;
    return {
      runError: input.error,
      nextRunCount: job.runCount,
      nextRetryCount: job.retryCount,
      nextEnabled: job.enabled,
      nextRunAt: restore ? heldNextRunAt : job.nextRunAt,
      lastStatus: input.status,
      lastError: input.error,
      retryScheduled: false,
    };
  }

  if (!manual && busy) {
    // Only reschedule when the job is still an active, un-rescheduled one-shot job;
    // respect concurrent pause/reschedule/kind changes made while the attempt was in flight.
    if (job.kind === 'once' && job.enabled && job.nextRunAt === null) {
      const parsedFinishMs = Date.parse(input.finishedAt);
      const finishedAtMs = Number.isFinite(parsedFinishMs) ? parsedFinishMs : Date.now();
      const decision = evaluateOnceBusyRetry({
        job,
        run,
        finishedAtMs,
        spec: busy,
      });

      if (decision.action === 'retry') {
        return {
          runError: decision.message,
          nextRunCount: job.runCount,
          nextRetryCount: decision.retryCount,
          nextEnabled: true,
          nextRunAt: decision.nextRunAt,
          lastStatus: input.status,
          lastError: decision.message,
          retryScheduled: true,
        };
      }

      const nextRunCount = input.incrementRunCount ? job.runCount + 1 : job.runCount;
      return {
        runError: decision.message,
        nextRunCount,
        nextRetryCount: job.retryCount,
        nextEnabled: false,
        nextRunAt: null,
        lastStatus: input.status,
        lastError: decision.message,
        retryScheduled: false,
      };
    }

    // Job was concurrently paused, rescheduled, or converted while this attempt ran.
    const countAsRun = job.kind !== 'once' && input.incrementRunCount;
    const nextRunCount = countAsRun ? job.runCount + 1 : job.runCount;
    const reachedMax = countAsRun && job.maxRuns !== null && nextRunCount >= job.maxRuns;
    return {
      runError: input.error,
      nextRunCount,
      nextRetryCount: job.retryCount,
      nextEnabled: reachedMax ? false : job.enabled,
      nextRunAt: reachedMax ? null : job.nextRunAt,
      lastStatus: input.status,
      lastError: input.error,
      retryScheduled: false,
    };
  }

  const nextRunCount = input.incrementRunCount ? job.runCount + 1 : job.runCount;
  const reachedMax = input.incrementRunCount && job.maxRuns !== null && nextRunCount >= job.maxRuns;
  const finalizeOnce = once && job.nextRunAt === null && (!manual || heldNextRunAt !== null);
  const shouldDisable = reachedMax || finalizeOnce || legacyRetry;
  const nextRetryCount = input.delivered ? 0 : job.retryCount;

  return {
    runError: input.error,
    nextRunCount,
    nextRetryCount,
    nextEnabled: shouldDisable ? false : job.enabled,
    nextRunAt: shouldDisable ? null : job.nextRunAt,
    lastStatus: input.status,
    lastError: input.error,
    retryScheduled: false,
  };
}
