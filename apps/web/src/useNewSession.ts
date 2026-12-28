import { useCreationExecutionPresets } from './useCreationExecutionPresets.ts';
import { presetModelSettings } from './execution-preset-selection.ts';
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
  type ReplySettings,
  type Session,
  type SessionMention,
} from '@ai-pier/core';
import { focusInputIfDesktop } from '@ai-pier/react';
import {
  getDraftStorageNamespace,
  loadDraft,
  problem,
  saveDraft,
  type FailedSendRecord,
} from './environment.ts';
import { useLocale } from './i18n.tsx';
import { useDictation } from './useDictation.tsx';
import type { EditorHandle } from './MarkdownEditor.tsx';
import { insertMentionIntoText, sessionToMention } from './SessionMentionPicker.tsx';
import { discardImages, type DraftImage } from './draft-images.ts';
import { useDraftAttachments } from './useDraftAttachments.ts';
import { attachHomeDraftFiles, updatePluginDataRecord } from './new-session-submission.ts';
import { executeNewSessionSubmit, runNewSessionFailedRetry } from './useNewSessionRetry.ts';
import {
  draftKey,
  type NewSessionProps,
  saveLastUsedAgent,
  type PendingCreation,
  pendingCreation,
  resolveInitialHomeCreationState,
  savePendingCreationIfOwned,
  clearPendingCreationIfOwned,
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
  sourceSessionId,
  lineageKind,
  preserveForm = false,
  onCreated,
}: NewSessionProps) {
  const { locale, isEn } = useLocale();
  const cache = useQueryClient();
  const key = demo ? draftKey + '.demo' : draftKey;
  const homeDraftId = demo ? 'home-composer.demo' : 'home-composer';
  const mountedNamespace = useRef(getDraftStorageNamespace());
  const initialState = useRef(
    resolveInitialHomeCreationState(
      pendingCreation(key),
      initialText === undefined ? loadDraft(homeDraftId) : undefined,
    ),
  );
  const pending = useRef(initialState.current.pending);
  const savedHomeDraft = useRef(initialState.current.homeDraft);
  const skipInitialDraftSync = useRef(initialText !== undefined);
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
  const [modelSettings, setModelSettings] = useState<ReplySettings | undefined>(
    pending.current?.modelSettings,
  );
  const [modelTouched, setModelTouched] = useState(
    Boolean(pending.current?.modelSettings || pending.current?.proxyModel),
  );
  const [providerId, setProviderId] = useState(pending.current?.providerId ?? nativeProviderId);
  const [providerTouched, setProviderTouched] = useState(Boolean(pending.current?.providerId));
  const [proxyModel, setProxyModel] = useState(pending.current?.proxyModel ?? '');
  const [pluginData, setData] = useState<Record<string, unknown>>(
    initialPluginData ?? pending.current?.pluginData ?? {},
  );
  const [pierMcp, setPierMcp] = useState(
    pending.current?.pierMcp === true || initialPreset !== 'standard',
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
  const { effectiveModelSettings, effectiveProxyModel } = useRememberedCreationModel({
    client,
    deviceId,
    demo,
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
    settings: {
      ...(usingProxy
        ? { model: effectiveProxyModel.trim() || undefined, effort: effectiveModelSettings?.effort }
        : effectiveModelSettings),
      permissionMode: effectivePermissionMode,
    },
    apply(preset) {
      const proxy = preset.providerId !== nativeProviderId;
      setAgent(preset.agent);
      setProviderId(preset.providerId ?? nativeProviderId);
      setProviderTouched(true);
      setModelSettings(
        proxy
          ? preset.effort
            ? { effort: preset.effort }
            : undefined
          : presetModelSettings(preset),
      );
      setProxyModel(proxy ? (preset.model ?? '') : '');
      setModelTouched(true);
      setPermissionMode(preset.permissionMode);
      setPermissionTouched(true);
      changed();
    },
  });
  const [error, setError] = useState('');
  const uploadNewSessionFile = useCallback(
    (file: File, signal: AbortSignal) =>
      client.uploadAttachment(file, { ...(deviceId && { deviceId }), signal }),
    [client, deviceId],
  );
  const initialDeviceAttachments = useMemo(() => {
    const pendingDeviceId = pending.current?.deviceId ?? '';
    if (pending.current?.attachments?.length && pendingDeviceId === deviceId) {
      return pending.current.attachments;
    }
    return deviceId ? undefined : loadDraft(homeDraftId).attachments;
  }, [deviceId, homeDraftId]);
  const fileAttachments = useDraftAttachments({
    scopeKey: `new-session:${deviceId || 'local'}`,
    initialPersisted: initialDeviceAttachments,
    isEn,
    upload: uploadNewSessionFile,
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

  const changed = useCallback(() => {
    const ownedPending = pending.current;
    request.current = crypto.randomUUID();
    draftVersion.current = crypto.randomUUID();
    pending.current = undefined;
    if (ownedPending) {
      clearPendingCreationIfOwned(key, {
        requestId: ownedPending.requestId,
        draftVersion: ownedPending.draftVersion,
        storageNamespace: mountedNamespace.current,
      });
    }
    setFailedSend(undefined);
    setUnknownCreationVerified(false);
  }, [key]);

  const dismissFailedSend = useCallback(() => {
    setFailedSend(undefined);
    setUnknownCreationVerified(false);
    if (pending.current) {
      const owned = pending.current;
      pending.current = { ...owned, failedSend: undefined };
      savePendingCreationIfOwned(key, pending.current, {
        requestId: owned.requestId,
        draftVersion: owned.draftVersion,
        storageNamespace: mountedNamespace.current,
      });
    }
  }, [key]);

  useEffect(() => {
    if (skipInitialDraftSync.current) {
      skipInitialDraftSync.current = false;
      return;
    }
    if (getDraftStorageNamespace() !== mountedNamespace.current) return;
    try {
      const localAttachments =
        !deviceId && fileAttachments.scopeKey === 'new-session:local'
          ? fileAttachments.persistedAttachments
          : undefined;
      saveDraft(homeDraftId, {
        text,
        draftVersion: draftVersion.current,
        ...(photos.length ? { images: photos } : {}),
        ...(localAttachments?.length ? { attachments: localAttachments } : {}),
        ...(mentions.length ? { mentions } : {}),
        ...(failedSend ? { failedSend } : {}),
      });
    } catch (storageError) {
      console.warn('[ai-pier] Failed to persist home composer draft:', storageError);
    }
  }, [
    homeDraftId,
    deviceId,
    text,
    photos,
    fileAttachments.scopeKey,
    fileAttachments.persistedAttachments,
    mentions,
    failedSend,
  ]);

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

  useCreationSeedSync({
    seedNonce,
    initialPluginData,
    initialPreset,
    initialDeviceId,
    initialAgent,
    preferredAgent,
    preferredPermissionMode,
    initialCwd,
    initialText,
    preserveForm,
    promptRef,
    changed,
    clearAutoBoundCwd,
    setData,
    setPierMcp,
    setDeviceId,
    setAgent,
    setCwd,
    setCwdTouched,
    setPermissionMode,
    setPermissionTouched,
    setModelSettings,
    setProxyModel,
    setModelTouched,
    setText,
  });

  function selectRuntime(nextAgent: Agent) {
    if (nextAgent === agent) return;
    setAgent(nextAgent);
    if (!demo) saveLastUsedAgent(nextAgent);
    setPermissionMode(undefined);
    setPermissionTouched(false);
    setModelSettings(undefined);
    setModelTouched(false);
    if (!providerTouched) {
      setProviderId(nativeProviderId);
    }
    setProxyModel('');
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
    onCreated,
    close,
    cache,
  };

  async function submit(options?: { cwd?: string }) {
    const submitCwd = (options?.cwd ?? cwd).trim();
    const hasReadyAttachments = fileAttachments.readyAttachments.length > 0;
    if (
      submittingRef.current ||
      voice.active ||
      busy ||
      presets.applying ||
      !canCreate ||
      pendingFiles.current ||
      fileAttachments.uploading ||
      fileAttachments.hasError ||
      !submitCwd ||
      (!text.trim() && !photos.length && !hasReadyAttachments)
    )
      return;
    if (deviceId && ((!text.trim() && !hasReadyAttachments) || !remoteAgents?.includes(agent)))
      return;
    await executeNewSessionSubmit({
      client,
      locale,
      pendingKey: key,
      homeDraftId,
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

  function retryFailedSubmit(options?: { cwd?: string }) {
    return runNewSessionFailedRetry({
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
  }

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
    modelSettings: effectiveModelSettings,
    setModelSettings,
    setModelTouched,
    setProviderId,
    providerTouched,
    setProviderTouched,
    proxyModel: effectiveProxyModel,
    setProxyModel,
    pluginData,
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
