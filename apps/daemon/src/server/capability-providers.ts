import {
  CAPABILITY_LIMITS,
  PierError,
  createCapabilityAvailability,
  mergeUsageOverviewContributions,
  sanitizeChannelOverviewItem,
  sanitizeEnabledExtensionCapabilityInfo,
  sanitizeExtensionSummaryItem,
  sanitizeScheduleOverviewItem,
  sanitizeUsageOverviewContribution,
  type CapabilityAvailabilitySnapshot,
  type CapabilityOverviewResponse,
  type ChannelOverviewItem,
  type ChannelOverviewResponse,
  type EnabledExtensionCapabilityInfo,
  type ExtensionSummaryItem,
  type ExtensionSummaryResponse,
  type ScheduleOverviewItem,
  type ScheduleOverviewResponse,
  type SessionTopologyInfo,
  type SessionTopologyOverview,
  type UsageOverviewContribution,
  type UsageOverviewResponse,
} from '@ai-pier/core';
import type {
  PluginCapabilityReadContext,
  PluginCapabilityReadOptions,
  PluginChannelOverviewProvider,
  PluginExtensionSummaryProvider,
  PluginPrincipal,
  PluginQuotaOverviewProvider,
  PluginScheduleOverviewProvider,
  PluginSessionTopologyProvider,
  PluginUsageOverviewProvider,
} from '@ai-pier/core/plugin';
import { sanitizeSessionTopologyInfo } from './topology-sanitize.ts';

interface ProviderEntry<T> {
  readonly pluginId: string;
  readonly provider: T;
}

export interface EnabledExtensionDescriptor {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly hasWebView?: boolean;
}

export interface CapabilityProviderRegistryDeps {
  sessionTopologyProviders: Array<ProviderEntry<PluginSessionTopologyProvider>>;
  quotaOverviewProviders?: readonly ProviderEntry<PluginQuotaOverviewProvider>[];
  hasLocalQuota?: boolean;
  listEnabledExtensions?: (principal?: PluginPrincipal) => readonly EnabledExtensionDescriptor[];
  isPluginVisibleToPrincipal?: (pluginId: string, principal?: PluginPrincipal) => boolean;
  getPrincipal(request: unknown): PluginPrincipal | undefined;
  logWarn(fields: Record<string, unknown>, message: string): void;
}

function removeEntry<T>(list: Array<ProviderEntry<T>>, target: ProviderEntry<T>): void {
  const index = list.indexOf(target);
  if (index >= 0) list.splice(index, 1);
}

function removeByPluginId<T>(list: Array<ProviderEntry<T>>, pluginId: string): void {
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]!.pluginId === pluginId) list.splice(i, 1);
  }
}

function hasPlugin<T>(list: readonly ProviderEntry<T>[], pluginId: string): boolean {
  return list.some((entry) => entry.pluginId === pluginId);
}

