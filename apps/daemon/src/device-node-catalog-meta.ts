import {
  agentIdPattern,
  nativeProviderId,
  PierError,
  providerIdPattern,
  providerWireApis,
} from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import { z } from 'zod';
import type { DeviceRequestHandler } from './device-node-requests.ts';
import type { ModelCatalogCache } from './model-catalog-cache.ts';
import type { ProviderStore } from './provider-store.ts';
import type { UplinkPolicyGuard } from './uplink-policy.ts';

/** Register provider, create-model, and permission-mode discovery RPC handlers with policy guards. */
export function registerDeviceCatalogMetaHandlers(
  serve: DeviceRequestHandler,
  node: {
    service: PierService;
    providers?: ProviderStore;
    readonly modelCatalog?: ModelCatalogCache;
    readonly guard?: UplinkPolicyGuard;
  },
): void {
  serve(
    'createModels',
    z
      .object({
        agent: z.string().regex(agentIdPattern),
        cwd: z.string().min(1).max(4096).optional(),
        provider: z.string().regex(providerIdPattern).optional(),
        refresh: z.boolean().optional(),
      })
      .strict(),
    async (p) => {
      node.guard?.assertSessionAccess('read');
      if (p.cwd) node.guard?.assertCwdAllowed(p.cwd);
      if (p.provider && p.provider !== nativeProviderId) {
        if (!node.providers) {
          throw new PierError('provider_unavailable', '此节点未启用模型通道管理。', 409);
        }
        return node.providers.replyModels(p.provider, {
          refresh: p.refresh,
          catalog: node.modelCatalog?.providerReader(p.provider, p.refresh),
        });
      }
      return node.service.createModels(p.agent, p.cwd, {
        refresh: p.refresh,
        catalog: node.modelCatalog?.createReader(p.refresh),
      });
    },
  );
  serve(
    'permissionModes',
    z.object({ agent: z.string().regex(agentIdPattern) }).strict(),
    async (p) => {
      node.guard?.assertSessionAccess('read');
      return node.service.permissionModes(p.agent);
    },
  );
  serve(
    'providers',
    z.object({ wireApi: z.enum(providerWireApis).optional() }).strict(),
    async (p) => {
      node.guard?.assertSessionAccess('read');
      return node.providers
        ? await node.providers.listAsync(p.wireApi ? { wireApis: [p.wireApi] } : undefined)
        : [
            {
              id: nativeProviderId,
              label: '原生（默认）',
              mode: 'native' as const,
              hasCredentials: true,
            },
          ];
    },
  );
  serve('providerDefaults', z.object({}).strict(), async () => {
    node.guard?.assertSessionAccess('read');
    return node.providers ? node.providers.getDefaults() : {};
  });
  serve('runtimeBoundCwds', z.object({}).strict(), async () => {
    node.guard?.assertSessionAccess('read');
    return Object.fromEntries(
      node.service
        .runtimeSources()
        .flatMap(({ id, boundCwd }) => (boundCwd ? [[id, boundCwd]] : [])),
    );
  });
  serve(
    'setProviderDefault',
    z
      .object({
        wireApi: z.enum(providerWireApis),
        providerId: z.string().regex(providerIdPattern).nullable(),
      })
      .strict(),
    async (p) => {
      node.guard?.assertSessionAccess('write');
      if (!node.providers) {
        throw new PierError('provider_unavailable', '此节点未启用模型通道管理。', 409);
      }
      return node.providers.setDefaultForWireApi(p.wireApi, p.providerId);
    },
  );
  serve(
    'providerModels',
    z
      .object({
        providerId: z.string().regex(providerIdPattern),
        refresh: z.boolean().optional(),
      })
      .strict(),
    async (p) => {
      node.guard?.assertSessionAccess('read');
      if (!node.providers) {
        throw new PierError('provider_unavailable', '此节点未启用模型通道管理。', 409);
      }
      return node.providers.replyModels(p.providerId, {
        refresh: p.refresh,
        catalog: node.modelCatalog?.providerReader(p.providerId, p.refresh),
      });
    },
  );
}
