import { useEffect, useState } from 'react';
import { duringMaintenance, maintenanceLabel, type DeviceMaintenance } from '@ai-pier/core';
import { useLocale } from './i18n.tsx';
import { Icon } from './Icon.tsx';

export type ConnectionBannerKind = 'offline' | 'reconnecting' | 'maintenance';

export function ConnectionBanner({
  kind,
  maintenance,
  onRetry,
}: {
  kind: ConnectionBannerKind;
  maintenance?: DeviceMaintenance;
  onRetry?: () => void;
}) {
  const { isEn } = useLocale();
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
  } else if (kind === 'reconnecting') {
    message = isEn ? 'Disconnected from server · Reconnecting…' : '与服务断开连接，正在自动重连…';
    retryLabel = isEn ? 'Reconnect now' : '立即重连';
  } else if (maintenance && duringMaintenance(maintenance)) {
    message = isEn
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
      data-transient={(!maintenanceOnly && !persistent) || undefined}
    >
      {kind === 'reconnecting' ? (
        <span className="connection-banner-dot" aria-hidden="true" />
      ) : (
        <Icon name={kind === 'maintenance' ? 'info' : 'network'} size={14} />
      )}
      <span className="connection-banner-text">{message}</span>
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
    </div>
  );
}
