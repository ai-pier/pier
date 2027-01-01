import type { EventStoreWave8Bridge } from '../storage/observation/pending-tiers.ts';
import type { PendingSessionEntry, PendingObservationTier } from '../storage/event-types.ts';
import {
  LONG_FAILING_ATTEMPT_THRESHOLD,
  nextBackfillDelayMs,
  normalizeCollectOutcome,
  shouldWarnLongFailingBackfill,
  type CollectSessionOutcome,
} from './backfill-failure-policy.ts';

const MAX_BACKOFF_ENTRIES = 2_048;
const MAX_PAGE_LIMIT = 64;

interface TierFailureEntry {
  attempts: number;
  until: number;
  lastFailedAt: number;
  code: string;
  generation?: number;
  contentRevision?: string;
}

export interface LongFailingBackfillDetail {
  code: string;
  nextRetryMs: number;
}

export interface TieredBackfillDiagnostics {
  activeCursor: string;
  explicitCursor: string;
  backgroundSourceIndex: number;
  trackedFailures: number;
  longFailingIds: string[];
}

export interface TieredBackfillPassContext {
  bridge: EventStoreWave8Bridge;
  excluded: ReadonlySet<string>;
  maxPerPass: number;
  maxBudgetMs: number;
  isClosed: () => boolean;
  hasUrgentWork: () => boolean;
  isRemote: (id: string) => boolean;
  collectOne: (id: string) => Promise<CollectSessionOutcome>;
  flushNativeIfPending: () => Promise<void>;
  onLongFailing?: (sessionId: string, attempts: number, detail: LongFailingBackfillDetail) => void;
}

export interface TieredBackfillPassResult {
  hasRemaining: boolean;
  nextRetryAt?: number;
  processedByTier: Record<PendingObservationTier, number>;
}

/**
 * Three-tier keyset-paginated pending backfill scheduler:
 * 1. `active` (running / waiting / fresh / failed without record)
 * 2. `explicit_mutation` (explicitly changed sessions / queued `history_work`)
 * 3. `background_history` (round-robin across sources so large historical backlogs never starve foreground or peer sources)
 *
 * Never loads all pending IDs into memory and never wipes unknown legacy pending rows.
 */
export class TieredPendingBackfill {
  private activeCursor = '';
  private explicitCursor = '';
  private backgroundSourceIndex = 0;
  private readonly backgroundCursorBySource = new Map<string, string>();
  private readonly retryAfter = new Map<string, TierFailureEntry>();

  clearFailure(id: string): void {
    this.retryAfter.delete(id);
  }

  recordSuccess(id: string): void {
    this.retryAfter.delete(id);
  }

  recordFailure(
    id: string,
    now: number,
    options?: { code?: string; generation?: number; contentRevision?: string },
  ): {
    until: number;
    delayMs: number;
    attempts: number;
    code: string;
    shouldWarn: boolean;
  } {
    const prev = this.retryAfter.get(id);
    const code = options?.code || 'unknown';
    const attempts = (prev?.attempts ?? 0) + 1;
    const delayMs = nextBackfillDelayMs(attempts, code);
    const until = now + delayMs;
    const shouldWarn = shouldWarnLongFailingBackfill(attempts, prev?.code, code);
    this.retryAfter.delete(id);
    this.retryAfter.set(id, {
      attempts,
      until,
      lastFailedAt: now,
      code,
      ...(options?.generation !== undefined && { generation: options.generation }),
      ...(options?.contentRevision !== undefined && { contentRevision: options.contentRevision }),
    });
    if (this.retryAfter.size > MAX_BACKOFF_ENTRIES) {
      const oldest = this.retryAfter.keys().next().value;
      if (oldest !== undefined) this.retryAfter.delete(oldest);
    }
    return { until, delayMs, attempts, code, shouldWarn };
  }

  private hasEntryMutatedSinceFailure(entry: PendingSessionEntry, prev: TierFailureEntry): boolean {
    if (prev.generation !== undefined && entry.generation !== prev.generation) return true;
    if (prev.contentRevision !== undefined && entry.contentRevision !== prev.contentRevision) {
      return true;
    }
    return false;
  }

  diagnostics(): TieredBackfillDiagnostics {
    const longFailingIds: string[] = [];
    for (const [id, entry] of this.retryAfter) {
      if (entry.attempts >= LONG_FAILING_ATTEMPT_THRESHOLD) {
        longFailingIds.push(id);
      }
    }
    return {
      activeCursor: this.activeCursor,
      explicitCursor: this.explicitCursor,
      backgroundSourceIndex: this.backgroundSourceIndex,
      trackedFailures: this.retryAfter.size,
      longFailingIds,
    };
  }

