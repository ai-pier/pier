import type { PierEvent } from '@ai-pier/core';
import type { StoredEventRow } from '../storage/event-types.ts';

export const DEFAULT_DISPATCH_BATCH_ITEMS = 64;
export const DEFAULT_DISPATCH_SLICE_MS = 4;
export const DEFAULT_DISPATCH_COALESCE_WATERMARK = 512;

export interface ListenerFailureStats {
  total: number;
  byErrorType: Record<string, number>;
}

/**
 * Tracks listener errors by error type and emits rate-limited structured warnings
 * so failures are always observable without breaking durable event persistence.
 */
export class ListenerErrorTracker {
  private total = 0;
  private readonly byErrorType = new Map<string, number>();
  private lastWarnAt = 0;
  private readonly scope: string;
  private readonly report?: (fields: Record<string, unknown>, msg: string) => void;

  constructor(scope: string, report?: (fields: Record<string, unknown>, msg: string) => void) {
    this.scope = scope;
    this.report = report;
  }

  record(error: unknown, context?: Record<string, unknown>): void {
    const type =
      error instanceof Error && error.name
        ? error.name
        : typeof error === 'object' && error !== null && 'code' in error
          ? String((error as { code?: unknown }).code ?? 'unknown')
          : typeof error;
    this.total += 1;
    this.byErrorType.set(type, (this.byErrorType.get(type) ?? 0) + 1);
    const now = Date.now();
    if (now - this.lastWarnAt >= 5_000) {
      this.lastWarnAt = now;
      const fields = {
        scope: this.scope,
        errorType: type,
        totalFailures: this.total,
        ...context,
      };
      if (this.report) {
        this.report(fields, 'pier.events.listener_failed');
      } else {
        console.warn('pier.events.listener_failed', JSON.stringify(fields));
      }
    }
  }

  snapshot(): ListenerFailureStats {
    return {
      total: this.total,
      byErrorType: Object.fromEntries(this.byErrorType.entries()),
    };
  }
}

/**
 * Returns true only for coalescible, non-terminal summary update notifications.
 * Terminal turn outcomes, approvals, queue changes, revocations, and failure events
 * are NEVER coalesced or dropped.
 */
export function isCoalescibleEvent(event: PierEvent): boolean {
  return event.type === 'session.updated' && Boolean(event.sessionId);
}

export interface BoundedEventDispatcherOptions {
  /** Maximum events dispatched per event-loop slice before yielding (default 64). */
  maxItemsPerSlice?: number;
  /** Maximum synchronous wall-clock ms per slice before yielding (default 4ms). */
  maxSliceMs?: number;
  /** Queue size above which duplicate coalescible `session.updated` entries collapse to latest. */
  coalesceWatermark?: number;
  /** Optional batch enrichment hook invoked once per slice (e.g. authoritative archived lookup). */
  prepareSlice?: (slice: readonly StoredEventRow[]) => Promise<readonly StoredEventRow[]>;
  /** Delivers a single event to subscribers (may be sync or async). */
  deliver: (row: StoredEventRow) => void | Promise<void>;
  /** Optional error reporter. */
  onError?: (error: unknown, row: StoredEventRow) => void;
}

export interface BoundedEventDispatcherStats {
  enqueued: number;
  delivered: number;
  coalesced: number;
  slices: number;
  peakQueueSize: number;
  pendingCount: number;
  failures: ListenerFailureStats;
}

/**
 * Post-commit asynchronous microbatch event dispatcher:
 * - Wakes consumer at most once per burst instead of fanning out 3,000 promises in one tick
 * - Yields to the event loop every `<= 64` items or `<= 4ms`
 * - Preserves strict cursor ordering and NEVER drops terminal/approval/queue/failure events
 * - Supports clean `drain()` and `close()` for deterministic shutdown and testing
 */
