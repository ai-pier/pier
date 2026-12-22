import { createHash } from 'node:crypto';
import {
  nativeProviderId,
  PierError,
  providerAllowsAgent,
  type LocalQuotaService,
  type ProviderDefaults,
  type ProviderProfile,
  type ReplyModels,
  type RuntimeSource,
} from '@ai-pier/core';
import type {
  PluginPrincipal,
  PluginQuotaOverviewProvider,
  PluginRouteResolveInput,
} from '@ai-pier/core/plugin';
import type { PierService } from '@ai-pier/core/service';
import {
  normalizeRoutingProvider,
  type RoutingCatalogChannel,
  type RoutingQuotaDeviceSnapshot,
} from '@ai-pier/core/routing';
import { FederatedService } from '../federated-service.ts';
import type { ProviderStore } from '../provider-store.ts';

export interface RoutingCatalogLoaderDeps {
  localDeviceId: string;
  service: PierService;
  providerStore: ProviderStore;
  quota?: LocalQuotaService;
  quotaOverviewProviders: readonly { pluginId: string; provider: PluginQuotaOverviewProvider }[];
  getPrincipal: (request: unknown) => PluginPrincipal | undefined;
  isRemoteDevice: (deviceId?: string) => boolean;
  assertDeviceOwner: (request: unknown, deviceId: string) => Promise<void>;
}

export function defaultGatewayForRuntime(
  runtime: RuntimeSource | undefined,
  providers: readonly ProviderProfile[],
  defaults: ProviderDefaults,
): string | undefined {
  if (!runtime?.supportedWireApis?.length) return undefined;
  for (const wireApi of runtime.supportedWireApis) {
    const gwId = defaults[wireApi];
    if (!gwId || gwId === nativeProviderId) continue;
    const matched = providers.find((p) => p.id === gwId && p.mode === 'proxy');
    if (matched && providerAllowsAgent(matched, runtime.id)) {
      return gwId;
    }
  }
  return undefined;
}

export function catalogDigest(channels: readonly RoutingCatalogChannel[]): string {
  const hash = createHash('sha256');
  const sorted = [...channels].sort(
    (a, b) =>
      a.deviceId.localeCompare(b.deviceId) ||
      a.agent.localeCompare(b.agent) ||
      a.provider.localeCompare(b.provider),
  );
  for (const ch of sorted) {
    hash.update(`${ch.deviceId}:${ch.agent}:${ch.provider}:`);
    hash.update(ch.catalog.models.map((m) => m.id).join(','));
    hash.update('\n');
  }
  return `cat:${hash.digest('hex').slice(0, 8)}`;
}

export async function loadRuntimeInventory(
  deps: RoutingCatalogLoaderDeps,
  request: unknown,
  deviceId: string,
): Promise<{
  runtimes: RuntimeSource[];
  providers: ProviderProfile[];
  defaults: ProviderDefaults;
}> {
  const isRemote = deps.isRemoteDevice(deviceId);
  if (isRemote) {
    await deps.assertDeviceOwner(request, deviceId);
    if (!(deps.service instanceof FederatedService)) {
      throw new PierError('device_not_found', '设备不存在。', 404);
    }
    const [runtimes, providers, defaults] = await Promise.all([
      deps.service.remoteRuntimes(deviceId),
      deps.service.remoteProviders(deviceId),
      deps.service.remoteProviderDefaults(deviceId),
    ]);
    return { runtimes, providers, defaults };
  }
  const principal = deps.getPrincipal(request);
  if (principal && principal.role !== 'admin') {
    throw new PierError('device_access_denied', '无权读取本机模型目录。', 403);
  }
  return {
    runtimes: deps.service.runtimeSources(),
    providers: deps.providerStore.list(),
    defaults: deps.providerStore.getDefaults(),
  };
}

export async function readCreateCatalog(
  deps: RoutingCatalogLoaderDeps,
  deviceId: string,
  agent: string,
  providerId: string,
  cwd?: string,
): Promise<ReplyModels | undefined> {
  const isRemote = deps.isRemoteDevice(deviceId);
  try {
    if (isRemote) {
      if (!(deps.service instanceof FederatedService)) return undefined;
      return await deps.service.remoteCreateModels(
        deviceId,
        agent,
        cwd,
        providerId === nativeProviderId ? undefined : providerId,
        { refresh: false },
      );
    }
    if (providerId !== nativeProviderId) {
      return await deps.providerStore.replyModels(providerId, { refresh: false });
    }
    return await deps.service.createModels(agent, cwd, { refresh: false });
  } catch {
    return undefined;
  }
}

