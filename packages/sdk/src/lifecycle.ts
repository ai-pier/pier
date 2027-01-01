import type { QueryClient, QueryKey } from '@tanstack/query-core';
import { conversationLimits } from '@ai-pier/core/agent-view';
import type {
  Detail,
  DetailReadOptions,
  PierObservation,
  SessionHistoryRequest,
  SessionList,
  ToolBodyRef,
} from '@ai-pier/core';
import type { Conversation, PierSubscriptionOptions } from './index.ts';
import type {
  LifecycleReadOptions as ReadOptions,
  LifecycleReadResource as ReadResource,
  PierConnection,
  PierLifecycleSource,
  PierReadOutcome,
} from './incremental/lifecycle-types.ts';
import { CatalogActivityTracker } from './catalog-reconcile.ts';
import { CatalogDirtyTracker } from './catalog-dirty.ts';
import { CatalogPatchCoverageTracker } from './incremental/catalog-sync.ts';
import {
  applyIncomingCatalogPatch,
  applyIncomingLivePatch,
  routeCatalogSessionEvent,
  runCatalogQueryRead,
} from './incremental/lifecycle-catalog-ops.ts';
import {
  alignCatalogWithReadyRevision,
  CatalogResetGuard,
  classifySessionInvalidation,
  collectSessionDrainTargets,
} from './lifecycle-invalidation.ts';
import {
  collectActiveDeviceSessionIds,
  createLifecycleQueryOption,
  isPierAccessDenied,
  pierQueryKeys,
  resolveLifecycleIntervals,
  visiblePierData,
} from './lifecycle-helpers.ts';

export { createPierHistoryView, type PierHistorySnapshot } from './history-view.ts';
export { isPierAccessDenied, pierQueryKeys, visiblePierData };
export type { PierConnection, PierLifecycleSource, PierReadOutcome };

type ObservationHook<T> = (value: T) => void | Promise<void>;
type HookName = 'onRead' | 'onConnection' | 'onObservation' | 'refreshTransient';

export interface PierLifecycleOptions {
  /** A non-secret namespace unique to the source and authorization context within the query client. */
  scope: string;
  /** Coalesce bursts of native activity before refreshing snapshots. Default 50 ms. */
  batchMs?: number;
  /** Coalesce bursts of directory-level catalog invalidations before refetching. Default 4000 ms (or `batchMs` if set). */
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

export function createPierLifecycle<Snapshot, Catalog>(
  source: PierLifecycleSource<Snapshot, Catalog>,
  cache: QueryClient,
  options: PierLifecycleOptions,
) {
  const keys = pierQueryKeys(options.scope);
  const { batchMs, catalogBatchMs, detailCooldownMs } = resolveLifecycleIntervals(options);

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
    return createLifecycleQueryOption({
      queryKey,
      resource,
      sessionId,
      read,
      onReport: (outcome) => notify('onRead', options.onRead, outcome),
    });
  }

  let catalogFetchToken = 0;
  let completedCatalogStartToken = 0;
  let revalidateViaList = false;
  const catalogReset = new CatalogResetGuard();
  const activityTracker = new CatalogActivityTracker();
  let lastCatalogCompletedAt = 0;

  function catalogOptions() {
    const list = source.list?.bind(source);
    if (!list) throw new Error('This pier source has no catalog');
    const listDelta = source.listDelta?.bind(source);
    return readQuery(keys.catalog, 'catalog', undefined, (signal) => {
      const preferDelta = !revalidateViaList;
      revalidateViaList = false;
      return runCatalogQueryRead({
        list,
        listDelta,
        preferDelta,
        cache,
        keys,
        signal,
        startedToken: ++catalogFetchToken,
        catalogReset,
        activityTracker,
        onAuthoritativeCommit: (startedToken) => {
          completedCatalogStartToken = Math.max(completedCatalogStartToken, startedToken);
          lastCatalogCompletedAt = Date.now();
        },
      });
    });
  }

