import { listLocalDirectories } from '../directories.ts';
import {
  PierError,
  agentIdPattern,
  nativeProviderId,
  providerAllowsAgent,
  providerWireApis,
  type Agent,
  type CreateCatalogChannel,
  type CreateCatalogSnapshot,
  type ProbeProviderDraftInput,
  type ProviderDefaults,
  type ProviderExtensionRecommendationGroup,
  type ProviderProfile,
  type ProviderWireApi,
  type RuntimeSource,
  type UpsertProviderInput,
} from '@ai-pier/core';
import { FederatedService } from '../federated-service.ts';
import { defaultGatewayForRuntime } from '../routing/catalog-loader.ts';
import {
  providerIdParams,
  providerWireApiParams,
  setProviderDefaultSchema,
  upsertProviderSchema,
  probeProviderDraftSchema,
} from './schemas.ts';
import type { FastifyInstance } from 'fastify';
import type { ServerContext } from '../server.ts';
export function registerProviderRoutes(
  api: FastifyInstance,
  {
    service,
    journal,
    providerStore,
    quotaExhaustions,
    localDeviceId,
    principals,
    requireAdmin,
    isRemoteDevice,
    assertDeviceOwner,
  }: ServerContext,
) {
  api.get<{ Querystring: { deviceId?: string } }>(
    '/create/catalog',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            deviceId: { type: 'string', minLength: 1, maxLength: 128 },
          },
        },
      },
    },
    async (req): Promise<CreateCatalogSnapshot> => {
      const requestedDeviceId = req.query.deviceId;
      const remote = isRemoteDevice(requestedDeviceId);
      let runtimes: RuntimeSource[];
      let providers: ProviderProfile[];
      let defaults: ProviderDefaults;
      let providerExtensions: ProviderExtensionRecommendationGroup[] = [];
      let targetDeviceId: string;
      if (remote && requestedDeviceId) {
        await assertDeviceOwner(req, requestedDeviceId);
        if (!(service instanceof FederatedService))
          throw new PierError('device_not_found', '设备不存在。', 404);
        targetDeviceId = requestedDeviceId;
        [runtimes, providers, defaults] = await Promise.all([
          service.remoteRuntimes(requestedDeviceId),
          service.remoteProviders(requestedDeviceId),
          service.remoteProviderDefaults(requestedDeviceId),
        ]);
      } else {
        requireAdmin(req);
        targetDeviceId = localDeviceId;
        runtimes = service.runtimeSources();
        const principal = principals.get(req);
        const principalOpts = principal ? { principal } : undefined;
        [providers, providerExtensions] = await Promise.all([
          providerStore.listAsync(principalOpts),
          providerStore.listExtensionRecommendations(principalOpts),
        ]);
        defaults = providerStore.getDefaults();
      }
      const exhaustions = remote ? [] : quotaExhaustions.listActive();
      const exhaustionByKey = new Map(
        exhaustions.map((item) => [`${item.agent}:${item.providerId}`, item]),
      );
      const channels: CreateCatalogChannel[] = [];
      const nativeProfile = providers.find((p) => p.id === nativeProviderId);
      for (const runtime of runtimes) {
        if (!runtime.canCreate) continue;
        const defaultGw = defaultGatewayForRuntime(runtime, providers, defaults);
        const nativeEx = exhaustionByKey.get(`${runtime.id}:${nativeProviderId}`);
        channels.push({
          agent: runtime.id,
          agentLabel: runtime.label,
          providerId: nativeProviderId,
          providerLabel: nativeProfile?.label ?? '原生（默认）',
          mode: 'native',
          ...(runtime.trustDomain && { trustDomain: runtime.trustDomain }),
          canCreate: runtime.canCreate,
          ...(runtime.canFork !== undefined && { canFork: runtime.canFork }),
          isDefaultGateway: !defaultGw,
          ...(nativeEx && { exhaustion: nativeEx }),
        });
        if (!runtime.supportedWireApis?.length) continue;
        for (const profile of providers) {
          if (profile.mode !== 'proxy') continue;
          if (!profile.wireApi || !runtime.supportedWireApis.includes(profile.wireApi)) continue;
          if (!providerAllowsAgent(profile, runtime.id)) continue;
          const ex = exhaustionByKey.get(`${runtime.id}:${profile.id}`);
          const trustDomain = profile.trustDomain ?? runtime.trustDomain;
          channels.push({
            agent: runtime.id,
            agentLabel: runtime.label,
            providerId: profile.id,
            providerLabel: profile.label,
            mode: 'proxy',
            ...(trustDomain && { trustDomain }),
            canCreate: runtime.canCreate,
            ...(runtime.canFork !== undefined && { canFork: runtime.canFork }),
            ...(profile.defaultModel && { defaultModel: profile.defaultModel }),
            isDefaultGateway: defaultGw === profile.id,
            ...(ex && { exhaustion: ex }),
          });
        }
      }
      return {
        deviceId: targetDeviceId,
        runtimes,
        providers,
        defaults,
        exhaustions,
        channels,
        ...(providerExtensions.length > 0 && { providerExtensions }),
      };
    },
  );
  api.get<{ Querystring: { deviceId?: string } }>(
    '/providers/recommendations',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            deviceId: { type: 'string', minLength: 1, maxLength: 128 },
          },
        },
      },
    },
    async (req): Promise<{ extensions: ProviderExtensionRecommendationGroup[] }> => {
      if (isRemoteDevice(req.query.deviceId)) {
        await assertDeviceOwner(req, req.query.deviceId!);
        if (!(service instanceof FederatedService))
          throw new PierError('device_not_found', '设备不存在。', 404);
        return { extensions: [] };
      }
      requireAdmin(req);
      const principal = principals.get(req);
      const extensions = await providerStore.listExtensionRecommendations(
        principal ? { principal } : undefined,
      );
      return { extensions };
    },
  );
  api.get<{ Querystring: { deviceId?: string } }>(
    '/runtimes',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            deviceId: { type: 'string', minLength: 1, maxLength: 128 },
          },
        },
      },
    },
    async (req) => {
      if (isRemoteDevice(req.query.deviceId)) {
        await assertDeviceOwner(req, req.query.deviceId!);
        if (!(service instanceof FederatedService))
          throw new PierError('device_not_found', '设备不存在。', 404);
        return service.remoteRuntimes(req.query.deviceId!);
      }
      requireAdmin(req);
      return service.runtimeSources();
    },
  );
  api.get<{ Querystring: { path?: string } }>(
    '/directories',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', maxLength: 1024 },
          },
        },
      },
    },
    async (req) => {
      requireAdmin(req);
      return listLocalDirectories(req.query.path);
    },
  );
  api.get<{ Querystring: { agent?: Agent; wireApi?: ProviderWireApi; deviceId?: string } }>(
    '/providers',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            agent: { type: 'string', pattern: agentIdPattern.source },
            wireApi: { enum: [...providerWireApis] },
            deviceId: { type: 'string', minLength: 1, maxLength: 128 },
          },
        },
      },
    },
    async (req) => {
      if (isRemoteDevice(req.query.deviceId)) {
        await assertDeviceOwner(req, req.query.deviceId!);
        if (!(service instanceof FederatedService))
          throw new PierError('device_not_found', '设备不存在。', 404);
        return service.remoteProviders(req.query.deviceId!, req.query.wireApi);
      }
      requireAdmin(req);
      const principal = principals.get(req);
      return providerStore.listAsync({
        ...(req.query.agent && { agent: req.query.agent }),
        ...(req.query.wireApi && { wireApis: [req.query.wireApi] }),
        ...(principal && { principal }),
      });
    },
  );
  api.get<{ Querystring: { deviceId?: string } }>(
    '/providers/defaults',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            deviceId: { type: 'string', minLength: 1, maxLength: 128 },
          },
        },
      },
    },
    async (req) => {
      if (isRemoteDevice(req.query.deviceId)) {
        await assertDeviceOwner(req, req.query.deviceId!);
        if (!(service instanceof FederatedService))
          throw new PierError('device_not_found', '设备不存在。', 404);
        return { defaults: await service.remoteProviderDefaults(req.query.deviceId!) };
      }
      requireAdmin(req);
      return { defaults: providerStore.getDefaults() };
    },
  );
  api.put<{
    Params: { wireApi: ProviderWireApi };
    Querystring: { deviceId?: string };
    Body: { providerId: string | null };
  }>(
    '/providers/defaults/:wireApi',
    {
      bodyLimit: 4 * 1024,
      schema: {
        params: providerWireApiParams,
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            deviceId: { type: 'string', minLength: 1, maxLength: 128 },
          },
        },
        body: setProviderDefaultSchema,
      },
    },
    async (req) => {
      requireAdmin(req);
      if (isRemoteDevice(req.query.deviceId)) {
        await assertDeviceOwner(req, req.query.deviceId!);
        if (!(service instanceof FederatedService))
          throw new PierError('device_not_found', '设备不存在。', 404);
        return {
          defaults: await service.remoteSetProviderDefault(
            req.query.deviceId!,
            req.params.wireApi,
            req.body.providerId,
          ),
        };
      }
      return {
        defaults: providerStore.setDefaultForWireApi(req.params.wireApi, req.body.providerId),
      };
    },
  );
  api.post<{ Body: ProbeProviderDraftInput }>(
    '/providers/probe',
    {
      bodyLimit: 32 * 1024,
      schema: { body: probeProviderDraftSchema },
    },
    async (req) => {
      requireAdmin(req);
      return providerStore.probeDraft(req.body);
    },
  );
  api.put<{ Params: { providerId: string }; Body: Omit<UpsertProviderInput, 'id'> }>(
    '/providers/:providerId',
    {
      bodyLimit: 32 * 1024,
      schema: { params: providerIdParams, body: upsertProviderSchema },
    },
    async (req) => {
      requireAdmin(req);
      return providerStore.upsert({ ...req.body, id: req.params.providerId });
    },
  );
  api.delete<{ Params: { providerId: string } }>(
    '/providers/:providerId',
    { schema: { params: providerIdParams } },
    async (req) => {
      requireAdmin(req);
      if (!providerStore.remove(req.params.providerId))
        throw new PierError('provider_not_found', '模型通道不存在。', 404);
      return { ok: true };
    },
  );
  api.post<{ Params: { providerId: string } }>(
    '/providers/:providerId/probe',
    { schema: { params: providerIdParams } },
    async (req) => {
      requireAdmin(req);
      const principal = principals.get(req);
      return providerStore.probe(req.params.providerId, principal ? { principal } : undefined);
    },
  );
  api.get('/access/password/generated', async (req, reply) => {
    requireAdmin(req);
    reply.header('Cache-Control', 'no-store');
    return { password: (await journal.generatedPassword()) ?? null };
  });
  api.get<{ Params: { agent: Agent } }>(
    '/sources/:agent/creation-capabilities',
    {
      schema: {
        params: {
          type: 'object',
          required: ['agent'],
          properties: { agent: { type: 'string', pattern: agentIdPattern.source } },
        },
      },
    },
    async (req) => {
      requireAdmin(req);
      return service.creationCapabilities(req.params.agent);
    },
  );
  api.get<{ Params: { agent: Agent }; Querystring: { deviceId?: string } }>(
    '/sources/:agent/permission-modes',
    {
      schema: {
        params: {
          type: 'object',
          required: ['agent'],
          properties: { agent: { type: 'string', pattern: agentIdPattern.source } },
        },
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            deviceId: { type: 'string', minLength: 1, maxLength: 128 },
          },
        },
      },
    },
    async (req) => {
      if (isRemoteDevice(req.query.deviceId)) {
        await assertDeviceOwner(req, req.query.deviceId!);
        if (!(service instanceof FederatedService))
          throw new PierError('device_not_found', '设备不存在。', 404);
        return service.remotePermissionModes(req.query.deviceId!, req.params.agent);
      }
      requireAdmin(req);
      return service.permissionModes(req.params.agent);
    },
  );
}
