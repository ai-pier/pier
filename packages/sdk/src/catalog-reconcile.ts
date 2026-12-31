import {
  compareIsoTimestamps,
  isBlockingSessionActivity,
  isLiveRunningActivity,
  isSameTransientNotice,
  mergeProjectedActivity,
  projectSessionActivity,
  reconcileSessionActivitySnapshot,
  type Activity,
  type Detail,
  type PierObservation,
  type SessionActivitySnapshot,
} from '@ai-pier/core';
import {
  isCatalogRevisionRegressed,
  isCatalogSnapshotStale,
  readCatalogRevision,
} from './catalog-dirty.ts';

interface TrackedSessionActivity {
  snapshot: SessionActivitySnapshot;
  /** The `catalogFetchToken` active when this fresher SSE/detail snapshot was recorded. */
  patchedAtFetchToken: number;
  source: 'sse' | 'detail' | 'catalog';
}

interface CatalogRowLike {
  id: string;
  activity?: Activity | null;
  updatedAt?: string;
}

function isDetailLike(value: unknown): value is Detail {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as { session?: unknown };
  return Boolean(
    candidate.session &&
    typeof candidate.session === 'object' &&
    typeof (candidate.session as { id?: unknown }).id === 'string' &&
    typeof (candidate.session as { activity?: unknown }).activity === 'object',
  );
}

function snapshotTimestamp(activity: Activity | undefined, fallback?: string): string | undefined {
  return fallback || activity?.since;
}

function isSameActivity(a: Activity | undefined | null, b: Activity): boolean {
  if (!a) return false;
  if (a === b) return true;
  if (
    a.state !== b.state ||
    a.since !== b.since ||
    a.activeTool !== b.activeTool ||
    a.queuedCount !== b.queuedCount ||
    a.focus?.text !== b.focus?.text ||
    a.focus?.since !== b.focus?.since ||
    !isSameTransientNotice(a.transientNotice, b.transientNotice)
  ) {
    return false;
  }
  const aw = a.waiting ?? [];
  const bw = b.waiting ?? [];
  if (aw.length !== bw.length) return false;
  for (let i = 0; i < aw.length; i += 1) {
    if (aw[i]?.id !== bw[i]?.id || aw[i]?.kind !== bw[i]?.kind || aw[i]?.label !== bw[i]?.label) {
      return false;
    }
  }
  return true;
}

/**
 * Tracks per-session monotonic activity watermarks across SSE observations, detail reads,
 * and catalog polls so late responses or out-of-order events never roll back fresher state.
 */
export class CatalogActivityTracker {
  private readonly entries = new Map<string, TrackedSessionActivity>();
  private _generation = 0;

  get generation(): number {
    return this._generation;
  }

  /**
   * Clear all tracked per-session activity watermarks and advance the generation counter.
   * Invoked when an authoritative post-reset catalog baseline commits so prior-generation
   * high revisions, cursors, or timestamps cannot reject or overwrite the new generation.
   */
  reset(): void {
    this.entries.clear();
    this._generation += 1;
  }

  get(sessionId: string): SessionActivitySnapshot | undefined {
    return this.entries.get(sessionId)?.snapshot;
  }

  /**
   * Reconcile an incoming `session.activity` SSE observation against the tracked watermark.
   * Returns the accepted activity or `undefined` when the observation is stale and must be ignored.
   */
  recordActivityEvent(
    event: PierObservation,
    currentActivity: Activity | undefined,
    currentFetchToken: number,
    expectedGeneration?: number,
  ): Activity | undefined {
    if (expectedGeneration !== undefined && expectedGeneration !== this._generation) {
      return undefined;
    }
    if (event.type !== 'session.activity' || !event.activity || !event.sessionId) return undefined;
    const prev = this.entries.get(event.sessionId);
    const baseline: SessionActivitySnapshot | undefined =
      prev?.snapshot ??
      (currentActivity
        ? {
            sessionId: event.sessionId,
            activity: currentActivity,
            updatedAt: currentActivity.since,
          }
        : undefined);
    const incoming: SessionActivitySnapshot = {
      sessionId: event.sessionId,
      activity: event.activity,
      cursor: event.cursor,
      updatedAt: snapshotTimestamp(event.activity, event.observedAt),
    };
    const merged = reconcileSessionActivitySnapshot(baseline, incoming);
    if (baseline && merged === baseline) return undefined;
    const nextActivity = mergeProjectedActivity(currentActivity, merged.activity);
    this.entries.set(event.sessionId, {
      snapshot: { ...merged, activity: nextActivity },
      patchedAtFetchToken: currentFetchToken,
      source: 'sse',
    });
    return nextActivity;
  }

