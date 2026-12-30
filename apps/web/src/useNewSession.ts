import { useCreationExecutionPresets } from './useCreationExecutionPresets.ts';
import {
  canAutoFocusNewSessionPrompt,
  resolveInitialCreationCwd,
  useCreationSeedSync,
  useNewSessionRuntime,
  useRememberedCreationModel,
} from './useNewSessionRuntime.ts';
import { useBoundCwdSync } from './useBoundCwdSync.ts';
import { useMentionPicker } from './useMentionPicker.ts';
import type { ActiveMentionRange } from './mention-candidates.ts';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  nativeProviderId,
  sessionMentionLimits,
  type Agent,
  type Session,
  type SessionMention,
} from '@ai-pier/core';
import { focusInputIfDesktop } from '@ai-pier/react';
import { getDraftStorageNamespace, loadDraft, type FailedSendRecord } from './environment.ts';
import { useLocale } from './i18n.tsx';
import { useDictation } from './useDictation.tsx';
import type { EditorHandle } from './MarkdownEditor.tsx';
import { insertMentionIntoText, sessionToMention } from './SessionMentionPicker.tsx';
import { discardImages, type DraftImage } from './draft-images.ts';
import {
  attachHomeDraftFiles,
  useHomeDraftSync,
  useNewSessionAttachments,
} from './new-session-attachments.ts';
import { updatePluginDataRecord } from './new-session-submission.ts';
import {
  executeNewSessionSubmit,
  runNewSessionFailedRetry,
  usePendingCreationReset,
} from './useNewSessionRetry.ts';
import {
  buildCreatePresetSnapshot,
  canExecuteNewSessionSubmit,
  resolveCreatePresetModelUpdate,
  useCreateModelSelectionActions,
  useCreateModelSelectionState,
} from './useCreateModelSelection.ts';
import {
  draftKey,
  type NewSessionProps,
  saveLastUsedAgent,
  pendingCreation,
  resolveInitialHomeCreationState,
  aggregateRecentDirs,
} from './new-session-draft.ts';

