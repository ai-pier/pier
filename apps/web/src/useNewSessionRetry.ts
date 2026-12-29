import type { MutableRefObject } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import {
  appendAttachmentsToText,
  type Agent,
  type ReplySettings,
  type SessionMention,
} from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { buildFailedSendRecord, DELIVERY_UNKNOWN_CODE } from './composer-failed-send.ts';
import { discardImages, type DraftImage } from './draft-images.ts';
import type { PersistedDraftAttachment } from './draft-attachments.ts';
import { getDraftStorageNamespace, navigate, type FailedSendRecord } from './environment.ts';
import {
  dispatchNewSessionCreation,
  finalizeHomeCreationSuccess,
  persistHomeCreationFailure,
  rememberCreatedSessionDefaults,
  resolveCreationExecutionOptions,
  stageHomeCreationSubmission,
  type CreatedSessionHandoff,
  type CreationDraftOwnership,
  type PendingCreation,
} from './new-session-draft.ts';
import { readModelCatalog } from './model-catalog-cache.ts';
import {
  resolveUnknownNewSessionRetry,
  shouldInvalidateRuntimesOnCreateError,
  shouldKeepNewSessionRequestId,
} from './new-session-submission.ts';
import { pierKeys } from './pier-cache.ts';

export interface CreationCompletionState {
  demo: boolean;
  agent: Agent;
  agentLabel?: string;
  deviceId: string;
  activeProviderId: string;
  effectivePermissionMode?: string;
  permissionTouched: boolean;
  modelTouched: boolean;
  usingProxy?: boolean;
  pendingRef: MutableRefObject<PendingCreation | undefined>;
  requestRef: MutableRefObject<string>;
  draftVersionRef: MutableRefObject<string>;
  skipInitialDraftSyncRef: MutableRefObject<boolean>;
  setFailedSend: (value: FailedSendRecord | undefined) => void;
  setUnknownCreationVerified: (value: boolean) => void;
  setText: (value: string) => void;
  setPhotos: (value: DraftImage[]) => void;
  clearAttachments?: () => void;
  setMentions: (value: SessionMention[]) => void;
  closePicker: () => void;
  setPierMcp: (value: boolean) => void;
  setStandaloneSession?: (value: boolean) => void;
  setData?: (value: Record<string, unknown>) => void;
  onCreated?: (handoff: CreatedSessionHandoff) => void;
  close?: () => void;
  cache: QueryClient;
}

export function applyCreationCompletion(
  state: CreationCompletionState,
  params: {
    sessionId: string;
    nativeId?: string;
    requestId: string;
    submitCwd: string;
    submitText: string;
    submitMentions?: readonly SessionMention[];
    effectiveSettings?: ReplySettings;
    clearedHome: boolean;
  },
): void {
  state.pendingRef.current = undefined;
  state.setFailedSend(undefined);
  state.setUnknownCreationVerified(false);
  if (!params.clearedHome) state.skipInitialDraftSyncRef.current = true;
  state.requestRef.current = crypto.randomUUID();
  state.draftVersionRef.current = crypto.randomUUID();
  state.setText('');
  state.setPhotos([]);
  state.clearAttachments?.();
  state.setMentions([]);
  state.closePicker();
  state.setPierMcp(false);
  state.setStandaloneSession?.(false);
  state.setData?.({});
  rememberCreatedSessionDefaults({
    demo: state.demo,
    agent: state.agent,
    deviceId: state.deviceId,
    cwd: params.submitCwd,
    providerId: state.activeProviderId,
    effectivePermissionMode: state.effectivePermissionMode,
    permissionTouched: state.permissionTouched,
    modelTouched: state.modelTouched,
    sessionId: params.sessionId,
    effectiveSettings: params.effectiveSettings,
    usingProxy: Boolean(state.usingProxy),
  });
  state.onCreated?.({
    sessionId: params.sessionId,
    nativeId: params.nativeId,
    requestId: params.requestId,
    text: params.submitText,
    at: new Date().toISOString(),
    agent: state.agent,
    agentLabel: state.agentLabel,
    cwd: params.submitCwd,
    mentions: params.submitMentions,
  });
  navigate(params.sessionId);
  state.close?.();
  void state.cache.invalidateQueries({ queryKey: pierKeys.catalog });
}

