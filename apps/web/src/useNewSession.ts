import { useNewSessionRuntime } from './useNewSessionRuntime.ts';
import { usePlugins } from './plugin-host.ts';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  isReadOnlyPermissionMode,
  nativeProviderId,
  sessionMentionLimits,
  type Agent,
  type ReplySettings,
  type Session,
  type SessionMention,
} from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { loadDraft, navigate, problem, saveDraft } from './environment.ts';
import { useLocale } from './i18n.tsx';
import { useDictation } from './useDictation.tsx';
import type { EditorHandle } from './MarkdownEditor.tsx';
import {
  insertMentionIntoText,
  rankMentionCandidates,
  sessionToMention,
  type ActiveMentionRange,
} from './SessionMentionPicker.tsx';
import {
  discardImages,
  encodeImages,
  storeImages,
  validateImages,
  type DraftImage,
} from './draft-images.ts';
import { pierKeys } from './pier-cache.ts';
import {
  draftKey,
  type CreatedSessionHandoff,
  type CreationPreset,
  readLastUsedCwd,
  saveLastUsedCwd,
  saveLastUsedAgent,
  saveLastUsedPermission,
  type PendingCreation,
  pendingCreation,
  aggregateRecentDirs,
} from './new-session-draft.ts';

export interface NewSessionProps {
  mode?: 'home';
  seedNonce?: number;
  client: PierClient;
  sessions?: readonly Session[];
  editorMarkdown?: boolean;
  initialCwd?: string;
  initialDeviceId?: string;
  initialAgent?: Agent;
  preferredAgent?: Agent;
  preferredPermissionMode?: string;
  initialText?: string;
  close?(): void;
  demo?: boolean;
  initialPreset?: CreationPreset;
  initialPluginData?: Record<string, unknown>;
  preserveForm?: boolean;
  onCreated?(handoff: CreatedSessionHandoff): void;
  onManageProviders?(): void;
  onOpenSidebar?(): void;
}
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
  preserveForm = false,
  onCreated,
}: NewSessionProps) {
  const { locale, isEn } = useLocale();
  const cache = useQueryClient();
  const key = demo ? draftKey + '.demo' : draftKey;
  const homeDraftId = demo ? 'home-composer.demo' : 'home-composer';
  const pending = useRef(pendingCreation(key));
  const savedHomeDraft = useRef(initialText === undefined ? loadDraft(homeDraftId) : undefined);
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
    if (!cwdTouched && !cwd && fallbackSessionCwd) {
      setCwd(fallbackSessionCwd);
    }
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
  const [providerId, setProviderId] = useState(pending.current?.providerId ?? nativeProviderId);
  const [providerTouched, setProviderTouched] = useState(Boolean(pending.current?.providerId));
  const [proxyModel, setProxyModel] = useState(pending.current?.proxyModel ?? '');
  const [pluginData, setData] = useState<Record<string, unknown>>(
    initialPluginData ?? pending.current?.pluginData ?? {},
  );
  const plugins = usePlugins();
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
  const [photos, setPhotos] = useState<DraftImage[]>(
    pending.current?.images ?? savedHomeDraft.current?.images ?? [],
  );
  const [mentions, setMentions] = useState<SessionMention[]>(
    pending.current?.mentions ?? savedHomeDraft.current?.mentions ?? [],
  );
  const [mentionRange, setMentionRange] = useState<ActiveMentionRange | null>(null);
  const [mentionButtonOpen, setMentionButtonOpen] = useState(false);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const request = useRef(pending.current?.requestId ?? crypto.randomUUID());
  const pendingFiles = useRef(false);
  const promptRef = useRef<EditorHandle>(null);
  const composerBoxRef = useRef<HTMLDivElement>(null);
  const voice = useDictation(
    promptRef,
    text,
    (value) => {
      setText(value);
      setMentionRange(null);
      changed();
    },
    busy || !!text.trim() || photos.length > 0 || mentions.length > 0,
  );

  const sessionsById = useMemo(() => new Map(sessions.map((s) => [s.id, s])), [sessions]);
  const selectedMentionIds = useMemo(() => new Set(mentions.map((m) => m.sessionId)), [mentions]);
  const mentionTitles = useMemo(
    () =>
      mentions.map((m) => m.title || sessionsById.get(m.sessionId)?.title || '').filter(Boolean),
    [mentions, sessionsById],
  );
  const hasMentionSupport = sessions.length > 0;
  const inlineCandidates = useMemo(
    () =>
      mentionRange
        ? rankMentionCandidates(sessions, {
            query: mentionRange.query,
            currentCwd: cwd.trim(),
            currentDeviceId: deviceId || undefined,
            selectedIds: selectedMentionIds,
            ranks: plugins.ranks({ pluginData, isEn }),
          })
        : [],
    [mentionRange, sessions, cwd, deviceId, selectedMentionIds, plugins, pluginData, isEn],
  );

  function pickMention(target: Session) {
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
    setMentionRange(null);
    setMentionButtonOpen(false);
    setMentionIndex(0);
    changed();
    promptRef.current?.focus();
  }

  function removeMention(targetSessionId: string) {
    setMentions((prev) => prev.filter((m) => m.sessionId !== targetSessionId));
    changed();
  }

  useEffect(() => {
    if (matchMedia('(pointer:fine)').matches) promptRef.current?.focus();
  }, []);

  const changed = useCallback(() => {
    request.current = crypto.randomUUID();
    pending.current = undefined;
    sessionStorage.removeItem(key);
  }, [key]);

  useEffect(() => {
    if (skipInitialDraftSync.current) {
      skipInitialDraftSync.current = false;
      return;
    }
    saveDraft(homeDraftId, {
      text,
      ...(photos.length ? { images: photos } : {}),
      ...(mentions.length ? { mentions } : {}),
    });
  }, [homeDraftId, text, photos, mentions]);

  const setScopedPluginData = useCallback(
    (id: string, value: unknown) => {
      let updated = false;
      setData((prev) => {
        const had = Object.prototype.hasOwnProperty.call(prev, id);
        if (value === undefined) {
          if (!had) return prev;
          updated = true;
          const next = { ...prev };
          delete next[id];
          return next;
        }
        if (had && JSON.stringify(prev[id]) === JSON.stringify(value)) return prev;
        updated = true;
        return { ...prev, [id]: value };
      });
      if (updated) changed();
    },
    [changed],
  );

  const enableMcp = useCallback(() => {
    setPierMcp(true);
  }, []);

  const disableMcp = useCallback(() => {
    setPierMcp(false);
  }, []);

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
    }
    if (!preserveForm) {
      if (initialDeviceId !== undefined) setDeviceId(initialDeviceId);
      if (initialAgent !== undefined) setAgent(initialAgent);
      else if (preferredAgent) setAgent('');
      if (initialCwd !== undefined) {
        setCwd(initialCwd);
        setCwdTouched(Boolean(initialCwd));
      }
      if (preferredPermissionMode !== undefined || initialAgent !== undefined) {
        setPermissionMode(undefined);
        setPermissionTouched(false);
      }
    }
    if (initialText !== undefined) setText(initialText);
    changed();
    if (matchMedia('(pointer:fine)').matches) promptRef.current?.focus();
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
  ]);

  function selectRuntime(nextAgent: Agent) {
    if (nextAgent === agent) return;
    setAgent(nextAgent);
    if (!demo) saveLastUsedAgent(nextAgent);
    setPermissionMode(undefined);
    setPermissionTouched(false);
    setModelSettings(undefined);
    if (!providerTouched) {
      setProviderId(nativeProviderId);
    }
    setProxyModel('');
    changed();
  }

  async function add(files: File[]) {
    if (deviceId || !files.length || pendingFiles.current || busy) return;
    pendingFiles.current = true;
    try {
      validateImages(photos, files);
      const added = await storeImages(files);
      setPhotos([...photos, ...added]);
      setError('');
      changed();
    } catch (cause) {
      setError(problem(cause));
    } finally {
      pendingFiles.current = false;
    }
  }

  async function submit() {
    if (
      voice.active ||
      busy ||
      !canCreate ||
      pendingFiles.current ||
      !cwd.trim() ||
      (!text.trim() && !photos.length)
    )
      return;
    if (deviceId && (!text.trim() || !remoteAgents?.includes(agent))) return;
    const effectivePierMcp = !deviceId && pierMcp && Boolean(capabilities.data?.pierMcp);
    const submitRequestId = request.current;
    const submitText = text;
    const submitCwd = cwd.trim();
    const submitMentions = mentions.length ? mentions.slice() : undefined;
    setBusy(true);
    setError('');
    try {
      sessionStorage.setItem(
        key,
        JSON.stringify({
          deviceId,
          agent,
          cwd: submitCwd,
          text: submitText,
          images: photos,
          requestId: submitRequestId,
          permissionMode: effectivePermissionMode,
          modelSettings,
          providerId: activeProviderId,
          proxyModel,
          pierMcp: effectivePierMcp,
          mentions,
          pluginData,
        } satisfies PendingCreation),
      );
      const explicitNative = !usingProxy && Boolean(defaultCompatibleProvider);
      const effectiveSettings: ReplySettings | undefined = usingProxy
        ? {
            provider: activeProviderId,
            ...(proxyModel.trim() && { model: proxyModel.trim() }),
            ...(effectivePermissionMode && { permissionMode: effectivePermissionMode }),
          }
        : explicitNative || effectivePermissionMode || modelSettings
          ? {
              ...modelSettings,
              ...(explicitNative && { provider: nativeProviderId }),
              ...(effectivePermissionMode && { permissionMode: effectivePermissionMode }),
            }
          : undefined;
      const readOnlyPermission = isReadOnlyPermissionMode(effectivePermissionMode);
      const localMcpAccess = effectivePierMcp
        ? readOnlyPermission
          ? ('read' as const)
          : ('read-write' as const)
        : undefined;
      const remoteMcpAccess = readOnlyPermission
        ? ('read' as const)
        : (localMcpAccess ?? ('read-write' as const));
      const receipt = deviceId
        ? await client.createWorkspaceSession({
            deviceId,
            agent,
            cwd: submitCwd,
            text: submitText,
            requestId: submitRequestId,
            pierMcp: remoteMcpAccess,
            ...(effectiveSettings && { settings: effectiveSettings }),
            ...(submitMentions && { mentions: submitMentions }),
            pluginData,
          })
        : await client.create(agent, submitCwd, submitText, submitRequestId, {
            images: await encodeImages(photos),
            settings: effectiveSettings,
            ...(submitMentions && { mentions: submitMentions }),
            ...(localMcpAccess && { pierMcp: localMcpAccess }),
            pluginData,
          });
      if (!receipt.sessionId)
        throw new Error('原生会话已创建，但回执缺少会话地址，请刷新列表查找。');
      if (!demo) {
        saveLastUsedAgent(agent);
        saveLastUsedCwd(deviceId, submitCwd);
        if (effectivePermissionMode) saveLastUsedPermission(agent, effectivePermissionMode);
        else if (permissionTouched) saveLastUsedPermission(agent, undefined);
      }
      sessionStorage.removeItem(key);
      saveDraft(homeDraftId, { text: '' });
      await discardImages(photos);
      setText('');
      setPhotos([]);
      setMentions([]);
      setPierMcp(false);
      if (effectiveSettings && !usingProxy) {
        const { provider: _omitProvider, ...replyDraftSettings } = effectiveSettings;
        if (Object.keys(replyDraftSettings).length > 0) {
          saveDraft(receipt.sessionId, {
            text: '',
            settings: replyDraftSettings,
          });
        }
      }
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
      setError(problem(cause));
    } finally {
      setBusy(false);
    }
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
    modelSettings,
    setModelSettings,
    setProviderId,
    providerTouched,
    setProviderTouched,
    proxyModel,
    setProxyModel,
    pluginData,
    pierMcp,
    setPierMcp,
    runtime,
    photos,
    setPhotos,
    mentions,
    mentionRange,
    setMentionRange,
    mentionButtonOpen,
    setMentionButtonOpen,
    mentionIndex,
    setMentionIndex,
    busy,
    error,
    promptRef,
    composerBoxRef,
    voice,
    sessionsById,
    selectedMentionIds,
    mentionTitles,
    hasMentionSupport,
    inlineCandidates,
    pickMention,
    removeMention,
    changed,
    setScopedPluginData,
    enableMcp,
    disableMcp,
    selectRuntime,
    add,
    submit,
  };
}
