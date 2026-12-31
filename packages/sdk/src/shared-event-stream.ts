import type { EventKind, PierEvent } from '@ai-pier/core';
import type { PierSubscriptionOptions } from './index.ts';
import { listenForStreamWake } from './browser-stream-wake.ts';
import {
  clampNumber,
  computeBackoffDelay,
  defaultShouldReconnect,
  matchesEventSessionFilter,
} from './incremental/shared-stream-helpers.ts';

export type SharedEventStreamState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed';

export interface PierEventStreamSource {
  subscribe(onEvent: (event: PierEvent) => void, options?: PierSubscriptionOptions): () => void;
}

type TimerHandle = ReturnType<typeof globalThis.setTimeout>;
export type SharedStreamSetTimeout = (fn: () => void, ms: number) => TimerHandle;
export type SharedStreamClearTimeout = (id: TimerHandle) => void;

export interface SharedEventStreamOptions {
  /** Optional durable cursor to resume from when the first subscriber connects. */
  after?: number;
  /** Initial reconnect delay in milliseconds (default: 1000). */
  initialReconnectDelayMs?: number;
  /** Maximum reconnect delay cap in milliseconds (default: 30000). */
  maxReconnectDelayMs?: number;
  /** Exponential backoff factor per consecutive attempt (default: 2). */
  backoffFactor?: number;
  /** Symmetric jitter ratio in [0, 1] to avoid thundering-herd reconnects (default: 0.25). */
  jitterRatio?: number;
  /**
   * Optional grace window (ms) before closing the underlying connection when the last subscriber
   * leaves (default: 0 = close immediately).
   */
  closeGraceMs?: number;
  /** Predicate deciding whether a failed stream should auto-reconnect (default: skip 401/403). */
  shouldReconnect?: (status?: number, closed?: boolean) => boolean;
  /** Optional async hook returning a refreshed Bearer token on SSE handshake HTTP 401. */
  onTokenExpired?: PierSubscriptionOptions['onTokenExpired'];
  /** Random source in [0, 1) for deterministic jitter in tests (default: Math.random). */
  random?: () => number;
  /** Timer factory override for deterministic tests. */
  setTimeout?: SharedStreamSetTimeout;
  /** Timer cancellation override for deterministic tests. */
  clearTimeout?: SharedStreamClearTimeout;
  /** Invoked when a subscriber callback throws so one consumer cannot break sibling listeners. */
  onSubscriberError?: (error: unknown) => void;
  /** Maximum silence before a foreground wake replaces the stream (default: 45000ms,
   * three daemon heartbeat intervals). No background watchdog or message resend is involved. */
  staleThresholdMs?: number;
  /** Clock override for deterministic health checks. */
  now?: () => number;
}

export interface SharedEventSubscriptionOptions {
  /** Filter events to a single session ID. */
  sessionId?: string;
  /** Alias for `sessionId`, matching `PierSubscriptionOptions`. */
  session?: string;
  /** Filter events to a specific list of session IDs. */
  sessionIds?: readonly string[];
  /** Filter events to a single event kind. */
  type?: EventKind;
  /** Filter events to a list of event kinds. */
  types?: readonly EventKind[];
  /** Optional cursor hint used only if the shared stream has not established a cursor yet. */
  after?: number;
  onReady?: (
    cursor: number,
    reset: boolean,
    meta?: import('./workspace-client.ts').PierReadyMeta,
  ) => void;
  onMaintenance?: (notice?: import('@ai-pier/core').DeviceMaintenance) => void;
  onCatalog?: (revision: number) => void;
  onCatalogPatch?: (patch: import('@ai-pier/core').CatalogPatchEvent) => void;
  onPermissionDefaultChanged?: (
    event: import('@ai-pier/core').WorkspacePermissionDefaultChangedEvent,
  ) => void;
  onDeviceStatus?: (event: import('@ai-pier/core').DeviceStatusChangedEvent) => void;
  onLivePatch?: (patch: import('@ai-pier/core').LivePatchEvent) => void;
  onPluginEvent?: (event: PierEvent) => void;
  onError?: (message: string, closed: boolean, status?: number) => void;
  onStateChange?: (state: SharedEventStreamState) => void;
}

