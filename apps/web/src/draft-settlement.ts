import type { Receipt } from '@ai-pier/core';
import { getDraftAccountScope, loadDraft, saveDraft, sentDraftId } from './environment.ts';
import { writeComposerDraft } from './composer-draft.ts';
import { discardImages } from './draft-images.ts';

const write = writeComposerDraft;

export function settleDraft(
  id: string,
  requestId: string,
  receipt?: Receipt,
  submittedAt?: number,
  expectedAccountScope?: string,
) {
  if (expectedAccountScope !== undefined && getDraftAccountScope() !== expectedAccountScope) {
    return;
  }
  const current = loadDraft(id);
  if (current.requestId !== requestId) return;
  // Transfer the references before clearing the editable draft. The transcript
  // owns them until the exact native input and its thumbnails are ready.
  if (current.requestDelivery?.mode !== 'queue') {
    const { text, mentions, images } = current;
    saveDraft(sentDraftId(id, requestId), {
      requestId,
      text,
      mentions,
      images,
      receiptClientId: receipt?.clientMessageId,
      submittedAt,
    });
  } else if (current.images?.length) void discardImages(current.images);
  write(id, { text: '', settings: current.settings });
}
