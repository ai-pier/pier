import {
  normalizeSourceIssueSeverity,
  type Detail,
  type Session,
  type SessionContentIndexStatus,
  type SessionContentMatch,
} from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import type { SessionDirectory } from '../session-directory.ts';
import type { EventStorage } from './event-types.ts';
import {
  classifySearchEvent,
  createActivityDebounceScheduler,
  createPerSessionCoordinator,
  isIndexedTimestampCurrent,
  isLocalSession,
  isRemoteSessionId,
  isTerminalSearchState,
  isWorkingSearchState,
  loadIndexedCacheFromStorage,
  projectSessionContentMatches,
  sortSessionTimestamp,
  type PendingSessionRead,
  type SessionIndexOutcome,
} from './session-search-flight.ts';
import {
  computeSearchContentFingerprint,
  extractSearchableMessages,
  SESSION_SEARCH_HEAD_USER_MESSAGES,
  type SearchableMessageRow,
} from './session-search-text.ts';
import { SqliteSessionSearchIndex } from './session-search-index.ts';
import type {
  SessionSearchCheckpointMode,
  SessionSearchCoverage,
  SessionSearchStorage,
  SessionSearchUpsertOutcome,
} from './session-search-types.ts';

export interface SessionSearchBackfillStats {
  indexed: number;
  skipped: number;
  failed: number;
}

export interface SessionSearchCoordinatorOptions {
  storage: SessionSearchStorage;
  ownsStorage: boolean;
  service: PierService;
  directory: SessionDirectory;
  events: EventStorage;
  /** Delay before starting initial background backfill after `start()`. `null` disables auto-start. */
  initialDelayMs?: number | null;
  /** Per-session debounce window for incremental re-indexing on terminal/idle activity events (default 2000ms). */
  debounceMs?: number;
  /** Throttled re-indexing window for actively running sessions (default 45000ms, never bypasses cache). */
  runningDebounceMs?: number;
  /** Inter-session cooperative yield delay in ms during background backfill (default 50ms). */
  yieldMs?: number;
  /** Quiet window after a foreground search during which background backfill yields (default 2000ms). */
  searchPriorityWindowMs?: number;
  log?: {
    debug(fields: Record<string, unknown>, msg: string): void;
    warn(fields: Record<string, unknown>, msg: string): void;
  };
}

export interface SessionSearchCoordinator {
  start(): void;
  observeDetail(detail: Detail): void;
  notifySessionActivity(sessionId: string): void;
  backfillOnce(): Promise<SessionSearchBackfillStats>;
  getStatus(visibleSessionIds: ReadonlySet<string>): Promise<SessionContentIndexStatus>;
  getRevision(): Promise<string>;
  search(options: {
    query: string;
    visibleSessions: ReadonlyMap<string, Session>;
    limit: number;
  }): Promise<{
    contentMatches: SessionContentMatch[];
    contentIndex: SessionContentIndexStatus;
    revision: string;
  }>;
  close(): Promise<void>;
}

const DEFAULT_INITIAL_DELAY_MS = 2_000;
const DEFAULT_DEBOUNCE_MS = 2_000;
const DEFAULT_RUNNING_DEBOUNCE_MS = 45_000;
const DEFAULT_YIELD_MS = 50;
const DEFAULT_SEARCH_PRIORITY_WINDOW_MS = 2_000;
const BACKFILL_RECENT_TURNS = 200;
const BACKFILL_PASSIVE_CHECKPOINT_INTERVAL = 50;
const INCREMENTAL_PASSIVE_CHECKPOINT_INTERVAL = 50;
const INCREMENTAL_TRUNCATE_CHECKPOINT_INTERVAL = 200;

