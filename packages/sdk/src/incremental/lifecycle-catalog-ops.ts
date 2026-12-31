import type { QueryClient, QueryKey } from '@tanstack/query-core';
import {
  isCatalogDeltaResponse,
  type CatalogDeltaResponse,
  type CatalogFullSyncResponse,
  type CatalogPatchEvent,
  type LiveConversation,
  type LivePatchEvent,
  type PierObservation,
} from '@ai-pier/core';
import { patchCatalogActivity } from '../catalog-activity-patch.ts';
import {
  isCatalogRevisionRegressed,
  readCatalogRevision,
  type CatalogDirtyTracker,
} from '../catalog-dirty.ts';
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

interface CatalogSessionRow {
  id: string;
  activity?: { queuedCount?: number; [key: string]: unknown };
}

function readSessionsArray(snapshot: unknown): readonly CatalogSessionRow[] | undefined {
  if (!snapshot || typeof snapshot !== 'object' || !('sessions' in snapshot)) return undefined;
  const raw = (snapshot as { sessions?: unknown }).sessions;
  return Array.isArray(raw) ? (raw as readonly CatalogSessionRow[]) : undefined;
}

function preserveInFlightQueueChanges<Catalog>(
  previous: Catalog | undefined,
  latestCached: Catalog,
  merged: Catalog,
): Catalog {
  const prevSessions = readSessionsArray(previous);
  const latestSessions = readSessionsArray(latestCached);
  const mergedSessions = readSessionsArray(merged);
  if (!prevSessions || !latestSessions || !mergedSessions) return merged;

  const prevQueuedById = new Map<string, number | undefined>();
  for (const row of prevSessions) {
    if (row && typeof row.id === 'string') {
      prevQueuedById.set(row.id, row.activity?.queuedCount);
    }
  }

  const changedQueuedById = new Map<
    string,
    { prev: number | undefined; latest: number | undefined }
  >();
  for (const row of latestSessions) {
    if (!row || typeof row.id !== 'string' || !prevQueuedById.has(row.id)) continue;
    const prevQueued = prevQueuedById.get(row.id);
    const latestQueued = row.activity?.queuedCount;
    if (prevQueued !== latestQueued) {
      changedQueuedById.set(row.id, { prev: prevQueued, latest: latestQueued });
    }
  }
  if (changedQueuedById.size === 0) return merged;

  let nextSessions: CatalogSessionRow[] | undefined;
  for (let i = 0; i < mergedSessions.length; i += 1) {
    const row = mergedSessions[i]!;
    if (!row || typeof row.id !== 'string' || !row.activity) continue;
    const delta = changedQueuedById.get(row.id);
    if (!delta) continue;
    // Restore in-flight queue mutation only when the delta rolled it back to the pre-flight value.
    if (row.activity.queuedCount !== delta.prev) continue;
    if (!nextSessions) nextSessions = mergedSessions.slice();
    const nextActivity = { ...row.activity };
    if (delta.latest === undefined) {
      delete nextActivity.queuedCount;
    } else {
      nextActivity.queuedCount = delta.latest;
    }
    nextSessions[i] = { ...row, activity: nextActivity };
  }
  if (!nextSessions) return merged;
  return { ...(merged as object), sessions: nextSessions } as Catalog;
}

function replayDeltaPagesOntoSnapshot<Catalog>(
  latestCached: Catalog,
  deltaPages: readonly CatalogDeltaResponse[],
  activityTracker: CatalogActivityTracker,
): Catalog | undefined {
  let working = latestCached;
  for (const page of deltaPages) {
    const curRev = readCatalogRevision(working);
    if (curRev === undefined) return undefined;
    if (page.revision <= curRev) continue;
    if (page.baseRevision === curRev) {
      const next = applyCatalogChangesToSnapshot(working, page, activityTracker);
      if (next === undefined) return undefined;
      working = next;
      continue;
    }
    if (page.baseRevision < curRev) {
      const remainingChanges = page.changes.filter((change) => change.revision > curRev);
      if (remainingChanges.length === 0) return undefined;
      const next = applyCatalogChangesToSnapshot(
        working,
        {
          baseRevision: curRev,
          revision: page.revision,
          changes: remainingChanges,
          fullSyncRequired: page.fullSyncRequired,
        },
        activityTracker,
      );
      if (next === undefined) return undefined;
      working = next;
      continue;
    }
    return undefined;
  }
  return working;
}

export async function runCatalogQueryRead<Catalog>(params: {
  list: (options: { signal?: AbortSignal }) => Promise<Catalog>;
  listDelta?: (
    sinceRevision: number,
    options: { signal?: AbortSignal },
  ) => Promise<CatalogDeltaResponse | CatalogFullSyncResponse>;
  preferDelta?: boolean;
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
    preferDelta = true,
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
  const deltaPages: CatalogDeltaResponse[] = [];
  const wrappedListDelta = listDelta
    ? async (sinceRevision: number, options: { signal?: AbortSignal }) => {
        const response = await listDelta(sinceRevision, options);
        if (isCatalogDeltaResponse(response)) {
          deltaPages.push(response);
        }
        return response;
      }
    : undefined;
  const fetched = await fetchCatalogIncremental({
    list,
    listDelta: wrappedListDelta,
    currentCached: previous,
    awaitingReset: catalogReset.isAwaitingBaseline(),
    preferDelta,
    signal,
    activityTracker,
  });
  const latestCached = cache.getQueryData<Catalog>(keys.catalog);
  if (fetched.viaDelta) {
    if (catalogReset.epoch !== startedResetEpoch || catalogReset.isAwaitingBaseline()) {
      return { data: latestCached ?? fetched.data, unchanged: true };
    }
    if (
      fetched.unchanged ||
      (latestCached !== undefined && isCatalogRevisionRegressed(latestCached, fetched.data))
    ) {
      return { data: latestCached ?? fetched.data, unchanged: true };
    }
    const mutatedByToken = catalogReset.mutationToken !== startedMutationToken;
    const mutatedInPlace = latestCached !== undefined && latestCached !== previous;
    let nextData = fetched.data;
    if ((mutatedByToken || mutatedInPlace) && latestCached !== undefined) {
      const latestRev = readCatalogRevision(latestCached);
      const deltaRev = readCatalogRevision(fetched.data);
      if (
        mutatedByToken &&
        latestRev !== undefined &&
        deltaRev !== undefined &&
        deltaRev <= latestRev
      ) {
        return { data: latestCached, unchanged: true };
      }
      const replayed = replayDeltaPagesOntoSnapshot(latestCached, deltaPages, activityTracker);
      if (replayed === undefined) {
        return { data: latestCached, unchanged: true };
      }
      nextData = preserveInFlightQueueChanges(previous, latestCached, replayed);
    }
    if (nextData === latestCached) {
      return { data: nextData, unchanged: true };
    }
    catalogReset.recordPatchMutation();
    onAuthoritativeCommit(startedToken);
    invalidateActiveDeviceStateChanges(cache, keys, latestCached ?? previous, nextData);
    return { data: nextData };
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
    const patched = catalogReset.isAwaitingBaseline()
      ? undefined
      : patchCatalogQueueCount(current, event);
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
