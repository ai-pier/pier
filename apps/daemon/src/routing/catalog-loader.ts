import { createHash } from 'node:crypto';
import {
  findReplyModel,
  nativeProviderId,
  PierError,
  providerAllowsAgent,
  type LocalQuotaService,
  type ProviderDefaults,
  type ProviderProfile,
  type ReplyModel,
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
import { parseRemote } from '../device-hub.ts';
import { FederatedService } from '../federated-service.ts';
import { QuotaOverviewAccumulator } from '../quota-overview-merge.ts';
import type { ProviderStore } from '../provider-store.ts';
import type { QuotaExhaustionStore } from '../quota-exhaustion.ts';

export interface RoutingCatalogLoaderDeps {
  localDeviceId: string;
  service: PierService;
  providerStore: ProviderStore;
  quota?: LocalQuotaService;
  quotaExhaustions?: QuotaExhaustionStore;
  quotaOverviewProviders: readonly { pluginId: string; provider: PluginQuotaOverviewProvider }[];
  getPrincipal: (request: unknown) => PluginPrincipal | undefined;
  isRemoteDevice: (deviceId?: string) => boolean;
  assertDeviceOwner: (request: unknown, deviceId: string) => Promise<void>;
  clock?: () => number;
}

/**
 * Single source of truth for resolving concrete effective `(model, rawModel, effort)`
 * from an authorized catalog for create, follow-up reply, fork, and system callbacks.
 */
export function resolveCatalogModelAndEffort(
  catalog: ReplyModels | undefined,
  input: {
    explicitModel?: string;
    explicitEffort?: string;
    currentModel?: string;
    currentEffort?: string;
  },
): { model?: ReplyModel; rawModel?: string; effort?: string } {
  const explicitModel = input.explicitModel?.trim() || undefined;
  const explicitEffort = input.explicitEffort?.trim() || undefined;
  const fallbackModel =
    input.currentModel ?? catalog?.current?.model ?? catalog?.models.find((m) => m.isDefault)?.id;
  const rawModel = explicitModel ?? fallbackModel;
  const model =
    catalog && rawModel
      ? findReplyModel(catalog.models, rawModel)
      : catalog?.models.find((m) => m.isDefault);
  const effort =
    explicitEffort ??
    (!explicitModel ? (input.currentEffort ?? catalog?.current?.effort) : undefined) ??
    (catalog?.controls?.effort !== false ? model?.defaultEffort : undefined);
  return {
    model,
    rawModel: rawModel ?? model?.id,
    effort,
  };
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
    hash.update(
      `${ch.deviceId}:${ch.agent}:${ch.provider}:${ch.trustDomain ?? ''}:${ch.catalog.controls?.effort === false ? 0 : 1}:`,
    );
    hash.update(
      ch.catalog.models
        .map((m) => {
          const efforts = m.efforts.map((e) => `${e.id}:${m.effortKinds?.[e.id] ?? ''}`).join('/');
          return `${m.id}(${efforts}|default=${m.defaultEffort ?? ''})`;
        })
        .join(','),
    );
    hash.update('\n');
  }
  return `cat:${hash.digest('hex').slice(0, 8)}`;
}

export async function loadRuntimeInventory(
  deps: RoutingCatalogLoaderDeps,
  request: unknown,
  deviceId: string,
  options?: { internalForbidCheck?: boolean },
): Promise<{
  runtimes: RuntimeSource[];
  providers: ProviderProfile[];
  defaults: ProviderDefaults;
}> {
  const isRemote = deps.isRemoteDevice(deviceId);
  if (isRemote) {
    if (!options?.internalForbidCheck) {
      await deps.assertDeviceOwner(request, deviceId);
    }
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
  if (!options?.internalForbidCheck) {
    if (principal && principal.role !== 'admin') {
      throw new PierError('device_access_denied', '无权读取本机模型目录。', 403);
    }
  }
  return {
    runtimes: deps.service.runtimeSources(),
    providers: await deps.providerStore.listAsync({ ...(principal && { principal }) }),
    defaults: deps.providerStore.getDefaults(),
  };
}

export async function readCreateCatalog(
  deps: RoutingCatalogLoaderDeps,
  deviceId: string,
  agent: string,
  providerId: string,
  cwd?: string,
  principal?: PluginPrincipal,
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
      return await deps.providerStore.replyModels(providerId, {
        refresh: false,
        ...(principal && { principal }),
      });
    }
    return await deps.service.createModels(agent, cwd, { refresh: false });
  } catch {
    return undefined;
  }
}

