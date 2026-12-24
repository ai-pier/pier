import { useQuery } from '@tanstack/react-query';
import { useWorkspaceAccess } from '@ai-pier/react/shell';
import type { PierClient } from '@ai-pier/sdk';
import type { RegisteredWorkspaceView } from '@ai-pier/sdk/plugins';
import { useAutoUpdateStatus } from '../AutoUpdateSettings.tsx';
import { useLocale } from '../i18n.tsx';
import { hasIconName, Icon } from '../Icon.tsx';
import type { ThemeMode } from '../orchestration.ts';
import { usePwaInstall } from '../pwa-install.ts';
import { localizedText } from '../useWorkspaceViewPartition.ts';
import { MOBILE_TAB_PRIMARY_LIMIT } from './MobileTabBar.tsx';

export interface MobileMorePageProps {
  view: string;
  primaryViews: readonly RegisteredWorkspaceView[];
  secondaryViews: readonly RegisteredWorkspaceView[];
  api: PierClient;
  demo?: boolean;
  theme: ThemeMode;
  onToggleTheme(): void;
  onViewTap(viewKey: string): void;
  onOpenDevices(): void;
  onOpenProviders(): void;
  onOpenPlugins(): void;
  onOpenSettings(): void;
  onOpenInstallGuide?: () => void;
}

function MoreRow({
  icon,
  title,
  summary,
  testId,
  pluginId,
  viewTabId,
  active,
  ariaLabel,
  onClick,
}: {
  icon: string;
  title: string;
  summary?: string;
  testId?: string;
  pluginId?: string;
  viewTabId?: string;
  active?: boolean;
  ariaLabel?: string;
  onClick(): void;
}) {
  const iconName = hasIconName(icon) ? icon : 'layers';
  return (
    <button
      type="button"
      className={'mobile-more-row' + (active ? ' is-active' : '')}
      data-testid={testId}
      data-plugin={pluginId}
      data-workspace-view-tab={viewTabId}
      aria-label={ariaLabel}
      aria-current={active ? 'page' : undefined}
      onClick={onClick}
    >
      <span className="mobile-more-row-icon">
        <Icon name={iconName} size={19} />
      </span>
      <span className="mobile-more-row-copy">
        <span className="mobile-more-row-title">{title}</span>
        {summary ? <span className="mobile-more-row-summary">{summary}</span> : null}
      </span>
      <span className="mobile-more-row-chevron">
        <Icon name="chevronRight" size={17} />
      </span>
    </button>
  );
}

export function MobileMorePage({
  view,
  primaryViews,
  secondaryViews,
  api,
  demo,
  theme,
  onToggleTheme,
  onViewTap,
  onOpenDevices,
  onOpenProviders,
  onOpenPlugins,
  onOpenSettings,
  onOpenInstallGuide,
}: MobileMorePageProps) {
  const { isEn, pick } = useLocale();
  const pwa = usePwaInstall({ disabled: demo });
  const access = useWorkspaceAccess(api);
  const devicesQuery = useQuery({
    queryKey: ['devices'],
    queryFn: ({ signal }) => api.devices({ signal }),
    retry: false,
  });
  const providersQuery = useQuery({
    queryKey: ['providers'],
    queryFn: ({ signal }) => api.providers({ signal }),
    retry: false,
  });
  const autoUpdateQuery = useAutoUpdateStatus(api, access.ready && access.isAdmin);
  const hasPendingUpdate = Boolean(autoUpdateQuery.data?.hasUpdate);
  const devices = devicesQuery.data?.devices ?? [];
  const onlineCount = devices.filter((device) => device.online).length;
  const providerCount = providersQuery.data?.length ?? 0;
  const overflowViews = [...primaryViews.slice(MOBILE_TAB_PRIMARY_LIMIT), ...secondaryViews];

  const themeLabel =
    theme === 'dark'
      ? isEn
        ? 'Switch to light mode'
        : '切换到浅色模式'
      : isEn
        ? 'Switch to dark mode'
        : '切换到深色模式';
  const themeValue = theme === 'dark' ? (isEn ? 'Dark' : '深色') : isEn ? 'Light' : '浅色';

  return (
    <section
      className="mobile-more-page"
      data-testid="mobile-more-page"
      aria-label={isEn ? 'More' : '更多'}
    >
      <header className="mobile-more-header">
        <h1>{isEn ? 'More' : '更多'}</h1>
      </header>

      {pwa.status !== 'installed' && pwa.status !== 'unavailable' && (
        <div className="mobile-more-group mobile-more-list mobile-install">
          {pwa.status === 'prompt-ready' ? (
            <MoreRow
              icon="download"
              title={pick('安装独立应用', 'Install app')}
              summary={pick('以独立窗口快速启动', 'Add to home screen / desktop')}
              testId="mobile-install-pwa-btn"
              onClick={() => void pwa.install()}
            />
          ) : (
            <MoreRow
              icon={pwa.status === 'cert-untrusted' ? 'shield' : 'download'}
              title={
                pwa.status === 'cert-untrusted'
                  ? pick('安装到主屏幕 · 需先信任证书', 'Install · Trust certificate first')
                  : access.isAdmin
                    ? pick('添加到主屏幕 / 证书指引', 'Add to Home Screen / Certificates')
                    : pick('添加到主屏幕', 'Add to Home Screen')
              }
              testId="mobile-install-guide-btn"
              onClick={onOpenInstallGuide ?? onOpenSettings}
            />
          )}
        </div>
      )}

      {overflowViews.length > 0 && (
        <div className="mobile-more-group">
          <h2 className="mobile-more-group-title">{isEn ? 'Views' : '视图'}</h2>
          <div className="mobile-more-list">
            {overflowViews.map((entry) => {
              const title = localizedText(entry.view.title, isEn);
              return (
                <MoreRow
                  key={entry.key}
                  icon={entry.view.icon ?? 'layers'}
                  title={title}
                  pluginId={entry.pluginId}
                  viewTabId={entry.view.id}
                  active={view === entry.key}
                  onClick={() => onViewTap(entry.key)}
                />
              );
            })}
          </div>
        </div>
      )}

      <div className="mobile-more-group">
        <h2 className="mobile-more-group-title">{isEn ? 'Workspace' : '工作区'}</h2>
        <div className="mobile-more-list">
          <MoreRow
            icon="device"
            title={isEn ? 'Devices' : '设备'}
            summary={isEn ? `${onlineCount} online` : `${onlineCount} 台在线`}
            onClick={onOpenDevices}
          />
          <MoreRow
            icon="gateway"
            title={isEn ? 'Model providers' : '模型通道'}
            summary={isEn ? `${providerCount} channels` : `${providerCount} 个通道`}
            testId="nav-providers-btn"
            onClick={onOpenProviders}
          />
          <MoreRow
            icon="plugins"
            title={isEn ? 'Plugin management' : '插件管理'}
            onClick={onOpenPlugins}
          />
        </div>
      </div>

      <div className="mobile-more-group">
        <h2 className="mobile-more-group-title">{isEn ? 'Preferences' : '偏好'}</h2>
        <div className="mobile-more-list">
          <MoreRow
            icon={theme === 'dark' ? 'sun' : 'moon'}
            title={isEn ? 'Theme' : '主题'}
            summary={themeValue}
            ariaLabel={themeLabel}
            onClick={onToggleTheme}
          />
          <MoreRow
            icon="settings"
            title={isEn ? 'Settings' : '设置'}
            summary={hasPendingUpdate ? (isEn ? 'Update available' : '有可用更新') : undefined}
            onClick={onOpenSettings}
          />
        </div>
      </div>
    </section>
  );
}
