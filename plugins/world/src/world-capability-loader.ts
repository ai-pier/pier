import type {
  CapabilityOverviewResponse,
  PierPluginServerHost,
  PluginPrincipal,
  SessionTopologyInfo,
  SessionTopologyOverview,
} from '@ai-pier/core/plugin';
import {
  createEmptyWorldCapabilityData,
  type WorldCapabilityData,
} from './world-capability-types.ts';

export interface LoadedWorldCapabilitiesBundle {
  topology: ReadonlyMap<string, SessionTopologyInfo>;
  topologyHasProvider: boolean | undefined;
  capabilityOverview: CapabilityOverviewResponse | null;
  capabilityData: WorldCapabilityData;
}

/**
 * Server-side generic capability aggregator for Pier World.
 * Consumes strictly host-level read-only projections with O(1) short-circuiting
 * when a capability has no registered provider and graceful fallback on older hosts.
 */
export async function loadWorldCapabilitiesBundle(
  host: PierPluginServerHost,
  options: { request?: unknown; principal?: PluginPrincipal },
): Promise<LoadedWorldCapabilitiesBundle> {
  const readOpts = {
    ...(options.request !== undefined && { request: options.request }),
    ...(options.principal !== undefined && { principal: options.principal }),
  };

  const [topologyOverview, legacyTopology, capabilityOverview] = await Promise.all([
    host.readSessionTopologyOverview
      ? host.readSessionTopologyOverview(readOpts).catch((err) => {
          console.debug('[pier-world] host.readSessionTopologyOverview degraded', err);
          return null;
        })
      : Promise.resolve<SessionTopologyOverview | null>(null),
    !host.readSessionTopologyOverview && host.readSessionTopology
      ? host.readSessionTopology().catch((err) => {
          console.debug('[pier-world] host.readSessionTopology degraded', err);
          return new Map<string, SessionTopologyInfo>();
        })
      : Promise.resolve<ReadonlyMap<string, SessionTopologyInfo> | null>(null),
    host.readCapabilityOverview
      ? host.readCapabilityOverview(readOpts).catch((err) => {
          console.debug('[pier-world] host.readCapabilityOverview degraded', err);
          return null;
        })
      : Promise.resolve<CapabilityOverviewResponse | null>(null),
  ]);

  const topology =
    topologyOverview?.items ?? legacyTopology ?? new Map<string, SessionTopologyInfo>();
  const topologyHasProvider =
    topologyOverview !== null
      ? topologyOverview.hasProvider
      : capabilityOverview
        ? capabilityOverview.capabilities.topology.hasProvider
        : undefined;

  const capabilityData = createEmptyWorldCapabilityData();
  if (capabilityOverview) {
    capabilityData.extensions = [...capabilityOverview.extensions];
  }

  const caps = capabilityOverview?.capabilities;
  const shouldReadSchedules = Boolean(
    host.readScheduleOverview && (caps ? caps.schedules.hasProvider : true),
  );
  const shouldReadChannels = Boolean(
    host.readChannelOverview && (caps ? caps.channels.hasProvider : true),
  );
  const shouldReadUsage = Boolean(host.readUsageOverview && (caps ? caps.usage.hasProvider : true));
  const shouldReadSummaries = Boolean(
    host.readExtensionSummaries && (caps ? caps.summaries.hasProvider : true),
  );

  const [schedulesRes, channelsRes, usageRes, summariesRes] = await Promise.all([
    shouldReadSchedules
      ? host.readScheduleOverview!(readOpts).catch((err) => {
          console.debug('[pier-world] host.readScheduleOverview degraded', err);
          return null;
        })
      : Promise.resolve(null),
    shouldReadChannels
      ? host.readChannelOverview!(readOpts).catch((err) => {
          console.debug('[pier-world] host.readChannelOverview degraded', err);
          return null;
        })
      : Promise.resolve(null),
    shouldReadUsage
      ? host.readUsageOverview!(readOpts).catch((err) => {
          console.debug('[pier-world] host.readUsageOverview degraded', err);
          return null;
        })
      : Promise.resolve(null),
    shouldReadSummaries
      ? host.readExtensionSummaries!(readOpts).catch((err) => {
          console.debug('[pier-world] host.readExtensionSummaries degraded', err);
          return null;
        })
      : Promise.resolve(null),
  ]);

  if (schedulesRes) {
    const items = [...schedulesRes.items].slice(0, 32);
    const enabledItems = items.filter((item) => item.enabled);
    const nextRunAt = enabledItems
      .map((item) => item.nextRunAt)
      .filter((ts): ts is string => Boolean(ts))
      .sort()[0];
    capabilityData.schedules = {
      available: schedulesRes.available,
      hasProvider: schedulesRes.hasProvider,
      items,
      enabledCount: enabledItems.length,
      runningCount: items.filter((item) => item.status === 'running').length,
      ...(nextRunAt && { nextRunAt }),
    };
  }

  if (channelsRes) {
    const items = [...channelsRes.items].slice(0, 24);
    capabilityData.channels = {
      available: channelsRes.available,
      hasProvider: channelsRes.hasProvider,
      items,
      connectedCount: items.filter((item) => item.connected).length,
      activeRulesCount: items.reduce((sum, item) => sum + (item.activeRulesCount ?? 0), 0),
      recentInboundCount: items.reduce((sum, item) => sum + (item.recentInboundCount ?? 0), 0),
    };
  }

  if (usageRes) {
    capabilityData.usage = {
      available: usageRes.available,
      hasProvider: usageRes.hasProvider,
      ...(usageRes.today && { today: usageRes.today }),
      ...(usageRes.trailing7dTokens !== undefined && {
        trailing7dTokens: usageRes.trailing7dTokens,
      }),
      byAgent: usageRes.byAgent ? [...usageRes.byAgent].slice(0, 12) : [],
    };
  }

  if (summariesRes) {
    capabilityData.summaries = [...summariesRes.items].slice(0, 24);
  }

  return {
    topology,
    topologyHasProvider,
    capabilityOverview,
    capabilityData,
  };
}