export class BoundedEventDispatcher {
  private readonly maxItemsPerSlice: number;
  private readonly maxSliceMs: number;
  private readonly coalesceWatermark: number;
  private readonly prepareSlice?: (
    slice: readonly StoredEventRow[],
  ) => Promise<readonly StoredEventRow[]>;
  private readonly deliver: (row: StoredEventRow) => void | Promise<void>;
  private readonly onError?: (error: unknown, row: StoredEventRow) => void;
  private readonly errorTracker = new ListenerErrorTracker('bounded-event-dispatcher');
  private queue: StoredEventRow[] = [];
  private head = 0;
  private latestCoalescibleIdx = new Map<string, number>();
  private scheduled = false;
  private draining = false;
  private closed = false;
  private drainWaiters: Array<() => void> = [];
  private enqueued = 0;
  private delivered = 0;
  private coalesced = 0;
  private slices = 0;
  private peakQueueSize = 0;

  constructor(options: BoundedEventDispatcherOptions) {
    this.maxItemsPerSlice = Math.max(
      1,
      Math.trunc(options.maxItemsPerSlice ?? DEFAULT_DISPATCH_BATCH_ITEMS),
    );
    this.maxSliceMs = Math.max(0.5, options.maxSliceMs ?? DEFAULT_DISPATCH_SLICE_MS);
    this.coalesceWatermark = Math.max(
      this.maxItemsPerSlice,
      Math.trunc(options.coalesceWatermark ?? DEFAULT_DISPATCH_COALESCE_WATERMARK),
    );
    this.prepareSlice = options.prepareSlice;
    this.deliver = options.deliver;
    this.onError = options.onError;
  }

  enqueue(row: StoredEventRow): void {
    if (this.closed) return;
    this.enqueued += 1;
    const pending = this.queue.length - this.head;
    if (pending >= this.coalesceWatermark && isCoalescibleEvent(row.event)) {
      const key = `${row.event.type}\0${row.event.sessionId}`;
      const existingIdx = this.latestCoalescibleIdx.get(key);
      if (existingIdx !== undefined && existingIdx >= this.head) {
        this.queue[existingIdx] = row;
        this.coalesced += 1;
        this.schedulePump();
        return;
      }
      const nextIdx = this.queue.length;
      this.queue.push(row);
      this.latestCoalescibleIdx.set(key, nextIdx);
    } else {
      const nextIdx = this.queue.length;
      this.queue.push(row);
      if (isCoalescibleEvent(row.event)) {
        this.latestCoalescibleIdx.set(`${row.event.type}\0${row.event.sessionId}`, nextIdx);
      }
    }
    const size = this.queue.length - this.head;
    if (size > this.peakQueueSize) this.peakQueueSize = size;
    this.schedulePump();
  }

  private schedulePump(): void {
    if (this.closed || this.scheduled || this.draining) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      void this.pump();
    });
  }

  private compactIfNeeded(): void {
    if (this.head >= this.queue.length) {
      this.queue = [];
      this.head = 0;
      this.latestCoalescibleIdx.clear();
      return;
    }
    if (this.head >= 256 && this.head * 2 >= this.queue.length) {
      const offset = this.head;
      this.queue = this.queue.slice(offset);
      this.head = 0;
      const nextIdx = new Map<string, number>();
      for (const [k, idx] of this.latestCoalescibleIdx) {
        if (idx >= offset) nextIdx.set(k, idx - offset);
      }
      this.latestCoalescibleIdx = nextIdx;
    }
  }

  private async pump(): Promise<void> {
    if (this.closed || this.draining) return;
    this.draining = true;
    try {
      while (!this.closed && this.head < this.queue.length) {
        const end = Math.min(this.queue.length, this.head + this.maxItemsPerSlice);
        const rawSlice = this.queue.slice(this.head, end);
        for (let i = this.head; i < end; i += 1) {
          const item = this.queue[i]!;
          if (isCoalescibleEvent(item.event)) {
            const key = `${item.event.type}\0${item.event.sessionId}`;
            if (this.latestCoalescibleIdx.get(key) === i) {
              this.latestCoalescibleIdx.delete(key);
            }
          }
        }
        this.head = end;
        this.compactIfNeeded();

        const prepared = this.prepareSlice ? await this.prepareSlice(rawSlice) : rawSlice;
        if (this.closed) break;

        const sliceStart = performance.now();
        this.slices += 1;
        for (let i = 0; i < prepared.length; i += 1) {
          if (this.closed) break;
          const row = prepared[i]!;
          try {
            const outcome = this.deliver(row);
            if (outcome !== undefined) {
              await outcome;
            }
            this.delivered += 1;
          } catch (error) {
            this.errorTracker.record(error, {
              eventType: row.event.type,
              sessionId: row.event.sessionId,
            });
            this.onError?.(error, row);
          }
          if (i + 1 < prepared.length && performance.now() - sliceStart >= this.maxSliceMs) {
            await new Promise<void>((resolve) => setImmediate(resolve));
            if (this.closed) break;
          }
        }

        if (!this.closed && this.head < this.queue.length) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
    } finally {
      this.draining = false;
      if (this.head >= this.queue.length || this.closed) {
        const waiters = this.drainWaiters.splice(0);
        for (const wake of waiters) wake();
      } else if (!this.closed) {
        this.schedulePump();
      }
    }
  }

  isBusy(): boolean {
    return this.draining || this.scheduled || this.head < this.queue.length;
  }

  async drain(): Promise<void> {
    if (this.head >= this.queue.length && !this.draining && !this.scheduled) return;
    await new Promise<void>((resolve) => {
      this.drainWaiters.push(resolve);
      this.schedulePump();
    });
  }

  stats(): BoundedEventDispatcherStats {
    return {
      enqueued: this.enqueued,
      delivered: this.delivered,
      coalesced: this.coalesced,
      slices: this.slices,
      peakQueueSize: this.peakQueueSize,
      pendingCount: Math.max(0, this.queue.length - this.head),
      failures: this.errorTracker.snapshot(),
    };
  }

  close(): void {
    this.closed = true;
    this.queue = [];
    this.head = 0;
    this.latestCoalescibleIdx.clear();
    const waiters = this.drainWaiters.splice(0);
    for (const wake of waiters) wake();
  }
}

