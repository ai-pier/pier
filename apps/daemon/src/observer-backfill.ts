import type { FastifyBaseLogger } from 'fastify';
import { PierError, normalizeSourceIssueSeverity, type SourceIssue } from '@ai-pier/core';
import {
  nextBackfillDelayMs,
  normalizeCollectOutcome,
  type CollectSessionOutcome,
} from './observation-budget/backfill-failure-policy.ts';

export const DEFAULT_MAX_PENDING_BACKFILL_PER_PASS = 8;
export const DEFAULT_MAX_PENDING_BACKFILL_MS = 1_500;
export const DEFAULT_MAX_HINTS_PER_PASS = 12;
export const DEFAULT_MAX_HINTS_BUDGET_MS = 1_500;
export const DEFAULT_COLLECT_SESSION_TIMEOUT_MS = 15_000;
export const DEFAULT_BACKFILL_YIELD_MS = 250;

const MAX_BACKOFF_ENTRIES = 2_048;

export interface NativeObserverOptions {
  maxPendingPerPass?: number;
  maxPendingBudgetMs?: number;
  maxHintsPerPass?: number;
  maxHintsBudgetMs?: number;
  collectSessionTimeoutMs?: number;
  backfillYieldMs?: number;
  /** Maximum idle indexed-catalog scan interval when file-watch observers are active (default 30000ms). */
  idleCatalogIntervalMs?: number;
  /** Returns true once daemon graceful shutdown/drain has started so interrupted scans never publish. */
  isShuttingDown?: () => boolean;
}

export function resolveObserverLimits(options: NativeObserverOptions) {
  return {
    maxPendingPerPass: Math.max(
      1,
      options.maxPendingPerPass ?? DEFAULT_MAX_PENDING_BACKFILL_PER_PASS,
    ),
    maxPendingBudgetMs: Math.max(1, options.maxPendingBudgetMs ?? DEFAULT_MAX_PENDING_BACKFILL_MS),
    maxHintsPerPass: Math.max(1, options.maxHintsPerPass ?? DEFAULT_MAX_HINTS_PER_PASS),
    maxHintsBudgetMs: Math.max(1, options.maxHintsBudgetMs ?? DEFAULT_MAX_HINTS_BUDGET_MS),
    collectSessionTimeoutMs: Math.max(
      1,
      options.collectSessionTimeoutMs ?? DEFAULT_COLLECT_SESSION_TIMEOUT_MS,
    ),
    backfillYieldMs: Math.max(0, options.backfillYieldMs ?? DEFAULT_BACKFILL_YIELD_MS),
  };
}

/**
 * Drain hints in priority order (`createdHints` first) while reserving a fair
 * floor of slots for regular hints whenever both sets are non-empty so sustained
 * `createdHints` traffic can never permanently starve regular hints.
 */
export function drainPrioritizedHints(
  hints: Set<string>,
  createdHints: Set<string>,
  maxPerPass = DEFAULT_MAX_HINTS_PER_PASS,
): { orderedHints: string[]; createdSnapshot: Set<string> } {
  const createdSnapshot = new Set(createdHints);
  const created: string[] = [];
  const regular: string[] = [];
  for (const id of createdSnapshot) {
    if (hints.has(id)) created.push(id);
  }
  for (const id of hints) {
    if (!createdSnapshot.has(id)) regular.push(id);
  }
  hints.clear();
  createdHints.clear();
  if (created.length > 0 && regular.length > 0 && maxPerPass >= 2) {
    const regularReserve = Math.min(regular.length, Math.max(1, Math.floor(maxPerPass / 4)));
    const createdQuota = Math.max(1, maxPerPass - regularReserve);
    return {
      orderedHints: [
        ...created.slice(0, createdQuota),
        ...regular.slice(0, regularReserve),
        ...created.slice(createdQuota),
        ...regular.slice(regularReserve),
      ],
      createdSnapshot,
    };
  }
  return { orderedHints: [...created, ...regular], createdSnapshot };
}

export interface HintPassBudget {
  readonly maxPerPass: number;
  readonly deadlineMs: number;
  readonly countedIds: Set<string>;
}

