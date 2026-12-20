import type { UsageGroupBy, UsageSplitBy, UsageSummaryResponse } from '../model.ts';
import {
  formatChannelKindTag,
  formatDeviceSyncStatus,
  formatExactNumber,
  formatGroupLabel,
  formatPercent,
  formatRelativeSyncTime,
  formatTokens,
  seriesColor,
  type UsageLocale,
  type UsageTheme,
} from './format.ts';

function deviceStatusTone(status?: string): 'good' | 'warn' | 'err' | 'muted' {
  switch (status) {
    case 'local':
    case 'synced':
      return 'good';
    case 'offline_cached':
    case 'syncing':
    case 'pending':
      return 'warn';
    case 'error':
      return 'err';
    default:
      return 'muted';
  }
}

export function UsageRankingCard({
  summary,
  loading,
  groupBy,
  onGroupByChange,
  groupTabs,
  splitBy,
  seriesIndexByKey,
  locale,
  theme,
  onSelectSession,
  onSelectDevice,
}: {
  summary: UsageSummaryResponse | null;
  loading: boolean;
  groupBy: UsageGroupBy;
  onGroupByChange(value: UsageGroupBy): void;
  groupTabs: readonly UsageGroupBy[];
  splitBy: UsageSplitBy;
  seriesIndexByKey: ReadonlyMap<string, number>;
  locale: UsageLocale;
  theme: UsageTheme;
  onSelectSession?(sessionId: string): void;
  onSelectDevice(deviceId: string): void;
}) {
  const isEn = locale === 'en';
  return (
    <section className="pier-usage-card" data-testid="usage-ranking-card">
      <div className="pier-usage-card-head">
        <h2 className="pier-usage-card-title">{isEn ? 'Top Breakdown' : '维度排行明细'}</h2>
        <div className="pier-usage-seg" role="group" aria-label={isEn ? 'Group by' : '分组维度'}>
          {groupTabs.map((g) => (
            <button
              key={g}
              type="button"
              className={groupBy === g ? 'is-active' : undefined}
              aria-pressed={groupBy === g}
              data-groupby={g}
              onClick={() => onGroupByChange(g)}
            >
              {formatGroupLabel(g, locale)}
            </button>
          ))}
        </div>
      </div>

      {!summary || summary.groups.length === 0 ? (
        <div className="pier-usage-empty">
          {loading
            ? isEn
              ? 'Loading usage analytics…'
              : '正在加载用量统计…'
            : isEn
              ? 'No usage data matches the current filters.'
              : '当前筛选条件下暂无用量记录。'}
        </div>
      ) : (
        <div className="pier-usage-table-scroll">
          <table className="pier-usage-table">
            <thead>
              <tr>
                <th>{formatGroupLabel(groupBy, locale)}</th>
                <th>{isEn ? 'Total' : '总计'}</th>
                <th>{isEn ? 'Share' : '占比'}</th>
                <th>{isEn ? 'Input' : '输入'}</th>
                <th>{isEn ? 'Output' : '输出'}</th>
                <th>{isEn ? 'Cache Read' : '缓存读'}</th>
                <th>{isEn ? 'Cache Write' : '缓存写'}</th>
                <th>{isEn ? 'Hit %' : '命中率'}</th>
                <th>{isEn ? 'Calls' : '调用'}</th>
              </tr>
            </thead>
            <tbody>
              {summary.groups.map((row, idx) => {
                const colorIdx =
                  groupBy === splitBy && seriesIndexByKey.has(row.key)
                    ? seriesIndexByKey.get(row.key)!
                    : idx;
                const color = seriesColor(colorIdx, row.key, theme);
                const isSessionClickable = groupBy === 'session' && Boolean(onSelectSession);
                const isDeviceClickable = groupBy === 'device';
                const clickable = isSessionClickable || isDeviceClickable;
                const devTone = groupBy === 'device' ? deviceStatusTone(row.syncStatus) : undefined;
                const metaBits =
                  groupBy === 'device'
                    ? [
                        row.lastSyncedAt
                          ? `${isEn ? 'Synced' : '同步'} ${formatRelativeSyncTime(row.lastSyncedAt, locale)}`
                          : '',
                        row.syncError ? row.syncError : '',
                      ].filter(Boolean)
                    : [
                        row.kind ? formatChannelKindTag(row.kind, locale) : '',
                        row.wireApi ?? '',
                        row.endpointHost ?? '',
                        row.runtime && groupBy !== 'runtime' ? row.runtime : '',
                      ].filter(Boolean);
                return (
                  <tr
                    key={row.key}
                    className={clickable ? 'is-clickable' : undefined}
                    data-group-row={row.key}
                    onClick={
                      isSessionClickable
                        ? () => onSelectSession?.(row.key)
                        : isDeviceClickable
                          ? () => onSelectDevice(row.key)
                          : undefined
                    }
                  >
                    <td>
                      <span className="pier-usage-name-cell">
                        <i className="pier-usage-dot" style={{ background: color }} />
                        <span className="pier-usage-name-stack">
                          <span className="pier-usage-name-row">
                            <span className="pier-usage-name-main" title={row.key}>
                              {row.label}
                            </span>
                            {groupBy === 'device' && row.syncStatus && (
                              <span
                                className={`pier-usage-pill${devTone === 'good' ? ' is-good' : devTone === 'warn' ? ' is-warn' : devTone === 'err' ? ' is-err' : ''}`}
                              >
                                {formatDeviceSyncStatus(row.syncStatus, locale)}
                              </span>
                            )}
                          </span>
                          {metaBits.length > 0 && (
                            <span className="pier-usage-name-meta" title={metaBits.join(' · ')}>
                              {metaBits.join(' · ')}
                            </span>
                          )}
                        </span>
                      </span>
                    </td>
                    <td title={formatExactNumber(row.metrics.totalTokens)}>
                      <strong>{formatTokens(row.metrics.totalTokens)}</strong>
                    </td>
                    <td>
                      <span className="pier-usage-share-wrap">
                        <span className="pier-usage-share-track">
                          <span
                            className="pier-usage-share-fill"
                            style={{
                              width: `${Math.max(4, Math.round(row.share * 100))}%`,
                              background: color,
                            }}
                          />
                        </span>
                        <span className="pier-usage-share-pct">{formatPercent(row.share)}</span>
                      </span>
                    </td>
                    <td>{formatTokens(row.metrics.inputTokens)}</td>
                    <td>{formatTokens(row.metrics.outputTokens)}</td>
                    <td>{formatTokens(row.metrics.cacheReadTokens)}</td>
                    <td>{formatTokens(row.metrics.cacheWriteTokens)}</td>
                    <td>{formatPercent(row.metrics.cacheHitRate)}</td>
                    <td>{formatExactNumber(row.metrics.callCount)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
