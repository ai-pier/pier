import type { QuotaOverviewItem } from '@ai-pier/core';
import type { SessionTopologyInfo } from '@ai-pier/core/plugin';

export type WorldTopologyCapabilityStatus = 'active' | 'empty' | 'no_provider';
export type WorldQuotaCapabilityStatus = 'available' | 'no_accounts' | 'no_provider';

export interface WorldCapabilities {
  /** Status of optional session grouping / lead-role topology provider. */
  topologyStatus: WorldTopologyCapabilityStatus;
  hasTopologyGroups: boolean;
  hasLeadRoles: boolean;
  /** Status of optional live quota overview provider. */
  quotaStatus: WorldQuotaCapabilityStatus;
  /** Whether host-level cross-device unified read cursors are active. */
  hasUnifiedReadCursors: boolean;
}

export interface WorldCapabilityItemSummary {
  id: 'topology' | 'quota' | 'read-cursors';
  active: boolean;
  statusTag: string;
  title: string;
  detail: string;
}

export function resolveWorldCapabilities(input: {
  hasTopologyHook: boolean;
  topology: ReadonlyMap<string, SessionTopologyInfo>;
  visibleSessionCount: number;
  hasTopologyGroups: boolean;
  hasLeadRoles: boolean;
  hasQuotaHook: boolean;
  quotaItems: readonly QuotaOverviewItem[] | null;
  hasUnifiedReadCursors: boolean;
}): WorldCapabilities {
  let topologyStatus: WorldTopologyCapabilityStatus;
  if (input.hasTopologyGroups || input.hasLeadRoles) {
    topologyStatus = 'active';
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

  return {
    topologyStatus,
    hasTopologyGroups: input.hasTopologyGroups,
    hasLeadRoles: input.hasLeadRoles,
    quotaStatus,
    hasUnifiedReadCursors: input.hasUnifiedReadCursors,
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
): WorldCapabilityItemSummary[] {
  const topoActive = Boolean(capabilities?.hasLeadRoles || capabilities?.hasTopologyGroups);
  const quotaActive = capabilities?.quotaStatus === 'available';
  const quotaReadyNoAccounts = capabilities?.quotaStatus === 'no_accounts';
  const readActive = Boolean(capabilities?.hasUnifiedReadCursors);

  return [
    {
      id: 'topology',
      active: topoActive,
      statusTag: topoActive ? (isEn ? 'Unlocked' : '已解锁') : isEn ? 'Basic Mode' : '基础模式',
      title: isEn ? 'Matter Grouping & Lead Commanders' : '事项建筑分组 & 主控指挥席',
      detail: topoActive
        ? isEn
          ? 'Session topology provider is active: buildings map to grouped matters and default to Lead-First mode (can be toggled anytime).'
          : '已接入会话拓扑扩展：建筑按真实事项分组并默认开启主控优先视图（随时可切换查看全部工作区）。'
        : isEn
          ? 'No topology provider enabled: automatically switched to workspace directory mode with active session quick-view. Enable a task-grouping extension in Pier Settings to unlock Lead-First mode.'
          : '未启用会话拓扑扩展：已自动切换为工作区目录模式与活跃会话视图；在 Pier 插件开关中启用事项/分组拓扑扩展后将自动解锁主控优先模式。',
    },
    {
      id: 'quota',
      active: quotaActive || quotaReadyNoAccounts,
      statusTag: quotaActive
        ? isEn
          ? 'Live'
          : '实时监控'
        : quotaReadyNoAccounts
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
