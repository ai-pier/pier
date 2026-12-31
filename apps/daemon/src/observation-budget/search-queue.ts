export const MAX_IN_MEMORY_SEARCH_QUEUE_IDS = 128;

export interface BoundedSearchWorkItem {
  sessionId: string;
  dueAt: number;
  kind: 'standard' | 'running';
  priority: number;
  expectedUpdatedAt?: string;
  forceCheck: boolean;
  bypassCache: boolean;
}

export interface BoundedSearchQueueStats {
  queuedIds: number;
  peakQueuedIds: number;
  overflowCount: number;
  overflowPending: boolean;
  runningTracked: number;
}

/**
 * Unified bounded in-memory search scheduling queue:
 * - Hard cap of `<= 128` resident lightweight session IDs (default `MAX_IN_MEMORY_SEARCH_QUEUE_IDS`)
 * - Driven by ONE single coalesced `setTimeout` instead of 2,900 per-session timers
 * - Prioritizes terminal / foreground work; overflow IDs set a durable catch-up flag
 *   so background reconciliation picks them up from `local_catalog` without retaining unbounded RAM
 */
export class BoundedSearchQueue {
  private readonly maxResidentIds: number;
  private readonly debounceMs: number;
  private readonly runningDebounceMs: number;
  private readonly isClosed: () => boolean;
  private readonly onReady: () => void;
  private readonly entries = new Map<string, BoundedSearchWorkItem>();
  private readonly running = new Set<string>();
  private timer?: ReturnType<typeof setTimeout>;
  private timerDueAt = Number.POSITIVE_INFINITY;
  private peakQueuedIds = 0;
  private overflowCount = 0;
  private overflowPending = false;

  constructor(options: {
    maxResidentIds?: number;
    debounceMs: number;
    runningDebounceMs: number;
    isClosed: () => boolean;
    onReady: () => void;
  }) {
    this.maxResidentIds = Math.max(
      1,
      Math.min(
        MAX_IN_MEMORY_SEARCH_QUEUE_IDS,
        Math.trunc(options.maxResidentIds ?? MAX_IN_MEMORY_SEARCH_QUEUE_IDS),
      ),
    );
    this.debounceMs = Math.max(0, Math.trunc(options.debounceMs));
    this.runningDebounceMs = Math.max(0, Math.trunc(options.runningDebounceMs));
    this.isClosed = options.isClosed;
    this.onReady = options.onReady;
  }

  markRunning(sessionId: string): void {
    if (this.running.has(sessionId)) return;
    if (this.running.size >= this.maxResidentIds) {
      const oldest = this.running.values().next().value;
      if (oldest !== undefined) this.running.delete(oldest);
    }
    this.running.add(sessionId);
  }

  clearRunning(sessionId: string): void {
    this.running.delete(sessionId);
  }

  isRunning(sessionId: string): boolean {
    return this.running.has(sessionId);
  }

  hasRunningTimer(sessionId: string): boolean {
    return this.entries.get(sessionId)?.kind === 'running';
  }

  enqueue(
    sessionId: string,
    kind: 'standard' | 'running',
    opts: {
      priority?: number;
      expectedUpdatedAt?: string;
      forceCheck?: boolean;
      bypassCache?: boolean;
      immediate?: boolean;
    } = {},
    now = Date.now(),
  ): void {
    const id = sessionId.trim();
    if (this.isClosed() || !id) return;
    const prev = this.entries.get(id);
    if (kind === 'running' && prev && !opts.immediate) {
      // Preserve an existing tighter timer when session is still running.
      return;
    }
    const delayMs = opts.immediate
      ? 0
      : kind === 'running'
        ? Math.max(this.debounceMs, this.runningDebounceMs)
        : this.debounceMs;
    const priority = opts.priority ?? (kind === 'standard' ? 10 : 1);
    const dueAt = now + delayMs;

    if (!prev && this.entries.size >= this.maxResidentIds) {
      // Evict lowest-priority / latest-due entry if incoming work has strictly higher priority;
      // otherwise leave overflow in durable catch-up state without growing RAM beyond 128 IDs.
      let victimKey: string | undefined;
      let victimPriority = priority;
      let victimDueAt = -1;
      for (const [k, item] of this.entries) {
        if (
          item.priority < victimPriority ||
          (item.priority === victimPriority && item.dueAt > victimDueAt && item.priority < priority)
        ) {
          victimKey = k;
          victimPriority = item.priority;
          victimDueAt = item.dueAt;
        }
      }
      this.overflowCount += 1;
      this.overflowPending = true;
      if (!victimKey) {
        return;
      }
      this.entries.delete(victimKey);
    }

    const next: BoundedSearchWorkItem = {
      sessionId: id,
      dueAt: prev ? Math.min(prev.dueAt, dueAt) : dueAt,
      kind: prev?.kind === 'standard' || kind === 'standard' ? 'standard' : 'running',
      priority: prev ? Math.max(prev.priority, priority) : priority,
      expectedUpdatedAt: opts.expectedUpdatedAt ?? prev?.expectedUpdatedAt,
      forceCheck: Boolean(opts.forceCheck || prev?.forceCheck),
      bypassCache: Boolean(opts.bypassCache || prev?.bypassCache),
    };
    this.entries.set(id, next);
    if (this.entries.size > this.peakQueuedIds) {
      this.peakQueuedIds = this.entries.size;
    }
    this.armTimer(now);
  }

  cancel(sessionId: string): void {
    this.entries.delete(sessionId);
    if (this.entries.size === 0 && this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.timerDueAt = Number.POSITIVE_INFINITY;
    }
  }

  /** Pops the highest-priority due item (or undefined if nothing is due yet). */
  popNextDue(now = Date.now()): BoundedSearchWorkItem | undefined {
    let best: BoundedSearchWorkItem | undefined;
    for (const item of this.entries.values()) {
      if (item.dueAt > now) continue;
      if (
        !best ||
        item.priority > best.priority ||
        (item.priority === best.priority && item.dueAt < best.dueAt)
      ) {
        best = item;
      }
    }
    if (!best) {
      this.armTimer(now);
      return undefined;
    }
    this.entries.delete(best.sessionId);
    this.armTimer(now);
    return best;
  }

  consumeOverflowPending(): boolean {
    if (!this.overflowPending) return false;
    this.overflowPending = false;
    return true;
  }

  hasOverflowPending(): boolean {
    return this.overflowPending;
  }

  private armTimer(now = Date.now()): void {
    if (this.isClosed()) return;
    let earliest = Number.POSITIVE_INFINITY;
    for (const item of this.entries.values()) {
      if (item.dueAt < earliest) earliest = item.dueAt;
    }
    if (!Number.isFinite(earliest)) {
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = undefined;
        this.timerDueAt = Number.POSITIVE_INFINITY;
      }
      return;
    }
    if (this.timer && this.timerDueAt <= earliest) return;
    if (this.timer) clearTimeout(this.timer);
    this.timerDueAt = earliest;
    const waitMs = Math.max(0, earliest - now);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.timerDueAt = Number.POSITIVE_INFINITY;
      if (!this.isClosed()) this.onReady();
    }, waitMs);
    this.timer.unref?.();
  }

  stats(): BoundedSearchQueueStats {
    return {
      queuedIds: this.entries.size,
      peakQueuedIds: this.peakQueuedIds,
      overflowCount: this.overflowCount,
      overflowPending: this.overflowPending,
      runningTracked: this.running.size,
    };
  }

  clear(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.timerDueAt = Number.POSITIVE_INFINITY;
    this.entries.clear();
    this.running.clear();
    this.overflowPending = false;
  }
}
