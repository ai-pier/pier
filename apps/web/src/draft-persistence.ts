import { hasEphemeralImages, subscribeEphemeralImages, type DraftImage } from './draft-images.ts';
import {
  DEFAULT_DEFER_PERSIST_MS,
  DEFAULT_MAINTENANCE_INTERVAL_MS,
  EMPTY_DRAFT,
  createDraftHotCache,
  isCriticalDraftChange,
  stabilizeDraftSnapshot,
  type SaveDraftOptions,
} from './draft-cache.ts';
import {
  discardOrphanImages,
  enforceDraftSessionLimit,
  isDraftExpired,
  pruneExpiredDrafts,
  writeWithQuotaHandling,
  type MaintenanceContext,
} from './draft-maintenance.ts';
import {
  getDraftAccountScope,
  getDraftStorageNamespace,
  isUnverifiedAccountScope,
  registerBeforeDraftScopeChange,
  selectActiveWorkspaceScope,
  setDraftAccountScope,
  type WorkspaceScopeTransition,
} from './draft-scope.ts';
import {
  PROBE_KEY,
  browserLocalStorage,
  browserSessionStorage,
  browserShareScope,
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
  parseDraftRecord,
  resolveAuthenticatedDraftScope,
  sentDraftId,
  type Draft,
  type DraftAccountIdentity,
  type FailedSendRecord,
  type ResolveDraftScopeInput,
} from './draft-schema.ts';

export type { SaveDraftOptions } from './draft-cache.ts';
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
  deferPersistMs?: number;
  maintenanceIntervalMs?: number;
  onDiscardImages?: (images: readonly DraftImage[]) => Promise<void> | void;
}

export interface DraftStore {
  loadDraft(id: string): Draft;
  loadDraftSnapshot(id: string): Draft;
  saveDraft(id: string, draft: Draft, options?: SaveDraftOptions): void;
  flushPendingDrafts(): void;
  invalidateCache(storageKey?: string): void;
  invalidateCleanCache(): void;
  setStorageSyncActive(active: boolean): void;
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
  const deferPersistMs = options.deferPersistMs ?? DEFAULT_DEFER_PERSIST_MS;
  const maintenanceIntervalMs = options.maintenanceIntervalMs ?? DEFAULT_MAINTENANCE_INTERVAL_MS;
  const onDiscardImages = options.onDiscardImages ?? defaultDiscardImages;
  const memory = new Map<string, string>();
  const volatileMemory = new Map<string, string>();
  const ephemeralListeners = new Set<() => void>();
  const cache = createDraftHotCache();
  let memoryFallback = false;
  let storageSyncActive = false;
  let lastPrimaryStorage: StorageLike | null = null;
  let lastScopePrefix: string | null = null;
  const memoryStorage = createMapStorage(memory);

  const notifyEphemeralChange = () => {
    for (const listener of ephemeralListeners) listener();
  };
  const isEphemeralScope = () => isUnverifiedAccountScope(getScope(), getAccountScope());

  function primary(): StorageLike {
    if (isEphemeralScope() || memoryFallback) return memoryStorage;
    const candidate = resolveStorage(options.storage, browserLocalStorage);
    if (!candidate) {
      memoryFallback = true;
      return memoryStorage;
    }
    return candidate;
  }

  function legacy(): StorageLike | null {
    return isEphemeralScope() ? null : resolveStorage(options.legacyStorage, browserSessionStorage);
  }

  function scopePrefix(): string {
    const shareId = getScope().trim();
    if (shareId) return DRAFT_PREFIX + SHARE_PREFIX + encodeURIComponent(shareId) + ':';
    const accountScope = getAccountScope().trim();
    if (accountScope) return DRAFT_PREFIX + ACCOUNT_PREFIX + encodeURIComponent(accountScope) + ':';
    return DRAFT_PREFIX;
  }

