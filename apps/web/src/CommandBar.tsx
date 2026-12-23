import { useMemo } from 'react';
import type { Session } from '@ai-pier/core';
import type { PierRegisteredCommand } from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import { BrandMark } from './AgentLogo.tsx';
import { useAutoUpdateStatus } from './AutoUpdateSettings.tsx';
import { CommandPalette, usePaletteCommands, type WorkspacePalette } from './CommandPalette.tsx';
import { useLocale } from './i18n.tsx';
import { hasIconName, Icon } from './Icon.tsx';
import { usePlugins } from './plugin-host.ts';
import { isAttentionSession, isRunningSession, type ThemeMode } from './orchestration.ts';
import { usePwaInstall } from './pwa-install.ts';
import { RailMoreViewsMenu, RailMoreViewsTrigger } from './RailMoreViewsMenu.tsx';
import { useRailMoreViewsMenu } from './useRailMoreViewsMenu.ts';
import { localizedText, useWorkspaceViewPartition } from './useWorkspaceViewPartition.ts';

export function CommandBar({
  api,
  isAdmin = true,
  palette,
  view,
  onChangeView,
  sessions,
  dismissals,
  demo,
  theme,
  onToggleTheme,
  onOpenDevices,
  onOpenProviders,
}: {
  api?: Pick<PierClient, 'requestJson'>;
  isAdmin?: boolean;
  palette: WorkspacePalette;
  view: string;
  onChangeView(view: string): void;
  sessions: readonly Session[];
  dismissals?: Readonly<Record<string, string>>;
  demo?: boolean;
  theme: ThemeMode;
  onToggleTheme(): void;
  onOpenDevices(): void;
  onOpenProviders(): void;
}) {
  const { isEn } = useLocale();
  const plugins = usePlugins();
  const partition = useMemo(() => plugins.partition(sessions), [plugins, sessions]);
  const hasAttention = sessions.some(
    (s) => isAttentionSession(s, dismissals) || partition.attention.has(s.id),
  );
  const hasRunning = sessions.some(isRunningSession);
  const { primaryPluginViews, secondaryPluginViews, isSecondaryViewActive } =
    useWorkspaceViewPartition(view);
  const more = useRailMoreViewsMenu(secondaryPluginViews.length);
  const pwa = usePwaInstall({ disabled: demo });
  const basePaletteCommands = usePaletteCommands(secondaryPluginViews, onChangeView);
  const { status: pwaStatus, install: installPwa } = pwa;
  const paletteCommands = useMemo<readonly PierRegisteredCommand[]>(() => {
    if (pwaStatus !== 'prompt-ready') return basePaletteCommands;
    return [
      ...basePaletteCommands,
      {
        id: 'install-pwa',
        key: 'host:install-pwa',
        pluginId: 'host',
        title: isEn ? 'Install desktop app' : '安装桌面应用',
        subtitle: isEn
          ? 'Open AI Pier as a standalone desktop window'
          : '将 AI Pier 安装为独立桌面应用窗口',
        group: isEn ? 'App' : '应用',
        run: () => {
          void installPwa();
        },
      },
    ];
  }, [basePaletteCommands, installPwa, isEn, pwaStatus]);
  const autoUpdateQuery = useAutoUpdateStatus(api, !demo && Boolean(api) && isAdmin);
  const hasPendingUpdate = Boolean(autoUpdateQuery.data?.hasUpdate);
  const settingsLabel = isEn ? 'Settings' : '设置';
  const settingsTitle = hasPendingUpdate
    ? isEn
      ? 'Settings (update available)'
      : '设置（有可用更新）'
    : settingsLabel;

  return (
    <nav className="nav-rail" aria-label={isEn ? 'Primary navigation' : '主导航'}>
      <div
        className="nav-rail-brand"
        title={demo ? (isEn ? 'AI Pier Showcase' : 'AI Pier 能力样板间') : 'AI Pier'}
      >
        <BrandMark size={28} />
      </div>

      <div
        className="nav-rail-group"
        role="tablist"
        aria-label={isEn ? 'Workspace views' : '工作台视图'}
      >
        <button
          type="button"
          role="tab"
          className="rail-btn"
          aria-selected={view === 'console'}
          aria-label={isEn ? 'Session Console' : '会话工作台'}
          title={isEn ? `Session Console (${sessions.length})` : `会话工作台（${sessions.length}）`}
          onClick={() => onChangeView('console')}
        >
          <Icon name="terminal" size={16} />
          <span className="rail-label">{isEn ? 'Console' : '会话'}</span>
          {(hasAttention || hasRunning) && (
            <span className={'rail-btn-dot' + (!hasAttention && hasRunning ? ' is-live' : '')} />
          )}
        </button>

        {primaryPluginViews.map((entry) => {
          const title = localizedText(entry.view.title, isEn);
          const desc = entry.view.description ? localizedText(entry.view.description, isEn) : title;
          const iconName = hasIconName(entry.view.icon) ? entry.view.icon : 'layers';
          const badgeCount = entry.view.getBadgeCount?.() ?? 0;
          return (
            <button
              key={entry.key}
              type="button"
              role="tab"
              className="rail-btn"
              aria-selected={view === entry.key}
              aria-label={desc}
              title={desc}
              data-plugin={entry.pluginId}
              data-workspace-view-tab={entry.view.id}
              onClick={() => onChangeView(entry.key)}
            >
              <Icon name={iconName} size={16} />
              <span className="rail-label">{title}</span>
              {badgeCount > 0 && (
                <span
                  className="rail-btn-badge"
                  data-testid={`rail-view-badge-${entry.view.id}`}
                  aria-label={isEn ? `${badgeCount} pending` : `${badgeCount} 条待处理`}
                >
                  {badgeCount > 99 ? '99+' : badgeCount}
                </span>
              )}
            </button>
          );
        })}

        {plugins.api && (
          <button
            type="button"
            role="tab"
            className="rail-btn"
            aria-selected={view === 'plugins'}
            aria-label={isEn ? 'Plugins' : '插件管理'}
            title={isEn ? 'Manage plugins' : '插件管理'}
            onClick={() => onChangeView('plugins')}
          >
            <Icon name="plugins" size={16} />
            <span className="rail-label">{isEn ? 'Plugins' : '插件'}</span>
          </button>
        )}
      </div>

      <div className="nav-rail-spacer" />

      <CommandPalette
        ref={palette.register}
        commands={paletteCommands}
        onBeforeOpen={() => more.setOpen(false)}
      />

      <div className="nav-rail-group nav-rail-utilities">
        {palette.open && (
          <button
            type="button"
            className="rail-btn"
            onClick={palette.open}
            aria-label={isEn ? 'Command Palette' : '命令面板'}
            aria-haspopup="dialog"
            title={isEn ? 'Commands (⌘K / Mod+Shift+P)' : '命令面板（⌘K / Mod+Shift+P）'}
            data-testid="command-palette-trigger"
          >
            <Icon name="search" size={16} />
            <span className="rail-label">{isEn ? 'Cmds' : '命令'}</span>
          </button>
        )}
        <button
          type="button"
          className="rail-btn"
          onClick={onOpenProviders}
          aria-label={isEn ? 'Model Providers' : '模型通道'}
          title={isEn ? 'Manage native & proxy API gateways' : '管理原生与代理 API 网关通道'}
          data-testid="nav-providers-btn"
        >
          <Icon name="gateway" size={16} />
          <span className="rail-label">{isEn ? 'Gateways' : '通道'}</span>
        </button>

        <button
          type="button"
          className="rail-btn"
          onClick={onOpenDevices}
          aria-label={isEn ? 'Devices' : '设备'}
          title={isEn ? 'Devices & workspace pairing' : '设备与工作区配对'}
        >
          <Icon name="device" size={16} />
          <span className="rail-label">{isEn ? 'Devices' : '设备'}</span>
        </button>

        {pwa.status === 'prompt-ready' && (
          <button
            type="button"
            className="rail-btn"
            disabled={pwa.prompting}
            onClick={() => void pwa.install()}
            aria-label={isEn ? 'Install desktop app' : '安装桌面应用'}
            title={isEn ? 'Install AI Pier as a desktop app' : '将 AI Pier 安装为独立桌面应用'}
            data-testid="nav-install-pwa-btn"
          >
            <Icon name="download" size={16} />
            <span className="rail-label">{isEn ? 'Install' : '安装'}</span>
          </button>
        )}

        <span className="rail-divider" aria-hidden="true" />

        <button
          type="button"
          className="rail-btn"
          onClick={() => onChangeView('settings')}
          aria-label={settingsTitle}
          title={settingsTitle}
        >
          <Icon name="settings" size={16} />
          <span className="rail-label">{settingsLabel}</span>
          {hasPendingUpdate && (
            <span
              className="rail-btn-dot is-update"
              data-testid="settings-update-badge"
              aria-hidden="true"
            />
          )}
        </button>

        <button
          type="button"
          className="rail-btn"
          onClick={onToggleTheme}
          aria-label={
            theme === 'dark'
              ? isEn
                ? 'Switch to light mode'
                : '切换到浅色模式'
              : isEn
                ? 'Switch to dark mode'
                : '切换到深色模式'
          }
          title={
            theme === 'dark'
              ? isEn
                ? 'Switch to light mode'
                : '切换到浅色模式'
              : isEn
                ? 'Switch to dark mode'
                : '切换到深色模式'
          }
        >
          <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={15} />
          <span className="rail-label">
            {theme === 'dark' ? (isEn ? 'Light' : '浅色') : isEn ? 'Dark' : '深色'}
          </span>
        </button>

        {secondaryPluginViews.length > 0 && (
          <RailMoreViewsTrigger
            menu={more}
            isEn={isEn}
            isSecondaryViewActive={isSecondaryViewActive}
          />
        )}
      </div>

      <RailMoreViewsMenu
        menu={more}
        views={secondaryPluginViews}
        view={view}
        isEn={isEn}
        onChangeView={onChangeView}
      />
    </nav>
  );
}
