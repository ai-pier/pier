import type { QueryClient, QueryKey } from '@tanstack/query-core';
import type {
  CatalogDeltaResponse,
  CatalogFullSyncResponse,
  CatalogPatchEvent,
  LiveConversation,
  LivePatchEvent,
  PierObservation,
} from '@ai-pier/core';
import { patchCatalogActivity } from '../catalog-activity-patch.ts';
import type { CatalogDirtyTracker } from '../catalog-dirty.ts';
import { isCatalogRevisionRegressed } from '../catalog-dirty.ts';
import type { CatalogActivityTracker } from '../catalog-reconcile.ts';
import { applyCatalogChangesToSnapshot } from '../catalog-store.ts';
import { invalidateActiveDeviceStateChanges, type pierQueryKeys } from '../lifecycle-helpers.ts';
import type { CatalogResetGuard } from '../lifecycle-invalidation.ts';
import {
  type CatalogPatchCoverageTracker,
  fetchCatalogIncremental,
  patchCatalogQueueCount,
} from './catalog-sync.ts';
import { applyLivePatchToConversation } from './live-patch.ts';

export async function runCatalogQueryRead<Catalog>(params: {
  list: (options: { signal?: AbortSignal }) => Promise<Catalog>;
  listDelta?: (
    sinceRevision: number,
    options: { signal?: AbortSignal },
  ) => Promise<CatalogDeltaResponse | CatalogFullSyncResponse>;
  cache: QueryClient;
  keys: ReturnType<typeof pierQueryKeys>;
  signal: AbortSignal;
  startedToken: number;
  catalogReset: CatalogResetGuard;
  activityTracker: CatalogActivityTracker;
  onAuthoritativeCommit: (startedToken: number) => void;
}): Promise<{ data: Catalog; unchanged?: boolean }> {
  const {
    list,
    listDelta,
    cache,
    keys,
    signal,
    startedToken,
    catalogReset,
    activityTracker,
    onAuthoritativeCommit,
  } = params;
  const previous = cache.getQueryData<Catalog>(keys.catalog);
  const startedResetEpoch = catalogReset.epoch;
  const startedMutationToken = catalogReset.mutationToken;
  const fetched = await fetchCatalogIncremental({
    list,
    listDelta,
    currentCached: previous,
    awaitingReset: catalogReset.isAwaitingBaseline(),
    signal,
    activityTracker,
  });
  const latestCached = cache.getQueryData<Catalog>(keys.catalog);
  if (fetched.viaDelta) {
    if (
      fetched.unchanged ||
      (latestCached !== undefined && isCatalogRevisionRegressed(latestCached, fetched.data))
    ) {
      return { data: latestCached ?? fetched.data, unchanged: true };
    }
    catalogReset.recordPatchMutation();
    onAuthoritativeCommit(startedToken);
    invalidateActiveDeviceStateChanges(cache, keys, latestCached ?? previous, fetched.data);
    return { data: fetched.data };
  }
  const commit = catalogReset.commitFetch({
    raw: fetched.data,
    latestCached,
    startedToken,
    startedResetEpoch,
    startedMutationToken,
    activityTracker,
  });
  if (commit.rejected) return { data: commit.data, unchanged: true };
  if (commit.authoritative) {
    onAuthoritativeCommit(startedToken);
  }
  invalidateActiveDeviceStateChanges(cache, keys, latestCached ?? previous, commit.data);
  return { data: commit.data };
}

