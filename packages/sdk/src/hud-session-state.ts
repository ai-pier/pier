import {
  applyActivityTransientNotice,
  compareIsoTimestamps,
  resolveReadableSessionWatermark,
  type PierEvent,
  type QuotaOverviewItem,
  type Session,
  type SessionTopologyEmptyReason,
  type SessionTopologyInfo,
  type SessionTopologyResponse,
} from '@ai-pier/core';
import { patchCatalogActivity } from './catalog-activity-patch.ts';
import { CatalogActivityTracker } from './catalog-reconcile.ts';
import {
  countHudStatuses,
  deriveHudEntries,
  type HudSessionEntry,
  type HudStatusCounts,
} from './hud-classify.ts';
import {
  createSafeCursorMap,
  createSafeTopologyMap,
  HUD_READ_CURSOR_MAX_BATCH,
  isForbiddenCursorKey,
  sanitizeTopologyMap,
  type HudEventStreamSource,
  type HudOnEvent,
  type HudSessionClient,
  type MarkSessionsReadOptions,
  type MarkSessionsReadResult,
} from './hud-client.ts';
import type { HudLoadPhase, QuotaOverviewController } from './hud-quota-overview.ts';
import { HudTimerSlot, isAbortError, toError } from './hud-runtime.ts';
import { HudStore, type HudStoreOptions } from './hud-store.ts';

export interface SessionHudSnapshot {
  phase: HudLoadPhase;
  error?: Error;
  /** Sessions classified and sorted in HUD priority order. */
  entries: readonly HudSessionEntry[];
  /** O(1) lookup by session ID for the current snapshot. */
  byId: ReadonlyMap<string, HudSessionEntry>;
  counts: HudStatusCounts;
  /** Session IDs currently in `unread` state, in display order. */
  unreadIds: readonly string[];
  /** Effective read cursors (server authoritative merged with pending optimistic writes). */
  readCursors: Readonly<Record<string, string>>;
  /** Sanitized session topology map keyed by session ID. */
  topology: Readonly<Record<string, SessionTopologyInfo>>;
  /** True when at least one session topology provider is active on the daemon. */
  topologyAvailable: boolean;
  /** True when one or more topology providers are registered. */
  topologyHasProvider: boolean;
  /** Structured reason when topology has no items (`no_provider` vs `empty`). */
  topologyEmptyReason?: SessionTopologyEmptyReason;
  /** True while the page is hidden and background polling/debounce timers are parked. */
  paused: boolean;
  /** Session IDs with an in-flight optimistic `markRead` write. */
  pendingReadIds: ReadonlySet<string>;
}

export interface SessionHudControllerOptions extends HudStoreOptions {
  client: HudSessionClient;
  /** Shared SSE stream (preferred over per-controller `client.subscribe`). */
  eventStream?: HudEventStreamSource;
  /** Host-provided event subscription hook (e.g. workspace view `ctx.onEvent`). */
  onEvent?: HudOnEvent;
  /** Optional quota overview controller supplying cooldown facts. */
  quota?: Pick<QuotaOverviewController, 'getSnapshot' | 'subscribe'>;
  /** Explicit local device ID used to match local sessions against quota overview items. */
  localDeviceId?: string;
  /** Background fallback poll interval while visible (default 30s; `0` disables polling). */
  pollIntervalMs?: number;
  /** Debounce window for coalescing bursty SSE catalog refreshes (default 250ms). */
  refreshDebounceMs?: number;
  /** Include archived sessions in the derived HUD entries (default false). */
  includeArchived?: boolean;
  onError?: (error: Error) => void;
}

const DEFAULT_POLL_MS = 30_000;
const DEFAULT_DEBOUNCE_MS = 250;

function emptySnapshot(): SessionHudSnapshot {
  return {
    phase: 'idle',
    entries: [],
    byId: new Map(),
    counts: { waiting: 0, unread: 0, working: 0, cooldown: 0, idle: 0, total: 0 },
    unreadIds: [],
    readCursors: createSafeCursorMap(),
    topology: createSafeTopologyMap(),
    topologyAvailable: false,
    topologyHasProvider: false,
    topologyEmptyReason: 'no_provider',
    paused: false,
    pendingReadIds: new Set(),
  };
}

function maxIso(a: string | undefined, b: string | undefined): string | undefined {
  if (!a) return b;
  if (!b) return a;
  return compareIsoTimestamps(a, b) >= 0 ? a : b;
}

