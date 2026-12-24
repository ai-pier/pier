import type { Receipt } from '@ai-pier/core';
import { getDraftStorageNamespace, loadDraft, saveDraft, sentDraftId } from './environment.ts';
import { writeComposerDraft } from './composer-draft.ts';
import { discardImages } from './draft-images.ts';

const write = writeComposerDraft;

export function settleDraft(
  id: string,
  requestId: string,
  receipt?: Receipt,
  submittedAt?: number,
  expectedNamespace?: string,
) {
  if (expectedNamespace !== undefined && getDraftStorageNamespace() !== expectedNamespace) {
    return;
  }
  const current = loadDraft(id);
  if (current.requestId !== requestId) return;
  // Transfer the references before clearing the editable draft. The transcript
  // owns them until the exact native input and its thumbnails are ready.
  const isQueued =
    current.requestDelivery?.mode === 'queue' ||
    receipt?.queued === true ||
    Boolean(receipt?.queuedId);
  if (!isQueued) {
    const { text, mentions, images } = current;
    const effectiveSubmittedAt =
      typeof submittedAt === 'number' && Number.isFinite(submittedAt) && submittedAt > 0
        ? submittedAt
        : typeof current.updatedAt === 'number' &&
            Number.isFinite(current.updatedAt) &&
            current.updatedAt > 0
          ? current.updatedAt
          : Date.now();
    saveDraft(sentDraftId(id, requestId), {
      requestId,
      text,
      mentions,
      images,
      receiptClientId: receipt?.clientMessageId,
      submittedAt: effectiveSubmittedAt,
    });
  } else if (current.images?.length) void discardImages(current.images);
  write(id, { text: '', settings: current.settings });
}
