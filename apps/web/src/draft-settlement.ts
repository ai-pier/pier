import { appendAttachmentsToText, type Receipt } from '@ai-pier/core';
import { getDraftStorageNamespace, loadDraft, sentDraftId } from './environment.ts';
import { writeComposerDraft } from './composer-draft.ts';
import {
  CLEARED_REQUEST_ENVELOPE,
  readDraftPendingReconciles,
  removePendingReconcile,
} from './draft-schema.ts';
import { computeDraftContentSignature } from './send-in-progress-details.ts';
import { stripDeliveredSettings } from './reply-submission.ts';

const write = writeComposerDraft;

export function settleDraft(
  id: string,
  requestId: string,
  receipt?: Receipt,
  submittedAt?: number,
  expectedNamespace?: string,
  locale: 'zh' | 'en' = 'zh',
  acceptedAt?: number,
) {
  if (expectedNamespace !== undefined && getDraftStorageNamespace() !== expectedNamespace) {
    return;
  }
  const current = loadDraft(id);
  const reconciles = readDraftPendingReconciles(current);
  // Independent cancelled-request reconciliation: remove ONLY the matching requestId entry
  // and NEVER touch other pendingReconciles or the user's newer editable draft.
  if (current.requestId !== requestId && reconciles.some((item) => item.requestId === requestId)) {
    write(id, {
      ...current,
      pendingReconcile: undefined,
      pendingReconciles: removePendingReconcile(reconciles, requestId),
    });
    return;
  }
  if (current.requestId !== requestId) return;
  const remainingReconciles = removePendingReconcile(reconciles, requestId);
  // If the user edited the draft away from the payload bound to `requestId` while reconciliation
  // was running, release the stale request lock/banner without wiping their new input.
  if (
    current.requestDraftSignature !== undefined &&
    computeDraftContentSignature(current) !== current.requestDraftSignature
  ) {
    write(id, {
      ...current,
      ...CLEARED_REQUEST_ENVELOPE,
      pendingReconcile: undefined,
      pendingReconciles: remainingReconciles,
    });
    return;
  }
  // Transfer the references before clearing the editable draft. Keep local copies
  // for queued sends too so messages never vanish during the handoff window before
  // `detail.queuedMessages` or the committed transcript catches up.
  const isQueued =
    receipt?.queued === false
      ? false
      : current.requestDelivery?.mode === 'queue' ||
        receipt?.queued === true ||
        Boolean(receipt?.queuedId);
  const { text, mentions, images, attachments } = current;
  const settledText = attachments?.length
    ? appendAttachmentsToText(text, attachments, locale)
    : text;
  const effectiveSubmittedAt =
    typeof submittedAt === 'number' && Number.isFinite(submittedAt) && submittedAt > 0
      ? submittedAt
      : typeof current.updatedAt === 'number' &&
          Number.isFinite(current.updatedAt) &&
          current.updatedAt > 0
        ? current.updatedAt
        : Date.now();
  const sentKey = sentDraftId(id, requestId);
  const existingSent = loadDraft(sentKey);
  const effectiveAcceptedAt =
    typeof existingSent.acceptedAt === 'number' &&
    Number.isFinite(existingSent.acceptedAt) &&
    existingSent.acceptedAt > 0
      ? existingSent.acceptedAt
      : typeof acceptedAt === 'number' && Number.isFinite(acceptedAt) && acceptedAt > 0
        ? acceptedAt
        : Date.now();
  // Only record server-authoritative `receipt.turnId` (never fabricate it from the client's
  // requested `delivery.turnId` hint, because runtimes may open a fresh turn for a steer).
  const receiptTurnId = receipt?.turnId?.trim() || existingSent.receiptTurnId;
  const deliveryMode: 'steer' | 'queue' | undefined = isQueued
    ? 'queue'
    : current.requestDelivery?.mode === 'steer'
      ? 'steer'
      : existingSent.deliveryMode;
  write(sentKey, {
    requestId,
    text: settledText,
    ...(attachments?.length ? { rawText: text, attachments } : {}),
    mentions,
    images,
    receiptClientId: receipt?.clientMessageId ?? existingSent.receiptClientId,
    ...(receiptTurnId && { receiptTurnId }),
    ...(deliveryMode && { deliveryMode }),
    ...(isQueued && { queued: true }),
    ...(isQueued && receipt?.queuedId && { queuedId: receipt.queuedId }),
    submittedAt: existingSent.submittedAt ?? effectiveSubmittedAt,
    acceptedAt: effectiveAcceptedAt,
  });
  const remainingSettings = stripDeliveredSettings(current.settings, current.requestSettings);
  write(id, {
    text: '',
    ...(remainingSettings ? { settings: remainingSettings } : {}),
    ...(remainingReconciles ? { pendingReconciles: remainingReconciles } : {}),
  });
}