export function handleNewSessionSubmitFailure(input: {
  cause: unknown;
  locale: 'zh' | 'en';
  submitRequestId: string;
  agent: Agent;
  deviceId: string;
  pendingKey: string;
  homeDraftId: string;
  persistHomeDraft?: boolean;
  creationSnapshot: PendingCreation;
  submitOwnership: CreationDraftOwnership;
  requestRef: MutableRefObject<string>;
  pendingRef: MutableRefObject<PendingCreation | undefined>;
  skipInitialDraftSyncRef: MutableRefObject<boolean>;
  setFailedSend: (value: FailedSendRecord | undefined) => void;
  cache: QueryClient;
}): void {
  const {
    cause,
    locale,
    submitRequestId,
    agent,
    deviceId,
    pendingKey,
    homeDraftId,
    persistHomeDraft = true,
    creationSnapshot,
    submitOwnership,
    requestRef,
    pendingRef,
    skipInitialDraftSyncRef,
    setFailedSend,
    cache,
  } = input;
  if (shouldInvalidateRuntimesOnCreateError(cause)) {
    void cache.invalidateQueries({ queryKey: ['runtimes', deviceId] });
    void cache.invalidateQueries({ queryKey: ['permission-modes', deviceId, agent] });
  }
  const failed = buildFailedSendRecord(cause, locale, submitRequestId, { agent, deviceId });
  if (!shouldKeepNewSessionRequestId(cause)) {
    requestRef.current = crypto.randomUUID();
  }
  const persistedFailure: PendingCreation = {
    ...creationSnapshot,
    requestId: requestRef.current,
    failedSend: failed,
    failedAt: failed.at,
  };
  pendingRef.current = persistedFailure;
  if (
    persistHomeDraft &&
    !persistHomeCreationFailure(pendingKey, homeDraftId, persistedFailure, submitOwnership)
  ) {
    skipInitialDraftSyncRef.current = true;
  }
  setFailedSend(failed);
}

export async function executeNewSessionSubmit(input: {
  client: PierClient;
  locale: 'zh' | 'en';
  pendingKey: string;
  homeDraftId: string;
  persistHomeDraft?: boolean;
  submitCwd: string;
  text: string;
  photos: readonly DraftImage[];
  attachments: readonly PersistedDraftAttachment[];
  mentions: readonly SessionMention[];
  pluginData: Record<string, unknown>;
  effectivePierMcp: boolean;
  defaultCompatibleProvider: boolean;
  proxyModel: string;
  providerDefaultModel?: string;
  modelSettings?: ReplySettings;
  sourceSessionId?: string;
  lineageKind?: 'fork' | 'switch-runtime';
  recordPreset?: (requestId: string) => void;
  submittingRef: MutableRefObject<boolean>;
  setBusy: (value: boolean) => void;
  setError: (value: string) => void;
  completion: CreationCompletionState;
}): Promise<void> {
  const {
    client,
    locale,
    pendingKey,
    homeDraftId,
    persistHomeDraft = true,
    submitCwd,
    text,
    photos,
    attachments,
    mentions,
    pluginData,
    effectivePierMcp,
    defaultCompatibleProvider,
    proxyModel,
    providerDefaultModel,
    modelSettings,
    sourceSessionId,
    lineageKind,
    recordPreset,
    submittingRef,
    setBusy,
    setError,
    completion,
  } = input;
  const { agent, deviceId, activeProviderId, effectivePermissionMode, usingProxy } = completion;
  submittingRef.current = true;
  const submitNamespace = getDraftStorageNamespace();
  const submitRequestId = completion.requestRef.current;
  const submitDraftVersion = completion.draftVersionRef.current;
  const submitDraftUpdatedAt = Date.now();
  const submitOwnership: CreationDraftOwnership = {
    requestId: submitRequestId,
    draftVersion: submitDraftVersion,
    storageNamespace: submitNamespace,
  };
  const submitMentions = mentions.length ? mentions.slice() : undefined;
  setBusy(true);
  setError('');
  completion.setFailedSend(undefined);
  completion.setUnknownCreationVerified(false);
  const creationSnapshot: PendingCreation = {
    deviceId,
    agent,
    cwd: submitCwd,
    text,
    images: [...photos],
    ...(attachments.length ? { attachments: [...attachments] } : {}),
    requestId: submitRequestId,
    draftVersion: submitDraftVersion,
    draftUpdatedAt: submitDraftUpdatedAt,
    updatedAt: submitDraftUpdatedAt,
    permissionMode: effectivePermissionMode,
    modelSettings,
    providerId: activeProviderId,
    proxyModel,
    pierMcp: effectivePierMcp,
    mentions: [...mentions],
    pluginData,
  };
  try {
    completion.pendingRef.current = creationSnapshot;
    if (persistHomeDraft) {
      stageHomeCreationSubmission(pendingKey, homeDraftId, creationSnapshot);
    }
    const cachedCatalog = readModelCatalog({
      client,
      deviceId: deviceId || undefined,
      agent,
      providerId: activeProviderId,
    });
    const { effectiveSettings, localMcpAccess, remoteMcpAccess } = resolveCreationExecutionOptions({
      usingProxy: Boolean(usingProxy),
      defaultCompatibleProvider,
      activeProviderId,
      proxyModel,
      providerDefaultModel,
      catalog: cachedCatalog,
      modelSettings,
      effectivePermissionMode,
      effectivePierMcp,
    });
    const wireText = appendAttachmentsToText(text, attachments, locale);
    const receipt = await dispatchNewSessionCreation({
      client,
      deviceId,
      agent,
      cwd: submitCwd,
      text: wireText,
      requestId: submitRequestId,
      photos,
      mentions: submitMentions,
      pluginData,
      effectiveSettings,
      localMcpAccess,
      remoteMcpAccess,
      sourceSessionId,
      lineageKind,
    });
    if (getDraftStorageNamespace() !== submitNamespace) return;
    recordPreset?.(submitRequestId);
    const { clearedHome } = persistHomeDraft
      ? await finalizeHomeCreationSuccess(pendingKey, homeDraftId, submitOwnership, photos)
      : (photos.length && (await discardImages(photos)), { clearedHome: false });
    if (getDraftStorageNamespace() !== submitNamespace) return;
    applyCreationCompletion(completion, {
      sessionId: receipt.sessionId,
      nativeId: receipt.nativeId,
      requestId: submitRequestId,
      submitCwd,
      submitText: wireText,
      submitMentions,
      effectiveSettings,
      clearedHome,
    });
  } catch (cause) {
    if (getDraftStorageNamespace() !== submitNamespace) return;
    handleNewSessionSubmitFailure({
      cause,
      locale,
      submitRequestId,
      agent,
      deviceId,
      pendingKey,
      homeDraftId,
      persistHomeDraft,
      creationSnapshot,
      submitOwnership,
      requestRef: completion.requestRef,
      pendingRef: completion.pendingRef,
      skipInitialDraftSyncRef: completion.skipInitialDraftSyncRef,
      setFailedSend: completion.setFailedSend,
      cache: completion.cache,
    });
  } finally {
    submittingRef.current = false;
    setBusy(false);
  }
}