export function createCapabilityProviderRegistry({
  sessionTopologyProviders,
  quotaOverviewProviders = [],
  hasLocalQuota = false,
  listEnabledExtensions,
  isPluginVisibleToPrincipal,
  getPrincipal,
  logWarn,
}: CapabilityProviderRegistryDeps) {
  const scheduleOverviewProviders: Array<ProviderEntry<PluginScheduleOverviewProvider>> = [];
  const channelOverviewProviders: Array<ProviderEntry<PluginChannelOverviewProvider>> = [];
  const usageOverviewProviders: Array<ProviderEntry<PluginUsageOverviewProvider>> = [];
  const extensionSummaryProviders: Array<ProviderEntry<PluginExtensionSummaryProvider>> = [];

  function resolveContext(options?: PluginCapabilityReadOptions): PluginCapabilityReadContext {
    const principal =
      options?.principal ??
      (options?.request !== undefined ? getPrincipal(options.request) : undefined);
    return {
      ...(principal !== undefined && { principal }),
      ...(options?.request !== undefined && { request: options.request }),
    };
  }

  function visibleEntries<T>(
    list: readonly ProviderEntry<T>[],
    principal?: PluginPrincipal,
  ): Array<ProviderEntry<T>> {
    if (!principal || principal.role === 'admin' || !isPluginVisibleToPrincipal) {
      return [...list];
    }
    return list.filter((entry) => isPluginVisibleToPrincipal(entry.pluginId, principal));
  }

  function registerEntry<T>(list: Array<ProviderEntry<T>>, pluginId: string, provider: T) {
    const entry: ProviderEntry<T> = { pluginId, provider };
    list.push(entry);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      removeEntry(list, entry);
    };
  }

  function providedCapabilitiesFor(pluginId: string): string[] {
    const capabilities: string[] = [];
    if (hasPlugin(sessionTopologyProviders, pluginId)) capabilities.push('topology');
    if (hasPlugin(scheduleOverviewProviders, pluginId)) capabilities.push('schedules');
    if (hasPlugin(channelOverviewProviders, pluginId)) capabilities.push('channels');
    if (hasPlugin(usageOverviewProviders, pluginId)) capabilities.push('usage');
    if (hasPlugin(extensionSummaryProviders, pluginId)) capabilities.push('summaries');
    if (hasPlugin(quotaOverviewProviders, pluginId)) capabilities.push('quota');
    return capabilities;
  }

  function readCapabilityAvailability(principal?: PluginPrincipal): CapabilityAvailabilitySnapshot {
    const localQuotaVisible = hasLocalQuota && (!principal || principal.role === 'admin');
    const quotaCount =
      visibleEntries(quotaOverviewProviders, principal).length + (localQuotaVisible ? 1 : 0);
    return {
      topology: createCapabilityAvailability(
        visibleEntries(sessionTopologyProviders, principal).length,
      ),
      schedules: createCapabilityAvailability(
        visibleEntries(scheduleOverviewProviders, principal).length,
      ),
      channels: createCapabilityAvailability(
        visibleEntries(channelOverviewProviders, principal).length,
      ),
      usage: createCapabilityAvailability(visibleEntries(usageOverviewProviders, principal).length),
      summaries: createCapabilityAvailability(
        visibleEntries(extensionSummaryProviders, principal).length,
      ),
      quota: createCapabilityAvailability(quotaCount),
    };
  }

  return {
    registerSessionTopologyProvider(pluginId: string, provider: PluginSessionTopologyProvider) {
      return registerEntry(sessionTopologyProviders, pluginId, provider);
    },
    registerScheduleOverviewProvider(pluginId: string, provider: PluginScheduleOverviewProvider) {
      return registerEntry(scheduleOverviewProviders, pluginId, provider);
    },
    registerChannelOverviewProvider(pluginId: string, provider: PluginChannelOverviewProvider) {
      return registerEntry(channelOverviewProviders, pluginId, provider);
    },
    registerUsageOverviewProvider(pluginId: string, provider: PluginUsageOverviewProvider) {
      return registerEntry(usageOverviewProviders, pluginId, provider);
    },
    registerExtensionSummaryProvider(pluginId: string, provider: PluginExtensionSummaryProvider) {
      return registerEntry(extensionSummaryProviders, pluginId, provider);
    },
    unregisterPlugin(pluginId: string) {
      removeByPluginId(sessionTopologyProviders, pluginId);
      removeByPluginId(scheduleOverviewProviders, pluginId);
      removeByPluginId(channelOverviewProviders, pluginId);
      removeByPluginId(usageOverviewProviders, pluginId);
      removeByPluginId(extensionSummaryProviders, pluginId);
    },
    providedCapabilitiesFor,
    readCapabilityAvailability,
    async readCapabilityOverview(
      options?: PluginCapabilityReadOptions,
    ): Promise<CapabilityOverviewResponse> {
      const ctx = resolveContext(options);
      const rawExtensions = listEnabledExtensions ? listEnabledExtensions(ctx.principal) : [];
      const extensions: EnabledExtensionCapabilityInfo[] = [];
      for (const ext of rawExtensions) {
        if (extensions.length >= CAPABILITY_LIMITS.maxItems) break;
        const sanitized = sanitizeEnabledExtensionCapabilityInfo({
          id: ext.id,
          name: ext.name,
          ...(ext.description !== undefined && { description: ext.description }),
          providedCapabilities: providedCapabilitiesFor(ext.id),
          ...(ext.hasWebView !== undefined && { hasWebView: ext.hasWebView }),
        });
        if (sanitized) extensions.push(sanitized);
      }
      return {
        capabilities: readCapabilityAvailability(ctx.principal),
        extensions,
      };
    },
    async readSessionTopologyOverview(
      options?: PluginCapabilityReadOptions,
    ): Promise<SessionTopologyOverview> {
      const ctx = resolveContext(options);
      const providers = visibleEntries(sessionTopologyProviders, ctx.principal);
      const providerCount = providers.length;
      if (providerCount === 0) {
        return {
          available: false,
          hasProvider: false,
          providerCount: 0,
          items: new Map(),
        };
      }
      const merged = new Map<string, SessionTopologyInfo>();
      let succeeded = 0;
      for (const { pluginId, provider } of providers) {
        try {
          const supplied = await provider(ctx);
          succeeded += 1;
          if (!supplied) continue;
          for (const [sessionId, info] of supplied.entries()) {
            const sanitized = sanitizeSessionTopologyInfo(info);
            const prev = merged.get(sessionId);
            merged.set(sessionId, prev ? { ...prev, ...sanitized } : sanitized);
          }
        } catch (err) {
          logWarn(
            {
              plugin: pluginId,
              code: err instanceof PierError ? err.code : 'session_topology_provider_failed',
            },
            'pier.plugin.session_topology_failed',
          );
        }
      }
      return {
        available: succeeded > 0,
        hasProvider: true,
        providerCount,
        ...(succeeded < providerCount && { degraded: true }),
        items: merged,
      };
    },
    async readScheduleOverview(
      options?: PluginCapabilityReadOptions,
    ): Promise<ScheduleOverviewResponse> {
      const ctx = resolveContext(options);
      const providers = visibleEntries(scheduleOverviewProviders, ctx.principal);
      const providerCount = providers.length;
      if (providerCount === 0) {
        return {
          available: false,
          hasProvider: false,
          providerCount: 0,
          items: [],
        };
      }
      const byKey = new Map<string, ScheduleOverviewItem>();
      let succeeded = 0;
      for (const { pluginId, provider } of providers) {
        try {
          const supplied = await provider(ctx);
          succeeded += 1;
          if (!supplied) continue;
          for (const raw of supplied) {
            if (byKey.size >= CAPABILITY_LIMITS.maxItems) break;
            const item = sanitizeScheduleOverviewItem(raw);
            if (!item) continue;
            byKey.set(`${pluginId}:${item.id}`, item);
          }
        } catch (err) {
          logWarn(
            {
              plugin: pluginId,
              code: err instanceof PierError ? err.code : 'schedule_overview_provider_failed',
            },
            'pier.plugin.schedule_overview_failed',
          );
        }
      }
      return {
        available: succeeded > 0,
        hasProvider: true,
        providerCount,
        items: [...byKey.values()],
      };
    },
    async readChannelOverview(
      options?: PluginCapabilityReadOptions,
    ): Promise<ChannelOverviewResponse> {
      const ctx = resolveContext(options);
      const providers = visibleEntries(channelOverviewProviders, ctx.principal);
      const providerCount = providers.length;
      if (providerCount === 0) {
        return {
          available: false,
          hasProvider: false,
          providerCount: 0,
          items: [],
        };
      }
      const byKey = new Map<string, ChannelOverviewItem>();
      let succeeded = 0;
      for (const { pluginId, provider } of providers) {
        try {
          const supplied = await provider(ctx);
          succeeded += 1;
          if (!supplied) continue;
          for (const raw of supplied) {
            if (byKey.size >= CAPABILITY_LIMITS.maxItems) break;
            const item = sanitizeChannelOverviewItem(raw);
            if (!item) continue;
            byKey.set(`${pluginId}:${item.id}`, item);
          }
        } catch (err) {
          logWarn(
            {
              plugin: pluginId,
              code: err instanceof PierError ? err.code : 'channel_overview_provider_failed',
            },
            'pier.plugin.channel_overview_failed',
          );
        }
      }
      return {
        available: succeeded > 0,
        hasProvider: true,
        providerCount,
        items: [...byKey.values()],
      };
    },
    async readUsageOverview(options?: PluginCapabilityReadOptions): Promise<UsageOverviewResponse> {
      const ctx = resolveContext(options);
      const providers = visibleEntries(usageOverviewProviders, ctx.principal);
      const providerCount = providers.length;
      if (providerCount === 0) {
        return {
          available: false,
          hasProvider: false,
          providerCount: 0,
        };
      }
      const contributions: UsageOverviewContribution[] = [];
      let succeeded = 0;
      for (const { pluginId, provider } of providers) {
        try {
          const supplied = await provider(ctx);
          succeeded += 1;
          const sanitized = sanitizeUsageOverviewContribution(supplied);
          if (sanitized) contributions.push(sanitized);
        } catch (err) {
          logWarn(
            {
              plugin: pluginId,
              code: err instanceof PierError ? err.code : 'usage_overview_provider_failed',
            },
            'pier.plugin.usage_overview_failed',
          );
        }
      }
      const merged = mergeUsageOverviewContributions(contributions);
      return {
        available: succeeded > 0,
        hasProvider: true,
        providerCount,
        ...(merged.today !== undefined && { today: merged.today }),
        ...(merged.trailing7dTokens !== undefined && {
          trailing7dTokens: merged.trailing7dTokens,
        }),
        ...(merged.byAgent !== undefined && { byAgent: merged.byAgent }),
      };
    },
    async readExtensionSummaries(
      options?: PluginCapabilityReadOptions,
    ): Promise<ExtensionSummaryResponse> {
      const ctx = resolveContext(options);
      const providers = visibleEntries(extensionSummaryProviders, ctx.principal);
      const providerCount = providers.length;
      if (providerCount === 0) {
        return {
          available: false,
          hasProvider: false,
          providerCount: 0,
          items: [],
        };
      }
      const byKey = new Map<string, ExtensionSummaryItem>();
      let succeeded = 0;
      for (const { pluginId, provider } of providers) {
        try {
          const supplied = await provider(ctx);
          succeeded += 1;
          if (!supplied) continue;
          for (const raw of supplied) {
            if (byKey.size >= CAPABILITY_LIMITS.maxItems) break;
            // Authoritatively stamp pluginId from the registered owner to prevent spoofing.
            const item = sanitizeExtensionSummaryItem(raw, pluginId);
            if (!item) continue;
            byKey.set(`${item.pluginId}:${item.id}`, item);
          }
        } catch (err) {
          logWarn(
            {
              plugin: pluginId,
              code: err instanceof PierError ? err.code : 'extension_summary_provider_failed',
            },
            'pier.plugin.extension_summary_failed',
          );
        }
      }
      return {
        available: succeeded > 0,
        hasProvider: true,
        providerCount,
        items: [...byKey.values()],
      };
    },
  };
}