  const storageKey = (id: string) => scopePrefix() + id;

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
    return volatileMemory.has(key) ? (volatileMemory.get(key) ?? null) : safeGetItem(store, key);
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
      return listStorageKeys(store).filter((k) => k.startsWith(DRAFT_PREFIX) && k !== PROBE_KEY);
    } catch {
      if (store !== memoryStorage) memoryFallback = true;
      return [...memory.keys()].filter((k) => k.startsWith(DRAFT_PREFIX) && k !== PROBE_KEY);
    }
  }

  const maintenanceCtx: MaintenanceContext = {
    now,
    maxAgeMs,
    maxSessions,
    maxSingleDraftChars,
    memoryStorage,
    memory,
    volatileMemory,
    getBrowserFallbackStore: () => resolveStorage(options.storage, browserLocalStorage),
    safeGetItem,
    safeRemoveItem,
    safeListDraftKeys,
    onDiscardImages,
    isProtectedKey: (key) => cache.dirty.has(key),
    onEvictedKey: (evictedKey) => {
      if (!cache.dirty.has(evictedKey)) cache.deleteKey(evictedKey);
    },
    onMemoryFallback: () => {
      memoryFallback = true;
    },
  };

  function persistSerializedTo(
    store: StorageLike,
    key: string,
    serialized: string,
    activeScopePrefix: string,
  ): void {
    const legacyStore = legacy();
    const currentNow = now();
    const wasKnown = cache.knownPersisted.has(key);
    const shouldMaintain = cache.shouldRunMaintenance(key, currentNow, maintenanceIntervalMs);
    if (store === memoryStorage) {
      memory.set(key, serialized);
      cache.knownPersisted.add(key);
      if (shouldMaintain) {
        pruneExpiredDrafts(maintenanceCtx, memoryStorage, activeScopePrefix, key);
        enforceDraftSessionLimit(maintenanceCtx, memoryStorage, key, activeScopePrefix);
        cache.markMaintenanceRun(currentNow);
      }
      if (isEphemeralScope()) notifyEphemeralChange();
      return;
    }
    writeWithQuotaHandling(maintenanceCtx, store, legacyStore, key, serialized, activeScopePrefix, {
      wasKnown,
      shouldMaintain,
      onPersisted: (maintained) => {
        cache.knownPersisted.add(key);
        if (maintained) cache.markMaintenanceRun(now());
      },
    });
  }

  function flushPendingDraftsTo(targetStore: StorageLike): void {
    cache.cancelFlushTimer();
    if (cache.dirty.size === 0) return;
    const pending = [...cache.dirty.entries()];
    cache.dirty.clear();
    for (const [key, entry] of pending) {
      const serialized = JSON.stringify(entry.draft);
      persistSerializedTo(targetStore, key, serialized, entry.scopePrefix);
      const current = cache.entries.get(key);
      if (current && current.draft === entry.draft) {
        cache.entries.set(key, { draft: entry.draft, serialized, dirty: false });
      }
    }
  }

  function syncScopeAndStorage(store: StorageLike, currentPrefix: string): void {
    if (lastPrimaryStorage !== null && lastPrimaryStorage !== store) {
      if (cache.dirty.size > 0) flushPendingDraftsTo(lastPrimaryStorage);
      cache.resetAll();
    } else if (lastScopePrefix !== null && lastScopePrefix !== currentPrefix) {
      if (cache.dirty.size > 0) flushPendingDraftsTo(store);
    }
    lastPrimaryStorage = store;
    lastScopePrefix = currentPrefix;
  }

  function writeSerialized(
    key: string,
    serialized: string,
    activeScopePrefix: string = scopePrefix(),
  ): void {
    const store = primary();
    syncScopeAndStorage(store, activeScopePrefix);
    persistSerializedTo(store, key, serialized, activeScopePrefix);
  }

  function flushPendingDrafts(): void {
    const store = lastPrimaryStorage ?? primary();
    flushPendingDraftsTo(store);
  }

  function migrateFromLegacy(key: string): string | null {
    const legacyStore = legacy();
    if (!legacyStore) return null;
    const raw = safeGetItem(legacyStore, key);
    if (raw === null) return null;
    const currentNow = now();
    const parsed = parseDraftRecord(raw);
    if (!parsed) return raw;
    if (isDraftExpired(parsed.updatedAt, currentNow, maxAgeMs)) {
      safeRemoveItem(legacyStore, key);
      if (parsed.images?.length) discardOrphanImages(maintenanceCtx, primary(), parsed.images);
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

  function expireCachedEntry(key: string, store: StorageLike, draft: Draft): Draft {
    cache.deleteKey(key);
    volatileMemory.delete(key);
    safeRemoveItem(store, key);
    cache.entries.set(key, { draft: EMPTY_DRAFT, serialized: null, dirty: false });
    if (draft.images?.length) discardOrphanImages(maintenanceCtx, store, draft.images);
    return EMPTY_DRAFT;
  }

  function readAndCacheFromStorage(key: string, store: StorageLike): Draft {
    let raw = readPrimaryItem(store, key);
    if (raw === null) raw = migrateFromLegacy(key);
    const prev = cache.entries.get(key)?.draft;
    if (!raw) {
      cache.entries.set(key, { draft: EMPTY_DRAFT, serialized: null, dirty: false });
      return EMPTY_DRAFT;
    }
    const parsed = parseDraftRecord(raw);
    if (!parsed) {
      volatileMemory.delete(key);
      safeRemoveItem(store, key);
      cache.entries.set(key, { draft: EMPTY_DRAFT, serialized: null, dirty: false });
      cache.knownPersisted.delete(key);
      return EMPTY_DRAFT;
    }
    if (isDraftExpired(parsed.updatedAt, now(), maxAgeMs)) {
      return expireCachedEntry(key, store, parsed);
    }
    const stabilized = stabilizeDraftSnapshot(prev, parsed);
    cache.entries.set(key, { draft: stabilized, serialized: raw, dirty: false });
    if (!volatileMemory.has(key)) cache.knownPersisted.add(key);
    return stabilized;
  }

  function loadInternal(id: string, trustCleanCache: boolean): Draft {
    const prefix = scopePrefix();
    const key = prefix + id;
    const store = primary();
    syncScopeAndStorage(store, prefix);
    const cached = cache.entries.get(key);
    if (cached) {
      if (cached.dirty || (trustCleanCache && storageSyncActive)) {
        return isDraftExpired(cached.draft.updatedAt, now(), maxAgeMs)
          ? expireCachedEntry(key, store, cached.draft)
          : cached.draft;
      }
      if (readPrimaryItem(store, key) === cached.serialized) {
        return isDraftExpired(cached.draft.updatedAt, now(), maxAgeMs)
          ? expireCachedEntry(key, store, cached.draft)
          : cached.draft;
      }
    }
    return readAndCacheFromStorage(key, store);
  }

  const loadDraftSnapshot = (id: string) => loadInternal(id, true);
  const loadDraft = (id: string) => loadInternal(id, false);

  function saveDraft(id: string, draft: Draft, saveOptions?: SaveDraftOptions): void {
    const prefix = scopePrefix();
    const key = prefix + id;
    const store = primary();
    syncScopeAndStorage(store, prefix);
    const legacyStore = legacy();
    if (!hasDraftContent(draft)) {
      cache.deleteKey(key);
      if (id.startsWith(SENT_PREFIX)) cache.clearSent();
      cache.entries.set(key, { draft: EMPTY_DRAFT, serialized: null, dirty: false });
      const hadMem = memory.has(key);
      const hadVolatile = volatileMemory.delete(key);
      safeRemoveItem(store, key);
      safeRemoveItem(legacyStore, key);
      const deletedMem = memory.delete(key);
      if ((hadMem || hadVolatile || deletedMem) && isEphemeralScope()) notifyEphemeralChange();
      return;
    }

    const prev = cache.entries.get(key)?.draft;
    const stamped = stabilizeDraftSnapshot(prev, { ...draft, updatedAt: now() });
    const defer =
      saveOptions?.deferPersist === true &&
      store !== memoryStorage &&
      !isCriticalDraftChange(prev, stamped);

    if (defer) {
      cache.entries.set(key, { draft: stamped, serialized: null, dirty: true });
      cache.dirty.set(key, { draft: stamped, scopePrefix: prefix });
      cache.ensurePageFlushListeners(flushPendingDrafts);
      cache.scheduleFlush(flushPendingDrafts, deferPersistMs);
      return;
    }

    cache.dirty.delete(key);
    if (cache.dirty.size === 0) cache.cancelFlushTimer();
    const serialized = JSON.stringify(stamped);
    persistSerializedTo(store, key, serialized, prefix);
    cache.entries.set(key, { draft: stamped, serialized, dirty: false });
    if (id.startsWith(SENT_PREFIX)) cache.clearSent();
  }

  function sentDrafts(id: string): string[] {
    const prefix = scopePrefix();
    const sentPrefix = prefix + SENT_PREFIX + encodeURIComponent(id) + ':';
    const store = primary();
    syncScopeAndStorage(store, prefix);
    const currentNow = now();
    if (storageSyncActive) {
      const cached = cache.sentByPrefix.get(sentPrefix);
      if (cached && currentNow < cached.earliestExpiryAt) return cached.ids;
    }
    const legacyStore = legacy();
    const found = new Set<string>();
    let earliestExpiryAt = Number.POSITIVE_INFINITY;

    const collect = (source: StorageLike | null, migrate: boolean) => {
      for (const key of safeListDraftKeys(source)) {
        if (!key.startsWith(sentPrefix)) continue;
        const raw = safeGetItem(source, key);
        if (!raw) continue;
        const parsed = parseDraftRecord(raw);
        if (!parsed || isDraftExpired(parsed.updatedAt, currentNow, maxAgeMs)) {
          safeRemoveItem(source, key);
          cache.deleteKey(key);
          if (parsed?.images?.length) discardOrphanImages(maintenanceCtx, store, parsed.images);
          continue;
        }
        if (parsed.updatedAt !== undefined) {
          earliestExpiryAt = Math.min(earliestExpiryAt, parsed.updatedAt + maxAgeMs);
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
      if (!parsed || isDraftExpired(parsed.updatedAt, currentNow, maxAgeMs)) {
        volatileMemory.delete(key);
        cache.deleteKey(key);
        continue;
      }
      if (parsed.updatedAt !== undefined) {
        earliestExpiryAt = Math.min(earliestExpiryAt, parsed.updatedAt + maxAgeMs);
      }
      found.add(key.slice(prefix.length));
    }
    const ids = [...found];
    if (storageSyncActive) {
      cache.sentByPrefix.set(sentPrefix, { ids, earliestExpiryAt });
    }
    return ids;
  }

  function readScopedRaw(logicalId: string): string | null {
    const prefix = scopePrefix();
    const key = prefix + logicalId;
    const store = primary();
    syncScopeAndStorage(store, prefix);
    const currentNow = now();
    const existing = readPrimaryItem(store, key);
    if (existing !== null) {
      const meta = extractStoredMeta(existing);
      if (isDraftExpired(meta.updatedAt, currentNow, maxAgeMs)) {
        volatileMemory.delete(key);
        safeRemoveItem(store, key);
        cache.deleteKey(key);
        if (meta.images.length) discardOrphanImages(maintenanceCtx, store, meta.images);
        return null;
      }
      return existing;
    }
    const legacyStore = legacy();
    const legacyRaw = safeGetItem(legacyStore, key);
    if (legacyRaw === null) return null;
    const meta = extractStoredMeta(legacyRaw);
    if (isDraftExpired(meta.updatedAt, currentNow, maxAgeMs)) {
      safeRemoveItem(legacyStore, key);
      if (meta.images.length) discardOrphanImages(maintenanceCtx, store, meta.images);
      return null;
    }
    try {
      const parsed = JSON.parse(legacyRaw) as Record<string, unknown>;
      const stamped = JSON.stringify({
        ...parsed,
        updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : currentNow,
      });
      writeSerialized(key, stamped, prefix);
      safeRemoveItem(legacyStore, key);
      return stamped;
    } catch {
      return legacyRaw;
    }
  }

  function writeScopedRaw(logicalId: string, raw: string): void {
    const prefix = scopePrefix();
    const key = prefix + logicalId;
    cache.deleteKey(key);
    writeSerialized(key, raw, prefix);
  }

  function removeScopedRaw(logicalId: string): void {
    const key = storageKey(logicalId);
    cache.deleteKey(key);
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
    for (const key of memory.keys()) if (key.startsWith(prefix)) return true;
    for (const key of volatileMemory.keys()) if (key.startsWith(prefix)) return true;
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
    loadDraftSnapshot,
    saveDraft,
    flushPendingDrafts,
    invalidateCache: (key?: string) => cache.invalidate(key),
    invalidateCleanCache: () => cache.invalidateClean(),
    setStorageSyncActive: (active: boolean) => {
      storageSyncActive = active;
    },
    sentDrafts,
    sentDraftId,
    storageKey,
    pruneExpired: () => pruneExpiredDrafts(maintenanceCtx, primary(), scopePrefix()),
    isUsingMemoryFallback: () => memoryFallback || volatileMemory.size > 0,
    hasInMemoryDrafts,
    subscribeEphemeralChange,
    readScopedRaw,
    writeScopedRaw,
    removeScopedRaw,
  };
}

export const defaultDraftStore = createDraftStore();
registerBeforeDraftScopeChange(() => defaultDraftStore.flushPendingDrafts());

export const hasUnsavedEphemeralDrafts = (accountScope?: string) =>
  defaultDraftStore.hasInMemoryDrafts(accountScope);
export const loadDraft = (id: string) => defaultDraftStore.loadDraft(id);
export const loadDraftSnapshot = (id: string) => defaultDraftStore.loadDraftSnapshot(id);
export const saveDraft = (id: string, draft: Draft, options?: SaveDraftOptions) =>
  defaultDraftStore.saveDraft(id, draft, options);
export const flushPendingDrafts = () => defaultDraftStore.flushPendingDrafts();
export const invalidateDraftCache = (storageKey?: string) =>
  defaultDraftStore.invalidateCache(storageKey);
export const invalidateCleanDraftCache = () => defaultDraftStore.invalidateCleanCache();
export const setDraftStorageSyncActive = (active: boolean) =>
  defaultDraftStore.setStorageSyncActive(active);
export const sentDrafts = (id: string) => defaultDraftStore.sentDrafts(id);
