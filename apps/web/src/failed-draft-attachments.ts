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

function touchLruEntry<V>(map: Map<string, V>, key: string, value: V): string[] {
  map.delete(key);
  map.set(key, value);
  return trimMapLru(map);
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

  // Update persisted LRU map first (single source of truth for recency order).
  const persisted = readSessionStorageMap();
  const nextList = (persisted.get(scopeKey) ?? []).filter((entry) => entry.key !== item.key);
  nextList.push({
    key: errorItem.key,
    name: errorItem.name,
    size: errorItem.size,
    mediaType: errorItem.mediaType,
    error: errorItem.error ?? '',
  });
  const boundedList = nextList.slice(-attachmentLimits.maxFilesPerMessage);
  const evictedFromStorage = touchLruEntry(persisted, scopeKey, boundedList);

  let scopeMap = memoryStore.get(scopeKey);
  if (!scopeMap) {
    scopeMap = new Map();
  }
  scopeMap.set(item.key, { item: errorItem, file });
  while (scopeMap.size > attachmentLimits.maxFilesPerMessage) {
    const oldest = scopeMap.keys().next().value;
    if (oldest === undefined) break;
    scopeMap.delete(oldest);
  }
  const evictedFromMemory = touchLruEntry(memoryStore, scopeKey, scopeMap);

  // Keep memory and storage eviction sets strictly synchronized so merged scopes never exceed cap.
  for (const evictedScope of evictedFromStorage) {
    memoryStore.delete(evictedScope);
  }
  for (const evictedScope of evictedFromMemory) {
    persisted.delete(evictedScope);
  }
  writeSessionStorageMap(persisted);
}

export function removeFailedDraftAttachment(scopeKey: string, key: string): void {
  const scopeMap = memoryStore.get(scopeKey);
  if (scopeMap) {
    scopeMap.delete(key);
    if (scopeMap.size === 0) memoryStore.delete(scopeKey);
  }
  const persisted = readSessionStorageMap();
  const current = persisted.get(scopeKey);
  if (!current) return;
  const next = current.filter((entry) => entry.key !== key);
  if (next.length === 0) {
    persisted.delete(scopeKey);
  } else {
    touchLruEntry(persisted, scopeKey, next);
  }
  writeSessionStorageMap(persisted);
}

export function clearFailedDraftAttachments(scopeKey: string): void {
  memoryStore.delete(scopeKey);
  const persisted = readSessionStorageMap();
  if (!persisted.has(scopeKey)) return;
  persisted.delete(scopeKey);
  writeSessionStorageMap(persisted);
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