export function createHintPassBudget(
  maxPerPass: number,
  maxBudgetMs: number,
  now = Date.now(),
): HintPassBudget {
  return {
    maxPerPass: Math.max(1, maxPerPass),
    deadlineMs: now + Math.max(1, maxBudgetMs),
    countedIds: new Set<string>(),
  };
}

export function isHintBudgetExhausted(
  budget: HintPassBudget,
  now = Date.now(),
  id?: string,
): boolean {
  if (id !== undefined && budget.countedIds.has(id)) return false;
  return (
    budget.countedIds.size > 0 &&
    (budget.countedIds.size >= budget.maxPerPass || now >= budget.deadlineMs)
  );
}

export function requeueUnprocessedHints(
  orderedHints: readonly string[],
  startIndex: number,
  createdSnapshot: ReadonlySet<string>,
  hints: Set<string>,
  createdHints: Set<string>,
  attempted?: ReadonlySet<string>,
  isRemote?: (id: string) => boolean,
): void {
  for (let i = startIndex; i < orderedHints.length; i += 1) {
    const id = orderedHints[i]!;
    if (attempted?.has(id) || isRemote?.(id)) continue;
    hints.add(id);
    if (createdSnapshot.has(id)) createdHints.add(id);
  }
}

export interface BoundedHintPassContext {
  orderedHints: readonly string[];
  createdSnapshot: ReadonlySet<string>;
  hints: Set<string>;
  createdHints: Set<string>;
  budget: HintPassBudget;
  initialExcluded?: ReadonlySet<string>;
  isClosed: () => boolean;
  isRemote: (id: string) => boolean;
  isKnown: (id: string) => Promise<boolean> | boolean;
  collectOne: (id: string) => Promise<CollectSessionOutcome>;
  hasPendingExclusion: (id: string) => boolean;
  flushNativeInline: () => Promise<void>;
}

export interface BoundedHintPassResult {
  attempted: Set<string>;
  unknownHints: string[];
  hasExcludedHint: boolean;
  aborted: boolean;
}

export async function runBoundedHintPass(
  ctx: BoundedHintPassContext,
): Promise<BoundedHintPassResult> {
  const attempted = new Set<string>();
  const unknownHints: string[] = [];
  let hasExcludedHint = false;
  for (let i = 0; i < ctx.orderedHints.length; i += 1) {
    const id = ctx.orderedHints[i]!;
    if (ctx.isClosed()) {
      return { attempted, unknownHints, hasExcludedHint, aborted: true };
    }
    if (ctx.isRemote(id)) continue;
    if (isHintBudgetExhausted(ctx.budget, Date.now(), id)) {
      requeueUnprocessedHints(
        ctx.orderedHints,
        i,
        ctx.createdSnapshot,
        ctx.hints,
        ctx.createdHints,
        attempted,
        ctx.isRemote,
      );
      break;
    }
    if (!(await ctx.isKnown(id))) {
      if (!ctx.initialExcluded?.has(id)) unknownHints.push(id);
      continue;
    }
    ctx.budget.countedIds.add(id);
    attempted.add(id);
    await ctx.collectOne(id);
    if (ctx.hasPendingExclusion(id)) hasExcludedHint = true;
    await ctx.flushNativeInline();
  }
  return { attempted, unknownHints, hasExcludedHint, aborted: false };
}

export async function runBoundedPostCatalogHints(ctx: {
  postCatalogHints: readonly string[];
  createdSnapshot: ReadonlySet<string>;
  hints: Set<string>;
  createdHints: Set<string>;
  attempted: Set<string>;
  budget: HintPassBudget;
  isClosed: () => boolean;
  isRemote: (id: string) => boolean;
  collectOne: (id: string) => Promise<CollectSessionOutcome>;
  flushNative: () => Promise<void>;
}): Promise<boolean> {
  for (let i = 0; i < ctx.postCatalogHints.length; i += 1) {
    const id = ctx.postCatalogHints[i]!;
    if (ctx.isClosed()) return true;
    if (ctx.isRemote(id) || ctx.attempted.has(id)) continue;
    if (isHintBudgetExhausted(ctx.budget, Date.now(), id)) {
      requeueUnprocessedHints(
        ctx.postCatalogHints,
        i,
        ctx.createdSnapshot,
        ctx.hints,
        ctx.createdHints,
        ctx.attempted,
        ctx.isRemote,
      );
      break;
    }
    ctx.budget.countedIds.add(id);
    ctx.attempted.add(id);
    await ctx.collectOne(id);
    await ctx.flushNative();
  }
  return false;
}