export function routeCatalogSessionEvent<Catalog>(params: {
  event: PierObservation;
  cache: QueryClient;
  catalogKey: QueryKey;
  catalogReset: CatalogResetGuard;
  activityTracker: CatalogActivityTracker;
  catalogDirty: CatalogDirtyTracker;
  patchCoverage: CatalogPatchCoverageTracker;
  catalogFetchToken: number;
}): { markCatalog: boolean; markStructural: boolean } {
  const {
    event,
    cache,
    catalogKey,
    catalogReset,
    activityTracker,
    catalogDirty,
    patchCoverage,
    catalogFetchToken,
  } = params;
  if (
    !event.type.startsWith('session.') ||
    event.type === 'session.capabilities' ||
    event.type === 'session.read_cursors.updated'
  ) {
    return { markCatalog: false, markStructural: false };
  }
  const current = cache.getQueryData<Catalog>(catalogKey);
  if (event.type === 'session.activity') {
    const patched = catalogReset.isAwaitingBaseline()
      ? undefined
      : patchCatalogActivity(current, event, activityTracker, catalogFetchToken);
    if (patched === undefined) {
      catalogDirty.markUnversioned(catalogFetchToken);
      return { markCatalog: true, markStructural: false };
    }
    if (patched !== current) cache.setQueryData(catalogKey, patched);
    return { markCatalog: false, markStructural: false };
  }
  if (event.type === 'session.queue.changed') {
    const patched = patchCatalogQueueCount(current, event);
    if (patched !== undefined && patched !== current) {
      cache.setQueryData(catalogKey, patched);
    }
    return { markCatalog: false, markStructural: false };
  }
  if (patchCoverage.isEventAlreadyCovered(event, current)) {
    return { markCatalog: false, markStructural: false };
  }
  let markStructural = false;
  if (event.type === 'session.discovered') {
    catalogDirty.markSessionDiscovered(event.sessionId);
    markStructural = true;
  } else if (event.type === 'session.removed') {
    markStructural = true;
  }
  patchCoverage.markSessionPending(event, current);
  return { markCatalog: true, markStructural };
}

export function applyIncomingCatalogPatch<Catalog>(params: {
  patch: CatalogPatchEvent;
  cache: QueryClient;
  keys: ReturnType<typeof pierQueryKeys>;
  catalogReset: CatalogResetGuard;
  activityTracker: CatalogActivityTracker;
  catalogDirty: CatalogDirtyTracker;
  patchCoverage: CatalogPatchCoverageTracker;
  catalogFetchToken: number;
  completedCatalogStartToken: number;
}): 'reset' | 'applied-clear' | 'applied' | 'schedule' | 'noop' {
  const {
    patch,
    cache,
    keys,
    catalogReset,
    activityTracker,
    catalogDirty,
    patchCoverage,
    catalogFetchToken,
    completedCatalogStartToken,
  } = params;
  if (patch.fullSyncRequired && patch.reason === 'revision_reset') {
    catalogReset.beginReset();
    return 'reset';
  }
  const current = cache.getQueryData<Catalog>(keys.catalog);
  if (catalogReset.isAwaitingBaseline()) {
    catalogReset.noteObservedWhileAwaiting(patch.revision, () =>
      catalogDirty.markUnversioned(catalogFetchToken),
    );
    return 'schedule';
  }
  const patched = applyCatalogChangesToSnapshot(current, patch, activityTracker);
  if (patched !== undefined) {
    if (patched !== current) {
      cache.setQueryData(keys.catalog, patched);
      catalogReset.recordPatchMutation();
      invalidateActiveDeviceStateChanges(cache, keys, current, patched);
    }
    patchCoverage.recordAppliedPatch(patch);
    if (
      !patchCoverage.hasPendingSessionDirt() &&
      catalogDirty.isSatisfiedBy(patched, completedCatalogStartToken)
    ) {
      return 'applied-clear';
    }
    return 'applied';
  }
  if (catalogDirty.markCatalogRevision(patch.revision, current, catalogFetchToken)) {
    return 'schedule';
  }
  return 'noop';
}

export function applyIncomingLivePatch(params: {
  patch: LivePatchEvent;
  cache: QueryClient;
  liveKey: QueryKey;
}): 'applied' | 'duplicate' | 'gap' {
  const { patch, cache, liveKey } = params;
  const current = cache.getQueryData<LiveConversation>(liveKey);
  const res = applyLivePatchToConversation(current, patch);
  if (res.status === 'applied') {
    cache.setQueryData(liveKey, res.conversation);
  }
  return res.status;
}
