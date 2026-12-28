import { appendAttachmentsToText, type Receipt } from '@ai-pier/core';
import { getDraftStorageNamespace, loadDraft, sentDraftId } from './environment.ts';
import { writeComposerDraft } from './composer-draft.ts';

const write = writeComposerDraft;

export function settleDraft(
  id: string,
  requestId: string,
  receipt?: Receipt,
  submittedAt?: number,
  expectedNamespace?: string,
  locale: 'zh' | 'en' = 'zh',
) {
  if (expectedNamespace !== undefined && getDraftStorageNamespace() !== expectedNamespace) {
    return;
  }
  const current = loadDraft(id);
  if (current.requestId !== requestId) return;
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
  write(sentDraftId(id, requestId), {
    requestId,
    text: settledText,
    ...(attachments?.length ? { rawText: text, attachments } : {}),
    mentions,
    images,
    receiptClientId: receipt?.clientMessageId,
    ...(isQueued && { queued: true }),
    ...(isQueued && receipt?.queuedId && { queuedId: receipt.queuedId }),
    submittedAt: effectiveSubmittedAt,
  });
  write(id, { text: '', settings: current.settings });
}
