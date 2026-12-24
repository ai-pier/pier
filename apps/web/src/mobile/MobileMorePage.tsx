import { useQuery } from '@tanstack/react-query';
import { useWorkspaceAccess } from '@ai-pier/react/shell';
import type { PierClient } from '@ai-pier/sdk';
import type { RegisteredWorkspaceView } from '@ai-pier/sdk/plugins';
import { BrandMark } from '../AgentLogo.tsx';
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
  const canInstall = pwa.status === 'prompt-ready';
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
        <button
          type="button"
          className="mobile-more-group mobile-install"
          data-testid={canInstall ? 'mobile-install-pwa-btn' : 'mobile-install-guide-btn'}
          disabled={pwa.prompting}
          onClick={canInstall ? () => void pwa.install() : (onOpenInstallGuide ?? onOpenSettings)}
        >
          <BrandMark size={36} />
          <span>
            <strong>
              {pwa.status === 'manual' && !access.isAdmin
                ? pick('添加到主屏幕', 'Add to Home Screen')
                : pick('安装到手机桌面', 'Install on your phone')}
            </strong>
            <small>
              {pwa.status === 'cert-untrusted'
                ? pick(
                    '需先完成 1 次安全授权 · 约 30 秒',
                    'One-time security setup · About 30 seconds',
                  )
                : pick(
                    '固定到手机主屏幕，像原生 App 一样打开',
                    'Launch AI Pier from your Home Screen like any other app',
                  )}
            </small>
          </span>
          <b>{canInstall ? pick('安装 ›', 'Install ›') : pick('去设置 ›', 'Settings ›')}</b>
        </button>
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