function mergeMonotonicCursors(
  base: Readonly<Record<string, string>>,
  incoming: Readonly<Record<string, string>>,
): Record<string, string> {
  const next = createSafeCursorMap();
  for (const [id, ts] of Object.entries(base)) {
    if (isForbiddenCursorKey(id) || typeof ts !== 'string' || !ts) continue;
    next[id] = ts;
  }
  for (const [id, ts] of Object.entries(incoming)) {
    if (isForbiddenCursorKey(id) || typeof ts !== 'string' || !ts) continue;
    const prev = Object.hasOwn(next, id) ? next[id] : undefined;
    const merged = maxIso(prev, ts);
    if (merged !== undefined) next[id] = merged;
  }
  return next;
}

function readEventCursors(event: PierEvent): Record<string, string> | undefined {
  if (event.type !== 'session.read_cursors.updated') return undefined;
  const payload = event.payload;
  const raw = payload && typeof payload === 'object' ? payload.cursors : undefined;
  if (!raw || typeof raw !== 'object') return undefined;
  const out = createSafeCursorMap();
  let count = 0;
  for (const [id, val] of Object.entries(raw as Record<string, unknown>)) {
    if (isForbiddenCursorKey(id) || typeof val !== 'string' || !val) continue;
    out[id] = val;
    count += 1;
  }
  return count > 0 ? out : undefined;
}

/**
 * Framework-agnostic session HUD state engine:
 * - Loads session catalog + durable read cursors and derives sorted HUD entries.
 * - Applies `session.activity`, `turn.completed`, and `session.read_cursors.updated`
 *   events incrementally from the main SSE stream, coalescing full catalog refreshes.
 * - Supports optimistic `markRead` / `markAllRead` with monotonic server reconciliation
 *   and per-write rollback on failure.
 * - Pauses all timers when the page is hidden and cleans up completely on `dispose()`.
 */
export class SessionHudController extends HudStore<SessionHudSnapshot> {
  private readonly client: HudSessionClient;
  private readonly eventStream: HudEventStreamSource | undefined;
  private readonly onEvent: HudOnEvent | undefined;
  private readonly quota: Pick<QuotaOverviewController, 'getSnapshot' | 'subscribe'> | undefined;
  private readonly localDeviceId: string | undefined;
  private readonly pollIntervalMs: number;
  private readonly refreshDebounceMs: number;
  private readonly includeArchived: boolean;
  private readonly onError: ((error: Error) => void) | undefined;

  private readonly pollTimer: HudTimerSlot;
  private readonly debounceTimer: HudTimerSlot;
  private stopStream: (() => void) | undefined;
  private stopQuota: (() => void) | undefined;
  private abort: AbortController | undefined;
  private inflight: Promise<void> | undefined;
  private lastFetchedAt = 0;

  private sessions: readonly Session[] = [];
  private serverCursors: Record<string, string> = createSafeCursorMap();
  private serverTopology: Record<string, SessionTopologyInfo> = createSafeTopologyMap();
  private topologyAvailable = false;
  private topologyHasProvider = false;
  private topologyEmptyReason: SessionTopologyEmptyReason | undefined = 'no_provider';
  private pendingReads = new Map<string, { token: number; readAt: string }>();
  private writeSeq = 0;
  private catalogFetchToken = 0;
  private readonly activityTracker = new CatalogActivityTracker();

  constructor(options: SessionHudControllerOptions) {
    super(emptySnapshot(), options);
    if (
      !options.client ||
      typeof options.client.list !== 'function' ||
      typeof options.client.readSessionReadCursors !== 'function' ||
      typeof options.client.markSessionsRead !== 'function'
    ) {
      throw new Error(
        'SessionHudController requires a client with list(), readSessionReadCursors(), and markSessionsRead()',
      );
    }
    this.client = options.client;
    this.eventStream = options.eventStream;
    this.onEvent = options.onEvent;
    this.quota = options.quota;
    this.localDeviceId = options.localDeviceId;
    this.pollIntervalMs = Math.max(0, options.pollIntervalMs ?? DEFAULT_POLL_MS);
    this.refreshDebounceMs = Math.max(25, options.refreshDebounceMs ?? DEFAULT_DEBOUNCE_MS);
    this.includeArchived = options.includeArchived ?? false;
    this.onError = options.onError;
    this.pollTimer = new HudTimerSlot(this.scheduler);
    this.debounceTimer = new HudTimerSlot(this.scheduler);
  }

  /** True while any HUD timer is armed (diagnostics and zero-idle tests). */
  get hasPendingTimers(): boolean {
    return this.pollTimer.armed || this.debounceTimer.armed;
  }

