import type { WorldCapabilities } from '../capabilities.ts';
import type { WorldQuickDrawerTab, WorldScopeMode } from '../inspector-helpers.ts';
import type { WorldLevelInfo, WorldSkin, WorldSnapshot } from '../model.ts';
import { formatQuotaPercent, type WorldQuotaViewModel } from '../quota-view-model.ts';
import {
  formatCompactTokens,
  getLandmarkTitle,
  type WorldCapabilityData,
  type WorldLandmarkKind,
} from '../world-capability-types.ts';

export type WorldScope = WorldScopeMode;

interface WorldHudProps {
  levelInfo?: WorldLevelInfo;
  totals?: WorldSnapshot['totals'];
  capabilities?: WorldCapabilities;
  capabilityData?: WorldCapabilityData;
  quotaModel?: WorldQuotaViewModel;
  activeSkin: WorldSkin;
  isEn: boolean;
  scope: WorldScope;
  hasLeadRoles: boolean;
  visibleBuildingCount: number;
  totalBuildingCount: number;
  readyDrawerTab: WorldQuickDrawerTab | null;
  quotaOpen: boolean;
  menuOpen: boolean;
  editMode: boolean;
  powerSave: boolean;
  soundEnabled: boolean;
  onToggleSkin(skin: WorldSkin): void;
  onOpenReadyDrawer(tab: WorldQuickDrawerTab): void;
  onOpenLandmark?(kind: WorldLandmarkKind): void;
  onToggleQuota(): void;
  onToggleScope(): void;
  onToggleMenu(): void;
  onOpenCodex(): void;
  onOpenCapabilities(): void;
  onOpenPlugins?(): void;
  onOpenReport(): void;
  onToggleEdit(): void;
  onTogglePowerSave(): void;
  onToggleSound(): void;
  onRefresh(): void;
}

