import {
  nativeProviderId,
  PierError,
  type Agent,
  type ModelCatalogOptions,
  type ReplyModels,
} from '@ai-pier/core';
import type { DeviceHub } from './device-hub.ts';

function refreshParameter(hub: DeviceHub, device: string, refresh?: boolean) {
  // Nodes predating this capability already read native catalogs directly.
  return refresh && hub.deviceCapabilities(device).modelCatalogRefresh ? { refresh: true } : {};
}

export function fetchRemoteReplyModels(
  hub: DeviceHub,
  device: string,
  session: string,
  refresh?: boolean,
) {
  return hub.call<ReplyModels>(device, 'models', {
    id: session,
    ...refreshParameter(hub, device, refresh),
  });
}

export async function fetchRemoteCreateModels(
  hub: DeviceHub,
  device: string,
  agent: Agent,
  cwd: string | undefined,
  provider: string | undefined,
  options: ModelCatalogOptions,
) {
  const info = await hub.store.get(device);
  if (!info) throw new PierError('device_not_found', '设备不存在或已解除配对。', 404);
  if (!hub.online(device))
    throw new PierError('device_offline', '设备未连接，无法读取可用模型。', 503);
  if (hub.supportsCreationControls(device)) {
    return hub.call<ReplyModels>(device, 'createModels', {
      agent,
      ...(cwd !== undefined && { cwd }),
      ...(provider && { provider }),
      ...refreshParameter(hub, device, options.refresh),
    });
  }
  if (provider && provider !== nativeProviderId) {
    throw new PierError(
      'node_upgrade_required',
      '目标远程节点版本较低，升级该设备上的 Pier 后即可使用代理模型通道。',
      409,
    );
  }
  // Compatibility boundary for nodes that only advertise the session models RPC.
  const sample = info.sessions.find((session) => session.agent === agent);
  if (!sample) return { controls: { model: false, effort: false }, models: [] };
  const { controls, models } = await hub.call<ReplyModels>(device, 'models', { id: sample.id });
  return { controls, models };
}

export async function fetchRemoteProviderModels(
  hub: DeviceHub,
  device: string,
  providerId: string,
  refresh: boolean,
) {
  if (!(await hub.store.get(device)))
    throw new PierError('device_not_found', '设备不存在或已解除配对。', 404);
  if (!hub.online(device))
    throw new PierError('device_offline', '设备未连接，无法读取模型列表。', 503);
  if (!hub.supportsCreationControls(device)) {
    throw new PierError(
      'node_upgrade_required',
      '目标远程节点版本较低，升级该设备上的 Pier 后即可读取代理通道模型列表。',
      409,
    );
  }
  return hub.call<ReplyModels>(device, 'providerModels', {
    providerId,
    ...(refresh && { refresh: true }),
  });
}
