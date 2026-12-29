import { useCallback, useEffect, useMemo, useRef, type MutableRefObject } from 'react';
import type { SessionMention } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import type { DraftImage } from './draft-images.ts';
import { partitionSelectedFiles, type PersistedDraftAttachment } from './draft-attachments.ts';
import { problem } from './environment.ts';
import {
  getDraftStorageNamespace,
  loadDraft,
  saveDraft,
  type Draft,
  type FailedSendRecord,
} from './draft-persistence.ts';
import {
  pendingCreation,
  resolveInitialHomeCreationState,
  type PendingCreation,
} from './new-session-draft.ts';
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
  standalone?: boolean;
  enableMcp?: boolean;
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
      ...(input.standalone ? { standalone: true } : {}),
      ...(input.enableMcp ? { enableMcp: true } : {}),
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

/**
 * Coordinates home-draft persistence and hook-level seeded (`initialText !== undefined`)
 * <-> ordinary home (`undefined`) transitions on a reused `NewSession` instance:
 * - Blocks persisting stale seeded text into `homeDraftId` during transition frames;
 * - Rehydrates the ordinary home draft when returning from seeded mode to home mode;
 * - Clears in-memory state without touching persisted home drafts when entering seeded mode.
 */
export function useHomeDraftSync(input: {
  isSeededEntry: boolean;
  initialText?: string;
  pendingKey: string;
  homeDraftId: string;
  deviceId: string;
  text: string;
  photos: readonly DraftImage[];
  attachmentScopeKey: string;
  persistedAttachments?: readonly PersistedDraftAttachment[];
  mentions: readonly SessionMention[];
  failedSend?: FailedSendRecord;
  standalone: boolean;
  enableMcp: boolean;
  mountedNamespaceRef: MutableRefObject<string>;
  pendingRef: MutableRefObject<PendingCreation | undefined>;
  savedHomeDraftRef: MutableRefObject<Draft | undefined>;
  requestRef: MutableRefObject<string>;
  draftVersionRef: MutableRefObject<string>;
  skipInitialDraftSyncRef: MutableRefObject<boolean>;
  setText: (value: string) => void;
  setPhotos: (value: DraftImage[]) => void;
  setMentions: (value: SessionMention[]) => void;
  setFailedSend: (value: FailedSendRecord | undefined) => void;
  setUnknownCreationVerified: (value: boolean) => void;
  setStandaloneSession: (value: boolean) => void;
  setPierMcp: (value: boolean) => void;
}): {
  consumeSuppressSeedChanged: () => boolean;
} {
  const prevSeededRef = useRef(input.isSeededEntry);
  const suppressNextSeedChangedRef = useRef(false);
  const blockHomeDraftPersist =
    input.isSeededEntry || prevSeededRef.current !== input.isSeededEntry;

  useEffect(() => {
    const wasSeeded = prevSeededRef.current;
    if (wasSeeded === input.isSeededEntry) return;
    prevSeededRef.current = input.isSeededEntry;
    input.skipInitialDraftSyncRef.current = true;
    if (!input.isSeededEntry) {
      suppressNextSeedChangedRef.current = true;
      const restored = resolveInitialHomeCreationState(
        pendingCreation(input.pendingKey),
        loadDraft(input.homeDraftId),
      );
      input.pendingRef.current = restored.pending;
      input.savedHomeDraftRef.current = restored.homeDraft;
      input.requestRef.current = restored.pending?.requestId ?? crypto.randomUUID();
      input.draftVersionRef.current =
        restored.pending?.draftVersion ?? restored.homeDraft?.draftVersion ?? crypto.randomUUID();
      input.setText(restored.pending?.text ?? restored.homeDraft?.text ?? '');
      input.setPhotos(restored.pending?.images ?? restored.homeDraft?.images ?? []);
      input.setMentions(restored.pending?.mentions ?? restored.homeDraft?.mentions ?? []);
      input.setFailedSend(restored.pending?.failedSend ?? restored.homeDraft?.failedSend);
      input.setStandaloneSession(Boolean(restored.homeDraft?.standalone));
      input.setPierMcp(
        Boolean(restored.pending?.pierMcp === true || restored.homeDraft?.enableMcp === true),
      );
      input.setUnknownCreationVerified(false);
    } else {
      input.pendingRef.current = undefined;
      input.savedHomeDraftRef.current = undefined;
      input.requestRef.current = crypto.randomUUID();
      input.draftVersionRef.current = crypto.randomUUID();
      input.setText(input.initialText ?? '');
      input.setPhotos([]);
      input.setMentions([]);
      input.setFailedSend(undefined);
      input.setUnknownCreationVerified(false);
    }
  }, [input.isSeededEntry, input.pendingKey, input.homeDraftId]);

  useEffect(() => {
    if (input.skipInitialDraftSyncRef.current) {
      input.skipInitialDraftSyncRef.current = false;
      return;
    }
    if (getDraftStorageNamespace() !== input.mountedNamespaceRef.current) return;
    persistHomeComposerDraft({
      isSeededEntry: blockHomeDraftPersist,
      homeDraftId: input.homeDraftId,
      deviceId: input.deviceId,
      text: input.text,
      draftVersion: input.draftVersionRef.current,
      photos: input.photos,
      attachmentScopeKey: input.attachmentScopeKey,
      persistedAttachments: input.persistedAttachments,
      mentions: input.mentions,
      failedSend: input.failedSend,
      standalone: input.standalone,
      enableMcp: input.enableMcp,
    });
  }, [
    blockHomeDraftPersist,
    input.homeDraftId,
    input.deviceId,
    input.text,
    input.photos,
    input.attachmentScopeKey,
    input.persistedAttachments,
    input.mentions,
    input.failedSend,
    input.standalone,
    input.enableMcp,
  ]);

  const consumeSuppressSeedChanged = useCallback(() => {
    if (!suppressNextSeedChangedRef.current) return false;
    suppressNextSeedChangedRef.current = false;
    return true;
  }, []);

  return { consumeSuppressSeedChanged };
}