export function createSessionSearchCoordinator(
  options: SessionSearchCoordinatorOptions,
): SessionSearchCoordinator {
  const {
    storage,
    ownsStorage,
    service,
    directory,
    events,
    initialDelayMs = DEFAULT_INITIAL_DELAY_MS,
    debounceMs = DEFAULT_DEBOUNCE_MS,
    runningDebounceMs = DEFAULT_RUNNING_DEBOUNCE_MS,
    yieldMs = DEFAULT_YIELD_MS,
    searchPriorityWindowMs = DEFAULT_SEARCH_PRIORITY_WINDOW_MS,
    log,
  } = options;

  let started = false;
  let closed = false;
  let indexing = false;
  let incrementalWrites = 0;
  let lastSearchAt = 0;
  let indexedCache: Map<string, string> | undefined;
  let cacheLoadPromise: Promise<Map<string, string>> | undefined;
  let startTimer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribeEvents: (() => void) | undefined;
  let activeBackfill: Promise<SessionSearchBackfillStats> | undefined;
  const activityDebouncer = createActivityDebounceScheduler({
    debounceMs,
    runningDebounceMs,
    isClosed: () => closed,
    onFire: (id) => {
      void indexFullLocalSession(id, undefined, { forceCheck: true, bypassCache: false });
    },
  });
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  const activeSleepResolvers = new Set<() => void>();
  const inFlightOps = new Set<Promise<unknown>>();
  const perSession = createPerSessionCoordinator();
  const sessionFingerprints = new Map<string, string>();
  const needsRepairSessions = new Set<string>();

  function track<T>(promise: Promise<T>): Promise<T> {
    inFlightOps.add(promise);
    const cleanup = () => {
      inFlightOps.delete(promise);
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  function sleepUnref(ms: number): Promise<void> {
    if (closed || ms <= 0) return new Promise((resolve) => setImmediate(resolve));
    return new Promise((resolve) => {
      const done = () => {
        activeTimers.delete(timer);
        activeSleepResolvers.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      timer.unref();
      activeTimers.add(timer);
      activeSleepResolvers.add(done);
    });
  }

  async function waitForSearchPriority(): Promise<void> {
    while (!closed && searchPriorityWindowMs > 0) {
      const remaining = lastSearchAt + searchPriorityWindowMs - Date.now();
      if (remaining <= 0) return;
      await sleepUnref(remaining);
    }
  }

  async function ensureIndexedCache(): Promise<Map<string, string>> {
    if (indexedCache) return indexedCache;
    if (!cacheLoadPromise) {
      cacheLoadPromise = loadIndexedCacheFromStorage(
        storage,
        sessionFingerprints,
        needsRepairSessions,
      )
        .then((loaded) => {
          indexedCache = loaded;
          return loaded;
        })
        .finally(() => {
          cacheLoadPromise = undefined;
        });
    }
    return cacheLoadPromise;
  }

  function scheduleIncrementalMaintenance(): void {
    if (closed || indexing) return;
    incrementalWrites += 1;
    const mode: SessionSearchCheckpointMode | undefined =
      incrementalWrites % INCREMENTAL_TRUNCATE_CHECKPOINT_INTERVAL === 0
        ? 'truncate'
        : incrementalWrites % INCREMENTAL_PASSIVE_CHECKPOINT_INTERVAL === 0
          ? 'passive'
          : undefined;
    if (!mode) return;
    void track(
      Promise.resolve()
        .then(() => (!closed && !indexing ? storage.checkpoint?.(mode) : undefined))
        .catch((error) => {
          if (!closed) {
            log?.debug(
              { mode, error: error instanceof Error ? error.message : String(error) },
              'pier.search.incremental_checkpoint_failed',
            );
          }
        }),
    );
  }

  async function upsertExtracted(
    sessionId: string,
    updatedAt: string,
    rows: readonly SearchableMessageRow[],
    isWindowed: boolean,
    expectedIndexVersion?: number,
  ): Promise<boolean> {
    const coverage: SessionSearchCoverage = isWindowed ? 'tail' : 'full';
    const fingerprint = computeSearchContentFingerprint(rows);
    const needsRepair = needsRepairSessions.has(sessionId);
    if (
      !needsRepair &&
      !isWindowed &&
      updatedAt &&
      indexedCache?.get(sessionId) === updatedAt &&
      sessionFingerprints.get(sessionId) === fingerprint
    ) {
      return false;
    }
    const upsertOpts = {
      ...(isWindowed ? { preserveHeadUserCount: SESSION_SEARCH_HEAD_USER_MESSAGES } : {}),
      coverage,
      ...(expectedIndexVersion !== undefined ? { expectedIndexVersion } : {}),
    };
    const outcome: SessionSearchUpsertOutcome = storage.upsertSessionWithOutcome
      ? await storage.upsertSessionWithOutcome(sessionId, updatedAt, rows, upsertOpts)
      : (await storage.upsertSession(sessionId, updatedAt, rows, upsertOpts))
        ? 'applied'
        : 'noop';
    if (outcome === 'applied') {
      needsRepairSessions.delete(sessionId);
      if (indexedCache) indexedCache.set(sessionId, updatedAt);
      if (!isWindowed) sessionFingerprints.set(sessionId, fingerprint);
      else sessionFingerprints.delete(sessionId);
      scheduleIncrementalMaintenance();
      return true;
    }
    if (outcome === 'rejected') {
      // Never poison local caches with a rejected snapshot; invalidate so the next read retries
      // against the latest persisted `index_version` (R2-P1).
      sessionFingerprints.delete(sessionId);
      indexedCache?.delete(sessionId);
      return false;
    }
    if (!isWindowed && updatedAt && indexedCache?.get(sessionId) === updatedAt) {
      sessionFingerprints.set(sessionId, fingerprint);
    }
    return false;
  }

  async function runSingleReadPass(
    sessionId: string,
    req: PendingSessionRead,
  ): Promise<SessionIndexOutcome> {
    if (closed || !sessionId || isRemoteSessionId(sessionId)) return 'skipped';
    try {
      const cache = await ensureIndexedCache();
      if (closed) return 'skipped';
      if (
        !req.forceCheck &&
        !needsRepairSessions.has(sessionId) &&
        isIndexedTimestampCurrent(cache.get(sessionId), req.expectedUpdatedAt)
      ) {
        return 'skipped';
      }
      await waitForSearchPriority();
      if (closed) return 'skipped';
      const readEpoch = perSession.getEpoch(sessionId);
      const persistedMeta = await storage.getIndexedSessionMeta?.(sessionId);
      const expectedIndexVersion = persistedMeta?.indexVersion ?? 0;
      const bypassCache = Boolean(req.bypassCache || needsRepairSessions.has(sessionId));
      const detail = await service.readBoundedLocal(sessionId, {
        recentTurns: BACKFILL_RECENT_TURNS,
        toolBodies: 'on-demand',
        bypassCache,
        proseOnly: true,
      });
      if (closed) return 'skipped';
      const rows = extractSearchableMessages(detail);
      const isWindowed = Boolean(detail.history?.before);
      const updatedAt = detail.session.updatedAt || req.expectedUpdatedAt || '';
      return await perSession.withCommitLock(sessionId, async () => {
        if (closed || perSession.getEpoch(sessionId) !== readEpoch) return 'skipped' as const;
        const changed = await upsertExtracted(
          sessionId,
          updatedAt,
          rows,
          isWindowed,
          expectedIndexVersion,
        );
        if (changed) perSession.bumpEpoch(sessionId);
        return changed ? ('indexed' as const) : ('skipped' as const);
      });
    } catch (error) {
      if (!closed) {
        log?.debug(
          { sessionId, error: error instanceof Error ? error.message : String(error) },
          'pier.search.index_session_skipped',
        );
      }
      return 'failed';
    }
  }

  function indexFullLocalSession(
    sessionId: string,
    expectedUpdatedAt?: string,
    opts?: { forceCheck?: boolean; bypassCache?: boolean },
  ): Promise<SessionIndexOutcome> {
    if (closed || !sessionId || isRemoteSessionId(sessionId)) return Promise.resolve('skipped');
    return perSession.scheduleRead(
      sessionId,
      {
        expectedUpdatedAt,
        forceCheck: Boolean(opts?.forceCheck),
        bypassCache: Boolean(opts?.bypassCache),
      },
      runSingleReadPass,
      track,
      () => closed,
    );
  }

  function notifySessionActivity(sessionId: string): void {
    const id = sessionId.trim();
    if (closed || !id || isRemoteSessionId(id)) return;
    activityDebouncer.schedule(id, activityDebouncer.isRunning(id) ? 'running' : 'standard');
  }

  function observeDetail(detail: Detail): void {
    if (closed || !detail?.session?.id) return;
    const sessionId = detail.session.id;
    const activityState = detail.session.activity?.state;
    if (isWorkingSearchState(activityState)) activityDebouncer.markRunning(sessionId);
    else if (isTerminalSearchState(activityState)) activityDebouncer.clearRunning(sessionId);
    const isWindowed = Boolean(detail.history?.before);
    const local = isLocalSession(detail.session);
    const updatedAt = detail.session.updatedAt || '';

    if (isWindowed && !local) return;

    // Extract lightweight prose rows synchronously so queued async commit locks
    // never retain multi-megabyte `Detail` / tool-body graphs on the heap.
    const rows = extractSearchableMessages(detail);

    if (isWindowed && local) {
      void track(
        perSession.withCommitLock(sessionId, async () => {
          try {
            const cache = await ensureIndexedCache();
            if (closed) return;
            if (
              isIndexedTimestampCurrent(cache.get(sessionId), updatedAt) &&
              !needsRepairSessions.has(sessionId)
            ) {
              return;
            }
            const hadCached = cache.has(sessionId);
            if (!hadCached && rows.length > 0) {
              const changed = await storage.upsertSession(sessionId, '', rows, {
                preserveHeadUserCount: SESSION_SEARCH_HEAD_USER_MESSAGES,
                coverage: 'tail',
              });
              if (changed) {
                cache.set(sessionId, '');
                perSession.bumpEpoch(sessionId);
              }
            }
            if (!closed && (!hadCached || (updatedAt && cache.get(sessionId) !== updatedAt))) {
              notifySessionActivity(sessionId);
            }
          } catch {
            /* Best-effort opportunistic indexing */
          }
        }),
      );
      return;
    }

    void track(
      perSession.withCommitLock(sessionId, async () => {
        try {
          if (closed) return;
          await ensureIndexedCache();
          if (!closed && (await upsertExtracted(sessionId, updatedAt, rows, false))) {
            perSession.bumpEpoch(sessionId);
          }
        } catch {
          /* Best-effort opportunistic indexing */
        }
      }),
    );
  }

  async function backfillOnce(): Promise<SessionSearchBackfillStats> {
    if (closed) return { indexed: 0, skipped: 0, failed: 0 };
    if (activeBackfill) return activeBackfill;
    const run = (async (): Promise<SessionSearchBackfillStats> => {
      indexing = true;
      let indexed = 0;
      let deleted = 0;
      let skipped = 0;
      let failed = 0;
      try {
        const [cache, list] = await Promise.all([ensureIndexedCache(), directory.read()]);
        if (closed) return { indexed, skipped, failed };
        const locals = list.sessions
          .filter(isLocalSession)
          .sort((a, b) => sortSessionTimestamp(b.updatedAt) - sortSessionTimestamp(a.updatedAt));
        for (const session of locals) {
          if (isWorkingSearchState(session.activity?.state)) {
            activityDebouncer.markRunning(session.id);
          }
        }

        const hasLocalBlockingIssue = list.issues.some(
          (issue) =>
            !issue.deviceId && normalizeSourceIssueSeverity(issue.code, issue.severity) === 'error',
        );
        if (!hasLocalBlockingIssue && list.catalog?.refreshState !== 'stale') {
          const currentLocalIds = new Set(locals.map((s) => s.id));
          for (const indexedId of [...cache.keys()]) {
            if (closed) break;
            if (isRemoteSessionId(indexedId) || currentLocalIds.has(indexedId)) continue;
            await perSession.withCommitLock(indexedId, async () => {
              await storage.deleteSession(indexedId);
              cache.delete(indexedId);
              sessionFingerprints.delete(indexedId);
              needsRepairSessions.delete(indexedId);
              perSession.bumpEpoch(indexedId);
            });
            deleted += 1;
          }
        }

        for (const session of locals) {
          if (closed) break;
          if (
            !needsRepairSessions.has(session.id) &&
            isIndexedTimestampCurrent(cache.get(session.id), session.updatedAt)
          ) {
            skipped += 1;
            continue;
          }
          const outcome = await indexFullLocalSession(session.id, session.updatedAt, {
            bypassCache: true,
          });
          if (outcome === 'indexed') {
            indexed += 1;
            if (indexed % BACKFILL_PASSIVE_CHECKPOINT_INTERVAL === 0 && !closed) {
              await storage.checkpoint?.('passive');
            }
          } else if (outcome === 'skipped') {
            skipped += 1;
          } else {
            failed += 1;
          }
          if (!closed) await sleepUnref(yieldMs);
        }
        return { indexed, skipped, failed };
      } catch (error) {
        if (!closed) {
          log?.warn(
            { error: error instanceof Error ? error.message : String(error) },
            'pier.search.backfill_failed',
          );
        }
        return { indexed, skipped, failed };
      } finally {
        if ((indexed > 0 || deleted > 0) && !closed) {
          try {
            await storage.checkpoint?.('truncate');
          } catch (error) {
            if (!closed) {
              log?.debug(
                { error: error instanceof Error ? error.message : String(error) },
                'pier.search.checkpoint_failed',
              );
            }
          }
        }
        indexing = false;
        activeBackfill = undefined;
      }
    })();
    activeBackfill = track(run);
    return activeBackfill;
  }

  function start(): void {
    if (started || closed) return;
    started = true;
    unsubscribeEvents = events.subscribe(({ event }) => {
      if (closed) return;
      const sid = event.sessionId?.trim();
      if (!sid || isRemoteSessionId(sid)) return;
      const decision = classifySearchEvent(
        event,
        activityDebouncer.isRunning(sid),
        activityDebouncer.hasRunningTimer(sid),
      );
      if (decision.action === 'removed') {
        activityDebouncer.clearRunning(sid);
        activityDebouncer.cancel(sid);
      } else if (decision.action === 'mark_running') {
        activityDebouncer.markRunning(sid);
      } else if (decision.action === 'schedule') {
        if (decision.clearRunning) activityDebouncer.clearRunning(sid);
        if (decision.markRunning) activityDebouncer.markRunning(sid);
        activityDebouncer.schedule(sid, decision.kind);
      }
    });
    if (initialDelayMs !== null) {
      startTimer = setTimeout(
        () => {
          startTimer = undefined;
          if (!closed) void backfillOnce();
        },
        Math.max(0, initialDelayMs),
      );
      startTimer.unref();
    }
  }

  async function getStatus(
    visibleSessionIds: ReadonlySet<string>,
  ): Promise<SessionContentIndexStatus> {
    const indexedSessions = closed ? 0 : await storage.countIndexedSessions(visibleSessionIds);
    return { indexedSessions, totalSessions: visibleSessionIds.size, indexing };
  }

  async function getRevision(): Promise<string> {
    return closed ? 'closed' : storage.getRevision();
  }

  async function search(input: {
    query: string;
    visibleSessions: ReadonlyMap<string, Session>;
    limit: number;
  }): Promise<{
    contentMatches: SessionContentMatch[];
    contentIndex: SessionContentIndexStatus;
    revision: string;
  }> {
    if (input.query.trim()) lastSearchAt = Date.now();
    const visibleIds = new Set(input.visibleSessions.keys());
    const [result, contentIndex] = await Promise.all([
      closed
        ? Promise.resolve({ hits: [], revision: 'closed' })
        : storage.search({ query: input.query, visibleSessionIds: visibleIds, limit: input.limit }),
      getStatus(visibleIds),
    ]);
    return {
      contentMatches: projectSessionContentMatches(input.query, result.hits, input.visibleSessions),
      contentIndex,
      revision: result.revision,
    };
  }

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    if (startTimer) clearTimeout(startTimer);
    startTimer = undefined;
    activityDebouncer.clear();
    for (const timer of activeTimers) clearTimeout(timer);
    activeTimers.clear();
    for (const resolve of activeSleepResolvers) resolve();
    activeSleepResolvers.clear();
    unsubscribeEvents?.();
    unsubscribeEvents = undefined;
    if (inFlightOps.size > 0) await Promise.allSettled([...inFlightOps]);
    indexedCache?.clear();
    sessionFingerprints.clear();
    perSession.clear();
    needsRepairSessions.clear();
    if (ownsStorage) await storage.close();
  }

  return {
    start,
    observeDetail,
    notifySessionActivity,
    backfillOnce,
    getStatus,
    getRevision,
    search,
    close,
  };
}

export function createServerSessionSearch(input: {
  stateDir: string;
  override?: SessionSearchStorage;
  hubSearch?: SessionSearchStorage;
  service: PierService;
  directory: SessionDirectory;
  events: EventStorage;
  initialDelayMs?: number | null;
  log?: SessionSearchCoordinatorOptions['log'];
}): SessionSearchCoordinator {
  const storage = input.override ?? input.hubSearch ?? new SqliteSessionSearchIndex(input.stateDir);
  return createSessionSearchCoordinator({
    storage,
    ownsStorage: !input.override && !input.hubSearch,
    service: input.service,
    directory: input.directory,
    events: input.events,
    initialDelayMs: input.initialDelayMs,
    log: input.log,
  });
}
