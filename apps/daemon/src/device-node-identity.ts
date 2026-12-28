import type { PierDevicePluginDescriptor } from '@ai-pier/core/plugin';
import type { PierService } from '@ai-pier/core/service';
import type { DeviceMaintenance } from '@ai-pier/core';
import { stripMaintenanceKind } from './upgrade-state.ts';

export function deviceNodeIdentity(
  deviceId: string,
  hubId: string,
  service: PierService,
  plugins: readonly PierDevicePluginDescriptor[],
  modelCatalogRefresh: boolean,
  notice?: DeviceMaintenance,
  autoUpdateRpc = false,
  allowPlugins = true,
) {
  const runtimes = service.runtimeSources();
  const advertisedPlugins = allowPlugins ? plugins : [];
  return {
    ...(notice && { maintenance: stripMaintenanceKind(notice) }),
    ...(notice?.kind && { maintenanceKind: notice.kind }),
    deviceId,
    hubId,
    version: 1,
    platform: `${process.platform}/${process.arch}`,
    nodeVersion: process.version,
    historyWindows: true,
    lazyToolBodies: true,
    creationControls: true,
    artifacts: true,
    creationSources: service.pierCreationSources().map(({ agent, source }) => ({ agent, source })),
    runtimeLabels: Object.fromEntries(runtimes.map(({ id, label }) => [id, label])),
    runtimeWireApis: Object.fromEntries(
      runtimes.flatMap(({ id, supportedWireApis }) =>
        supportedWireApis?.length ? [[id, supportedWireApis]] : [],
      ),
    ),
    runtimeBoundCwds: Object.fromEntries(
      runtimes.flatMap(({ id, boundCwd }) => (boundCwd ? [[id, boundCwd]] : [])),
    ),
    runtimeForkable: Object.fromEntries(runtimes.map(({ id, canFork }) => [id, canFork === true])),
    plugins: advertisedPlugins,
    capabilities: {
      chunkedRpc: true,
      sendPermissionPolicy: true,
      sendDeliveryIdentity: true,
      sessionUpsert: true,
      runtimeBoundCwdsRpc: true,
      sessionAttachments: true,
      pluginCall: allowPlugins,
      ...(allowPlugins && { quotaRequestTimeout: true }),
      deviceStream: allowPlugins,
      modelCatalogRefresh,
      ...(autoUpdateRpc && { autoUpdateRpc: true }),
    },
  };
}
