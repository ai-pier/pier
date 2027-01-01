import { useEffect, useMemo, useState } from 'react';
import type { Session } from '@ai-pier/core';
import type { RegisteredWorkspaceView } from '@ai-pier/sdk/plugins';
import { useLocale } from '../i18n.tsx';
import { hasIconName, Icon } from '../Icon.tsx';
import { usePlugins } from '../plugin-host.ts';
import { nextAttentionExpiryMs, summarizeSessionTriage } from '../orchestration.ts';
import { localizedText } from '../useWorkspaceViewPartition.ts';
import { useMobileOverlayActive } from './overlay-presence.ts';
import type { MobileLayer } from './useMobileNavStack.ts';

/** Phone tab bar keeps at most two plugin views alongside Console, Quick Config, and More. */
export const MOBILE_TAB_PRIMARY_LIMIT = 2;

export interface MobileTabBarProps {
  layer: MobileLayer;
  view: string;
  primaryViews: readonly RegisteredWorkspaceView[];
  sessions: readonly Session[];
  dismissals?: Readonly<Record<string, string>>;
  onConsoleTap(): void;
  onViewTap(viewKey: string): void;
  onMoreTap(): void;
}

function formatBadgeCount(count: number): string {
  return count > 99 ? '99+' : String(count);
}

const MAX_TIMEOUT_MS = 2_147_483_647;

/** Same attention and running fact source as the desktop rail and sidebar. */
function useAttentionCounts(
  sessions: readonly Session[],
  dismissals: Readonly<Record<string, string>> | undefined,
) {
  const plugins = usePlugins();
  const [expiryTick, setExpiryTick] = useState(0);
  useEffect(() => {
    const nextExpiry = nextAttentionExpiryMs(sessions);
    if (nextExpiry === undefined) return;
    const delay = Math.max(50, Math.min(MAX_TIMEOUT_MS, nextExpiry - Date.now() + 50));
    const timer = setTimeout(() => setExpiryTick((n) => n + 1), delay);
    return () => clearTimeout(timer);
  }, [sessions, expiryTick]);
  const partition = useMemo(() => plugins.partition(sessions), [plugins, sessions]);
  return useMemo(
    () =>
      summarizeSessionTriage(sessions, {
        dismissals,
        pluginAttentionIds: partition.attention,
        suppressedFailureIds: partition.suppressedFailureAttention,
      }),
    [sessions, dismissals, partition, expiryTick],
  );
}

export function MobileTabBar({
  layer,
  view,
  primaryViews,
  sessions,
  dismissals,
  onConsoleTap,
  onViewTap,
  onMoreTap,
}: MobileTabBarProps) {
  const { isEn } = useLocale();
  const overlayActive = useMobileOverlayActive();
  const { attentionCount, runningCount } = useAttentionCounts(sessions, dismissals);
  const tabViews = primaryViews.slice(0, MOBILE_TAB_PRIMARY_LIMIT);

  // Detail/compose layers and open overlays own the whole screen; the keyboard
  // case is handled in CSS against `.app-frame[data-keyboard-open]`.
  if (layer === 'detail' || layer === 'compose' || overlayActive) return null;

  const consoleLabel = isEn ? 'Console' : '会话';
  const quickLabel = isEn ? 'Quick' : '常用';
  const moreLabel = isEn ? 'More' : '更多';

  return (
    <nav
      className="mobile-tab-bar"
      data-testid="mobile-tabbar"
      aria-label={isEn ? 'Mobile navigation' : '移动端导航'}
    >
      <button
        type="button"
        className={'mobile-tab' + (layer === 'list' && view === 'console' ? ' is-active' : '')}
        data-testid="mobile-tab-console"
        aria-current={layer === 'list' && view === 'console' ? 'page' : undefined}
        aria-label={consoleLabel}
        onClick={onConsoleTap}
      >
        <span className="mobile-tab-icon">
          <Icon name="terminal" size={22} />
          {attentionCount > 0 ? (
            <span
              className="mobile-tab-badge"
              data-testid="mobile-tab-attention-badge"
              aria-label={isEn ? `${attentionCount} need attention` : `${attentionCount} 个待处理`}
            >
              {formatBadgeCount(attentionCount)}
            </span>
          ) : runningCount > 0 ? (
            <span className="mobile-tab-dot" aria-hidden="true" />
          ) : null}
        </span>
        <span className="mobile-tab-label">{consoleLabel}</span>
      </button>

      {tabViews.map((entry) => {
        const title = localizedText(entry.view.title, isEn);
        const iconName = hasIconName(entry.view.icon) ? entry.view.icon : 'layers';
        const active = view === entry.key;
        const badgeCount = entry.view.getBadgeCount?.() ?? 0;
        return (
          <button
            key={entry.key}
            type="button"
            className={'mobile-tab' + (active ? ' is-active' : '')}
            aria-current={active ? 'page' : undefined}
            aria-label={title}
            data-plugin={entry.pluginId}
            data-workspace-view-tab={entry.view.id}
            onClick={() => onViewTap(entry.key)}
          >
            <span className="mobile-tab-icon">
              <Icon name={iconName} size={22} />
              {badgeCount > 0 && (
                <span
                  className="mobile-tab-badge"
                  data-testid={`mobile-view-badge-${entry.view.id}`}
                  aria-label={isEn ? `${badgeCount} pending` : `${badgeCount} 条待处理`}
                >
                  {formatBadgeCount(badgeCount)}
                </span>
              )}
            </span>
            <span className="mobile-tab-label">{title}</span>
          </button>
        );
      })}

      <button
        type="button"
        className={'mobile-tab' + (view === 'quick-config' ? ' is-active' : '')}
        data-testid="mobile-tab-quick-config"
        aria-current={view === 'quick-config' ? 'page' : undefined}
        aria-label={quickLabel}
        onClick={() => onViewTap('quick-config')}
      >
        <span className="mobile-tab-icon">
          <Icon name="sliders" size={22} />
        </span>
        <span className="mobile-tab-label">{quickLabel}</span>
      </button>

      <button
        type="button"
        className={'mobile-tab' + (layer === 'more' ? ' is-active' : '')}
        data-testid="mobile-tab-more"
        aria-current={layer === 'more' ? 'page' : undefined}
        aria-label={moreLabel}
        onClick={onMoreTap}
      >
        <span className="mobile-tab-icon">
          <Icon name="more" size={22} />
        </span>
        <span className="mobile-tab-label">{moreLabel}</span>
      </button>
    </nav>
  );
}