/**
 * Resolve effective `(provider, providerDefaultModel, catalog)` for server-side
 * `forbid` enforcement. Never discloses inventory to callers, so non-admin users
 * cannot bypass default-gateway or `profile.defaultModel` forbid rules via 403.
 */
export async function resolveDispatchForbidCatalog(
  deps: RoutingCatalogLoaderDeps,
  request: unknown,
  input: { deviceId: string; agent: string; provider?: string; cwd?: string },
): Promise<{
  provider: string;
  providerDefaultModel?: string;
  catalog?: ReplyModels;
}> {
  let effectiveProvider = input.provider?.trim();
  let providerDefaultModel: string | undefined;
  let catalog: ReplyModels | undefined;
  try {
    const { runtimes, providers, defaults } = await loadRuntimeInventory(
      deps,
      request,
      input.deviceId,
      { internalForbidCheck: true },
    );
    const runtime = runtimes.find((r) => r.id === input.agent);
    if (!effectiveProvider) {
      effectiveProvider =
        defaultGatewayForRuntime(runtime, providers, defaults) ?? nativeProviderId;
    }
    const matched =
      effectiveProvider !== nativeProviderId
        ? providers.find((p) => p.id === effectiveProvider && p.mode === 'proxy')
        : undefined;
    providerDefaultModel = matched?.defaultModel?.trim() || undefined;
    catalog = await readCreateCatalog(
      deps,
      input.deviceId,
      input.agent,
      effectiveProvider,
      input.cwd,
      deps.getPrincipal(request),
    );
  } catch {
    effectiveProvider = normalizeRoutingProvider(effectiveProvider);
    if (effectiveProvider !== nativeProviderId && !deps.isRemoteDevice(input.deviceId)) {
      providerDefaultModel ??=
        deps.providerStore.get(effectiveProvider)?.defaultModel?.trim() || undefined;
    }
  }
  return {
    provider: normalizeRoutingProvider(effectiveProvider),
    providerDefaultModel,
    catalog,
  };
}

function resolveSessionSourceBindingId(
  deps: RoutingCatalogLoaderDeps,
  sessionId: string,
  resolvedDeviceId: string,
  agent: string,
): string | undefined {
  const remoteRef = parseRemote(sessionId);
  if (remoteRef) {
    // Remote public session IDs carry `<sourceBindingId>.<nativeId>` after `device.<uuid>.`.
    const dot = remoteRef.session.lastIndexOf('.');
    return dot > 0 ? remoteRef.session.slice(0, dot) : undefined;
  }
  if (deps.isRemoteDevice(resolvedDeviceId)) {
    // Never borrow local runtime sources for a remote device session.
    return undefined;
  }
  const dot = sessionId.lastIndexOf('.');
  if (dot > 0) {
    const prefix = sessionId.slice(0, dot);
    if (deps.service.sourceAgents.some((entry) => entry.prefix === prefix)) {
      return prefix;
    }
  }
  const matchingRuntimes = deps.service
    .runtimeSources()
    .filter((runtime) => runtime.id === agent && Boolean(runtime.sourceBindingId));
  return matchingRuntimes.length === 1 ? matchingRuntimes[0]!.sourceBindingId : undefined;
}

export interface AuthorizedChannelsResult {
  channels: RoutingCatalogChannel[];
  explicitChannelRejected: boolean;
}

