import type { Agent, PierMcpAccess, Receipt, ReplySettings, SessionMention } from '@ai-pier/core';
import { PierClientError, type PierClient } from '@ai-pier/sdk';
import { isDeliveryUnknownError } from './composer-failed-send.ts';
import {
  discardImages,
  encodeImages,
  storeImages,
  validateImages,
  type DraftImage,
} from './draft-images.ts';
import { partitionSelectedFiles } from './draft-attachments.ts';
import { problem } from './environment.ts';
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

/** Retry transient transport/5xx/408 failures during broker handoffs without hammering deterministic 4xx errors. */
export function shouldRetryRuntimeQuery(failureCount: number, error: unknown): boolean {
  if (failureCount >= 2) return false;
  if (
    error instanceof PierClientError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408
  ) {
    return false;
  }
  return true;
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
      ...(!snapshot.deviceId && snapshot.attachments?.length
        ? { attachments: snapshot.attachments }
        : {}),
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

const RUNTIME_REFRESH_ERROR_CODES = new Set([
  'invalid_directory',
  'permission_mode_unavailable',
  'create_unavailable',
  'runtime_unavailable',
]);

/** True when a creation error indicates cached runtime metadata/boundCwd/permission modes may be stale. */
export function shouldInvalidateRuntimesOnCreateError(error: unknown): boolean {
  return error instanceof PierClientError && RUNTIME_REFRESH_ERROR_CODES.has(error.code);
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
  | { status: 'completed-missing-id' }
  | { status: 'submitted' }
  | { status: 'failed' }
  | { status: 'unknown' }
  | { status: 'probe-error' };

/**
 * Inspect the daemon's authoritative operation journal before retrying a
 * `delivery_unknown` creation so retries never double-create completed sessions
 * and never unlock fresh UUID rotation on transient probe/network/proxy errors.
 */
export async function probeUnknownNewSessionCreation(
  client: PierClient,
  requestId: string,
): Promise<UnknownCreationProbeResult> {
  try {
    const op = await client.operation(requestId);
    if (op.state === 'completed') {
      if (op.receipt?.sessionId) {
        return { status: 'completed', receipt: { ...op.receipt, sessionId: op.receipt.sessionId } };
      }
      return { status: 'completed-missing-id' };
    }
    if (op.state === 'submitted') return { status: 'submitted' };
    if (op.state === 'failed') return { status: 'failed' };
    if (op.state === 'unknown') return { status: 'unknown' };
    return { status: 'probe-error' };
  } catch (error) {
    // Only an explicit daemon `operation_not_found` proves the request was never claimed.
    // Generic 404 (e.g. proxy/gateway), 401/403, 5xx, and network errors stay `probe-error`.
    if (error instanceof PierClientError && error.code === 'operation_not_found') {
      return { status: 'failed' };
    }
    return { status: 'probe-error' };
  }
}

export type UnknownCreationResolution =
  | {
      action: 'navigate';
      sessionId: string;
      receipt: Receipt & { sessionId: string };
      clearedHome: boolean;
    }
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
    return {
      action: 'navigate',
      sessionId: outcome.receipt.sessionId,
      receipt: outcome.receipt,
      clearedHome,
    };
  }
  if (outcome.status === 'completed-missing-id') {
    return {
      action: 'update-message',
      verifiedUnknown: false,
      message: isEn
        ? 'The session was already created, but its receipt is missing a session address. Refresh the session list instead of resending.'
        : '原生会话已创建，但回执缺少会话地址，请刷新会话列表查找，不要重复提交。',
    };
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
  if (outcome.status === 'probe-error') {
    return {
      action: 'update-message',
      verifiedUnknown: false,
      message: isEn
        ? 'Could not reach the daemon to verify the previous request. Please try checking again shortly without creating a duplicate.'
        : '暂时无法连接服务端核对上次创建状态，请稍后重试核对，切勿重复创建。',
    };
  }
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
        ...(!persistedFailure.deviceId && persistedFailure.attachments?.length
          ? { attachments: persistedFailure.attachments }
          : {}),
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