  /**
   * Record a freshly fetched `Detail` snapshot using the unified `projectSessionActivity`
   * projection (unresolved approvals + pending questions + base activity).
   */
  recordDetailSnapshot(
    detail: unknown,
    currentFetchToken: number,
    expectedGeneration?: number,
  ): { sessionId: string; activity: Activity } | undefined {
    if (expectedGeneration !== undefined && expectedGeneration !== this._generation) {
      return undefined;
    }
    if (!isDetailLike(detail)) return undefined;
    const session = detail.session;
    const projected = projectSessionActivity({
      activity: session.activity,
      approvals: detail.approvals,
      pendingQuestionsCount: detail.pendingQuestions?.length,
    });
    const prev = this.entries.get(session.id);
    const incoming: SessionActivitySnapshot = {
      sessionId: session.id,
      activity: projected,
      approvals: detail.approvals,
      pendingQuestionsCount: detail.pendingQuestions?.length,
      updatedAt: snapshotTimestamp(projected, session.updatedAt),
    };
    const merged = reconcileSessionActivitySnapshot(prev?.snapshot, incoming);
    this.entries.set(session.id, {
      snapshot: merged,
      patchedAtFetchToken: currentFetchToken,
      source: 'detail',
    });
    return { sessionId: session.id, activity: merged.activity };
  }

  /**
   * Guard `turn.completed` optimistic idle transitions in HUD against late completion events
   * arriving after a newer turn has already started running or entered a blocking state.
   */
  shouldApplyTurnCompleted(
    session: { id: string; activity?: Activity },
    event: Pick<PierObservation, 'cursor' | 'observedAt'>,
  ): boolean {
    const tracked = this.entries.get(session.id)?.snapshot;
    if (
      tracked &&
      typeof tracked.cursor === 'number' &&
      typeof event.cursor === 'number' &&
      event.cursor < tracked.cursor
    ) {
      return false;
    }
    const currentActivity = session.activity ?? tracked?.activity;
    const activeNow =
      isLiveRunningActivity(currentActivity) || isBlockingSessionActivity(currentActivity);
    if (activeNow && event.observedAt) {
      const currentStamp = currentActivity?.since ?? tracked?.updatedAt;
      if (currentStamp && compareIsoTimestamps(currentStamp, event.observedAt) > 0) {
        return false;
      }
    }
    return true;
  }

