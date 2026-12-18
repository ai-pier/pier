import type { Activity, PierObservation } from '@ai-pier/core';

interface CatalogActivityRow {
  id: string;
  activity?: Activity | null;
}

/**
 * Patch a cached `SessionList` projection from a high-frequency
 * `session.activity` observation without refetching the whole catalog.
 *
 * Returns the next catalog value (same reference when nothing changed) when the
 * cached shape is the standard `{ sessions: [...] }` list and the session is
 * present. Returns `undefined` when the caller must fall back to a full catalog
 * refetch (unknown shape, missing activity, or session not yet in the cache).
 */
export function patchCatalogActivity<T>(
  current: T | undefined,
  event: PierObservation,
): T | undefined {
  if (event.type !== 'session.activity') return undefined;
  const activity = event.activity;
  const sessionId = event.sessionId;
  if (!activity || !sessionId || typeof current !== 'object' || current === null) return undefined;
  const sessions = (current as { sessions?: unknown }).sessions;
  if (!Array.isArray(sessions)) return undefined;

  let found = false;
  const nextSessions = sessions.map((row) => {
    if (!row || typeof row !== 'object') return row;
    const candidate = row as CatalogActivityRow;
    if (candidate.id !== sessionId) return row;
    found = true;
    return { ...candidate, activity };
  });
  if (!found) return undefined;
  return { ...(current as object), sessions: nextSessions } as T;
}
