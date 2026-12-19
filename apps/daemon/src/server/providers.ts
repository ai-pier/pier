import { listLocalDirectories } from '../directories.ts';
import {
  PierError,
  agentIdPattern,
  nativeProviderId,
  providerIdPattern,
  providerWireApis,
  type Agent,
  type ProbeProviderDraftInput,
  type ProviderWireApi,
  type UpsertProviderInput,
} from '@ai-pier/core';
import { FederatedService } from '../federated-service.ts';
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
    requireAdmin,
    isRemoteDevice,
    assertDeviceOwner,
  }: ServerContext,
) {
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
      return providerStore.list({
        ...(req.query.agent && { agent: req.query.agent }),
        ...(req.query.wireApi && { wireApis: [req.query.wireApi] }),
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
  api.get<{
    Params: { providerId: string };
    Querystring: { refresh?: string; deviceId?: string };
  }>(
    '/providers/:providerId/models',
    {
      schema: {
        params: providerIdParams,
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            refresh: { enum: ['1', 'true'] },
            deviceId: { type: 'string', minLength: 1, maxLength: 128 },
          },
        },
      },
    },
    async (req) => {
      const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
      if (isRemoteDevice(req.query.deviceId)) {
        await assertDeviceOwner(req, req.query.deviceId!);
        if (!(service instanceof FederatedService))
          throw new PierError('device_not_found', '设备不存在。', 404);
        return service.remoteProviderModels(req.query.deviceId!, req.params.providerId, refresh);
      }
      requireAdmin(req);
      return providerStore.replyModels(req.params.providerId, { refresh });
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
      return providerStore.probe(req.params.providerId);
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
  api.get<{
    Params: { agent: Agent };
    Querystring: { cwd?: string; provider?: string; deviceId?: string };
  }>(
    '/sources/:agent/create-models',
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
            cwd: { type: 'string', minLength: 1, maxLength: 4096 },
            provider: { type: 'string', pattern: providerIdPattern.source },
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
        return service.remoteCreateModels(
          req.query.deviceId!,
          req.params.agent,
          req.query.cwd,
          req.query.provider,
        );
      }
      requireAdmin(req);
      return req.query.provider && req.query.provider !== nativeProviderId
        ? providerStore.replyModels(req.query.provider)
        : service.createModels(req.params.agent, req.query.cwd);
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
