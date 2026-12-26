import type { QuotaOverviewItem } from '@ai-pier/core';
import type { SessionTopologyInfo } from '@ai-pier/core/plugin';
import {
  classifyEnabledExtensions,
  formatCompactTokens,
  type WorldCapabilityData,
} from './world-capability-types.ts';

export type WorldTopologyCapabilityStatus = 'active' | 'empty' | 'no_provider';
export type WorldQuotaCapabilityStatus = 'available' | 'no_accounts' | 'no_provider';
export type WorldProjectionCapabilityStatus = 'active' | 'empty' | 'no_provider';

export interface WorldCapabilities {
  /** Status of optional session grouping / lead-role topology provider. */
  topologyStatus: WorldTopologyCapabilityStatus;
  hasTopologyGroups: boolean;
  hasLeadRoles: boolean;
  /** Status of optional live quota overview provider. */
  quotaStatus: WorldQuotaCapabilityStatus;
  /** Whether host-level cross-device unified read cursors are active. */
  hasUnifiedReadCursors: boolean;
  /** Optional schedule projection capability status (clock tower landmark). */
  schedulesStatus?: WorldProjectionCapabilityStatus;
  /** Optional external channel projection capability status (relay post landmark). */
  channelsStatus?: WorldProjectionCapabilityStatus;
  /** Optional usage/token projection capability status (treasury vault landmark). */
  usageStatus?: WorldProjectionCapabilityStatus;
  /** Optional generic extension summary cards status. */
  summariesStatus?: WorldProjectionCapabilityStatus;
  /** Count of enabled non-world extensions reported by the host. */
  enabledExtensionsCount?: number;
  /** Count of enabled extensions not yet deeply integrated into Pier World gameplay. */
  comingSoonExtensionsCount?: number;
}

export interface WorldCapabilityItemSummary {
  id: 'topology' | 'quota' | 'schedules' | 'channels' | 'usage' | 'read-cursors';
  active: boolean;
  statusTag: string;
  title: string;
  detail: string;
  landmark?: 'schedules' | 'channels' | 'usage';
}

function resolveProjectionStatus(
  hasProvider: boolean,
  hasData: boolean,
): WorldProjectionCapabilityStatus {
  if (!hasProvider) return 'no_provider';
  return hasData ? 'active' : 'empty';
}

export function resolveWorldCapabilities(input: {
  hasTopologyHook: boolean;
  topologyHasProvider?: boolean;
  topology: ReadonlyMap<string, SessionTopologyInfo>;
  visibleSessionCount: number;
  hasTopologyGroups: boolean;
  hasLeadRoles: boolean;
  hasQuotaHook: boolean;
  quotaItems: readonly QuotaOverviewItem[] | null;
  hasUnifiedReadCursors: boolean;
  capabilityData?: WorldCapabilityData;
  selfPluginId?: string;
}): WorldCapabilities {
  let topologyStatus: WorldTopologyCapabilityStatus;
  if (input.hasTopologyGroups || input.hasLeadRoles) {
    topologyStatus = 'active';
  } else if (input.topologyHasProvider === false) {
    topologyStatus = 'no_provider';
  } else if (input.topologyHasProvider === true) {
    topologyStatus = 'empty';
  } else if (
    !input.hasTopologyHook ||
    (input.topology.size === 0 && input.visibleSessionCount > 0)
  ) {
    topologyStatus = 'no_provider';
  } else {
    topologyStatus = 'empty';
  }

  let quotaStatus: WorldQuotaCapabilityStatus;
  if (!input.hasQuotaHook || input.quotaItems === null || input.quotaItems.length === 0) {
    quotaStatus = 'no_provider';
  } else if (
    input.quotaItems.some((item) => item.views.some((view) => view.current?.kind === 'available'))
  ) {
    quotaStatus = 'available';
  } else {
    quotaStatus = 'no_accounts';
  }

  const data = input.capabilityData;
  const schedulesStatus = resolveProjectionStatus(
    Boolean(data?.schedules.hasProvider),
    Boolean(data && data.schedules.items.length > 0),
  );
  const channelsStatus = resolveProjectionStatus(
    Boolean(data?.channels.hasProvider),
    Boolean(data && data.channels.items.length > 0),
  );
  const usageStatus = resolveProjectionStatus(
    Boolean(data?.usage.hasProvider),
    Boolean(data && (data.usage.today || data.usage.byAgent.length > 0)),
  );
  const summariesStatus = resolveProjectionStatus(
    Boolean(data && data.summaries.length > 0),
    Boolean(data && data.summaries.length > 0),
  );

  const classified = data
    ? classifyEnabledExtensions(data.extensions, data.summaries, input.selfPluginId ?? 'world')
    : [];
  const comingSoonExtensionsCount = classified.filter(
    (entry) => entry.integrationMode === 'coming_soon',
  ).length;

  return {
    topologyStatus,
    hasTopologyGroups: input.hasTopologyGroups,
    hasLeadRoles: input.hasLeadRoles,
    quotaStatus,
    hasUnifiedReadCursors: input.hasUnifiedReadCursors,
    schedulesStatus,
    channelsStatus,
    usageStatus,
    summariesStatus,
    enabledExtensionsCount: classified.length,
    comingSoonExtensionsCount,
  };
}

