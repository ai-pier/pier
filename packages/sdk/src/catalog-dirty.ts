/**
 * Tracks directory-level catalog dirtiness received via SSE (`onCatalog` and
 * `session.*` events) so deferred `catalogBatchMs` drains can skip redundant
 * refetches when an intervening explicit catalog read (e.g. pull-to-refresh)
 * already satisfied the authoritative server revision and discovered sessions.
 */
export function readCatalogRevision(snapshot: unknown): number | undefined {
  if (!snapshot || typeof snapshot !== 'object' || !('catalog' in snapshot)) return undefined;
  const meta = (snapshot as { catalog?: unknown }).catalog;
  if (!meta || typeof meta !== 'object') return undefined;
  const record = meta as { revision?: unknown; refreshState?: unknown };
  if (record.refreshState === 'stale') return undefined;
  return typeof record.revision === 'number' && Number.isSafeInteger(record.revision)
    ? record.revision
    : undefined;
}

export function isCatalogSnapshotStale(snapshot: unknown): boolean {
  if (!snapshot || typeof snapshot !== 'object' || !('catalog' in snapshot)) return false;
  const meta = (snapshot as { catalog?: unknown }).catalog;
  return Boolean(
    meta &&
    typeof meta === 'object' &&
    (meta as { refreshState?: unknown }).refreshState === 'stale',
  );
}

/**
 * True when committing `incoming` over `currentCached` within the same catalog generation
 * would regress the authoritative revision (or overwrite a fresh snapshot with a stale one).
 */
export function isCatalogRevisionRegressed(currentCached: unknown, incoming: unknown): boolean {
  const cachedRev = readCatalogRevision(currentCached);
  if (cachedRev === undefined) return false;
  const incomingRev = readCatalogRevision(incoming);
  if (incomingRev !== undefined) return incomingRev < cachedRev;
  return isCatalogSnapshotStale(incoming);
}

function catalogContainsAllSessionIds(snapshot: unknown, ids: ReadonlySet<string>): boolean {
  if (ids.size === 0) return true;
  if (!snapshot || typeof snapshot !== 'object' || !('sessions' in snapshot)) return false;
  const rawSessions = (snapshot as { sessions?: unknown }).sessions;
  if (!Array.isArray(rawSessions)) return false;
  const present = new Set<string>();
  for (const item of rawSessions) {
    if (item && typeof item === 'object' && 'id' in item) {
      const id = (item as { id?: unknown }).id;
      if (typeof id === 'string') present.add(id);
    }
  }
  for (const id of ids) {
    if (!present.has(id)) return false;
  }
  return true;
}

export class CatalogDirtyTracker {
  private pendingRevision: number | undefined;
  private pendingUnversionedToken: number | undefined;
  private readonly pendingDiscoveredIds = new Set<string>();

  /** Record a server-versioned `catalog` SSE notification. Returns true if cache is not yet caught up. */
  markCatalogRevision(
    revision: number | undefined,
    cachedSnapshot: unknown,
    currentFetchToken: number,
  ): boolean {
    if (typeof revision === 'number' && Number.isSafeInteger(revision)) {
      const cachedRev = readCatalogRevision(cachedSnapshot);
      if (
        cachedRev !== undefined &&
        cachedRev >= revision &&
        this.pendingUnversionedToken === undefined &&
        catalogContainsAllSessionIds(cachedSnapshot, this.pendingDiscoveredIds)
      ) {
        return false;
      }
      this.pendingRevision =
        this.pendingRevision === undefined ? revision : Math.max(this.pendingRevision, revision);
      return true;
    }
    this.pendingUnversionedToken = currentFetchToken;
    return true;
  }

  /** Record a `session.discovered` event so it is satisfied once cached sessions contain that ID. */
  markSessionDiscovered(sessionId: string): void {
    this.pendingDiscoveredIds.add(sessionId);
  }

  /** Record an unversioned catalog mutation (`session.updated`, `session.removed`, unpatched activity). */
  markUnversioned(currentFetchToken: number): void {
    this.pendingUnversionedToken = currentFetchToken;
  }

  /** True when the current cache and completed catalog fetch already cover all queued SSE dirt. */
  isSatisfiedBy(cachedSnapshot: unknown, completedFetchStartToken: number): boolean {
    if (this.pendingRevision !== undefined) {
      const cachedRev = readCatalogRevision(cachedSnapshot);
      if (cachedRev === undefined || cachedRev < this.pendingRevision) return false;
    }
    if (
      this.pendingUnversionedToken !== undefined &&
      completedFetchStartToken <= this.pendingUnversionedToken
    ) {
      return false;
    }
    if (!catalogContainsAllSessionIds(cachedSnapshot, this.pendingDiscoveredIds)) {
      return false;
    }
    return true;
  }

  clear(): void {
    this.pendingRevision = undefined;
    this.pendingUnversionedToken = undefined;
    this.pendingDiscoveredIds.clear();
  }
}
