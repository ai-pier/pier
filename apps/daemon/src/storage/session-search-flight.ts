import type { Session, SessionContentMatch } from '@ai-pier/core';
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
 * Return true when an already-indexed session timestamp is equal to or newer than
 * the catalog's `expectedUpdatedAt` (e.g. indexed at `.693Z` while an integer-second
 * catalog scan reports `.000Z`).
 */
export function isIndexedTimestampCurrent(
  indexedUpdatedAt: string | undefined,
  expectedUpdatedAt: string | undefined,
): boolean {
  if (!indexedUpdatedAt || !expectedUpdatedAt) return false;
  if (indexedUpdatedAt === expectedUpdatedAt) return true;
  const indexedMs = Date.parse(indexedUpdatedAt);
  const expectedMs = Date.parse(expectedUpdatedAt);
  if (Number.isNaN(indexedMs) || Number.isNaN(expectedMs)) return false;
  return indexedMs >= expectedMs;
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

const MAX_RUNNING_SESSIONS = 4_096;

export interface ActivityDebounceScheduler {
  markRunning(sessionId: string): void;
  clearRunning(sessionId: string): void;
  isRunning(sessionId: string): boolean;
  hasRunningTimer(sessionId: string): boolean;
  schedule(sessionId: string, kind: 'standard' | 'running'): void;
  cancel(sessionId: string): void;
  clear(): void;
}

export function createActivityDebounceScheduler(options: {
  debounceMs: number;
  runningDebounceMs: number;
  isClosed: () => boolean;
  onFire: (sessionId: string) => void;
}): ActivityDebounceScheduler {
  const pending = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; kind: 'standard' | 'running' }
  >();
  const running = new Set<string>();

  function markRunning(sessionId: string): void {
    if (running.has(sessionId)) return;
    if (running.size >= MAX_RUNNING_SESSIONS) {
      const oldest = running.values().next().value;
      if (oldest !== undefined) running.delete(oldest);
    }
    running.add(sessionId);
  }

  function cancel(sessionId: string): void {
    const prev = pending.get(sessionId);
    if (prev) {
      clearTimeout(prev.timer);
      pending.delete(sessionId);
    }
  }

  return {
    markRunning,
    clearRunning(sessionId) {
      running.delete(sessionId);
    },
    isRunning(sessionId) {
      return running.has(sessionId);
    },
    hasRunningTimer(sessionId) {
      return pending.get(sessionId)?.kind === 'running';
    },
    schedule(sessionId, kind) {
      const id = sessionId.trim();
      if (options.isClosed() || !id || isRemoteSessionId(id)) return;
      const prev = pending.get(id);
      if (kind === 'running' && prev) return;
      if (prev) clearTimeout(prev.timer);
      const delayMs =
        kind === 'running'
          ? Math.max(options.debounceMs, options.runningDebounceMs)
          : options.debounceMs;
      const timer = setTimeout(() => {
        pending.delete(id);
        if (!options.isClosed()) options.onFire(id);
      }, delayMs);
      timer.unref();
      pending.set(id, { timer, kind });
    },
    cancel,
    clear() {
      for (const entry of pending.values()) clearTimeout(entry.timer);
      pending.clear();
      running.clear();
    },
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
