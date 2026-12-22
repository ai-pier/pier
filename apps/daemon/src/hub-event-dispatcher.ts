import type { PierEvent } from '@ai-pier/core';
import type { FastifyBaseLogger } from 'fastify';
import { parseRemote, type DeviceHub } from './device-hub.ts';
import { resolveSessionOwner, type HubEventListener } from './hub-policy.ts';
import type { EventStorage } from './storage/event-types.ts';

export const DEFAULT_HUB_EVENT_MAX_CONCURRENCY = 8;
export const DEFAULT_HUB_EVENT_MAX_QUEUE = 4096;
export const DEFAULT_HUB_EVENT_OVERFLOW_LOG_INTERVAL_MS = 10_000;

export interface BoundedEventOverflowInfo {
  /** Queued items dropped since the previous overflow callback (including this drop). */
  droppedSinceLastReport: number;
  /** Cumulative queued items dropped since this dispatcher was created. */
  totalDropped: number;
  /** Current number of queued unstarted items waiting for a worker slot. */
  queueSize: number;
  /** Current number of in-flight handler executions. */
  inFlight: number;
  /** Configured maximum buffered queue size. */
  maxQueue: number;
  /** Configured maximum concurrent in-flight executions. */
  maxConcurrency: number;
}

export interface BoundedEventDispatcherOptions<T> {
  /** Async or sync handler executed inside a bounded worker slot. */
  handler: (item: T) => void | Promise<void>;
  /** Maximum concurrent in-flight executions (default 8). */
  maxConcurrency?: number;
  /** Maximum buffered items waiting for a worker slot (default 4096). */
  maxQueue?: number;
  /** Minimum interval in ms between `onOverflow` callbacks; 0 reports every drop (default 10000). */
  overflowLogIntervalMs?: number;
  /** Clock provider for overflow report rate-limiting (default `Date.now`). */
  now?: () => number;
  /** Called whenever `handler` throws synchronously or rejects asynchronously. */
  onError?: (error: unknown, item: T) => void;
  /** Called (rate-limited by `overflowLogIntervalMs`, with trailing flush) when the oldest queued item is evicted. */
  onOverflow?: (info: BoundedEventOverflowInfo, droppedItem: T) => void;
}

export interface BoundedEventDispatcherStats {
  readonly inFlight: number;
  readonly queueSize: number;
  readonly droppedTotal: number;
  readonly closedDropped: number;
  readonly closed: boolean;
}

export interface BoundedEventDispatcherCloseResult {
  readonly droppedOnClose: number;
}

export interface BoundedEventDispatcher<T> {
  /** Enqueue an item for bounded FIFO dispatch. Returns `false` after `close()`. */
  enqueue(item: T): boolean;
  /** Stop accepting/starting new tasks, flush pending overflow diagnostics, and clear queued unstarted items. */
  close(): BoundedEventDispatcherCloseResult;
  /** Current counters for diagnostics and testing. */
  stats(): BoundedEventDispatcherStats;
}

function surfaceObserverError(callback: 'onError' | 'onOverflow', error: unknown): void {
  console.error(
    `[hub-event-dispatcher] ${callback} callback failed:`,
    error instanceof Error ? (error.stack ?? error.message) : error,
  );
}