  clear(): void {
    this.activeCursor = '';
    this.explicitCursor = '';
    this.backgroundSourceIndex = 0;
    this.backgroundCursorBySource.clear();
    this.retryAfter.clear();
  }

  async runPass(ctx: TieredBackfillPassContext): Promise<TieredBackfillPassResult> {
    const started = Date.now();
    const maxPerPass = Math.max(1, ctx.maxPerPass);
    const pageLimit = Math.min(MAX_PAGE_LIMIT, Math.max(maxPerPass * 2, 16));
    let processed = 0;
    let hasRemaining = false;
    let nextRetryAt: number | undefined;
    const processedByTier: Record<PendingObservationTier, number> = {
      active: 0,
      explicit_mutation: 0,
      background_history: 0,
    };

    const noteRetry = (until: number) => {
      if (nextRetryAt === undefined || until < nextRetryAt) nextRetryAt = until;
    };

    const budgetExhausted = () =>
      processed > 0 &&
      (ctx.hasUrgentWork() || processed >= maxPerPass || Date.now() - started >= ctx.maxBudgetMs);

    const processEntries = async (
      entries: readonly PendingSessionEntry[],
      tier: PendingObservationTier,
      advanceCursor: (id: string) => void,
    ): Promise<boolean> => {
      const now = Date.now();
      let exhausted = false;
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]!;
        if (ctx.isClosed()) return true;
        if (ctx.isRemote(entry.id) || ctx.excluded.has(entry.id)) {
          advanceCursor(entry.id);
          continue;
        }
        const backoff = this.retryAfter.get(entry.id);
        if (backoff && this.hasEntryMutatedSinceFailure(entry, backoff)) {
          this.retryAfter.delete(entry.id);
        } else if (backoff && backoff.until > now) {
          noteRetry(backoff.until);
          advanceCursor(entry.id);
          continue;
        }
        if (budgetExhausted()) {
          hasRemaining = true;
          exhausted = true;
          break;
        }
        advanceCursor(entry.id);
        const outcome = normalizeCollectOutcome(await ctx.collectOne(entry.id));
        if (outcome.ok) {
          this.recordSuccess(entry.id);
        } else {
          const failure = this.recordFailure(entry.id, Date.now(), {
            code: outcome.code,
            generation: entry.generation,
            contentRevision: entry.contentRevision,
          });
          noteRetry(failure.until);
          if (failure.shouldWarn) {
            ctx.onLongFailing?.(entry.id, failure.attempts, {
              code: failure.code,
              nextRetryMs: failure.delayMs,
            });
          }
        }
        processed += 1;
        processedByTier[tier] += 1;
        await ctx.flushNativeIfPending();
      }
      return exhausted;
    };

    const drainLinearTier = async (
      tier: 'active' | 'explicit_mutation',
      getCursor: () => string,
      setCursor: (next: string) => void,
    ): Promise<boolean> => {
      const startCursor = getCursor();
      let wrapped = false;
      while (!ctx.isClosed()) {
        const afterId = getCursor();
        const page = await ctx.bridge.pendingPage({ tier, afterId, limit: pageLimit });
        if (page.length === 0) {
          if (startCursor && !wrapped) {
            setCursor('');
            wrapped = true;
            continue;
          }
          setCursor('');
          return false;
        }
        const boundedPage = wrapped ? page.filter((entry) => entry.id <= startCursor) : page;
        const hitWrapEnd = wrapped && boundedPage.length < page.length;
        const exhausted = await processEntries(boundedPage, tier, setCursor);
        if (exhausted) return true;
        if (hitWrapEnd) {
          setCursor('');
          return false;
        }
        if (page.length < pageLimit) {
          if (startCursor && !wrapped) {
            setCursor('');
            wrapped = true;
            continue;
          }
          setCursor('');
          return false;
        }
        if (budgetExhausted()) {
          hasRemaining = true;
          return true;
        }
      }
      return true;
    };

    // Tier 1: Active sessions always run first.
    if (
      await drainLinearTier(
        'active',
        () => this.activeCursor,
        (next) => {
          this.activeCursor = next;
        },
      )
    ) {
      return {
        hasRemaining: !ctx.isClosed() && hasRemaining,
        ...(nextRetryAt !== undefined && { nextRetryAt }),
        processedByTier,
      };
    }

    // Tier 2: Explicit mutations & queued history_work run second.
    if (
      await drainLinearTier(
        'explicit_mutation',
        () => this.explicitCursor,
        (next) => {
          this.explicitCursor = next;
        },
      )
    ) {
      return {
        hasRemaining: !ctx.isClosed() && hasRemaining,
        ...(nextRetryAt !== undefined && { nextRetryAt }),
        processedByTier,
      };
    }

    // Tier 3: Background historical backfill round-robins across sources.
    // Skip backed-off / remote / excluded entries BEFORE consuming perSourceQuota so
    // failing sessions never starve healthy peers or break backoff with hot spinning.
    const sources = await ctx.bridge.pendingBackgroundSources();
    if (sources.length === 0) {
      this.backgroundCursorBySource.clear();
      return {
        hasRemaining: false,
        ...(nextRetryAt !== undefined && { nextRetryAt }),
        processedByTier,
      };
    }
    const activeSourceSet = new Set(sources);
    for (const key of this.backgroundCursorBySource.keys()) {
      if (!activeSourceSet.has(key)) this.backgroundCursorBySource.delete(key);
    }

    const perSourceQuota = Math.max(1, Math.ceil(maxPerPass / sources.length));
    let sourcesVisited = 0;
    let passBudgetHit = false;
    while (!ctx.isClosed() && sourcesVisited < sources.length && !passBudgetHit) {
      const idx = this.backgroundSourceIndex % sources.length;
      const source = sources[idx]!;
      this.backgroundSourceIndex = (idx + 1) % sources.length;
      sourcesVisited += 1;

      const startCursor = this.backgroundCursorBySource.get(source) ?? '';
      const fetchLimit = Math.min(pageLimit, Math.max(perSourceQuota * 2, 8));
      let cursor = startCursor;
      let wrapped = false;
      let sourceProcessed = 0;

      while (!ctx.isClosed()) {
        const page = await ctx.bridge.pendingPage({
          tier: 'background_history',
          agent: source,
          afterId: cursor,
          limit: fetchLimit,
        });
        if (page.length === 0) {
          if (startCursor && !wrapped) {
            cursor = '';
            this.backgroundCursorBySource.set(source, '');
            wrapped = true;
            continue;
          }
          this.backgroundCursorBySource.set(source, '');
          break;
        }

        const now = Date.now();
        let hitWrapEnd = false;
        let stopSource = false;
        for (const entry of page) {
          if (ctx.isClosed()) {
            stopSource = true;
            break;
          }
          if (wrapped && entry.id > startCursor) {
            hitWrapEnd = true;
            stopSource = true;
            break;
          }
          if (ctx.isRemote(entry.id) || ctx.excluded.has(entry.id)) {
            cursor = entry.id;
            this.backgroundCursorBySource.set(source, cursor);
            continue;
          }
          const backoff = this.retryAfter.get(entry.id);
          if (backoff && this.hasEntryMutatedSinceFailure(entry, backoff)) {
            this.retryAfter.delete(entry.id);
          } else if (backoff && backoff.until > now) {
            noteRetry(backoff.until);
            cursor = entry.id;
            this.backgroundCursorBySource.set(source, cursor);
            continue;
          }
          // Found an eligible non-backed-off entry.
          if (budgetExhausted()) {
            hasRemaining = true;
            passBudgetHit = true;
            stopSource = true;
            break;
          }
          if (sourceProcessed >= perSourceQuota) {
            hasRemaining = true;
            stopSource = true;
            break;
          }
          cursor = entry.id;
          this.backgroundCursorBySource.set(source, cursor);
          const outcome = normalizeCollectOutcome(await ctx.collectOne(entry.id));
          if (outcome.ok) {
            this.recordSuccess(entry.id);
          } else {
            const failure = this.recordFailure(entry.id, Date.now(), {
              code: outcome.code,
              generation: entry.generation,
              contentRevision: entry.contentRevision,
            });
            noteRetry(failure.until);
            if (failure.shouldWarn) {
              ctx.onLongFailing?.(entry.id, failure.attempts, {
                code: failure.code,
                nextRetryMs: failure.delayMs,
              });
            }
          }
          processed += 1;
          sourceProcessed += 1;
          processedByTier.background_history += 1;
          await ctx.flushNativeIfPending();
        }

        if (stopSource) {
          if (hitWrapEnd) this.backgroundCursorBySource.set(source, '');
          break;
        }
        if (page.length < fetchLimit) {
          if (startCursor && !wrapped) {
            cursor = '';
            this.backgroundCursorBySource.set(source, '');
            wrapped = true;
            continue;
          }
          this.backgroundCursorBySource.set(source, '');
          break;
        }
      }
    }

    return {
      hasRemaining: !ctx.isClosed() && hasRemaining,
      ...(nextRetryAt !== undefined && { nextRetryAt }),
      processedByTier,
    };
  }
}