export function describeTopologyFallbackNotice(
  capabilities: WorldCapabilities | undefined,
  isEn: boolean,
): string | null {
  if (!capabilities || capabilities.hasLeadRoles) return null;
  if (capabilities.topologyStatus === 'no_provider') {
    return isEn
      ? 'Basic workspace mode: no grouping/lead topology extension detected. Showing active sessions by folder; enable a task-grouping extension to unlock Lead Commanders & matter buildings.'
      : '工作区基础模式：未检测到分组/主控拓扑扩展，已自动按目录展示活跃会话；启用事项协作类扩展后可解锁「主控指挥席」与「事项建筑演化」。';
  }
  return isEn
    ? 'No lead sessions assigned yet. Showing active workspace sessions in quick dock.'
    : '当前尚无已归组的主控会话，快捷栏已自动展示活跃工作区会话。';
}

export function describeQuotaEmptyNotice(
  capabilities: WorldCapabilities | undefined,
  isEn: boolean,
): { title: string; detail: string; degraded: boolean } {
  if (!capabilities || capabilities.quotaStatus === 'no_provider') {
    return {
      degraded: true,
      title: isEn ? 'Live quota provider not enabled' : '未启用实时额度监控扩展',
      detail: isEn
        ? 'No quota overview provider extension is active on this host, so live remaining-percentage bars are paused. Cooldown countdowns from rate-limit failures still work normally.'
        : '当前未检测到额度统计提供方扩展，暂无法展示各账号实时剩余百分比；但会话触发限流/耗尽后的反应堆冷却（CD）倒计时仍正常生效。启用额度类扩展后即可解锁实时余量监控。',
    };
  }
  return {
    degraded: false,
    title: isEn ? 'No queryable quota windows yet' : '暂无可实时查询额度的通道',
    detail: isEn
      ? 'Quota monitoring is active, but none of the connected runtimes or providers currently expose queryable quota windows. Cooldown countdowns still update in real time.'
      : '额度监控已启用，但当前在线设备暂未发现支持实时查询剩余额度的 Runtime / Provider 账号窗口；限流冷却倒计时仍实时生效。',
  };
}

