import type { FastifyInstance } from 'fastify';
import { PierError, type QuotaOverviewItem, type QuotaOverviewResponse } from '@ai-pier/core';
import type { PluginQuotaOverviewProvider } from '@ai-pier/core/plugin';
import type { DeviceQuotaService } from '../quota-service.ts';
import type { HubPrincipal } from '../hub-policy.ts';
import type { ServerContext } from '../server.ts';

export interface QuotaOverviewReaderDeps {
  localDeviceId: string;
  quota?: Pick<DeviceQuotaService, 'list'>;
  quotaOverviewProviders: readonly { pluginId: string; provider: PluginQuotaOverviewProvider }[];
  getPrincipal(request: unknown): HubPrincipal | undefined;
  isShareGrant?(request: unknown): boolean;
  assertRemoteDeviceOwner?(request: unknown, deviceId: string): Promise<void>;
  logWarn(fields: Record<string, unknown>, message: string): void;
}

export async function readUnifiedQuotaOverview(
  deps: QuotaOverviewReaderDeps,
  options?: { request?: unknown; deviceId?: string },
): Promise<readonly QuotaOverviewItem[]> {
  if (options?.request !== undefined && deps.isShareGrant?.(options.request)) {
    throw new PierError('share_scope_denied', '外部分享凭证无权查看额度概览。', 403);
  }
  const requestedDeviceId = options?.deviceId?.trim() || undefined;
  if (options?.request !== undefined && requestedDeviceId && deps.assertRemoteDeviceOwner) {
    await deps.assertRemoteDeviceOwner(options.request, requestedDeviceId);
  }
  const byDevice = new Map<string, QuotaOverviewItem>();

  for (const { pluginId, provider } of deps.quotaOverviewProviders) {
    try {
      const supplied = await provider(options?.request, requestedDeviceId);
      for (const item of supplied ?? []) {
        if (!item?.deviceId) continue;
        if (requestedDeviceId && item.deviceId !== requestedDeviceId) continue;
        if (!byDevice.has(item.deviceId)) {
          byDevice.set(item.deviceId, item);
        }
      }
    } catch (error) {
      if (error instanceof PierError && error.code === 'quota_hidden') {
        if (requestedDeviceId && !byDevice.has(requestedDeviceId)) {
          byDevice.set(requestedDeviceId, {
            deviceId: requestedDeviceId,
            status: 'hidden',
            views: [],
          });
        }
        continue;
      }
      deps.logWarn(
        {
          plugin: pluginId,
          code: error instanceof PierError ? error.code : 'quota_overview_provider_failed',
        },
        'pier.quota.overview_provider_failed',
      );
    }
  }

  const shouldCheckLocal =
    Boolean(deps.quota) &&
    !byDevice.has(deps.localDeviceId) &&
    (!requestedDeviceId || requestedDeviceId === deps.localDeviceId);

  if (shouldCheckLocal && deps.quota) {
    const hasRequest = options?.request !== undefined;
    const principal = hasRequest ? deps.getPrincipal(options?.request) : undefined;
    const allowedLocal = hasRequest ? principal?.role === 'admin' : true;
    if (allowedLocal) {
      try {
        const views = await deps.quota.list();
        const hasObservedQuota = views.some(
          (view) => view.current.kind === 'available' || Boolean(view.lastSnapshot),
        );
        if (hasObservedQuota) {
          byDevice.set(deps.localDeviceId, {
            deviceId: deps.localDeviceId,
            status: 'ready',
            views,
          });
        }
      } catch (error) {
        deps.logWarn(
          {
            code: error instanceof PierError ? error.code : 'quota_local_list_failed',
          },
          'pier.quota.overview_local_failed',
        );
      }
    }
  }

  return [...byDevice.values()];
}

export function registerQuotaOverviewRoutes(
  api: FastifyInstance,
  {
    localDeviceId,
    quota,
    quotaOverviewProviders,
    shareGrants,
    principals,
    isRemoteDevice,
    assertDeviceOwner,
    app,
  }: ServerContext,
) {
  api.get<{ Querystring: { deviceId?: string } }>(
    '/quota/overview',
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
    async (req): Promise<QuotaOverviewResponse> => {
      if (shareGrants.has(req)) {
        throw new PierError('share_scope_denied', '外部分享凭证无权查看额度概览。', 403);
      }
      const requestedDeviceId = req.query.deviceId?.trim() || undefined;
      if (requestedDeviceId && isRemoteDevice(requestedDeviceId)) {
        await assertDeviceOwner(req, requestedDeviceId);
      }
      const items = await readUnifiedQuotaOverview(
        {
          localDeviceId,
          quota,
          quotaOverviewProviders,
          getPrincipal: (request) =>
            request && typeof request === 'object' ? principals.get(request) : undefined,
          logWarn: (fields, message) => app.log.warn(fields, message),
        },
        {
          request: req,
          ...(requestedDeviceId && { deviceId: requestedDeviceId }),
        },
      );
      return { items };
    },
  );
}