  /** Refresh catalog and read cursors now. Concurrent calls share one in-flight fetch. */
  refresh(): Promise<void> {
    if (this.isDisposed) return Promise.resolve();
    if (this.inflight) return this.inflight;
    const abort = new AbortController();
    this.abort = abort;
    const current = this.getSnapshot();
    if (current.phase === 'idle' || current.phase === 'error') {
      this.setSnapshot({ ...current, phase: 'loading' });
    }
    const startedToken = ++this.catalogFetchToken;
    const run = (async () => {
      try {
        const topologyPromise: Promise<
          { kind: 'ok'; res: SessionTopologyResponse } | { kind: 'unsupported' } | { kind: 'error' }
        > =
          typeof this.client.readSessionTopology === 'function'
            ? this.client
                .readSessionTopology({ signal: abort.signal })
                .then((res) => ({ kind: 'ok' as const, res }))
                .catch((cause) => {
                  if (abort.signal.aborted || isAbortError(cause)) throw cause;
                  return { kind: 'error' as const };
                })
            : Promise.resolve({ kind: 'unsupported' as const });
        const [catalog, cursors, topologyOutcome] = await Promise.all([
          this.client.list({ signal: abort.signal }),
          this.client.readSessionReadCursors({ signal: abort.signal }),
          topologyPromise,
        ]);
        if (abort.signal.aborted) return;
        const reconciledCatalog = this.activityTracker.reconcileCatalog(catalog, startedToken);
        this.sessions = Array.isArray(reconciledCatalog?.sessions)
          ? reconciledCatalog.sessions
          : [];
        this.serverCursors = mergeMonotonicCursors(this.serverCursors, cursors ?? {});
        if (topologyOutcome.kind === 'ok') {
          this.serverTopology = sanitizeTopologyMap(topologyOutcome.res.items);
          this.topologyHasProvider = Boolean(topologyOutcome.res.hasProvider);
          this.topologyAvailable = Boolean(topologyOutcome.res.available);
          this.topologyEmptyReason = topologyOutcome.res.reason;
        } else if (topologyOutcome.kind === 'unsupported') {
          this.serverTopology = createSafeTopologyMap();
          this.topologyHasProvider = false;
          this.topologyAvailable = false;
          this.topologyEmptyReason = 'no_provider';
        }
        // On transient topology fetch error, preserve the last known topology snapshot
        // so UI controls do not flicker off during a brief network hiccup.
        this.lastFetchedAt = this.scheduler.now();
        this.publish('ready', undefined);
      } catch (cause) {
        if (abort.signal.aborted || isAbortError(cause)) return;
        const error = toError(cause, 'Failed to load session HUD state');
        this.publish('error', error);
        this.onError?.(error);
      } finally {
        if (this.abort === abort) {
          this.abort = undefined;
          this.inflight = undefined;
          if (this.isRunning && this.pageVisible) this.schedulePoll();
        }
      }
    })();
    this.inflight = run;
    return run;
  }

  /**
   * Mark one or more sessions as read with optimistic UI update, server persistence,
   * and automatic per-session rollback if the write fails.
   */
  async markRead(
    sessionIds: string | readonly string[],
    options: MarkSessionsReadOptions = {},
  ): Promise<MarkSessionsReadResult> {
    const rawList = typeof sessionIds === 'string' ? [sessionIds] : [...sessionIds];
    const uniqueIds = [...new Set(rawList.map((id) => id.trim()).filter(Boolean))];
    if (!uniqueIds.length) {
      throw new Error('Expected at least one session ID');
    }
    for (const id of uniqueIds) {
      if (isForbiddenCursorKey(id)) throw new Error('Invalid session ID');
    }

    const explicitWatermark = options.seenThrough ?? options.readAt;
    const sessionById = new Map(this.sessions.map((s) => [s.id, s]));
    const token = ++this.writeSeq;

    for (const id of uniqueIds) {
      const existing = this.effectiveCursor(id);
      const candidate = explicitWatermark ?? resolveReadableSessionWatermark(sessionById.get(id));
      const nextReadAt = maxIso(existing, candidate);
      if (nextReadAt) {
        this.pendingReads.set(id, { token, readAt: nextReadAt });
      }
    }
    this.publish(this.getSnapshot().phase, this.getSnapshot().error);

    try {
      const result = await this.client.markSessionsRead(uniqueIds, options);
      if (this.isDisposed) return result;
      this.serverCursors = mergeMonotonicCursors(this.serverCursors, result.cursors ?? {});
      for (const id of uniqueIds) {
        if (this.pendingReads.get(id)?.token === token) {
          this.pendingReads.delete(id);
        }
      }
      this.publish(this.getSnapshot().phase, this.getSnapshot().error);
      return result;
    } catch (cause) {
      const error = toError(cause, 'Failed to persist read cursor');
      if (!this.isDisposed) {
        for (const id of uniqueIds) {
          if (this.pendingReads.get(id)?.token === token) {
            this.pendingReads.delete(id);
          }
        }
        this.publish(this.getSnapshot().phase, this.getSnapshot().error);
        this.onError?.(error);
      }
      throw error;
    }
  }

