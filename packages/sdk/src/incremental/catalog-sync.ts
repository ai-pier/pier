import {
  isCatalogDeltaResponse,
  isCatalogFullSyncResponse,
  type CatalogDeltaResponse,
  type CatalogFullSyncResponse,
  type CatalogPatchEvent,
  type PierObservation,
  type Session,
} from '@ai-pier/core';
import { readCatalogRevision } from '../catalog-dirty.ts';
import type { CatalogActivityTracker } from '../catalog-reconcile.ts';
import { applyCatalogChangesToSnapshot } from '../catalog-store.ts';

const MAX_TRACKED_PATCHED_SESSIONS = 2_048;
const PATCH_COVERAGE_WINDOW_MS = 2_500;
const MAX_INCREMENTAL_DELTA_PAGES = 8;

interface PatchedSessionRecord {
  op: 'upsert' | 'remove';
  revision: number;
  appliedAt: number;
}

interface PendingSessionCatalogDirt {
  op: 'upsert' | 'remove';
  seenAtRevision: number;
  observedAt: number;
}

function readEventCatalogRevision(event: PierObservation): number | undefined {
  const direct = (event as { catalogRevision?: unknown }).catalogRevision;
  if (typeof direct === 'number' && Number.isSafeInteger(direct) && direct >= 0) {
    return direct;
  }
  const payload = (event as { payload?: unknown }).payload;
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const rev = (payload as { catalogRevision?: unknown }).catalogRevision;
    if (typeof rev === 'number' && Number.isSafeInteger(rev) && rev >= 0) {
      return rev;
    }
  }
  return undefined;
}

/**
 * Tracks session-level coverage of applied `catalog.patch` frames so ordinary
 * `session.updated` / `session.discovered` / `session.removed` events that follow
 * (or briefly precede) their covering `catalog.patch` never poison `CatalogDirtyTracker`
 * with an unversioned flag that forces a redundant full `GET /api/sessions`.
 */
export class CatalogPatchCoverageTracker {
  private readonly patchedSessions = new Map<string, PatchedSessionRecord>();
  private readonly pendingSessionDirt = new Map<string, PendingSessionCatalogDirt>();

  recordAppliedPatch(patch: CatalogPatchEvent, now = Date.now()): void {
    for (const change of patch.changes) {
      this.patchedSessions.delete(change.sessionId);
      this.patchedSessions.set(change.sessionId, {
        op: change.op,
        revision: change.revision,
        appliedAt: now,
      });
      const pending = this.pendingSessionDirt.get(change.sessionId);
      if (pending && patch.revision >= pending.seenAtRevision) {
        this.pendingSessionDirt.delete(change.sessionId);
      }
    }
    while (this.patchedSessions.size > MAX_TRACKED_PATCHED_SESSIONS) {
      const oldest = this.patchedSessions.keys().next().value as string | undefined;
      if (!oldest) break;
      this.patchedSessions.delete(oldest);
    }
  }

  /**
   * Returns `true` when `event` is already reflected in `cachedCatalog` by an applied
   * `catalog.patch` or authoritative catalog revision.
   */
  isEventAlreadyCovered(event: PierObservation, cachedCatalog: unknown, now = Date.now()): boolean {
    const cachedRev = readCatalogRevision(cachedCatalog);
    const eventRev = readEventCatalogRevision(event);
    if (eventRev !== undefined && cachedRev !== undefined && cachedRev >= eventRev) {
      return true;
    }
    if (cachedRev === undefined) return false;
    const expectedOp: 'upsert' | 'remove' = event.type === 'session.removed' ? 'remove' : 'upsert';
    const patched = this.patchedSessions.get(event.sessionId);
    if (!patched) return false;
    if (patched.op !== expectedOp) return false;
    if (patched.revision > cachedRev) return false;
    return now - patched.appliedAt <= PATCH_COVERAGE_WINDOW_MS;
  }

  /**
   * Record a session-scoped catalog mutation that has not yet been covered by an applied patch.
   * Unlike `markUnversioned`, this entry is automatically satisfied if a covering `catalog.patch`
   * lands before the catalog drain timer fires.
   */
  markSessionPending(event: PierObservation, cachedCatalog: unknown, now = Date.now()): void {
    const op: 'upsert' | 'remove' = event.type === 'session.removed' ? 'remove' : 'upsert';
    const cachedRev = readCatalogRevision(cachedCatalog) ?? 0;
    this.pendingSessionDirt.set(event.sessionId, {
      op,
      seenAtRevision: cachedRev,
      observedAt: now,
    });
  }

