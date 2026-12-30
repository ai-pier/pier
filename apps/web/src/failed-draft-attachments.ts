import { attachmentLimits } from '@ai-pier/core';
import type { DraftAttachment } from './draft-attachments.ts';
import type { StorageLike } from './draft-storage.ts';

export interface StoredFailedDraftAttachment {
  item: DraftAttachment;
  file?: File;
}

interface SerializedFailedDraftAttachment {
  key: string;
  name: string;
  size: number;
  mediaType: string;
  error: string;
}

const STORAGE_KEY = 'ai-pier:failed-draft-attachments:v1';
export const FAILED_DRAFT_ATTACHMENTS_MAX_SCOPES = 64;

const memoryStore = new Map<string, Map<string, StoredFailedDraftAttachment>>();

function safeSessionStorage(): StorageLike | null {
  try {
    if (typeof window === 'undefined') return null;
    return window.sessionStorage ?? null;
  } catch (err) {
    console.debug('[ai-pier] sessionStorage unavailable for failed draft attachments:', err);
    return null;
  }
}

function readSessionStorageMap(): Map<string, SerializedFailedDraftAttachment[]> {
  const result = new Map<string, SerializedFailedDraftAttachment[]>();
  const storage = safeSessionStorage();
  if (!storage) return result;
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return result;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return result;
    for (const [scopeKey, entries] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(entries)) continue;
      const valid = entries.filter((entry): entry is SerializedFailedDraftAttachment => {
        if (!entry || typeof entry !== 'object') return false;
        const rec = entry as Record<string, unknown>;
        return (
          typeof rec.key === 'string' &&
          rec.key.length > 0 &&
          typeof rec.name === 'string' &&
          rec.name.length > 0 &&
          typeof rec.size === 'number' &&
          Number.isFinite(rec.size) &&
          rec.size >= 0 &&
          typeof rec.mediaType === 'string' &&
          typeof rec.error === 'string'
        );
      });
      if (valid.length > 0) {
        result.set(scopeKey, valid.slice(-attachmentLimits.maxFilesPerMessage));
      }
    }
    return result;
  } catch (err) {
    console.warn('[ai-pier] Failed to read failed draft attachments from sessionStorage:', err);
    return result;
  }
}

function trimMapLru<V>(map: Map<string, V>): string[] {
  const evicted: string[] = [];
  while (map.size > FAILED_DRAFT_ATTACHMENTS_MAX_SCOPES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
    evicted.push(oldest);
  }
  return evicted;
}

function writeSessionStorageMap(data: Map<string, SerializedFailedDraftAttachment[]>): void {
  const storage = safeSessionStorage();
  if (!storage) return;
  try {
    const trimmed = new Map<string, SerializedFailedDraftAttachment[]>();
    for (const [key, list] of data) {
      if (list.length > 0) {
        trimmed.set(key, list.slice(-attachmentLimits.maxFilesPerMessage));
      }
    }
    trimMapLru(trimmed);
    if (trimmed.size === 0) {
      storage.removeItem(STORAGE_KEY);
    } else {
      storage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(trimmed)));
    }
  } catch (err) {
    console.warn('[ai-pier] Failed to persist failed draft attachments:', err);
  }
}

/**
 * Load recoverable failed draft attachments for a specific composer scope.
 * Never returns ready/uploaded attachment payloads; every entry has status `'error'`.
 */
export function loadFailedDraftAttachments(scopeKey: string): StoredFailedDraftAttachment[] {
  const inMemory = memoryStore.get(scopeKey);
  const stored = readSessionStorageMap().get(scopeKey) ?? [];
  const merged = new Map<string, StoredFailedDraftAttachment>();

  for (const entry of stored) {
    merged.set(entry.key, {
      item: {
        key: entry.key,
        name: entry.name,
        size: entry.size,
        mediaType: entry.mediaType,
        status: 'error',
        error: entry.error,
      },
    });
  }

  if (inMemory) {
    for (const [key, entry] of inMemory) {
      merged.set(key, {
        item: { ...entry.item, status: 'error', uploaded: undefined },
        file: entry.file,
      });
    }
  }

  return [...merged.values()];
}

