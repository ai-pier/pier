import {
  compareIsoTimestamps,
  isSameTransientNotice,
  mergeProjectedActivity,
  reconcileSessionActivitySnapshot,
  type CatalogChangeEntry,
  type CatalogDeltaResponse,
  type CatalogPatchEvent,
  type Session,
  type SessionActivitySnapshot,
  type SessionList,
} from '@ai-pier/core';
import { isCatalogSnapshotStale, readCatalogRevision } from './catalog-dirty.ts';
import type { CatalogActivityTracker } from './catalog-reconcile.ts';

export interface CatalogNormalizedSnapshot {
  revision: number;
  byId: ReadonlyMap<string, Session>;
  orderedIds: readonly string[];
  sessions: readonly Session[];
}

function reconcileIncomingSession(
  incoming: Session,
  existing: Session | undefined,
  revision: number,
  tracker?: CatalogActivityTracker,
): Session {
  if (!tracker) return incoming;
  const tracked = tracker.get(incoming.id);
  if (!tracked) return incoming;
  const incomingSnap: SessionActivitySnapshot = {
    sessionId: incoming.id,
    activity: incoming.activity,
    revision,
    updatedAt: incoming.updatedAt || incoming.activity.since,
  };
  const merged = reconcileSessionActivitySnapshot(tracked, incomingSnap);
  const nextActivity = mergeProjectedActivity(
    existing?.activity ?? incoming.activity,
    merged.activity,
  );
  if (
    nextActivity.state === incoming.activity.state &&
    nextActivity.since === incoming.activity.since &&
    nextActivity.activeTool === incoming.activity.activeTool &&
    nextActivity.queuedCount === incoming.activity.queuedCount &&
    isSameTransientNotice(nextActivity.transientNotice, incoming.activity.transientNotice)
  ) {
    return incoming;
  }
  return { ...incoming, activity: nextActivity };
}

