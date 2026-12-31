import type { Session, SessionContentMatch } from '@ai-pier/core';
import {
  BoundedSearchQueue,
  type BoundedSearchQueueStats,
  type BoundedSearchWorkItem,
} from '../observation-budget/search-queue.ts';
import { buildSnippetAndRanges, parseSearchTerms } from './session-search-text.ts';
import type { SessionSearchHit, SessionSearchStorage } from './session-search-types.ts';

export type SessionIndexOutcome = 'indexed' | 'skipped' | 'failed';

export function isRemoteSessionId(sessionId: string): boolean {
  return sessionId.startsWith('device.');
}

export function isLocalSession(session: Pick<Session, 'id' | 'device'>): boolean {
  return !session.device && !isRemoteSessionId(session.id);
}

export function sortSessionTimestamp(value: string | undefined): number {
  if (!value) return -Infinity;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? -Infinity : parsed;
}

/**
 * Return true when an already-indexed session timestamp matches `expectedUpdatedAt`
 * exactly or only differs by whole-second `.000Z` truncation within the same second.
 */
export function isIndexedTimestampCurrent(
  indexedUpdatedAt: string | undefined,
  expectedUpdatedAt: string | undefined,
): boolean {
  if (!indexedUpdatedAt || !expectedUpdatedAt) return false;
  const indexedMs = Date.parse(indexedUpdatedAt);
  const expectedMs = Date.parse(expectedUpdatedAt);
  if (Number.isNaN(indexedMs) || Number.isNaN(expectedMs)) return false;
  if (indexedMs === expectedMs) return true;
  return expectedMs === Math.floor(indexedMs / 1000) * 1000;
}

export function isSearchActivityEvent(type: string): boolean {
  return (
    type === 'turn.completed' ||
    type === 'turn.failed' ||
    type === 'turn.interrupted' ||
    type === 'session.discovered' ||
    type === 'session.updated'
  );
}

export function isTerminalSearchEvent(type: string): boolean {
  return type === 'turn.completed' || type === 'turn.failed' || type === 'turn.interrupted';
}

export function isWorkingSearchState(state?: string): boolean {
  return state === 'running' || state === 'waiting-approval' || state === 'waiting-input';
}

export function isTerminalSearchState(state?: string): boolean {
  return state === 'idle' || state === 'failed' || state === 'interrupted';
}

export type SearchEventDecision =
  | { action: 'ignore' }
  | { action: 'removed' }
  | { action: 'mark_running' }
  | {
      action: 'schedule';
      kind: 'standard' | 'running';
      clearRunning?: boolean;
      markRunning?: boolean;
    };

/**
 * Classifies an event for incremental search indexing so actively running
 * sessions use the throttled cache-backed window while terminal transitions
 * flush promptly.
 */
export function classifySearchEvent(
  event: { type: string; activity?: { state?: string } },
  wasRunning: boolean,
  hasRunningTimer: boolean,
): SearchEventDecision {
  if (event.type === 'session.removed') return { action: 'removed' };
  if (
    event.type === 'turn.started' ||
    event.type === 'turn.preparing' ||
    event.type === 'turn.waiting'
  ) {
    return { action: 'mark_running' };
  }
  if (isTerminalSearchEvent(event.type)) {
    return { action: 'schedule', kind: 'standard', clearRunning: true };
  }
  if (event.type === 'session.activity') {
    const state = event.activity?.state;
    if (isWorkingSearchState(state)) return { action: 'mark_running' };
    if (isTerminalSearchState(state)) {
      return wasRunning || hasRunningTimer
        ? { action: 'schedule', kind: 'standard', clearRunning: true }
        : { action: 'ignore' };
    }
    return { action: 'ignore' };
  }
  if (event.type === 'session.discovered') {
    return isWorkingSearchState(event.activity?.state)
      ? { action: 'schedule', kind: 'running', markRunning: true }
      : { action: 'schedule', kind: 'standard', clearRunning: true };
  }
  if (event.type === 'session.updated') {
    return { action: 'schedule', kind: wasRunning ? 'running' : 'standard' };
  }
  return { action: 'ignore' };
}

export type { BoundedSearchQueueStats, BoundedSearchWorkItem };

export interface ActivityDebounceScheduler {
  markRunning(sessionId: string): void;
  clearRunning(sessionId: string): void;
  isRunning(sessionId: string): boolean;
  hasRunningTimer(sessionId: string): boolean;
  schedule(
    sessionId: string,
    kind: 'standard' | 'running',
    opts?: {
      expectedUpdatedAt?: string;
      forceCheck?: boolean;
      bypassCache?: boolean;
      priority?: number;
    },
  ): void;
  popNextDue(now?: number): BoundedSearchWorkItem | undefined;
  consumeOverflowPending(): boolean;
  hasOverflowPending(): boolean;
  stats(): BoundedSearchQueueStats;
  cancel(sessionId: string): void;
  clear(): void;
}

