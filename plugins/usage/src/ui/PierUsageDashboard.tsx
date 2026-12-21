import { PierQuotaOverview } from './PierQuotaOverview.tsx';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import { formatSummaryCsv } from '../export-format.ts';
import type {
  UsageChannelsResponse,
  UsageDeviceStatus,
  UsageGroupBy,
  UsageRangePreset,
  UsageSplitBy,
  UsageSummaryResponse,
  UsageTimeseriesResponse,
} from '../model.ts';
import { ActivityHeatmap } from './ActivityHeatmap.tsx';
import {
  detectBrowserTimezone,
  formatDeviceSyncStatus,
  formatRangeLabel,
  formatRelativeSyncTime,
  formatSplitLabel,
  resolveUsageClient,
  triggerFileDownload,
  type UsageClientLike,
  type UsageLocale,
  type UsageTheme,
} from './format.ts';
import { StackedBarChart } from './StackedBarChart.tsx';
import { UsageDashboardHeader } from './UsageDashboardHeader.tsx';
import { UsageKpiGrid } from './UsageKpiGrid.tsx';
import { UsageRankingCard } from './UsageRankingCard.tsx';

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
  defaultDevice?: string;
  tz?: string;
  className?: string;
  onSelectSession?: (sessionId: string) => void;
}

