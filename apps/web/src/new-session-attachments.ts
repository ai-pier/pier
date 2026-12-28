import { useCallback, useMemo } from 'react';
import type { SessionMention } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import type { DraftImage } from './draft-images.ts';
import { partitionSelectedFiles, type PersistedDraftAttachment } from './draft-attachments.ts';
import { problem } from './environment.ts';
import { loadDraft, saveDraft, type FailedSendRecord } from './draft-persistence.ts';
import type { PendingCreation } from './new-session-draft.ts';
import { attachHomeDraftImages } from './new-session-submission.ts';
import { useDraftAttachments } from './useDraftAttachments.ts';

export function resolveInitialNewSessionAttachments(input: {
  isSeededEntry: boolean;
  deviceId: string;
  homeDraftId: string;
  pending?: PendingCreation;
}): readonly PersistedDraftAttachment[] | undefined {
  if (input.isSeededEntry) return undefined;
  const pendingDeviceId = input.pending?.deviceId ?? '';
  if (input.pending?.attachments?.length && pendingDeviceId === input.deviceId) {
    return input.pending.attachments;
  }
  return input.deviceId ? undefined : loadDraft(input.homeDraftId).attachments;
}

export function persistHomeComposerDraft(input: {
  isSeededEntry: boolean;
  homeDraftId: string;
  deviceId: string;
  text: string;
  draftVersion: string;
  photos: readonly DraftImage[];
  attachmentScopeKey: string;
  persistedAttachments?: readonly PersistedDraftAttachment[];
  mentions: readonly SessionMention[];
  failedSend?: FailedSendRecord;
}): void {
  if (input.isSeededEntry) return;
  try {
    const localAttachments =
      !input.deviceId && input.attachmentScopeKey === 'new-session:local'
        ? input.persistedAttachments
        : undefined;
    saveDraft(input.homeDraftId, {
      text: input.text,
      draftVersion: input.draftVersion,
      ...(input.photos.length ? { images: [...input.photos] } : {}),
      ...(localAttachments?.length ? { attachments: [...localAttachments] } : {}),
      ...(input.mentions.length ? { mentions: [...input.mentions] } : {}),
      ...(input.failedSend ? { failedSend: input.failedSend } : {}),
    });
  } catch (storageError) {
    console.warn('[ai-pier] Failed to persist home composer draft:', storageError);
  }
}

export async function attachHomeDraftFiles(input: {
  existingPhotos: readonly DraftImage[];
  files: readonly File[];
  allowImages: boolean;
  isEn: boolean;
  addAttachments: (files: readonly File[]) => void;
}): Promise<{ nextPhotos?: DraftImage[]; didAdd: boolean; error: string }> {
  const { images, attachments } = partitionSelectedFiles(input.files, input.allowImages);
  const errors: string[] = [];
  let nextPhotos: DraftImage[] | undefined;
  let didAdd = false;
  if (images.length) {
    try {
      const next = await attachHomeDraftImages(input.existingPhotos, images);
      if (next) {
        nextPhotos = next;
        didAdd = true;
      }
    } catch (cause) {
      errors.push(problem(cause, input.isEn ? 'en' : 'zh'));
    }
  }
  if (attachments.length) {
    try {
      input.addAttachments(attachments);
      didAdd = true;
    } catch (cause) {
      errors.push(problem(cause, input.isEn ? 'en' : 'zh'));
    }
  }
  return { nextPhotos, didAdd, error: errors.join(' ') };
}

export function useNewSessionAttachments(input: {
  client: PierClient;
  isSeededEntry: boolean;
  seedNonce: number;
  deviceId: string;
  homeDraftId: string;
  pending?: PendingCreation;
  isEn: boolean;
  onError: (message: string) => void;
}) {
  const { client, isSeededEntry, seedNonce, deviceId, homeDraftId, pending, isEn, onError } = input;
  const upload = useCallback(
    (file: File, signal: AbortSignal) =>
      client.uploadAttachment(file, { ...(deviceId && { deviceId }), signal }),
    [client, deviceId],
  );
  const initialPersisted = useMemo(
    () =>
      resolveInitialNewSessionAttachments({
        isSeededEntry,
        deviceId,
        homeDraftId,
        pending,
      }),
    [isSeededEntry, deviceId, homeDraftId, pending],
  );
  const scopeKey = isSeededEntry
    ? `new-session:seeded:${seedNonce}:${deviceId || 'local'}`
    : `new-session:${deviceId || 'local'}`;
  return useDraftAttachments({
    scopeKey,
    initialPersisted,
    isEn,
    upload,
    onError,
  });
}
