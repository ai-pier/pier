import {
  invalidateCleanDraftCache,
  reconcileDraftStorageEvent,
  saveDraft,
  setDraftStorageSyncActive,
  type Draft,
  type SaveDraftOptions,
} from './draft-persistence.ts';
import { DRAFT_PREFIX, SENT_PREFIX, stripScopePrefix } from './draft-schema.ts';

export const draftEvent = 'pier-draft';
export const composerFocusEvent = 'pier-composer-focus';
export const MAX_CONTEXT_TEXT_LENGTH = 64_000;

const sessionListeners = new Map<string, Set<() => void>>();
const sentListeners = new Map<string, Set<() => void>>();
const globalListeners = new Set<() => void>();
let storageListeners = 0;

export function combineDraftText(existing: string, addition: string): string {
  if (!addition) return existing;
  if (!existing) return addition;
  if (existing.endsWith('\n\n')) return existing + addition;
  if (existing.endsWith('\n')) return existing + '\n' + addition;
  return existing + '\n\n' + addition;
}

function extractSentOwnerSessionId(logicalId: string): string | undefined {
  if (!logicalId.startsWith(SENT_PREFIX)) return undefined;
  const rest = logicalId.slice(SENT_PREFIX.length);
  const sep = rest.indexOf(':');
  if (sep <= 0) return undefined;
  const encoded = rest.slice(0, sep);
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded;
  }
}

export function addComposerDraftListener(listener: () => void, sessionId?: string): () => void {
  if (sessionId) {
    let bucket = sessionListeners.get(sessionId);
    if (!bucket) {
      bucket = new Set();
      sessionListeners.set(sessionId, bucket);
    }
    bucket.add(listener);
    return () => {
      bucket.delete(listener);
      if (bucket.size === 0) sessionListeners.delete(sessionId);
    };
  }
  globalListeners.add(listener);
  return () => {
    globalListeners.delete(listener);
  };
}

export function addSentDraftListener(sessionId: string, listener: () => void): () => void {
  let bucket = sentListeners.get(sessionId);
  if (!bucket) {
    bucket = new Set();
    sentListeners.set(sessionId, bucket);
  }
  bucket.add(listener);
  return () => {
    bucket.delete(listener);
    if (bucket.size === 0) sentListeners.delete(sessionId);
  };
}

export function notifyComposerDraftListeners(logicalId?: string): void {
  if (logicalId === undefined) {
    for (const listener of [...globalListeners]) listener();
    for (const bucket of [...sessionListeners.values()]) {
      for (const listener of [...bucket]) listener();
    }
    for (const bucket of [...sentListeners.values()]) {
      for (const listener of [...bucket]) listener();
    }
    return;
  }

  const targeted = sessionListeners.get(logicalId);
  if (targeted) {
    for (const listener of [...targeted]) listener();
  }
  const sentOwner = extractSentOwnerSessionId(logicalId);
  if (sentOwner !== undefined) {
    const sentBucket = sentListeners.get(sentOwner);
    if (sentBucket) {
      for (const listener of [...sentBucket]) listener();
    }
  }
  for (const listener of [...globalListeners]) listener();
}

function onWindowStorage(event: StorageEvent) {
  if (event.key !== null && !event.key.startsWith(DRAFT_PREFIX)) return;
  reconcileDraftStorageEvent(event.key ?? undefined, event.newValue);
  notifyComposerDraftListeners(event.key ? stripScopePrefix(event.key) : undefined);
}

function attachStorageListener(): () => void {
  if (typeof window !== 'undefined') {
    if (storageListeners === 0) {
      invalidateCleanDraftCache();
      window.addEventListener('storage', onWindowStorage);
      setDraftStorageSyncActive(true);
    }
    storageListeners += 1;
  }
  return () => {
    if (typeof window !== 'undefined') {
      storageListeners = Math.max(0, storageListeners - 1);
      if (storageListeners === 0) {
        window.removeEventListener('storage', onWindowStorage);
        setDraftStorageSyncActive(false);
        invalidateCleanDraftCache();
      }
    }
  };
}

export function subscribeComposerDraft(listener: () => void, sessionId?: string): () => void {
  const detachStorage = attachStorageListener();
  const removeListener = addComposerDraftListener(listener, sessionId);
  return () => {
    removeListener();
    detachStorage();
  };
}

export function subscribeSentDrafts(sessionId: string, listener: () => void): () => void {
  const detachStorage = attachStorageListener();
  const removeListener = addSentDraftListener(sessionId, listener);
  return () => {
    removeListener();
    detachStorage();
  };
}

export function writeComposerDraft(id: string, draft: Draft, options?: SaveDraftOptions): void {
  saveDraft(id, draft, options);
  notifyComposerDraftListeners(id);
}