  hasPendingSessionDirt(): boolean {
    return this.pendingSessionDirt.size > 0;
  }

  clearPending(): void {
    this.pendingSessionDirt.clear();
  }

  reset(): void {
    this.patchedSessions.clear();
    this.pendingSessionDirt.clear();
  }
}

/**
 * Patch `session.activity.queuedCount` in-place on a cached catalog snapshot when a
 * `session.queue.changed` event arrives, preserving exact object identity for all other sessions.
 * Returns `undefined` if the session is not in the cached snapshot.
 */
export function patchCatalogQueueCount<Catalog>(
  current: Catalog | undefined,
  event: PierObservation,
): Catalog | undefined {
  if (!current || typeof current !== 'object' || !('sessions' in current)) return undefined;
  const rawSessions = (current as { sessions?: unknown }).sessions;
  if (!Array.isArray(rawSessions)) return undefined;
  const payload = (event as { payload?: unknown }).payload;
  const rawCount =
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as { queuedCount?: unknown }).queuedCount
      : undefined;
  if (typeof rawCount !== 'number' || !Number.isSafeInteger(rawCount) || rawCount < 0) {
    return current;
  }
  const sessions = rawSessions as Session[];
  const idx = sessions.findIndex((s) => s.id === event.sessionId);
  if (idx < 0) return undefined;
  const existing = sessions[idx]!;
  const nextQueued = rawCount > 0 ? rawCount : undefined;
  if (existing.activity.queuedCount === nextQueued) return current;
  const nextActivity = { ...existing.activity };
  if (nextQueued === undefined) {
    delete nextActivity.queuedCount;
  } else {
    nextActivity.queuedCount = nextQueued;
  }
  const nextSessions = sessions.slice();
  nextSessions[idx] = { ...existing, activity: nextActivity };
  return { ...(current as object), sessions: nextSessions } as Catalog;
}

export interface IncrementalCatalogFetchResult<Catalog> {
  data: Catalog;
  unchanged?: boolean;
  viaDelta: boolean;
}

/**
 * Prefer incremental `listDelta(sinceRevision)` pagination along complete revision boundaries
 * whenever the cache already holds a valid non-stale catalog snapshot outside a reset window.
 * Automatically adopts server-returned `CatalogFullSyncResponse` without a second round-trip
 * and falls back to `list()` only when delta is unavailable or cannot chain cleanly.
 */
export async function fetchCatalogIncremental<Catalog>(params: {
  list: (options: { signal?: AbortSignal }) => Promise<Catalog>;
  listDelta?: (
    sinceRevision: number,
    options: { signal?: AbortSignal },
  ) => Promise<CatalogDeltaResponse | CatalogFullSyncResponse>;
  currentCached: Catalog | undefined;
  awaitingReset: boolean;
  preferDelta?: boolean;
  signal: AbortSignal;
  activityTracker: CatalogActivityTracker;
}): Promise<IncrementalCatalogFetchResult<Catalog>> {
  const {
    list,
    listDelta,
    currentCached,
    awaitingReset,
    preferDelta = true,
    signal,
    activityTracker,
  } = params;
  const startRevision = !awaitingReset ? readCatalogRevision(currentCached) : undefined;

  if (!preferDelta || !listDelta || currentCached === undefined || startRevision === undefined) {
    return { data: await list({ signal }), viaDelta: false };
  }

  let working: Catalog = currentCached;
  let cursorRevision = startRevision;
  let appliedAny = false;

  for (let page = 0; page < MAX_INCREMENTAL_DELTA_PAGES; page += 1) {
    const response = await listDelta(cursorRevision, { signal });
    signal.throwIfAborted();

    if (isCatalogFullSyncResponse(response)) {
      return {
        data: response as unknown as Catalog,
        viaDelta: false,
      };
    }
    if (!isCatalogDeltaResponse(response)) {
      break;
    }
    if (response.changes.length === 0 && response.revision === cursorRevision) {
      return {
        data: working,
        unchanged: !appliedAny,
        viaDelta: true,
      };
    }
    const next = applyCatalogChangesToSnapshot(working, response, activityTracker);
    if (next === undefined) {
      break;
    }
    working = next;
    appliedAny = true;
    if (response.revision <= cursorRevision) {
      return { data: working, viaDelta: true };
    }
    cursorRevision = response.revision;
    if (!response.hasMore) {
      return { data: working, viaDelta: true };
    }
  }

  return { data: await list({ signal }), viaDelta: false };
}