  /**
   * Reconcile a full catalog response against fresher SSE/detail updates that landed
   * while this catalog request was in flight (`startedFetchToken < patchedAtFetchToken`),
   * and enforce monotonic `catalog.revision` within the same generation so late full
   * responses cannot overwrite newer cached patches or drop newly inserted sessions.
   */
  reconcileCatalog<T>(
    catalog: T,
    startedFetchToken: number,
    currentCached?: T,
    options?: { allowRevisionReset?: boolean },
  ): T {
    if (isCatalogSnapshotStale(catalog)) {
      if (currentCached !== undefined && isCatalogRevisionRegressed(currentCached, catalog)) {
        return currentCached;
      }
      return catalog;
    }
    const allowRevisionReset = Boolean(options?.allowRevisionReset);
    if (
      !allowRevisionReset &&
      currentCached !== undefined &&
      isCatalogRevisionRegressed(currentCached, catalog)
    ) {
      return currentCached;
    }
    if (allowRevisionReset) {
      this.reset();
    }
    if (!catalog || typeof catalog !== 'object') return catalog;
    const rawSessions = (catalog as { sessions?: unknown }).sessions;
    if (!Array.isArray(rawSessions)) return catalog;
    const catalogRevision = readCatalogRevision(catalog);
    const liveIds = new Set<string>();
    let changed = false;

    const nextSessions = rawSessions.map((row) => {
      if (!row || typeof row !== 'object') return row;
      const candidate = row as CatalogRowLike;
      if (typeof candidate.id !== 'string' || !candidate.activity) return row;
      liveIds.add(candidate.id);
      const tracked = this.entries.get(candidate.id);
      const incomingSnapshot: SessionActivitySnapshot = {
        sessionId: candidate.id,
        activity: candidate.activity,
        revision: catalogRevision,
        updatedAt: snapshotTimestamp(candidate.activity, candidate.updatedAt),
      };

      if (tracked && startedFetchToken < tracked.patchedAtFetchToken) {
        // This catalog fetch started before a fresher SSE or detail update was recorded.
        // Keep the newer tracked activity unless the catalog carries a strictly newer revision
        // or timestamp that proves it already observed the later state.
        const catalogStrictlyNewer =
          (typeof catalogRevision === 'number' &&
            typeof tracked.snapshot.revision === 'number' &&
            catalogRevision > tracked.snapshot.revision) ||
          (Boolean(incomingSnapshot.updatedAt) &&
            Boolean(tracked.snapshot.updatedAt) &&
            compareIsoTimestamps(incomingSnapshot.updatedAt!, tracked.snapshot.updatedAt!) > 0);
        if (!catalogStrictlyNewer) {
          const preserved = mergeProjectedActivity(candidate.activity, tracked.snapshot.activity);
          if (!isSameActivity(candidate.activity, preserved)) {
            changed = true;
            return { ...candidate, activity: preserved };
          }
          return row;
        }
      }

      const reconciled = reconcileSessionActivitySnapshot(tracked?.snapshot, incomingSnapshot);
      this.entries.set(candidate.id, {
        snapshot: reconciled,
        patchedAtFetchToken: tracked
          ? Math.max(tracked.patchedAtFetchToken, startedFetchToken)
          : startedFetchToken,
        source: reconciled === tracked?.snapshot ? tracked.source : 'catalog',
      });
      if (!isSameActivity(candidate.activity, reconciled.activity)) {
        changed = true;
        return { ...candidate, activity: reconciled.activity };
      }
      return row;
    });

    for (const id of this.entries.keys()) {
      if (!liveIds.has(id)) this.entries.delete(id);
    }

    if (!changed) return catalog;
    return { ...(catalog as object), sessions: nextSessions } as T;
  }

  /** Patch a cached catalog row in place from a freshly reconciled detail snapshot. */
  patchCatalogFromDetail<T>(
    current: T | undefined,
    detail: unknown,
    currentFetchToken: number,
    expectedGeneration?: number,
  ): T | undefined {
    if (expectedGeneration !== undefined && expectedGeneration !== this._generation) {
      return current;
    }
    const recorded = this.recordDetailSnapshot(detail, currentFetchToken, expectedGeneration);
    if (!recorded || !current || typeof current !== 'object') return current;
    const sessions = (current as { sessions?: unknown }).sessions;
    if (!Array.isArray(sessions)) return current;
    let changed = false;
    const nextSessions = sessions.map((row) => {
      if (!row || typeof row !== 'object') return row;
      const candidate = row as CatalogRowLike;
      if (candidate.id !== recorded.sessionId) return row;
      const nextActivity = mergeProjectedActivity(
        candidate.activity ?? undefined,
        recorded.activity,
      );
      if (isSameActivity(candidate.activity, nextActivity)) return row;
      changed = true;
      return { ...candidate, activity: nextActivity };
    });
    if (!changed) return current;
    return { ...(current as object), sessions: nextSessions } as T;
  }
}
