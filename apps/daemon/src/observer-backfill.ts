import type { FastifyBaseLogger } from 'fastify';
import { PierError, normalizeSourceIssueSeverity, type SourceIssue } from '@ai-pier/core';

export const DEFAULT_MAX_PENDING_BACKFILL_PER_PASS = 8;
export const DEFAULT_MAX_PENDING_BACKFILL_MS = 1_500;
export const DEFAULT_COLLECT_SESSION_TIMEOUT_MS = 15_000;
export const DEFAULT_BACKFILL_YIELD_MS = 250;

const FAILURE_BACKOFF_SCHEDULE_MS = [5_000, 15_000, 60_000, 300_000] as const;
const MAX_BACKOFF_ENTRIES = 2_048;

export interface NativeObserverOptions {
  maxPendingPerPass?: number;
  maxPendingBudgetMs?: number;
  collectSessionTimeoutMs?: number;
  backfillYieldMs?: number;
}

interface FailureBackoffEntry {
  attempts: number;
  until: number;
}

export interface PendingBackfillSelection {
  eligible: string[];
  nextRetryAt?: number;
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Fair round-robin slice selector with bounded per-session failure backoff for
 * cold `observed.pending` / `history_work` backfill in `NativeObserver`.
 *
 * Ensures a large historical backlog or repeatedly failing sessions can never
 * starve real-time `native_queue` transitions (`turn.completed`, etc.) or pin
 * CPU/memory in an infinite full-table rescan loop.
 */
export class PendingBackfillScheduler {
  private cursor = '';
  private readonly retryAfter = new Map<string, FailureBackoffEntry>();

  select(
    pendingIds: readonly string[],
    excluded: ReadonlySet<string>,
    now: number,
  ): PendingBackfillSelection {
    if (this.retryAfter.size > 0) {
      const present = new Set(pendingIds);
      for (const id of this.retryAfter.keys()) {
        if (!present.has(id)) this.retryAfter.delete(id);
      }
    }

    const afterCursor: string[] = [];
    const wrapped: string[] = [];
    let nextRetryAt: number | undefined;

    for (const id of pendingIds) {
      if (excluded.has(id)) continue;
      const backoff = this.retryAfter.get(id);
      if (backoff && backoff.until > now) {
        if (nextRetryAt === undefined || backoff.until < nextRetryAt) {
          nextRetryAt = backoff.until;
        }
        continue;
      }
      if (this.cursor && id <= this.cursor) {
        wrapped.push(id);
      } else {
        afterCursor.push(id);
      }
    }

    afterCursor.sort(compareLex);
    wrapped.sort(compareLex);
    return {
      eligible: [...afterCursor, ...wrapped],
      ...(nextRetryAt !== undefined && { nextRetryAt }),
    };
  }

  advanceCursor(id: string): void {
    this.cursor = id;
  }

  recordSuccess(id: string): void {
    this.retryAfter.delete(id);
  }

  clearFailure(id: string): void {
    this.retryAfter.delete(id);
  }

  recordFailure(id: string, now: number): number {
    const prev = this.retryAfter.get(id);
    const attempts = (prev?.attempts ?? 0) + 1;
    const delayMs =
      FAILURE_BACKOFF_SCHEDULE_MS[Math.min(attempts - 1, FAILURE_BACKOFF_SCHEDULE_MS.length - 1)]!;
    const until = now + delayMs;
    this.retryAfter.delete(id);
    this.retryAfter.set(id, { attempts, until });
    if (this.retryAfter.size > MAX_BACKOFF_ENTRIES) {
      const oldest = this.retryAfter.keys().next().value;
      if (oldest !== undefined) this.retryAfter.delete(oldest);
    }
    return until;
  }

  clear(): void {
    this.cursor = '';
    this.retryAfter.clear();
  }
}

export class SourceIssueTracker {
  private readonly active = new Map<string, { agent: string; code: string }>();

