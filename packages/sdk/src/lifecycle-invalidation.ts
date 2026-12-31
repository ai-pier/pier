import type { QueryClient, QueryKey } from '@tanstack/query-core';
import type { PierObservation } from '@ai-pier/core';
import {
  isCatalogRevisionRegressed,
  isCatalogSnapshotStale,
  readCatalogRevision,
} from './catalog-dirty.ts';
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
}): {
  data: Catalog;
  rejected: boolean;
  consumedReset: boolean;
  advanceEpochOnExplicitReset: boolean;
  authoritative: boolean;
} {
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
  const isStale = isCatalogSnapshotStale(raw);

  // While awaiting an authoritative post-reset baseline, stale responses (`refreshState: 'stale'`)
  // MUST NOT consume `pendingResetEpoch`, reset/mutate `activityTracker`, or advance mutation tokens.
  if (pendingResetEpoch !== undefined && isStale) {
    if (latestCached !== undefined) {
      return {
        data: latestCached,
        rejected: true,
        consumedReset: false,
        advanceEpochOnExplicitReset: false,
        authoritative: false,
      };
    }
    return {
      data: raw,
      rejected: false,
      consumedReset: false,
      advanceEpochOnExplicitReset: false,
      authoritative: false,
    };
  }

  if (supersededByReset && latestCached === undefined) {
    return {
      data: raw,
      rejected: false,
      consumedReset: false,
      advanceEpochOnExplicitReset: false,
      authoritative: false,
    };
  }

  // `pendingResetEpoch` only permits overriding a pre-reset cache baseline with an authoritative
  // (non-stale) full catalog response started at or after the pending reset epoch. Once any commit
  // (patch or full fetch) establishes a revision in this reset epoch (`mutatedWhileInFlight` or
  // `pendingResetEpoch === undefined`), late lower-revision responses MUST stay monotonic.
  const canConsumePendingReset =
    !isStale &&
    !supersededByReset &&
    !mutatedWhileInFlight &&
    pendingResetEpoch !== undefined &&
    startedResetEpoch >= pendingResetEpoch;
  const canApplyExplicitReset =
    !isStale && !supersededByReset && !mutatedWhileInFlight && isExplicitCatalogResetPayload(raw);
  const allowRevisionReset = canConsumePendingReset || canApplyExplicitReset;
  if (
    latestCached !== undefined &&
    (supersededByReset || (!allowRevisionReset && isCatalogRevisionRegressed(latestCached, raw)))
  ) {
    return {
      data: latestCached,
      rejected: true,
      consumedReset: false,
      advanceEpochOnExplicitReset: false,
      authoritative: false,
    };
  }
  const data = activityTracker.reconcileCatalog(raw, startedToken, latestCached, {
    allowRevisionReset,
  });
  return {
    data,
    rejected: false,
    consumedReset: canConsumePendingReset,
    advanceEpochOnExplicitReset: canApplyExplicitReset && !canConsumePendingReset,
    authoritative: !isStale && !supersededByReset,
  };
}

/**
 * True while the lifecycle is waiting for an authoritative full catalog fetch to establish
 * a new generation baseline after a reset or authoritative revision regression.
 * During this window, incremental `catalog.patch` frames MUST NOT merge onto the invalidated
 * pre-reset cache snapshot and MUST NOT clear the pending reset state.
 */
export function isAwaitingCatalogResetBaseline(pendingResetEpoch: number | undefined): boolean {
  return pendingResetEpoch !== undefined;
}

/**
 * True when an SSE `ready`/`reset` handshake invalidates the cached catalog generation,
 * either via explicit `reset: true` or an authoritative `readyCatalogRevision < cachedRevision`.
 */
export function isCatalogResetReady(
  cached: unknown,
  reset: boolean,
  readyCatalogRevision: number | undefined,
): boolean {
  if (reset) return true;
  if (readyCatalogRevision === undefined) return false;
  const cachedRev = readCatalogRevision(cached);
  return cachedRev !== undefined && readyCatalogRevision < cachedRev;
}

/**
 * Single source of truth for catalog generation resets, baseline readiness, and
 * same-generation mutation tokens.
 */
export class CatalogResetGuard {
  private _epoch = 0;
  private _pendingEpoch: number | undefined;
  private _observedRevision: number | undefined;
  private _mutationToken = 0;

  get epoch(): number {
    return this._epoch;
  }

  get mutationToken(): number {
    return this._mutationToken;
  }

  isAwaitingBaseline(): boolean {
    return isAwaitingCatalogResetBaseline(this._pendingEpoch);
  }

  beginReset(readyRevision?: number): void {
    this._epoch += 1;
    this._pendingEpoch = this._epoch;
    this._observedRevision = readyRevision;
  }

  handleReady(
    cachedCatalog: unknown,
    reset: boolean,
    readyCatalogRevision: number | undefined,
  ): boolean {
    if (!isCatalogResetReady(cachedCatalog, reset, readyCatalogRevision)) return false;
    this.beginReset(readyCatalogRevision);
    return true;
  }

  noteObservedWhileAwaiting(revision: number | undefined, markUnversioned: () => void): void {
    if (typeof revision === 'number' && Number.isSafeInteger(revision)) {
      this._observedRevision = Math.max(this._observedRevision ?? 0, revision);
    } else {
      markUnversioned();
    }
  }

  recordPatchMutation(): void {
    this._mutationToken += 1;
  }

