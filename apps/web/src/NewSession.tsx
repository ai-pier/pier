import { PluginSlot, usePlugins } from './plugin-host.ts';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  agentIdPattern,
  isReadOnlyPermissionMode,
  nativeProviderId,
  resolveInheritedPermissionMode,
  sessionMentionLimits,
  type Agent,
  type ReplySettings,
  type Session,
  type SessionMention,
} from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { agentName, loadDraft, navigate, problem, saveDraft } from './environment.ts';
import { useLocale } from './i18n.tsx';
import { Icon } from './Icon.tsx';
import { useDictation } from './useDictation.tsx';
import { MarkdownEditor, type EditorHandle } from './MarkdownEditor.tsx';
import { ExecutionPanel, type RuntimeChoice } from './ExecutionPanel.tsx';
import { DirectoryPicker, type RecentDirectory } from './DirectoryPicker.tsx';
import { SelectMenu, type SelectMenuOption } from './SelectMenu.tsx';
import {
  findActiveMentionQuery,
  insertMentionIntoText,
  rankMentionCandidates,
  SessionMentionChips,
  SessionMentionPopover,
  sessionToMention,
  type ActiveMentionRange,
} from './SessionMentionPicker.tsx';
import {
  acceptImages,
  discardImages,
  encodeImages,
  storeImages,
  validateImages,
  type DraftImage,
} from './draft-images.ts';
import { pierKeys } from './pier-cache.ts';

const draftKey = 'ai-pier.draft.new-session';
const lastAgentKey = 'ai-pier.last-agent';
const lastPermissionPrefix = 'ai-pier.last-permission.';
const lastCwdPrefix = 'ai-pier.last-cwd';

export interface CreatedSessionHandoff {
  sessionId: string;
  nativeId?: string;
  requestId: string;
  text: string;
  at: string;
  agent: Agent;
  agentLabel?: string;
  cwd: string;
  mentions?: readonly SessionMention[];
}

function readLastUsedCwd(deviceId: string): string | undefined {
  try {
    const key = deviceId ? `${lastCwdPrefix}.${deviceId}` : lastCwdPrefix;
    const value = localStorage.getItem(key)?.trim();
    return value || undefined;
  } catch {
    return undefined;
  }
}

function saveLastUsedCwd(deviceId: string, cwd: string) {
  try {
    const trimmed = cwd.trim();
    if (!trimmed) return;
    const key = deviceId ? `${lastCwdPrefix}.${deviceId}` : lastCwdPrefix;
    localStorage.setItem(key, trimmed);
  } catch {
    /* Ignore restricted storage environments. */
  }
}

