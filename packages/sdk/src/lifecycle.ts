import type { QueryClient, QueryKey } from '@tanstack/query-core';
import { conversationLimits } from '@ai-pier/core/agent-view';
import type {
  Detail,
  DetailReadOptions,
  PierObservation,
  HistoryPage,
  HistoryRequest,
  LiveConversation,
  Operation,
  SessionList,
  ToolBody,
  ToolBodyRef,
} from '@ai-pier/core';
import type { Conversation, ConversationRead, PierSubscriptionOptions } from './index.ts';
import { patchCatalogActivity } from './catalog-activity-patch.ts';
import { CatalogDirtyTracker, readCatalogRevision } from './catalog-dirty.ts';

export { createPierHistoryView, type PierHistorySnapshot } from './history-view.ts';

type ReadOptions = { signal?: AbortSignal };
type ReadResource =
  | 'catalog'
  | 'detail'
  | 'history'
  | 'tool-body'
  | 'live'
  | 'conversation'
  | 'operation';

export interface PierLifecycleSource<Snapshot = Detail, Catalog = SessionList> {
  list?(options: ReadOptions): Promise<Catalog>;
  read(id: string, options: ReadOptions & DetailReadOptions): Promise<Snapshot>;
  readHistory?(id: string, options: ReadOptions & HistoryRequest): Promise<HistoryPage>;
  readToolBody?(id: string, ref: ToolBodyRef, options: ReadOptions): Promise<ToolBody>;
  readLive?(id: string, options: ReadOptions): Promise<LiveConversation>;
  operation?(id: string, options: ReadOptions): Promise<Operation>;
  readConversation?(
    id: string,
    options: ReadOptions & { turns: number; ifRevision?: string },
  ): Promise<ConversationRead>;
  subscribe?(
    listener: (event: PierObservation) => void,
    options: PierSubscriptionOptions,
  ): () => void;
}

export type PierConnection =
  | { state: 'connecting' }
  | { state: 'connected'; cursor: number; reset: boolean }
  | { state: 'reconnecting' | 'closed'; status?: number };

export interface PierReadOutcome {
  resource: ReadResource;
  sessionId?: string;
  durationMs: number;
  outcome: 'updated' | 'unchanged' | 'error' | 'aborted';
  status?: number;
}

type ObservationHook<T> = (value: T) => void | Promise<void>;
type HookName = 'onRead' | 'onConnection' | 'onObservation' | 'refreshTransient';

export interface PierLifecycleOptions {
  /** A non-secret namespace unique to the source and authorization context within the query client. */
  scope: string;
  /** Coalesce bursts of native activity before refreshing snapshots. Default 50 ms. */
  batchMs?: number;
  /**
   * Coalesce bursts of directory-level catalog invalidations (`onCatalog` / `session.updated`)
   * before refetching the full session list. Defaults to `1200` ms when `batchMs` is omitted,
   * or `batchMs` when `batchMs` is explicitly configured.
   */
  catalogBatchMs?: number;
  onRead?: ObservationHook<PierReadOutcome>;
  onHookError?: (hook: HookName) => void;
}

export interface PierWatchOptions {
  /** Supply a shared subscription while keeping reads and cache alignment on the original client. */
  subscribe?: PierLifecycleSource['subscribe'];
  session?: string;
  after?: number;
  onConnection?: ObservationHook<PierConnection>;
  onMaintenance?: PierSubscriptionOptions['onMaintenance'];
  onObservation?: ObservationHook<PierObservation>;
  /** Keep notifications observable while choosing which cursorless hints trigger an immediate read. */
  refreshTransient?: (event: PierObservation) => boolean;
}

