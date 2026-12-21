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
    }
  | {
      readonly ok: false;
      readonly generation: number | undefined;
      readonly expiresAt: number;
    };

interface PendingResolution {
  readonly promise: Promise<ObservedScope>;
  readonly queue: NativeChange[];
}

export const DEFAULT_OBSERVE_SCOPE_TTL_MS = 60_000;
export const DEFAULT_OBSERVE_ERROR_BACKOFF_MS = 15_000;
export const MAX_OBSERVE_SCOPE_ENTRIES = 4096;
export const MAX_PENDING_OBSERVE_CHANGES = 256;

/**
 * Bounded, ownership-generation-fenced scope cache and single-flight coalescer
 * for high-frequency native streaming observations (`service.observe` and
 * `observer.recordText`). Eliminates per-delta `adapter.lookup` / ownership
 * inventory storms while preserving exact per-session frame ordering and
 * immediate invalidation whenever `ownershipGeneration` advances.
 */
export class ObserveScopeCache {
  private readonly entries = new Map<string, ScopeCacheEntry>();
  private readonly pending = new Map<string, PendingResolution>();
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

  remember(scope: ObservedScope, generation: number | undefined): void {
    this.put(scope.id, {
      ok: true,
      scope,
      generation,
      expiresAt: this.now() + this.scopeTtlMs,
    });
  }

  rememberFailure(id: string, generation: number | undefined): void {
    this.put(id, {
      ok: false,
      generation,
      expiresAt: this.now() + this.errorBackoffMs,
    });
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
  dispatchChange(params: {
    id: string;
    change: NativeChange;
    generation: () => number | undefined;
    isVisible: (scope: ObservedScope) => boolean;
    authorize: () => Promise<ObservedScope>;
    onVisible: (id: string, change: NativeChange) => void;
    onError: (error: unknown) => void;
  }): void {
    const { id, change, generation, isVisible, authorize, onVisible, onError } = params;
    const gen = generation();
    const cached = this.lookup(id, gen);
    if (cached) {
      if (cached.ok && isVisible(cached.scope)) onVisible(id, change);
      return;
    }

    const existing = this.pending.get(id);
    if (existing) {
      if (existing.queue.length < MAX_PENDING_OBSERVE_CHANGES) {
        existing.queue.push(change);
      } else {
        existing.queue[existing.queue.length - 1] = change;
      }
      return;
    }

    const queue: NativeChange[] = [change];
    const promise = authorize();
    const record: PendingResolution = { promise, queue };
    this.pending.set(id, record);

    void promise.then(
      (scope) => {
        if (this.pending.get(id) === record) this.pending.delete(id);
        this.remember(scope, generation());
        if (!isVisible(scope)) return;
        for (const item of record.queue) onVisible(id, item);
      },
      (error: unknown) => {
        if (this.pending.get(id) === record) this.pending.delete(id);
        this.rememberFailure(id, generation());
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
    const cached = this.lookup(id, generation());
    if (cached?.ok) return cached.scope;

    const existing = this.pending.get(id);
    if (existing) return existing.promise;

    const promise = authorize();
    const record: PendingResolution = { promise, queue: [] };
    this.pending.set(id, record);
    try {
      const scope = await promise;
      this.remember(scope, generation());
      return scope;
    } finally {
      if (this.pending.get(id) === record) this.pending.delete(id);
    }
  }

  clear(): void {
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
