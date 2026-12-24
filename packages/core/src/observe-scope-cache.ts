import { PierError } from './error.ts';
import type { Agent, NativeChange } from './index.ts';

export interface ObservedScope {
  readonly id: string;
  readonly cwd: string;
  readonly agent: Agent;
}

type ScopeCacheEntry =
  | {
      readonly ok: true;
      readonly scope: ObservedScope;
      readonly generation: number | undefined;
      readonly expiresAt: number;
      readonly positiveSeq: number;
    }
  | {
      readonly ok: false;
      readonly generation: number | undefined;
      readonly expiresAt: number;
    };

interface PendingResolution {
  readonly promise: Promise<ObservedScope>;
  readonly queue: NativeChange[];
  readonly token: number;
}

export const DEFAULT_OBSERVE_SCOPE_TTL_MS = 60_000;
export const DEFAULT_OBSERVE_ERROR_BACKOFF_MS = 15_000;
export const MAX_OBSERVE_SCOPE_ENTRIES = 4096;
export const MAX_PENDING_OBSERVE_CHANGES = 256;

const MAX_RESOLVE_RETRIES = 3;

interface DispatchChangeParams {
  id: string;
  change: NativeChange;
  generation: () => number | undefined;
  isVisible: (scope: ObservedScope) => boolean;
  authorize: (markGeneration: (gen: number | undefined) => void) => Promise<ObservedScope>;
  onVisible: (id: string, change: NativeChange) => void;
  onError: (error: unknown) => void;
}

/**
 * Bounded, ownership-generation-fenced scope cache and single-flight coalescer
 * for high-frequency native streaming observations (`service.observe` and
 * `observer.recordText`). Eliminates per-delta `adapter.lookup` / ownership
 * inventory storms while preserving exact per-session frame ordering and
 * immediate invalidation whenever `ownershipGeneration` advances or `forget()`
 * invalidates an in-flight authorization.
 */
export class ObserveScopeCache {
  private readonly entries = new Map<string, ScopeCacheEntry>();
  private readonly pending = new Map<string, PendingResolution>();
  private readonly idRevisions = new Map<string, number>();
  private revision = 0;
  private evictedRevision = 0;
  private positiveSeq = 0;
  private readonly scopeTtlMs: number;
  private readonly errorBackoffMs: number;
  private readonly now: () => number;

  constructor(
    options: {
      scopeTtlMs?: number;
      errorBackoffMs?: number;
      now?: () => number;
    } = {},
  ) {
    this.scopeTtlMs = options.scopeTtlMs ?? DEFAULT_OBSERVE_SCOPE_TTL_MS;
    this.errorBackoffMs = options.errorBackoffMs ?? DEFAULT_OBSERVE_ERROR_BACKOFF_MS;
    this.now = options.now ?? Date.now;
  }

  /** Monotonic invalidation revision incremented on every `forget()` or `clear()`. */
  currentRevision(): number {
    return this.revision;
  }

  /** Monotonic counter incremented on every positive scope write (`remember*`). */
  currentPositiveSeq(): number {
    return this.positiveSeq;
  }

  /** Current per-session invalidation token used to fence in-flight authorizations. */
  token(id: string): number {
    return this.idRevisions.get(id) ?? this.evictedRevision;
  }

  remember(scope: ObservedScope, generation: number | undefined, expectedToken?: number): boolean {
    if (expectedToken !== undefined && this.token(scope.id) !== expectedToken) return false;
    this.positiveSeq += 1;
    this.put(scope.id, {
      ok: true,
      scope,
      generation,
      expiresAt: this.now() + this.scopeTtlMs,
      positiveSeq: this.positiveSeq,
    });
    return true;
  }

  /** Record a scope from a catalog scan unless `forget(id)` or `clear()` ran after `sinceRevision`. */
  rememberIfUnchangedSince(
    scope: ObservedScope,
    generation: number | undefined,
    sinceRevision: number,
  ): boolean {
    if (this.token(scope.id) > sinceRevision) return false;
    this.positiveSeq += 1;
    this.put(scope.id, {
      ok: true,
      scope,
      generation,
      expiresAt: this.now() + this.scopeTtlMs,
      positiveSeq: this.positiveSeq,
    });
    return true;
  }

  rememberFailure(id: string, generation: number | undefined, expectedToken?: number): boolean {
    if (expectedToken !== undefined && this.token(id) !== expectedToken) return false;
    // Never let a stale failure overwrite an unexpired positive scope established
    // concurrently in the same ownership generation (e.g. create() finishing while
    // an early observe probe was still in flight).
    if (this.lookup(id, generation)?.ok) return false;
    this.put(id, {
      ok: false,
      generation,
      expiresAt: this.now() + this.errorBackoffMs,
    });
    return true;
  }

  /**
   * Atomically fence any older in-flight resolutions and cache negative backoff
   * for an invisible session, unless a newer invalidation or concurrent positive
   * `remember()` already superseded this check.
   */
  invalidateAndRememberFailure(
    id: string,
    generation: number | undefined,
    expectedToken?: number,
    expectedPositiveSeq?: number,
  ): boolean {
    if (expectedToken !== undefined && this.token(id) !== expectedToken) return false;
    const existing = this.entries.get(id);
    if (
      existing?.ok &&
      this.now() < existing.expiresAt &&
      expectedPositiveSeq !== undefined &&
      existing.positiveSeq > expectedPositiveSeq
    ) {
      return false;
    }
    this.forget(id);
    this.put(id, {
      ok: false,
      generation,
      expiresAt: this.now() + this.errorBackoffMs,
    });
    return true;
  }