export async function loadAuthorizedChannels(
  deps: RoutingCatalogLoaderDeps,
  request: unknown,
  input: PluginRouteResolveInput,
  deviceId: string,
): Promise<AuthorizedChannelsResult> {
  if ((input.operation === 'reply' || input.operation === 'fork') && input.target?.sessionId) {
    const sessionId = input.target.sessionId;
    const remoteRef = parseRemote(sessionId);
    const detail = await deps.service.read(sessionId, {
      recentTurns: 1,
      toolBodies: 'on-demand',
    });
    const catalog = await deps.service.replyModels(sessionId, { refresh: false });
    const resolvedDeviceId = remoteRef?.device ?? detail.session.device?.id ?? deps.localDeviceId;
    const sourceBindingId = resolveSessionSourceBindingId(
      deps,
      sessionId,
      resolvedDeviceId,
      detail.session.agent,
    );
    const provider = normalizeRoutingProvider(
      detail.provider ?? detail.session.provider ?? detail.replySelection?.provider,
    );
    const observedExhaustion = !deps.isRemoteDevice(resolvedDeviceId)
      ? deps.quotaExhaustions?.getActive(detail.session.agent, provider, deps.clock?.())
      : undefined;
    const localRuntime = !deps.isRemoteDevice(resolvedDeviceId)
      ? deps.service.runtimeSources().find((r) => r.id === detail.session.agent)
      : undefined;
    const localProvider =
      !deps.isRemoteDevice(resolvedDeviceId) && provider !== nativeProviderId
        ? deps.providerStore.get(provider)
        : undefined;
    const trustDomain = localProvider?.trustDomain ?? localRuntime?.trustDomain;
    return {
      explicitChannelRejected: false,
      channels: [
        {
          deviceId: resolvedDeviceId,
          ...(sourceBindingId && { sourceBindingId }),
          agent: detail.session.agent,
          provider,
          ...(trustDomain && { trustDomain }),
          catalog,
          ...(observedExhaustion && { observedExhaustion }),
        },
      ],
    };
  }

  if (deps.isRemoteDevice(deviceId) && !(deps.service instanceof FederatedService)) {
    return { channels: [], explicitChannelRejected: false };
  }
  const { runtimes, providers, defaults } = await loadRuntimeInventory(deps, request, deviceId);
  const creatable = runtimes.filter((r) => r.canCreate);
  if (creatable.length === 0) {
    return { channels: [], explicitChannelRejected: false };
  }
  const agentFilter = input.explicit?.agent;
  const providerFilter = input.explicit?.provider
    ? normalizeRoutingProvider(input.explicit.provider)
    : undefined;

  const matchingRuntimes = agentFilter ? creatable.filter((r) => r.id === agentFilter) : creatable;
  if (agentFilter && matchingRuntimes.length === 0) {
    return { channels: [], explicitChannelRejected: true };
  }

  let matchedAnyProvider = false;
  const channels: RoutingCatalogChannel[] = [];
  for (const runtime of matchingRuntimes) {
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
        if (
          provider.source === 'extension' &&
          provider.requiresCredentials &&
          !provider.hasCredentials
        ) {
          continue;
        }
        providerIds.push(provider.id);
      }
    }
    const providerById = new Map(providers.map((p) => [p.id, p]));
    for (const providerId of providerIds) {
      if (providerFilter && normalizeRoutingProvider(providerId) !== providerFilter) continue;
      matchedAnyProvider = true;
      const catalog = await readCreateCatalog(
        deps,
        deviceId,
        runtime.id,
        providerId,
        input.target?.cwd,
        deps.getPrincipal(request),
      );
      if (!catalog || catalog.models.length === 0) continue;
      const observedExhaustion = !deps.isRemoteDevice(deviceId)
        ? deps.quotaExhaustions?.getActive(runtime.id, providerId, deps.clock?.())
        : undefined;
      const trustDomain =
        providerId === nativeProviderId
          ? runtime.trustDomain
          : (providerById.get(providerId)?.trustDomain ?? runtime.trustDomain);
      channels.push({
        deviceId,
        ...(runtime.sourceBindingId && { sourceBindingId: runtime.sourceBindingId }),
        agent: runtime.id,
        provider: providerId,
        ...(trustDomain && { trustDomain }),
        catalog,
        isDefaultGateway: defaultGw === providerId,
        ...(observedExhaustion && { observedExhaustion }),
      });
    }
  }
  return {
    channels,
    explicitChannelRejected: Boolean(providerFilter && !matchedAnyProvider),
  };
}

export async function loadQuotaDevice(
  deps: RoutingCatalogLoaderDeps,
  request: unknown,
  deviceId: string,
): Promise<RoutingQuotaDeviceSnapshot | undefined> {
  const merged = new QuotaOverviewAccumulator();
  let hadFailure = false;

  for (const { provider } of deps.quotaOverviewProviders) {
    try {
      const snapshots = await provider(request, deviceId);
      for (const snapshot of snapshots ?? []) {
        if (snapshot?.deviceId === deviceId) {
          merged.merge(snapshot);
        }
      }
      if (merged.isHidden(deviceId)) {
        return { deviceId, status: 'hidden', views: [] };
      }
    } catch (error) {
      if (error instanceof PierError && error.code === 'quota_hidden') {
        return { deviceId, status: 'hidden', views: [] };
      }
      hadFailure = true;
    }
  }

  const isRemote = deps.isRemoteDevice(deviceId);
  if (!isRemote && deps.quota) {
    const principal = deps.getPrincipal(request);
    if (principal && principal.role !== 'admin') {
      if (!merged.has(deviceId)) {
        return { deviceId, status: 'hidden', views: [] };
      }
    } else {
      try {
        // Strictly cached/passive read; never triggers active upstream refresh.
        const views = await deps.quota.list();
        merged.merge({ deviceId, status: 'ready', views });
      } catch {
        hadFailure = true;
      }
    }
  }

  return (
    merged.get(deviceId) ?? (hadFailure ? { deviceId, status: 'failed', views: [] } : undefined)
  );
}
