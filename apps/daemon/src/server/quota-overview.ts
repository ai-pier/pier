import type { FastifyInstance } from 'fastify';
import {
  PierError,
  type QuotaOverviewEmptyReason,
  type QuotaOverviewItem,
  type QuotaOverviewResponse,
  type QuotaView,
} from '@ai-pier/core';
import type { PluginQuotaOverviewProvider } from '@ai-pier/core/plugin';
import type { DeviceQuotaService } from '../quota-service.ts';
import { QuotaOverviewAccumulator, quotaViewDedupeKey } from '../quota-overview-merge.ts';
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

function isSupportedQuotaView(view: QuotaView): boolean {
  if (view.current.kind === 'available' || Boolean(view.lastSnapshot)) return true;
  if (view.current.kind === 'unavailable' && view.current.reason === 'unsupported') return false;
  if (view.capabilities?.passive === true) return true;
  if (view.capabilities?.active !== undefined && view.capabilities.active !== 'unsupported') {
    return true;
  }
  return view.current.kind !== 'unavailable';
}

function hasDisplayableQuotaView(view: QuotaView): boolean {
  return view.current.kind === 'available' || Boolean(view.lastSnapshot);
}

export async function readUnifiedQuotaOverviewWithMeta(
  deps: QuotaOverviewReaderDeps,
  options?: { request?: unknown; deviceId?: string },
): Promise<QuotaOverviewResponse> {
  if (options?.request !== undefined && deps.isShareGrant?.(options.request)) {
    throw new PierError('share_scope_denied', '外部分享凭证无权查看额度概览。', 403);
  }
  const requestedDeviceId = options?.deviceId?.trim() || undefined;
  if (options?.request !== undefined && requestedDeviceId && deps.assertRemoteDeviceOwner) {
    await deps.assertRemoteDeviceOwner(options.request, requestedDeviceId);
  }
  const merged = new QuotaOverviewAccumulator();

  for (const { pluginId, provider } of deps.quotaOverviewProviders) {
    try {
      const supplied = await provider(options?.request, requestedDeviceId);
      for (const item of supplied ?? []) {
        if (!item?.deviceId) continue;
        if (requestedDeviceId && item.deviceId !== requestedDeviceId) continue;
        merged.merge(item);
      }
    } catch (error) {
      if (error instanceof PierError && error.code === 'quota_hidden') {
        if (requestedDeviceId) {
          merged.markHidden(requestedDeviceId);
        } else {
          merged.markAllHidden();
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

  let localSupportedChannelCount = 0;
  let localMergedIntoItems = false;
  const shouldCheckLocal =
    Boolean(deps.quota) &&
    !merged.isHidden(deps.localDeviceId) &&
    (!requestedDeviceId || requestedDeviceId === deps.localDeviceId);

  if (shouldCheckLocal && deps.quota) {
    const hasRequest = options?.request !== undefined;
    const principal = hasRequest ? deps.getPrincipal(options?.request) : undefined;
    const allowedLocal = hasRequest ? principal?.role === 'admin' : true;
    if (allowedLocal) {
      try {
        const views = await deps.quota.list();
        const seenLocalKeys = new Set<string>();
        for (const view of views) {
          const key = quotaViewDedupeKey(view);
          if (seenLocalKeys.has(key)) continue;
          seenLocalKeys.add(key);
          if (isSupportedQuotaView(view) && !merged.hasView(deps.localDeviceId, view)) {
            localSupportedChannelCount += 1;
          }
        }
        const hasObservedQuota = views.some(hasDisplayableQuotaView);
        if (hasObservedQuota) {
          merged.merge({
            deviceId: deps.localDeviceId,
            status: 'ready',
            views,
          });
          localMergedIntoItems = true;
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

  const items = merged.values();
  const hasProvider = deps.quotaOverviewProviders.length > 0 || Boolean(deps.quota);
  let supportedChannelCount = 0;
  let hasDisplayable = false;
  for (const item of items) {
    if (item.status === 'unsupported' || item.status === 'hidden') continue;
    for (const view of item.views) {
      if (isSupportedQuotaView(view)) supportedChannelCount += 1;
      if (hasDisplayableQuotaView(view)) hasDisplayable = true;
    }
  }
  if (!localMergedIntoItems) {
    supportedChannelCount += localSupportedChannelCount;
  }

  let emptyReason: QuotaOverviewEmptyReason | undefined;
  let available: boolean;
  if (!hasProvider) {
    available = false;
    emptyReason = 'no_provider';
  } else if (hasDisplayable) {
    available = true;
  } else if (supportedChannelCount === 0) {
    available = false;
    emptyReason = 'no_supported_channel';
  } else {
    available = true;
    emptyReason = 'empty';
  }

  return {
    items,
    available,
    hasProvider,
    supportedChannelCount,
    ...(emptyReason !== undefined && { emptyReason }),
  };
}

export async function readUnifiedQuotaOverview(
  deps: QuotaOverviewReaderDeps,
  options?: { request?: unknown; deviceId?: string },
): Promise<readonly QuotaOverviewItem[]> {
  const res = await readUnifiedQuotaOverviewWithMeta(deps, options);
  return res.items;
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
      return readUnifiedQuotaOverviewWithMeta(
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
    },
  );
}
