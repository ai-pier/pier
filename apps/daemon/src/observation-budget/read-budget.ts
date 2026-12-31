export const MAX_COMBINED_HEAVY_READS = 2;
export const MAX_BACKGROUND_SEARCH_READS = 1;

export type HeavyReadLane = 'observer' | 'search';

export interface ObservationReadBudgetStats {
  activeTotal: number;
  activeObserver: number;
  activeSearch: number;
  peakTotal: number;
  peakObserver: number;
  peakSearch: number;
  queuedCount: number;
  coalescedCount: number;
  completedCount: number;
}

interface QueuedWaiter {
  lane: HeavyReadLane;
  priority: number;
  resolve: () => void;
  reject: (err: Error) => void;
}

/**
 * Shared heavy-read concurrency gate governing both `NativeObserver` detail reads
 * and `SessionSearchCoordinator` `readBoundedLocal` reads on the same service:
 * - Combined heavy read concurrency <= 2
 * - Background search concurrency <= 1
 * - Concurrency slots are released ONLY when the real underlying I/O settles
 *   (caller timeouts never prematurely free a slot)
 * - Identical in-flight `(sessionId, dedupeKey)` reads coalesce cleanly
 */
export class ObservationReadBudget {
  private readonly maxTotal: number;
  private readonly maxSearch: number;
  private activeTotal = 0;
  private activeObserver = 0;
  private activeSearch = 0;
  private peakTotal = 0;
  private peakObserver = 0;
  private peakSearch = 0;
  private coalescedCount = 0;
  private completedCount = 0;
  private closed = false;
  private readonly waiters: QueuedWaiter[] = [];
  private readonly inFlightByKey = new Map<string, Promise<unknown>>();
  private readonly realIoPromises = new Set<Promise<unknown>>();

  constructor(options: { maxTotal?: number; maxSearch?: number } = {}) {
    this.maxTotal = Math.max(1, Math.trunc(options.maxTotal ?? MAX_COMBINED_HEAVY_READS));
    this.maxSearch = Math.max(
      1,
      Math.min(this.maxTotal, Math.trunc(options.maxSearch ?? MAX_BACKGROUND_SEARCH_READS)),
    );
  }

  private canRun(lane: HeavyReadLane): boolean {
    if (this.activeTotal >= this.maxTotal) return false;
    if (lane === 'search' && this.activeSearch >= this.maxSearch) return false;
    return true;
  }

  private occupy(lane: HeavyReadLane): void {
    this.activeTotal += 1;
    if (lane === 'search') {
      this.activeSearch += 1;
      if (this.activeSearch > this.peakSearch) this.peakSearch = this.activeSearch;
    } else {
      this.activeObserver += 1;
      if (this.activeObserver > this.peakObserver) this.peakObserver = this.activeObserver;
    }
    if (this.activeTotal > this.peakTotal) this.peakTotal = this.activeTotal;
  }

  private release(lane: HeavyReadLane): void {
    this.activeTotal = Math.max(0, this.activeTotal - 1);
    if (lane === 'search') {
      this.activeSearch = Math.max(0, this.activeSearch - 1);
    } else {
      this.activeObserver = Math.max(0, this.activeObserver - 1);
    }
    this.completedCount += 1;
    this.pumpWaiters();
  }

  private pumpWaiters(): void {
    if (this.closed) return;
    while (this.waiters.length > 0 && this.activeTotal < this.maxTotal) {
      let bestIdx = -1;
      for (let i = 0; i < this.waiters.length; i += 1) {
        const candidate = this.waiters[i]!;
        if (!this.canRun(candidate.lane)) continue;
        if (bestIdx < 0 || candidate.priority > this.waiters[bestIdx]!.priority) {
          bestIdx = i;
        }
      }
      if (bestIdx < 0) break;
      const [next] = this.waiters.splice(bestIdx, 1);
      this.occupy(next!.lane);
      next!.resolve();
    }
  }

  private acquire(lane: HeavyReadLane, priority: number): Promise<void> {
    if (this.closed) {
      return Promise.reject(new Error('ObservationReadBudget is closed'));
    }
    if (this.canRun(lane)) {
      this.occupy(lane);
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      this.waiters.push({ lane, priority, resolve, reject });
    });
  }

  /**
   * Executes `fn` within the lane's concurrency budget.
   * If `dedupeKey` matches an already in-flight read with compatible shape, joins it.
   */
  run<T>(
    lane: HeavyReadLane,
    fn: () => Promise<T>,
    options: { priority?: number; dedupeKey?: string } = {},
  ): Promise<T> {
    const key = options.dedupeKey;
    if (key) {
      const existing = this.inFlightByKey.get(key) as Promise<T> | undefined;
      if (existing) {
        this.coalescedCount += 1;
        return existing;
      }
    }
    const priority = options.priority ?? (lane === 'observer' ? 10 : 1);
    const task = (async (): Promise<T> => {
      await this.acquire(lane, priority);
      try {
        return await fn();
      } finally {
        this.release(lane);
      }
    })();

    this.realIoPromises.add(task);
    const cleanup = () => {
      this.realIoPromises.delete(task);
      if (key && this.inFlightByKey.get(key) === task) {
        this.inFlightByKey.delete(key);
      }
    };
    task.then(cleanup, cleanup);
    if (key) this.inFlightByKey.set(key, task);
    return task;
  }

  stats(): ObservationReadBudgetStats {
    return {
      activeTotal: this.activeTotal,
      activeObserver: this.activeObserver,
      activeSearch: this.activeSearch,
      peakTotal: this.peakTotal,
      peakObserver: this.peakObserver,
      peakSearch: this.peakSearch,
      queuedCount: this.waiters.length,
      coalescedCount: this.coalescedCount,
      completedCount: this.completedCount,
    };
  }

  async drain(): Promise<void> {
    while (this.realIoPromises.size > 0) {
      await Promise.allSettled([...this.realIoPromises]);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const pending = this.waiters.splice(0);
    for (const waiter of pending) {
      waiter.reject(new Error('ObservationReadBudget closed'));
    }
    await this.drain();
  }
}

const budgetByService = new WeakMap<object, ObservationReadBudget>();

/**
 * Returns the shared `ObservationReadBudget` bound to `service` so `NativeObserver`
 * and `SessionSearchCoordinator` enforce combined concurrency <= 2 automatically.
 */
export function getSharedObservationReadBudget(service: object): ObservationReadBudget {
  let budget = budgetByService.get(service);
  if (!budget) {
    budget = new ObservationReadBudget();
    budgetByService.set(service, budget);
  }
  return budget;
}