  lookup(id: string, generation: number | undefined): ScopeCacheEntry | undefined {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    if (entry.generation !== generation || this.now() >= entry.expiresAt) {
      this.entries.delete(id);
      return undefined;
    }
    return entry;
  }

  /**
   * Dispatch one native change using cached authorization when fresh, or
   * coalesce concurrent frames for the same session behind a single in-flight
   * authorization while preserving frame arrival order.
   */
  dispatchChange(params: DispatchChangeParams): void {
    const { id, change, generation, isVisible, onVisible } = params;
    const gen = generation();
    const cached = this.lookup(id, gen);
    if (cached) {
      if (cached.ok && isVisible(cached.scope)) onVisible(id, change);
      return;
    }

    const existing = this.pending.get(id);
    if (existing) {
      this.pushPendingChange(existing.queue, change);
      return;
    }

    this.startDispatch(params, [change], true);
  }

  private pushPendingChange(queue: NativeChange[], change: NativeChange): void {
    if (queue.length < MAX_PENDING_OBSERVE_CHANGES) {
      queue.push(change);
    } else {
      queue[queue.length - 1] = change;
    }
  }

  private startDispatch(
    params: DispatchChangeParams,
    queue: NativeChange[],
    retryOnInvalidation: boolean,
  ): void {
    const { id, generation, isVisible, authorize, onVisible, onError } = params;
    const capturedToken = this.token(id);
    let effectiveGeneration = generation();
    const promise = authorize((gen) => {
      effectiveGeneration = gen;
    });
    const record: PendingResolution = { promise, queue, token: capturedToken };
    this.pending.set(id, record);

    void promise.then(
      (scope) => {
        if (this.pending.get(id) === record) this.pending.delete(id);
        if (this.token(id) !== capturedToken) {
          // Invalidated via forget()/clear() while in flight: never cache or release stale scope.
          if (retryOnInvalidation && record.queue.length > 0) {
            const active = this.pending.get(id);
            if (active) {
              for (const item of record.queue) this.pushPendingChange(active.queue, item);
            } else {
              this.startDispatch(params, record.queue, false);
            }
          }
          return;
        }
        this.remember(scope, effectiveGeneration, capturedToken);
        if (!isVisible(scope)) return;
        for (const item of record.queue) onVisible(id, item);
      },
      (error: unknown) => {
        if (this.pending.get(id) === record) this.pending.delete(id);
        const currentGen = generation();
        // Drop stale rejections when ownership generation advanced beyond the
        // generation against which this authorization was evaluated.
        if (currentGen !== effectiveGeneration) return;
        // If a concurrent authorize()/create() already proved this session visible in
        // this generation, drop the stale failure instead of poisoning the cache.
        if (this.lookup(id, currentGen)?.ok) return;
        this.rememberFailure(id, currentGen, capturedToken);
        onError(error);
      },
    );
  }

  /** Resolve a session's `{ id, cwd, agent }` scope with generation-fenced caching and single-flight dedupe. */
  async resolve(
    id: string,
    generation: () => number | undefined,
    authorize: () => Promise<ObservedScope>,
  ): Promise<ObservedScope> {
    for (let attempt = 0; attempt < MAX_RESOLVE_RETRIES; attempt += 1) {
      const cached = this.lookup(id, generation());
      if (cached?.ok) return cached.scope;

      const existing = this.pending.get(id);
      if (existing) {
        const scope = await existing.promise;
        if (this.token(id) === existing.token) return scope;
        continue;
      }

      const capturedToken = this.token(id);
      const promise = authorize();
      const record: PendingResolution = { promise, queue: [], token: capturedToken };
      this.pending.set(id, record);
      try {
        const scope = await promise;
        if (this.token(id) !== capturedToken) continue;
        this.remember(scope, generation(), capturedToken);
        return scope;
      } finally {
        if (this.pending.get(id) === record) this.pending.delete(id);
      }
    }
    throw new PierError('session_not_found', '当前来源或授权范围中没有这段会话', 404);
  }

  forget(id: string): void {
    this.revision += 1;
    this.entries.delete(id);
    this.pending.delete(id);
    this.idRevisions.delete(id);
    if (this.idRevisions.size >= MAX_OBSERVE_SCOPE_ENTRIES) {
      const oldest = this.idRevisions.entries().next().value;
      if (oldest) {
        this.idRevisions.delete(oldest[0]);
        if (oldest[1] > this.evictedRevision) this.evictedRevision = oldest[1];
      }
    }
    this.idRevisions.set(id, this.revision);
  }

  clear(): void {
    this.revision += 1;
    this.evictedRevision = this.revision;
    this.idRevisions.clear();
    this.entries.clear();
    this.pending.clear();
  }

  private put(id: string, entry: ScopeCacheEntry): void {
    if (!this.entries.has(id) && this.entries.size >= MAX_OBSERVE_SCOPE_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(id, entry);
  }
}
