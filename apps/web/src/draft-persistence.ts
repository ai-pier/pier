import { hasEphemeralImages, subscribeEphemeralImages, type DraftImage } from './draft-images.ts';
import {
  getDraftAccountScope,
  getDraftStorageNamespace,
  isUnverifiedAccountScope,
  selectActiveWorkspaceScope,
  setDraftAccountScope,
  type WorkspaceScopeTransition,
} from './draft-scope.ts';
import {
  PROBE_KEY,
  browserLocalStorage,
  browserSessionStorage,
  browserShareScope,
  canWriteProbe,
  createMapStorage,
  defaultDiscardImages,
  listStorageKeys,
  resolveStorage,
  type StorageLike,
} from './draft-storage.ts';
import {
  ACCOUNT_PREFIX,
  DRAFT_PREFIX,
  SENT_PREFIX,
  SHARE_PREFIX,
  extractStoredMeta,
  formatDraftAccountScope,
  hasDraftContent,
  isEphemeralDraftAccountScope,
  isKeyInDraftScope,
  isNewSessionStorageKey,
  isQuotaExceededError,
  isSentStorageKey,
  parseDraftRecord,
  resolveAuthenticatedDraftScope,
  sentDraftId,
  type Draft,
  type DraftAccountIdentity,
  type FailedSendRecord,
  type ResolveDraftScopeInput,
} from './draft-schema.ts';

export type { StorageLike } from './draft-storage.ts';
export {
  getDraftAccountScope,
  getDraftStorageNamespace,
  isUnverifiedAccountScope,
  selectActiveWorkspaceScope,
  setDraftAccountScope,
  type WorkspaceScopeTransition,
} from './draft-scope.ts';
export {
  ACCOUNT_PREFIX,
  DRAFT_PREFIX,
  EPHEMERAL_ACCOUNT_PREFIX,
  formatDraftAccountScope,
  isEphemeralDraftAccountScope,
  isQuotaExceededError,
  parseDraftImages,
  parseFailedSend,
  resolveAuthenticatedDraftScope,
  sentDraftId,
  type Draft,
  type DraftAccountIdentity,
  type FailedSendRecord,
  type ResolveDraftScopeInput,
} from './draft-schema.ts';

export const MAX_DRAFT_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_DRAFT_SESSIONS = 50;
export const MAX_SINGLE_DRAFT_CHARS = 512 * 1024;

export interface DraftStoreOptions {
  storage?: StorageLike | null | (() => StorageLike | null);
  legacyStorage?: StorageLike | null | (() => StorageLike | null);
  getScope?: () => string;
  getAccountScope?: () => string;
  now?: () => number;
  maxAgeMs?: number;
  maxSessions?: number;
  maxSingleDraftChars?: number;
  onDiscardImages?: (images: readonly DraftImage[]) => Promise<void> | void;
}

export interface DraftStore {
  loadDraft(id: string): Draft;
  saveDraft(id: string, draft: Draft): void;
  sentDrafts(id: string): string[];
  sentDraftId(id: string, requestId: string): string;
  storageKey(id: string): string;
  pruneExpired(): number;
  isUsingMemoryFallback(): boolean;
  hasInMemoryDrafts(accountScope?: string): boolean;
  subscribeEphemeralChange(listener: () => void): () => void;
  readScopedRaw(logicalId: string): string | null;
  writeScopedRaw(logicalId: string, raw: string): void;
  removeScopedRaw(logicalId: string): void;
}