export async function reconcileUnknownHints(ctx: {
  unknownHints: readonly string[];
  createdSnapshot: ReadonlySet<string>;
  hints: Set<string>;
  createdHints: Set<string>;
  attempted: Set<string>;
  budget: HintPassBudget;
  catalogReady: boolean;
  initialReconcilePublished: boolean;
  initialHasExcluded: boolean;
  isClosed: () => boolean;
  isRemote: (id: string) => boolean;
  isKnown: (id: string) => Promise<boolean> | boolean;
  hasPendingExclusion: (id: string) => boolean;
  upsertHintedSession: (id: string) => Promise<'upserted' | 'excluded' | 'stale' | 'missing'>;
  collectOne: (id: string) => Promise<CollectSessionOutcome>;
}): Promise<{
  aborted: boolean;
  hasUnknownHint: boolean;
  forceReconcileHint: boolean;
  hasExcludedHint: boolean;
  postCatalogHints: string[];
}> {
  let hasUnknownHint = false;
  let forceReconcileHint = false;
  let hasExcludedHint = ctx.initialHasExcluded;
  const postCatalogHints: string[] = [];
  for (let i = 0; i < ctx.unknownHints.length; i += 1) {
    const id = ctx.unknownHints[i]!;
    if (ctx.isClosed()) {
      return {
        aborted: true,
        hasUnknownHint,
        forceReconcileHint,
        hasExcludedHint,
        postCatalogHints,
      };
    }
    if (!ctx.catalogReady) {
      hasUnknownHint = true;
      if (ctx.createdSnapshot.has(id) || !ctx.initialReconcilePublished) forceReconcileHint = true;
      postCatalogHints.push(id);
      continue;
    }
    if (isHintBudgetExhausted(ctx.budget, Date.now(), id)) {
      requeueUnprocessedHints(
        ctx.unknownHints,
        i,
        ctx.createdSnapshot,
        ctx.hints,
        ctx.createdHints,
        ctx.attempted,
        ctx.isRemote,
      );
      break;
    }
    ctx.budget.countedIds.add(id);
    const outcome = await ctx.upsertHintedSession(id);
    if (outcome === 'upserted') {
      ctx.attempted.add(id);
      await ctx.collectOne(id);
      if (ctx.hasPendingExclusion(id)) hasExcludedHint = true;
    } else if (outcome === 'excluded') {
      ctx.attempted.add(id);
      if (await ctx.isKnown(id)) {
        hasExcludedHint = true;
        forceReconcileHint = true;
      }
    } else if (outcome === 'stale') {
      if (ctx.hasPendingExclusion(id)) hasExcludedHint = true;
      if (ctx.createdSnapshot.has(id)) {
        hasUnknownHint = true;
        forceReconcileHint = true;
        postCatalogHints.push(id);
      }
    } else if (ctx.hasPendingExclusion(id)) {
      ctx.attempted.add(id);
      if (await ctx.isKnown(id)) {
        hasExcludedHint = true;
        forceReconcileHint = true;
      }
    } else {
      hasUnknownHint = true;
      if (ctx.createdSnapshot.has(id)) forceReconcileHint = true;
      postCatalogHints.push(id);
    }
  }
  return { aborted: false, hasUnknownHint, forceReconcileHint, hasExcludedHint, postCatalogHints };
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

  recordFailure(id: string, now: number, code = 'unknown'): number {
    const prev = this.retryAfter.get(id);
    const attempts = (prev?.attempts ?? 0) + 1;
    const delayMs = nextBackfillDelayMs(attempts, code);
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
  collectOne: (id: string) => Promise<CollectSessionOutcome>;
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
    const outcome = normalizeCollectOutcome(await ctx.collectOne(id));
    if (outcome.ok) {
      ctx.scheduler.recordSuccess(id);
    } else {
      const retryAt = ctx.scheduler.recordFailure(id, Date.now(), outcome.code);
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
