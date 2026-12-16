import { useCallback, useEffect, useMemo, useState } from 'react';
import { formatSummaryCsv } from '../export-format.ts';
import type {
  UsageChannelsResponse,
  UsageGroupBy,
  UsageRangePreset,
  UsageSplitBy,
  UsageSummaryResponse,
  UsageTimeseriesResponse,
} from '../model.ts';
import { ActivityHeatmap } from './ActivityHeatmap.tsx';
import {
  detectBrowserTimezone,
  formatChannelKindTag,
  formatExactNumber,
  formatGroupLabel,
  formatPercent,
  formatRangeLabel,
  formatSplitLabel,
  formatTokens,
  resolveUsageClient,
  seriesColor,
  triggerFileDownload,
  type UsageClientLike,
  type UsageLocale,
  type UsageTheme,
} from './format.ts';
import { StackedBarChart } from './StackedBarChart.tsx';

export interface PierUsageDashboardProps {
  client?: UsageClientLike;
  hubOrigin?: string;
  token?: string;
  fetch?: typeof fetch;
  locale?: UsageLocale;
  theme?: UsageTheme;
  defaultRange?: UsageRangePreset;
  defaultGroupBy?: UsageGroupBy;
  defaultSplitBy?: UsageSplitBy;
  tz?: string;
  className?: string;
  onSelectSession?: (sessionId: string) => void;
}

const DASHBOARD_RANGES: readonly UsageRangePreset[] = ['today', '7d', '30d', '90d', '365d'];
const GROUP_TABS: readonly UsageGroupBy[] = [
  'channel',
  'runtime',
  'model',
  'project',
  'device',
  'session',
];
const SPLIT_TABS: readonly UsageSplitBy[] = ['channel', 'runtime', 'model'];

