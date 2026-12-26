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
  buildSnippetAndRanges,
  computeSearchContentFingerprint,
  extractSearchableMessages,
  parseSearchTerms,
  SESSION_SEARCH_HEAD_USER_MESSAGES,
} from './session-search-text.ts';
import { SqliteSessionSearchIndex } from './session-search-index.ts';
import type { SessionSearchCheckpointMode, SessionSearchStorage } from './session-search-types.ts';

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
  /** Per-session debounce window for incremental re-indexing on activity events (default 2000ms). */
  debounceMs?: number;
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
const DEFAULT_YIELD_MS = 50;
const DEFAULT_SEARCH_PRIORITY_WINDOW_MS = 2_000;
const BACKFILL_RECENT_TURNS = 200;
const BACKFILL_PASSIVE_CHECKPOINT_INTERVAL = 50;
const INCREMENTAL_PASSIVE_CHECKPOINT_INTERVAL = 50;
const INCREMENTAL_TRUNCATE_CHECKPOINT_INTERVAL = 200;

function isRemoteSessionId(sessionId: string): boolean {
  return sessionId.startsWith('device.');
}

function isLocalSession(session: Pick<Session, 'id' | 'device'>): boolean {
  return !session.device && !isRemoteSessionId(session.id);
}

function sortTimestamp(value: string | undefined): number {
  if (!value) return -Infinity;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? -Infinity : parsed;
}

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
  const pendingDebounces = new Map<string, ReturnType<typeof setTimeout>>();
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  const activeSleepResolvers = new Set<() => void>();
  const inFlightOps = new Set<Promise<unknown>>();
  const sessionLocks = new Map<string, Promise<void>>();
  const sessionEpochs = new Map<string, number>();
  const sessionFingerprints = new Map<string, string>();

  function withSessionLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = sessionLocks.get(sessionId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const cleanup = () => {
      if (sessionLocks.get(sessionId) === tail) sessionLocks.delete(sessionId);
    };
    const tail = run.then(cleanup, cleanup);
    sessionLocks.set(sessionId, tail);
    return run;
  }

  function track<T>(promise: Promise<T>): Promise<T> {
    inFlightOps.add(promise);
    const cleanup = () => {
      inFlightOps.delete(promise);
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  function sleepUnref(ms: number): Promise<void> {
    if (closed || ms <= 0) {
      return new Promise((resolve) => setImmediate(resolve));
    }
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
      cacheLoadPromise = storage
        .getAllIndexedUpdatedAt()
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
      (async () => {
        try {
          if (!closed && !indexing) {
            await storage.checkpoint?.(mode);
          }
        } catch (error) {
          if (!closed) {
            log?.debug(
              { mode, error: error instanceof Error ? error.message : String(error) },
              'pier.search.incremental_checkpoint_failed',
            );
          }
        }
      })(),
    );
  }

  async function upsertCached(
    sessionId: string,
    updatedAt: string,
    detail: Detail,
  ): Promise<boolean> {
    const rows = extractSearchableMessages(detail);
    const fingerprint = computeSearchContentFingerprint(rows);
    if (
      updatedAt &&
      indexedCache?.get(sessionId) === updatedAt &&
      sessionFingerprints.get(sessionId) === fingerprint
    ) {
      return false;
    }
    // Bounded backfill reads only the newest `BACKFILL_RECENT_TURNS` turns. When `detail.history?.before`
    // is present (truncated tail window), ask storage to preserve the earliest existing `user` prompts
    // already indexed for this session so sliding windows never evict opening goals.
    const upsertOptions = detail.history?.before
      ? { preserveHeadUserCount: SESSION_SEARCH_HEAD_USER_MESSAGES }
      : undefined;
    const changed = await storage.upsertSession(sessionId, updatedAt, rows, upsertOptions);
    if (changed) {
      if (indexedCache) indexedCache.set(sessionId, updatedAt);
      sessionFingerprints.set(sessionId, fingerprint);
      scheduleIncrementalMaintenance();
    } else if (updatedAt && indexedCache?.get(sessionId) === updatedAt) {
      sessionFingerprints.set(sessionId, fingerprint);
    }
    return changed;
  }

  async function indexFullLocalSession(
    sessionId: string,
    expectedUpdatedAt?: string,
    opts?: { forceCheck?: boolean },
  ): Promise<'indexed' | 'skipped' | 'failed'> {
    if (closed || !sessionId || isRemoteSessionId(sessionId)) return 'skipped';
    try {
      const cache = await ensureIndexedCache();
      if (closed) return 'skipped';
      if (!opts?.forceCheck && expectedUpdatedAt && cache.get(sessionId) === expectedUpdatedAt) {
        return 'skipped';
      }
      await waitForSearchPriority();
      if (closed) return 'skipped';
      const readEpoch = sessionEpochs.get(sessionId) ?? 0;
      // Bounded local-only read caps heap/RSS during cold backfill while covering 400 recent messages.
      const detail = await service.readBoundedLocal(sessionId, {
        recentTurns: BACKFILL_RECENT_TURNS,
        toolBodies: 'on-demand',
        bypassCache: true,
        proseOnly: true,
      });
      if (closed) return 'skipped';
      return await withSessionLock(sessionId, async () => {
        if (closed) return 'skipped' as const;
        // A newer foreground detail or activity index committed while this backfill read was paused.
        if ((sessionEpochs.get(sessionId) ?? 0) !== readEpoch) {
          return 'skipped' as const;
        }
        const updatedAt = detail.session.updatedAt || expectedUpdatedAt || '';
        const changed = await upsertCached(sessionId, updatedAt, detail);
        if (changed) {
          sessionEpochs.set(sessionId, (sessionEpochs.get(sessionId) ?? 0) + 1);
        }
        return changed ? ('indexed' as const) : ('skipped' as const);
      });
    } catch (error) {
      if (!closed) {
        log?.debug(
          {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          },
          'pier.search.index_session_skipped',
        );
      }
      return 'failed';
    }
  }

  function notifySessionActivity(sessionId: string): void {
    const id = sessionId.trim();
    if (closed || !id || isRemoteSessionId(id)) return;
    const prev = pendingDebounces.get(id);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      pendingDebounces.delete(id);
      if (closed) return;
      void track(indexFullLocalSession(id, undefined, { forceCheck: true }));
    }, debounceMs);
    timer.unref();
    pendingDebounces.set(id, timer);
  }

  function observeDetail(detail: Detail): void {
    if (closed || !detail?.session?.id) return;
    const sessionId = detail.session.id;
    const isWindowed = Boolean(detail.history?.before);
    const local = isLocalSession(detail.session);
    const updatedAt = detail.session.updatedAt || '';

    if (isWindowed && !local) {
      // Never lock a remote session's updatedAt with only a partial tail window.
      return;
    }

    if (isWindowed && local) {
      void track(
        withSessionLock(sessionId, async () => {
          try {
            const cache = await ensureIndexedCache();
            if (closed) return;
            if (updatedAt && cache.get(sessionId) === updatedAt) return;
            const hadCached = cache.has(sessionId);
            if (!hadCached) {
              const rows = extractSearchableMessages(detail);
              if (rows.length > 0) {
                const changed = await storage.upsertSession(sessionId, '', rows, {
                  preserveHeadUserCount: SESSION_SEARCH_HEAD_USER_MESSAGES,
                });
                if (changed) {
                  cache.set(sessionId, '');
                  sessionEpochs.set(sessionId, (sessionEpochs.get(sessionId) ?? 0) + 1);
                }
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
      withSessionLock(sessionId, async () => {
        try {
          if (closed) return;
          await ensureIndexedCache();
          if (closed) return;
          const changed = await upsertCached(sessionId, updatedAt, detail);
          if (changed) {
            sessionEpochs.set(sessionId, (sessionEpochs.get(sessionId) ?? 0) + 1);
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
          .sort((a, b) => sortTimestamp(b.updatedAt) - sortTimestamp(a.updatedAt));

        const hasLocalBlockingIssue = list.issues.some(
          (issue) =>
            !issue.deviceId && normalizeSourceIssueSeverity(issue.code, issue.severity) === 'error',
        );
        if (!hasLocalBlockingIssue && list.catalog?.refreshState !== 'stale') {
          const currentLocalIds = new Set(locals.map((s) => s.id));
          for (const indexedId of [...cache.keys()]) {
            if (closed) break;
            if (isRemoteSessionId(indexedId) || currentLocalIds.has(indexedId)) continue;
            await withSessionLock(indexedId, async () => {
              await storage.deleteSession(indexedId);
              cache.delete(indexedId);
              sessionFingerprints.delete(indexedId);
              sessionEpochs.set(indexedId, (sessionEpochs.get(indexedId) ?? 0) + 1);
            });
            deleted += 1;
          }
        }

        for (const session of locals) {
          if (closed) break;
          if (session.updatedAt && cache.get(session.id) === session.updatedAt) {
            skipped += 1;
            continue;
          }
          const outcome = await indexFullLocalSession(session.id, session.updatedAt);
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
      if (
        event.type === 'turn.completed' ||
        event.type === 'turn.failed' ||
        event.type === 'turn.interrupted' ||
        event.type === 'session.discovered' ||
        event.type === 'session.updated'
      ) {
        notifySessionActivity(sid);
      }
    });
    if (initialDelayMs !== null) {
      const delay = Math.max(0, initialDelayMs);
      startTimer = setTimeout(() => {
        startTimer = undefined;
        if (!closed) void backfillOnce();
      }, delay);
      startTimer.unref();
    }
  }

  async function getStatus(
    visibleSessionIds: ReadonlySet<string>,
  ): Promise<SessionContentIndexStatus> {
    const indexedSessions = closed ? 0 : await storage.countIndexedSessions(visibleSessionIds);
    return {
      indexedSessions,
      totalSessions: visibleSessionIds.size,
      indexing,
    };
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
    if (input.query.trim()) {
      lastSearchAt = Date.now();
    }
    const visibleIds = new Set(input.visibleSessions.keys());
    const [result, contentIndex] = await Promise.all([
      closed
        ? Promise.resolve({ hits: [], revision: 'closed' })
        : storage.search({
            query: input.query,
            visibleSessionIds: visibleIds,
            limit: input.limit,
          }),
      getStatus(visibleIds),
    ]);
    const { terms } = parseSearchTerms(input.query);
    const contentMatches: SessionContentMatch[] = [];
    for (const hit of result.hits) {
      const session = input.visibleSessions.get(hit.sessionId);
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
    return {
      contentMatches,
      contentIndex,
      revision: result.revision,
    };
  }

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    if (startTimer) {
      clearTimeout(startTimer);
      startTimer = undefined;
    }
    for (const timer of pendingDebounces.values()) clearTimeout(timer);
    pendingDebounces.clear();
    for (const timer of activeTimers) clearTimeout(timer);
    activeTimers.clear();
    for (const resolve of activeSleepResolvers) resolve();
    activeSleepResolvers.clear();
    unsubscribeEvents?.();
    unsubscribeEvents = undefined;
    if (inFlightOps.size > 0) await Promise.allSettled([...inFlightOps]);
    indexedCache?.clear();
    sessionFingerprints.clear();
    sessionEpochs.clear();
    sessionLocks.clear();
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
