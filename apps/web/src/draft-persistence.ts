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
  let lastPrimaryStorage: StorageLike | null = null;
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

  function syncPrimaryStorage(store: StorageLike): void {
    if (lastPrimaryStorage !== null && lastPrimaryStorage !== store) {
      cache.resetAll();
    }
    lastPrimaryStorage = store;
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
    onEvictedKey: (evictedKey) => cache.deleteKey(evictedKey),
    onMemoryFallback: () => {
      memoryFallback = true;
    },
  };

  function writeSerialized(
    key: string,
    serialized: string,
    activeScopePrefix: string = scopePrefix(),
  ): void {
    const store = primary();
    syncPrimaryStorage(store);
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

  function flushPendingDrafts(): void {
    cache.cancelFlushTimer();
    if (cache.dirty.size === 0) return;
    const pending = [...cache.dirty.entries()];
    cache.dirty.clear();
    for (const [key, entry] of pending) {
      const serialized = JSON.stringify(entry.draft);
      writeSerialized(key, serialized, entry.scopePrefix);
      const current = cache.entries.get(key);
      if (current && current.draft === entry.draft) {
        cache.entries.set(key, { draft: entry.draft, serialized, dirty: false });
      }
    }
  }

  function migrateFromLegacy(key: string): string | null {
    const legacyStore = legacy();
    if (!legacyStore) return null;
    const raw = safeGetItem(legacyStore, key);
    if (raw === null) return null;
    const currentNow = now();
    const parsed = parseDraftRecord(raw);
    if (parsed) {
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
    return raw;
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

  function loadDraftSnapshot(id: string): Draft {
    const key = storageKey(id);
    const store = primary();
    syncPrimaryStorage(store);
    const cached = cache.entries.get(key);
    if (cached) {
      if (isDraftExpired(cached.draft.updatedAt, now(), maxAgeMs)) {
        return expireCachedEntry(key, store, cached.draft);
      }
      return cached.draft;
    }
    return readAndCacheFromStorage(key, store);
  }

  function loadDraft(id: string): Draft {
    const key = storageKey(id);
    const store = primary();
    syncPrimaryStorage(store);
    const cached = cache.entries.get(key);
    if (cached?.dirty) {
      if (isDraftExpired(cached.draft.updatedAt, now(), maxAgeMs)) {
        return expireCachedEntry(key, store, cached.draft);
      }
      return cached.draft;
    }
    if (cached) {
      const raw = readPrimaryItem(store, key);
      if (raw === cached.serialized) {
        if (isDraftExpired(cached.draft.updatedAt, now(), maxAgeMs)) {
          return expireCachedEntry(key, store, cached.draft);
        }
        return cached.draft;
      }
    }
    return readAndCacheFromStorage(key, store);
  }

  function saveDraft(id: string, draft: Draft, saveOptions?: SaveDraftOptions): void {
    const key = storageKey(id);
    const store = primary();
    syncPrimaryStorage(store);
    const legacyStore = legacy();
    if (!hasDraftContent(draft)) {
      cache.deleteKey(key);
      cache.entries.set(key, { draft: EMPTY_DRAFT, serialized: null, dirty: false });
      const hadMem = memory.has(key);
      const hadVolatile = volatileMemory.delete(key);
      safeRemoveItem(store, key);
      safeRemoveItem(legacyStore, key);
      const deletedMem = memory.delete(key);
      if ((hadMem || hadVolatile || deletedMem) && isEphemeralScope()) notifyEphemeralChange();
      return;
    }

    const currentNow = now();
    const prev = cache.entries.get(key)?.draft;
    const stamped = stabilizeDraftSnapshot(prev, { ...draft, updatedAt: currentNow });
    const defer =
      saveOptions?.deferPersist === true &&
      store !== memoryStorage &&
      !isCriticalDraftChange(prev, stamped);

    if (defer) {
      cache.entries.set(key, { draft: stamped, serialized: null, dirty: true });
      cache.dirty.set(key, { draft: stamped, scopePrefix: scopePrefix() });
      cache.ensurePageFlushListeners(flushPendingDrafts);
      cache.scheduleFlush(flushPendingDrafts, deferPersistMs);
      return;
    }

    cache.dirty.delete(key);
    if (cache.dirty.size === 0) cache.cancelFlushTimer();
    const serialized = JSON.stringify(stamped);
    writeSerialized(key, serialized, scopePrefix());
    cache.entries.set(key, { draft: stamped, serialized, dirty: false });
  }

  function sentDrafts(id: string): string[] {
    const prefix = scopePrefix();
    const sentPrefix = prefix + SENT_PREFIX + encodeURIComponent(id) + ':';
    const store = primary();
    syncPrimaryStorage(store);
    const legacyStore = legacy();
    const currentNow = now();
    const found = new Set<string>();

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
      found.add(key.slice(prefix.length));
    }
    return [...found];
  }

  function readScopedRaw(logicalId: string): string | null {
    const key = storageKey(logicalId);
    const store = primary();
    syncPrimaryStorage(store);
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
      writeSerialized(key, stamped);
      safeRemoveItem(legacyStore, key);
      return stamped;
    } catch {
      return legacyRaw;
    }
  }

  function writeScopedRaw(logicalId: string, raw: string): void {
    const key = storageKey(logicalId);
    cache.deleteKey(key);
    writeSerialized(key, raw);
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
    for (const key of memory.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    for (const key of volatileMemory.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    for (const key of cache.dirty.keys()) {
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
    loadDraftSnapshot,
    saveDraft,
    flushPendingDrafts,
    invalidateCache: (key?: string) => cache.invalidate(key),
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

export function hasUnsavedEphemeralDrafts(accountScope?: string): boolean {
  return defaultDraftStore.hasInMemoryDrafts(accountScope);
}

export function loadDraft(id: string): Draft {
  return defaultDraftStore.loadDraft(id);
}

export function loadDraftSnapshot(id: string): Draft {
  return defaultDraftStore.loadDraftSnapshot(id);
}

export function saveDraft(id: string, draft: Draft, options?: SaveDraftOptions): void {
  defaultDraftStore.saveDraft(id, draft, options);
}

export function flushPendingDrafts(): void {
  defaultDraftStore.flushPendingDrafts();
}

export function invalidateDraftCache(storageKey?: string): void {
  defaultDraftStore.invalidateCache(storageKey);
}

export function sentDrafts(id: string): string[] {
  return defaultDraftStore.sentDrafts(id);
}