export async function loadAuthorizedChannels(
  deps: RoutingCatalogLoaderDeps,
  request: unknown,
  input: PluginRouteResolveInput,
  deviceId: string,
): Promise<RoutingCatalogChannel[]> {
  if ((input.operation === 'reply' || input.operation === 'fork') && input.target?.sessionId) {
    const detail = await deps.service.read(input.target.sessionId, {
      recentTurns: 1,
      toolBodies: 'on-demand',
    });
    const catalog = await deps.service.replyModels(input.target.sessionId, { refresh: false });
    const runtime = deps.service.runtimeSources().find((r) => r.id === detail.session.agent);
    return [
      {
        deviceId: detail.session.device?.id ?? deps.localDeviceId,
        ...(runtime?.sourceBindingId && { sourceBindingId: runtime.sourceBindingId }),
        agent: detail.session.agent,
        provider: normalizeRoutingProvider(
          detail.provider ?? detail.session.provider ?? detail.replySelection?.provider,
        ),
        catalog,
      },
    ];
  }

  if (deps.isRemoteDevice(deviceId) && !(deps.service instanceof FederatedService)) {
    return [];
  }
  const { runtimes, providers, defaults } = await loadRuntimeInventory(deps, request, deviceId);
  const creatable = runtimes.filter((r) => r.canCreate);
  const agentFilter = input.explicit?.agent;

  const channels: RoutingCatalogChannel[] = [];
  for (const runtime of creatable) {
    if (agentFilter && runtime.id !== agentFilter) continue;
    const defaultGw = defaultGatewayForRuntime(runtime, providers, defaults);
    const providerIds: string[] = [nativeProviderId];
    const supportsProxy = Boolean(runtime.supportedWireApis?.length);
    if (supportsProxy) {
      for (const provider of providers) {
        if (provider.mode !== 'proxy') continue;
        if (!provider.wireApi || !runtime.supportedWireApis!.includes(provider.wireApi)) {
          continue;
        }
        if (!providerAllowsAgent(provider, runtime.id)) continue;
        providerIds.push(provider.id);
      }
    }
    for (const providerId of providerIds) {
      const catalog = await readCreateCatalog(
        deps,
        deviceId,
        runtime.id,
        providerId,
        input.target?.cwd,
      );
      if (!catalog || catalog.models.length === 0) continue;
      channels.push({
        deviceId,
        ...(runtime.sourceBindingId && { sourceBindingId: runtime.sourceBindingId }),
        agent: runtime.id,
        provider: providerId,
        catalog,
        isDefaultGateway: defaultGw === providerId,
      });
    }
  }
  return channels;
}

export async function loadQuotaDevice(
  deps: RoutingCatalogLoaderDeps,
  request: unknown,
  deviceId: string,
): Promise<RoutingQuotaDeviceSnapshot | undefined> {
  if (deps.quotaOverviewProviders.length > 0) {
    for (const { provider } of deps.quotaOverviewProviders) {
      try {
        const snapshots = await provider(request, deviceId);
        const matched = snapshots.find((s) => s.deviceId === deviceId);
        if (matched) return matched;
      } catch (error) {
        if (error instanceof PierError && error.code === 'quota_hidden') {
          return { deviceId, status: 'hidden', views: [] };
        }
        return { deviceId, status: 'failed', views: [] };
      }
    }
  }
  const isRemote = deps.isRemoteDevice(deviceId);
  if (!isRemote && deps.quota) {
    const principal = deps.getPrincipal(request);
    if (principal && principal.role !== 'admin') {
      return { deviceId, status: 'hidden', views: [] };
    }
    try {
      // Strictly cached/passive read; never triggers active upstream refresh.
      const views = await deps.quota.list();
      return { deviceId, status: 'ready', views };
    } catch {
      return { deviceId, status: 'failed', views: [] };
    }
  }
  return undefined;
}
