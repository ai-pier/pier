import { useCreationExecutionPresets } from './useCreationExecutionPresets.ts';
import { presetModelSettings } from './execution-preset-selection.ts';
import { useNewSessionRuntime } from './useNewSessionRuntime.ts';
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
import { PierClientError } from '@ai-pier/sdk';
import { focusInputIfDesktop } from '@ai-pier/react';
import {
  getDraftStorageNamespace,
  loadDraft,
  navigate,
  problem,
  saveDraft,
  type FailedSendRecord,
} from './environment.ts';
import { buildFailedSendRecord, DELIVERY_UNKNOWN_CODE } from './composer-failed-send.ts';
import { useLocale } from './i18n.tsx';
import { useDictation } from './useDictation.tsx';
import type { EditorHandle } from './MarkdownEditor.tsx';
import { insertMentionIntoText, sessionToMention } from './SessionMentionPicker.tsx';
import { discardImages, storeImages, validateImages, type DraftImage } from './draft-images.ts';
import { pierKeys } from './pier-cache.ts';
import { readModelCatalog } from './model-catalog-cache.ts';
import {
  resolveUnknownNewSessionRetry,
  shouldKeepNewSessionRequestId,
  updatePluginDataRecord,
} from './new-session-submission.ts';
import {
  draftKey,
  type NewSessionProps,
  readLastUsedCwd,
  readLastUsedModel,
  saveLastUsedAgent,
  saveLastUsedModel,
  type PendingCreation,
  pendingCreation,
  resolveInitialHomeCreationState,
  resolveRememberedModelSettings,
  savePendingCreationIfOwned,
  clearPendingCreationIfOwned,
  dispatchNewSessionCreation,
  finalizeHomeCreationSuccess,
  stageHomeCreationSubmission,
  persistHomeCreationFailure,
  resolveCreationExecutionOptions,
  rememberCreatedSessionDefaults,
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
  const [cwd, setCwd] = useState(() => {
    const seededDevice = initialDeviceId ?? pending.current?.deviceId ?? '';
    return (
      initialCwd ??
      pending.current?.cwd ??
      (!demo ? readLastUsedCwd(seededDevice) : undefined) ??
      aggregateRecentDirs(sessions, seededDevice)[0]?.path ??
      ''
    );
  });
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
  const rememberedModelState = useMemo(() => {
    if (demo || !agent) return { stored: undefined, resolved: undefined };
    const stored = readLastUsedModel(agent, activeProviderId);
    if (!stored) return { stored: undefined, resolved: undefined };
    const cachedCatalog = readModelCatalog({
      client,
      deviceId: deviceId || undefined,
      agent,
      providerId: activeProviderId,
    });
    const resolved = resolveRememberedModelSettings({
      remembered: stored,
      catalog: cachedCatalog,
      isProxy: usingProxy,
      providerDefaultModel: runtime.activeProvider?.defaultModel,
    });
    return { stored, resolved };
  }, [
    demo,
    agent,
    activeProviderId,
    client,
    deviceId,
    usingProxy,
    runtime.activeProvider?.defaultModel,
  ]);
  const rememberedModel = rememberedModelState.resolved;
  useEffect(() => {
    if (demo || !agent || modelTouched) return;
    const { stored, resolved } = rememberedModelState;
    if (!stored) return;
    if (stored.model !== resolved?.model || stored.effort !== resolved?.effort) {
      saveLastUsedModel(agent, resolved, activeProviderId);
    }
  }, [demo, agent, activeProviderId, modelTouched, rememberedModelState]);
  const effectiveModelSettings = modelTouched
    ? modelSettings
    : usingProxy
      ? rememberedModel?.effort
        ? { effort: rememberedModel.effort }
        : undefined
      : rememberedModel;
  const effectiveProxyModel = modelTouched ? proxyModel : (rememberedModel?.model ?? '');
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
    busy || !!text.trim() || photos.length > 0 || mentions.length > 0,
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
    focusInputIfDesktop(promptRef.current);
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
      saveDraft(homeDraftId, {
        text,
        draftVersion: draftVersion.current,
        ...(photos.length ? { images: photos } : {}),
        ...(mentions.length ? { mentions } : {}),
        ...(failedSend ? { failedSend } : {}),
      });
    } catch (storageError) {
      console.warn('[ai-pier] Failed to persist home composer draft:', storageError);
    }
  }, [homeDraftId, text, photos, mentions, failedSend]);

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

  // Apply subsequent openNewSession / runtime-switch seeds in place without unmounting
  // so uncommitted draft text, photos, and @mentions survive plugin context attachment from Home.
  const appliedSeedRef = useRef(seedNonce);
  useEffect(() => {
    if (appliedSeedRef.current === seedNonce) return;
    appliedSeedRef.current = seedNonce;
    if (initialPluginData !== undefined) {
      setData(initialPluginData);
      setPierMcp(initialPreset !== 'standard');
    } else if (
      initialText === undefined &&
      initialAgent === undefined &&
      initialDeviceId === undefined
    ) {
      setData({});
      setPierMcp(initialPreset !== 'standard');
    } else if (initialPreset !== 'standard') {
      setPierMcp(true);
    }
    if (!preserveForm) {
      if (initialDeviceId !== undefined) setDeviceId(initialDeviceId);
      if (initialAgent !== undefined) setAgent(initialAgent);
      else if (preferredAgent) setAgent('');
      if (initialCwd !== undefined) {
        clearAutoBoundCwd();
        setCwd(initialCwd);
        setCwdTouched(Boolean(initialCwd));
      }
      if (preferredPermissionMode !== undefined || initialAgent !== undefined) {
        setPermissionMode(undefined);
        setPermissionTouched(false);
      }
      if (initialAgent !== undefined || initialDeviceId !== undefined) {
        setModelSettings(undefined);
        setProxyModel('');
        setModelTouched(false);
      }
    }
    if (initialText !== undefined) setText(initialText);
    changed();
    focusInputIfDesktop(promptRef.current);
  }, [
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
    changed,
    clearAutoBoundCwd,
  ]);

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
    if (deviceId || !files.length || pendingFiles.current || busy) return;
    const attachNamespace = getDraftStorageNamespace();
    pendingFiles.current = true;
    try {
      validateImages(photos, files);
      const added = await storeImages(files);
      if (getDraftStorageNamespace() !== attachNamespace) {
        await discardImages(added);
        return;
      }
      setPhotos([...photos, ...added]);
      setError('');
      changed();
    } catch (cause) {
      setError(problem(cause));
    } finally {
      pendingFiles.current = false;
    }
  }

  async function submit(options?: { cwd?: string }) {
    const submitCwd = (options?.cwd ?? cwd).trim();
    if (
      submittingRef.current ||
      voice.active ||
      busy ||
      presets.applying ||
      !canCreate ||
      pendingFiles.current ||
      !submitCwd ||
      (!text.trim() && !photos.length)
    )
      return;
    if (deviceId && (!text.trim() || !remoteAgents?.includes(agent))) return;
    submittingRef.current = true;
    const effectivePierMcp = !deviceId && pierMcp && Boolean(capabilities.data?.pierMcp);
    const submitNamespace = getDraftStorageNamespace();
    const submitRequestId = request.current;
    const submitDraftVersion = draftVersion.current;
    const submitDraftUpdatedAt = Date.now();
    const submitOwnership = {
      requestId: submitRequestId,
      draftVersion: submitDraftVersion,
      storageNamespace: submitNamespace,
    };
    const submitText = text;
    const submitMentions = mentions.length ? mentions.slice() : undefined;
    setBusy(true);
    setError('');
    setFailedSend(undefined);
    setUnknownCreationVerified(false);
    const creationSnapshot: PendingCreation = {
      deviceId,
      agent,
      cwd: submitCwd,
      text: submitText,
      images: photos,
      requestId: submitRequestId,
      draftVersion: submitDraftVersion,
      draftUpdatedAt: submitDraftUpdatedAt,
      updatedAt: submitDraftUpdatedAt,
      permissionMode: effectivePermissionMode,
      modelSettings: effectiveModelSettings,
      providerId: activeProviderId,
      proxyModel: effectiveProxyModel,
      pierMcp: effectivePierMcp,
      mentions,
      pluginData,
    };
    try {
      pending.current = creationSnapshot;
      stageHomeCreationSubmission(key, homeDraftId, creationSnapshot);
      const cachedCatalog = readModelCatalog({
        client,
        deviceId: deviceId || undefined,
        agent,
        providerId: activeProviderId,
      });
      const { effectiveSettings, localMcpAccess, remoteMcpAccess } =
        resolveCreationExecutionOptions({
          usingProxy,
          defaultCompatibleProvider: Boolean(defaultCompatibleProvider),
          activeProviderId,
          proxyModel: effectiveProxyModel,
          providerDefaultModel: runtime.activeProvider?.defaultModel,
          catalog: cachedCatalog,
          modelSettings: effectiveModelSettings,
          effectivePermissionMode,
          effectivePierMcp,
        });
      const receipt = await dispatchNewSessionCreation({
        client,
        deviceId,
        agent,
        cwd: submitCwd,
        text: submitText,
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
      if (!demo) {
        presets.state.record({ ...presets.current, requestId: submitRequestId });
      }
      const { clearedHome } = await finalizeHomeCreationSuccess(
        key,
        homeDraftId,
        submitOwnership,
        photos,
      );
      if (getDraftStorageNamespace() !== submitNamespace) return;
      pending.current = undefined;
      setFailedSend(undefined);
      setUnknownCreationVerified(false);
      if (!clearedHome) skipInitialDraftSync.current = true;
      request.current = crypto.randomUUID();
      draftVersion.current = crypto.randomUUID();
      setText('');
      setPhotos([]);
      setMentions([]);
      picker.close();
      setPierMcp(false);
      rememberCreatedSessionDefaults({
        demo,
        agent,
        deviceId,
        cwd: submitCwd,
        providerId: activeProviderId,
        effectivePermissionMode,
        permissionTouched,
        modelTouched,
        sessionId: receipt.sessionId,
        effectiveSettings,
        usingProxy,
      });
      onCreated?.({
        sessionId: receipt.sessionId,
        nativeId: receipt.nativeId,
        requestId: submitRequestId,
        text: submitText,
        at: new Date().toISOString(),
        agent,
        agentLabel:
          selectedRuntime?.label ?? (deviceId ? remote?.creationAgentLabels?.[agent] : undefined),
        cwd: submitCwd,
        mentions: submitMentions,
      });
      navigate(receipt.sessionId);
      close?.();
      void cache.invalidateQueries({ queryKey: pierKeys.catalog });
    } catch (cause) {
      if (getDraftStorageNamespace() !== submitNamespace) return;
      if (
        cause instanceof PierClientError &&
        [
          'invalid_directory',
          'permission_mode_unavailable',
          'create_unavailable',
          'runtime_unavailable',
        ].includes(cause.code)
      ) {
        void cache.invalidateQueries({ queryKey: ['runtimes', deviceId] });
        void cache.invalidateQueries({ queryKey: ['permission-modes', deviceId, agent] });
      }
      const failed = buildFailedSendRecord(cause, locale, submitRequestId, { agent, deviceId });
      if (!shouldKeepNewSessionRequestId(cause)) {
        request.current = crypto.randomUUID();
      }
      const persistedFailure: PendingCreation = {
        ...creationSnapshot,
        requestId: request.current,
        failedSend: failed,
        failedAt: failed.at,
      };
      pending.current = persistedFailure;
      if (!persistHomeCreationFailure(key, homeDraftId, persistedFailure, submitOwnership)) {
        skipInitialDraftSync.current = true;
      }
      setFailedSend(failed);
    } finally {
      submittingRef.current = false;
      setBusy(false);
    }
  }

  async function retryFailedSubmit(options?: { cwd?: string }) {
    if (failedSend?.code !== DELIVERY_UNKNOWN_CODE) {
      await submit(options);
      return;
    }
    if (unknownCreationVerified) {
      request.current = crypto.randomUUID();
      setUnknownCreationVerified(false);
      await submit(options);
      return;
    }
    if (submittingRef.current || busy) return;
    submittingRef.current = true;
    setBusy(true);
    let shouldSubmitFresh = false;
    try {
      const resolution = await resolveUnknownNewSessionRetry({
        client,
        requestId: request.current,
        pendingKey: key,
        homeDraftId,
        ownership: {
          requestId: request.current,
          draftVersion: draftVersion.current,
          storageNamespace: getDraftStorageNamespace(),
        },
        photos,
        isEn,
      });
      if (resolution.action === 'navigate') {
        pending.current = undefined;
        setFailedSend(undefined);
        setUnknownCreationVerified(false);
        if (!resolution.clearedHome) skipInitialDraftSync.current = true;
        request.current = crypto.randomUUID();
        draftVersion.current = crypto.randomUUID();
        setText('');
        setPhotos([]);
        setMentions([]);
        picker.close();
        setPierMcp(false);
        navigate(resolution.sessionId);
        close?.();
        void cache.invalidateQueries({ queryKey: pierKeys.catalog });
      } else if (resolution.action === 'retry-fresh') {
        request.current = crypto.randomUUID();
        shouldSubmitFresh = true;
      } else if (resolution.action === 'update-message') {
        setUnknownCreationVerified(resolution.verifiedUnknown);
        setFailedSend({ ...failedSend, message: resolution.message });
      }
    } finally {
      submittingRef.current = false;
      setBusy(false);
    }
    if (shouldSubmitFresh) await submit(options);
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
