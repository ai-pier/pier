import type {
  ChannelOverviewItem,
  EnabledExtensionCapabilityInfo,
  ExtensionSummaryItem,
  ScheduleOverviewItem,
  SessionTopologyDelegationStatus,
  UsageAgentSummary,
  UsageDaySummary,
} from '@ai-pier/core';

export type WorldLandmarkKind = 'schedules' | 'channels' | 'usage';

export interface WorldScheduleProjection {
  available: boolean;
  hasProvider: boolean;
  items: ScheduleOverviewItem[];
  enabledCount: number;
  runningCount: number;
  nextRunAt?: string;
}

export interface WorldChannelProjection {
  available: boolean;
  hasProvider: boolean;
  items: ChannelOverviewItem[];
  connectedCount: number;
  activeRulesCount: number;
  recentInboundCount: number;
}

export interface WorldUsageProjection {
  available: boolean;
  hasProvider: boolean;
  today?: UsageDaySummary;
  trailing7dTokens?: number;
  byAgent: UsageAgentSummary[];
}

export type WorldExtensionIntegrationMode = 'linked' | 'summary_borrowed' | 'coming_soon';

export interface WorldExtensionEntry {
  id: string;
  name: string;
  description?: string;
  providedCapabilities: string[];
  hasWebView?: boolean;
  integrationMode: WorldExtensionIntegrationMode;
  summaryCount: number;
}

export interface WorldCapabilityData {
  schedules: WorldScheduleProjection;
  channels: WorldChannelProjection;
  usage: WorldUsageProjection;
  summaries: ExtensionSummaryItem[];
  extensions: EnabledExtensionCapabilityInfo[];
}

const WORLD_LINKED_CAPABILITIES = new Set<string>([
  'topology',
  'schedules',
  'channels',
  'usage',
  'quota',
]);

export function createEmptyWorldCapabilityData(): WorldCapabilityData {
  return {
    schedules: {
      available: false,
      hasProvider: false,
      items: [],
      enabledCount: 0,
      runningCount: 0,
    },
    channels: {
      available: false,
      hasProvider: false,
      items: [],
      connectedCount: 0,
      activeRulesCount: 0,
      recentInboundCount: 0,
    },
    usage: {
      available: false,
      hasProvider: false,
      byAgent: [],
    },
    summaries: [],
    extensions: [],
  };
}

/**
 * Dynamically classify enabled host extensions without hardcoding any concrete plugin ID.
 * Excludes the world plugin itself via the generic `selfPluginId` parameter.
 */
export function classifyEnabledExtensions(
  extensions: readonly EnabledExtensionCapabilityInfo[],
  summaries: readonly ExtensionSummaryItem[],
  selfPluginId: string,
): WorldExtensionEntry[] {
  const summaryCountByPlugin = new Map<string, number>();
  for (const item of summaries) {
    summaryCountByPlugin.set(item.pluginId, (summaryCountByPlugin.get(item.pluginId) ?? 0) + 1);
  }

  const result: WorldExtensionEntry[] = [];
  for (const ext of extensions) {
    if (ext.id === selfPluginId) continue;
    const summaryCount = summaryCountByPlugin.get(ext.id) ?? 0;
    const hasLinkedCapability = ext.providedCapabilities.some((cap) =>
      WORLD_LINKED_CAPABILITIES.has(cap),
    );
    const hasSummaryCapability = summaryCount > 0 || ext.providedCapabilities.includes('summaries');
    const integrationMode: WorldExtensionIntegrationMode = hasLinkedCapability
      ? 'linked'
      : hasSummaryCapability
        ? 'summary_borrowed'
        : 'coming_soon';

    result.push({
      id: ext.id,
      name: ext.name,
      ...(ext.description && { description: ext.description }),
      providedCapabilities: [...ext.providedCapabilities],
      ...(ext.hasWebView !== undefined && { hasWebView: ext.hasWebView }),
      integrationMode,
      summaryCount,
    });
  }

  const order: Record<WorldExtensionIntegrationMode, number> = {
    linked: 0,
    summary_borrowed: 1,
    coming_soon: 2,
  };
  result.sort((a, b) => {
    const diff = order[a.integrationMode] - order[b.integrationMode];
    return diff !== 0 ? diff : a.name.localeCompare(b.name);
  });
  return result;
}