export function createActivityDebounceScheduler(options: {
  debounceMs: number;
  runningDebounceMs: number;
  maxResidentIds?: number;
  isClosed: () => boolean;
  onReady: () => void;
}): ActivityDebounceScheduler {
  const queue = new BoundedSearchQueue({
    maxResidentIds: options.maxResidentIds,
    debounceMs: options.debounceMs,
    runningDebounceMs: options.runningDebounceMs,
    isClosed: options.isClosed,
    onReady: options.onReady,
  });

  return {
    markRunning: (sessionId) => queue.markRunning(sessionId),
    clearRunning: (sessionId) => queue.clearRunning(sessionId),
    isRunning: (sessionId) => queue.isRunning(sessionId),
    hasRunningTimer: (sessionId) => queue.hasRunningTimer(sessionId),
    schedule(sessionId, kind, opts) {
      const id = sessionId.trim();
      if (options.isClosed() || !id || isRemoteSessionId(id)) return;
      queue.enqueue(id, kind, {
        forceCheck: opts?.forceCheck ?? true,
        bypassCache: opts?.bypassCache ?? false,
        expectedUpdatedAt: opts?.expectedUpdatedAt,
        priority: opts?.priority,
      });
    },
    popNextDue: (now) => queue.popNextDue(now),
    consumeOverflowPending: () => queue.consumeOverflowPending(),
    hasOverflowPending: () => queue.hasOverflowPending(),
    stats: () => queue.stats(),
    cancel: (sessionId) => queue.cancel(sessionId),
    clear: () => queue.clear(),
  };
}

export async function loadIndexedCacheFromStorage(
  storage: Pick<SessionSearchStorage, 'getAllIndexedUpdatedAt' | 'getAllIndexedMeta'>,
  sessionFingerprints: Map<string, string>,
  needsRepairSessions: Set<string>,
): Promise<Map<string, string>> {
  const metaMap = await storage.getAllIndexedMeta?.();
  if (metaMap) {
    const loaded = new Map<string, string>();
    for (const [sid, meta] of metaMap) {
      loaded.set(sid, meta.sessionUpdatedAt);
      if (meta.contentFingerprint) sessionFingerprints.set(sid, meta.contentFingerprint);
      if (meta.sessionUpdatedAt !== '' && meta.sessionUpdatedAtMs <= 0) {
        needsRepairSessions.add(sid);
      }
    }
    return loaded;
  }
  return storage.getAllIndexedUpdatedAt();
}

export interface PendingSessionRead {
  expectedUpdatedAt?: string;
  forceCheck: boolean;
  bypassCache?: boolean;
}

interface ActiveSessionFlight {
  promise: Promise<SessionIndexOutcome>;
  pending: PendingSessionRead | null;
}

export interface PerSessionCoordinator {
  withCommitLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T>;
  scheduleRead(
    sessionId: string,
    request: PendingSessionRead,
    runPass: (sessionId: string, req: PendingSessionRead) => Promise<SessionIndexOutcome>,
    track: <T>(p: Promise<T>) => Promise<T>,
    isClosed: () => boolean,
  ): Promise<SessionIndexOutcome>;
  getEpoch(sessionId: string): number;
  bumpEpoch(sessionId: string): number;
  clear(): void;
}

/**
 * Per-session concurrency coordinator enforcing:
 * 1. Serialized commit locks per sessionId (so foreground `observeDetail` and deletes never interleave).
 * 2. Single-flight full read+commit passes per sessionId with trailing dirty coalescing so concurrent
 *    activity triggers are never dropped when an older read finishes first (P1-3).
 */