export function pierQueryKeys(scope: string) {
  if (!scope.trim()) throw new TypeError('A pier cache scope is required');
  const root = ['pier', scope] as const;
  const sessions = [...root, 'session'] as const;
  const session = (id: string) => [...sessions, id] as const;
  const conversations = (id: string) => [...session(id), 'conversation'] as const;
  return {
    root,
    sessions,
    session,
    catalog: [...root, 'catalog'] as const,
    detail: (id: string, recentTurns?: number, toolBodies?: 'on-demand') => {
      const key = [...session(id), 'detail'] as const;
      if (toolBodies) return [...key, recentTurns ?? null, toolBodies] as const;
      return recentTurns === undefined ? key : ([...key, recentTurns] as const);
    },
    history: (id: string, { before, turns, toolBodies }: HistoryRequest) =>
      [...session(id), 'history', turns, before, toolBodies] as const,
    toolBody: (id: string, { turnId, itemId, revision }: ToolBodyRef) =>
      [...session(id), 'tool-body', turnId, itemId, revision] as const,
    live: (id: string) => [...session(id), 'live'] as const,
    operation: (id: string, requestId: string) => [...session(id), 'operation', requestId] as const,
    conversations,
    conversation: (id: string, turns: number) => [...conversations(id), turns] as const,
  };
}

function containsInput(snapshot: unknown, turnId: string, inputId: string) {
  if (
    !snapshot ||
    typeof snapshot !== 'object' ||
    !('messages' in snapshot) ||
    !Array.isArray(snapshot.messages)
  )
    return false;
  return snapshot.messages.some(
    (message: unknown) =>
      message !== null &&
      typeof message === 'object' &&
      'role' in message &&
      message.role === 'user' &&
      'turnId' in message &&
      message.turnId === turnId &&
      'sourceMessageId' in message &&
      message.sourceMessageId === inputId,
  );
}

function httpStatus(error: unknown) {
  return error && typeof error === 'object' && 'status' in error && typeof error.status === 'number'
    ? error.status
    : undefined;
}

export function isPierAccessDenied(error: unknown) {
  const status = httpStatus(error);
  return status === 401 || status === 403 || status === 404;
}

/** Hide a previously cached snapshot after the source denies access to it. */
export function visiblePierData<T>(data: T | undefined, error: unknown): T | undefined {
  return isPierAccessDenied(error) ? undefined : data;
}

