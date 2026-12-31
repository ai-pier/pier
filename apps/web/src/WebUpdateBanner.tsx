import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { PierClient } from '@ai-pier/sdk';
import { readCurrentWebBuildId } from './chunk-recovery.ts';
import { flushPendingDrafts, sessionInUrl } from './environment.ts';
import { Icon } from './Icon.tsx';
import { useLocale } from './i18n.tsx';
import {
  saveRecoveryUiState,
  tryAcquireMaintenanceReloadLock,
  useRecoveryControllerSnapshot,
} from './maintenance/index.ts';

export interface WebUpdateBannerProps {
  api: PierClient;
  /** True when the live SSE connection is down; recovering to false triggers a build check. */
  disconnected: boolean;
  /** Disable in offline/showcase demo mode. */
  disabled?: boolean;
}

/**
 * Compares the active page's `<meta name="pier-web-build">` fingerprint against
 * the server's latest `webBuildId` (from `/api/devices`, shared recovery controller
 * `/readyz` headers, or `/healthz` fallback). Displays a non-disruptive top banner
 * inviting the user to refresh safely after flushing drafts and saving UI anchors.
 */
export function WebUpdateBanner({ api, disconnected, disabled = false }: WebUpdateBannerProps) {
  const { pick } = useLocale();
  const cache = useQueryClient();
  const recovery = useRecoveryControllerSnapshot();
  const [currentBuildId] = useState<string | undefined>(() => readCurrentWebBuildId());
  const [dismissedBuildId, setDismissedBuildId] = useState<string | null>(null);
  const wasDisconnectedRef = useRef(disconnected);

  const devicesQuery = useQuery({
    queryKey: ['devices'],
    queryFn: ({ signal }) => api.devices({ signal }),
    enabled: !disabled && Boolean(currentBuildId),
    retry: false,
  });

  const needHealthFallback =
    !disabled &&
    Boolean(currentBuildId) &&
    !devicesQuery.isPending &&
    !devicesQuery.data?.webBuildId &&
    !recovery.lastWebBuildId;

  const healthQuery = useQuery({
    queryKey: ['web-build-health'],
    queryFn: ({ signal }) => api.health({ signal }),
    enabled: needHealthFallback,
    retry: false,
  });

  useEffect(() => {
    const wasDisconnected = wasDisconnectedRef.current;
    wasDisconnectedRef.current = disconnected;
    if (disabled || !currentBuildId) return;
    if (wasDisconnected && !disconnected) {
      void cache.invalidateQueries({ queryKey: ['devices'] });
      void cache.invalidateQueries({ queryKey: ['web-build-health'] });
    }
  }, [cache, currentBuildId, disabled, disconnected]);

  if (disabled || !currentBuildId) return null;

  const serverBuildId =
    devicesQuery.data?.webBuildId ?? recovery.lastWebBuildId ?? healthQuery.data?.webBuildId;
  if (!serverBuildId || serverBuildId === currentBuildId || dismissedBuildId === serverBuildId) {
    return null;
  }

  const handleSafeRefresh = () => {
    try {
      flushPendingDrafts();
    } catch (error) {
      console.debug('[ai-pier] Draft flush skipped before web-update refresh:', error);
    }
    const viewParam =
      typeof location !== 'undefined'
        ? (new URLSearchParams(location.search).get('view') ?? undefined)
        : undefined;
    saveRecoveryUiState({
      selectedSessionId: sessionInUrl() || undefined,
      view: viewParam,
      scrollTop: typeof window !== 'undefined' ? window.scrollY : undefined,
    });
    // Record generation guard before reload; explicit user clicks always proceed.
    tryAcquireMaintenanceReloadLock(serverBuildId);
    window.location.reload();
  };

  return (
    <div
      className="web-update-banner"
      role="status"
      aria-live="polite"
      data-testid="web-update-banner"
      data-current-build={currentBuildId}
      data-server-build={serverBuildId}
    >
      <div className="web-update-banner-main">
        <Icon name="refresh" size={14} />
        <span className="web-update-banner-text">
          {pick(
            '服务已升级到新版本，刷新页面以同步最新界面',
            'The server has been upgraded. Refresh the page to sync the latest interface.',
          )}
        </span>
      </div>
      <div className="web-update-banner-actions">
        <button
          type="button"
          className="web-update-banner-btn is-primary"
          data-testid="web-update-banner-refresh"
          onClick={handleSafeRefresh}
        >
          {pick('立即刷新', 'Refresh now')}
        </button>
        <button
          type="button"
          className="web-update-banner-btn"
          data-testid="web-update-banner-dismiss"
          aria-label={pick('暂时关闭升级提示', 'Dismiss upgrade notice')}
          onClick={() => setDismissedBuildId(serverBuildId)}
        >
          {pick('稍后', 'Later')}
        </button>
      </div>
    </div>
  );
}