export async function runObserverPendingBackfillPass(input: {
  store: Pick<
    import('../storage/event-types.ts').EventStorage,
    | 'epoch'
    | 'pending'
    | 'pendingPage'
    | 'pendingSummary'
    | 'pendingBackgroundSources'
    | 'sourceHealth'
    | 'catalogChangesSince'
  >;
  tiered: TieredPendingBackfill;
  fallback: import('../observer-backfill.ts').PendingBackfillScheduler;
  excluded: ReadonlySet<string>;
  maxPerPass: number;
  maxBudgetMs: number;
  isClosed: () => boolean;
  hasUrgentWork: () => boolean;
  isRemote: (id: string) => boolean;
  collectOne: (id: string) => Promise<CollectSessionOutcome>;
  flushNativeIfPending: () => Promise<void>;
  onLongFailing?: (sessionId: string, attempts: number, detail: LongFailingBackfillDetail) => void;
}): Promise<{ hasRemaining: boolean; nextRetryAt?: number }> {
  const { resolveWave8EventBridge } = await import('../storage/observation/pending-tiers.ts');
  const { runBoundedBackfillPass } = await import('../observer-backfill.ts');
  const bridge = resolveWave8EventBridge(input.store);
  if (bridge) {
    const res = await input.tiered.runPass({
      bridge,
      excluded: input.excluded,
      maxPerPass: input.maxPerPass,
      maxBudgetMs: input.maxBudgetMs,
      isClosed: input.isClosed,
      hasUrgentWork: input.hasUrgentWork,
      isRemote: input.isRemote,
      collectOne: input.collectOne,
      flushNativeIfPending: input.flushNativeIfPending,
      onLongFailing: input.onLongFailing,
    });
    return {
      hasRemaining: res.hasRemaining,
      ...(res.nextRetryAt !== undefined && { nextRetryAt: res.nextRetryAt }),
    };
  }
  const rawPending = (await input.store.pending()).filter((id) => !input.isRemote(id));
  return runBoundedBackfillPass({
    scheduler: input.fallback,
    pendingIds: rawPending,
    excluded: input.excluded,
    maxPerPass: input.maxPerPass,
    maxBudgetMs: input.maxBudgetMs,
    isClosed: input.isClosed,
    hasUrgentWork: input.hasUrgentWork,
    collectOne: input.collectOne,
    flushNativeIfPending: input.flushNativeIfPending,
  });
}