export async function runNewSessionFailedRetry(input: {
  client: PierClient;
  pendingKey: string;
  homeDraftId: string;
  isEn: boolean;
  failedSend?: FailedSendRecord;
  unknownCreationVerified: boolean;
  busy: boolean;
  submittingRef: MutableRefObject<boolean>;
  setBusy: (value: boolean) => void;
  cwd: string;
  text: string;
  photos: readonly DraftImage[];
  mentions: readonly SessionMention[];
  completion: CreationCompletionState;
  submit: (options?: { cwd?: string }) => Promise<void>;
  options?: { cwd?: string };
}): Promise<void> {
  const {
    client,
    pendingKey,
    homeDraftId,
    isEn,
    failedSend,
    unknownCreationVerified,
    busy,
    submittingRef,
    setBusy,
    cwd,
    text,
    photos,
    mentions,
    completion,
    submit,
    options,
  } = input;
  const retainedRequestId =
    failedSend?.code === DELIVERY_UNKNOWN_CODE ||
    (Boolean(failedSend?.requestId) && failedSend?.requestId === completion.requestRef.current);
  if (!retainedRequestId) return submit(options);
  if (unknownCreationVerified) {
    completion.requestRef.current = crypto.randomUUID();
    completion.setUnknownCreationVerified(false);
    return submit(options);
  }
  if (submittingRef.current || busy) return;
  submittingRef.current = true;
  setBusy(true);
  const probeRequestId = completion.requestRef.current;
  const probeCwd = (options?.cwd ?? cwd).trim();
  const probeText = text;
  const probeMentions = mentions.length ? mentions.slice() : undefined;
  let shouldSubmitFresh = false;
  try {
    const resolution = await resolveUnknownNewSessionRetry({
      client,
      requestId: probeRequestId,
      pendingKey,
      homeDraftId,
      ownership: {
        requestId: probeRequestId,
        draftVersion: completion.draftVersionRef.current,
        storageNamespace: getDraftStorageNamespace(),
      },
      photos,
      isEn,
    });
    if (resolution.action === 'navigate') {
      applyCreationCompletion(completion, {
        sessionId: resolution.sessionId,
        nativeId: resolution.receipt.nativeId,
        requestId: probeRequestId,
        submitCwd: probeCwd,
        submitText: probeText,
        submitMentions: probeMentions,
        clearedHome: resolution.clearedHome,
      });
    } else if (resolution.action === 'retry-fresh') {
      completion.requestRef.current = crypto.randomUUID();
      shouldSubmitFresh = true;
    } else if (resolution.action === 'update-message') {
      completion.setUnknownCreationVerified(resolution.verifiedUnknown);
      completion.setFailedSend({ ...failedSend, message: resolution.message });
    }
  } finally {
    submittingRef.current = false;
    setBusy(false);
  }
  if (shouldSubmitFresh) await submit(options);
}
