import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  PierError,
  type CapabilityOverviewResponse,
  type ChannelOverviewResponse,
  type ExtensionSummaryResponse,
  type ScheduleOverviewItem,
  type ScheduleOverviewResponse,
  type UsageOverviewResponse,
} from '@ai-pier/core';
import type { ServerContext } from '../server.ts';

function stripInvisibleTargetSession(
  item: ScheduleOverviewItem,
  visibleSessionIds: ReadonlySet<string>,
): ScheduleOverviewItem {
  if (!item.targetSessionId || visibleSessionIds.has(item.targetSessionId)) {
    return item;
  }
  const { targetSessionId: _omitted, ...rest } = item;
  return rest;
}

export function registerCapabilitiesRoutes(
  api: FastifyInstance,
  { shareGrants, principals, directory, filterCatalogForPrincipal, pluginBindings }: ServerContext,
) {
  function requireCapabilityPrincipal(req: FastifyRequest) {
    if (shareGrants.has(req)) {
      throw new PierError('share_scope_denied', '外部分享凭证无权访问能力概览信息。', 403);
    }
    const principal = principals.get(req);
    if (!principal) {
      throw new PierError('forbidden', '此操作仅限已认证用户执行。', 403);
    }
    return principal;
  }

  api.get('/capabilities/overview', async (req): Promise<CapabilityOverviewResponse> => {
    const principal = requireCapabilityPrincipal(req);
    return pluginBindings.readCapabilityOverview({ principal, request: req });
  });

  api.get('/capabilities/schedules', async (req): Promise<ScheduleOverviewResponse> => {
    const principal = requireCapabilityPrincipal(req);
    if (!pluginBindings.readCapabilityAvailability(principal).schedules.hasProvider) {
      return {
        available: false,
        hasProvider: false,
        providerCount: 0,
        items: [],
      };
    }
    const response = await pluginBindings.readScheduleOverview({ principal, request: req });
    const hasTargets = response.items.some((item) => item.targetSessionId !== undefined);
    if (!hasTargets) return response;

    const rawCatalog = await directory.read();
    const visibleCatalog = await filterCatalogForPrincipal(rawCatalog, principal);
    const visibleSessionIds = new Set(visibleCatalog.sessions.map((session) => session.id));
    return {
      ...response,
      items: response.items.map((item) => stripInvisibleTargetSession(item, visibleSessionIds)),
    };
  });

  api.get('/capabilities/channels', async (req): Promise<ChannelOverviewResponse> => {
    const principal = requireCapabilityPrincipal(req);
    if (!pluginBindings.readCapabilityAvailability(principal).channels.hasProvider) {
      return {
        available: false,
        hasProvider: false,
        providerCount: 0,
        items: [],
      };
    }
    return pluginBindings.readChannelOverview({ principal, request: req });
  });

  api.get('/capabilities/usage', async (req): Promise<UsageOverviewResponse> => {
    const principal = requireCapabilityPrincipal(req);
    if (!pluginBindings.readCapabilityAvailability(principal).usage.hasProvider) {
      return {
        available: false,
        hasProvider: false,
        providerCount: 0,
      };
    }
    return pluginBindings.readUsageOverview({ principal, request: req });
  });

  api.get('/capabilities/summaries', async (req): Promise<ExtensionSummaryResponse> => {
    const principal = requireCapabilityPrincipal(req);
    if (!pluginBindings.readCapabilityAvailability(principal).summaries.hasProvider) {
      return {
        available: false,
        hasProvider: false,
        providerCount: 0,
        items: [],
      };
    }
    return pluginBindings.readExtensionSummaries({ principal, request: req });
  });
}