  /**
   * Mark all currently unread sessions (or an explicit subset) as read, batching
   * automatically to respect `HUD_READ_CURSOR_MAX_BATCH`.
   */
  async markAllRead(
    sessionIds?: readonly string[],
    options: MarkSessionsReadOptions = {},
  ): Promise<MarkSessionsReadResult | undefined> {
    const targets = sessionIds
      ? [...new Set(sessionIds.map((id) => id.trim()).filter(Boolean))]
      : [...this.getSnapshot().unreadIds];
    if (!targets.length) return undefined;

    const mergedCursors: Record<string, string> = {};
    const mergedUpdated: Record<string, string> = {};
    for (let i = 0; i < targets.length; i += HUD_READ_CURSOR_MAX_BATCH) {
      const batch = targets.slice(i, i + HUD_READ_CURSOR_MAX_BATCH);
      const res = await this.markRead(batch, options);
      Object.assign(mergedCursors, res.cursors);
      Object.assign(mergedUpdated, res.updated);
    }
    return { cursors: mergedCursors, updated: mergedUpdated };
  }

  protected onStart(visible: boolean): void {
    this.attachSubscriptions();
    this.patchPaused(!visible);
    if (visible) void this.refresh();
  }

  protected onStop(): void {
    this.detachSubscriptions();
    this.abort?.abort();
    this.abort = undefined;
    this.inflight = undefined;
    this.pollTimer.clear();
    this.debounceTimer.clear();
  }

  protected onPause(): void {
    this.pollTimer.clear();
    this.debounceTimer.clear();
    this.patchPaused(true);
  }

  protected onResume(): void {
    this.patchPaused(false);
    const stale =
      this.pollIntervalMs > 0 && this.scheduler.now() - this.lastFetchedAt >= this.pollIntervalMs;
    if (stale || this.getSnapshot().phase !== 'ready') void this.refresh();
    else {
      this.publish(this.getSnapshot().phase, this.getSnapshot().error);
      this.schedulePoll();
    }
  }

  private attachSubscriptions(): void {
    if (!this.stopQuota && this.quota) {
      this.stopQuota = this.quota.subscribe(() => {
        if (!this.isRunning) return;
        this.publish(this.getSnapshot().phase, this.getSnapshot().error);
      });
    }
    if (this.stopStream) return;
    const handleEvent = (event: PierEvent) => this.handleStreamEvent(event);
    const onCatalog = () => this.scheduleDebouncedRefresh();
    const onReady = (_cursor: number, reset: boolean) => {
      if (reset) this.scheduleDebouncedRefresh();
    };
    if (this.eventStream) {
      this.stopStream = this.eventStream.subscribe(handleEvent, { onCatalog, onReady });
    } else if (this.onEvent) {
      this.stopStream = this.onEvent(handleEvent);
    } else if (typeof this.client.subscribe === 'function') {
      this.stopStream = this.client.subscribe(handleEvent, { onCatalog, onReady });
    }
  }

  private detachSubscriptions(): void {
    const stopStream = this.stopStream;
    this.stopStream = undefined;
    stopStream?.();
    const stopQuota = this.stopQuota;
    this.stopQuota = undefined;
    stopQuota?.();
  }