function readLastUsedAgent(): Agent | undefined {
  try {
    const value = localStorage.getItem(lastAgentKey)?.trim();
    return value && agentIdPattern.test(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function saveLastUsedAgent(agent: Agent) {
  try {
    if (agent && agentIdPattern.test(agent)) localStorage.setItem(lastAgentKey, agent);
  } catch {
    /* Ignore restricted storage environments. */
  }
}

function readLastUsedPermission(agent: Agent): string | undefined {
  if (!agent || !agentIdPattern.test(agent)) return undefined;
  try {
    const value = localStorage.getItem(lastPermissionPrefix + agent)?.trim();
    return value || undefined;
  } catch {
    return undefined;
  }
}

function saveLastUsedPermission(agent: Agent, mode?: string) {
  if (!agent || !agentIdPattern.test(agent)) return;
  try {
    const storageKey = lastPermissionPrefix + agent;
    const trimmed = mode?.trim();
    if (trimmed) localStorage.setItem(storageKey, trimmed);
    else localStorage.removeItem(storageKey);
  } catch {
    /* Ignore restricted storage environments. */
  }
}

type CreationPreset = 'standard' | 'mesh';

interface PendingCreation {
  deviceId?: string;
  agent: Agent;
  cwd: string;
  text: string;
  images: DraftImage[];
  requestId: string;
  permissionMode?: string;
  modelSettings?: ReplySettings;
  providerId?: string;
  proxyModel?: string;
  pierMcp?: boolean;
  mentions?: SessionMention[];
  pluginData?: Record<string, unknown>;
}

function pendingCreation(key: string): PendingCreation | undefined {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return;
    const draft = JSON.parse(raw) as PendingCreation;
    if (
      typeof draft.agent === 'string' &&
      agentIdPattern.test(draft.agent) &&
      typeof draft.cwd === 'string' &&
      typeof draft.text === 'string' &&
      Array.isArray(draft.images) &&
      typeof draft.requestId === 'string'
    )
      return draft;
  } catch {
    /* A malformed local draft cannot be submitted. */
  }
}

export function hasPendingCreation(demo = false) {
  return !!pendingCreation(demo ? draftKey + '.demo' : draftKey);
}

function aggregateRecentDirs(sessions: readonly Session[], deviceId: string): RecentDirectory[] {
  const map = new Map<string, RecentDirectory>();
  for (const session of sessions) {
    const matchesDevice = deviceId ? session.device?.id === deviceId : !session.device;
    if (!matchesDevice || !session.cwd) continue;
    const cwd = session.cwd.trim();
    if (!cwd) continue;
    const existing = map.get(cwd);
    if (!existing) {
      map.set(cwd, { path: cwd, count: 1, updatedAt: session.updatedAt });
    } else {
      existing.count += 1;
      if (session.updatedAt > existing.updatedAt) existing.updatedAt = session.updatedAt;
    }
  }
  return [...map.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function NewSession({
  mode = 'home',
  seedNonce = 0,
  client,
  sessions = [],
  editorMarkdown = true,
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
  onManageProviders,
  onOpenSidebar,
}: {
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
}) {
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

  const inventory = useQuery({
    queryKey: ['new-session-devices'],
    queryFn: ({ signal }) => client.workspaceDevices({ signal }),
  });
  const localDevice = useQuery({
    queryKey: ['devices'],
    queryFn: ({ signal }) => client.devices({ signal }),
  });
  const remoteDevices =
    inventory.data?.changed && localDevice.data
      ? inventory.data.devices.filter(
          ({ id, online, creationAgents }) =>
            id !== localDevice.data.id && online && creationAgents?.length,
        )
      : [];
  const remote = remoteDevices.find(({ id }) => id === deviceId);
  const runtimesQuery = useQuery({
    queryKey: ['runtimes', deviceId],
    queryFn: ({ signal }) => client.runtimes({ deviceId: deviceId || undefined, signal }),
    enabled: !deviceId || !!remote,
    retry: false,
  });
  const providersQuery = useQuery({
    queryKey: ['providers', deviceId],
    queryFn: ({ signal }) => client.providers({ deviceId: deviceId || undefined, signal }),
    enabled: !deviceId || !!remote,
    retry: false,
  });
  const activeRuntimes = runtimesQuery.data?.filter((runtime) => runtime.canCreate) ?? [];
  const remoteAgents = remote?.creationAgents;
  const choices = deviceId
    ? activeRuntimes.length
      ? activeRuntimes.map(({ id }) => id)
      : (remoteAgents ?? [])
    : activeRuntimes.map(({ id }) => id);
  const rememberedAgent = useMemo(() => (demo ? undefined : readLastUsedAgent()), [demo]);
  const agent = choices.includes(selectedAgent)
    ? selectedAgent
    : selectedAgent ||
      (preferredAgent && choices.includes(preferredAgent) ? preferredAgent : undefined) ||
      (rememberedAgent && choices.includes(rememberedAgent) ? rememberedAgent : undefined) ||
      choices[0] ||
      '';
  const canCreate = choices.includes(agent);
  const selectedRuntime = activeRuntimes.find(({ id }) => id === agent);
  const supportedWireApis = selectedRuntime?.supportedWireApis;
  const compatibleProviders = supportedWireApis?.length
    ? (providersQuery.data ?? []).filter(
        (profile) =>
          profile.mode === 'native' ||
          (profile.wireApi !== undefined && supportedWireApis.includes(profile.wireApi)),
      )
    : [];
  const defaultCompatibleProvider = useMemo(() => {
    if (!supportedWireApis?.length) return undefined;
    for (const wireApi of supportedWireApis) {
      const match = compatibleProviders.find(
        (p) => p.mode === 'proxy' && p.wireApi === wireApi && p.isDefault,
      );
      if (match) return match;
    }
    return undefined;
  }, [compatibleProviders, supportedWireApis]);
  const preferredProviderId = providerTouched
    ? providerId
    : (defaultCompatibleProvider?.id ?? nativeProviderId);
  const activeProviderId = compatibleProviders.some((p) => p.id === preferredProviderId)
    ? preferredProviderId
    : (defaultCompatibleProvider?.id ?? nativeProviderId);
  const activeProvider = compatibleProviders.find((p) => p.id === activeProviderId);
  const usingProxy = activeProvider?.mode === 'proxy';
  const runtimeOptions: RuntimeChoice[] = activeRuntimes.length
    ? activeRuntimes.map((rt) => ({
        id: rt.id,
        label: rt.label,
        canCreate: true,
        supportedWireApis: rt.supportedWireApis,
      }))
    : choices.map((kind) => ({
        id: kind,
        label: agentName(kind, remote?.creationAgentLabels?.[kind]),
        canCreate: true,
      }));

  const recentDirs = useMemo(() => aggregateRecentDirs(sessions, deviceId), [sessions, deviceId]);

  const capabilities = useQuery({
    queryKey: ['creation-capabilities', agent],
    queryFn: ({ signal }) => client.creationCapabilities(agent, { signal }),
    enabled: !deviceId && canCreate,
  });

  const permissionModesQuery = useQuery({
    queryKey: ['permission-modes', deviceId, agent, undefined],
    queryFn: ({ signal }) =>
      client.permissionModes(agent, { deviceId: deviceId || undefined, signal }),
    enabled: canCreate && !!agent,
    staleTime: 60_000,
    retry: false,
  });

  const autoPermissionMode = useMemo(() => {
    const modes = permissionModesQuery.data;
    if (!modes?.length) return undefined;
    if (preferredPermissionMode) {
      return resolveInheritedPermissionMode(preferredPermissionMode, modes);
    }
    if (demo) return undefined;
    const remembered = readLastUsedPermission(agent);
    return remembered && modes.some((m) => m.id === remembered) ? remembered : undefined;
  }, [permissionModesQuery.data, preferredPermissionMode, demo, agent]);

  const effectivePermissionMode = permissionTouched ? permissionMode : autoPermissionMode;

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

  return (
    <main
      className="home-stage"
      data-mode={mode}
      data-testid="home-composer"
      aria-label={isEn ? 'New chat' : '新对话'}
    >
      {onOpenSidebar && (
        <div className="home-mobile-bar">
          <button
            type="button"
            className="icon-button home-mobile-menu-btn"
            data-testid="mobile-sidebar-toggle"
            aria-label={isEn ? 'Open session list' : '打开会话列表'}
            title={isEn ? 'Session list' : '会话列表'}
            onClick={onOpenSidebar}
          >
            <Icon name="list" size={16} />
          </button>
        </div>
      )}

      <div className="home-col">
        <PluginSlot name="home.attention" context={{ isEn, locale }} />

        <h1 className="home-title" id="new-session-title">
          {isEn ? "What's next?" : '接下来推进什么？'}
        </h1>

        <form
          className="home-form"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
          onPaste={(event) => {
            const files = Array.from(event.clipboardData.files);
            if (files.length) {
              event.preventDefault();
              void add(files);
            }
          }}
          onDragOver={(event) => {
            if (event.dataTransfer.types.includes('Files')) event.preventDefault();
          }}
          onDrop={(event) => {
            if (event.dataTransfer.files.length) {
              event.preventDefault();
              void add(Array.from(event.dataTransfer.files));
            }
          }}
        >
          <div className="launch-composer-box home-composer-box" ref={composerBoxRef}>
            {mentions.length > 0 && (
              <SessionMentionChips
                mentions={mentions}
                sessionsById={sessionsById}
                disabled={busy}
                onRemove={removeMention}
              />
            )}
            <label className="sr-only" htmlFor="new-session-prompt">
              {isEn ? 'First message' : '首条消息'}
            </label>
            <MarkdownEditor
              ref={promptRef}
              markdown={editorMarkdown}
              variant="modal"
              id="new-session-prompt"
              ariaLabel="首条消息"
              testId="home-prompt"
              rows={3}
              value={voice.text}
              readOnly={voice.active}
              disabled={busy}
              acceptsFiles={!deviceId}
              submitOnEnter
              mentionTitles={mentionTitles}
              placeholder={
                voice.active
                  ? ''
                  : isEn
                    ? 'Ask a question, share an idea, or describe a task. Type @ to reference sessions…'
                    : '输入问题、想法或任务，@ 可带入已有会话…'
              }
              onChange={(nextText, caret) => {
                setText(nextText);
                changed();
                if (hasMentionSupport) {
                  const active = findActiveMentionQuery(nextText, caret);
                  setMentionRange(active);
                  if (active) {
                    setMentionButtonOpen(false);
                    setMentionIndex(0);
                  }
                }
              }}
              onSelectionChange={(currentText, caret) => {
                if (!hasMentionSupport) return;
                setMentionRange(findActiveMentionQuery(currentText, caret));
              }}
              onSubmit={() => void submit()}
              onMentionKeyDown={(event) => {
                if (!mentionRange || !hasMentionSupport) return false;
                if (event.key === 'ArrowDown' && inlineCandidates.length) {
                  event.preventDefault();
                  setMentionIndex((prev) => (prev + 1) % inlineCandidates.length);
                  return true;
                }
                if (event.key === 'ArrowUp' && inlineCandidates.length) {
                  event.preventDefault();
                  setMentionIndex(
                    (prev) => (prev - 1 + inlineCandidates.length) % inlineCandidates.length,
                  );
                  return true;
                }
                if (
                  (event.key === 'Enter' || event.key === 'Tab') &&
                  !event.isComposing &&
                  inlineCandidates.length > 0
                ) {
                  event.preventDefault();
                  const picked =
                    inlineCandidates[Math.min(mentionIndex, inlineCandidates.length - 1)];
                  if (picked) pickMention(picked);
                  return true;
                }
                if (event.key === 'Escape') {
                  event.preventDefault();
                  event.stopPropagation();
                  setMentionRange(null);
                  return true;
                }
                return false;
              }}
            />
            {hasMentionSupport && (
              <SessionMentionPopover
                open={!!mentionRange || mentionButtonOpen}
                anchorRef={composerBoxRef}
                sessions={sessions}
                query={mentionRange?.query ?? ''}
                searchable={mentionButtonOpen && !mentionRange}
                currentCwd={cwd.trim()}
                receiverDeviceId={deviceId || undefined}
                pluginData={pluginData}
                selectedIds={selectedMentionIds}
                highlightedIndex={mentionIndex}
                onHighlightChange={setMentionIndex}
                onPick={pickMention}
                onClose={() => {
                  setMentionRange(null);
                  setMentionButtonOpen(false);
                }}
              />
            )}

            {!!photos.length && (
              <ul className="new-session-photos">
                {photos.map((photo) => (
                  <li key={photo.key}>
                    {photo.name}
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={'移除 ' + photo.name}
                      onClick={() => {
                        setPhotos(photos.filter((item) => item.key !== photo.key));
                        void discardImages([photo]);
                        changed();
                      }}
                    >
                      ×
                    </button>
                  </li>
                ))}
              </ul>
            )}

            {voice.notice}
            <div className="launch-control-strip">
              <div className="compose-controls">
                {!deviceId && (
                  <label
                    className="compose-attach launch-attach-btn"
                    title={isEn ? 'Add image' : '添加图片'}
                    aria-label={isEn ? 'Add image' : '添加图片'}
                  >
                    <Icon name="plus" size={15} />
                    <input
                      type="file"
                      accept={acceptImages}
                      multiple
                      disabled={busy}
                      onChange={(event) => {
                        void add(Array.from(event.currentTarget.files ?? []));
                        event.currentTarget.value = '';
                      }}
                    />
                  </label>
                )}
                {hasMentionSupport && (
                  <button
                    className={
                      'compose-attach' + (mentionButtonOpen || mentionRange ? ' is-active' : '')
                    }
                    type="button"
                    aria-label={isEn ? 'Mention session' : '提及会话'}
                    title={isEn ? 'Mention session (@)' : '提及关联会话 (@)'}
                    data-testid="new-session-mention-btn"
                    disabled={busy}
                    onClick={() => {
                      setMentionRange(null);
                      setMentionIndex(0);
                      setMentionButtonOpen((prev) => !prev);
                    }}
                  >
                    <Icon name="atSign" size={14} />
                  </button>
                )}
                {(!deviceId || hasMentionSupport) && (
                  <span className="compose-sep" aria-hidden="true" />
                )}

                <ExecutionPanel
                  mode="create"
                  client={client}
                  deviceId={deviceId || undefined}
                  deviceLabel={remote?.name}
                  cwd={cwd.trim()}
                  agent={agent}
                  agentLabel={
                    selectedRuntime?.label ??
                    (deviceId ? remote?.creationAgentLabels?.[agent] : undefined)
                  }
                  runtimes={runtimeOptions}
                  onSelectRuntime={selectRuntime}
                  providers={
                    supportedWireApis?.length
                      ? compatibleProviders.length
                        ? compatibleProviders
                        : [
                            {
                              id: nativeProviderId,
                              label: isEn ? 'Native (default)' : '原生（默认）',
                              mode: 'native',
                              hasCredentials: true,
                            },
                          ]
                      : []
                  }
                  providerId={activeProviderId}
                  onManageProviders={deviceId ? undefined : onManageProviders}
                  onSelectProvider={
                    supportedWireApis?.length
                      ? (profile) => {
                          setProviderId(profile.id);
                          setProviderTouched(true);
                          setProxyModel(
                            profile.mode === 'proxy' ? (profile.defaultModel ?? '') : '',
                          );
                          changed();
                        }
                      : undefined
                  }
                  modelConfigurable={canCreate}
                  useProviderModels={usingProxy}
                  providerDefaultModel={usingProxy ? activeProvider?.defaultModel : undefined}
                  modelValue={
                    usingProxy
                      ? proxyModel.trim()
                        ? { model: proxyModel.trim() }
                        : undefined
                      : modelSettings
                  }
                  onChangeModel={(settings) => {
                    if (usingProxy) {
                      setProxyModel(settings?.model ?? '');
                    } else {
                      setModelSettings(settings);
                    }
                    changed();
                  }}
                  showPermissions={canCreate}
                  permissionMode={effectivePermissionMode}
                  onChangePermission={(mode) => {
                    setPermissionMode(mode);
                    setPermissionTouched(true);
                    if (!demo && agent) saveLastUsedPermission(agent, mode);
                    changed();
                  }}
                  disabled={busy || !choices.length}
                  testId="new-session-exec-trigger"
                />
              </div>

              {voice.button ?? (
                <button
                  type="submit"
                  className="send-icon"
                  data-testid="home-send"
                  aria-label={busy ? '正在创建…' : '创建并发送'}
                  title={busy ? '正在创建…' : '创建并发送'}
                  disabled={
                    voice.active ||
                    busy ||
                    !canCreate ||
                    !cwd.trim() ||
                    (!text.trim() && !photos.length) ||
                    (Boolean(deviceId) && !remoteAgents?.includes(agent))
                  }
                >
                  <Icon name="up" size={15} />
                </button>
              )}
            </div>
          </div>

          <div className="home-context-row" data-testid="home-context-row">
            <div className="home-context-dir">
              <DirectoryPicker
                client={client}
                value={cwd}
                onChange={(nextCwd) => {
                  setCwdTouched(true);
                  setCwd(nextCwd);
                  setModelSettings(undefined);
                  changed();
                }}
                recent={recentDirs}
                isRemote={!!deviceId}
                ariaLabel={deviceId ? '所选设备的工作目录' : '本机工作目录'}
                placeholder={deviceId ? '选择或输入该设备工作目录…' : '选择或探测本机项目目录…'}
                disabled={busy}
              />
            </div>

            <PluginSlot
              name="home.context-pills"
              context={{
                pluginData,
                busy,
                isEn,
                locale,
                cwd: cwd.trim() || undefined,
                agent: agent || undefined,
                supportsPierMcp: capabilities.data?.pierMcp,
                deviceId: deviceId || undefined,
                text,
                enableMcp,
                disableMcp,
                setPluginData: setScopedPluginData,
              }}
            />

            {!deviceId && capabilities.data?.pierMcp && (
              <button
                type="button"
                role="switch"
                aria-checked={pierMcp}
                aria-label={isEn ? 'Cross-device Pier MCP' : '接入跨设备会话（Pier MCP）'}
                title={
                  isEn
                    ? 'Allow this session to read and collaborate with sessions across devices via Pier MCP'
                    : '允许此会话通过 Pier MCP 读写其他设备上的会话'
                }
                className={'home-mcp-pill' + (pierMcp ? ' is-active' : '')}
                data-testid="home-mcp-toggle"
                disabled={busy}
                onClick={() => {
                  setPierMcp((prev) => !prev);
                  changed();
                }}
              >
                <Icon name="network" size={13} />
                <span>{isEn ? 'Cross-device MCP' : '跨设备 MCP'}</span>
              </button>
            )}

            {(remoteDevices.length > 0 || deviceId) && (
              <SelectMenu
                variant="pill"
                leadingIcon="device"
                ariaLabel={isEn ? 'Device' : '设备'}
                testId="new-session-device-select"
                value={deviceId}
                disabled={busy || !!photos.length}
                minMenuWidth={172}
                options={
                  [
                    { value: '', label: isEn ? 'Local' : '本机', dot: 'online' },
                    ...remoteDevices.map(
                      ({ id, name }) =>
                        ({
                          value: id,
                          label: name,
                          dot: 'online',
                        }) satisfies SelectMenuOption,
                    ),
                    ...(deviceId && !remoteAgents
                      ? [
                          {
                            value: deviceId,
                            label: isEn ? 'Device unavailable' : '原设备不可用',
                            dot: 'offline' as const,
                          },
                        ]
                      : []),
                  ] satisfies SelectMenuOption[]
                }
                onChange={(nextId) => {
                  setDeviceId(nextId);
                  setCwdTouched(false);
                  const nextRecent = aggregateRecentDirs(sessions, nextId);
                  const remembered = !demo ? readLastUsedCwd(nextId) : undefined;
                  setCwd(remembered ?? nextRecent[0]?.path ?? '');
                  setPermissionMode(undefined);
                  setPermissionTouched(false);
                  setModelSettings(undefined);
                  if (!providerTouched) {
                    setProviderId(nativeProviderId);
                  }
                  setProxyModel('');
                  setAgent('');
                  changed();
                }}
              />
            )}
          </div>

          <PluginSlot
            name="new-session.fields"
            context={{
              pluginData,
              busy,
              enableMcp,
              setPluginData: setScopedPluginData,
            }}
          />

          {error && (
            <p className="problem home-error" role="alert">
              {error}
            </p>
          )}
        </form>
      </div>
    </main>
  );
}