export function formatCompactTokens(tokens: number): string {
  const safe = Math.max(0, Math.round(tokens));
  if (safe >= 1_000_000_000) return `${(safe / 1_000_000_000).toFixed(1)}B`;
  if (safe >= 1_000_000) return `${(safe / 1_000_000).toFixed(1)}M`;
  if (safe >= 1_000) return `${(safe / 1_000).toFixed(safe >= 10_000 ? 0 : 1)}K`;
  return String(safe);
}

export function formatDelegationStatusLabel(
  status: SessionTopologyDelegationStatus,
  isEn: boolean,
): { label: string; tone: 'working' | 'attention' | 'unread' | 'idle' } {
  switch (status) {
    case 'active':
      return { label: isEn ? 'Delegated' : '委派中', tone: 'working' };
    case 'reviewing':
      return { label: isEn ? 'Reviewing' : '待验收', tone: 'unread' };
    case 'waiting_approval':
      return { label: isEn ? 'Awaiting Approval' : '待审批', tone: 'attention' };
    case 'needs_human':
      return { label: isEn ? 'Needs Decision' : '待拍板', tone: 'attention' };
    case 'completed':
      return { label: isEn ? 'Delivered' : '已交付', tone: 'unread' };
    case 'paused':
      return { label: isEn ? 'Paused' : '已暂停', tone: 'idle' };
  }
}

export function formatRelativeScheduleTime(
  iso: string | undefined,
  nowMs: number,
  isEn: boolean,
): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.round((ts - nowMs) / 1000);
  const absSec = Math.abs(diffSec);
  const future = diffSec >= 0;
  if (absSec < 60) {
    return future ? (isEn ? 'soon' : '即将') : isEn ? 'just now' : '刚刚';
  }
  const mins = Math.round(absSec / 60);
  if (mins < 60) {
    return future
      ? isEn
        ? `in ${mins}m`
        : `${mins}分钟后`
      : isEn
        ? `${mins}m ago`
        : `${mins}分钟前`;
  }
  const hrs = Math.round(mins / 60);
  if (hrs < 48) {
    return future ? (isEn ? `in ${hrs}h` : `${hrs}小时后`) : isEn ? `${hrs}h ago` : `${hrs}小时前`;
  }
  const days = Math.round(hrs / 24);
  return future ? (isEn ? `in ${days}d` : `${days}天后`) : isEn ? `${days}d ago` : `${days}天前`;
}

export function getLandmarkTitle(
  kind: WorldLandmarkKind,
  skin: 'cyber' | 'farm' | 'raft',
  isEn: boolean,
): string {
  if (kind === 'schedules') {
    if (skin === 'cyber') return isEn ? 'Chrono Patrol Tower' : '脉冲巡逻钟楼';
    if (skin === 'farm') return isEn ? 'Village Clock Tower' : '田园钟楼';
    return isEn ? 'Tide Beacon Clock' : '潮汐航标钟';
  }
  if (kind === 'channels') {
    if (skin === 'cyber') return isEn ? 'Signal Relay Post' : '信号中继站';
    if (skin === 'farm') return isEn ? 'Cafe Mail Post' : '咖啡驿站';
    return isEn ? 'Radio Buoy Relay' : '电台浮标站';
  }
  if (skin === 'cyber') return isEn ? 'Output Vault' : '算力产值金库';
  if (skin === 'farm') return isEn ? 'Harvest Granary' : '丰收粮仓';
  return isEn ? 'Freshwater Vault' : '淡水储备舱';
}
