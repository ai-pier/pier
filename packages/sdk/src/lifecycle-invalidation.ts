import type { QueryClient, QueryKey } from '@tanstack/query-core';
import type { PierObservation } from '@ai-pier/core';
import { isCatalogRevisionRegressed, readCatalogRevision } from './catalog-dirty.ts';
import type { CatalogActivityTracker } from './catalog-reconcile.ts';
import {
  containsInput,
  hasConversationQueries,
  isCoalescableDetailEvent,
  isExplicitCatalogResetPayload,
  type pierQueryKeys,
} from './lifecycle-helpers.ts';

export function resolveCatalogFetchCommit<Catalog>(params: {
  raw: Catalog;
  latestCached: Catalog | undefined;
  startedToken: number;
  startedResetEpoch: number;
  currentResetEpoch: number;
  pendingResetEpoch: number | undefined;
  startedMutationToken?: number;
  currentMutationToken?: number;
  activityTracker: CatalogActivityTracker;
}): { data: Catalog; rejected: boolean; consumedReset: boolean } {
  const {
    raw,
    latestCached,
    startedToken,
    startedResetEpoch,
    currentResetEpoch,
    pendingResetEpoch,
    startedMutationToken,
    currentMutationToken,
    activityTracker,
  } = params;
  const supersededByReset = startedResetEpoch < currentResetEpoch;
  const mutatedWhileInFlight =
    startedMutationToken !== undefined &&
    currentMutationToken !== undefined &&
    startedMutationToken < currentMutationToken;
  // `pendingResetEpoch` only permits overriding a pre-reset cache baseline. Once any commit
  // (patch or full fetch) establishes a revision in this reset epoch (`mutatedWhileInFlight` or
  // `pendingResetEpoch === undefined`), late lower-revision responses MUST stay monotonic.
  const canConsumePendingReset =
    !supersededByReset &&
    !mutatedWhileInFlight &&
    pendingResetEpoch !== undefined &&
    startedResetEpoch >= pendingResetEpoch;
  const canApplyExplicitReset =
    !supersededByReset && !mutatedWhileInFlight && isExplicitCatalogResetPayload(raw);
  const allowRevisionReset = canConsumePendingReset || canApplyExplicitReset;
  if (
    latestCached !== undefined &&
    (supersededByReset || (!allowRevisionReset && isCatalogRevisionRegressed(latestCached, raw)))
  ) {
    return { data: latestCached, rejected: true, consumedReset: false };
  }
  const data = activityTracker.reconcileCatalog(raw, startedToken, latestCached, {
    allowRevisionReset,
  });
  const consumedReset = pendingResetEpoch !== undefined && startedResetEpoch >= pendingResetEpoch;
  return { data, rejected: false, consumedReset };
}

/**
 * Determine whether an incoming catalog revision/patch arrives while the cache still holds
 * an unaligned pre-reset snapshot whose revision is `>= incomingRevision`. In that case,
 * comparing against the pre-reset revision would falsely treat a post-reset update as stale.
 */
export function isPreResetRevisionBlocked(
  cached: unknown,
  incomingRevision: number,
  pendingResetEpoch: number | undefined,
): boolean {
  if (pendingResetEpoch === undefined) return false;
  const cachedRev = readCatalogRevision(cached);
  return cachedRev !== undefined && incomingRevision <= cachedRev;
}

export function collectSessionDrainTargets(params: {
  all: boolean;
  sessions: ReadonlySet<string>;
  detailSessions: ReadonlySet<string>;
  liveSessions: ReadonlySet<string>;
  dirty: Map<string, QueryKey>;
  cache: QueryClient;
  keys: ReturnType<typeof pierQueryKeys>;
}): void {
  const { all, sessions, detailSessions, liveSessions, dirty, cache, keys } = params;
  if (all) dirty.set('sessions', keys.sessions);
  else {
    for (const id of sessions) dirty.set('session:' + id, keys.session(id));
    for (const id of detailSessions) {
      if (!sessions.has(id)) {
        dirty.set('detail:' + id, keys.detail(id));
        if (hasConversationQueries(cache, keys, id, false)) {
          dirty.set('conversation:' + id, keys.conversations(id));
        }
      }
    }
  }
  for (const id of liveSessions) {
    dirty.set('live:' + id, keys.live(id));
    if (
      !all &&
      !sessions.has(id) &&
      !dirty.has('conversation:' + id) &&
      hasConversationQueries(cache, keys, id, true)
    ) {
      dirty.set('conversation:' + id, keys.conversations(id));
    }
  }
}

