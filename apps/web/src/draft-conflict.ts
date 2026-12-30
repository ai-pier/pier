import { EMPTY_DRAFT, stabilizeDraftSnapshot, type DraftHotCache } from './draft-cache.ts';
import {
  hasDraftContent,
  parseDraftRecord,
  readDraftPendingReconciles,
  type Draft,
  type PendingReconcileRecord,
} from './draft-schema.ts';

function mergePendingReconciles(
  localDraft: Draft,
  remoteDraft: Draft,
): PendingReconcileRecord[] | undefined {
  const byId = new Map<string, PendingReconcileRecord>();
  for (const item of readDraftPendingReconciles(remoteDraft)) {
    byId.set(item.requestId, item);
  }
  for (const item of readDraftPendingReconciles(localDraft)) {
    byId.set(item.requestId, item);
  }
  return byId.size ? [...byId.values()] : undefined;
}

/**
 * Reconcile a cross-tab `storage` event against an unpersisted local dirty draft
 * (e.g. text typed within the 280ms defer-persist window).
 *
 * Invariant I-C4: local unpersisted text input is NEVER silently discarded by a
 * cross-tab `storage` event. Confirmed remote send envelopes / reconcile records
 * and non-text draft updates are merged without clobbering the user's active typing.
 */
export function reconcileCrossTabDraft(input: {
  localDirty: Draft;
  remote: Draft;
  now?: number;
}): Draft {
  const { localDirty, remote } = input;
  const remoteHasContent = hasDraftContent(remote);
  const mergedReconciles = mergePendingReconciles(localDirty, remote);

  const adoptRemoteEnvelope = !localDirty.requestId && Boolean(remote.requestId);
  const requestEnvelope = adoptRemoteEnvelope
    ? {
        requestId: remote.requestId,
        requestDraftSignature: remote.requestDraftSignature,
        requestCancelled: remote.requestCancelled,
        requestSettings: remote.requestSettings,
        requestDelivery: remote.requestDelivery,
        requestSendNowIfBusy: remote.requestSendNowIfBusy,
      }
    : {
        requestId: localDirty.requestId,
        requestDraftSignature: localDirty.requestDraftSignature,
        requestCancelled: localDirty.requestCancelled,
        requestSettings: localDirty.requestSettings,
        requestDelivery: localDirty.requestDelivery,
        requestSendNowIfBusy: localDirty.requestSendNowIfBusy,
      };

  const nextUpdatedAt = Math.max(
    localDirty.updatedAt ?? 0,
    remote.updatedAt ?? 0,
    input.now ?? Date.now(),
  );

  return stabilizeDraftSnapshot(localDirty, {
    ...localDirty,
    ...requestEnvelope,
    forkRequestId: localDirty.forkRequestId ?? remote.forkRequestId,
    failedSend: localDirty.failedSend ?? remote.failedSend,
    pendingReconcile: undefined,
    pendingReconciles: mergedReconciles,
    // Non-text edits (settings, images, attachments, mentions) persist synchronously,
    // so when another tab writes a non-empty draft while this tab only deferred text,
    // adopt the remote non-text fields while preserving local unpersisted text.
    ...(remoteHasContent
      ? {
          settings: remote.settings,
          images: remote.images ?? localDirty.images,
          attachments: remote.attachments ?? localDirty.attachments,
          mentions: remote.mentions ?? localDirty.mentions,
          standalone: remote.standalone ?? localDirty.standalone,
          enableMcp: remote.enableMcp ?? localDirty.enableMcp,
        }
      : {}),
    updatedAt: nextUpdatedAt,
  });
}

/**
 * Apply an external `storage` event to the hot draft cache without wiping any
 * unpersisted dirty entries. Clean entries are invalidated normally; dirty
 * entries are reconciled field-by-field and kept scheduled for persistence.
 */
export function reconcileHotCacheStorageEvent(input: {
  cache: DraftHotCache;
  storageKey?: string;
  newRawValue?: string | null;
  readRawFromStorage: (key: string) => string | null;
  flush: () => void;
  deferPersistMs: number;
  now: number;
}): void {
  const { cache, storageKey, newRawValue, readRawFromStorage, flush, deferPersistMs, now } = input;

  if (!storageKey) {
    // Full storage clear/reset: drop clean entries only, preserve dirty drafts and reschedule flush.
    cache.invalidateClean();
    if (cache.dirty.size > 0) {
      cache.scheduleFlush(flush, deferPersistMs);
    }
    return;
  }

  const dirtyEntry = cache.dirty.get(storageKey);
  if (!dirtyEntry) {
    cache.deleteKey(storageKey);
    return;
  }

  const raw = newRawValue !== undefined ? newRawValue : readRawFromStorage(storageKey);
  const remote = raw ? (parseDraftRecord(raw) ?? EMPTY_DRAFT) : EMPTY_DRAFT;
  const merged = reconcileCrossTabDraft({
    localDirty: dirtyEntry.draft,
    remote,
    now,
  });
  cache.entries.set(storageKey, { draft: merged, serialized: null, dirty: true });
  cache.dirty.set(storageKey, { ...dirtyEntry, draft: merged });
  cache.scheduleFlush(flush, deferPersistMs);
}
