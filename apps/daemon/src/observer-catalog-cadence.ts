export const DEFAULT_IDLE_CATALOG_INTERVAL_MS = 30_000;

export interface CatalogCadenceOptions {
  baseIntervalMs: number;
  idleIntervalMs?: number;
  reconcileIntervalMs: number;
}

/**
 * Change-driven catalog scan cadence controller.
 *
 * When native file-watch observers are registered and the daemon is idle (no native
 * change hints, no pending backfill, no explicit refresh request), gradually backs off
 * periodic indexed catalog scans from `baseIntervalMs` (4s) to `idleIntervalMs` (30s)
 * while preserving the 120s full reconciliation backstop so new sessions are never missed.
 */
export class CatalogCadenceController {
  private readonly baseIntervalMs: number;
  private readonly idleIntervalMs: number;
  private consecutiveIdleScans = 0;

  constructor(options: CatalogCadenceOptions) {
    this.baseIntervalMs = Math.max(10, Math.trunc(options.baseIntervalMs));
    const configuredIdle =
      options.idleIntervalMs !== undefined
        ? Math.trunc(options.idleIntervalMs)
        : Math.max(this.baseIntervalMs, DEFAULT_IDLE_CATALOG_INTERVAL_MS);
    this.idleIntervalMs = Math.min(
      Math.max(this.baseIntervalMs, configuredIdle),
      Math.max(this.baseIntervalMs, Math.trunc(options.reconcileIntervalMs)),
    );
  }

  /** Reset back to responsive active cadence upon any native event, hint, or explicit wake. */
  markActive(): void {
    this.consecutiveIdleScans = 0;
  }

  /** Compute the next catalog scan delay after a completed catalog publish pass. */
  nextIntervalMs(state: {
    hasActiveHints: boolean;
    hasRemainingBackfill: boolean;
    hadCatalogChanges: boolean;
    observerRegistered: boolean;
  }): number {
    if (
      !state.observerRegistered ||
      state.hasActiveHints ||
      state.hasRemainingBackfill ||
      state.hadCatalogChanges
    ) {
      this.consecutiveIdleScans = 0;
      return this.baseIntervalMs;
    }
    this.consecutiveIdleScans += 1;
    // Exponential backoff: 1x -> 2x -> 4x -> capped at idleIntervalMs (e.g. 4s -> 8s -> 16s -> 30s).
    const multiplier = Math.min(8, 2 ** Math.min(this.consecutiveIdleScans, 3));
    return Math.min(this.idleIntervalMs, this.baseIntervalMs * multiplier);
  }

  get idleStreak(): number {
    return this.consecutiveIdleScans;
  }
}

export const DEFAULT_TRANSCRIPT_HINT_COOLDOWN_MS = 500;

/**
 * Per-session coalescing gate for high-frequency `messages` (`transcript.changed`) live hints.
 *
 * `session`-scoped hints publish immediately on the 100ms flush, while repeated `messages`
 * hints for the same session are coalesced to at most once per `cooldownMs` (default 500ms),
 * capping bursts (e.g. 675/min native file writes) without dropping trailing updates.
 */
export class LiveHintThrottler {
  private readonly cooldownMs: number;
  private readonly lastPublishedAt = new Map<string, number>();

  constructor(cooldownMs = DEFAULT_TRANSCRIPT_HINT_COOLDOWN_MS) {
    this.cooldownMs = Math.max(0, Math.trunc(cooldownMs));
  }

  /**
   * Partition `pending` into `ready` (publish now) and `deferred` (re-queue for next flush).
   * Returns the earliest delay (ms) until a deferred hint becomes ready, or `undefined`.
   */
  partition(
    pending: ReadonlyMap<string, 'session' | 'messages'>,
    now = Date.now(),
  ): {
    ready: Map<string, 'session' | 'messages'>;
    deferred: Map<string, 'session' | 'messages'>;
    nextDelayMs?: number;
  } {
    const ready = new Map<string, 'session' | 'messages'>();
    const deferred = new Map<string, 'session' | 'messages'>();
    let minWait: number | undefined;

    for (const [id, scope] of pending) {
      if (scope === 'session' || this.cooldownMs === 0) {
        ready.set(id, scope);
        this.lastPublishedAt.set(id, now);
        continue;
      }
      const prev = this.lastPublishedAt.get(id);
      if (prev === undefined || now - prev >= this.cooldownMs) {
        ready.set(id, scope);
        this.lastPublishedAt.set(id, now);
      } else {
        deferred.set(id, scope);
        const wait = this.cooldownMs - (now - prev);
        if (minWait === undefined || wait < minWait) minWait = wait;
      }
    }

    if (this.lastPublishedAt.size > 2048) {
      const staleCutoff = now - Math.max(this.cooldownMs * 4, 60_000);
      for (const [id, at] of this.lastPublishedAt) {
        if (at < staleCutoff) this.lastPublishedAt.delete(id);
      }
    }

    return { ready, deferred, ...(minWait !== undefined ? { nextDelayMs: minWait } : {}) };
  }

  get size(): number {
    return this.lastPublishedAt.size;
  }

  clear(): void {
    this.lastPublishedAt.clear();
  }
}

export class LiveHintDispatcher {
  private readonly pending = new Map<string, 'session' | 'messages'>();
  private readonly throttler: LiveHintThrottler;
  private timer?: NodeJS.Timeout;
  private readonly publish: (hints: ReadonlyMap<string, 'session' | 'messages'>) => Promise<void>;
  private readonly onError: (error: unknown) => void;
  private readonly isClosed: () => boolean;

  constructor(opts: {
    publish: (hints: ReadonlyMap<string, 'session' | 'messages'>) => Promise<void>;
    onError: (error: unknown) => void;
    isClosed: () => boolean;
    cooldownMs?: number;
  }) {
    this.publish = opts.publish;
    this.onError = opts.onError;
    this.isClosed = opts.isClosed;
    this.throttler = new LiveHintThrottler(opts.cooldownMs);
  }

  get pendingSize(): number {
    return this.pending.size;
  }

  get hasPendingTimer(): boolean {
    return this.timer !== undefined;
  }

  get throttlerSize(): number {
    return this.throttler.size;
  }

  enqueue(id: string, scope: 'session' | 'messages'): void {
    if (this.isClosed()) return;
    if (scope === 'session' || !this.pending.has(id)) this.pending.set(id, scope);
    this.schedule(100);
  }

  private schedule(delayMs: number): void {
    if (this.isClosed() || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.isClosed() || this.pending.size === 0) return;
      const { ready, deferred, nextDelayMs } = this.throttler.partition(this.pending);
      this.pending.clear();
      for (const [sid, sc] of deferred) this.pending.set(sid, sc);
      if (nextDelayMs !== undefined && this.pending.size > 0) this.schedule(nextDelayMs);
      if (ready.size > 0) {
        void this.publish(ready).catch((error) => {
          if (!this.isClosed()) this.onError(error);
        });
      }
    }, delayMs);
    this.timer.unref();
  }

  clear(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pending.clear();
    this.throttler.clear();
  }
}