function commitSynchronizedLru(
  persisted: Map<string, SerializedFailedDraftAttachment[]>,
  touchedScope?: string,
  touchedMemoryMap?: Map<string, StoredFailedDraftAttachment>,
): void {
  if (touchedScope !== undefined) {
    if (touchedMemoryMap && touchedMemoryMap.size > 0) {
      memoryStore.delete(touchedScope);
      memoryStore.set(touchedScope, touchedMemoryMap);
    } else if (touchedMemoryMap && touchedMemoryMap.size === 0) {
      memoryStore.delete(touchedScope);
    }
  }

  // Single authoritative ordered key list: start from persisted order (when available),
  // append any memory-only scopes, and if touchedScope is still present ensure it sits at MRU tail.
  const orderedKeys: string[] = [];
  const seen = new Set<string>();
  for (const key of persisted.keys()) {
    if (!seen.has(key)) {
      seen.add(key);
      orderedKeys.push(key);
    }
  }
  for (const key of memoryStore.keys()) {
    if (!seen.has(key)) {
      seen.add(key);
      orderedKeys.push(key);
    }
  }
  if (
    touchedScope !== undefined &&
    (persisted.has(touchedScope) || memoryStore.has(touchedScope))
  ) {
    const idx = orderedKeys.indexOf(touchedScope);
    if (idx !== -1) orderedKeys.splice(idx, 1);
    orderedKeys.push(touchedScope);
  }

  const keptKeys = orderedKeys.slice(-FAILED_DRAFT_ATTACHMENTS_MAX_SCOPES);
  const keptSet = new Set(keptKeys);

  // Rebuild both memoryStore and persisted in the exact same LRU order and key set.
  const nextMemory = new Map<string, Map<string, StoredFailedDraftAttachment>>();
  const nextPersisted = new Map<string, SerializedFailedDraftAttachment[]>();
  for (const key of keptKeys) {
    const memEntry = memoryStore.get(key);
    if (memEntry && memEntry.size > 0) nextMemory.set(key, memEntry);
    const storedEntry = persisted.get(key);
    if (storedEntry && storedEntry.length > 0) nextPersisted.set(key, storedEntry);
  }

  memoryStore.clear();
  for (const [key, val] of nextMemory) {
    if (keptSet.has(key)) memoryStore.set(key, val);
  }
  writeSessionStorageMap(nextPersisted);
}

/**
 * Persist a failed attachment entry for its composer scope so switching sessions
 * (S -> T -> S) or reloading preserves the file name, error reason, and retry handle
 * without ever contaminating ready attachments or send payloads.
 * Memory and sessionStorage share the exact same LRU recency order and eviction set.
 */
export function saveFailedDraftAttachment(
  scopeKey: string,
  item: DraftAttachment,
  file?: File,
): void {
  const errorItem: DraftAttachment = {
    key: item.key,
    name: item.name,
    size: item.size,
    mediaType: item.mediaType,
    status: 'error',
    error: item.error ?? '',
  };

  const persisted = readSessionStorageMap();
  const nextList = (persisted.get(scopeKey) ?? []).filter((entry) => entry.key !== item.key);
  nextList.push({
    key: errorItem.key,
    name: errorItem.name,
    size: errorItem.size,
    mediaType: errorItem.mediaType,
    error: errorItem.error ?? '',
  });
  persisted.delete(scopeKey);
  persisted.set(scopeKey, nextList.slice(-attachmentLimits.maxFilesPerMessage));

  const scopeMap = memoryStore.get(scopeKey) ?? new Map<string, StoredFailedDraftAttachment>();
  scopeMap.set(item.key, { item: errorItem, file });
  while (scopeMap.size > attachmentLimits.maxFilesPerMessage) {
    const oldest = scopeMap.keys().next().value;
    if (oldest === undefined) break;
    scopeMap.delete(oldest);
  }

  commitSynchronizedLru(persisted, scopeKey, scopeMap);
}

export function removeFailedDraftAttachment(scopeKey: string, key: string): void {
  const scopeMap = memoryStore.get(scopeKey);
  if (scopeMap) {
    scopeMap.delete(key);
  }
  const persisted = readSessionStorageMap();
  const current = persisted.get(scopeKey);
  if (current) {
    const next = current.filter((entry) => entry.key !== key);
    persisted.delete(scopeKey);
    if (next.length > 0) {
      persisted.set(scopeKey, next);
    }
  }
  if (!scopeMap && !current) return;
  commitSynchronizedLru(persisted, scopeKey, scopeMap);
}

export function clearFailedDraftAttachments(scopeKey: string): void {
  memoryStore.delete(scopeKey);
  const persisted = readSessionStorageMap();
  if (!persisted.has(scopeKey)) return;
  persisted.delete(scopeKey);
  commitSynchronizedLru(persisted);
}

export function resetFailedDraftAttachmentsForTests(): void {
  memoryStore.clear();
  const storage = safeSessionStorage();
  if (!storage) return;
  try {
    storage.removeItem(STORAGE_KEY);
  } catch (err) {
    console.debug('[ai-pier] Failed to clear failed draft attachments during test reset:', err);
  }
}