export function createPerSessionCoordinator(): PerSessionCoordinator {
  const commitLocks = new Map<string, Promise<void>>();
  const flights = new Map<string, ActiveSessionFlight>();
  const epochs = new Map<string, number>();

  function withCommitLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = commitLocks.get(sessionId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const cleanup = () => {
      if (commitLocks.get(sessionId) === tail) commitLocks.delete(sessionId);
    };
    const tail = run.then(cleanup, cleanup);
    commitLocks.set(sessionId, tail);
    return run;
  }

  function scheduleRead(
    sessionId: string,
    request: PendingSessionRead,
    runPass: (sessionId: string, req: PendingSessionRead) => Promise<SessionIndexOutcome>,
    track: <T>(p: Promise<T>) => Promise<T>,
    isClosed: () => boolean,
  ): Promise<SessionIndexOutcome> {
    const existing = flights.get(sessionId);
    if (existing) {
      existing.pending = {
        expectedUpdatedAt: request.expectedUpdatedAt ?? existing.pending?.expectedUpdatedAt,
        forceCheck: request.forceCheck || Boolean(existing.pending?.forceCheck),
        bypassCache: Boolean(request.bypassCache || existing.pending?.bypassCache),
      };
      return existing.promise;
    }

    const flight: ActiveSessionFlight = { promise: Promise.resolve('skipped'), pending: null };
    const loop = (async (): Promise<SessionIndexOutcome> => {
      let current: PendingSessionRead | null = request;
      let lastOutcome: SessionIndexOutcome = 'skipped';
      try {
        while (current && !isClosed()) {
          const outcome = await runPass(sessionId, current);
          if (outcome === 'indexed' || lastOutcome !== 'indexed') {
            lastOutcome = outcome;
          }
          current = flight.pending;
          flight.pending = null;
        }
        return lastOutcome;
      } finally {
        if (flights.get(sessionId) === flight) {
          flights.delete(sessionId);
        }
      }
    })();
    flight.promise = track(loop);
    flights.set(sessionId, flight);
    return flight.promise;
  }

  return {
    withCommitLock,
    scheduleRead,
    getEpoch(sessionId) {
      return epochs.get(sessionId) ?? 0;
    },
    bumpEpoch(sessionId) {
      const next = (epochs.get(sessionId) ?? 0) + 1;
      epochs.set(sessionId, next);
      return next;
    },
    clear() {
      commitLocks.clear();
      flights.clear();
      epochs.clear();
    },
  };
}

/** Project raw storage hits against visible sessions with exact UTF-16 highlight snippets. */
export function projectSessionContentMatches(
  query: string,
  hits: readonly SessionSearchHit[],
  visibleSessions: ReadonlyMap<string, Session>,
): SessionContentMatch[] {
  const { terms } = parseSearchTerms(query);
  const contentMatches: SessionContentMatch[] = [];
  for (const hit of hits) {
    const session = visibleSessions.get(hit.sessionId);
    if (!session) continue;
    const { snippet, matchRanges } = buildSnippetAndRanges(hit.content, terms);
    contentMatches.push({
      sessionId: hit.sessionId,
      messageId: hit.messageId,
      role: hit.role,
      snippet,
      matchRanges,
      ...(hit.createdAt && { matchedAt: hit.createdAt }),
      sessionTitle: session.title,
      agent: session.agent,
      cwd: session.cwd,
      ...(session.device && {
        device: (() => {
          const { lastSeen: _heartbeat, ...device } = session.device;
          return device;
        })(),
      }),
    });
  }
  return contentMatches;
}

