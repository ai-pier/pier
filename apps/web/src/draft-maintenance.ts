import type { DraftImage } from './draft-images.ts';
import {
  extractStoredMeta,
  isKeyInDraftScope,
  isNewSessionStorageKey,
  isQuotaExceededError,
  isSentStorageKey,
  parseDraftRecord,
} from './draft-schema.ts';
import { canWriteProbe, type StorageLike } from './draft-storage.ts';

export interface MaintenanceContext {
  now: () => number;
  maxAgeMs: number;
  maxSessions: number;
  maxSingleDraftChars: number;
  memoryStorage: StorageLike;
  memory: Map<string, string>;
  volatileMemory: Map<string, string>;
  getBrowserFallbackStore: () => StorageLike | null;
  safeGetItem: (store: StorageLike | null, key: string) => string | null;
  safeRemoveItem: (store: StorageLike | null, key: string) => void;
  safeListDraftKeys: (store: StorageLike | null) => string[];
  onDiscardImages: (images: readonly DraftImage[]) => Promise<void> | void;
  isProtectedKey: (key: string) => boolean;
  onEvictedKey: (key: string) => void;
  onMemoryFallback: () => void;
}

export function isDraftExpired(
  updatedAt: number | undefined,
  currentNow: number,
  maxAgeMs: number,
): boolean {
  return updatedAt !== undefined && currentNow - updatedAt > maxAgeMs;
}

export function discardOrphanImages(
  ctx: MaintenanceContext,
  store: StorageLike,
  candidates: readonly DraftImage[],
): void {
  if (!candidates.length) return;
  const activeKeys = new Set<string>();
  const scanStore = (target: StorageLike | null) => {
    for (const key of ctx.safeListDraftKeys(target)) {
      const raw = ctx.safeGetItem(target, key);
      if (!raw) continue;
      for (const image of extractStoredMeta(raw).images) activeKeys.add(image.key);
    }
  };
  scanStore(store);
  if (store === ctx.memoryStorage) {
    scanStore(ctx.getBrowserFallbackStore());
  }
  for (const raw of ctx.volatileMemory.values()) {
    for (const image of extractStoredMeta(raw).images) activeKeys.add(image.key);
  }
  const orphans = candidates.filter((image) => !activeKeys.has(image.key));
  if (orphans.length) void ctx.onDiscardImages(orphans);
}

export function pruneExpiredDrafts(
  ctx: MaintenanceContext,
  store: StorageLike,
  activeScopePrefix: string,
  protectedKey?: string,
): number {
  const currentNow = ctx.now();
  const evictedImages: DraftImage[] = [];
  let removed = 0;
  for (const key of ctx.safeListDraftKeys(store)) {
    if (
      key === protectedKey ||
      ctx.isProtectedKey(key) ||
      !isKeyInDraftScope(key, activeScopePrefix)
    )
      continue;
    const raw = ctx.safeGetItem(store, key);
    if (!raw) continue;
    const meta = extractStoredMeta(raw);
    if (isDraftExpired(meta.updatedAt, currentNow, ctx.maxAgeMs)) {
      ctx.safeRemoveItem(store, key);
      if (!ctx.volatileMemory.has(key)) ctx.onEvictedKey(key);
      removed++;
      if (meta.images.length) evictedImages.push(...meta.images);
    }
  }
  for (const [key, raw] of ctx.volatileMemory) {
    if (
      key === protectedKey ||
      ctx.isProtectedKey(key) ||
      !isKeyInDraftScope(key, activeScopePrefix)
    )
      continue;
    const meta = extractStoredMeta(raw);
    if (isDraftExpired(meta.updatedAt, currentNow, ctx.maxAgeMs)) {
      ctx.volatileMemory.delete(key);
      ctx.onEvictedKey(key);
      removed++;
      if (meta.images.length) evictedImages.push(...meta.images);
    }
  }
  if (evictedImages.length) discardOrphanImages(ctx, store, evictedImages);
  return removed;
}

export function rankedEvictionCandidates(
  ctx: MaintenanceContext,
  store: StorageLike,
  protectedKey: string,
  activeScopePrefix: string,
  excludeInFlight: boolean,
): Array<{ key: string; raw: string; updatedAt: number; images: DraftImage[] }> {
  const entries: Array<{ key: string; raw: string; updatedAt: number; images: DraftImage[] }> = [];
  for (const key of ctx.safeListDraftKeys(store)) {
    if (
      key === protectedKey ||
      ctx.isProtectedKey(key) ||
      !isKeyInDraftScope(key, activeScopePrefix)
    )
      continue;
    if (isSentStorageKey(key) || isNewSessionStorageKey(key)) continue;
    const raw = ctx.safeGetItem(store, key);
    if (!raw) continue;
    const meta = extractStoredMeta(raw);
    if (excludeInFlight && meta.hasRequestId) continue;
    entries.push({ key, raw, updatedAt: meta.updatedAt ?? 0, images: meta.images });
  }
  entries.sort((a, b) => a.updatedAt - b.updatedAt || (a.key < b.key ? -1 : 1));
  return entries;
}