  function detailOptions(id: string, options?: number | DetailReadOptions) {
    const selection = typeof options === 'number' ? { recentTurns: options } : options;
    return readQuery(
      keys.detail(id, selection?.recentTurns, selection?.toolBodies),
      'detail',
      id,
      async (signal) => {
        const detailGuard = catalogReset.beginDetailRead(activityTracker);
        const data = await source.read(id, { signal, ...selection });
        detailGuard.patchCatalog<Catalog>(cache, keys.catalog, data, catalogFetchToken);
        return { data };
      },
    );
  }
  function historyOptions(id: string, options: SessionHistoryRequest) {
    const read = source.readHistory?.bind(source);
    if (!read) throw new Error('This pier source has no history reader');
    return readQuery(keys.history(id, options), 'history', id, async (signal) => ({
      data: await read(id, { ...options, signal }),
    }));
  }
  function promptsOptions(id: string) {
    const read = source.readPrompts?.bind(source);
    if (!read) throw new Error('This pier source has no prompt index reader');
    return readQuery(keys.prompts(id), 'prompts', id, async (signal) => ({
      data: await read(id, { signal }),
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
    const detailSessions = new Set<string>();
    const liveSessions = new Set<string>();
    const pendingFollowUpLive = new Set<string>();
    const catalogDirty = new CatalogDirtyTracker();
    const patchCoverage = new CatalogPatchCoverageTracker();
    let catalog = false;
    let catalogImmediate = false;
    let catalogStructural = false;
    let all = false;
    let disposed = false;
    const refreshing = new Set<string>();
    const dirty = new Map<string, QueryKey>();
    const lastDetailRefreshAt = new Map<string, number>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let catalogTimer: ReturnType<typeof setTimeout> | undefined;
    let deferredDetailTimer: ReturnType<typeof setTimeout> | undefined;
    const deferredDetailSessions = new Set<string>();

    async function refresh(queryKey: QueryKey) {
      await cache.refetchQueries({ queryKey, fetchStatus: 'fetching' }, { cancelRefetch: false });
      if (!disposed) await cache.invalidateQueries({ queryKey }, { cancelRefetch: false });
    }

    async function refreshIndependently(id: string, queryKey: QueryKey) {
      if (refreshing.has(id)) return;
      refreshing.add(id);
      dirty.delete(id);
      try {
        await refresh(queryKey);
        if (
          id === 'catalog' &&
          catalogReset.reconcilePostResetDirty(
            cache.getQueryData(keys.catalog),
            catalogFetchToken,
            catalogDirty,
          )
        ) {
          catalog = true;
        }
        if (id.startsWith('session:')) lastDetailRefreshAt.set(id.slice(8), Date.now());
        else if (id.startsWith('detail:')) lastDetailRefreshAt.set(id.slice(7), Date.now());
      } finally {
        refreshing.delete(id);
        if (!disposed) {
          if (id.startsWith('detail:')) {
            const sid = id.slice(7);
            if (pendingFollowUpLive.delete(sid)) {
              dirty.set('live:' + sid, keys.live(sid));
              schedule();
            }
          }
          if (id === 'catalog' && catalog && !catalogImmediate) scheduleCatalog();
          else if (dirty.has(id)) schedule();
        }
      }
    }

    function drainCatalog() {
      catalogTimer = undefined;
      if (!catalog) return;
      if (refreshing.has('catalog') && !catalogImmediate) return;
      const currentCatalog = cache.getQueryData(keys.catalog);
      catalogReset.reconcilePostResetDirty(currentCatalog, catalogFetchToken, catalogDirty);
      const hasPendingSessionDirt = patchCoverage.hasPendingSessionDirt();
      const dirtyUnsatisfied = !catalogDirty.isSatisfiedBy(
        currentCatalog,
        completedCatalogStartToken,
      );
      const satisfied =
        !catalogImmediate &&
        !catalogReset.isAwaitingBaseline() &&
        !hasPendingSessionDirt &&
        !dirtyUnsatisfied;
      catalog = false;
      catalogImmediate = false;
      catalogStructural = false;
      catalogDirty.clear();
      patchCoverage.clearPending();
      if (satisfied) return;
      if (hasPendingSessionDirt && !dirtyUnsatisfied && !catalogReset.isAwaitingBaseline()) {
        revalidateViaList = true;
      }
      dirty.set('catalog', keys.catalog);
      if (!refreshing.has('catalog'))
        void refreshIndependently('catalog', keys.catalog).catch(() => {});
    }

    function scheduleCatalog(structural = false) {
      if (disposed || catalogImmediate) return;
      const burstCoalesceMs = Math.min(catalogBatchMs, 250);
      if (structural && !catalogStructural) {
        catalogStructural = true;
        clearTimeout(catalogTimer);
        catalogTimer = undefined;
      }
      if (catalogTimer !== undefined) return;
      const sinceLast =
        lastCatalogCompletedAt > 0 ? Date.now() - lastCatalogCompletedAt : catalogBatchMs;
      const cooldownRemaining = catalogStructural ? 0 : Math.max(0, catalogBatchMs - sinceLast);
      catalogTimer = setTimeout(drainCatalog, Math.max(burstCoalesceMs, cooldownRemaining));
    }

    function scheduleDeferredDetail(id: string) {
      deferredDetailSessions.add(id);
      if (disposed || deferredDetailTimer !== undefined) return;
      const elapsed = Date.now() - (lastDetailRefreshAt.get(id) ?? 0);
      const waitMs = Math.max(batchMs, detailCooldownMs - elapsed);
      deferredDetailTimer = setTimeout(() => {
        deferredDetailTimer = undefined;
        if (disposed) return;
        for (const sid of deferredDetailSessions) detailSessions.add(sid);
        deferredDetailSessions.clear();
        schedule();
      }, waitMs);
    }

    function drain() {
      timer = undefined;
      if (catalogImmediate && catalog) {
        clearTimeout(catalogTimer);
        catalogTimer = undefined;
        dirty.set('catalog', keys.catalog);
        catalog = false;
        catalogImmediate = false;
        catalogStructural = false;
        catalogDirty.clear();
        patchCoverage.clearPending();
      }
      collectSessionDrainTargets({
        all,
        sessions,
        detailSessions,
        liveSessions,
        dirty,
        cache,
        keys,
      });
      all = false;
      sessions.clear();
      detailSessions.clear();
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
        const transientDelta = event.type === 'message.delta' || event.type === 'message.progress';
        if (transientDelta && event.cursor === undefined && refreshTransient) {
          try {
            if (!refreshTransient(event)) return;
          } catch {
            hookFailed('refreshTransient');
          }
        }
        if (source.list) {
          const routed = routeCatalogSessionEvent<Catalog>({
            event,
            cache,
            catalogKey: keys.catalog,
            catalogReset,
            activityTracker,
            catalogDirty,
            patchCoverage,
            catalogFetchToken,
          });
          if (routed.markCatalog) {
            catalog = true;
            scheduleCatalog(routed.markStructural);
          }
        }
        const id = event.sessionId;
        const kind = classifySessionInvalidation({
          event,
          cache,
          keys,
          hasReadLive: Boolean(source.readLive),
          detailCooldownMs,
          lastDetailRefreshAt: lastDetailRefreshAt.get(id) ?? 0,
          now: Date.now(),
        });
        if (kind === 'none') return;
        if (kind === 'live') liveSessions.add(id);
        else if (kind === 'detail-then-live') {
          detailSessions.add(id);
          pendingFollowUpLive.add(id);
        } else if (kind === 'full') sessions.add(id);
        else if (kind === 'deferred-detail') {
          scheduleDeferredDetail(id);
          return;
        } else {
          detailSessions.add(id);
        }
        schedule();
      },
      {
        session,
        after,
        onMaintenance: (notice) => {
          if (!disposed) settings.onMaintenance?.(notice);
        },
        onCatalogPatch: (patch) => {
          if (disposed || !source.list) return;
          const outcome = applyIncomingCatalogPatch<Catalog>({
            patch,
            cache,
            keys,
            catalogReset,
            activityTracker,
            catalogDirty,
            patchCoverage,
            catalogFetchToken,
            completedCatalogStartToken,
          });
          if (outcome === 'reset') {
            resyncCatalog();
          } else if (outcome === 'applied-clear' && catalog && !catalogImmediate) {
            catalog = false;
            catalogStructural = false;
            clearTimeout(catalogTimer);
            catalogTimer = undefined;
            catalogDirty.clear();
          } else if (outcome === 'schedule') {
            catalog = true;
            scheduleCatalog();
          }
        },
        onDeviceStatus: ({ deviceId, online }) => {
          if (disposed) return;
          if (source.list) {
            revalidateViaList = true;
            catalogDirty.markUnversioned(catalogFetchToken);
            catalog = true;
            scheduleCatalog(true);
          }
          if (online) {
            for (const sid of collectActiveDeviceSessionIds(cache, keys, deviceId)) {
              sessions.add(sid);
            }
            if (sessions.size > 0) schedule();
          }
        },
        onLivePatch: (patch) => {
          if (disposed || (session && patch.sessionId !== session)) return;
          const status = applyIncomingLivePatch({
            patch,
            cache,
            liveKey: keys.live(patch.sessionId),
          });
          if (status === 'gap' && source.readLive) {
            liveSessions.add(patch.sessionId);
            schedule();
          }
        },
        onCatalog: (revision) => {
          if (disposed || !source.list) return;
          const current = cache.getQueryData<Catalog>(keys.catalog);
          if (catalogReset.isAwaitingBaseline()) {
            catalogReset.noteObservedWhileAwaiting(revision, () =>
              catalogDirty.markUnversioned(catalogFetchToken),
            );
          } else if (!catalogDirty.markCatalogRevision(revision, current, catalogFetchToken)) {
            return;
          }
          catalog = true;
          scheduleCatalog();
        },
        onReady: (cursor, reset, meta) => {
          if (disposed) return;
          const rawRev = meta?.catalogRevision;
          const readyCatalogRevision =
            typeof rawRev === 'number' && Number.isSafeInteger(rawRev) ? rawRev : undefined;
          const didReset = catalogReset.handleReady(
            cache.getQueryData<Catalog>(keys.catalog),
            reset,
            readyCatalogRevision,
          );
          if (didReset) patchCoverage.reset();
          const isInitialReady = !hasConnected && !didReset;
          hasConnected = true;
          const hasPendingCatalogDirt = catalog || catalogTimer !== undefined;
          if (
            !isInitialReady ||
            !source.list ||
            hasPendingCatalogDirt ||
            readyCatalogRevision === undefined
          ) {
            resync();
          } else {
            resyncSessions();
            cancelPendingCatalogCheck();
            stopPendingCatalogCheck = alignCatalogWithReadyRevision({
              cache,
              catalogKey: keys.catalog,
              readyCatalogRevision,
              isDisposed: () => disposed,
              resyncCatalog,
            });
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
      clearTimeout(deferredDetailTimer);
      stop();
    };
  }
  return {
    keys,
    catalogOptions,
    detailOptions,
    historyOptions,
    promptsOptions,
    toolBodyOptions,
    liveOptions,
    operationOptions,
    conversationOptions,
    watch,
  };
}