export function WorldHud({
  levelInfo,
  totals,
  capabilities,
  capabilityData,
  quotaModel,
  activeSkin,
  isEn,
  scope,
  hasLeadRoles,
  visibleBuildingCount,
  totalBuildingCount,
  readyDrawerTab,
  quotaOpen,
  menuOpen,
  editMode,
  powerSave,
  soundEnabled,
  onToggleSkin,
  onOpenReadyDrawer,
  onOpenLandmark,
  onToggleQuota,
  onToggleScope,
  onToggleMenu,
  onOpenCodex,
  onOpenCapabilities,
  onOpenPlugins,
  onOpenReport,
  onToggleEdit,
  onTogglePowerSave,
  onToggleSound,
  onRefresh,
}: WorldHudProps) {
  const hudChips = quotaModel?.hudChips ?? [];
  const quotaDegraded =
    capabilities?.quotaStatus === 'no_provider' &&
    hudChips.length === 0 &&
    (totals?.cooldownReactors ?? 0) === 0;
  const quotaTone =
    (totals?.cooldownReactors ?? 0) > 0 || quotaModel?.overallTone === 'cooldown'
      ? 'cooldown'
      : quotaModel?.overallTone === 'danger'
        ? 'danger'
        : undefined;
  const quotaTooltip = quotaDegraded
    ? isEn
      ? 'Live quota extension not enabled (click for details)'
      : '未启用实时额度扩展（点击查看说明）'
    : hudChips.length > 0
      ? hudChips.map((chip) => chip.tooltip).join('\n')
      : isEn
        ? 'Live quota & cooldown monitor'
        : '实时额度与冷却监控';
  const visibleChips = hudChips.slice(0, 2);
  const extraChipCount = Math.max(0, hudChips.length - visibleChips.length);
  const degradedCount =
    (capabilities && !capabilities.hasLeadRoles && capabilities.topologyStatus === 'no_provider'
      ? 1
      : 0) + (capabilities?.quotaStatus === 'no_provider' ? 1 : 0);
  const leadCount = totals?.leadCount ?? 0;
  const workingLeads = totals?.workingLeads ?? 0;

  return (
    <header className="pw-hud" data-testid="world-hud">
      <div className="pw-hud-left">
        <span className="pw-lv-badge" data-testid="world-level-badge">
          Lv.{levelInfo?.level ?? 1}
        </span>
        <div
          className="pw-xp-track"
          title={`XP ${levelInfo?.currentLevelXp ?? 0}/${levelInfo?.nextLevelXp ?? 120}`}
        >
          <div
            className="pw-xp-fill"
            style={{ width: `${Math.round((levelInfo?.progress ?? 0) * 100)}%` }}
          />
          <span className="pw-xp-text">
            {levelInfo?.currentLevelXp ?? 0}/{levelInfo?.nextLevelXp ?? 120}
          </span>
        </div>

        <div
          className="pw-skin-switch"
          role="group"
          aria-label={isEn ? 'World skin' : '切换世界皮肤'}
        >
          <button
            type="button"
            className="pw-skin-btn"
            data-testid="world-skin-cyber"
            data-active={activeSkin === 'cyber' ? 'true' : undefined}
            onClick={() => onToggleSkin('cyber')}
          >
            {isEn ? 'Cyber' : '赛博'}
          </button>
          <button
            type="button"
            className="pw-skin-btn"
            data-testid="world-skin-farm"
            data-active={activeSkin === 'farm' ? 'true' : undefined}
            onClick={() => onToggleSkin('farm')}
          >
            {isEn ? 'Cafe' : '田园'}
          </button>
          <button
            type="button"
            className="pw-skin-btn"
            data-testid="world-skin-raft"
            data-active={activeSkin === 'raft' ? 'true' : undefined}
            onClick={() => onToggleSkin('raft')}
          >
            {isEn ? 'Raft' : '滤水'}
          </button>
        </div>
      </div>

      <div className="pw-hud-right">
        <div className="pw-stat-strip">
          {hasLeadRoles ? (
            <button
              type="button"
              className="pw-stat-chip pw-stat-leads"
              data-testid="world-leads-toggle"
              data-active={readyDrawerTab === 'leads' ? 'true' : undefined}
              onClick={() => onOpenReadyDrawer('leads')}
              title={
                isEn
                  ? `${leadCount} Lead coordinators (${workingLeads} working) — click to chat or locate`
                  : `${leadCount} 个主控（${workingLeads} 个干活中）— 点击直达对话或地图定位`
              }
            >
              {workingLeads > 0 ? <span className="pw-dot pw-dot-active" /> : null}
              <span>★</span>
              <strong>
                {isEn ? 'Leads' : '主控'} {leadCount}
              </strong>
            </button>
          ) : (
            <button
              type="button"
              className="pw-stat-chip pw-stat-quota"
              data-testid="world-active-toggle"
              data-active={readyDrawerTab === 'active' ? 'true' : undefined}
              onClick={() => onOpenReadyDrawer('active')}
              title={isEn ? 'View active workspace sessions' : '查看活跃工作区会话'}
            >
              <span className="pw-dot pw-dot-active" />
              <strong>{totals?.activeWorkers ?? 0}</strong>
            </button>
          )}

          <button
            type="button"
            className={
              (totals?.unreadLeads ?? 0) > 0
                ? 'pw-stat-chip pw-stat-unread'
                : 'pw-stat-chip pw-stat-quota'
            }
            data-testid="world-unread-jump"
            data-active={readyDrawerTab === 'ready' ? 'true' : undefined}
            onClick={() => onOpenReadyDrawer('ready')}
            title={isEn ? 'View all finished & ready sessions' : '查看所有好了的会话'}
          >
            <strong>
              {(totals?.unreadLeads ?? 0) > 0
                ? `✓ ${totals?.unreadLeads} ${isEn ? 'Ready' : '好了'}`
                : isEn
                  ? '✓ Ready'
                  : '✓ 好了'}
            </strong>
          </button>

          {(totals?.attentionCount ?? 0) > 0 ? (
            <button
              type="button"
              className="pw-stat-chip pw-stat-alert"
              data-testid="world-attention-jump"
              data-active={readyDrawerTab === 'attention' ? 'true' : undefined}
              onClick={() => onOpenReadyDrawer('attention')}
              title={isEn ? 'View all sessions needing your decision' : '查看所有待拍板会话'}
            >
              <span className="pw-dot pw-dot-warn" />
              <strong>! {totals?.attentionCount}</strong>
            </button>
          ) : null}

          <button
            type="button"
            className="pw-stat-chip pw-stat-quota"
            data-testid="world-quota-toggle"
            data-active={quotaOpen ? 'true' : undefined}
            data-degraded={quotaDegraded ? 'true' : undefined}
            data-tone={quotaTone}
            title={quotaTooltip}
            onClick={onToggleQuota}
          >
            <span>⚡</span>
            {visibleChips.length > 0 ? (
              <span className="pw-quota-chip-list">
                {visibleChips.map((chip) => (
                  <span
                    key={chip.runtimeKey}
                    className="pw-quota-rt-chip"
                    data-runtime={chip.runtimeKey}
                    data-tone={chip.tone}
                  >
                    <span className="pw-quota-rt-dot" style={{ background: chip.accentColor }} />
                    <span className="pw-quota-rt-name">{chip.title}</span>
                    <strong className="pw-quota-rt-val">
                      {chip.exhausted
                        ? 'CD'
                        : chip.percent !== undefined
                          ? `${chip.isWeekly && visibleChips.length === 1 ? (isEn ? 'W ' : '周') : ''}${formatQuotaPercent(chip.percent)}`
                          : '--'}
                    </strong>
                    {visibleChips.length === 1 && chip.secondaryHint ? (
                      <span className="pw-quota-rt-secondary" data-tone={chip.secondaryHint.tone}>
                        {chip.secondaryHint.shortLabel}{' '}
                        {formatQuotaPercent(chip.secondaryHint.percent)}
                      </span>
                    ) : null}
                  </span>
                ))}
                {extraChipCount > 0 ? (
                  <span className="pw-quota-rt-extra">+{extraChipCount}</span>
                ) : null}
              </span>
            ) : (
              <span>{isEn ? 'Quota' : '额度'}</span>
            )}
          </button>

          <button
            type="button"
            className="pw-tool-btn"
            data-testid="world-scope-toggle"
            data-active={scope !== 'all' ? 'true' : undefined}
            onClick={onToggleScope}
            title={
              hasLeadRoles
                ? isEn
                  ? 'Toggle Lead-focused view vs all workspaces'
                  : '切换主控聚焦视图 / 全部工作区'
                : isEn
                  ? 'Toggle active focus vs all buildings'
                  : '切换活跃聚焦 / 全部工坊'
            }
          >
            {scope === 'leads'
              ? isEn
                ? `Leads (${visibleBuildingCount})`
                : `仅主控 (${visibleBuildingCount})`
              : scope === 'active'
                ? isEn
                  ? `Active (${visibleBuildingCount})`
                  : `活跃 (${visibleBuildingCount})`
                : isEn
                  ? `All (${totalBuildingCount})`
                  : `全部 (${totalBuildingCount})`}
          </button>

          <button
            type="button"
            className="pw-tool-btn pw-desktop-only"
            data-testid="world-open-codex"
            onClick={onOpenCodex}
            title={isEn ? 'Crew Codex (Runtime × Model)' : '角色图鉴（Runtime × 模型形象）'}
          >
            {isEn ? 'Codex' : '图鉴'}
          </button>
        </div>

        <div className="pw-menu-wrap">
          <button
            type="button"
            className="pw-tool-btn"
            data-testid="world-more-menu"
            data-active={menuOpen || editMode ? 'true' : undefined}
            onClick={onToggleMenu}
            aria-label={isEn ? 'World tools' : '更多工具'}
          >
            ⋯
          </button>
          {menuOpen ? (
            <div className="pw-popover-menu" data-testid="world-tools-popover">
              <button type="button" className="pw-menu-item" onClick={onOpenCodex}>
                {isEn ? 'Crew Codex (Runtime × Model)' : '角色图鉴（Runtime × 模型）'}
              </button>
              {hasLeadRoles ? (
                <button
                  type="button"
                  className="pw-menu-item"
                  data-testid="world-menu-leads-mode"
                  onClick={onToggleScope}
                >
                  {scope === 'leads'
                    ? isEn
                      ? '✓ Lead-First Map (Leads Only)'
                      : '✓ 主控优先地图（仅看主控）'
                    : isEn
                      ? 'Lead-First Map (Leads Only)'
                      : '开启主控优先地图（仅看主控）'}
                </button>
              ) : null}
              <button
                type="button"
                className="pw-menu-item"
                data-testid="world-open-capabilities"
                onClick={onOpenCapabilities}
              >
                {isEn
                  ? `Extensions & Capabilities${degradedCount > 0 ? ` (${degradedCount} basic)` : ''}`
                  : `扩展能力状态${degradedCount > 0 ? `（${degradedCount} 项基础模式）` : ''}`}
              </button>
              {capabilityData?.schedules.hasProvider && onOpenLandmark ? (
                <button
                  type="button"
                  className="pw-menu-item"
                  data-testid="world-menu-landmark-schedules"
                  onClick={() => onOpenLandmark('schedules')}
                >
                  ◷ {getLandmarkTitle('schedules', activeSkin, isEn)} (
                  {capabilityData.schedules.enabledCount})
                </button>
              ) : null}
              {capabilityData?.channels.hasProvider && onOpenLandmark ? (
                <button
                  type="button"
                  className="pw-menu-item"
                  data-testid="world-menu-landmark-channels"
                  onClick={() => onOpenLandmark('channels')}
                >
                  ◈ {getLandmarkTitle('channels', activeSkin, isEn)} (
                  {capabilityData.channels.connectedCount})
                </button>
              ) : null}
              {capabilityData?.usage.hasProvider && onOpenLandmark ? (
                <button
                  type="button"
                  className="pw-menu-item"
                  data-testid="world-menu-landmark-usage"
                  onClick={() => onOpenLandmark('usage')}
                >
                  ◆ {getLandmarkTitle('usage', activeSkin, isEn)} (
                  {formatCompactTokens(capabilityData.usage.today?.totalTokens ?? 0)})
                </button>
              ) : null}
              {onOpenPlugins ? (
                <button
                  type="button"
                  className="pw-menu-item"
                  data-testid="world-menu-open-plugins"
                  onClick={onOpenPlugins}
                >
                  {isEn ? 'Manage Plugins →' : '管理扩展开关 →'}
                </button>
              ) : null}
              <button
                type="button"
                className="pw-menu-item"
                data-testid="world-open-report"
                onClick={onOpenReport}
              >
                {isEn ? 'Daily Poster & Badges' : '今日战报 & 成就'}
              </button>
              <button
                type="button"
                className="pw-menu-item"
                data-testid="world-toggle-edit"
                onClick={onToggleEdit}
              >
                {editMode
                  ? isEn
                    ? '✓ Finish Layout Edit'
                    : '✓ 完成建筑摆放'
                  : isEn
                    ? 'Arrange Buildings'
                    : '拖拽摆放建筑'}
              </button>
              <button
                type="button"
                className="pw-menu-item"
                data-testid="world-toggle-sound"
                onClick={onToggleSound}
              >
                {soundEnabled
                  ? isEn
                    ? '✓ Pixel Sound FX (On)'
                    : '✓ 像素轻音效（已开启）'
                  : isEn
                    ? 'Pixel Sound FX (Muted)'
                    : '像素轻音效（默认静音）'}
              </button>
              <button
                type="button"
                className="pw-menu-item"
                data-testid="world-toggle-eco"
                onClick={onTogglePowerSave}
              >
                {powerSave
                  ? isEn
                    ? '✓ Eco Mode (15fps)'
                    : '✓ 省电模式 (15fps)'
                  : isEn
                    ? 'Eco Mode (15fps)'
                    : '开启省电模式 (15fps)'}
              </button>
              <button type="button" className="pw-menu-item" onClick={onRefresh}>
                {isEn ? 'Refresh World' : '立即刷新数据'}
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </header>
  );
}
