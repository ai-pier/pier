import {
  agentIdPattern,
  nativeProviderId,
  PierError,
  providerIdPattern,
  type Agent,
} from '@ai-pier/core';
import type { PluginPrincipal } from '@ai-pier/core/plugin';
import type { FastifyInstance } from 'fastify';
import { FederatedService } from '../federated-service.ts';
import { ModelCatalogCache } from '../model-catalog-cache.ts';
import type { ServerContext } from '../server.ts';
import { params, providerIdParams } from './schemas.ts';

const refreshParam = { enum: ['1', 'true'] };
const deviceIdParam = { type: 'string', minLength: 1, maxLength: 128 };

export function registerModelCatalogRoutes(
  api: FastifyInstance,
  {
    service,
    providerStore,
    journal,
    node,
    uplinkManager,
    sessionSummaryProjector,
    principals,
    isRemoteDevice,
    requireAdmin,
    assertDeviceOwner,
  }: ServerContext,
) {
  const cache = new ModelCatalogCache(journal.directory, (code) =>
    api.log.warn({ code }, 'pier.model_catalog'),
  );
  node?.bindModelCatalog(cache);
  uplinkManager?.bindModelCatalog(cache);
  api.addHook('onClose', () => cache.close());
  const provider = (
    id: string,
    refresh: boolean,
    deviceId?: string,
    principal?: PluginPrincipal,
  ) => {
    if (deviceId && isRemoteDevice(deviceId)) {
      if (!(service instanceof FederatedService))
        throw new PierError('device_not_found', '设备不存在。', 404);
      return service.remoteProviderModels(deviceId, id, refresh);
    }
    return providerStore.replyModels(id, {
      refresh,
      catalog: cache.providerReader(id, refresh, principal?.id),
      ...(principal && { principal }),
    });
  };

  api.get<{ Params: { providerId: string }; Querystring: { refresh?: string; deviceId?: string } }>(
    '/providers/:providerId/models',
    {
      schema: {
        params: providerIdParams,
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: { refresh: refreshParam, deviceId: deviceIdParam },
        },
      },
    },
    async (req) => {
      if (isRemoteDevice(req.query.deviceId)) await assertDeviceOwner(req, req.query.deviceId!);
      else requireAdmin(req);
      return provider(
        req.params.providerId,
        !!req.query.refresh,
        req.query.deviceId,
        principals.get(req),
      );
    },
  );

  api.get<{
    Params: { agent: Agent };
    Querystring: { cwd?: string; provider?: string; deviceId?: string; refresh?: string };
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
            deviceId: deviceIdParam,
            refresh: refreshParam,
          },
        },
      },
    },
    async (req) => {
      const { cwd, provider: id, deviceId } = req.query;
      const { agent } = req.params;
      const refresh = !!req.query.refresh;
      const remote = isRemoteDevice(deviceId);
      if (remote) await assertDeviceOwner(req, deviceId!);
      else requireAdmin(req);
      if (remote) {
        if (!(service instanceof FederatedService))
          throw new PierError('device_not_found', '设备不存在。', 404);
        return service.remoteCreateModels(deviceId!, agent, cwd, id, { refresh });
      }
      if (id && id !== nativeProviderId)
        return provider(id, refresh, undefined, principals.get(req));
      return service.createModels(agent, cwd, { refresh, catalog: cache.createReader(refresh) });
    },
  );

  api.get<{ Params: { id: string }; Querystring: { refresh?: string } }>(
    '/sessions/:id/models',
    {
      schema: {
        params,
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: { refresh: refreshParam },
        },
      },
    },
    async (req) => {
      const refresh = !!req.query.refresh;
      const models = await service.replyModels(req.params.id, {
        refresh,
        catalog: cache.sessionReader(refresh),
      });
      if (models.current) {
        sessionSummaryProjector.recordSelection(req.params.id, models.current);
      }
      return models;
    },
  );
}
