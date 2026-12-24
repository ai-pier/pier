import {
  agentName,
  PierError,
  type Agent,
  type ProviderWireApi,
  type RuntimeSource,
} from '@ai-pier/core';
import type { DeviceHub } from './device-hub.ts';
import { runtimeBoundCwdsSchema } from './device-wire.ts';

/**
 * Resolve creation-capable runtimes for a paired remote device. When the node
 * supports on-demand `runtimeBoundCwds` RPC, refresh live bound workspace paths
 * over the active WebSocket so long-lived links observe workspace switches and
 * clears without reconnecting; legacy nodes keep their handshake snapshot.
 */
export async function loadRemoteRuntimes(
  hub: DeviceHub,
  deviceId: string,
): Promise<RuntimeSource[]> {
  if (!(await hub.store.get(deviceId))) {
    throw new PierError('device_not_found', '设备不存在或已解除配对。', 404);
  }
  const sources = hub.pierCreationSources(deviceId);
  const reportedWires = hub.runtimeWireApis(deviceId);
  const reportedForkable = hub.runtimeForkable?.(deviceId);
  let reportedBoundCwds = hub.runtimeBoundCwds(deviceId);
  if (hub.online(deviceId) && hub.supportsRuntimeBoundCwdsRpc?.(deviceId)) {
    try {
      const fresh = runtimeBoundCwdsSchema.parse(
        await hub.call(deviceId, 'runtimeBoundCwds', {}, undefined, { timeoutMs: 5_000 }),
      );
      hub.updateRuntimeBoundCwds?.(deviceId, fresh);
      reportedBoundCwds = fresh;
    } catch {
      // Keep the last known snapshot when the node disconnects mid-refresh or rejects.
    }
  }
  const supportsControls = hub.supportsCreationControls(deviceId);
  const defaultWireFor = (agent: Agent): readonly ProviderWireApi[] | undefined => {
    if (reportedWires?.[agent]?.length) return reportedWires[agent];
    if (agent === 'codex') return ['openai-responses'];
    if (agent === 'claude') return ['anthropic-messages'];
    return undefined;
  };
  const agentCounts = new Map<string, number>();
  for (const source of sources) {
    agentCounts.set(source.agent, (agentCounts.get(source.agent) ?? 0) + 1);
  }
  return sources.map((source) => {
    const supportedWireApis = defaultWireFor(source.agent);
    const boundCwd = reportedBoundCwds?.[source.agent];
    const reportedCanFork = reportedForkable?.[source.agent];
    const canFork =
      reportedCanFork !== undefined
        ? supportsControls && reportedCanFork
        : Boolean(supportsControls && supportedWireApis?.length);
    return {
      id: source.agent,
      label: agentName(source.agent, source.label),
      canCreate: true,
      supportsPierMcp: true,
      ...(agentCounts.get(source.agent) === 1 && { sourceBindingId: source.source }),
      ...(supportsControls && { canListModels: true }),
      ...(canFork && { canFork: true }),
      ...(supportedWireApis?.length && { supportedWireApis }),
      ...(boundCwd && { boundCwd }),
    };
  });
}