export async function runSearchBackfillPass(ctx: {
  isClosed: () => boolean;
  ensureIndexedCache: () => Promise<Map<string, string>>;
  readDirectory: () => Promise<{
    sessions: Session[];
    issues: Array<{ deviceId?: string; code: string; severity?: 'error' | 'warning' }>;
    catalog?: { refreshState?: 'stale' };
  }>;
  storage: Pick<SessionSearchStorage, 'deleteSession' | 'checkpoint'>;
  perSession: PerSessionCoordinator;
  activityDebouncer: Pick<ActivityDebounceScheduler, 'markRunning'>;
  sessionFingerprints: Map<string, string>;
  needsRepairSessions: Set<string>;
  indexSession: (
    sessionId: string,
    updatedAt?: string,
    opts?: { bypassCache?: boolean },
  ) => Promise<SessionIndexOutcome>;
  sleepUnref: (ms: number) => Promise<void>;
  yieldMs: number;
  passiveCheckpointInterval: number;
  hasBlockingIssue: (
    issues: readonly Array<{
      deviceId?: string;
      code: string;
      severity?: 'error' | 'warning';
    }>[number][],
  ) => boolean;
  log?: {
    debug(fields: Record<string, unknown>, msg: string): void;
    warn(fields: Record<string, unknown>, msg: string): void;
  };
}): Promise<{ indexed: number; skipped: number; failed: number; deleted: number }> {
  let indexed = 0;
  let deleted = 0;
  let skipped = 0;
  let failed = 0;
  try {
    const [cache, list] = await Promise.all([ctx.ensureIndexedCache(), ctx.readDirectory()]);
    if (ctx.isClosed()) return { indexed, skipped, failed, deleted };
    const locals = list.sessions
      .filter(isLocalSession)
      .sort((a, b) => sortSessionTimestamp(b.updatedAt) - sortSessionTimestamp(a.updatedAt));
    for (const session of locals) {
      if (isWorkingSearchState(session.activity?.state)) {
        ctx.activityDebouncer.markRunning(session.id);
      }
    }

    if (!ctx.hasBlockingIssue(list.issues) && list.catalog?.refreshState !== 'stale') {
      const currentLocalIds = new Set(locals.map((s) => s.id));
      for (const indexedId of [...cache.keys()]) {
        if (ctx.isClosed()) break;
        if (isRemoteSessionId(indexedId) || currentLocalIds.has(indexedId)) continue;
        await ctx.perSession.withCommitLock(indexedId, async () => {
          await ctx.storage.deleteSession(indexedId);
          cache.delete(indexedId);
          ctx.sessionFingerprints.delete(indexedId);
          ctx.needsRepairSessions.delete(indexedId);
          ctx.perSession.bumpEpoch(indexedId);
        });
        deleted += 1;
      }
    }

    for (const session of locals) {
      if (ctx.isClosed()) break;
      if (
        !ctx.needsRepairSessions.has(session.id) &&
        isIndexedTimestampCurrent(cache.get(session.id), session.updatedAt)
      ) {
        skipped += 1;
        continue;
      }
      const outcome = await ctx.indexSession(session.id, session.updatedAt, { bypassCache: true });
      if (outcome === 'indexed') {
        indexed += 1;
        if (indexed % ctx.passiveCheckpointInterval === 0 && !ctx.isClosed()) {
          await ctx.storage.checkpoint?.('passive');
        }
      } else if (outcome === 'skipped') {
        skipped += 1;
      } else {
        failed += 1;
      }
      if (!ctx.isClosed()) await ctx.sleepUnref(ctx.yieldMs);
    }
    return { indexed, skipped, failed, deleted };
  } catch (error) {
    if (!ctx.isClosed()) {
      ctx.log?.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'pier.search.backfill_failed',
      );
    }
    return { indexed, skipped, failed, deleted };
  }
}

export async function commitObservedSearchDetail(ctx: {
  sessionId: string;
  updatedAt: string;
  isWindowed: boolean;
  local: boolean;
  rows: readonly import('./session-search-text.ts').SearchableMessageRow[];
  headUserCount: number;
  isClosed: () => boolean;
  ensureIndexedCache: () => Promise<Map<string, string>>;
  needsRepairSessions: Set<string>;
  storage: Pick<SessionSearchStorage, 'upsertSession'>;
  perSession: PerSessionCoordinator;
  upsertExtracted: (
    sessionId: string,
    updatedAt: string,
    rows: readonly import('./session-search-text.ts').SearchableMessageRow[],
    isWindowed: boolean,
  ) => Promise<boolean>;
  notifySessionActivity: (sessionId: string) => void;
  log?: { debug(fields: Record<string, unknown>, msg: string): void };
}): Promise<void> {
  try {
    if (ctx.isClosed()) return;
    const cache = await ctx.ensureIndexedCache();
    if (ctx.isClosed()) return;
    if (ctx.isWindowed && ctx.local) {
      if (
        isIndexedTimestampCurrent(cache.get(ctx.sessionId), ctx.updatedAt) &&
        !ctx.needsRepairSessions.has(ctx.sessionId)
      ) {
        return;
      }
      const hadCached = cache.has(ctx.sessionId);
      if (!hadCached && ctx.rows.length > 0) {
        const changed = await ctx.storage.upsertSession(ctx.sessionId, '', ctx.rows, {
          preserveHeadUserCount: ctx.headUserCount,
          coverage: 'tail',
        });
        if (changed) {
          cache.set(ctx.sessionId, '');
          ctx.perSession.bumpEpoch(ctx.sessionId);
        }
      }
      if (
        !ctx.isClosed() &&
        (!hadCached || (ctx.updatedAt && cache.get(ctx.sessionId) !== ctx.updatedAt))
      ) {
        ctx.notifySessionActivity(ctx.sessionId);
      }
      return;
    }
    if (await ctx.upsertExtracted(ctx.sessionId, ctx.updatedAt, ctx.rows, false)) {
      ctx.perSession.bumpEpoch(ctx.sessionId);
    }
  } catch (error) {
    if (!ctx.isClosed()) {
      ctx.log?.debug(
        { sessionId: ctx.sessionId, error: error instanceof Error ? error.message : String(error) },
        'pier.search.observe_detail_failed',
      );
    }
  }
}