const DASHBOARD_RANGES: readonly UsageRangePreset[] = ['today', '7d', '30d', '90d', '365d'];
const SINGLE_DEVICE_GROUP_TABS: readonly UsageGroupBy[] = [
  'channel',
  'runtime',
  'model',
  'project',
  'session',
];
const MULTI_DEVICE_GROUP_TABS: readonly UsageGroupBy[] = [
  'channel',
  'device',
  'runtime',
  'model',
  'project',
  'session',
];
const SINGLE_DEVICE_SPLIT_TABS: readonly UsageSplitBy[] = ['channel', 'runtime', 'model'];
const MULTI_DEVICE_SPLIT_TABS: readonly UsageSplitBy[] = ['channel', 'device', 'runtime', 'model'];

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
  defaultDevice = '',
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
  const [device, setDevice] = useState(defaultDevice);
  const [channel, setChannel] = useState('');
  const [runtime, setRuntime] = useState('');
  const [model, setModel] = useState('');
  const [includeSubagents, setIncludeSubagents] = useState(true);

  const [summary, setSummary] = useState<UsageSummaryResponse | null>(null);
  const [timeseries, setTimeseries] = useState<UsageTimeseriesResponse | null>(null);
  const [channelsRes, setChannelsRes] = useState<UsageChannelsResponse | null>(null);
  const [modelOptions, setModelOptions] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [rescanning, setRescanning] = useState(false);
  const [error, setError] = useState('');

  const loadData = useCallback(
    async (signal?: AbortSignal, opts: { refresh?: boolean } = {}) => {
      if (opts.refresh) setRefreshing(true);
      setLoading(true);
      setError('');
      try {
        const filter = {
          range,
          tz: resolvedTz,
          ...(device && { device }),
          ...(channel && { channel }),
          ...(runtime && { runtime }),
          ...(model && { model }),
          includeSubagents,
        };
        const [sum, ts, ch, modelsSummary] = await Promise.all([
          api.summary({ ...filter, groupBy, ...(opts.refresh && { refresh: true }) }, { signal }),
          api.timeseries({ ...filter, splitBy, includeHeatmap: true }, { signal }),
          api.channels({ ...(device && { device }), signal }).catch(() => null),
          api
            .summary(
              {
                range,
                tz: resolvedTz,
                ...(device && { device }),
                groupBy: 'model',
                limit: 40,
              },
              { signal },
            )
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
        if (!signal?.aborted) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [api, range, resolvedTz, device, channel, runtime, model, includeSubagents, groupBy, splitBy],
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
      await api.rescan({ full: false, ...(device && { deviceId: device }) });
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
        ...(device && { device }),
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

  const devices: readonly UsageDeviceStatus[] = useMemo(
    () => summary?.devices ?? timeseries?.devices ?? [],
    [summary?.devices, timeseries?.devices],
  );

  const isMultiDevice =
    devices.length > 1 || Boolean(device) || groupBy === 'device' || splitBy === 'device';

  const visibleGroupTabs = isMultiDevice ? MULTI_DEVICE_GROUP_TABS : SINGLE_DEVICE_GROUP_TABS;
  const visibleSplitTabs = isMultiDevice ? MULTI_DEVICE_SPLIT_TABS : SINGLE_DEVICE_SPLIT_TABS;

  const fleetCounts = useMemo(() => {
    const total = devices.length;
    const online = devices.filter((d) => d.online).length;
    const cachedOffline = devices.filter(
      (d) => !d.online && d.syncStatus === 'offline_cached',
    ).length;
    const errored = devices.filter((d) => d.syncStatus === 'error').length;
    return { total, online, cachedOffline, errored };
  }, [devices]);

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
        <UsageDashboardHeader
          isEn={isEn}
          isMultiDevice={isMultiDevice}
          fleetCounts={fleetCounts}
          refreshing={refreshing}
          rescanning={rescanning}
          onRefresh={() => void loadData(undefined, { refresh: true })}
          onRescan={() => void handleRescan()}
          onExport={(format) => void handleExport(format)}
        />

        <PierQuotaOverview
          client={client}
          hubOrigin={hubOrigin}
          token={token}
          fetch={customFetch}
          locale={locale}
          theme={theme}
        />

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
            {isMultiDevice && (
              <PierSelect
                className="pier-usage-select"
                variant="compact"
                locale={locale}
                theme={theme === 'dark' || theme === 'light' ? theme : undefined}
                ariaLabel={isEn ? 'Filter by device' : '按设备筛选'}
                title={isEn ? 'Filter by device' : '按设备筛选'}
                value={device}
                onChange={setDevice}
                testId="usage-filter-device"
                options={[
                  {
                    value: '',
                    label: isEn
                      ? `All Devices (${devices.length})`
                      : `全部设备 (${devices.length})`,
                  },
                  ...devices.map((d) => ({
                    value: d.deviceId,
                    label: `${d.name} · ${formatDeviceSyncStatus(d.syncStatus, locale)}`,
                  })),
                ]}
              />
            )}

            <PierSelect
              className="pier-usage-select"
              variant="compact"
              locale={locale}
              theme={theme === 'dark' || theme === 'light' ? theme : undefined}
              ariaLabel={isEn ? 'Filter by channel' : '按通道筛选'}
              title={isEn ? 'Filter by channel' : '按通道筛选'}
              value={channel}
              onChange={setChannel}
              testId="usage-filter-channel"
              options={[
                { value: '', label: isEn ? 'All Channels' : '全部通道' },
                ...(channelsRes?.channels ?? []).map((ch) => ({
                  value: ch.channelId,
                  label: ch.label,
                })),
              ]}
            />

            <PierSelect
              className="pier-usage-select"
              variant="compact"
              locale={locale}
              theme={theme === 'dark' || theme === 'light' ? theme : undefined}
              ariaLabel={isEn ? 'Filter by runtime' : '按运行时筛选'}
              title={isEn ? 'Filter by runtime' : '按运行时筛选'}
              value={runtime}
              onChange={setRuntime}
              testId="usage-filter-runtime"
              options={[
                { value: '', label: isEn ? 'All Runtimes' : '全部运行时' },
                ...runtimesList.map((rt) => ({
                  value: rt,
                  label: rt,
                })),
              ]}
            />

            <PierSelect
              className="pier-usage-select"
              variant="compact"
              locale={locale}
              theme={theme === 'dark' || theme === 'light' ? theme : undefined}
              ariaLabel={isEn ? 'Filter by model' : '按模型筛选'}
              title={isEn ? 'Filter by model' : '按模型筛选'}
              value={model}
              onChange={setModel}
              testId="usage-filter-model"
              options={[
                { value: '', label: isEn ? 'All Models' : '全部模型' },
                ...modelOptions.map((m) => ({
                  value: m,
                  label: m,
                })),
              ]}
            />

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

        {isMultiDevice && devices.length > 1 && (
          <section
            className="pier-usage-device-strip"
            aria-label={isEn ? 'Device sync status' : '设备同步状态'}
            data-testid="usage-device-strip"
          >
            <button
              type="button"
              className={`pier-usage-device-chip${device === '' ? ' is-active' : ''}`}
              onClick={() => setDevice('')}
              data-device-chip="all"
            >
              <span className="pier-usage-device-chip-name">
                {isEn ? 'All Devices' : '全部设备'}
              </span>
              <span className="pier-usage-device-chip-meta">{devices.length}</span>
            </button>
            {devices.map((d) => {
              const tone = deviceStatusTone(d.syncStatus);
              const active = device === d.deviceId;
              const statusText = formatDeviceSyncStatus(d.syncStatus, locale);
              const syncRel = d.lastSyncedAt ? formatRelativeSyncTime(d.lastSyncedAt, locale) : '';
              const chipMeta = d.local
                ? statusText
                : d.syncStatus === 'error'
                  ? statusText
                  : syncRel
                    ? `${statusText} · ${syncRel}`
                    : statusText;
              const tooltip = [
                `${d.name} (${d.deviceId})`,
                statusText,
                d.lastSyncedAt
                  ? `${isEn ? 'Last synced' : '最近同步'}: ${d.lastSyncedAt}`
                  : isEn
                    ? 'Not synced yet'
                    : '尚未同步',
                d.error ? `${isEn ? 'Error' : '错误'}: ${d.error}` : '',
              ]
                .filter(Boolean)
                .join('\n');
              return (
                <button
                  key={d.deviceId}
                  type="button"
                  className={`pier-usage-device-chip${active ? ' is-active' : ''}`}
                  title={tooltip}
                  onClick={() => setDevice((cur) => (cur === d.deviceId ? '' : d.deviceId))}
                  data-device-chip={d.deviceId}
                  data-device-status={d.syncStatus}
                >
                  <i className={`pier-usage-status-dot is-${tone}`} aria-hidden="true" />
                  <span className="pier-usage-device-chip-name">{d.name}</span>
                  <span className="pier-usage-device-chip-meta">{chipMeta}</span>
                </button>
              );
            })}
          </section>
        )}

        {error && (
          <div className="pier-usage-error" role="alert">
            {error}
          </div>
        )}

        <UsageKpiGrid
          totals={totals}
          pace={pace}
          coverage={coverage}
          isMultiDevice={isMultiDevice}
          fleetCounts={fleetCounts}
          locale={locale}
        />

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
              {visibleSplitTabs.map((s) => (
                <button
                  key={s}
                  type="button"
                  className={splitBy === s ? 'is-active' : undefined}
                  aria-pressed={splitBy === s}
                  data-splitby={s}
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

        <UsageRankingCard
          summary={summary}
          loading={loading}
          groupBy={groupBy}
          onGroupByChange={setGroupBy}
          groupTabs={visibleGroupTabs}
          splitBy={splitBy}
          seriesIndexByKey={seriesIndexByKey}
          locale={locale}
          theme={theme}
          onSelectSession={onSelectSession}
          onSelectDevice={(id) => setDevice((cur) => (cur === id ? '' : id))}
        />
      </div>
    </div>
  );
}