export function PierUsageDashboard({
  client,
  hubOrigin,
  token,
  fetch: customFetch,
  locale = 'zh',
  theme = 'light',
  defaultRange = '30d',
  defaultGroupBy = 'channel',
  defaultSplitBy = 'channel',
  tz,
  className,
  onSelectSession,
}: PierUsageDashboardProps) {
  const isEn = locale === 'en';
  const resolvedTz = useMemo(() => tz || detectBrowserTimezone(), [tz]);
  const api = useMemo(
    () => resolveUsageClient({ client, hubOrigin, token, fetch: customFetch }),
    [client, hubOrigin, token, customFetch],
  );

  const [range, setRange] = useState<UsageRangePreset>(defaultRange);
  const [groupBy, setGroupBy] = useState<UsageGroupBy>(defaultGroupBy);
  const [splitBy, setSplitBy] = useState<UsageSplitBy>(defaultSplitBy);
  const [channel, setChannel] = useState('');
  const [runtime, setRuntime] = useState('');
  const [model, setModel] = useState('');
  const [includeSubagents, setIncludeSubagents] = useState(true);

  const [summary, setSummary] = useState<UsageSummaryResponse | null>(null);
  const [timeseries, setTimeseries] = useState<UsageTimeseriesResponse | null>(null);
  const [channelsRes, setChannelsRes] = useState<UsageChannelsResponse | null>(null);
  const [modelOptions, setModelOptions] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [rescanning, setRescanning] = useState(false);
  const [error, setError] = useState('');

  const loadData = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError('');
      try {
        const filter = {
          range,
          tz: resolvedTz,
          ...(channel && { channel }),
          ...(runtime && { runtime }),
          ...(model && { model }),
          includeSubagents,
        };
        const [sum, ts, ch, modelsSummary] = await Promise.all([
          api.summary({ ...filter, groupBy }, { signal }),
          api.timeseries({ ...filter, splitBy, includeHeatmap: true }, { signal }),
          api.channels({ signal }).catch(() => null),
          api
            .summary({ range, tz: resolvedTz, groupBy: 'model', limit: 40 }, { signal })
            .catch(() => null),
        ]);
        if (signal?.aborted) return;
        setSummary(sum);
        setTimeseries(ts);
        if (ch) setChannelsRes(ch);
        if (modelsSummary) {
          setModelOptions(modelsSummary.groups.map((g) => g.key));
        }
      } catch (err) {
        if (signal?.aborted) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [api, range, resolvedTz, channel, runtime, model, includeSubagents, groupBy, splitBy],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadData(controller.signal);
    return () => controller.abort();
  }, [loadData]);

  const handleRescan = async () => {
    setRescanning(true);
    setError('');
    try {
      await api.rescan({ full: false });
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRescanning(false);
    }
  };

  const handleExport = async (format: 'csv' | 'json') => {
    setError('');
    try {
      const payload = (await api.exportJson({
        range,
        tz: resolvedTz,
        groupBy,
        ...(channel && { channel }),
        ...(runtime && { runtime }),
        ...(model && { model }),
        includeSubagents,
        view: 'summary',
      })) as UsageSummaryResponse;
      if (format === 'csv') {
        triggerFileDownload(
          `pier-usage-${groupBy}-${range}.csv`,
          formatSummaryCsv(payload),
          'text/csv;charset=utf-8',
        );
      } else {
        triggerFileDownload(
          `pier-usage-${groupBy}-${range}.json`,
          JSON.stringify(payload, null, 2) + '\n',
          'application/json;charset=utf-8',
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const runtimesList = useMemo(() => {
    const set = new Set<string>(summary?.coverage.runtimesScanned ?? []);
    if (runtime) set.add(runtime);
    return [...set].sort();
  }, [summary?.coverage.runtimesScanned, runtime]);

  const seriesIndexByKey = useMemo(() => {
    const map = new Map<string, number>();
    (timeseries?.seriesKeys ?? []).forEach((s, idx) => map.set(s.key, idx));
    return map;
  }, [timeseries?.seriesKeys]);

  const totals = summary?.totals;
  const pace = summary?.pace;
  const coverage = summary?.coverage;

  return (
    <div
      className={`pier-usage-root${className ? ` ${className}` : ''}`}
      data-usage-theme={theme}
      data-testid="pier-usage-dashboard"
    >
      <div className="pier-usage-dashboard">
        <header className="pier-usage-header">
          <div className="pier-usage-title-group">
            <h1 className="pier-usage-title">
              {isEn ? 'Multi-Channel Token Usage' : '多通道 Token 用量看板'}
            </h1>
            <p className="pier-usage-subtitle">
              <span>
                {isEn
                  ? 'Exact local telemetry across runtimes & channels · zero credential probes'
                  : '跨运行时与多通道精确本地计量 · 零凭据探测'}
              </span>
              {coverage && (
                <span className="pier-usage-pill is-good" data-testid="usage-exact-badge">
                  {formatPercent(coverage.exactRatio)} exact
                </span>
              )}
            </p>
          </div>
          <div className="pier-usage-actions">
            <button
              type="button"
              className="pier-usage-btn"
              onClick={() => void loadData()}
              disabled={loading}
              data-testid="usage-refresh-btn"
            >
              {isEn ? 'Refresh' : '刷新'}
            </button>
            <button
              type="button"
              className="pier-usage-btn"
              onClick={() => void handleRescan()}
              disabled={rescanning}
              data-testid="usage-rescan-btn"
            >
              {rescanning ? (isEn ? 'Scanning…' : '扫描中…') : isEn ? 'Rescan' : '增量重扫'}
            </button>
            <button
              type="button"
              className="pier-usage-btn"
              onClick={() => void handleExport('csv')}
              data-testid="usage-export-csv-btn"
            >
              {isEn ? 'Export CSV' : '导出 CSV'}
            </button>
            <button
              type="button"
              className="pier-usage-btn"
              onClick={() => void handleExport('json')}
              data-testid="usage-export-json-btn"
            >
              {isEn ? 'Export JSON' : '导出 JSON'}
            </button>
          </div>
        </header>

        <section className="pier-usage-controls" aria-label={isEn ? 'Filters' : '筛选器'}>
          <div
            className="pier-usage-seg"
            role="group"
            aria-label={isEn ? 'Time range' : '时间窗口'}
            data-testid="usage-range-switcher"
          >
            {DASHBOARD_RANGES.map((preset) => (
              <button
                key={preset}
                type="button"
                className={range === preset ? 'is-active' : undefined}
                aria-pressed={range === preset}
                data-range={preset}
                onClick={() => setRange(preset)}
              >
                {formatRangeLabel(preset, locale)}
              </button>
            ))}
          </div>

          <div className="pier-usage-filters">
            <select
              className="pier-usage-select"
              aria-label={isEn ? 'Filter by channel' : '按通道筛选'}
              value={channel}
              onChange={(e) => setChannel(e.target.value)}
              data-testid="usage-filter-channel"
            >
              <option value="">{isEn ? 'All Channels' : '全部通道'}</option>
              {(channelsRes?.channels ?? []).map((ch) => (
                <option key={ch.channelId} value={ch.channelId}>
                  {ch.label}
                </option>
              ))}
            </select>

            <select
              className="pier-usage-select"
              aria-label={isEn ? 'Filter by runtime' : '按运行时筛选'}
              value={runtime}
              onChange={(e) => setRuntime(e.target.value)}
              data-testid="usage-filter-runtime"
            >
              <option value="">{isEn ? 'All Runtimes' : '全部运行时'}</option>
              {runtimesList.map((rt) => (
                <option key={rt} value={rt}>
                  {rt}
                </option>
              ))}
            </select>

            <select
              className="pier-usage-select"
              aria-label={isEn ? 'Filter by model' : '按模型筛选'}
              value={model}
              onChange={(e) => setModel(e.target.value)}
              data-testid="usage-filter-model"
            >
              <option value="">{isEn ? 'All Models' : '全部模型'}</option>
              {modelOptions.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>

            <label className="pier-usage-checkbox">
              <input
                type="checkbox"
                checked={includeSubagents}
                onChange={(e) => setIncludeSubagents(e.target.checked)}
              />
              <span>{isEn ? 'Subagents' : '含子会话'}</span>
            </label>
          </div>
        </section>

        {error && (
          <div className="pier-usage-error" role="alert">
            {error}
          </div>
        )}

        <section className="pier-usage-kpi-grid" aria-label={isEn ? 'Key metrics' : '核心指标'}>
          <div className="pier-usage-kpi-card" data-testid="kpi-total-tokens">
            <span className="pier-usage-kpi-label">
              <span>{isEn ? 'Total Tokens' : '总 Token'}</span>
            </span>
            <span
              className="pier-usage-kpi-value"
              title={totals ? formatExactNumber(totals.totalTokens) : undefined}
            >
              {totals ? formatTokens(totals.totalTokens) : '—'}
            </span>
            <span className="pier-usage-kpi-sub">
              {totals
                ? isEn
                  ? `${formatExactNumber(totals.callCount)} calls · ${formatExactNumber(totals.sessionCount)} sessions`
                  : `${formatExactNumber(totals.callCount)} 次调用 · ${formatExactNumber(totals.sessionCount)} 个会话`
                : ' '}
            </span>
          </div>

          <div className="pier-usage-kpi-card" data-testid="kpi-io-tokens">
            <span className="pier-usage-kpi-label">
              <span>{isEn ? 'Input / Output' : '输入 / 输出'}</span>
            </span>
            <span className="pier-usage-kpi-value">
              {totals
                ? `${formatTokens(totals.inputTokens)} / ${formatTokens(totals.outputTokens)}`
                : '—'}
            </span>
            <span className="pier-usage-kpi-sub">
              {totals
                ? totals.reasoningTokens !== null
                  ? isEn
                    ? `Incl. ${formatTokens(totals.reasoningTokens)} reasoning`
                    : `含思考 ${formatTokens(totals.reasoningTokens)}`
                  : isEn
                    ? 'Non-cached input & output'
                    : '未命中缓存输入与输出'
                : ' '}
            </span>
          </div>

          <div className="pier-usage-kpi-card" data-testid="kpi-cache-hit">
            <span className="pier-usage-kpi-label">
              <span>{isEn ? 'Cache Hit Rate' : '缓存命中率'}</span>
            </span>
            <span className="pier-usage-kpi-value">
              {totals ? formatPercent(totals.cacheHitRate) : '—'}
            </span>
            <span className="pier-usage-kpi-sub">
              {totals
                ? isEn
                  ? `Read ${formatTokens(totals.cacheReadTokens)} · Write ${formatTokens(totals.cacheWriteTokens)}`
                  : `读 ${formatTokens(totals.cacheReadTokens)} · 写 ${formatTokens(totals.cacheWriteTokens)}`
                : ' '}
            </span>
          </div>

          <div className="pier-usage-kpi-card" data-testid="kpi-today-pace">
            <span className="pier-usage-kpi-label">
              <span>{isEn ? "Today's Pace" : '今日节奏'}</span>
              {pace && pace.avgDailyTokens > 0 && (
                <span className="pier-usage-pill">{`${pace.paceRatio}x`}</span>
              )}
            </span>
            <span className="pier-usage-kpi-value">
              {pace ? formatTokens(pace.todayTokens) : '—'}
            </span>
            <span className="pier-usage-kpi-sub">
              {pace
                ? isEn
                  ? `7d avg ${formatTokens(pace.avgDailyTokens)}/day`
                  : `近 7 天日均 ${formatTokens(pace.avgDailyTokens)}`
                : ' '}
            </span>
          </div>

          <div className="pier-usage-kpi-card" data-testid="kpi-exact-ratio">
            <span className="pier-usage-kpi-label">
              <span>{isEn ? 'Exact Coverage' : '精确占比'}</span>
            </span>
            <span className="pier-usage-kpi-value">
              {totals ? formatPercent(totals.exactRatio) : '—'}
            </span>
            <span className="pier-usage-kpi-sub">
              {coverage
                ? isEn
                  ? `${coverage.runtimesScanned.length} runtimes · ${coverage.filesTracked} files`
                  : `${coverage.runtimesScanned.length} 个运行时 · ${coverage.filesTracked} 个文件`
                : ' '}
            </span>
          </div>
        </section>

        <section className="pier-usage-card" data-testid="usage-timeseries-card">
          <div className="pier-usage-card-head">
            <h2 className="pier-usage-card-title">
              {isEn ? 'Usage Over Time' : '多通道分时用量趋势'}
            </h2>
            <div
              className="pier-usage-seg"
              role="group"
              aria-label={isEn ? 'Split by' : '堆叠维度'}
            >
              {SPLIT_TABS.map((s) => (
                <button
                  key={s}
                  type="button"
                  className={splitBy === s ? 'is-active' : undefined}
                  aria-pressed={splitBy === s}
                  onClick={() => setSplitBy(s)}
                >
                  {formatSplitLabel(s, locale)}
                </button>
              ))}
            </div>
          </div>
          <StackedBarChart
            buckets={timeseries?.buckets ?? []}
            seriesKeys={timeseries?.seriesKeys ?? []}
            granularity={timeseries?.granularity ?? 'day'}
            locale={locale}
            theme={theme}
          />
        </section>

        {timeseries?.heatmap && (
          <section className="pier-usage-card" data-testid="usage-heatmap-card">
            <div className="pier-usage-card-head">
              <h2 className="pier-usage-card-title">
                {isEn ? '53-Week Activity Heatmap' : '53 周日历热力图'}
              </h2>
            </div>
            <ActivityHeatmap days={timeseries.heatmap} locale={locale} />
          </section>
        )}

        <section className="pier-usage-card" data-testid="usage-ranking-card">
          <div className="pier-usage-card-head">
            <h2 className="pier-usage-card-title">{isEn ? 'Top Breakdown' : '维度排行明细'}</h2>
            <div
              className="pier-usage-seg"
              role="group"
              aria-label={isEn ? 'Group by' : '分组维度'}
            >
              {GROUP_TABS.map((g) => (
                <button
                  key={g}
                  type="button"
                  className={groupBy === g ? 'is-active' : undefined}
                  aria-pressed={groupBy === g}
                  data-groupby={g}
                  onClick={() => setGroupBy(g)}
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
                    const clickable = groupBy === 'session' && Boolean(onSelectSession);
                    const metaBits = [
                      row.kind ? formatChannelKindTag(row.kind, locale) : '',
                      row.wireApi ?? '',
                      row.endpointHost ?? '',
                      row.runtime && groupBy !== 'runtime' ? row.runtime : '',
                    ].filter(Boolean);
                    return (
                      <tr
                        key={row.key}
                        className={clickable ? 'is-clickable' : undefined}
                        onClick={clickable ? () => onSelectSession?.(row.key) : undefined}
                      >
                        <td>
                          <span className="pier-usage-name-cell">
                            <i className="pier-usage-dot" style={{ background: color }} />
                            <span className="pier-usage-name-stack">
                              <span className="pier-usage-name-main" title={row.key}>
                                {row.label}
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
      </div>
    </div>
  );
}
