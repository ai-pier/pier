import type { Agent, PierMcpAccess, Receipt, ReplySettings, SessionMention } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import {
  discardImages,
  encodeImages,
  storeImages,
  validateImages,
  type DraftImage,
} from './draft-images.ts';
import { getDraftStorageNamespace, saveDraft } from './draft-persistence.ts';
import { readModelCatalog } from './model-catalog-cache.ts';
import {
  clearHomeDraftIfOwned,
  clearPendingCreationIfOwned,
  filterUnreferencedHomeImages,
  resolveCreationExecutionOptions,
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

export type ReconciledNewSessionRequest =
  | { kind: 'completed'; receipt: Receipt & { sessionId: string } }
  | { kind: 'rotate'; nextRequestId: string }
  | { kind: 'reuse' };

/**
 * Reconcile a retained creation requestId before retrying:
 * - settled `completed`: recover the already-created session without duplicate creation;
 * - settled `failed`: rotate to a fresh requestId so SendJournal does not replay the cached failure forever;
 * - `pending`/`unknown`/not-found: reuse the original requestId to preserve idempotency.
 */
export async function reconcilePendingNewSessionRequest(
  client: PierClient,
  requestId: string,
): Promise<ReconciledNewSessionRequest> {
  try {
    const operation = await client.operation(requestId);
    if (operation.state === 'completed' && operation.receipt?.sessionId) {
      return {
        kind: 'completed',
        receipt: { ...operation.receipt, sessionId: operation.receipt.sessionId },
      };
    }
    if (operation.state === 'failed') {
      return { kind: 'rotate', nextRequestId: crypto.randomUUID() };
    }
    return { kind: 'reuse' };
  } catch {
    return { kind: 'reuse' };
  }
}

export async function attachHomeDraftImages(
  existing: readonly DraftImage[],
  files: File[],
): Promise<DraftImage[] | null> {
  const attachNamespace = getDraftStorageNamespace();
  validateImages(existing, files);
  const added = await storeImages(files);
  if (getDraftStorageNamespace() !== attachNamespace) {
    await discardImages(added);
    return null;
  }
  return [...existing, ...added];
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

export type NewSessionSubmissionAttemptOutcome =
  | { kind: 'stale' }
  | {
      kind: 'ok';
      receipt: { sessionId: string; nativeId?: string };
      requestId: string;
      ownership: CreationDraftOwnership;
      effectiveSettings?: ReplySettings;
    }
  | {
      kind: 'error';
      cause: unknown;
      requestId: string;
      ownership: CreationDraftOwnership;
      snapshot: PendingCreation;
    };

export async function executeNewSessionCreationAttempt(input: {
  client: PierClient;
  key: string;
  homeDraftId: string;
  submitNamespace: string;
  initialRequestId: string;
  draftVersion: string;
  hadPriorFailedSend: boolean;
  deviceId: string;
  agent: Agent;
  cwd: string;
  text: string;
  photos: readonly DraftImage[];
  mentions: readonly SessionMention[];
  pluginData: Record<string, unknown>;
  usingProxy: boolean;
  defaultCompatibleProvider: boolean;
  activeProviderId: string;
  proxyModel: string;
  providerDefaultModel?: string;
  modelSettings?: ReplySettings;
  effectivePermissionMode?: string;
  effectivePierMcp: boolean;
  sourceSessionId?: string;
  lineageKind?: 'fork' | 'switch-runtime';
  onRequestIdRotated: (nextRequestId: string) => void;
  onStaged: (snapshot: PendingCreation) => void;
}): Promise<NewSessionSubmissionAttemptOutcome> {
  let submitRequestId = input.initialRequestId;
  const now = Date.now();
  let ownership: CreationDraftOwnership = {
    requestId: submitRequestId,
    draftVersion: input.draftVersion,
    storageNamespace: input.submitNamespace,
  };
  let snapshot: PendingCreation = {
    deviceId: input.deviceId,
    agent: input.agent,
    cwd: input.cwd,
    text: input.text,
    images: [...input.photos],
    requestId: submitRequestId,
    draftVersion: input.draftVersion,
    draftUpdatedAt: now,
    updatedAt: now,
    permissionMode: input.effectivePermissionMode,
    modelSettings: input.modelSettings,
    providerId: input.activeProviderId,
    proxyModel: input.proxyModel,
    pierMcp: input.effectivePierMcp,
    mentions: [...input.mentions],
    pluginData: input.pluginData,
  };
  try {
    let reconciledReceipt: { sessionId: string; nativeId?: string } | undefined;
    if (input.hadPriorFailedSend) {
      const reconciled = await reconcilePendingNewSessionRequest(input.client, submitRequestId);
      if (getDraftStorageNamespace() !== input.submitNamespace) return { kind: 'stale' };
      if (reconciled.kind === 'completed') {
        reconciledReceipt = reconciled.receipt;
      } else if (reconciled.kind === 'rotate') {
        submitRequestId = reconciled.nextRequestId;
        input.onRequestIdRotated(submitRequestId);
        ownership = { ...ownership, requestId: submitRequestId };
        snapshot = { ...snapshot, requestId: submitRequestId };
      }
    }
    input.onStaged(snapshot);
    stageHomeCreationSubmission(input.key, input.homeDraftId, snapshot);
    const cachedCatalog = readModelCatalog({
      client: input.client,
      deviceId: input.deviceId || undefined,
      agent: input.agent,
      providerId: input.activeProviderId,
    });
    const { effectiveSettings, localMcpAccess, remoteMcpAccess } = resolveCreationExecutionOptions({
      usingProxy: input.usingProxy,
      defaultCompatibleProvider: input.defaultCompatibleProvider,
      activeProviderId: input.activeProviderId,
      proxyModel: input.proxyModel,
      providerDefaultModel: input.providerDefaultModel,
      catalog: cachedCatalog,
      modelSettings: input.modelSettings,
      effectivePermissionMode: input.effectivePermissionMode,
      effectivePierMcp: input.effectivePierMcp,
    });
    const receipt =
      reconciledReceipt ??
      (await dispatchNewSessionCreation({
        client: input.client,
        deviceId: input.deviceId,
        agent: input.agent,
        cwd: input.cwd,
        text: input.text,
        requestId: submitRequestId,
        photos: input.photos,
        mentions: input.mentions.length ? input.mentions.slice() : undefined,
        pluginData: input.pluginData,
        effectiveSettings,
        localMcpAccess,
        remoteMcpAccess,
        sourceSessionId: input.sourceSessionId,
        lineageKind: input.lineageKind,
      }));
    if (getDraftStorageNamespace() !== input.submitNamespace) return { kind: 'stale' };
    return {
      kind: 'ok',
      receipt,
      requestId: submitRequestId,
      ownership,
      effectiveSettings,
    };
  } catch (cause) {
    if (getDraftStorageNamespace() !== input.submitNamespace) return { kind: 'stale' };
    return {
      kind: 'error',
      cause,
      requestId: submitRequestId,
      ownership,
      snapshot,
    };
  }
}