  private handleStreamEvent(event: PierEvent): void {
    if (!this.isRunning) return;
    if (event.type === 'session.read_cursors.updated') {
      const incoming = readEventCursors(event);
      if (incoming) {
        this.serverCursors = mergeMonotonicCursors(this.serverCursors, incoming);
        this.publish(this.getSnapshot().phase, this.getSnapshot().error);
      }
      return;
    }
    if (event.type === 'session.activity') {
      const currentCatalog = { sessions: this.sessions };
      const patched = patchCatalogActivity(
        currentCatalog,
        event,
        this.activityTracker,
        this.catalogFetchToken,
      );
      if (patched) {
        if (patched !== currentCatalog || event.lastFailure !== undefined) {
          this.sessions = patched.sessions.map((row) =>
            row.id === event.sessionId && event.lastFailure !== undefined
              ? { ...row, lastFailure: event.lastFailure }
              : row,
          );
          this.publish(this.getSnapshot().phase, this.getSnapshot().error);
        }
        return;
      }
      this.scheduleDebouncedRefresh();
      return;
    }
    if (event.type === 'turn.completed' && event.sessionId) {
      const stamp = event.observedAt ?? new Date(this.scheduler.now()).toISOString();
      let matched = false;
      this.sessions = this.sessions.map((row) => {
        if (row.id !== event.sessionId) return row;
        matched = true;
        const canTransitionIdle = this.activityTracker.shouldApplyTurnCompleted(row, event);
        return {
          ...row,
          lastCompletedAt: maxIso(row.lastCompletedAt, stamp) ?? stamp,
          ...(canTransitionIdle
            ? {
                activity: applyActivityTransientNotice({ ...row.activity, state: 'idle' as const }),
              }
            : {}),
        };
      });
      if (matched) this.publish(this.getSnapshot().phase, this.getSnapshot().error);
      this.scheduleDebouncedRefresh();
      return;
    }
    if (
      event.type === 'turn.failed' ||
      event.type === 'turn.interrupted' ||
      event.type === 'session.updated' ||
      event.type === 'session.discovered' ||
      event.type === 'session.removed'
    ) {
      this.scheduleDebouncedRefresh();
    }
  }

  private effectiveCursor(id: string): string | undefined {
    const server = Object.hasOwn(this.serverCursors, id) ? this.serverCursors[id] : undefined;
    const pending = this.pendingReads.get(id)?.readAt;
    return maxIso(server, pending);
  }

  private buildEffectiveCursors(): Record<string, string> {
    const out = createSafeCursorMap();
    for (const [id, ts] of Object.entries(this.serverCursors)) {
      if (isForbiddenCursorKey(id)) continue;
      out[id] = ts;
    }
    for (const [id, pending] of this.pendingReads) {
      if (isForbiddenCursorKey(id)) continue;
      const merged = maxIso(Object.hasOwn(out, id) ? out[id] : undefined, pending.readAt);
      if (merged !== undefined) out[id] = merged;
    }
    return out;
  }

  private currentQuotaItems(): readonly QuotaOverviewItem[] {
    return this.quota?.getSnapshot().items ?? [];
  }

  private publish(phase: HudLoadPhase, error: Error | undefined): void {
    const readCursors = this.buildEffectiveCursors();
    const entries = deriveHudEntries({
      sessions: this.sessions,
      readCursors,
      quotaItems: this.currentQuotaItems(),
      topology: this.serverTopology,
      now: this.scheduler.now(),
      ...(this.localDeviceId && { localDeviceId: this.localDeviceId }),
      includeArchived: this.includeArchived,
    });
    const byId = new Map<string, HudSessionEntry>();
    const unreadIds: string[] = [];
    for (const entry of entries) {
      byId.set(entry.id, entry);
      if (entry.status === 'unread') unreadIds.push(entry.id);
    }
    this.setSnapshot({
      phase,
      ...(error && { error }),
      entries,
      byId,
      counts: countHudStatuses(entries),
      unreadIds,
      readCursors,
      topology: this.serverTopology,
      topologyAvailable: this.topologyAvailable,
      topologyHasProvider: this.topologyHasProvider,
      ...(this.topologyEmptyReason !== undefined && {
        topologyEmptyReason: this.topologyEmptyReason,
      }),
      paused: !this.pageVisible,
      pendingReadIds: new Set(this.pendingReads.keys()),
    });
  }

  private patchPaused(paused: boolean): void {
    const current = this.getSnapshot();
    if (current.paused !== paused) this.setSnapshot({ ...current, paused });
  }

  private schedulePoll(): void {
    if (!this.isRunning || !this.pageVisible || this.pollIntervalMs <= 0) return;
    this.pollTimer.arm(this.pollIntervalMs, () => void this.refresh());
  }

  private scheduleDebouncedRefresh(): void {
    if (!this.isRunning || !this.pageVisible) return;
    this.debounceTimer.arm(this.refreshDebounceMs, () => void this.refresh());
  }
}

export function createSessionHudController(
  options: SessionHudControllerOptions,
): SessionHudController {
  return new SessionHudController(options);
}