export function createPierLifecycle<Snapshot, Catalog>(
  source: PierLifecycleSource<Snapshot, Catalog>,
  cache: QueryClient,
  options: PierLifecycleOptions,
) {
  const keys = pierQueryKeys(options.scope);
  const batchMs = options.batchMs ?? 50;
  const catalogBatchMs =
    options.catalogBatchMs ?? (options.batchMs !== undefined ? options.batchMs : 1200);
  if (
    !Number.isFinite(batchMs) ||
    batchMs < 0 ||
    batchMs > 2_147_483_647 ||
    !Number.isFinite(catalogBatchMs) ||
    catalogBatchMs < 0 ||
    catalogBatchMs > 2_147_483_647
  )
    throw new TypeError('Invalid pier refresh interval');

  function hookFailed(name: HookName) {
    try {
      if (options.onHookError) return options.onHookError(name);
    } catch {
      // Reporting must remain independent of the cache and transport.
    }
    console.error('AI Pier lifecycle hook failed', name);
  }

  function notify<T>(name: HookName, hook: ObservationHook<T> | undefined, value: T) {
    if (!hook) return;
    try {
      void Promise.resolve(hook(value)).catch(() => hookFailed(name));
    } catch {
      hookFailed(name);
    }
  }

  function readQuery<T>(
    queryKey: QueryKey,
    resource: ReadResource,
    sessionId: string | undefined,
    read: (signal: AbortSignal) => Promise<{ data: T; unchanged?: boolean }>,
  ) {
    return {
      queryKey,
      retry: false as const,
      queryFn: async ({ signal }: { signal: AbortSignal }): Promise<T> => {
        const start = performance.now();
        const report = (outcome: PierReadOutcome['outcome'], status?: number) =>
          notify('onRead', options.onRead, {
            resource,
            sessionId,
            durationMs: performance.now() - start,
            outcome,
            status,
          });
        try {
          const { data, unchanged } = await read(signal);
          signal.throwIfAborted();
          report(unchanged ? 'unchanged' : 'updated');
          return data;
        } catch (error) {
          report(signal.aborted ? 'aborted' : 'error', httpStatus(error));
          throw error;
        }
      },
    };
  }

  let catalogFetchToken = 0;
  let completedCatalogStartToken = 0;

  function catalogOptions() {
    const list = source.list?.bind(source);
    if (!list) throw new Error('This pier source has no catalog');
    return readQuery(keys.catalog, 'catalog', undefined, async (signal) => {
      const startedToken = ++catalogFetchToken;
      const data = await list({ signal });
      completedCatalogStartToken = Math.max(completedCatalogStartToken, startedToken);
      return { data };
    });
  }

  function detailOptions(id: string, options?: number | DetailReadOptions) {
    const selection = typeof options === 'number' ? { recentTurns: options } : options;
    return readQuery(
      keys.detail(id, selection?.recentTurns, selection?.toolBodies),
      'detail',
      id,
      async (signal) => ({
        data: await source.read(id, { signal, ...selection }),
      }),
    );
  }
  function historyOptions(id: string, options: HistoryRequest) {
    const read = source.readHistory?.bind(source);
    if (!read) throw new Error('This pier source has no history reader');
    return readQuery(keys.history(id, options), 'history', id, async (signal) => ({
      data: await read(id, { ...options, signal }),
    }));
  }
  function toolBodyOptions(id: string, reference: ToolBodyRef) {
    const read = source.readToolBody?.bind(source);
    if (!read) throw new Error('This pier source has no tool detail reader');
    return {
      ...readQuery(keys.toolBody(id, reference), 'tool-body', id, async (signal) => ({
        data: await read(id, reference, { signal }),
      })),
      staleTime: 15000,
    };
  }
  function liveOptions(id: string) {
    const read = source.readLive?.bind(source);
    if (!read) throw new Error('This pier source has no live conversation reader');
    return readQuery(keys.live(id), 'live', id, async (signal) => ({
      data: await read(id, { signal }),
    }));
  }

  function operationOptions(id: string, requestId: string) {
    const read = source.operation?.bind(source);
    if (!read) throw new Error('This pier source has no operation reader');
    return readQuery(keys.operation(id, requestId), 'operation', id, async (signal) => {
      const operation = await read(requestId, { signal });
      if (operation.sessionId !== id || operation.requestId !== requestId)
        throw new Error('投递记录不属于当前会话。');
      return { data: operation };
    });
  }

  function conversationOptions(id: string, turns: number = conversationLimits.defaultTurns) {
    const read = source.readConversation?.bind(source);
    if (!read) throw new Error('This pier source has no compact conversation reader');
    const key = keys.conversation(id, turns);
    return readQuery(key, 'conversation', id, async (signal) => {
      const cached = cache.getQueryState<{ revision: string; conversation: Conversation }>(key);
      const previous = visiblePierData(cached?.data, cached?.error);
      const result = await read(id, { turns, signal, ifRevision: previous?.revision });
      if (result.changed) {
        return { data: { revision: result.revision, conversation: result.conversation } };
      }
      if (!previous || previous.revision !== result.revision)
        throw new Error('The pier source returned an unmatched conversation revision');
      return { data: previous, unchanged: true };
    });
  }

  function watch(settings: PierWatchOptions = {}) {
    const subscribe = settings.subscribe ?? source.subscribe?.bind(source);
    if (!subscribe) throw new Error('This pier source has no event subscription');
    const { session, after, onConnection, onObservation, refreshTransient } = settings;
    const sessions = new Set<string>();
    const liveSessions = new Set<string>();
    const catalogDirty = new CatalogDirtyTracker();
    let catalog = false;
    let catalogImmediate = false;
    let all = false;
    let disposed = false;
    const refreshing = new Set<string>();
    const dirty = new Map<string, QueryKey>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let catalogTimer: ReturnType<typeof setTimeout> | undefined;

    async function refresh(queryKey: QueryKey) {
      // A request already in flight may have read the pre-event state. Join it, then invalidate
      // once. Cancelling that read on every event can starve a continuously active conversation.
      await cache.refetchQueries({ queryKey, fetchStatus: 'fetching' }, { cancelRefetch: false });
      if (!disposed) await cache.invalidateQueries({ queryKey }, { cancelRefetch: false });
    }

    async function refreshIndependently(id: string, queryKey: QueryKey) {
      if (refreshing.has(id)) return;
      refreshing.add(id);
      dirty.delete(id);
      try {
        await refresh(queryKey);
      } finally {
        refreshing.delete(id);
        if (!disposed && dirty.has(id)) schedule();
      }
    }

    function drainCatalog() {
      catalogTimer = undefined;
      if (!catalog) return;
      const satisfied =
        !catalogImmediate &&
        catalogDirty.isSatisfiedBy(cache.getQueryData(keys.catalog), completedCatalogStartToken);
      catalog = false;
      catalogImmediate = false;
      catalogDirty.clear();
      if (satisfied) return;
      dirty.set('catalog', keys.catalog);
      if (!refreshing.has('catalog')) {
        void refreshIndependently('catalog', keys.catalog).catch(() => {});
      }
    }

    function scheduleCatalog() {
      if (disposed || catalogImmediate) return;
      if (catalogTimer === undefined) {
        catalogTimer = setTimeout(drainCatalog, catalogBatchMs);
      }
    }

    function drain() {
      timer = undefined;
      if (catalogImmediate && catalog) {
        clearTimeout(catalogTimer);
        catalogTimer = undefined;
        dirty.set('catalog', keys.catalog);
        catalog = false;
        catalogImmediate = false;
        catalogDirty.clear();
      }
      if (all) dirty.set('sessions', keys.sessions);
      else for (const id of sessions) dirty.set('session:' + id, keys.session(id));
      for (const id of liveSessions) {
        dirty.set('live:' + id, keys.live(id));
        if (
          !all &&
          !sessions.has(id) &&
          cache.getQueryCache().find({ queryKey: keys.conversations(id), type: 'active' })
        )
          dirty.set('conversation:' + id, keys.conversations(id));
      }
      all = false;
      sessions.clear();
      liveSessions.clear();
      for (const [id, key] of dirty) {
        if (!refreshing.has(id)) void refreshIndependently(id, key).catch(() => {});
      }
    }

    function schedule() {
      if (!disposed && timer === undefined) timer = setTimeout(drain, batchMs);
    }

    let stopPendingCatalogCheck: (() => void) | undefined;

    function cancelPendingCatalogCheck() {
      stopPendingCatalogCheck?.();
      stopPendingCatalogCheck = undefined;
    }

    function resyncCatalog() {
      if (!source.list) return;
      catalog = true;
      catalogImmediate = true;
      clearTimeout(catalogTimer);
      catalogTimer = undefined;
      schedule();
    }

    function resyncSessions() {
      if (session) sessions.add(session);
      else all = true;
      schedule();
    }

    function resync() {
      cancelPendingCatalogCheck();
      resyncCatalog();
      resyncSessions();
    }

    let hasConnected = false;

    notify('onConnection', onConnection, { state: 'connecting' });
    const stop = subscribe(
      (event) => {
        if (disposed || (session && event.sessionId !== session)) return;
        notify('onObservation', onObservation, event);
        const sessionChanged = event.type.startsWith('session.');
        const transientDelta = event.type === 'message.delta' || event.type === 'message.progress';
        if (transientDelta && event.cursor === undefined && refreshTransient) {
          try {
            if (!refreshTransient(event)) return;
          } catch {
            hookFailed('refreshTransient');
          }
        }
        let markCatalog = false;
        if (source.list && sessionChanged && event.type !== 'session.capabilities') {
          // Activity transitions are high-frequency and carry the full activity
          // projection. Patch the cached catalog row in place instead of refetching
          // the whole directory; fall back to a full invalidation when the cache
          // shape cannot be patched (missing row, custom catalog shape, no payload).
          if (event.type === 'session.activity') {
            const current = cache.getQueryData<Catalog>(keys.catalog);
            const patched = patchCatalogActivity(current, event);
            if (patched === undefined) {
              catalogDirty.markUnversioned(catalogFetchToken);
              markCatalog = true;
            } else if (patched !== current) cache.setQueryData(keys.catalog, patched);
          } else if (event.type === 'session.discovered') {
            catalogDirty.markSessionDiscovered(event.sessionId);
            markCatalog = true;
          } else {
            // removed/updated change identity, title or directory membership.
            catalogDirty.markUnversioned(catalogFetchToken);
            markCatalog = true;
          }
        }
        if (markCatalog) {
          catalog = true;
          scheduleCatalog();
        }
        const id = event.sessionId;
        const liveQuery =
          event.type === 'message.delta' && source.readLive
            ? cache.getQueryCache().find({ queryKey: keys.live(id), exact: true })
            : undefined;
        // A mounted live query can wait for the initial detail to advertise its
        // version. Its first fetch then reads the latest projection for the turn.
        if (
          liveQuery?.isActive() ||
          (liveQuery?.getObserversCount() &&
            cache
              .getQueryCache()
              .findAll({ queryKey: keys.detail(id) })
              .some((query) => query.isActive() && query.state.status === 'pending'))
        ) {
          // A newly linked input invalidates history that predates it. Subsequent
          // text-only observations keep their independent, inexpensive live read.
          const { inputId, turnId } = event;
          if (
            inputId &&
            turnId &&
            cache
              .getQueryCache()
              .findAll({ queryKey: keys.detail(id), type: 'active' })
              .some((query) => !containsInput(query.state.data, turnId, inputId))
          )
            sessions.add(id);
          else liveSessions.add(id);
        } else {
          sessions.add(id);
        }
        schedule();
      },
      {
        session,
        after,
        onMaintenance: (notice) => {
          if (!disposed) settings.onMaintenance?.(notice);
        },
        onCatalog: (revision) => {
          if (disposed || !source.list) return;
          if (
            !catalogDirty.markCatalogRevision(
              revision,
              cache.getQueryData(keys.catalog),
              catalogFetchToken,
            )
          ) {
            return;
          }
          catalog = true;
          scheduleCatalog();
        },
        onReady: (cursor, reset, meta) => {
          if (disposed) return;
          const isInitialReady = !hasConnected && !reset;
          hasConnected = true;
          const readyCatalogRevision =
            typeof meta?.catalogRevision === 'number' && Number.isSafeInteger(meta.catalogRevision)
              ? meta.catalogRevision
              : undefined;
          const hasPendingCatalogDirt = catalog || catalogTimer !== undefined;

          if (
            !isInitialReady ||
            !source.list ||
            hasPendingCatalogDirt ||
            readyCatalogRevision === undefined
          ) {
            resync();
          } else {
            // Keep active session detail queries synced independently of catalog proof.
            resyncSessions();
            const catalogQuery = cache
              .getQueryCache()
              .find({ queryKey: keys.catalog, exact: true });
            if (catalogQuery && catalogQuery.state.fetchStatus === 'fetching') {
              // Wait for the in-flight catalog request to settle, then compare its
              // authoritative server revision against the SSE ready baseline.
              cancelPendingCatalogCheck();
              stopPendingCatalogCheck = cache.getQueryCache().subscribe((event) => {
                if (disposed || event.query !== catalogQuery) return;
                if (event.type === 'removed') {
                  cancelPendingCatalogCheck();
                  resyncCatalog();
                  return;
                }
                if (catalogQuery.state.fetchStatus === 'fetching') return;
                cancelPendingCatalogCheck();
                const settledRevision =
                  catalogQuery.state.status === 'success'
                    ? readCatalogRevision(catalogQuery.state.data)
                    : undefined;
                if (settledRevision === undefined || settledRevision < readyCatalogRevision) {
                  resyncCatalog();
                }
              });
            } else {
              const snapshotRevision =
                catalogQuery?.state.status === 'success'
                  ? readCatalogRevision(catalogQuery.state.data)
                  : undefined;
              if (snapshotRevision === undefined || snapshotRevision < readyCatalogRevision) {
                resyncCatalog();
              }
            }
          }
          notify('onConnection', onConnection, { state: 'connected', cursor, reset });
        },
        onError: (_message, closed, status) => {
          if (disposed) return;
          if (closed) resync();
          notify('onConnection', onConnection, {
            state: closed ? 'closed' : 'reconnecting',
            status,
          });
        },
      },
    );
    return () => {
      if (disposed) return;
      disposed = true;
      cancelPendingCatalogCheck();
      clearTimeout(timer);
      clearTimeout(catalogTimer);
      stop();
    };
  }

  return {
    keys,
    catalogOptions,
    detailOptions,
    historyOptions,
    toolBodyOptions,
    liveOptions,
    operationOptions,
    conversationOptions,
    watch,
  };
}