export type { NewSessionProps } from './new-session-draft.ts';
export function useNewSession({
  seedNonce = 0,
  client,
  sessions = [],
  initialCwd,
  initialDeviceId,
  initialAgent,
  preferredAgent,
  preferredPermissionMode,
  initialText,
  close,
  demo = false,
  initialPreset = 'standard',
  initialPluginData,
  standalone = false,
  sourceSessionId,
  lineageKind,
  preserveForm = false,
  onCreated,
}: NewSessionProps) {
  const { locale, isEn } = useLocale();
  const cache = useQueryClient();
  const key = demo ? draftKey + '.demo' : draftKey;
  const homeDraftId = demo ? 'home-composer.demo' : 'home-composer';
  const isSeededEntry = initialText !== undefined;
  const mountedNamespace = useRef(getDraftStorageNamespace());
  const initialState = useRef(
    isSeededEntry
      ? { pending: undefined, homeDraft: undefined }
      : resolveInitialHomeCreationState(pendingCreation(key), loadDraft(homeDraftId)),
  );
  const pending = useRef(initialState.current.pending);
  const savedHomeDraft = useRef(initialState.current.homeDraft);
  const skipInitialDraftSync = useRef(isSeededEntry);
  const [deviceId, setDeviceId] = useState(initialDeviceId ?? pending.current?.deviceId ?? '');
  const [selectedAgent, setAgent] = useState<Agent>(initialAgent ?? pending.current?.agent ?? '');
  const fallbackSessionCwd = useMemo(
    () => aggregateRecentDirs(sessions, deviceId)[0]?.path ?? '',
    [sessions, deviceId],
  );
  const [cwdTouched, setCwdTouched] = useState(Boolean(initialCwd || pending.current?.cwd));
  const [cwd, setCwd] = useState(() =>
    resolveInitialCreationCwd({
      initialCwd,
      pendingCwd: pending.current?.cwd,
      seededDevice: initialDeviceId ?? pending.current?.deviceId ?? '',
      demo,
      sessions,
    }),
  );
  useEffect(() => {
    if (!cwdTouched && !cwd && fallbackSessionCwd) setCwd(fallbackSessionCwd);
  }, [cwdTouched, cwd, fallbackSessionCwd]);
  const [text, setText] = useState(
    initialText ?? pending.current?.text ?? savedHomeDraft.current?.text ?? '',
  );
  const [permissionMode, setPermissionMode] = useState(pending.current?.permissionMode);
  const [permissionTouched, setPermissionTouched] = useState(
    Boolean(pending.current?.permissionMode),
  );
  const modelSelection = useCreateModelSelectionState(pending.current);
  const {
    modelSettings,
    setModelSettings,
    proxyModel,
    setProxyModel,
    modelTouched,
    explicitModelSelection,
    setModelTouchedWithExplicit,
    resetModelSelection,
    applyPresetModelSelection,
  } = modelSelection;
  const [providerId, setProviderId] = useState(pending.current?.providerId ?? nativeProviderId);
  const [providerTouched, setProviderTouched] = useState(Boolean(pending.current?.providerId));
  const [pluginData, setData] = useState<Record<string, unknown>>(
    initialPluginData ?? pending.current?.pluginData ?? {},
  );
  const [standaloneSession, setStandaloneSession] = useState(
    Boolean(standalone || savedHomeDraft.current?.standalone),
  );
  const [pierMcp, setPierMcp] = useState(
    pending.current?.pierMcp === true ||
      initialPreset !== 'standard' ||
      savedHomeDraft.current?.enableMcp === true,
  );
  const runtime = useNewSessionRuntime({
    client,
    deviceId,
    demo,
    sessions,
    selectedAgent,
    preferredAgent,
    providerTouched,
    providerId,
    permissionTouched,
    permissionMode,
    preferredPermissionMode,
  });
  const {
    remote,
    remoteAgents,
    agent,
    canCreate,
    selectedRuntime,
    activeProviderId,
    usingProxy,
    capabilities,
    effectivePermissionMode,
    defaultCompatibleProvider,
  } = runtime;
  const { clearAutoBoundCwd } = useBoundCwdSync({
    deviceId,
    agent,
    boundCwd: selectedRuntime?.boundCwd,
    cwd,
    setCwd,
  });
  const {
    effectiveModelSettings,
    effectiveProxyModel,
    explicitOrRememberedProxyModel,
    proxyModelState,
  } = useRememberedCreationModel({
    client,
    deviceId,
    cwd,
    demo,
    isEn,
    agent,
    activeProviderId,
    usingProxy,
    providerDefaultModel: runtime.activeProvider?.defaultModel,
    modelTouched,
    modelSettings,
    proxyModel,
  });
  const [photos, setPhotos] = useState<DraftImage[]>(
    pending.current?.images ?? savedHomeDraft.current?.images ?? [],
  );
  const [mentions, setMentions] = useState<SessionMention[]>(
    pending.current?.mentions ?? savedHomeDraft.current?.mentions ?? [],
  );
  const picker = useMentionPicker({
    sessions,
    onPick: pickMention,
    mentions,
    currentCwd: cwd.trim(),
    currentDeviceId: deviceId || undefined,
    pluginData,
  });
  const [busy, setBusy] = useState(false);
  const presets = useCreationExecutionPresets({
    client,
    runtime,
    deviceId: deviceId || undefined,
    cwd,
    busy,
    demo,
    isEn,
    settings: buildCreatePresetSnapshot({
      usingProxy: Boolean(usingProxy),
      effectiveProxyModel,
      effectiveModelSettings,
      effectivePermissionMode,
    }),
    apply(preset) {
      const { nextSettings, nextProxy } = resolveCreatePresetModelUpdate(preset);
      setAgent(preset.agent);
      setProviderId(preset.providerId ?? nativeProviderId);
      setProviderTouched(true);
      applyPresetModelSelection(nextSettings, nextProxy);
      setPermissionMode(preset.permissionMode);
      setPermissionTouched(true);
      changed();
    },
  });
  const [error, setError] = useState('');
  const fileAttachments = useNewSessionAttachments({
    client,
    isSeededEntry,
    seedNonce,
    deviceId,
    homeDraftId,
    pending: pending.current,
    isEn,
    onError: setError,
  });
  const [failedSend, setFailedSend] = useState<FailedSendRecord | undefined>(() =>
    initialText === undefined
      ? (pending.current?.failedSend ?? savedHomeDraft.current?.failedSend)
      : undefined,
  );
  const [unknownCreationVerified, setUnknownCreationVerified] = useState(false);
  const request = useRef(pending.current?.requestId ?? crypto.randomUUID());
  const draftVersion = useRef(
    pending.current?.draftVersion ?? savedHomeDraft.current?.draftVersion ?? crypto.randomUUID(),
  );
  const pendingFiles = useRef(false);
  const submittingRef = useRef(false);
  const promptRef = useRef<EditorHandle>(null);
  const composerBoxRef = useRef<HTMLDivElement>(null);
  const voice = useDictation(
    promptRef,
    text,
    (value) => {
      setText(value);
      picker.close();
      changed();
    },
    busy ||
      !!text.trim() ||
      photos.length > 0 ||
      fileAttachments.attachments.length > 0 ||
      mentions.length > 0,
  );

  function pickMention(target: Session, mentionRange: ActiveMentionRange | null) {
    const caret = promptRef.current?.getCaret() ?? text.length;
    const { nextText, nextCaret } = insertMentionIntoText(
      text,
      mentionRange,
      caret,
      target.title || target.id,
    );
    promptRef.current?.queueCaret(nextCaret);
    setText(nextText);
    setMentions((prev) =>
      prev.some((m) => m.sessionId === target.id)
        ? prev
        : [...prev, sessionToMention(target)].slice(0, sessionMentionLimits.count),
    );
    changed();
    promptRef.current?.focus();
  }

  function removeMention(targetSessionId: string) {
    setMentions((prev) => prev.filter((m) => m.sessionId !== targetSessionId));
    changed();
  }

  useEffect(() => {
    if (canAutoFocusNewSessionPrompt()) focusInputIfDesktop(promptRef.current);
  }, []);

  const { changed, dismissFailedSend } = usePendingCreationReset({
    pendingKey: key,
    isSeededEntry,
    mountedNamespaceRef: mountedNamespace,
    pendingRef: pending,
    requestRef: request,
    draftVersionRef: draftVersion,
    setFailedSend,
    setUnknownCreationVerified,
  });

  const { consumeSuppressSeedChanged } = useHomeDraftSync({
    isSeededEntry,
    initialText,
    pendingKey: key,
    homeDraftId,
    deviceId,
    text,
    photos,
    attachmentScopeKey: fileAttachments.scopeKey,
    persistedAttachments: fileAttachments.persistedAttachments,
    mentions,
    failedSend,
    standalone: standaloneSession,
    enableMcp: pierMcp,
    mountedNamespaceRef: mountedNamespace,
    pendingRef: pending,
    savedHomeDraftRef: savedHomeDraft,
    requestRef: request,
    draftVersionRef: draftVersion,
    skipInitialDraftSyncRef: skipInitialDraftSync,
    setText,
    setPhotos,
    setMentions,
    setFailedSend,
    setUnknownCreationVerified,
    setStandaloneSession,
    setPierMcp,
  });

  const setScopedPluginData = useCallback(
    (id: string, value: unknown) => {
      let updated = false;
      setData((prev) => {
        const result = updatePluginDataRecord(prev, id, value);
        updated = result.updated;
        return result.next;
      });
      if (updated) changed();
    },
    [changed],
  );
  const enableMcp = useCallback(() => setPierMcp(true), []);
  const disableMcp = useCallback(() => setPierMcp(false), []);
  const clearStandalone = useCallback(() => setStandaloneSession(false), []);

  const { currentModelValue, handleChangeModel, handleSanitizeInheritedModel } =
    useCreateModelSelectionActions({
      usingProxy: Boolean(usingProxy),
      explicitOrRememberedProxyModel,
      effectiveModelSettings,
      demo,
      agent,
      activeProviderId,
      changed,
      state: modelSelection,
    });

  useCreationSeedSync({
    seedNonce,
    initialPluginData,
    standalone,
    currentStandalone: standaloneSession,
    initialPreset,
    initialDeviceId,
    initialAgent,
    preferredAgent,
    preferredPermissionMode,
    initialCwd,
    initialText,
    preserveForm,
    promptRef,
    changed: () => {
      if (!consumeSuppressSeedChanged()) changed();
    },
    clearAutoBoundCwd,
    setData,
    setStandaloneSession,
    setPierMcp,
    setDeviceId,
    setAgent,
    setCwd,
    setCwdTouched,
    setPermissionMode,
    setPermissionTouched,
    setModelSettings,
    setProxyModel,
    setModelTouched: setModelTouchedWithExplicit,
    setText,
  });

  function selectRuntime(nextAgent: Agent) {
    if (nextAgent === agent) return;
    setAgent(nextAgent);
    if (!demo) saveLastUsedAgent(nextAgent);
    setPermissionMode(undefined);
    setPermissionTouched(false);
    resetModelSelection();
    if (!providerTouched) setProviderId(nativeProviderId);
    changed();
  }
  async function add(files: File[]) {
    if (!files.length || pendingFiles.current || busy) return;
    pendingFiles.current = true;
    try {
      const result = await attachHomeDraftFiles({
        existingPhotos: photos,
        files,
        allowImages: !deviceId,
        isEn,
        addAttachments: fileAttachments.addFiles,
      });
      if (result.nextPhotos) setPhotos(result.nextPhotos);
      if (result.didAdd) changed();
      setError(result.error);
    } finally {
      pendingFiles.current = false;
    }
  }
  const completionState = {
    demo,
    agent,
    agentLabel:
      selectedRuntime?.label ?? (deviceId ? remote?.creationAgentLabels?.[agent] : undefined),
    deviceId,
    activeProviderId,
    effectivePermissionMode,
    permissionTouched,
    modelTouched,
    usingProxy,
    pendingRef: pending,
    requestRef: request,
    draftVersionRef: draftVersion,
    skipInitialDraftSyncRef: skipInitialDraftSync,
    setFailedSend,
    setUnknownCreationVerified,
    setText,
    setPhotos,
    clearAttachments: fileAttachments.clearAttachments,
    setMentions,
    closePicker: picker.close,
    setPierMcp,
    setStandaloneSession,
    setData,
    onCreated,
    close,
    cache,
  };

  async function submit(options?: { cwd?: string }) {
    const submitCwd = (options?.cwd ?? cwd).trim();
    if (
      !canExecuteNewSessionSubmit({
        submitting: submittingRef.current,
        voiceActive: voice.active,
        busy,
        presetsApplying: presets.applying,
        canCreate,
        missingProxyModel: Boolean(usingProxy && proxyModelState.missingModel),
        pendingFiles: pendingFiles.current,
        attachmentsUploading: fileAttachments.uploading,
        attachmentsHasError: fileAttachments.hasError,
        submitCwd,
        text,
        photosCount: photos.length,
        readyAttachmentsCount: fileAttachments.readyAttachments.length,
        deviceId,
        agent,
        remoteAgents,
      })
    )
      return;
    await executeNewSessionSubmit({
      client,
      locale,
      pendingKey: key,
      homeDraftId,
      persistHomeDraft: !isSeededEntry,
      submitCwd,
      text,
      photos,
      attachments: fileAttachments.readyPersistedAttachments,
      mentions,
      pluginData,
      effectivePierMcp: !deviceId && pierMcp && Boolean(capabilities.data?.pierMcp),
      defaultCompatibleProvider: Boolean(defaultCompatibleProvider),
      proxyModel: effectiveProxyModel,
      providerDefaultModel: runtime.activeProvider?.defaultModel,
      modelSettings: effectiveModelSettings,
      explicitModelSelection,
      canListModels: selectedRuntime?.canListModels,
      sourceSessionId,
      lineageKind,
      recordPreset: demo
        ? undefined
        : (reqId) => presets.state.record({ ...presets.current, requestId: reqId }),
      submittingRef,
      setBusy,
      setError,
      completion: completionState,
    });
  }

  const retryFailedSubmit = (options?: { cwd?: string }) =>
    runNewSessionFailedRetry({
      client,
      pendingKey: key,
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
      completion: completionState,
      submit,
      options,
    });
  return {
    locale,
    isEn,
    deviceId,
    setDeviceId,
    setAgent,
    cwd,
    setCwd,
    setCwdTouched,
    text,
    setText,
    setPermissionMode,
    setPermissionTouched,
    currentModelValue,
    explicitModelSelection,
    handleChangeModel,
    handleSanitizeInheritedModel,
    resetModelSelection,
    setProviderId,
    providerTouched,
    setProviderTouched,
    proxyModelState,
    pluginData,
    standaloneSession,
    clearStandalone,
    pierMcp,
    setPierMcp,
    runtime,
    presets,
    photos,
    setPhotos,
    attachments: fileAttachments.attachments,
    attachmentsUploading: fileAttachments.uploading,
    attachmentsHasError: fileAttachments.hasError,
    readyAttachments: fileAttachments.readyAttachments,
    removeAttachment: (attKey: string) => {
      fileAttachments.removeAttachment(attKey);
      setError('');
      changed();
    },
    retryAttachment: (attKey: string) => {
      setError('');
      fileAttachments.retryAttachment(attKey);
    },
    mentions,
    picker,
    busy,
    error,
    failedSend,
    unknownCreationVerified,
    dismissFailedSend,
    promptRef,
    composerBoxRef,
    voice,
    removeMention,
    changed,
    setScopedPluginData,
    enableMcp,
    disableMcp,
    selectRuntime,
    clearAutoBoundCwd,
    add,
    submit,
    retryFailedSubmit,
  };
}
