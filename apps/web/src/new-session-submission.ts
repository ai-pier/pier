import type { Agent, PierMcpAccess, Receipt, ReplySettings, SessionMention } from '@ai-pier/core';
import { PierClientError, type PierClient } from '@ai-pier/sdk';
import { isDeliveryUnknownError } from './composer-failed-send.ts';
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

/**
 * On NewSession, only uncertain delivery outcomes keep the original `requestId`
 * locked for operation reconciliation. Settings conflicts (`reply_settings_unavailable`)
 * reject deterministically before native creation and have no dedicated conflict
 * card on Home, so they must rotate to a fresh `requestId` for 1-click retry.
 */
export function shouldKeepNewSessionRequestId(error: unknown): boolean {
  return isDeliveryUnknownError(error);
}

export type UnknownCreationProbeResult =
  | { status: 'completed'; receipt: Receipt & { sessionId: string } }
  | { status: 'submitted' }
  | { status: 'failed' }
  | { status: 'unknown' };

/**
 * Inspect the daemon's authoritative operation journal before retrying a
 * `delivery_unknown` creation so retries never double-create completed sessions
 * and never spin indefinitely on a dead `unknown` requestId.
 */
export async function probeUnknownNewSessionCreation(
  client: PierClient,
  requestId: string,
): Promise<UnknownCreationProbeResult> {
  try {
    const op = await client.operation(requestId);
    if (op.state === 'completed' && op.receipt?.sessionId) {
      return { status: 'completed', receipt: { ...op.receipt, sessionId: op.receipt.sessionId } };
    }
    if (op.state === 'submitted') return { status: 'submitted' };
    if (op.state === 'failed') return { status: 'failed' };
    return { status: 'unknown' };
  } catch (error) {
    if (
      error instanceof PierClientError &&
      (error.code === 'operation_not_found' || error.status === 404)
    ) {
      return { status: 'failed' };
    }
    return { status: 'unknown' };
  }
}

export type UnknownCreationResolution =
  | { action: 'navigate'; sessionId: string; clearedHome: boolean }
  | { action: 'retry-fresh' }
  | { action: 'update-message'; message: string; verifiedUnknown: boolean }
  | { action: 'abort' };

/**
 * Resolve a user-initiated retry on a `delivery_unknown` creation by consulting
 * the daemon's operation journal before ever creating a fresh requestId.
 */
export async function resolveUnknownNewSessionRetry(input: {
  client: PierClient;
  requestId: string;
  pendingKey: string;
  homeDraftId: string;
  ownership: CreationDraftOwnership;
  photos: readonly DraftImage[];
  isEn: boolean;
}): Promise<UnknownCreationResolution> {
  const { client, requestId, pendingKey, homeDraftId, ownership, photos, isEn } = input;
  const outcome = await probeUnknownNewSessionCreation(client, requestId);
  if (!matchesOwnershipScope(ownership)) return { action: 'abort' };
  if (outcome.status === 'completed') {
    const { clearedHome } = await finalizeHomeCreationSuccess(
      pendingKey,
      homeDraftId,
      ownership,
      photos,
    );
    if (!matchesOwnershipScope(ownership)) return { action: 'abort' };
    return { action: 'navigate', sessionId: outcome.receipt.sessionId, clearedHome };
  }
  if (outcome.status === 'submitted') {
    return {
      action: 'update-message',
      verifiedUnknown: false,
      message: isEn
        ? 'Previous creation is still running on the daemon. Please wait a moment and check again.'
        : '上次创建仍在后台执行中，请稍候再核对状态，避免重复创建。',
    };
  }
  if (outcome.status === 'failed') return { action: 'retry-fresh' };
  return {
    action: 'update-message',
    verifiedUnknown: true,
    message: isEn
      ? 'Server has no confirmed session for this request. Confirm no duplicate chat appeared, then click again to send as a new request.'
      : '服务端未能确认上次创建结果。请确认会话列表中未出现新对话，再次点击将以新请求重新发起。',
  };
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