export function alignCatalogWithReadyRevision(params: {
  cache: QueryClient;
  catalogKey: readonly unknown[];
  readyCatalogRevision: number;
  isDisposed: () => boolean;
  resyncCatalog: () => void;
}): (() => void) | undefined {
  const { cache, catalogKey, readyCatalogRevision, isDisposed, resyncCatalog } = params;
  const catalogQuery = cache.getQueryCache().find({ queryKey: catalogKey, exact: true });
  if (catalogQuery && catalogQuery.state.fetchStatus === 'fetching') {
    const unsub = cache.getQueryCache().subscribe((event) => {
      if (isDisposed() || event.query !== catalogQuery) return;
      if (event.type === 'removed') {
        unsub();
        resyncCatalog();
        return;
      }
      if (catalogQuery.state.fetchStatus === 'fetching') return;
      unsub();
      const settledRevision =
        catalogQuery.state.status === 'success'
          ? readCatalogRevision(catalogQuery.state.data)
          : undefined;
      if (settledRevision === undefined || settledRevision < readyCatalogRevision) {
        resyncCatalog();
      }
    });
    return unsub;
  }
  const snapshotRevision =
    catalogQuery?.state.status === 'success'
      ? readCatalogRevision(catalogQuery.state.data)
      : undefined;
  if (snapshotRevision === undefined || snapshotRevision < readyCatalogRevision) {
    resyncCatalog();
  }
  return undefined;
}

export type SessionInvalidationKind =
  | 'live'
  | 'detail'
  | 'detail-and-live'
  | 'full'
  | 'deferred-detail';

const FULL_SESSION_RESET_EVENTS = new Set<string>(['session.removed', 'session.capabilities']);

const LIVE_ELIGIBLE_STREAM_EVENTS = new Set<string>(['message.delta', 'message.progress']);

/**
 * Decide the narrowest query invalidation scope for an incoming `PierObservation`.
 *
 * Eliminates the `transcript.changed` → `keys.session(id)` prefix invalidation storm:
 * - Streaming deltas with an active `live` query refresh ONLY `keys.live(id)` (plus active
 *   `keys.conversations(id)` queries via prefix match).
 * - Non-terminal `transcript.changed` / `turn.*` / `message.*` / `tool.*` / `session.updated`
 *   refresh ONLY `keys.detail(id)` and cached/active `keys.conversations(id)` queries (never
 *   wiping stable `history`, `tool-body`, or `operation` queries).
 * - Only destructive/structural events (`session.removed`, `session.capabilities`) invalidate
 *   the full `keys.session(id)` prefix.
 */
export function classifySessionInvalidation(params: {
  event: PierObservation;
  cache: QueryClient;
  keys: ReturnType<typeof pierQueryKeys>;
  hasReadLive: boolean;
  detailCooldownMs: number;
  lastDetailRefreshAt: number;
  now: number;
}): SessionInvalidationKind {
  const { event, cache, keys, hasReadLive, detailCooldownMs, lastDetailRefreshAt, now } = params;
  const id = event.sessionId;

  if (FULL_SESSION_RESET_EVENTS.has(event.type)) {
    return 'full';
  }

  const liveQuery =
    hasReadLive && LIVE_ELIGIBLE_STREAM_EVENTS.has(event.type)
      ? cache.getQueryCache().find({ queryKey: keys.live(id), exact: true })
      : undefined;

  if (
    liveQuery?.isActive() ||
    (liveQuery?.getObserversCount() &&
      cache
        .getQueryCache()
        .findAll({ queryKey: keys.detail(id) })
        .some((query) => query.isActive() && query.state.status === 'pending'))
  ) {
    const { inputId, turnId } = event;
    if (
      inputId &&
      turnId &&
      cache
        .getQueryCache()
        .findAll({ queryKey: keys.detail(id), type: 'active' })
        .some((query) => !containsInput(query.state.data, turnId, inputId))
    ) {
      return 'detail-and-live';
    }
    return 'live';
  }

  if (
    detailCooldownMs > 0 &&
    isCoalescableDetailEvent(event) &&
    now - lastDetailRefreshAt < detailCooldownMs
  ) {
    return 'deferred-detail';
  }

  return 'detail';
}