export function createBoundedEventDispatcher<T>(
  options: BoundedEventDispatcherOptions<T>,
): BoundedEventDispatcher<T> {
  const maxConcurrency = options.maxConcurrency ?? DEFAULT_HUB_EVENT_MAX_CONCURRENCY;
  const maxQueue = options.maxQueue ?? DEFAULT_HUB_EVENT_MAX_QUEUE;
  const overflowLogIntervalMs =
    options.overflowLogIntervalMs ?? DEFAULT_HUB_EVENT_OVERFLOW_LOG_INTERVAL_MS;
  const now = options.now ?? Date.now;

  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) {
    throw new RangeError(`maxConcurrency must be an integer >= 1 (received ${maxConcurrency})`);
  }
  if (!Number.isInteger(maxQueue) || maxQueue < 1) {
    throw new RangeError(`maxQueue must be an integer >= 1 (received ${maxQueue})`);
  }
  if (!Number.isFinite(overflowLogIntervalMs) || overflowLogIntervalMs < 0) {
    throw new RangeError(
      `overflowLogIntervalMs must be a finite number >= 0 (received ${overflowLogIntervalMs})`,
    );
  }

  const buffer = new Array<T | undefined>(maxQueue);
  let head = 0;
  let tail = 0;
  let queueSize = 0;
  let inFlight = 0;
  let droppedTotal = 0;
  let closedDropped = 0;
  let droppedSinceLastReport = 0;
  let lastDroppedItem: T | undefined;
  let hasLastDroppedItem = false;
  let lastOverflowReportAt: number | undefined;
  let overflowFlushTimer: ReturnType<typeof setTimeout> | undefined;
  let draining = false;
  let closed = false;

  const shiftQueue = (): T => {
    const item = buffer[head] as T;
    buffer[head] = undefined;
    head = (head + 1) % maxQueue;
    queueSize -= 1;
    return item;
  };

  const pushQueue = (item: T): void => {
    buffer[tail] = item;
    tail = (tail + 1) % maxQueue;
    queueSize += 1;
  };

  const clearOverflowFlushTimer = (): void => {
    if (overflowFlushTimer !== undefined) {
      clearTimeout(overflowFlushTimer);
      overflowFlushTimer = undefined;
    }
  };

  const reportError = (error: unknown, item: T): void => {
    if (!options.onError) return;
    try {
      options.onError(error, item);
    } catch (observerError) {
      surfaceObserverError('onError', observerError);
    }
  };

  const emitOverflowReport = (reportTime: number): void => {
    if (!options.onOverflow || droppedSinceLastReport <= 0 || !hasLastDroppedItem) return;
    const info: BoundedEventOverflowInfo = {
      droppedSinceLastReport,
      totalDropped: droppedTotal,
      queueSize,
      inFlight,
      maxQueue,
      maxConcurrency,
    };
    const droppedItem = lastDroppedItem as T;
    droppedSinceLastReport = 0;
    lastDroppedItem = undefined;
    hasLastDroppedItem = false;
    lastOverflowReportAt = reportTime;
    try {
      options.onOverflow(info, droppedItem);
    } catch (observerError) {
      surfaceObserverError('onOverflow', observerError);
    }
  };

  const runItem = (item: T): void => {
    inFlight += 1;
    let result: void | Promise<void>;
    try {
      result = options.handler(item);
    } catch (error) {
      inFlight -= 1;
      reportError(error, item);
      return;
    }

    let thenFn: unknown;
    try {
      thenFn =
        result !== null && (typeof result === 'object' || typeof result === 'function')
          ? (result as { then?: unknown }).then
          : undefined;
    } catch (error) {
      inFlight -= 1;
      reportError(error, item);
      return;
    }

    if (typeof thenFn === 'function') {
      Promise.resolve(result).then(
        () => {
          inFlight -= 1;
          drain();
        },
        (error: unknown) => {
          inFlight -= 1;
          reportError(error, item);
          drain();
        },
      );
      return;
    }

    inFlight -= 1;
  };

  const drain = (): void => {
    if (draining) return;
    draining = true;
    try {
      while (!closed && inFlight < maxConcurrency && queueSize > 0) {
        runItem(shiftQueue());
      }
    } finally {
      draining = false;
    }
  };

  return {
    enqueue(item: T): boolean {
      if (closed) return false;
      if (!draining && inFlight < maxConcurrency && queueSize === 0) {
        draining = true;
        try {
          runItem(item);
          while (!closed && inFlight < maxConcurrency && queueSize > 0) {
            runItem(shiftQueue());
          }
        } finally {
          draining = false;
        }
        return true;
      }

      let overflowed = false;
      if (queueSize >= maxQueue) {
        const droppedItem = shiftQueue();
        overflowed = true;
        droppedTotal += 1;
        droppedSinceLastReport += 1;
        if (options.onOverflow) {
          lastDroppedItem = droppedItem;
          hasLastDroppedItem = true;
        }
      }
      pushQueue(item);

      if (overflowed && options.onOverflow) {
        const currentTime = now();
        const elapsed =
          lastOverflowReportAt === undefined
            ? overflowLogIntervalMs
            : currentTime - lastOverflowReportAt;
        if (
          lastOverflowReportAt === undefined ||
          overflowLogIntervalMs === 0 ||
          elapsed >= overflowLogIntervalMs
        ) {
          clearOverflowFlushTimer();
          emitOverflowReport(currentTime);
        } else if (overflowFlushTimer === undefined) {
          const delayMs = Math.min(
            overflowLogIntervalMs,
            Math.max(0, overflowLogIntervalMs - elapsed),
          );
          overflowFlushTimer = setTimeout(() => {
            overflowFlushTimer = undefined;
            if (droppedSinceLastReport > 0 && hasLastDroppedItem) {
              emitOverflowReport(now());
            }
          }, delayMs);
          overflowFlushTimer.unref?.();
        }
      }

      if (!draining && inFlight < maxConcurrency && queueSize > 0) {
        drain();
      }

      return true;
    },

    close(): BoundedEventDispatcherCloseResult {
      if (closed) return { droppedOnClose: 0 };
      closed = true;
      clearOverflowFlushTimer();
      if (droppedSinceLastReport > 0 && hasLastDroppedItem) {
        emitOverflowReport(now());
      }
      lastDroppedItem = undefined;
      hasLastDroppedItem = false;
      const droppedOnClose = queueSize;
      closedDropped += droppedOnClose;
      buffer.fill(undefined);
      head = 0;
      tail = 0;
      queueSize = 0;
      return { droppedOnClose };
    },

    stats(): BoundedEventDispatcherStats {
      return {
        inFlight,
        queueSize,
        droppedTotal,
        closedDropped,
        closed,
      };
    },
  };
}