export function createDraftStore(options: DraftStoreOptions = {}): DraftStore {
  const getScope = options.getScope ?? browserShareScope;
  const getAccountScope = options.getAccountScope ?? getDraftAccountScope;
  const now = options.now ?? (() => Date.now());
  const maxAgeMs = options.maxAgeMs ?? MAX_DRAFT_AGE_MS;
  const maxSessions = options.maxSessions ?? MAX_DRAFT_SESSIONS;
  const maxSingleDraftChars = options.maxSingleDraftChars ?? MAX_SINGLE_DRAFT_CHARS;
  const onDiscardImages = options.onDiscardImages ?? defaultDiscardImages;
  const memory = new Map<string, string>();
  const volatileMemory = new Map<string, string>();
  const ephemeralListeners = new Set<() => void>();
  let memoryFallback = false;
  const memoryStorage = createMapStorage(memory);

  function notifyEphemeralChange(): void {
    for (const listener of ephemeralListeners) listener();
  }

  function isEphemeralScope(): boolean {
    return isUnverifiedAccountScope(getScope(), getAccountScope());
  }

  function primary(): StorageLike {
    if (isEphemeralScope()) return memoryStorage;
    if (memoryFallback) return memoryStorage;
    const candidate = resolveStorage(options.storage, browserLocalStorage);
    if (!candidate) {
      memoryFallback = true;
      return memoryStorage;
    }
    return candidate;
  }

  function legacy(): StorageLike | null {
    if (isEphemeralScope()) return null;
    return resolveStorage(options.legacyStorage, browserSessionStorage);
  }

  function scopePrefix(): string {
    const shareId = getScope().trim();
    if (shareId) return DRAFT_PREFIX + SHARE_PREFIX + encodeURIComponent(shareId) + ':';
    const accountScope = getAccountScope().trim();
    if (accountScope) return DRAFT_PREFIX + ACCOUNT_PREFIX + encodeURIComponent(accountScope) + ':';
    return DRAFT_PREFIX;
  }

  function storageKey(id: string): string {
    return scopePrefix() + id;
  }

  function safeGetItem(store: StorageLike | null, key: string): string | null {
    if (!store) return null;
    try {
      return store.getItem(key);
    } catch {
      if (store !== memoryStorage) memoryFallback = true;
      return memory.get(key) ?? null;
    }
  }

  function readPrimaryItem(store: StorageLike, key: string): string | null {
    if (volatileMemory.has(key)) return volatileMemory.get(key) ?? null;
    return safeGetItem(store, key);
  }

  function safeRemoveItem(store: StorageLike | null, key: string): void {
    if (!store) return;
    try {
      store.removeItem(key);
    } catch {
      if (store !== memoryStorage) memoryFallback = true;
    }
  }

  function safeListDraftKeys(store: StorageLike | null): string[] {
    if (!store) return [];
    try {
      return listStorageKeys(store).filter(
        (key) => key.startsWith(DRAFT_PREFIX) && key !== PROBE_KEY,
      );
    } catch {
      if (store !== memoryStorage) memoryFallback = true;
      return [...memory.keys()].filter((key) => key.startsWith(DRAFT_PREFIX) && key !== PROBE_KEY);
    }
  }

  function isExpired(updatedAt: number | undefined, currentNow: number): boolean {
    return updatedAt !== undefined && currentNow - updatedAt > maxAgeMs;
  }

  function discardOrphanImages(store: StorageLike, candidates: readonly DraftImage[]): void {
    if (!candidates.length) return;
    const activeKeys = new Set<string>();
    const scanStore = (target: StorageLike | null) => {
      for (const key of safeListDraftKeys(target)) {
        const raw = safeGetItem(target, key);
        if (!raw) continue;
        for (const image of extractStoredMeta(raw).images) activeKeys.add(image.key);
      }
    };
    scanStore(store);
    if (store === memoryStorage) {
      scanStore(resolveStorage(options.storage, browserLocalStorage));
    }
    for (const raw of volatileMemory.values()) {
      for (const image of extractStoredMeta(raw).images) activeKeys.add(image.key);
    }
    const orphans = candidates.filter((image) => !activeKeys.has(image.key));
    if (orphans.length) void onDiscardImages(orphans);
  }

  function pruneExpiredOn(store: StorageLike, protectedKey?: string): number {
    const currentNow = now();
    const prefix = scopePrefix();
    const evictedImages: DraftImage[] = [];
    let removed = 0;
    for (const key of safeListDraftKeys(store)) {
      if (key === protectedKey || !isKeyInDraftScope(key, prefix)) continue;
      const raw = safeGetItem(store, key);
      if (!raw) continue;
      const meta = extractStoredMeta(raw);
      if (isExpired(meta.updatedAt, currentNow)) {
        safeRemoveItem(store, key);
        removed++;
        if (meta.images.length) evictedImages.push(...meta.images);
      }
    }
    for (const [key, raw] of volatileMemory) {
      if (key === protectedKey || !isKeyInDraftScope(key, prefix)) continue;
      const meta = extractStoredMeta(raw);
      if (isExpired(meta.updatedAt, currentNow)) {
        volatileMemory.delete(key);
        removed++;
        if (meta.images.length) evictedImages.push(...meta.images);
      }
    }
    if (evictedImages.length) discardOrphanImages(store, evictedImages);
    return removed;
  }

  function rankedEvictionCandidates(
    store: StorageLike,
    protectedKey: string,
    options?: { excludeInFlight?: boolean },
  ): Array<{ key: string; raw: string; updatedAt: number; images: DraftImage[] }> {
    const prefix = scopePrefix();
    const excludeInFlight = options?.excludeInFlight === true;
    const entries: Array<{ key: string; raw: string; updatedAt: number; images: DraftImage[] }> =
      [];
    for (const key of safeListDraftKeys(store)) {
      if (key === protectedKey || !isKeyInDraftScope(key, prefix)) continue;
      if (isSentStorageKey(key) || isNewSessionStorageKey(key)) continue;
      const raw = safeGetItem(store, key);
      if (!raw) continue;
      const meta = extractStoredMeta(raw);
      if (excludeInFlight && meta.hasRequestId) continue;
      entries.push({ key, raw, updatedAt: meta.updatedAt ?? 0, images: meta.images });
    }
    entries.sort((a, b) => a.updatedAt - b.updatedAt || (a.key < b.key ? -1 : 1));
    return entries;
  }

  function enforceSessionLimit(store: StorageLike, protectedKey: string): void {
    const sessionEntries = rankedEvictionCandidates(store, protectedKey, { excludeInFlight: true });
    const totalCount =
      sessionEntries.length +
      (!isSentStorageKey(protectedKey) &&
      !isNewSessionStorageKey(protectedKey) &&
      safeGetItem(store, protectedKey) !== null
        ? 1
        : 0);
    const overflow = totalCount - maxSessions;
    if (overflow <= 0) return;
    const evictedImages: DraftImage[] = [];
    for (let index = 0; index < overflow && index < sessionEntries.length; index++) {
      const target = sessionEntries[index]!;
      safeRemoveItem(store, target.key);
      if (target.images.length) evictedImages.push(...target.images);
    }
    if (evictedImages.length) discardOrphanImages(store, evictedImages);
  }

  function writeSerialized(key: string, serialized: string): void {
    const store = primary();
    const legacyStore = legacy();
    if (store === memoryStorage) {
      memory.set(key, serialized);
      pruneExpiredOn(memoryStorage, key);
      enforceSessionLimit(memoryStorage, key);
      if (isEphemeralScope()) notifyEphemeralChange();
      return;
    }

    if (serialized.length > maxSingleDraftChars) {
      volatileMemory.set(key, serialized);
      return;
    }

    const attempt = (): boolean => {
      try {
        store.setItem(key, serialized);
        return true;
      } catch (error) {
        if (!isQuotaExceededError(error)) {
          memoryFallback = true;
          memory.set(key, serialized);
          return true;
        }
        return false;
      }
    };

    if (attempt()) {
      volatileMemory.delete(key);
      safeRemoveItem(legacyStore, key);
      pruneExpiredOn(store, key);
      enforceSessionLimit(store, key);
      return;
    }

    // QuotaExceededError: check expired ordinary drafts first, then LRU ordinary
    // non-in-flight drafts in the current scope only. Evictions are backed up and
    // rolled back if the write still fails, and IndexedDB images are discarded only
    // after the replacement write succeeds.
    const currentNow = now();
    const eligible = rankedEvictionCandidates(store, key, { excludeInFlight: true });
    const expiredFirst = [
      ...eligible.filter((entry) => isExpired(entry.updatedAt, currentNow)),
      ...eligible.filter((entry) => !isExpired(entry.updatedAt, currentNow)),
    ];

    if (!expiredFirst.length) {
      if (!canWriteProbe(store)) {
        memoryFallback = true;
        memory.set(key, serialized);
      } else {
        volatileMemory.set(key, serialized);
      }
      return;
    }

    const removed: Array<{ key: string; raw: string; images: DraftImage[] }> = [];
    for (const candidate of expiredFirst) {
      safeRemoveItem(store, candidate.key);
      removed.push(candidate);
      if (attempt()) {
        volatileMemory.delete(key);
        safeRemoveItem(legacyStore, key);
        const evictedImages = removed.flatMap((entry) => entry.images);
        if (evictedImages.length) discardOrphanImages(store, evictedImages);
        enforceSessionLimit(store, key);
        return;
      }
    }

    // Write still failed (e.g. single draft exceeds storage item limit or protected
    // records occupy quota): restore every temporarily removed record untouched and
    // fall back to in-memory storage without discarding any IndexedDB attachments.
    for (const entry of removed) {
      try {
        store.setItem(entry.key, entry.raw);
      } catch {
        /* best-effort rollback */
      }
    }

    if (!canWriteProbe(store) && !canWriteProbe(store, serialized)) {
      memoryFallback = true;
      memory.set(key, serialized);
      return;
    }
    volatileMemory.set(key, serialized);
  }

  function migrateFromLegacy(key: string): string | null {
    const legacyStore = legacy();
    if (!legacyStore) return null;
    const raw = safeGetItem(legacyStore, key);
    if (raw === null) return null;
    const currentNow = now();
    const parsed = parseDraftRecord(raw);
    if (parsed) {
      if (isExpired(parsed.updatedAt, currentNow)) {
        safeRemoveItem(legacyStore, key);
        if (parsed.images?.length) discardOrphanImages(primary(), parsed.images);
        return null;
      }
      const migrated = JSON.stringify({ ...parsed, updatedAt: parsed.updatedAt ?? currentNow });
      try {
        writeSerialized(key, migrated);
        safeRemoveItem(legacyStore, key);
        return migrated;
      } catch {
        return raw;
      }
    }
    return raw;
  }

  function loadDraft(id: string): Draft {
    const key = storageKey(id);
    const store = primary();
    let raw = readPrimaryItem(store, key);
    if (raw === null) raw = migrateFromLegacy(key);
    if (!raw) return { text: '' };
    const parsed = parseDraftRecord(raw);
    if (!parsed) {
      volatileMemory.delete(key);
      safeRemoveItem(store, key);
      return { text: '' };
    }
    if (isExpired(parsed.updatedAt, now())) {
      volatileMemory.delete(key);
      safeRemoveItem(store, key);
      if (parsed.images?.length) discardOrphanImages(store, parsed.images);
      return { text: '' };
    }
    return parsed;
  }

  function saveDraft(id: string, draft: Draft): void {
    const key = storageKey(id);
    const store = primary();
    const legacyStore = legacy();
    if (!hasDraftContent(draft)) {
      const hadMem = memory.has(key);
      const hadVolatile = volatileMemory.delete(key);
      safeRemoveItem(store, key);
      safeRemoveItem(legacyStore, key);
      const deletedMem = memory.delete(key);
      if ((hadMem || hadVolatile || deletedMem) && isEphemeralScope()) notifyEphemeralChange();
      return;
    }
    writeSerialized(key, JSON.stringify({ ...draft, updatedAt: now() } satisfies Draft));
  }

  function sentDrafts(id: string): string[] {
    const prefix = scopePrefix();
    const sentPrefix = prefix + SENT_PREFIX + encodeURIComponent(id) + ':';
    const store = primary();
    const legacyStore = legacy();
    const currentNow = now();
    const found = new Set<string>();

    const collect = (source: StorageLike | null, migrate: boolean) => {
      for (const key of safeListDraftKeys(source)) {
        if (!key.startsWith(sentPrefix)) continue;
        const raw = safeGetItem(source, key);
        if (!raw) continue;
        const parsed = parseDraftRecord(raw);
        if (!parsed || isExpired(parsed.updatedAt, currentNow)) {
          safeRemoveItem(source, key);
          if (parsed?.images?.length) discardOrphanImages(store, parsed.images);
          continue;
        }
        if (migrate && safeGetItem(store, key) === null) migrateFromLegacy(key);
        found.add(key.slice(prefix.length));
      }
    };

    collect(store, false);
    if (legacyStore && legacyStore !== store) collect(legacyStore, true);
    for (const [key, raw] of volatileMemory) {
      if (!key.startsWith(sentPrefix)) continue;
      const parsed = parseDraftRecord(raw);
      if (!parsed || isExpired(parsed.updatedAt, currentNow)) {
        volatileMemory.delete(key);
        continue;
      }
      found.add(key.slice(prefix.length));
    }
    return [...found];
  }

  function readScopedRaw(logicalId: string): string | null {
    const key = storageKey(logicalId);
    const store = primary();
    const currentNow = now();
    const existing = readPrimaryItem(store, key);
    if (existing !== null) {
      const meta = extractStoredMeta(existing);
      if (isExpired(meta.updatedAt, currentNow)) {
        volatileMemory.delete(key);
        safeRemoveItem(store, key);
        if (meta.images.length) discardOrphanImages(store, meta.images);
        return null;
      }
      return existing;
    }
    const legacyStore = legacy();
    const legacyRaw = safeGetItem(legacyStore, key);
    if (legacyRaw === null) return null;
    const meta = extractStoredMeta(legacyRaw);
    if (isExpired(meta.updatedAt, currentNow)) {
      safeRemoveItem(legacyStore, key);
      if (meta.images.length) discardOrphanImages(store, meta.images);
      return null;
    }
    try {
      const parsed = JSON.parse(legacyRaw) as Record<string, unknown>;
      const stamped = JSON.stringify({
        ...parsed,
        updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : currentNow,
      });
      writeSerialized(key, stamped);
      safeRemoveItem(legacyStore, key);
      return stamped;
    } catch {
      return legacyRaw;
    }
  }

  function writeScopedRaw(logicalId: string, raw: string): void {
    writeSerialized(storageKey(logicalId), raw);
  }

  function removeScopedRaw(logicalId: string): void {
    const key = storageKey(logicalId);
    const hadMem = memory.has(key);
    const hadVolatile = volatileMemory.delete(key);
    safeRemoveItem(primary(), key);
    safeRemoveItem(legacy(), key);
    const deletedMem = memory.delete(key);
    if ((hadMem || hadVolatile || deletedMem) && isEphemeralScope()) notifyEphemeralChange();
  }

  function hasInMemoryDrafts(targetAccountScope?: string): boolean {
    const scope = (targetAccountScope ?? getAccountScope()).trim();
    if (!scope) return false;
    const prefix = DRAFT_PREFIX + ACCOUNT_PREFIX + encodeURIComponent(scope) + ':';
    for (const key of memory.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    for (const key of volatileMemory.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return isEphemeralDraftAccountScope(scope) && hasEphemeralImages(scope);
  }

  function subscribeEphemeralChange(listener: () => void): () => void {
    ephemeralListeners.add(listener);
    const unsubscribeImages = subscribeEphemeralImages(listener);
    return () => {
      ephemeralListeners.delete(listener);
      unsubscribeImages();
    };
  }

  return {
    loadDraft,
    saveDraft,
    sentDrafts,
    sentDraftId,
    storageKey,
    pruneExpired: () => pruneExpiredOn(primary()),
    isUsingMemoryFallback: () => memoryFallback || volatileMemory.size > 0,
    hasInMemoryDrafts,
    subscribeEphemeralChange,
    readScopedRaw,
    writeScopedRaw,
    removeScopedRaw,
  };
}

export const defaultDraftStore = createDraftStore();

export function hasUnsavedEphemeralDrafts(accountScope?: string): boolean {
  return defaultDraftStore.hasInMemoryDrafts(accountScope);
}

export function loadDraft(id: string): Draft {
  return defaultDraftStore.loadDraft(id);
}

export function saveDraft(id: string, draft: Draft): void {
  defaultDraftStore.saveDraft(id, draft);
}

export function sentDrafts(id: string): string[] {
  return defaultDraftStore.sentDrafts(id);
}
