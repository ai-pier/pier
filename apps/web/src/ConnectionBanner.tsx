import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { PierClient, PierWorkspace } from '@ai-pier/sdk';
import { duringMaintenance, maintenanceLabel, type DeviceMaintenance } from '@ai-pier/core';
import { useLocale } from './i18n.tsx';
import { LanCaTrustGuide } from './LanCaTrustGuide.tsx';
import { usePwaInstall } from './pwa-install.ts';
import { Icon } from './Icon.tsx';

export type ConnectionBannerKind = 'offline' | 'reconnecting' | 'maintenance';

export function ConnectionBanner({
  kind,
  maintenance,
  certificateClient,
  authorizationFailed,
  onRetry,
}: {
  kind: ConnectionBannerKind;
  maintenance?: DeviceMaintenance;
  certificateClient?: PierClient;
  authorizationFailed?: boolean;
  onRetry?: () => void;
}) {
  const { isEn, pick } = useLocale();
  const pwa = usePwaInstall();
  const [expanded, setExpanded] = useState(false);
  const helpClient =
    kind === 'reconnecting' && !authorizationFailed && pwa.certUntrusted
      ? certificateClient
      : undefined;
  // AuthenticatedWorkspace already owns this query. Help must work without a fresh request.
  const devices = useQuery<PierWorkspace>({ queryKey: ['devices'], enabled: false });
  const [persistent, setPersistent] = useState(false);
  const maintenanceOnly = kind === 'maintenance';
  useEffect(() => {
    if (maintenanceOnly) return;
    setPersistent(false);
    const timer = window.setTimeout(() => setPersistent(true), 5000);
    return () => window.clearTimeout(timer);
  }, [maintenanceOnly]);
  let message: string;
  let retryLabel = '';
  if (kind === 'offline') {
    message = isEn ? 'You are offline · Showing cached view' : '网络已断开，当前显示缓存内容';
    retryLabel = isEn ? 'Retry' : '重试';
  } else if (kind === 'reconnecting' && authorizationFailed) {
    message = pick(
      '实时连接授权已失效，请重新登录或检查权限。',
      'Access to live updates was denied. Sign in again or check your permissions.',
    );
    retryLabel = pick('重试', 'Retry');
  } else if (helpClient) {
    message = pick(
      '浏览器报告 HTTPS 证书错误，系统可能尚未信任证书，实时连接反复失败。',
      'Live updates keep failing. Your browser reported an HTTPS certificate error. Check whether the certificate is trusted.',
    );
    retryLabel = pick('立即重连', 'Reconnect now');
  } else if (kind === 'reconnecting') {
    message = isEn ? 'Disconnected from server · Reconnecting…' : '与服务断开连接，正在自动重连…';
    retryLabel = isEn ? 'Reconnect now' : '立即重连';
  } else if (maintenance && duringMaintenance(maintenance)) {
    const isRestart = maintenance.state === 'restarting' || maintenance.kind === 'restart';
    message = isRestart
      ? isEn
        ? 'Restarting service, reconnecting automatically…'
        : '正在重启服务，自动重连中…'
      : isEn
        ? 'Upgrading and restarting, reconnecting automatically…'
        : '正在升级重启，自动重连中…';
  } else {
    message =
      maintenanceLabel(maintenance, isEn) || (isEn ? 'Maintenance in progress' : '服务维护中');
  }

  return (
    <div
      className={
        'connection-banner connection-banner-' +
        kind +
        (kind === 'maintenance' ? ' maintenance-note' : '')
      }
      role="status"
      data-testid="connection-banner"
      data-kind={kind}
      data-transient={
        (!maintenanceOnly && !helpClient && !authorizationFailed && !persistent) || undefined
      }
    >
      {kind === 'reconnecting' ? (
        <span className="connection-banner-dot" aria-hidden="true" />
      ) : (
        <Icon name={kind === 'maintenance' ? 'info' : 'network'} size={14} />
      )}
      <span className="connection-banner-text">{message}</span>
      {helpClient && (
        <button
          type="button"
          className="connection-banner-retry"
          aria-expanded={expanded}
          data-testid="connection-ca-help"
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? pick('收起指引', 'Hide guide') : pick('证书指引', 'Certificate help')}
        </button>
      )}
      {onRetry && retryLabel && (
        <button
          type="button"
          className="connection-banner-retry"
          data-testid="connection-banner-retry"
          onClick={onRetry}
        >
          <Icon name="refresh" size={12} />
          {retryLabel}
        </button>
      )}
      {helpClient && expanded && (
        <div className="connection-ca-help">
          <LanCaTrustGuide
            client={helpClient}
            mode="banner"
            defaultPlatform={pwa.clientPlatform}
            defaultAndroidBrand={pwa.androidBrand}
            defaultExpanded
            lanExposure={devices.isSuccess ? devices.data.lanExposure : undefined}
          />
        </div>
      )}
    </div>
  );
}
