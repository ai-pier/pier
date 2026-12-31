import { sessionMentionLimits, type SessionMention } from '@ai-pier/core';
import type { DraftImage } from '../draft-images.ts';
import type { PersistedDraftAttachment } from '../draft-attachments.ts';
import {
  CLEARED_REQUEST_ENVELOPE,
  EMPTY_REQUEST_ENVELOPE,
  readDraftPendingReconciles,
  upsertPendingReconcile,
  type Draft,
} from '../draft-schema.ts';
import { combineDraftText } from '../draft-events.ts';
import { computeDraftContentSignature } from '../send-in-progress-details.ts';

function normalizeText(text: string): string {
  return text.replace(/\r\n?/g, '\n').trim();
}

function mergeMentions(
  existing: readonly SessionMention[] | undefined,
  restored: readonly SessionMention[] | undefined,
): SessionMention[] | undefined {
  if (!existing?.length && !restored?.length) return undefined;
  const seen = new Set<string>();
  const merged: SessionMention[] = [];
  for (const item of [...(existing ?? []), ...(restored ?? [])]) {
    if (seen.has(item.sessionId)) continue;
    seen.add(item.sessionId);
    merged.push(item);
    if (merged.length >= sessionMentionLimits.count) break;
  }
  return merged.length ? merged : undefined;
}

function mergeDraftImages(
  existing: readonly DraftImage[] | undefined,
  restored: readonly DraftImage[] | undefined,
): DraftImage[] | undefined {
  if (!existing?.length && !restored?.length) return undefined;
  const seen = new Set<string>();
  const merged: DraftImage[] = [];
  for (const item of [...(existing ?? []), ...(restored ?? [])]) {
    if (seen.has(item.key)) continue;
    seen.add(item.key);
    merged.push(item);
  }
  return merged.length ? merged : undefined;
}

function mergeDraftAttachments(
  existing?: readonly PersistedDraftAttachment[],
  restored?: readonly PersistedDraftAttachment[],
): PersistedDraftAttachment[] | undefined {
  if (!existing?.length && !restored?.length) return undefined;
  const merged: PersistedDraftAttachment[] = [];
  const seen = new Set<string>();
  for (const item of [...(existing ?? []), ...(restored ?? [])]) {
    if (seen.has(item.key)) continue;
    seen.add(item.key);
    merged.push(item);
  }
  return merged.length ? merged : undefined;
}

/**
 * Pure draft merge used by both "放回输入框" (restore unlinked/unconfirmed/syncing copy)
 * and "取消发送" (cancel pending). Never overwrites newer text the user has already typed.
 */
export function buildRestoredComposerDraft(
  current: Draft,
  payload: {
    requestId: string;
    text: string;
    mentions?: readonly SessionMention[];
    images?: readonly DraftImage[];
    attachments?: readonly PersistedDraftAttachment[];
  },
  options?: { preserveRequestId?: boolean },
): Draft {
  const preserveRequestId = options?.preserveRequestId === true;
  if (current.requestId === payload.requestId) {
    const nextDraft: Draft = {
      ...current,
      text: current.text || payload.text,
      mentions: mergeMentions(current.mentions, payload.mentions),
      images: mergeDraftImages(current.images, payload.images),
      attachments: mergeDraftAttachments(current.attachments, payload.attachments),
      ...(preserveRequestId ? { failedSend: undefined } : CLEARED_REQUEST_ENVELOPE),
    };
    return preserveRequestId
      ? {
          ...nextDraft,
          requestDraftSignature: computeDraftContentSignature(nextDraft),
          requestCancelled: true,
        }
      : nextDraft;
  }

  const hasCurrentPayload = Boolean(
    current.text.trim() ||
    current.images?.length ||
    current.attachments?.length ||
    current.mentions?.length,
  );
  if (preserveRequestId && hasCurrentPayload) {
    const preview = payload.text.trim().slice(0, 120);
    return {
      ...current,
      pendingReconcile: undefined,
      pendingReconciles: upsertPendingReconcile(readDraftPendingReconciles(current), {
        requestId: payload.requestId,
        at: Date.now(),
        ...(preview ? { textPreview: preview } : {}),
      }),
    };
  }

  const existingText = current.text;
  const restoredText = payload.text;
  const nextText = !existingText.trim()
    ? restoredText
    : !restoredText.trim() || normalizeText(existingText) === normalizeText(restoredText)
      ? existingText
      : combineDraftText(existingText, restoredText);

  const restoredDraft: Draft = {
    ...current,
    text: nextText,
    mentions: mergeMentions(current.mentions, payload.mentions),
    images: mergeDraftImages(current.images, payload.images),
    attachments: mergeDraftAttachments(current.attachments, payload.attachments),
    ...(preserveRequestId ? { requestId: payload.requestId } : EMPTY_REQUEST_ENVELOPE),
    ...(current.failedSend?.requestId === payload.requestId ? { failedSend: undefined } : {}),
  };
  return preserveRequestId
    ? {
        ...restoredDraft,
        requestDraftSignature: computeDraftContentSignature(restoredDraft),
        requestCancelled: true,
      }
    : restoredDraft;
}