type SubscriberCallbacks = Pick<
  SharedEventSubscriptionOptions,
  | 'onReady'
  | 'onMaintenance'
  | 'onCatalog'
  | 'onCatalogPatch'
  | 'onPermissionDefaultChanged'
  | 'onDeviceStatus'
  | 'onLivePatch'
  | 'onPluginEvent'
  | 'onError'
  | 'onStateChange'
>;

interface SubscriberEntry extends SubscriberCallbacks {
  onEvent: (event: PierEvent) => void;
  sessions?: ReadonlySet<string>;
  types?: ReadonlySet<EventKind>;
}

const DEFAULT_INITIAL_DELAY_MS = 1_000;
const DEFAULT_MAX_DELAY_MS = 30_000;
const DEFAULT_BACKOFF_FACTOR = 2;
const DEFAULT_JITTER_RATIO = 0.25;

/**
 * Framework-agnostic reference-counted SSE multiplexer for AI Pier.
 *
 * Multiple embedded widgets (attention badge, device list, multiple session panels) can share one
 * underlying `PierClient.subscribe` connection instead of exhausting per-origin browser SSE limits.
 */
export class SharedEventStream {
  private readonly source: PierEventStreamSource;
  private readonly initialDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly backoffFactor: number;
  private readonly jitterRatio: number;
  private readonly closeGraceMs: number;
  private readonly shouldReconnect: (status?: number, closed?: boolean) => boolean;
  private readonly onTokenExpired?: PierSubscriptionOptions['onTokenExpired'];
  private readonly random: () => number;
  private readonly scheduleTimeout: SharedStreamSetTimeout;
  private readonly cancelTimeout: SharedStreamClearTimeout;
  private readonly onSubscriberError?: (error: unknown) => void;
  private readonly staleThresholdMs: number;
  private readonly now: () => number;
  private readonly stopBrowserWake: () => void;
  private lastFrameAt = 0;
  private lastForegroundReconnectAt = -Infinity;
  private reconnectAllowed = true;

  private readonly subscribers = new Set<SubscriberEntry>();
  private _state: SharedEventStreamState = 'idle';
  private _lastCursor: number | undefined;
  private _lastCatalogRevision: number | undefined;
  private _lastPermissionDefaultRevision: number | undefined;
  private _reconnectAttempts = 0;
  private disposed = false;
  private generation = 0;
  private stopUnderlying?: () => void;
  private reconnectTimer?: ReturnType<typeof globalThis.setTimeout>;
  private closeGraceTimer?: ReturnType<typeof globalThis.setTimeout>;

