import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  nativeProviderId,
  providerAllowsAgent,
  type Detail,
  type ProviderProfile,
} from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { agentName } from './environment.ts';

import type { RuntimeChoice } from './ExecutionPanel.tsx';

export function useReplyRuntimes(client: PierClient, detail: Detail, offline: boolean) {
  const remoteDeviceId = detail.session.device?.id;
  const canSwitchProvider = detail.canFork === true && (!remoteDeviceId || !offline);
  const runtimesQuery = useQuery({
    queryKey: ['runtimes', remoteDeviceId ?? ''],
    queryFn: ({ signal }) => client.runtimes({ deviceId: remoteDeviceId, signal }),
    enabled: !remoteDeviceId || !offline,
    retry: false,
  });
  const workspaceDevicesQuery = useQuery({
    queryKey: ['new-session-devices'],
    queryFn: ({ signal }) => client.workspaceDevices({ signal }),
    enabled: !!remoteDeviceId && !offline,
    retry: false,
  });
  const availableRuntimes: RuntimeChoice[] = useMemo(() => {
    if (!remoteDeviceId) return runtimesQuery.data ?? [];
    if (offline) return [];
    if (runtimesQuery.data?.length) {
      const list: RuntimeChoice[] = [...runtimesQuery.data];
      if (!list.some((item) => item.id === detail.session.agent)) {
        list.unshift({
          id: detail.session.agent,
          label: agentName(detail.session.agent, detail.session.agentLabel),
          canCreate: true,
        });
      }
      return list;
    }
    if (!workspaceDevicesQuery.data?.changed) return [];
    const remote = workspaceDevicesQuery.data.devices.find(
      (d) => d.id === remoteDeviceId && d.online,
    );
    const agents = remote?.creationAgents ?? [];
    const list: RuntimeChoice[] = agents.map((runtimeId) => ({
      id: runtimeId,
      label: agentName(runtimeId, remote?.creationAgentLabels?.[runtimeId]),
      canCreate: true,
    }));
    if (list.length > 0 && !list.some((item) => item.id === detail.session.agent)) {
      list.unshift({
        id: detail.session.agent,
        label: agentName(detail.session.agent, detail.session.agentLabel),
        canCreate: true,
      });
    }
    return list;
  }, [
    remoteDeviceId,
    detail.session.agent,
    detail.session.agentLabel,
    offline,
    runtimesQuery.data,
    workspaceDevicesQuery.data,
  ]);
  const providersQuery = useQuery({
    queryKey: ['providers', remoteDeviceId ?? ''],
    queryFn: ({ signal }) => client.providers({ deviceId: remoteDeviceId, signal }),
    enabled: canSwitchProvider,
    retry: false,
  });
  const currentProviderId = detail.provider ?? detail.session.provider ?? nativeProviderId;
  const supportedWireApis = runtimesQuery.data?.find(
    (runtime) => runtime.id === detail.session.agent,
  )?.supportedWireApis;
  const compatibleProviders = useMemo(() => {
    if (!canSwitchProvider || !supportedWireApis?.length) return [];
    const list = (providersQuery.data ?? []).filter(
      (profile) =>
        (profile.mode === 'native' ||
          (profile.wireApi !== undefined && supportedWireApis.includes(profile.wireApi))) &&
        providerAllowsAgent(profile, detail.session.agent),
    );
    if (!list.some((p) => p.id === currentProviderId)) {
      list.unshift({
        id: currentProviderId,
        label: currentProviderId === nativeProviderId ? '原生（默认）' : currentProviderId,
        mode: currentProviderId === nativeProviderId ? 'native' : 'proxy',
        hasCredentials: true,
      });
    }
    return list;
  }, [
    canSwitchProvider,
    supportedWireApis,
    providersQuery.data,
    currentProviderId,
    detail.session.agent,
  ]);
  const currentProvider =
    compatibleProviders.find((p) => p.id === currentProviderId) ??
    ({
      id: currentProviderId,
      label: currentProviderId === nativeProviderId ? '原生（默认）' : currentProviderId,
      mode: currentProviderId === nativeProviderId ? 'native' : 'proxy',
      hasCredentials: true,
    } satisfies ProviderProfile);

  return {
    remoteDeviceId,
    canSwitchProvider,
    availableRuntimes,
    currentProviderId,
    compatibleProviders,
    deviceProviders: providersQuery.data ?? [],
    currentProvider,
  };
}
