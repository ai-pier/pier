import {
  mergeProjectedActivity,
  reconcileSessionActivitySnapshot,
  type Activity,
  type PierObservation,
} from '@ai-pier/core';
import type { CatalogActivityTracker } from './catalog-reconcile.ts';

interface CatalogActivityRow {
  id: string;
  activity?: Activity | null;
}

/**
 * Patch a cached `SessionList` projection from a high-frequency
 * `session.activity` observation without refetching the whole catalog.
 *
 * Applies monotonic activity reconciliation (preserving auxiliary daemon fields such as
 * `queuedCount` and rejecting stale observations when a tracker or newer timestamp is present).
 * Returns the next catalog value (same reference when unchanged or rejected as stale) when the
 * cached shape is the standard `{ sessions: [...] }` list and the session is present. Returns
 * `undefined` when the caller must fall back to a full catalog refetch.
 */
export function patchCatalogActivity<T>(
  current: T | undefined,
  event: PierObservation,
  tracker?: CatalogActivityTracker,
  currentFetchToken = 0,
): T | undefined {
  if (event.type !== 'session.activity') return undefined;
  const activity = event.activity;
  const sessionId = event.sessionId;
  if (!activity || !sessionId || typeof current !== 'object' || current === null) return undefined;
  const sessions = (current as { sessions?: unknown }).sessions;
  if (!Array.isArray(sessions)) return undefined;

  let found = false;
  let stale = false;
  const nextSessions = sessions.map((row) => {
    if (!row || typeof row !== 'object') return row;
    const candidate = row as CatalogActivityRow;
    if (candidate.id !== sessionId) return row;
    found = true;
    const existing = candidate.activity ?? undefined;
    if (tracker) {
      const accepted = tracker.recordActivityEvent(event, existing, currentFetchToken);
      if (!accepted) {
        stale = true;
        return row;
      }
      return { ...candidate, activity: accepted };
    }
    const baseline = existing
      ? { sessionId, activity: existing, updatedAt: existing.since }
      : undefined;
    const merged = reconcileSessionActivitySnapshot(baseline, {
      sessionId,
      activity,
      cursor: event.cursor,
      updatedAt: event.observedAt || activity.since,
    });
    if (baseline && merged === baseline) {
      stale = true;
      return row;
    }
    return { ...candidate, activity: mergeProjectedActivity(existing, merged.activity) };
  });
  if (!found) return undefined;
  if (stale) return current;
  return { ...(current as object), sessions: nextSessions } as T;
}
