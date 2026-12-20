import { RefreshIcon } from './icons.tsx';
import { UsageOverflowMenu } from './UsageOverflowMenu.tsx';

export interface FleetCounts {
  total: number;
  online: number;
  cachedOffline: number;
  errored: number;
}

export function UsageDashboardHeader({
  isEn,
  isMultiDevice,
  fleetCounts,
  refreshing,
  rescanning,
  onRefresh,
  onRescan,
  onExport,
}: {
  isEn: boolean;
  isMultiDevice: boolean;
  fleetCounts: FleetCounts;
  refreshing: boolean;
  rescanning: boolean;
  onRefresh(): void;
  onRescan(): void;
  onExport(format: 'csv' | 'json'): void;
}) {
  const onlineTone =
    fleetCounts.errored > 0 ? 'is-err' : fleetCounts.cachedOffline > 0 ? 'is-warn' : 'is-good';
  return (
    <header className="pier-usage-header pu-header">
      <div className="pier-usage-title-group pu-title-group">
        <h1 className="pier-usage-title">{isEn ? 'Usage & Quota' : '用量与额度'}</h1>
        {/* Stable full product name for assistive tech and the host workspace contract. */}
        <h2 className="pier-usage-sr-only">
          {isEn ? 'Multi-channel Token Usage Dashboard' : '多通道 Token 用量看板'}
        </h2>
        <p className="pier-usage-subtitle pu-subtitle">
          {isMultiDevice && fleetCounts.total > 1 && (
            <span className={`pier-usage-pill ${onlineTone}`} data-testid="usage-devices-badge">
              <i
                className={`pu-online-dot ${onlineTone.replace('is-', 'is-')}`}
                aria-hidden="true"
              />
              {isEn
                ? `${fleetCounts.online}/${fleetCounts.total} devices online`
                : `${fleetCounts.online}/${fleetCounts.total} 设备在线`}
            </span>
          )}
          {!isMultiDevice && (
            <span className="pu-subtle-hint">
              {isEn ? 'Token usage and model quotas at a glance' : 'Token 用量与模型额度一览'}
            </span>
          )}
        </p>
      </div>
      <div className="pier-usage-actions pu-actions">
        <button
          type="button"
          className="pier-usage-btn pu-refresh-btn"
          onClick={onRefresh}
          disabled={refreshing}
          data-testid="usage-refresh-btn"
        >
          <RefreshIcon size={14} className={refreshing ? 'pu-spin' : undefined} />
          <span>{refreshing ? (isEn ? 'Syncing…' : '同步中…') : isEn ? 'Refresh' : '刷新'}</span>
        </button>
        <UsageOverflowMenu
          label={isEn ? 'More actions' : '更多操作'}
          items={[
            {
              testid: 'usage-rescan-btn',
              label: rescanning
                ? isEn
                  ? 'Scanning…'
                  : '扫描中…'
                : isEn
                  ? 'Incremental rescan'
                  : '增量重扫',
              pending: rescanning,
              onSelect: onRescan,
            },
            {
              testid: 'usage-export-csv-btn',
              label: isEn ? 'Export CSV' : '导出 CSV',
              onSelect: () => onExport('csv'),
            },
            {
              testid: 'usage-export-json-btn',
              label: isEn ? 'Export JSON' : '导出 JSON',
              onSelect: () => onExport('json'),
            },
          ]}
        />
      </div>
    </header>
  );
}