  constructor(source: PierEventStreamSource, options: SharedEventStreamOptions = {}) {
    this.source = source;
    this._lastCursor =
      options.after !== undefined && Number.isSafeInteger(options.after)
        ? options.after
        : undefined;
    this.initialDelayMs = Math.max(0, options.initialReconnectDelayMs ?? DEFAULT_INITIAL_DELAY_MS);
    this.maxDelayMs = Math.max(
      this.initialDelayMs,
      options.maxReconnectDelayMs ?? DEFAULT_MAX_DELAY_MS,
    );
    this.backoffFactor = Math.max(1, options.backoffFactor ?? DEFAULT_BACKOFF_FACTOR);
    this.jitterRatio = clampNumber(options.jitterRatio ?? DEFAULT_JITTER_RATIO, 0, 1);
    this.closeGraceMs = Math.max(0, options.closeGraceMs ?? 0);
    this.shouldReconnect = options.shouldReconnect ?? defaultShouldReconnect;
    this.onTokenExpired = options.onTokenExpired;
    this.random = options.random ?? Math.random;
    this.scheduleTimeout =
      options.setTimeout ?? ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms));
    this.cancelTimeout = options.clearTimeout ?? ((id: TimerHandle) => globalThis.clearTimeout(id));
    this.onSubscriberError = options.onSubscriberError;
    this.staleThresholdMs = options.staleThresholdMs ?? 45_000;
    if (!Number.isFinite(this.staleThresholdMs) || this.staleThresholdMs <= 0) {
      throw new RangeError('Invalid shared stream stale threshold');
    }
    this.now = options.now ?? Date.now;
    this.stopBrowserWake = listenForStreamWake(() => this.verifyForegroundHealth());
  }

  get state(): SharedEventStreamState {
    return this._state;
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  get lastCursor(): number | undefined {
    return this._lastCursor;
  }

  get reconnectAttempts(): number {
    return this._reconnectAttempts;
  }

  /**
   * Register a subscriber on the shared stream. Opens the underlying SSE connection when the
   * first subscriber arrives and closes it cleanly when the last subscriber unsubscribes.
   */
  subscribe = (
    onEvent: (event: PierEvent) => void,
    options: SharedEventSubscriptionOptions = {},
  ): (() => void) => {
    if (this.disposed) {
      throw new Error('SharedEventStream has been closed');
    }

    const sessionList: string[] = [];
    if (options.sessionId) sessionList.push(options.sessionId);
    if (options.session) sessionList.push(options.session);
    if (options.sessionIds?.length) sessionList.push(...options.sessionIds);

    const typeList: EventKind[] = [];
    if (options.type) typeList.push(options.type);
    if (options.types?.length) typeList.push(...options.types);

    if (
      this._lastCursor === undefined &&
      options.after !== undefined &&
      Number.isSafeInteger(options.after)
    ) {
      this._lastCursor = options.after;
    }

    const entry: SubscriberEntry = {
      onEvent,
      sessions: sessionList.length ? new Set(sessionList) : undefined,
      types: typeList.length ? new Set(typeList) : undefined,
      onReady: options.onReady,
      onCatalog: options.onCatalog,
      onCatalogPatch: options.onCatalogPatch,
      onPermissionDefaultChanged: options.onPermissionDefaultChanged,
      onDeviceStatus: options.onDeviceStatus,
      onLivePatch: options.onLivePatch,
      onMaintenance: options.onMaintenance,
      onPluginEvent: options.onPluginEvent,
      onError: options.onError,
      onStateChange: options.onStateChange,
    };

    if (this.closeGraceTimer !== undefined) {
      this.cancelTimeout(this.closeGraceTimer);
      this.closeGraceTimer = undefined;
    }

    this.subscribers.add(entry);

    if (this._state === 'idle' || (this._state === 'closed' && !this.disposed)) {
      this.connect();
    } else if (this._state === 'open') {
      this.invokeCallback(() => entry.onStateChange?.('open'));
      const cursor = this._lastCursor;
      const catalogRevision = this._lastCatalogRevision;
      const permissionDefaultRevision = this._lastPermissionDefaultRevision;
      if (cursor !== undefined && entry.onReady) {
        queueMicrotask(() => {
          if (this.subscribers.has(entry) && this._state === 'open') {
            const meta =
              catalogRevision !== undefined || permissionDefaultRevision !== undefined
                ? {
                    ...(catalogRevision !== undefined ? { catalogRevision } : {}),
                    ...(permissionDefaultRevision !== undefined
                      ? { permissionDefaultRevision }
                      : {}),
                  }
                : undefined;
            this.invokeCallback(() => entry.onReady?.(cursor, false, meta));
          }
        });
      }
    } else {
      this.invokeCallback(() => entry.onStateChange?.(this._state));
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (!this.subscribers.delete(entry)) return;
      if (this.subscribers.size === 0 && !this.disposed) {
        if (this.closeGraceMs > 0) {
          this.closeGraceTimer = this.scheduleTimeout(() => {
            this.closeGraceTimer = undefined;
            if (this.subscribers.size === 0 && !this.disposed) {
              this.teardownToIdle();
            }
          }, this.closeGraceMs);
        } else {
          this.teardownToIdle();
        }
      }
    };
  };

  /** Permanently close the shared stream, cancel pending timers, and release all subscribers. */
  close = (): void => {
    if (this.disposed) return;
    this.disposed = true;
    this.stopBrowserWake();
    this.clearTimers();
    this.stopCurrentUnderlying();
    this._reconnectAttempts = 0;
    this.setState('closed');
    this.subscribers.clear();
  };

  private verifyForegroundHealth(): void {
    if (this.disposed || !this.subscribers.size || !this.reconnectAllowed) return;
    const now = this.now();
    const stale = now - this.lastFrameAt >= this.staleThresholdMs;
    if (this.reconnectTimer === undefined && !stale) return;
    if (now - this.lastForegroundReconnectAt < 1_000) return;
    this.lastForegroundReconnectAt = now;
    this.reconnect();
  }

  /** Replace the current connection or pending backoff without losing the replay cursor. */
  reconnect(): void {
    if (this.disposed || !this.subscribers.size) return;
    this._reconnectAttempts = Math.max(1, this._reconnectAttempts);
    this.connect();
  }

  private recordEvent(event: PierEvent): void {
    this.lastFrameAt = this.now();
    if (Number.isSafeInteger(event.cursor)) {
      this._lastCursor = Math.max(this._lastCursor ?? event.cursor, event.cursor);
    }
  }

  private invokeCallback(fn: () => void): void {
    try {
      fn();
    } catch (error) {
      this.onSubscriberError?.(error);
      if (!this.onSubscriberError) console.error('pier.stream.subscriber_failed');
    }
  }

  private setState(next: SharedEventStreamState): void {
    if (this._state === next) return;
    this._state = next;
    for (const sub of [...this.subscribers]) {
      if (!this.subscribers.has(sub)) continue;
      this.invokeCallback(() => sub.onStateChange?.(next));
    }
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== undefined) {
      this.cancelTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    if (this.closeGraceTimer !== undefined) {
      this.cancelTimeout(this.closeGraceTimer);
      this.closeGraceTimer = undefined;
    }
  }

  private stopCurrentUnderlying(): void {
    this.generation += 1;
    const stop = this.stopUnderlying;
    this.stopUnderlying = undefined;
    if (stop) {
      try {
        stop();
      } catch (error) {
        this.onSubscriberError?.(error);
        if (!this.onSubscriberError) console.error('pier.stream.teardown_failed');
      }
    }
  }

  private teardownToIdle(): void {
    this.clearTimers();
    this.stopCurrentUnderlying();
    this._reconnectAttempts = 0;
    this.setState('idle');
  }

  private connect(): void {
    if (this.disposed || this.subscribers.size === 0) return;
    this.clearTimers();
    this.stopCurrentUnderlying();

    const gen = this.generation;
    this.lastFrameAt = this.now();
    this.reconnectAllowed = true;
    this.setState(this._reconnectAttempts > 0 ? 'reconnecting' : 'connecting');

    const handleFailure = (message: string, closed: boolean, status?: number) => {
      if (gen !== this.generation || this.disposed) return;

      for (const sub of [...this.subscribers]) {
        if (!this.subscribers.has(sub)) continue;
        this.invokeCallback(() => sub.onError?.(message, closed, status));
      }

      if (this.subscribers.size === 0 || this.disposed) {
        if (!this.disposed) this.teardownToIdle();
        return;
      }

      this.stopCurrentUnderlying();

      if (!this.shouldReconnect(status, closed)) {
        this.reconnectAllowed = false;
        this._reconnectAttempts = 0;
        this.setState('closed');
        return;
      }

      this._reconnectAttempts += 1;
      const delayMs = computeBackoffDelay(
        this._reconnectAttempts,
        this.initialDelayMs,
        this.maxDelayMs,
        this.backoffFactor,
        this.jitterRatio,
        this.random,
      );
      this.setState('reconnecting');
      this.reconnectTimer = this.scheduleTimeout(() => {
        this.reconnectTimer = undefined;
        if (!this.disposed && this.subscribers.size > 0) {
          this.connect();
        }
      }, delayMs);
    };

    try {
      const stop = this.source.subscribe(
        (event) => {
          if (gen !== this.generation || this.disposed) return;
          this.recordEvent(event);
          for (const sub of [...this.subscribers]) {
            if (!this.subscribers.has(sub)) continue;
            if (sub.sessions && !matchesEventSessionFilter(event, sub.sessions)) continue;
            if (sub.types && !sub.types.has(event.type)) continue;
            this.invokeCallback(() => sub.onEvent(event));
          }
        },
        {
          ...(this._lastCursor !== undefined && { after: this._lastCursor }),
          ...(this.onTokenExpired && { onTokenExpired: this.onTokenExpired }),
          onReady: (cursor, reset, meta) => {
            if (gen !== this.generation || this.disposed) return;
            this.lastFrameAt = this.now();
            if (Number.isSafeInteger(cursor)) {
              this._lastCursor = cursor;
            }
            if (
              typeof meta?.catalogRevision === 'number' &&
              Number.isSafeInteger(meta.catalogRevision)
            ) {
              this._lastCatalogRevision = meta.catalogRevision;
            }
            if (
              typeof meta?.permissionDefaultRevision === 'number' &&
              Number.isSafeInteger(meta.permissionDefaultRevision)
            ) {
              this._lastPermissionDefaultRevision = meta.permissionDefaultRevision;
            }
            this._reconnectAttempts = 0;
            this.setState('open');
            for (const sub of [...this.subscribers]) {
              if (!this.subscribers.has(sub)) continue;
              this.invokeCallback(() => sub.onReady?.(cursor, reset, meta));
            }
          },
          onMaintenance: (notice) => {
            if (gen !== this.generation || this.disposed) return;
            this.lastFrameAt = this.now();
            for (const sub of this.subscribers)
              this.invokeCallback(() => sub.onMaintenance?.(notice));
          },
          onCatalogPatch: (patch) => {
            if (gen !== this.generation || this.disposed) return;
            this.lastFrameAt = this.now();
            if (Number.isSafeInteger(patch.revision)) {
              this._lastCatalogRevision = patch.revision;
            }
            for (const sub of [...this.subscribers]) {
              if (!this.subscribers.has(sub)) continue;
              if (sub.onCatalogPatch) {
                this.invokeCallback(() => sub.onCatalogPatch?.(patch));
              } else if (sub.onCatalog && Number.isSafeInteger(patch.revision)) {
                this.invokeCallback(() => sub.onCatalog?.(patch.revision));
              }
            }
          },
          onCatalog: (revision) => {
            if (gen !== this.generation || this.disposed) return;
            this.lastFrameAt = this.now();
            if (Number.isSafeInteger(revision)) {
              this._lastCatalogRevision = revision;
            }
            for (const sub of [...this.subscribers]) {
              if (!this.subscribers.has(sub)) continue;
              this.invokeCallback(() => sub.onCatalog?.(revision));
            }
          },
          onPermissionDefaultChanged: (event) => {
            if (gen !== this.generation || this.disposed) return;
            this.lastFrameAt = this.now();
            if (Number.isSafeInteger(event.revision)) {
              this._lastPermissionDefaultRevision = Math.max(
                this._lastPermissionDefaultRevision ?? 0,
                event.revision,
              );
            }
            for (const sub of [...this.subscribers]) {
              if (!this.subscribers.has(sub)) continue;
              this.invokeCallback(() => sub.onPermissionDefaultChanged?.(event));
            }
          },
          onDeviceStatus: (event) => {
            if (gen !== this.generation || this.disposed) return;
            this.lastFrameAt = this.now();
            for (const sub of [...this.subscribers]) {
              if (!this.subscribers.has(sub)) continue;
              this.invokeCallback(() => sub.onDeviceStatus?.(event));
            }
          },
          onLivePatch: (patch) => {
            if (gen !== this.generation || this.disposed) return;
            this.lastFrameAt = this.now();
            for (const sub of [...this.subscribers]) {
              if (!this.subscribers.has(sub)) continue;
              if (sub.sessions && !sub.sessions.has(patch.sessionId)) continue;
              this.invokeCallback(() => sub.onLivePatch?.(patch));
            }
          },
          onPluginEvent: (event) => {
            if (gen !== this.generation || this.disposed) return;
            this.recordEvent(event);
            for (const sub of [...this.subscribers]) {
              if (!this.subscribers.has(sub)) continue;
              if (sub.sessions && event.sessionId && !sub.sessions.has(event.sessionId)) continue;
              if (sub.types && !sub.types.has(event.type)) continue;
              this.invokeCallback(() => sub.onPluginEvent?.(event));
            }
          },
          onError: (message, closed, status) => {
            handleFailure(message, closed, status);
          },
          onHeartbeat: () => {
            if (gen === this.generation && !this.disposed) this.lastFrameAt = this.now();
          },
        },
      );
      if (gen === this.generation && !this.disposed) {
        this.stopUnderlying = stop;
      } else {
        stop();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      handleFailure(message, true);
    }
  }
}

/** Create a reference-counted shared SSE stream backed by a single `PierClient.subscribe` link. */
export function createSharedEventStream(
  client: PierEventStreamSource,
  options?: SharedEventStreamOptions,
): SharedEventStream {
  return new SharedEventStream(client, options);
}