type ColdOwnerOutcome =
  | { readonly ok: true; readonly ownerId?: string }
  | { readonly ok: false; readonly error: unknown };

interface DispatchedHubEvent {
  readonly cwd: string;
  readonly event: PierEvent;
  readonly deviceId?: string;
  readonly ownerId?: string;
  readonly ownerLookup?: Promise<ColdOwnerOutcome>;
  readonly needsLookup: boolean;
}

/**
 * Subscribe a Hub `onEvent` listener onto committed `EventStorage` events with bounded concurrency
 * and bounded cold-device lookups. Authoritative `ownerId` is captured synchronously from the event
 * payload or the local device-owner cache at enqueue time (preserving FIFO start order and
 * preventing revoke/rebind cross-user misattribution). Cold unknown devices coalesce single-flight
 * at enqueue time up to `maxConcurrency` distinct devices, and beyond that cap resolve inside a
 * bounded worker slot.
 */
export function bindHubEventListener(params: {
  events: Pick<EventStorage, 'subscribe'>;
  hub: DeviceHub | undefined;
  onEvent: HubEventListener;
  log: Pick<FastifyBaseLogger, 'warn' | 'debug'>;
}): () => void {
  const { events, hub, onEvent, log } = params;
  const pendingOwnerLookups = new Map<string, Promise<ColdOwnerOutcome>>();

  const resolveColdOwner = (deviceId: string, sessionId: string): Promise<ColdOwnerOutcome> => {
    const inFlightLookup = pendingOwnerLookups.get(deviceId);
    if (inFlightLookup) return inFlightLookup;
    const lookup: Promise<ColdOwnerOutcome> = resolveSessionOwner(hub, sessionId)
      .then(
        (resolved): ColdOwnerOutcome => ({ ok: true, ownerId: resolved.ownerId }),
        (error): ColdOwnerOutcome => ({ ok: false, error }),
      )
      .finally(() => {
        if (pendingOwnerLookups.get(deviceId) === lookup) {
          pendingOwnerLookups.delete(deviceId);
        }
      });
    pendingOwnerLookups.set(deviceId, lookup);
    return lookup;
  };

  const captureEventSnapshot = (cwd: string, event: PierEvent): DispatchedHubEvent => {
    const remote = event.sessionId ? parseRemote(event.sessionId) : undefined;
    if (event.ownerId !== undefined) {
      return {
        cwd,
        event,
        ...(remote && { deviceId: remote.device }),
        ownerId: event.ownerId,
        needsLookup: false,
      };
    }
    if (!remote) return { cwd, event, needsLookup: false };
    if (!hub) return { cwd, event, deviceId: remote.device, needsLookup: false };
    const peeked = hub.peekDeviceOwner(remote.device);
    if (peeked.known) {
      return {
        cwd,
        event,
        deviceId: remote.device,
        ownerId: peeked.ownerId,
        needsLookup: false,
      };
    }
    if (
      event.sessionId &&
      (pendingOwnerLookups.has(remote.device) ||
        pendingOwnerLookups.size < DEFAULT_HUB_EVENT_MAX_CONCURRENCY)
    ) {
      return {
        cwd,
        event,
        deviceId: remote.device,
        ownerLookup: resolveColdOwner(remote.device, event.sessionId),
        needsLookup: true,
      };
    }
    return {
      cwd,
      event,
      deviceId: remote.device,
      needsLookup: true,
    };
  };

  const dispatcher = createBoundedEventDispatcher<DispatchedHubEvent>({
    handler: (item) => {
      if (dispatcher.stats().closed) return;
      if (!item.needsLookup) {
        return onEvent(item.event, {
          cwd: item.cwd,
          ...(item.deviceId && { deviceId: item.deviceId }),
          ...(item.ownerId && { ownerId: item.ownerId }),
          ...(item.event.pluginId && { pluginId: item.event.pluginId }),
        });
      }
      return (async () => {
        let ownerId: string | undefined;
        if (item.ownerLookup) {
          const outcome = await item.ownerLookup;
          if (!outcome.ok) throw outcome.error;
          ownerId = outcome.ownerId;
        } else if (item.deviceId && item.event.sessionId) {
          const peeked = hub?.peekDeviceOwner(item.deviceId);
          if (peeked?.known) {
            ownerId = peeked.ownerId;
          } else {
            const outcome = await resolveColdOwner(item.deviceId, item.event.sessionId);
            if (!outcome.ok) throw outcome.error;
            ownerId = outcome.ownerId;
          }
        }
        if (dispatcher.stats().closed) return;
        await onEvent(item.event, {
          cwd: item.cwd,
          ...(item.deviceId && { deviceId: item.deviceId }),
          ...(ownerId && { ownerId }),
          ...(item.event.pluginId && { pluginId: item.event.pluginId }),
        });
      })();
    },
    onError: (err, { event }) => {
      log.warn(
        {
          eventType: event.type,
          ...(event.sessionId && { sessionId: event.sessionId }),
          error: err instanceof Error ? err.message : String(err),
        },
        'pier.hub.event_listener_failed',
      );
    },
    onOverflow: (info, { event }) => {
      log.warn(
        {
          ...info,
          droppedEventType: event.type,
          ...(event.sessionId && { droppedSessionId: event.sessionId }),
        },
        'pier.hub.event_listener_overflow',
      );
    },
  });

  const unsubscribeEvents = events.subscribe(({ cwd, event }) => {
    if (dispatcher.stats().closed) return;
    dispatcher.enqueue(captureEventSnapshot(cwd, event));
  });

  return () => {
    unsubscribeEvents();
    pendingOwnerLookups.clear();
    const { droppedOnClose } = dispatcher.close();
    if (droppedOnClose > 0) {
      log.debug({ droppedOnClose }, 'pier.hub.event_listener_closed');
    }
  };
}
