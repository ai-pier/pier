import type {
  Detail,
  Session,
  SessionContentIndexStatus,
  SessionContentMatch,
} from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import type { SessionDirectory } from '../session-directory.ts';
import type { EventStorage } from './event-types.ts';
import {
  buildSnippetAndRanges,
  extractSearchableMessages,
  parseSearchTerms,
} from './session-search-text.ts';
import { SqliteSessionSearchIndex } from './session-search-index.ts';
import type { SessionSearchStorage } from './session-search-types.ts';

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
  /** Per-session debounce window for incremental re-indexing on activity events. */
  debounceMs?: number;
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
const DEFAULT_DEBOUNCE_MS = 400;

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

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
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
    log,
  } = options;

  let started = false;
  let closed = false;
  let indexing = false;
  let startTimer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribeEvents: (() => void) | undefined;
  let activeBackfill: Promise<SessionSearchBackfillStats> | undefined;
  const pendingDebounces = new Map<string, ReturnType<typeof setTimeout>>();
  const inFlightOps = new Set<Promise<unknown>>();

  function track<T>(promise: Promise<T>): Promise<T> {
    inFlightOps.add(promise);
    const cleanup = () => {
      inFlightOps.delete(promise);
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  async function indexFullLocalSession(
    sessionId: string,
    expectedUpdatedAt?: string,
  ): Promise<'indexed' | 'skipped' | 'failed'> {
    if (closed || !sessionId || isRemoteSessionId(sessionId)) return 'skipped';
    try {
      if (expectedUpdatedAt) {
        const indexedAt = await storage.getIndexedUpdatedAt(sessionId);
        if (indexedAt === expectedUpdatedAt) return 'skipped';
      }
      if (closed) return 'skipped';
      const detail = await service.read(sessionId, { toolBodies: 'on-demand' });
      if (closed) return 'skipped';
      const updatedAt = detail.session.updatedAt || expectedUpdatedAt || '';
      const indexedAt = await storage.getIndexedUpdatedAt(sessionId);
      if (updatedAt && indexedAt === updatedAt) return 'skipped';
      const rows = extractSearchableMessages(detail);
      const changed = await storage.upsertSession(sessionId, updatedAt, rows);
      return changed ? 'indexed' : 'skipped';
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
      void track(indexFullLocalSession(id));
    }, debounceMs);
    timer.unref();
    pendingDebounces.set(id, timer);
  }

  function observeDetail(detail: Detail): void {
    if (closed || !detail?.session?.id) return;
    const sessionId = detail.session.id;
    const isWindowed = Boolean(detail.history?.before);
    const local = isLocalSession(detail.session);
    const rows = extractSearchableMessages(detail);

    if (isWindowed && local) {
      // Never downgrade an already indexed local session with a windowed tail;
      // seed immediately only when absent, and schedule full local indexing.
      void track(
        (async () => {
          try {
            const existing = await storage.getIndexedUpdatedAt(sessionId);
            if (closed) return;
            if (existing === undefined && rows.length > 0) {
              await storage.upsertSession(sessionId, '', rows);
            }
          } catch {
            /* Best-effort opportunistic indexing */
          }
          if (!closed) notifySessionActivity(sessionId);
        })(),
      );
      return;
    }

    const updatedAt = detail.session.updatedAt || '';
    void track(
      (async () => {
        try {
          if (closed) return;
          const existing = await storage.getIndexedUpdatedAt(sessionId);
          if (closed) return;
          if (updatedAt && existing === updatedAt) return;
          await storage.upsertSession(sessionId, updatedAt, rows);
        } catch {
          /* Best-effort opportunistic indexing */
        }
      })(),
    );
  }

  async function backfillOnce(): Promise<SessionSearchBackfillStats> {
    if (closed) return { indexed: 0, skipped: 0, failed: 0 };
    if (activeBackfill) return activeBackfill;
    const run = (async (): Promise<SessionSearchBackfillStats> => {
      indexing = true;
      let indexed = 0;
      let skipped = 0;
      let failed = 0;
      try {
        const list = await directory.read();
        if (closed) return { indexed, skipped, failed };
        const locals = list.sessions
          .filter(isLocalSession)
          .sort((a, b) => sortTimestamp(b.updatedAt) - sortTimestamp(a.updatedAt));

        for (const session of locals) {
          if (closed) break;
          const outcome = await indexFullLocalSession(session.id, session.updatedAt);
          if (outcome === 'indexed') indexed += 1;
          else if (outcome === 'skipped') skipped += 1;
          else failed += 1;
          if (!closed) await yieldEventLoop();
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
        event.type === 'item.completed' ||
        event.type === 'message.added' ||
        event.type === 'message.completed' ||
        event.type === 'message.updated' ||
        event.type === 'transcript.changed'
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
    for (const timer of pendingDebounces.values()) {
      clearTimeout(timer);
    }
    pendingDebounces.clear();
    unsubscribeEvents?.();
    unsubscribeEvents = undefined;
    if (inFlightOps.size > 0) {
      await Promise.allSettled([...inFlightOps]);
    }
    if (ownsStorage) {
      await storage.close();
    }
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