  /**
   * Capture the current committed reset epoch when a `detail` read starts.
   * Returns `undefined` while awaiting a post-reset catalog baseline so reads initiated
   * before the new epoch commits can never write back into the new baseline or tracker.
   */
  captureDetailEpoch(): number | undefined {
    return this.isAwaitingBaseline() ? undefined : this._epoch;
  }

  /** True only when a `detail` read started after the current epoch committed and no reset intervened. */
  canCommitDetail(startedEpoch: number | undefined): boolean {
    return startedEpoch !== undefined && !this.isAwaitingBaseline() && startedEpoch === this._epoch;
  }

  beginDetailRead(activityTracker: CatalogActivityTracker): {
    patchCatalog<Catalog>(
      cache: QueryClient,
      catalogKey: QueryKey,
      detail: unknown,
      catalogFetchToken: number,
    ): void;
  } {
    const startedEpoch = this.captureDetailEpoch();
    const startedGeneration = activityTracker.generation;
    return {
      patchCatalog: <Catalog>(
        cache: QueryClient,
        catalogKey: QueryKey,
        detail: unknown,
        catalogFetchToken: number,
      ): void => {
        if (!this.canCommitDetail(startedEpoch)) return;
        const cachedCatalog = cache.getQueryData<Catalog>(catalogKey);
        const patched = activityTracker.patchCatalogFromDetail(
          cachedCatalog,
          detail,
          catalogFetchToken,
          startedGeneration,
        );
        if (patched !== undefined && patched !== cachedCatalog) {
          cache.setQueryData(catalogKey, patched);
        }
      },
    };
  }

  commitFetch<Catalog>(params: {
    raw: Catalog;
    latestCached: Catalog | undefined;
    startedToken: number;
    startedResetEpoch: number;
    startedMutationToken: number;
    activityTracker: CatalogActivityTracker;
  }): { data: Catalog; rejected: boolean; authoritative: boolean } {
    const commit = resolveCatalogFetchCommit({
      ...params,
      currentResetEpoch: this._epoch,
      pendingResetEpoch: this._pendingEpoch,
      currentMutationToken: this._mutationToken,
    });
    if (commit.rejected) {
      return { data: commit.data, rejected: true, authoritative: false };
    }
    if (commit.authoritative) {
      this._mutationToken += 1;
    }
    if (commit.consumedReset) {
      this._pendingEpoch = undefined;
    } else if (commit.advanceEpochOnExplicitReset) {
      this._epoch += 1;
    }
    return {
      data: commit.data,
      rejected: false,
      authoritative: commit.authoritative,
    };
  }

  reconcilePostResetDirty(
    cachedCatalog: unknown,
    catalogFetchToken: number,
    catalogDirty: {
      markCatalogRevision(
        revision: number | undefined,
        cachedSnapshot: unknown,
        currentFetchToken: number,
      ): boolean;
    },
  ): boolean {
    if (this.isAwaitingBaseline() || this._observedRevision === undefined) return false;
    const targetRev = this._observedRevision;
    this._observedRevision = undefined;
    return catalogDirty.markCatalogRevision(targetRev, cachedCatalog, catalogFetchToken);
  }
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
  if (all) {
    dirty.set('sessions', keys.sessions);
    return;
  }
  for (const id of sessions) dirty.set('session:' + id, keys.session(id));
  for (const id of detailSessions) {
    if (!sessions.has(id)) {
      dirty.set('detail:' + id, keys.detail(id));
      if (hasConversationQueries(cache, keys, id, false)) {
        dirty.set('conversation:' + id, keys.conversations(id));
      }
    }
  }
  for (const id of liveSessions) {
    // Enforce single recovery read per session within the same drain batch:
    // if a full/detail read is already scheduled for `id`, do not emit a paired concurrent live GET.
    if (sessions.has(id) || detailSessions.has(id)) continue;
    dirty.set('live:' + id, keys.live(id));
    if (!dirty.has('conversation:' + id) && hasConversationQueries(cache, keys, id, true)) {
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
  | 'none'
  | 'live'
  | 'detail'
  | 'detail-then-live'
  | 'full'
  | 'deferred-detail';

const NOOP_SESSION_DETAIL_EVENTS = new Set<string>([
  'session.read_cursors.updated',
  'attention.changed',
]);

const FULL_SESSION_RESET_EVENTS = new Set<string>(['session.removed', 'session.capabilities']);

const LIVE_ELIGIBLE_STREAM_EVENTS = new Set<string>(['message.delta', 'message.progress']);

/**
 * Decide the narrowest query invalidation scope for an incoming `PierObservation`.
 *
 * Guarantees at most ONE recovery read target per event:
 * - Principal-state events (`session.read_cursors.updated`, `attention.changed`) return `'none'`.
 * - Pure streaming deltas with an active `live` query refresh ONLY `keys.live(id)`.
 * - Missing steer-input anchors serialize `'detail-then-live'` (never launching paired concurrent GETs).
 * - Structural/metadata events refresh ONLY `keys.detail(id)` (and conversations), never `history`/`tool-body`.
 * - Destructive/capability events (`session.removed`, `session.capabilities`) invalidate `keys.session(id)`.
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

  if (!id || NOOP_SESSION_DETAIL_EVENTS.has(event.type)) {
    return 'none';
  }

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
      return 'detail-then-live';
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
