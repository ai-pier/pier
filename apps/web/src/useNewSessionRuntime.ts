import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  nativeProviderId,
  providerAllowsAgent,
  resolveInheritedPermissionMode,
  type Agent,
  type Session,
} from '@ai-pier/core';
import { PierClientError, type PierClient } from '@ai-pier/sdk';
import { agentName } from './environment.ts';
import type { RuntimeChoice } from './ExecutionPanel.tsx';
import {
  readLastUsedAgent,
  readLastUsedPermission,
  aggregateRecentDirs,
} from './new-session-draft.ts';

const NON_RETRYABLE_RUNTIME_QUERY_STATUSES = new Set([400, 401, 403, 404]);

/** Retry transient transport/5xx failures during broker handoffs without hammering auth/4xx errors. */
export function shouldRetryRuntimeQuery(failureCount: number, error: unknown): boolean {
  if (failureCount >= 2) return false;
  if (error instanceof PierClientError && NON_RETRYABLE_RUNTIME_QUERY_STATUSES.has(error.status)) {
    return false;
  }
  return true;
}

const runtimeQueryRetryDelay = (attempt: number) => Math.min(800 * 2 ** attempt, 3_200);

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