function sortOrderCompare(a: Session, b: Session): number {
  const cmp = compareIsoTimestamps(b.recencyAt || b.updatedAt, a.recencyAt || a.updatedAt);
  if (cmp !== 0) return cmp;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Apply an incremental `CatalogPatchEvent` or `CatalogDeltaResponse` onto an existing
 * cached `SessionList` while preserving 100% of object references (`===`) for every
 * unchanged session.
 *
 * Returns:
 * - `current` (same reference) when the patch is already applied (idempotent) or stale;
 * - a new `SessionList` reusing all unchanged `Session` object references when applied;
 * - `undefined` when there is a revision gap or `fullSyncRequired: true` so the caller
 *   must recover via `sinceRevision` delta fetch or full snapshot sync.
 */
export function applyCatalogChangesToSnapshot<T>(
  current: T | undefined,
  patch: Pick<CatalogPatchEvent, 'baseRevision' | 'revision' | 'changes' | 'fullSyncRequired'>,
  tracker?: CatalogActivityTracker,
): T | undefined {
  if (patch.fullSyncRequired) return undefined;
  if (!current || typeof current !== 'object') return undefined;
  const rawSessions = (current as { sessions?: unknown }).sessions;
  if (!Array.isArray(rawSessions)) return undefined;
  const currentRevision = readCatalogRevision(current);
  if (currentRevision === undefined) return undefined;

  // Idempotent & monotonic: ignore already-applied or out-of-order patches.
  if (patch.revision <= currentRevision) {
    return current;
  }
  // Require an exact baseRevision chain so neither forward gaps nor cross-generation
  // mismatched bases (e.g. a post-reset 1->3 patch against a cached rev 2 snapshot)
  // can merge onto an incompatible baseline.
  if (patch.baseRevision !== currentRevision) {
    return undefined;
  }

  const sessions = rawSessions as Session[];
  if (patch.changes.length === 0) {
    // Never advance client revision on an empty patch when the server revision strictly moved
    // forward; an empty revision-advancing patch may have hidden a visibility/ACL revocation.
    return undefined;
  }

  const indexById = new Map<string, number>();
  for (let i = 0; i < sessions.length; i += 1) {
    indexById.set(sessions[i]!.id, i);
  }

  // Copy only the top-level array shell; every untouched Session object keeps its exact `===` ref.
  let nextSessions: Session[] | undefined;
  const ensureMutable = (): Session[] => {
    if (!nextSessions) nextSessions = sessions.slice();
    return nextSessions;
  };

  let removedCount = 0;
  const removedIndices = new Set<number>();
  const inserted: Session[] = [];
  let needsResort = false;

  for (const change of patch.changes) {
    if (change.op === 'remove') {
      const idx = indexById.get(change.sessionId);
      if (idx !== undefined && !removedIndices.has(idx)) {
        removedIndices.add(idx);
        removedCount += 1;
      }
      continue;
    }

    const idx = indexById.get(change.sessionId);
    const existing = idx !== undefined ? sessions[idx] : undefined;
    const reconciled = reconcileIncomingSession(change.session, existing, patch.revision, tracker);

    if (idx !== undefined && !removedIndices.has(idx)) {
      const target = ensureMutable();
      target[idx] = reconciled;
      if (
        existing &&
        (existing.recencyAt || existing.updatedAt) !==
          (reconciled.recencyAt || reconciled.updatedAt)
      ) {
        needsResort = true;
      }
    } else {
      inserted.push(reconciled);
      needsResort = true;
    }
  }

  let finalSessions: Session[];
  if (removedCount > 0 || inserted.length > 0) {
    const base = nextSessions ?? sessions;
    finalSessions = [];
    for (let i = 0; i < base.length; i += 1) {
      if (!removedIndices.has(i)) finalSessions.push(base[i]!);
    }
    for (const s of inserted) finalSessions.push(s);
  } else if (nextSessions) {
    finalSessions = nextSessions;
  } else {
    return withUpdatedCatalogRevision(current, patch.revision);
  }

  if (needsResort) {
    finalSessions.sort(sortOrderCompare);
  }

  return withUpdatedCatalogRevision(
    { ...(current as object), sessions: finalSessions } as T,
    patch.revision,
  );
}

export function applyCatalogDeltaToSnapshot<T>(
  current: T | undefined,
  delta: CatalogDeltaResponse,
  tracker?: CatalogActivityTracker,
): T | undefined {
  return applyCatalogChangesToSnapshot(current, delta, tracker);
}

function withUpdatedCatalogRevision<T>(value: T, revision: number): T {
  const existingCatalog = (value as { catalog?: Record<string, unknown> }).catalog;
  return {
    ...(value as object),
    catalog: {
      ...(existingCatalog ?? {}),
      revision,
    },
  } as T;
}

/**
 * Normalized external catalog store indexed by session ID (`byId` + `orderedIds`).
 *
 * Designed for fine-grained subscribers (`useSyncExternalStore` / per-ID selectors):
 * applying a single-session patch updates only the mutated entry and retains 100%
 * referential identity (`===`) for all other sessions.
 */
export class NormalizedCatalogStore {
  private revision = 0;
  private byId = new Map<string, Session>();
  private orderedIds: string[] = [];
  private snapshot: CatalogNormalizedSnapshot = {
    revision: 0,
    byId: this.byId,
    orderedIds: this.orderedIds,
    sessions: [],
  };
  private readonly listeners = new Set<() => void>();
  private readonly sessionListeners = new Map<string, Set<() => void>>();

  getSnapshot(): CatalogNormalizedSnapshot {
    return this.snapshot;
  }

  getSession(id: string): Session | undefined {
    return this.byId.get(id);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribeSession(id: string, listener: () => void): () => void {
    let set = this.sessionListeners.get(id);
    if (!set) {
      set = new Set();
      this.sessionListeners.set(id, set);
    }
    set.add(listener);
    return () => {
      const current = this.sessionListeners.get(id);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.sessionListeners.delete(id);
    };
  }

  /**
   * Replace the store from a full `SessionList`, reusing unchanged object references where possible.
   * Rejects older-revision or stale responses within the same catalog generation unless
   * `allowRevisionReset: true` is explicitly passed.
   */
  loadSnapshot(list: SessionList, options?: { allowRevisionReset?: boolean }): boolean {
    const incomingRev = readCatalogRevision(list);
    if (!options?.allowRevisionReset && this.revision > 0) {
      if (isCatalogSnapshotStale(list)) return false;
      if (incomingRev !== undefined && incomingRev < this.revision) return false;
    }
    const rev = incomingRev ?? (options?.allowRevisionReset ? 0 : this.revision);
    const nextById = new Map<string, Session>();
    const nextOrderedIds: string[] = [];
    const nextSessions: Session[] = [];
    const changedIds = new Set<string>();

    for (const incoming of list.sessions) {
      const prev = this.byId.get(incoming.id);
      if (prev === incoming) {
        nextById.set(incoming.id, prev);
        nextSessions.push(prev);
      } else {
        nextById.set(incoming.id, incoming);
        nextSessions.push(incoming);
        changedIds.add(incoming.id);
      }
      nextOrderedIds.push(incoming.id);
    }
    for (const prevId of this.byId.keys()) {
      if (!nextById.has(prevId)) changedIds.add(prevId);
    }

    this.revision = rev;
    this.byId = nextById;
    this.orderedIds = nextOrderedIds;
    this.snapshot = {
      revision: this.revision,
      byId: this.byId,
      orderedIds: this.orderedIds,
      sessions: nextSessions,
    };
    this.notify(changedIds);
    return true;
  }

  /** Apply an incremental patch in place without cloning untouched session objects or maps. */
  applyChanges(
    patch: Pick<CatalogPatchEvent, 'baseRevision' | 'revision' | 'changes' | 'fullSyncRequired'>,
    tracker?: CatalogActivityTracker,
  ): boolean {
    if (patch.fullSyncRequired) return false;
    if (patch.revision <= this.revision) return true;
    if (patch.baseRevision !== this.revision) return false;
    if (patch.changes.length === 0) return false;

    const changedIds = new Set<string>();
    let orderChanged = false;

    for (const change of patch.changes as readonly CatalogChangeEntry[]) {
      if (change.op === 'remove') {
        if (this.byId.delete(change.sessionId)) {
          changedIds.add(change.sessionId);
          orderChanged = true;
        }
        continue;
      }
      const prev = this.byId.get(change.sessionId);
      const next = reconcileIncomingSession(change.session, prev, patch.revision, tracker);
      this.byId.set(change.sessionId, next);
      changedIds.add(change.sessionId);
      if (!prev || (prev.recencyAt || prev.updatedAt) !== (next.recencyAt || next.updatedAt)) {
        orderChanged = true;
      }
    }

    this.revision = patch.revision;
    if (orderChanged) {
      const sorted = [...this.byId.values()].sort(sortOrderCompare);
      this.orderedIds = sorted.map((s) => s.id);
      this.snapshot = {
        revision: this.revision,
        byId: this.byId,
        orderedIds: this.orderedIds,
        sessions: sorted,
      };
    } else {
      const nextSessions = this.orderedIds
        .map((id) => this.byId.get(id))
        .filter((s): s is Session => s !== undefined);
      this.snapshot = {
        revision: this.revision,
        byId: this.byId,
        orderedIds: this.orderedIds,
        sessions: nextSessions,
      };
    }
    this.notify(changedIds);
    return true;
  }

  private notify(changedIds: ReadonlySet<string>): void {
    for (const listener of this.listeners) listener();
    for (const id of changedIds) {
      const subs = this.sessionListeners.get(id);
      if (subs) {
        for (const listener of subs) listener();
      }
    }
  }
}