export async function lookupAndUpsertHintedSession(input: {
  id: string;
  service: import('@ai-pier/core/service').PierService;
  store: Pick<import('../storage/event-types.ts').EventStorage, 'upsertCatalogSession'>;
  isClosed: () => boolean;
  isWriteFenceValid: (
    fence:
      | ReturnType<import('@ai-pier/core/service').PierService['captureVisibilityFence']>
      | undefined,
    id: string,
    cwd: string,
  ) => boolean;
  onUnavailable: (error: unknown) => void;
}): Promise<'upserted' | 'excluded' | 'stale' | 'missing'> {
  const { id, service, store } = input;
  const hasStatusApi = typeof service.lookupSessionSummaryStatus === 'function';
  if (!hasStatusApi && typeof service.lookupSessionSummary !== 'function') return 'missing';
  try {
    const fence = service.captureVisibilityFence?.(id);
    const result = hasStatusApi
      ? await service.lookupSessionSummaryStatus(id)
      : await service
          .lookupSessionSummary(id)
          .then((session) =>
            session ? ({ status: 'found', session } as const) : ({ status: 'stale' } as const),
          );
    if (result.status !== 'found') return result.status;
    if (input.isClosed()) return 'upserted';
    const { session } = result;
    if (
      (!service.ownershipEnabled && !input.isWriteFenceValid(fence, id, session.cwd)) ||
      service.hasPendingVisibilityExclusion(id) ||
      !service.visibleRecord(session.id, session.cwd)
    ) {
      return 'excluded';
    }
    await store.upsertCatalogSession(session);
    return 'upserted';
  } catch (error) {
    input.onUnavailable(error);
    return 'missing';
  }
}
