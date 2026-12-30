import { attachmentLimits } from '@ai-pier/core';
import type { DraftAttachment } from './draft-attachments.ts';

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
const MAX_SCOPES = 64;

const memoryStore = new Map<string, Map<string, StoredFailedDraftAttachment>>();

function readSessionStorageMap(): Record<string, SerializedFailedDraftAttachment[]> {
  if (typeof window === 'undefined' || !window.sessionStorage) return {};
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, SerializedFailedDraftAttachment[]> = {};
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
        out[scopeKey] = valid.slice(-attachmentLimits.maxFilesPerMessage);
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeSessionStorageMap(data: Record<string, SerializedFailedDraftAttachment[]>): void {
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  try {
    const keys = Object.keys(data);
    if (keys.length === 0) {
      window.sessionStorage.removeItem(STORAGE_KEY);
      return;
    }
    const trimmed: Record<string, SerializedFailedDraftAttachment[]> = {};
    for (const key of keys.slice(-MAX_SCOPES)) {
      if (data[key]?.length) {
        trimmed[key] = data[key].slice(-attachmentLimits.maxFilesPerMessage);
      }
    }
    if (Object.keys(trimmed).length === 0) {
      window.sessionStorage.removeItem(STORAGE_KEY);
    } else {
      window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(trimmed));
    }
  } catch (err) {
    console.warn('[ai-pier] Failed to persist failed draft attachments:', err);
  }
}

function touchScopeLru(scopeKey: string, map: Map<string, StoredFailedDraftAttachment>): void {
  memoryStore.delete(scopeKey);
  memoryStore.set(scopeKey, map);
  while (memoryStore.size > MAX_SCOPES) {
    const oldest = memoryStore.keys().next().value;
    if (oldest === undefined) break;
    memoryStore.delete(oldest);
  }
}

/**
 * Load recoverable failed draft attachments for a specific composer scope.
 * Never returns ready/uploaded attachment payloads; every entry has status `'error'`.
 */
export function loadFailedDraftAttachments(scopeKey: string): StoredFailedDraftAttachment[] {
  const inMemory = memoryStore.get(scopeKey);
  const stored = readSessionStorageMap()[scopeKey] ?? [];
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
  touchScopeLru(scopeKey, scopeMap);

  const persisted = readSessionStorageMap();
  const nextList = (persisted[scopeKey] ?? []).filter((entry) => entry.key !== item.key);
  nextList.push({
    key: errorItem.key,
    name: errorItem.name,
    size: errorItem.size,
    mediaType: errorItem.mediaType,
    error: errorItem.error ?? '',
  });
  persisted[scopeKey] = nextList.slice(-attachmentLimits.maxFilesPerMessage);
  writeSessionStorageMap(persisted);
}

export function removeFailedDraftAttachment(scopeKey: string, key: string): void {
  const scopeMap = memoryStore.get(scopeKey);
  if (scopeMap) {
    scopeMap.delete(key);
    if (scopeMap.size === 0) memoryStore.delete(scopeKey);
  }
  const persisted = readSessionStorageMap();
  const current = persisted[scopeKey];
  if (!current) return;
  const next = current.filter((entry) => entry.key !== key);
  if (next.length === 0) {
    delete persisted[scopeKey];
  } else {
    persisted[scopeKey] = next;
  }
  writeSessionStorageMap(persisted);
}

export function clearFailedDraftAttachments(scopeKey: string): void {
  memoryStore.delete(scopeKey);
  const persisted = readSessionStorageMap();
  if (!(scopeKey in persisted)) return;
  delete persisted[scopeKey];
  writeSessionStorageMap(persisted);
}

export function resetFailedDraftAttachmentsForTests(): void {
  memoryStore.clear();
  if (typeof window !== 'undefined' && window.sessionStorage) {
    try {
      window.sessionStorage.removeItem(STORAGE_KEY);
    } catch {
      // Ignore storage access errors in restricted test environments.
    }
  }
}