  reconcile(
    issues: readonly SourceIssue[],
    mode: 'reconcile' | 'indexed',
    durationMs: number,
    log: FastifyBaseLogger,
  ): void {
    const currentErrorIssues = new Set<string>();
    for (const issue of issues) {
      if (normalizeSourceIssueSeverity(issue.code, issue.severity) === 'error') {
        const key = `${issue.agent}\0${issue.code}`;
        currentErrorIssues.add(key);
        if (!this.active.has(key)) {
          this.active.set(key, { agent: issue.agent, code: issue.code });
          log.warn(
            { agent: issue.agent, code: issue.code, mode, durationMs },
            'pier.events.source_unavailable',
          );
        } else {
          log.debug(
            { agent: issue.agent, code: issue.code, mode, durationMs },
            'pier.events.source_unavailable',
          );
        }
      } else {
        log.debug(
          { agent: issue.agent, code: issue.code, mode, durationMs },
          'pier.events.source_unavailable',
        );
      }
    }
    for (const [key, issue] of [...this.active]) {
      if (currentErrorIssues.has(key)) continue;
      this.active.delete(key);
      log.info?.(
        { agent: issue.agent, code: issue.code, mode, durationMs },
        'pier.events.source_recovered',
      );
    }
  }

  clear(): void {
    this.active.clear();
  }
}

export async function raceWithTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
  onTimeout: () => Error,
  onLateError?: (error: unknown) => void,
): Promise<T> {
  if (!(timeoutMs > 0) || !Number.isFinite(timeoutMs)) return work;
  let settled = false;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      settled = true;
      reject(onTimeout());
    }, timeoutMs);
    timer.unref?.();
  });
  const guardedWork = work.then(
    (value) => {
      settled = true;
      return value;
    },
    (error: unknown) => {
      if (settled) {
        onLateError?.(error);
        return undefined as T;
      }
      settled = true;
      throw error;
    },
  );
  try {
    return await Promise.race([guardedWork, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface NextScanDelayInput {
  now: number;
  lockBackoffUntil: number;
  urgentHint: boolean;
  nativePending: boolean;
  needsScan: boolean;
  hasRemainingBackfill: boolean;
  backfillYieldMs: number;
  catalogDue: number;
  backfillNextRetryAt?: number;
}

export function computeNextScanDelay(input: NextScanDelayInput): number {
  const backoff = Math.max(0, input.lockBackoffUntil - input.now);
  if (backoff > 0) return backoff;
  if (input.urgentHint || input.nativePending) return 0;
  if (input.needsScan) return 150;
  const retryWait =
    input.backfillNextRetryAt !== undefined
      ? Math.max(200, input.backfillNextRetryAt - input.now)
      : Number.POSITIVE_INFINITY;
  const idleDelay = Math.min(Math.max(200, input.catalogDue - input.now), retryWait);
  if (input.hasRemainingBackfill) {
    return Math.min(input.backfillYieldMs, idleDelay);
  }
  return idleDelay;
}

export interface BackfillPassContext {
  scheduler: PendingBackfillScheduler;
  pendingIds: readonly string[];
  excluded: ReadonlySet<string>;
  maxPerPass: number;
  maxBudgetMs: number;
  isClosed: () => boolean;
  hasUrgentWork: () => boolean;
  collectOne: (id: string) => Promise<boolean>;
  flushNativeIfPending: () => Promise<void>;
}

export interface BackfillPassResult {
  hasRemaining: boolean;
  nextRetryAt?: number;
}

export async function runBoundedBackfillPass(
  ctx: BackfillPassContext,
): Promise<BackfillPassResult> {
  const selection = ctx.scheduler.select(ctx.pendingIds, ctx.excluded, Date.now());
  let nextRetryAt = selection.nextRetryAt;
  const started = Date.now();
  let processed = 0;

  for (const id of selection.eligible) {
    if (ctx.isClosed()) {
      return { hasRemaining: false, ...(nextRetryAt !== undefined && { nextRetryAt }) };
    }
    if (
      processed > 0 &&
      (ctx.hasUrgentWork() ||
        processed >= ctx.maxPerPass ||
        Date.now() - started >= ctx.maxBudgetMs)
    ) {
      break;
    }
    ctx.scheduler.advanceCursor(id);
    const ok = await ctx.collectOne(id);
    if (ok) {
      ctx.scheduler.recordSuccess(id);
    } else {
      const retryAt = ctx.scheduler.recordFailure(id, Date.now());
      if (nextRetryAt === undefined || retryAt < nextRetryAt) {
        nextRetryAt = retryAt;
      }
    }
    processed += 1;
    await ctx.flushNativeIfPending();
  }

  return {
    hasRemaining: processed < selection.eligible.length,
    ...(nextRetryAt !== undefined && { nextRetryAt }),
  };
}

export function failureCode(error: unknown): string {
  return error instanceof PierError ? error.code : error instanceof Error ? error.name : 'unknown';
}