export function enforceDraftSessionLimit(
  ctx: MaintenanceContext,
  store: StorageLike,
  protectedKey: string,
  activeScopePrefix: string,
): void {
  const sessionEntries = rankedEvictionCandidates(
    ctx,
    store,
    protectedKey,
    activeScopePrefix,
    true,
  );
  let protectedOrdinaryCount = 0;
  for (const key of ctx.safeListDraftKeys(store)) {
    if (
      key !== protectedKey &&
      ctx.isProtectedKey(key) &&
      isKeyInDraftScope(key, activeScopePrefix) &&
      !isSentStorageKey(key) &&
      !isNewSessionStorageKey(key)
    ) {
      protectedOrdinaryCount += 1;
    }
  }
  const totalCount =
    sessionEntries.length +
    protectedOrdinaryCount +
    (!isSentStorageKey(protectedKey) &&
    !isNewSessionStorageKey(protectedKey) &&
    ctx.safeGetItem(store, protectedKey) !== null
      ? 1
      : 0);
  const overflow = totalCount - ctx.maxSessions;
  if (overflow <= 0) return;
  const evictedImages: DraftImage[] = [];
  for (let index = 0; index < overflow && index < sessionEntries.length; index++) {
    const target = sessionEntries[index]!;
    ctx.safeRemoveItem(store, target.key);
    ctx.onEvictedKey(target.key);
    if (target.images.length) evictedImages.push(...target.images);
  }
  if (evictedImages.length) discardOrphanImages(ctx, store, evictedImages);
}

/**
 * Attempt to persist `serialized` under `key`, handling QuotaExceededError by
 * evicting expired then LRU ordinary non-in-flight drafts in the active scope,
 * with full rollback if the replacement write still fails.
 */
export function writeWithQuotaHandling(
  ctx: MaintenanceContext,
  store: StorageLike,
  legacyStore: StorageLike | null,
  key: string,
  serialized: string,
  activeScopePrefix: string,
  options: {
    wasKnown: boolean;
    shouldMaintain: boolean;
    onPersisted: (maintained: boolean) => void;
  },
): void {
  if (serialized.length > ctx.maxSingleDraftChars) {
    ctx.volatileMemory.set(key, serialized);
    return;
  }

  const attempt = (): boolean => {
    try {
      store.setItem(key, serialized);
      return true;
    } catch (error) {
      if (!isQuotaExceededError(error)) {
        ctx.onMemoryFallback();
        ctx.memory.set(key, serialized);
        return true;
      }
      return false;
    }
  };

  if (attempt()) {
    ctx.volatileMemory.delete(key);
    if (!options.wasKnown) ctx.safeRemoveItem(legacyStore, key);
    if (options.shouldMaintain) {
      pruneExpiredDrafts(ctx, store, activeScopePrefix, key);
      enforceDraftSessionLimit(ctx, store, key, activeScopePrefix);
    }
    options.onPersisted(options.shouldMaintain);
    return;
  }

  const currentNow = ctx.now();
  const eligible = rankedEvictionCandidates(ctx, store, key, activeScopePrefix, true);
  const expiredFirst = [
    ...eligible.filter((entry) => isDraftExpired(entry.updatedAt, currentNow, ctx.maxAgeMs)),
    ...eligible.filter((entry) => !isDraftExpired(entry.updatedAt, currentNow, ctx.maxAgeMs)),
  ];

  if (!expiredFirst.length) {
    if (!canWriteProbe(store)) {
      ctx.onMemoryFallback();
      ctx.memory.set(key, serialized);
    } else {
      ctx.volatileMemory.set(key, serialized);
    }
    return;
  }

  const removed: Array<{ key: string; raw: string; images: DraftImage[] }> = [];
  for (const candidate of expiredFirst) {
    ctx.safeRemoveItem(store, candidate.key);
    removed.push(candidate);
    if (attempt()) {
      ctx.volatileMemory.delete(key);
      if (!options.wasKnown) ctx.safeRemoveItem(legacyStore, key);
      for (const entry of removed) ctx.onEvictedKey(entry.key);
      const evictedImages = removed.flatMap((entry) => entry.images);
      if (evictedImages.length) discardOrphanImages(ctx, store, evictedImages);
      enforceDraftSessionLimit(ctx, store, key, activeScopePrefix);
      options.onPersisted(true);
      return;
    }
  }

  for (const entry of removed) {
    try {
      store.setItem(entry.key, entry.raw);
    } catch {
      /* best-effort rollback */
    }
  }

  if (!canWriteProbe(store) && !canWriteProbe(store, serialized)) {
    ctx.onMemoryFallback();
    ctx.memory.set(key, serialized);
    return;
  }
  ctx.volatileMemory.set(key, serialized);
}

/** Migrate a single legacy sessionStorage draft entry into primary storage, pruning if expired. */
export function migrateLegacyDraft(
  ctx: MaintenanceContext,
  primaryStore: StorageLike,
  legacyStore: StorageLike | null,
  key: string,
  writeMigrated: (k: string, serialized: string) => void,
): string | null {
  if (!legacyStore) return null;
  const raw = ctx.safeGetItem(legacyStore, key);
  if (raw === null) return null;
  const currentNow = ctx.now();
  const parsed = parseDraftRecord(raw);
  if (!parsed) return raw;
  if (isDraftExpired(parsed.updatedAt, currentNow, ctx.maxAgeMs)) {
    ctx.safeRemoveItem(legacyStore, key);
    if (parsed.images?.length) discardOrphanImages(ctx, primaryStore, parsed.images);
    return null;
  }
  const migrated = JSON.stringify({ ...parsed, updatedAt: parsed.updatedAt ?? currentNow });
  try {
    writeMigrated(key, migrated);
    ctx.safeRemoveItem(legacyStore, key);
    return migrated;
  } catch {
    return raw;
  }
}
