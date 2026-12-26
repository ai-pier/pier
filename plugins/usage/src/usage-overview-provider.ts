import type { UsageOverviewContribution } from '@ai-pier/core';
import type { PierPluginServerHost, PluginUsageOverviewProvider } from '@ai-pier/core/plugin';
import type { UsageCollector } from './collector.ts';
import type { UsageStoreLike } from './store-types.ts';

/**
 * Projects read-only today/7d/byAgent token usage summaries onto the Core capability
 * layer by reusing the already-open shared UsageStore and UsageCollector instances
 * (zero extra DB handles, zero full-disk rescans, strict principal/admin isolation).
 */
export function createUsageOverviewProvider(
  host: PierPluginServerHost,
  store: UsageStoreLike,
  collector: UsageCollector,
): PluginUsageOverviewProvider {
  return async (ctx): Promise<UsageOverviewContribution | undefined> => {
    const principal =
      ctx.principal ??
      (ctx.request !== undefined ? host.getRequestPrincipal(ctx.request) : undefined);
    if (ctx.request !== undefined && !principal) {
      return undefined;
    }

    let visibleSessionIds: string[] | undefined;
    if (principal && principal.role !== 'admin') {
      if (ctx.request === undefined) {
        // Fail closed when user-scoped visibility cannot be evaluated without a request.
        return undefined;
      }
      const allowed = await host.authorizeResource(ctx.request, 'read', {
        type: 'usage-report',
        id: principal.id,
        ownerId: principal.id,
      });
      if (!allowed) return undefined;
      const listed = await host.listSessionsForRequest(ctx.request);
      visibleSessionIds = listed.sessions.map((session) => session.id);
    }

    const providersById = collector.getProvidersMap();
    const [todaySummary, sevenDaySummary] = await Promise.all([
      store.querySummary(
        { range: 'today', groupBy: 'runtime', includeSubagents: true },
        { visibleSessionIds, providersById },
      ),
      store.querySummary(
        { range: '7d', groupBy: 'runtime', limit: 1, includeSubagents: true },
        { visibleSessionIds, providersById },
      ),
    ]);

    return {
      today: {
        totalTokens: todaySummary.totals.totalTokens,
        inputTokens: todaySummary.totals.inputTokens,
        outputTokens: todaySummary.totals.outputTokens,
        activeSessions: todaySummary.totals.sessionCount,
        completedTurns: todaySummary.totals.callCount,
      },
      trailing7dTokens: sevenDaySummary.totals.totalTokens,
      byAgent: todaySummary.groups.map((group) => ({
        agent: group.key,
        totalTokens: group.metrics.totalTokens,
        turns: group.metrics.callCount,
      })),
    };
  };
}
