import { useEffect, useMemo, useRef, type RefObject } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  nativeProviderId,
  providerAllowsAgent,
  resolveInheritedPermissionMode,
  type Agent,
  type ReplySettings,
  type Session,
} from '@ai-pier/core';
import { focusInputIfDesktop } from '@ai-pier/react';
import { type PierClient } from '@ai-pier/sdk';
import { shouldRetryRuntimeQuery } from './new-session-submission.ts';
export { shouldRetryRuntimeQuery };
import type { EditorHandle } from './MarkdownEditor.tsx';
import { agentName } from './environment.ts';
import type { RuntimeChoice } from './ExecutionPanel.tsx';
import { readModelCatalog } from './model-catalog-cache.ts';
import { useCreationProxyModel, type CreationProxyModelState } from './useCreationProxyModel.ts';
import {
  readLastUsedAgent,
  readLastUsedCwd,
  readLastUsedModel,
  readLastUsedPermission,
  resolveRememberedModelSettings,
  saveLastUsedModel,
  aggregateRecentDirs,
} from './new-session-draft.ts';

const runtimeQueryRetryDelay = (attempt: number) => Math.min(800 * 2 ** attempt, 3_200);

export function resolveInitialCreationCwd(input: {
  initialCwd?: string;
  pendingCwd?: string;
  seededDevice: string;
  demo: boolean;
  sessions: readonly Session[];
}): string {
  return (
    input.initialCwd ??
    input.pendingCwd ??
    (!input.demo ? readLastUsedCwd(input.seededDevice) : undefined) ??
    aggregateRecentDirs(input.sessions, input.seededDevice)[0]?.path ??
    ''
  );
}
export function useNewSessionRuntime({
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
}: {
  client: PierClient;
  deviceId: string;
  demo: boolean;
  sessions: readonly Session[];
  selectedAgent: Agent;
  preferredAgent?: Agent;
  providerTouched: boolean;
  providerId: string;
  permissionTouched: boolean;
  permissionMode?: string;
  preferredPermissionMode?: string;
}) {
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
    retry: shouldRetryRuntimeQuery,
    retryDelay: runtimeQueryRetryDelay,
  });
  const providersQuery = useQuery({
    queryKey: ['providers', deviceId],
    queryFn: ({ signal }) => client.providers({ deviceId: deviceId || undefined, signal }),
    enabled: !deviceId || !!remote,
    retry: shouldRetryRuntimeQuery,
    retryDelay: runtimeQueryRetryDelay,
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
          (profile.mode === 'native' ||
            (profile.wireApi !== undefined && supportedWireApis.includes(profile.wireApi))) &&
          providerAllowsAgent(profile, agent || undefined),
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
  const activeProviderId =
    preferredProviderId === nativeProviderId ||
    compatibleProviders.some((p) => p.id === preferredProviderId)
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
    retry: shouldRetryRuntimeQuery,
    retryDelay: runtimeQueryRetryDelay,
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

  return {
    remoteDevices,
    remote,
    remoteAgents,
    choices,
    agent,
    canCreate,
    selectedRuntime,
    supportedWireApis,
    compatibleProviders,
    deviceProviders: providersQuery.data ?? [],
    activeProviderId,
    activeProvider,
    usingProxy,
    runtimeOptions,
    recentDirs,
    capabilities,
    effectivePermissionMode,
    defaultCompatibleProvider,
    runtimesError: runtimesQuery.error,
    runtimesFetching: runtimesQuery.isFetching,
    retryRuntimes: () => {
      void runtimesQuery.refetch();
      void providersQuery.refetch();
      void permissionModesQuery.refetch();
    },
  };
}

export function useRememberedCreationModel(input: {
  client: PierClient;
  deviceId: string;
  cwd?: string;
  demo: boolean;
  isEn: boolean;
  agent: Agent;
  activeProviderId: string;
  usingProxy: boolean;
  providerDefaultModel?: string;
  modelTouched: boolean;
  modelSettings?: ReplySettings;
  proxyModel: string;
}): {
  effectiveModelSettings?: ReplySettings;
  effectiveProxyModel: string;
  explicitOrRememberedProxyModel: string;
  proxyModelState: CreationProxyModelState;
} {
  const {
    client,
    deviceId,
    cwd,
    demo,
    isEn,
    agent,
    activeProviderId,
    usingProxy,
    providerDefaultModel,
    modelTouched,
    modelSettings,
    proxyModel,
  } = input;
  const rememberedModelState = useMemo(() => {
    if (demo || !agent) return { stored: undefined, resolved: undefined };
    const stored = readLastUsedModel(agent, activeProviderId);
    if (!stored) return { stored: undefined, resolved: undefined };
    const cachedCatalog = readModelCatalog({
      client,
      deviceId: deviceId || undefined,
      agent,
      providerId: activeProviderId,
      cwd,
      proxy: usingProxy,
    });
    const resolved = resolveRememberedModelSettings({
      remembered: stored,
      catalog: cachedCatalog,
      isProxy: usingProxy,
      providerDefaultModel,
    });
    return { stored, resolved };
  }, [demo, agent, activeProviderId, client, deviceId, cwd, usingProxy, providerDefaultModel]);
  const rememberedModel = rememberedModelState.resolved;
  useEffect(() => {
    if (demo || !agent || modelTouched) return;
    const { stored, resolved } = rememberedModelState;
    if (!stored) return;
    if (
      stored.model !== resolved?.model ||
      stored.effort !== resolved?.effort ||
      stored.serviceTier !== resolved?.serviceTier
    ) {
      saveLastUsedModel(agent, resolved, activeProviderId);
    }
  }, [demo, agent, activeProviderId, modelTouched, rememberedModelState]);
  const effectiveModelSettings = modelTouched
    ? modelSettings
    : usingProxy
      ? rememberedModel?.effort || rememberedModel?.serviceTier
        ? {
            ...(rememberedModel.effort && { effort: rememberedModel.effort }),
            ...(rememberedModel.serviceTier && { serviceTier: rememberedModel.serviceTier }),
          }
        : undefined
      : rememberedModel;
  const explicitProxyModel = modelTouched ? proxyModel.trim() : '';
  const rememberedProxyModel = modelTouched ? '' : (rememberedModel?.model ?? '');
  const proxyModelState = useCreationProxyModel({
    client,
    deviceId: deviceId || undefined,
    agent,
    providerId: activeProviderId,
    cwd,
    isProxy: usingProxy,
    explicitModel: explicitProxyModel,
    rememberedModel: rememberedProxyModel,
    providerDefaultModel,
    isEn,
  });
  const explicitOrRememberedProxyModel = explicitProxyModel || rememberedProxyModel;
  const effectiveProxyModel = usingProxy ? proxyModelState.effectiveModel : explicitProxyModel;
  return {
    effectiveModelSettings,
    effectiveProxyModel,
    explicitOrRememberedProxyModel,
    proxyModelState,
  };
}

export function canAutoFocusNewSessionPrompt(): boolean {
  if (typeof document === 'undefined') return true;
  const active = document.activeElement;
  if (!active || active === document.body || active === document.documentElement) return true;
  if (active.closest('[role="dialog"], dialog[open]')) return false;
  return (
    active.tagName !== 'INPUT' &&
    active.tagName !== 'TEXTAREA' &&
    !(active instanceof HTMLElement && active.isContentEditable)
  );
}

export function useCreationSeedSync(input: {
  seedNonce: number;
  initialPluginData?: Record<string, unknown>;
  standalone?: boolean;
  currentStandalone: boolean;
  initialPreset: string;
  initialDeviceId?: string;
  initialAgent?: Agent;
  preferredAgent?: Agent;
  preferredPermissionMode?: string;
  initialCwd?: string;
  initialText?: string;
  preserveForm: boolean;
  promptRef: RefObject<EditorHandle | null>;
  changed: () => void;
  clearAutoBoundCwd: () => void;
  setData: (v: Record<string, unknown>) => void;
  setStandaloneSession: (v: boolean) => void;
  setPierMcp: (v: boolean) => void;
  setDeviceId: (v: string) => void;
  setAgent: (v: Agent) => void;
  setCwd: (v: string) => void;
  setCwdTouched: (v: boolean) => void;
  setPermissionMode: (v: string | undefined) => void;
  setPermissionTouched: (v: boolean) => void;
  setModelSettings: (v: ReplySettings | undefined) => void;
  setProxyModel: (v: string) => void;
  setModelTouched: (v: boolean) => void;
  setText: (v: string) => void;
}): void {
  const appliedSeedRef = useRef(input.seedNonce);
  const prevStandaloneRef = useRef(Boolean(input.standalone));
  useEffect(() => {
    if (appliedSeedRef.current === input.seedNonce) return;
    appliedSeedRef.current = input.seedNonce;
    const wasStandalone = prevStandaloneRef.current || input.currentStandalone;
    const nextStandalone = Boolean(input.standalone);
    prevStandaloneRef.current = nextStandalone;
    input.setStandaloneSession(nextStandalone);
    if (input.initialPluginData !== undefined) {
      input.setData(input.initialPluginData);
      input.setPierMcp(input.initialPreset !== 'standard');
    } else if (
      wasStandalone !== nextStandalone ||
      (input.initialText === undefined &&
        input.initialAgent === undefined &&
        input.initialDeviceId === undefined)
    ) {
      input.setData({});
      input.setPierMcp(input.initialPreset !== 'standard');
    } else if (input.initialPreset !== 'standard') {
      input.setPierMcp(true);
    }
    if (!input.preserveForm) {
      if (input.initialDeviceId !== undefined) input.setDeviceId(input.initialDeviceId);
      if (input.initialAgent !== undefined) input.setAgent(input.initialAgent);
      else if (input.preferredAgent) input.setAgent('');
      if (input.initialCwd !== undefined) {
        input.clearAutoBoundCwd();
        input.setCwd(input.initialCwd);
        input.setCwdTouched(Boolean(input.initialCwd));
      }
      if (input.preferredPermissionMode !== undefined || input.initialAgent !== undefined) {
        input.setPermissionMode(undefined);
        input.setPermissionTouched(false);
      }
      if (input.initialAgent !== undefined || input.initialDeviceId !== undefined) {
        input.setModelSettings(undefined);
        input.setProxyModel('');
        input.setModelTouched(false);
      }
    }
    if (input.initialText !== undefined) input.setText(input.initialText);
    input.changed();
    if (canAutoFocusNewSessionPrompt()) focusInputIfDesktop(input.promptRef.current);
  }, [
    input.seedNonce,
    input.initialPluginData,
    input.standalone,
    input.initialPreset,
    input.initialDeviceId,
    input.initialAgent,
    input.preferredAgent,
    input.preferredPermissionMode,
    input.initialCwd,
    input.initialText,
    input.preserveForm,
    input.changed,
    input.clearAutoBoundCwd,
  ]);
}