/**
 * Serializes asynchronous per-plugin session-protection checks over a bounded
 * microbatch FIFO (<= 64 items or <= 4ms per slice) so bursts never fan out
 * thousands of concurrent protection queries or deliver events out of order.
 */
export function createBoundedProtectedEventListener<
  TEvent extends { sessionId?: string },
  TMeta,
>(options: {
  pluginId: string;
  hasOtherProtectionProviders: () => boolean;
  readProtection: (sessionId: string) => Promise<{ preventAutomaticCapture?: boolean }>;
  deliver: (event: TEvent, meta: TMeta) => void;
  onError: (sessionId: string, error: unknown) => void;
}): {
  push: (event: TEvent, meta: TMeta) => void;
  close: () => void;
} {
  const queue: Array<{ event: TEvent; meta: TMeta }> = [];
  let head = 0;
  let draining = false;
  let closed = false;

  const pump = async () => {
    if (draining || closed) return;
    draining = true;
    try {
      while (!closed && head < queue.length) {
        const sliceStart = performance.now();
        let count = 0;
        while (!closed && head < queue.length && count < DEFAULT_DISPATCH_BATCH_ITEMS) {
          const entry = queue[head++]!;
          count += 1;
          if (head >= 256 && head * 2 >= queue.length) {
            queue.splice(0, head);
            head = 0;
          }
          if (!entry.event.sessionId || !options.hasOtherProtectionProviders()) {
            options.deliver(entry.event, entry.meta);
          } else {
            try {
              const protection = await options.readProtection(entry.event.sessionId);
              if (!closed && !protection.preventAutomaticCapture) {
                options.deliver(entry.event, entry.meta);
              }
            } catch (error) {
              options.onError(entry.event.sessionId, error);
            }
          }
          if (performance.now() - sliceStart >= DEFAULT_DISPATCH_SLICE_MS) break;
        }
        if (!closed && head < queue.length) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
      if (head >= queue.length) {
        queue.length = 0;
        head = 0;
      }
    } finally {
      draining = false;
      if (!closed && head < queue.length) {
        queueMicrotask(() => void pump());
      }
    }
  };

  return {
    push(event, meta) {
      if (closed) return;
      if (
        !draining &&
        head >= queue.length &&
        (!event.sessionId || !options.hasOtherProtectionProviders())
      ) {
        options.deliver(event, meta);
        return;
      }
      queue.push({ event, meta });
      if (!draining) queueMicrotask(() => void pump());
    },
    close() {
      closed = true;
      queue.length = 0;
      head = 0;
    },
  };
}
