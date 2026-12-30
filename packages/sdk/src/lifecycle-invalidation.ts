import type { QueryClient } from '@tanstack/query-core';
import type { PierObservation } from '@ai-pier/core';
import { readCatalogRevision } from './catalog-dirty.ts';
import {
  containsInput,
  isCoalescableDetailEvent,
  type pierQueryKeys,
} from './lifecycle-helpers.ts';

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
 * - Streaming deltas with an active `live` query refresh ONLY `keys.live(id)`.
 * - Non-terminal `transcript.changed` / `message.*` / `tool.*` / `session.updated` refresh
 *   ONLY `keys.detail(id)` (never wiping stable `history`, `tool-body`, or `operation` queries).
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