export function summarizeCapabilityCards(
  capabilities: WorldCapabilities | undefined,
  isEn: boolean,
  capabilityData?: WorldCapabilityData,
): WorldCapabilityItemSummary[] {
  const topoActive = Boolean(capabilities?.hasLeadRoles || capabilities?.hasTopologyGroups);
  const topoStandby = capabilities?.topologyStatus === 'empty';
  const quotaActive = capabilities?.quotaStatus === 'available';
  const quotaStandby = capabilities?.quotaStatus === 'no_accounts';
  const schedProvider = Boolean(
    capabilityData?.schedules.hasProvider ||
    (capabilities?.schedulesStatus && capabilities.schedulesStatus !== 'no_provider'),
  );
  const chanProvider = Boolean(
    capabilityData?.channels.hasProvider ||
    (capabilities?.channelsStatus && capabilities.channelsStatus !== 'no_provider'),
  );
  const usageProvider = Boolean(
    capabilityData?.usage.hasProvider ||
    (capabilities?.usageStatus && capabilities.usageStatus !== 'no_provider'),
  );
  const readActive = Boolean(capabilities?.hasUnifiedReadCursors);

  const schedCount = capabilityData?.schedules.enabledCount ?? 0;
  const chanConnected = capabilityData?.channels.connectedCount ?? 0;
  const todayTokens = capabilityData?.usage.today?.totalTokens ?? 0;

  return [
    {
      id: 'topology',
      active: topoActive || topoStandby,
      statusTag: topoActive
        ? isEn
          ? 'Unlocked'
          : '已解锁'
        : topoStandby
          ? isEn
            ? 'Standby'
            : '待归组'
          : isEn
            ? 'Basic Mode'
            : '基础模式',
      title: isEn ? 'Matter Grouping & Lead Commanders' : '事项建筑分组 & 主控指挥席',
      detail: topoActive
        ? isEn
          ? 'Session topology provider is active: buildings map to grouped matters with Lead-First mode, delegation arcs, and goal summaries.'
          : '已接入会话拓扑扩展：建筑按真实事项分组并解锁主控优先模式、派遣补给连线与任务目标摘要。'
        : topoStandby
          ? isEn
            ? 'Topology provider is enabled with no grouped sessions yet. Group any sessions to evolve buildings into Lead command hubs.'
            : '拓扑扩展已启用，当前暂无已归组会话；归组后自动解锁主控优先与派遣连线玩法。'
          : isEn
            ? 'No topology provider enabled: automatically running in workspace village mode. Enable a task-grouping extension in Plugins to unlock Lead-First gameplay.'
            : '未启用会话拓扑扩展：已自动切换为工作区村落基础玩法；在插件管理中启用协作分组扩展后即自动解锁主控玩法。',
    },
    {
      id: 'quota',
      active: quotaActive || quotaStandby,
      statusTag: quotaActive
        ? isEn
          ? 'Live'
          : '实时监控'
        : quotaStandby
          ? isEn
            ? 'Standby'
            : '待机'
          : isEn
            ? 'Not Enabled'
            : '未启用',
      title: isEn ? 'Live Quota Bars & Reactor Alerts' : '实时额度余量 & 能源反应堆预警',
      detail: quotaActive
        ? isEn
          ? 'Live quota overview provider is supplying remaining percentages and reset countdowns.'
          : '已接入实时额度提供方，顶部胶囊与能源舱实时显示各账号余量与重置倒计时。'
        : describeQuotaEmptyNotice(capabilities, isEn).detail,
    },
    {
      id: 'schedules',
      active: schedProvider,
      landmark: schedProvider ? 'schedules' : undefined,
      statusTag: schedProvider
        ? isEn
          ? `${schedCount} Active`
          : `${schedCount} 项巡逻`
        : isEn
          ? 'Hidden'
          : '未启用',
      title: isEn ? 'Clock Tower · Scheduled Patrols' : '巡逻钟楼 · 定时任务联动',
      detail: schedProvider
        ? isEn
          ? `Schedule projection active (${capabilityData?.schedules.items.length ?? 0} total jobs). Click the Clock Tower landmark on the map to inspect next runs and jump to target sessions.`
          : `已解锁钟楼地标（共 ${capabilityData?.schedules.items.length ?? 0} 条定时任务）。点击地图钟楼可查看下次触发倒计时并直达目标会话。`
        : isEn
          ? 'No schedule extension active: Clock Tower landmark stays hidden to keep your map clean. Enable a scheduling extension to unlock automated patrol beacons.'
          : '未启用定时任务扩展：地图自动隐藏钟楼地标保持极简清爽；启用定时任务类扩展后即自动解锁巡逻钟楼地标。',
    },
    {
      id: 'channels',
      active: chanProvider,
      landmark: chanProvider ? 'channels' : undefined,
      statusTag: chanProvider
        ? isEn
          ? `${chanConnected} Online`
          : `${chanConnected} 通道在线`
        : isEn
          ? 'Hidden'
          : '未启用',
      title: isEn ? 'Signal Relay · External Channels' : '信号驿站 · 外部消息通道',
      detail: chanProvider
        ? isEn
          ? `Channel projection active (${chanConnected} connected). Click the Signal Relay landmark to monitor channel bridges and rule counts.`
          : `已解锁驿站信号塔地标（${chanConnected} 个在线通道）。点击地标可查看桥接状态、规则数与近期动态。`
        : isEn
          ? 'No external channel extension active: Signal Relay landmark stays hidden. Enable a messaging bridge extension to unlock messenger relays.'
          : '未启用外部消息桥接扩展：地图自动隐藏驿站地标；启用消息通道类扩展后即自动解锁传令驿站地标。',
    },
    {
      id: 'usage',
      active: usageProvider,
      landmark: usageProvider ? 'usage' : undefined,
      statusTag: usageProvider
        ? isEn
          ? `${formatCompactTokens(todayTokens)} Today`
          : `今日 ${formatCompactTokens(todayTokens)}`
        : isEn
          ? 'Hidden'
          : '未启用',
      title: isEn ? 'Output Vault · Token Economy' : '产值金库 · 消耗与产出联动',
      detail: usageProvider
        ? isEn
          ? 'Usage projection active: click the Output Vault landmark for live token breakdown and automatic Daily Poster integration.'
          : '已解锁产值金库地标：点击地标可查看今日/7日 Token 消耗与各 Agent 排行，并自动同步至今日战报。'
        : isEn
          ? 'No usage analytics extension active: Output Vault landmark stays hidden. Enable a usage extension to unlock live economy vaults.'
          : '未启用用量统计扩展：地图自动隐藏产值金库地标；启用用量统计类扩展后即自动解锁实时产值金库。',
    },
    {
      id: 'read-cursors',
      active: readActive,
      statusTag: readActive ? (isEn ? 'Synced' : '跨端同步') : isEn ? 'Local Only' : '本地记录',
      title: isEn ? 'Cross-Device Unread Badges' : '跨端「好了未读」同步',
      detail: readActive
        ? isEn
          ? 'Connected to host unified read cursors: reading a session in any tab or device clears unread badges everywhere.'
          : '已接入宿主统一已读游标：在任意终端或主工作台查看会话后，世界里的「好了未读」徽章自动同步消除。'
        : isEn
          ? 'Using local plugin SQLite read tracking; upgrade host runtime to enable cross-device read sync.'
          : '当前使用插件本地已读记录，升级宿主底座后可开启多端实时已读同步。',
    },
  ];
}
