import { useCallback, useEffect, useMemo, useState } from 'react';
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
  formatSplitLabel,
  resolveUsageClient,
  triggerFileDownload,
  type UsageClientLike,
  type UsageLocale,
  type UsageTheme,
} from './format.ts';
import { PierQuotaOverview } from './PierQuotaOverview.tsx';
import { StackedBarChart } from './StackedBarChart.tsx';
import { UsageDashboardFilters } from './UsageDashboardFilters.tsx';
import { UsageDashboardHeader } from './UsageDashboardHeader.tsx';
import { UsageDistribution } from './UsageDistribution.tsx';
import { UsageKpiGrid } from './UsageKpiGrid.tsx';
import {
  UsageObservabilityPanel,
  UsageViewTabs,
  useObservabilityData,
  type UsageObservabilityWeeks,
} from './UsageObservabilityPanel.tsx';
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
  const [viewTab, setViewTab] = useState<'overview' | 'observability'>('overview');
  const [obsWeeks, setObsWeeks] = useState<UsageObservabilityWeeks>(8);
  const [obsRefreshSignal, setObsRefreshSignal] = useState(0);
  const [obsReloadSignal, setObsReloadSignal] = useState(0);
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
  const [auxError, setAuxError] = useState('');

  const loadData = useCallback(
    async (signal?: AbortSignal, opts: { refresh?: boolean } = {}) => {
      if (opts.refresh) setRefreshing(true);
      setLoading(true);
      setError('');
      setAuxError('');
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
        const [sum, ts, chResult, modelsResult] = await Promise.all([
          api.summary({ ...filter, groupBy, ...(opts.refresh && { refresh: true }) }, { signal }),
          api.timeseries({ ...filter, splitBy, includeHeatmap: true }, { signal }),
          api.channels({ ...(device && { device }), signal }).then(
            (value) => ({ ok: true as const, value }),
            (reason: unknown) => ({ ok: false as const, reason }),
          ),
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
            .then(
              (value) => ({ ok: true as const, value }),
              (reason: unknown) => ({ ok: false as const, reason }),
            ),
        ]);
        if (signal?.aborted) return;
        setSummary(sum);
        setTimeseries(ts);
        if (chResult.ok) {
          setChannelsRes(chResult.value);
        }
        if (modelsResult.ok) {
          setModelOptions(modelsResult.value.groups.map((g) => g.key));
        }
        const auxFailures = [chResult, modelsResult]
          .filter((r): r is { ok: false; reason: unknown } => !r.ok)
          .map((r) => (r.reason instanceof Error ? r.reason.message : String(r.reason)));
        if (auxFailures.length > 0) {
          setAuxError(auxFailures[0]!);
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

  const obs = useObservabilityData({
    api,
    weeks: obsWeeks,
    tz: resolvedTz,
    device,
    channel,
    runtime,
    model,
    includeSubagents,
    refreshSignal: obsRefreshSignal,
    reloadSignal: obsReloadSignal,
  });
  const obsWatchCount = (obs.data?.channelBreakdown ?? []).filter(
    (r) => r.status === 'watch',
  ).length;

  const handleRescan = async () => {
    setRescanning(true);
    setError('');
    try {
      await api.rescan({ full: false, ...(device && { deviceId: device }) });
      setObsReloadSignal((n) => n + 1);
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

  const localDeviceId = useMemo(() => devices.find((d) => d.local)?.deviceId, [devices]);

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
        <div className="pier-usage-top-chrome">
          <UsageDashboardHeader
            isEn={isEn}
            isMultiDevice={isMultiDevice}
            fleetCounts={fleetCounts}
            refreshing={refreshing}
            rescanning={rescanning}
            onRefresh={() => {
              setObsRefreshSignal((n) => n + 1);
              void loadData(undefined, { refresh: true });
            }}
            onRescan={() => void handleRescan()}
            onExport={(format) => void handleExport(format)}
          />

          <UsageViewTabs
            viewTab={viewTab}
            isEn={isEn}
            watchCount={obsWatchCount}
            onChange={setViewTab}
          />
        </div>

        <PierQuotaOverview
          client={client}
          hubOrigin={hubOrigin}
          token={token}
          fetch={customFetch}
          locale={locale}
          theme={theme}
          localDeviceId={localDeviceId}
        />

        <UsageDashboardFilters
          viewTab={viewTab}
          range={range}
          onRangeChange={setRange}
          obsWeeks={obsWeeks}
          onObsWeeksChange={setObsWeeks}
          isMultiDevice={isMultiDevice}
          devices={devices}
          device={device}
          onDeviceChange={setDevice}
          channel={channel}
          onChannelChange={setChannel}
          channelsRes={channelsRes}
          runtime={runtime}
          onRuntimeChange={setRuntime}
          runtimesList={runtimesList}
          model={model}
          onModelChange={setModel}
          modelOptions={modelOptions}
          includeSubagents={includeSubagents}
          onIncludeSubagentsChange={setIncludeSubagents}
          locale={locale}
          theme={theme}
        />

        {(error || auxError) && viewTab === 'overview' && (
          <div className="pier-usage-error" role="alert">
            {error || auxError}
          </div>
        )}

        {viewTab === 'observability' ? (
          <UsageObservabilityPanel
            mode="full"
            data={obs.data}
            loading={obs.loading}
            error={obs.error}
            locale={locale}
          />
        ) : (
          <>
            <UsageKpiGrid
              totals={totals}
              pace={pace}
              coverage={coverage}
              isMultiDevice={isMultiDevice}
              fleetCounts={fleetCounts}
              locale={locale}
            />

            <div className="pier-usage-primary-grid">
              <section
                className="pier-usage-card pier-usage-trend-card"
                data-testid="usage-timeseries-card"
              >
                <div className="pier-usage-card-head">
                  <h2 className="pier-usage-card-title">
                    {isEn ? 'Token Trend' : 'Token 消耗趋势'}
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

              <UsageDistribution
                summary={summary}
                loading={loading}
                groupBy={groupBy}
                onGroupByChange={setGroupBy}
                groupTabs={visibleGroupTabs}
                splitBy={splitBy}
                seriesIndexByKey={seriesIndexByKey}
                locale={locale}
                theme={theme}
              />
            </div>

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

            <UsageObservabilityPanel
              mode="summary"
              data={obs.data}
              loading={obs.loading}
              error={obs.error}
              locale={locale}
              onOpenFullView={() => setViewTab('observability')}
            />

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
          </>
        )}
      </div>
    </div>
  );
}
