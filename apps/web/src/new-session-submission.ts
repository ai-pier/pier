import type { Agent, PierMcpAccess, ReplySettings, SessionMention } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { discardImages, encodeImages, type DraftImage } from './draft-images.ts';
import { getDraftStorageNamespace, saveDraft } from './draft-persistence.ts';
import {
  clearHomeDraftIfOwned,
  clearPendingCreationIfOwned,
  filterUnreferencedHomeImages,
  saveHomeDraftIfOwned,
  savePendingCreation,
  savePendingCreationIfOwned,
  type CreationDraftOwnership,
  type PendingCreation,
} from './new-session-draft.ts';

function matchesOwnershipScope(ownership?: CreationDraftOwnership): boolean {
  return (
    ownership?.storageNamespace === undefined ||
    getDraftStorageNamespace() === ownership.storageNamespace
  );
}

export function stageHomeCreationSubmission(
  pendingKey: string,
  homeDraftId: string,
  snapshot: PendingCreation,
): void {
  savePendingCreation(pendingKey, snapshot);
  try {
    saveDraft(homeDraftId, {
      text: snapshot.text,
      requestId: snapshot.requestId,
      draftVersion: snapshot.draftVersion,
      ...(snapshot.images.length ? { images: snapshot.images } : {}),
      ...(snapshot.mentions?.length ? { mentions: snapshot.mentions } : {}),
    });
  } catch (storageError) {
    console.warn('[ai-pier] Failed to stamp home composer draft version:', storageError);
  }
}

export async function dispatchNewSessionCreation(input: {
  client: PierClient;
  deviceId: string;
  agent: Agent;
  cwd: string;
  text: string;
  requestId: string;
  photos: readonly DraftImage[];
  mentions?: readonly SessionMention[];
  pluginData: Record<string, unknown>;
  effectiveSettings?: ReplySettings;
  localMcpAccess?: PierMcpAccess;
  remoteMcpAccess: PierMcpAccess;
  sourceSessionId?: string;
  lineageKind?: 'fork' | 'switch-runtime';
}) {
  const {
    client,
    deviceId,
    agent,
    cwd,
    text,
    requestId,
    photos,
    mentions,
    pluginData,
    effectiveSettings,
    localMcpAccess,
    remoteMcpAccess,
    sourceSessionId,
    lineageKind,
  } = input;
  const receipt = deviceId
    ? await client.createWorkspaceSession({
        deviceId,
        agent,
        cwd,
        text,
        requestId,
        pierMcp: remoteMcpAccess,
        ...(effectiveSettings && { settings: effectiveSettings }),
        ...(mentions && { mentions }),
        pluginData,
        ...(sourceSessionId && { sourceSessionId }),
        ...(lineageKind && { lineageKind }),
      })
    : await client.create(agent, cwd, text, requestId, {
        images: await encodeImages(photos),
        settings: effectiveSettings,
        ...(mentions && { mentions }),
        ...(localMcpAccess && { pierMcp: localMcpAccess }),
        pluginData,
        ...(sourceSessionId && { sourceSessionId }),
        ...(lineageKind && { lineageKind }),
      });
  if (!receipt.sessionId) throw new Error('原生会话已创建，但回执缺少会话地址，请刷新列表查找。');
  return { ...receipt, sessionId: receipt.sessionId };
}

export async function finalizeHomeCreationSuccess(
  pendingKey: string,
  homeDraftId: string,
  ownership: CreationDraftOwnership,
  photos: readonly DraftImage[],
): Promise<{ clearedHome: boolean }> {
  if (!matchesOwnershipScope(ownership)) return { clearedHome: false };
  clearPendingCreationIfOwned(pendingKey, ownership);
  const clearedHome = clearHomeDraftIfOwned(homeDraftId, ownership);
  const orphanPhotos = filterUnreferencedHomeImages(homeDraftId, pendingKey, photos);
  if (orphanPhotos.length) await discardImages(orphanPhotos);
  return { clearedHome };
}

export function updatePluginDataRecord(
  prev: Record<string, unknown>,
  id: string,
  value: unknown,
): { next: Record<string, unknown>; updated: boolean } {
  const had = Object.prototype.hasOwnProperty.call(prev, id);
  if (value === undefined) {
    if (!had) return { next: prev, updated: false };
    const next = { ...prev };
    delete next[id];
    return { next, updated: true };
  }
  if (had && JSON.stringify(prev[id]) === JSON.stringify(value)) {
    return { next: prev, updated: false };
  }
  return { next: { ...prev, [id]: value }, updated: true };
}

export function persistHomeCreationFailure(
  pendingKey: string,
  homeDraftId: string,
  persistedFailure: PendingCreation,
  ownership: CreationDraftOwnership,
): boolean {
  if (!matchesOwnershipScope(ownership)) return false;
  savePendingCreationIfOwned(pendingKey, persistedFailure, ownership);
  try {
    return saveHomeDraftIfOwned(
      homeDraftId,
      {
        text: persistedFailure.text,
        requestId: persistedFailure.requestId,
        draftVersion: persistedFailure.draftVersion,
        ...(persistedFailure.images.length ? { images: persistedFailure.images } : {}),
        ...(persistedFailure.mentions?.length ? { mentions: persistedFailure.mentions } : {}),
        ...(persistedFailure.failedSend ? { failedSend: persistedFailure.failedSend } : {}),
      },
      ownership,
    );
  } catch (storageError) {
    console.warn('[ai-pier] Failed to persist home composer failure state:', storageError);
    return false;
  }
}
