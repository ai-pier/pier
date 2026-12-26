import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import type { UsageClient } from '../client.ts';
import type {
  UsageObservabilityChannelRow,
  UsageObservabilityResponse,
} from '../observability-model.ts';
import { formatExactNumber, formatTokens, type UsageLocale, type UsageTheme } from './format.ts';
import { UsageObservabilityChannelTable } from './UsageObservabilityChannelTable.tsx';
import { WeeklyAvgInputChart, WeeklyCacheHitChart } from './UsageObservabilityCharts.tsx';

export type UsageObservabilityWeeks = 4 | 8 | 12;
export const USAGE_OBSERVABILITY_WEEK_OPTIONS: readonly UsageObservabilityWeeks[] = [4, 8, 12];

export interface UseObservabilityDataParams {
  api: UsageClient;
  weeks: UsageObservabilityWeeks;
  tz: string;
  device: string;
  channel: string;
  runtime: string;
  model: string;
  includeSubagents: boolean;
  refreshSignal: number;
  reloadSignal: number;
}

export function useObservabilityData({
  api,
  weeks,
  tz,
  device,
  channel,
  runtime,
  model,
  includeSubagents,
  refreshSignal,
  reloadSignal,
}: UseObservabilityDataParams) {
  const queryKey = JSON.stringify([weeks, tz, device, runtime, channel, model, includeSubagents]);
  const [cached, setCached] = useState<{ key: string; data: UsageObservabilityResponse | null }>({
    key: '',
    data: null,
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const lastConsumedRefreshRef = useRef(refreshSignal);

  const load = useCallback(
    async (signal: AbortSignal, forceRefresh: boolean) => {
      setLoading(true);
      setError('');
      try {
        const res = await api.observability(
          {
            weeks,
            tz,
            ...(device && { device }),
            ...(runtime && { runtime }),
            ...(channel && { channel }),
            ...(model && { model }),
            includeSubagents,
            ...(forceRefresh && { refresh: true }),
          },
          { signal },
        );
        if (signal.aborted) return;
        setCached({ key: queryKey, data: res });
      } catch (err) {
        if (signal.aborted) return;
        setCached((cur) => (cur.key === queryKey ? { key: queryKey, data: null } : cur));
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    },
    [api, queryKey, weeks, tz, device, runtime, channel, model, includeSubagents],
  );

  useEffect(() => {
    const forceRefresh = refreshSignal !== lastConsumedRefreshRef.current;
    lastConsumedRefreshRef.current = refreshSignal;
    const controller = new AbortController();
    void load(controller.signal, forceRefresh);
    return () => controller.abort();
  }, [load, refreshSignal, reloadSignal]);

  const data = cached.key === queryKey ? cached.data : null;
  return { data, loading, error };
}

export interface UsageObservabilityPanelProps {
  mode: 'summary' | 'full';
  data: UsageObservabilityResponse | null;
  loading: boolean;
  error?: string;
  locale: UsageLocale;
  onOpenFullView?: () => void;
}

const formatRate = (rate: number | null) => (rate === null ? '—' : `${(rate * 100).toFixed(1)}%`);
const formatDeltaPp = (d: number | null) =>
  d === null ? '' : `${d > 0 ? '+' : ''}${d.toFixed(1)}pp`;
const formatRatio = (r: number | null) => (r === null ? '' : `${r.toFixed(2)}x`);
const hitDeltaTone = (d: number | null) =>
  d === null ? '' : d <= -15 ? 'err' : d < -5 ? 'warn' : 'good';
const ratioTone = (r: number | null) =>
  r === null ? '' : r >= 2 ? 'err' : r >= 1.3 ? 'warn' : 'good';

export function UsageObservabilityWeeksSelect({
  weeks,
  locale,
  theme,
  onChange,
}: {
  weeks: UsageObservabilityWeeks;
  locale: UsageLocale;
  theme: UsageTheme;
  onChange(weeks: UsageObservabilityWeeks): void;
}) {
  const isEn = locale === 'en';
  return (
    <PierSelect
      className="pier-usage-select"
      variant="compact"
      locale={locale}
      theme={theme === 'dark' || theme === 'light' ? theme : undefined}
      ariaLabel={isEn ? 'Weeks window' : '统计周数'}
      title={isEn ? 'Weeks window' : '统计周数'}
      value={String(weeks)}
      onChange={(val) => onChange((Number(val) || 8) as UsageObservabilityWeeks)}
      testId="obs-filter-weeks"
      options={USAGE_OBSERVABILITY_WEEK_OPTIONS.map((w) => ({
        value: String(w),
        label: isEn ? `Last ${w} weeks` : `近 ${w} 周`,
      }))}
    />
  );
}

export function UsageViewTabs({
  viewTab,
  isEn,
  watchCount = 0,
  onChange,
}: {
  viewTab: 'overview' | 'observability';
  isEn: boolean;
  watchCount?: number;
  onChange(tab: 'overview' | 'observability'): void;
}) {
  return (
    <div className="pu-view-tabs">
      <div
        className="pier-usage-seg"
        role="tablist"
        aria-label={isEn ? 'Dashboard view' : '视图切换'}
        data-testid="usage-view-tabs"
      >
        <button
          type="button"
          role="tab"
          aria-selected={viewTab === 'overview'}
          className={viewTab === 'overview' ? 'is-active' : undefined}
          data-testid="usage-tab-overview"
          onClick={() => onChange('overview')}
        >
          {isEn ? 'Dashboard' : '大看板'}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={viewTab === 'observability'}
          className={viewTab === 'observability' ? 'is-active' : undefined}
          data-testid="usage-tab-observability"
          onClick={() => onChange('observability')}
        >
          <span>{isEn ? 'Performance' : '性能观测'}</span>
          {watchCount > 0 && (
            <span className="pu-obs-tab-badge" aria-hidden="true">
              {watchCount}
            </span>
          )}
        </button>
      </div>
    </div>
  );
}

export function UsageObservabilityPanel({
  mode,
  data,
  loading,
  error,
  locale,
  onOpenFullView,
}: UsageObservabilityPanelProps) {
  const isEn = locale === 'en';
  const [modelSearch, setModelSearch] = useState('');
  const [pinnedModel, setPinnedModel] = useState('');

  const watchCount = useMemo(
    () => (data?.channelBreakdown ?? []).filter((r) => r.status === 'watch').length,
    [data?.channelBreakdown],
  );

  const effectivePinnedModel = useMemo(() => {
    if (!pinnedModel) return '';
    return (data?.channelBreakdown ?? []).some((r) => r.model === pinnedModel) ? pinnedModel : '';
  }, [pinnedModel, data?.channelBreakdown]);

  useEffect(() => {
    if (pinnedModel && data && !data.channelBreakdown.some((r) => r.model === pinnedModel)) {
      setPinnedModel('');
    }
  }, [pinnedModel, data]);

  const visibleRows: UsageObservabilityChannelRow[] = useMemo(() => {
    const all = data?.channelBreakdown ?? [];
    const q = modelSearch.trim().toLowerCase();
    return all.filter((r) => {
      if (effectivePinnedModel && r.model !== effectivePinnedModel) return false;
      if (!q) return true;
      return (
        r.model.toLowerCase().includes(q) ||
        r.channelLabel.toLowerCase().includes(q) ||
        r.runtime.toLowerCase().includes(q)
      );
    });
  }, [data?.channelBreakdown, modelSearch, effectivePinnedModel]);

  const comp = data?.comparison;
  const basisNote = comp?.currentWeekLowSample
    ? isEn
      ? `Low sample (${comp.currentWeekCalls} calls) · ref ${comp.comparedWeekStart}`
      : `本周样本少（${comp.currentWeekCalls} 次）· 参考 ${comp.comparedWeekStart}`
    : comp
      ? isEn
        ? `vs prev wk (${comp.previousWeekStart})`
        : `对比上周 (${comp.previousWeekStart})`
      : '';

  if (mode === 'summary') {
    if (!data && !loading && !error) return null;
    return (
      <section
        className="pier-usage-card pu-obs-summary-card"
        data-testid="usage-observability-summary-card"
      >
        <div className="pier-usage-card-head">
          <div className="pu-obs-summary-title-row">
            <h2 className="pier-usage-card-title">
              {isEn ? 'Performance & Cache Observability' : '性能与缓存观测'}
            </h2>
            {basisNote && <span className="pu-obs-tz-hint">{basisNote}</span>}
          </div>
          <div className="pu-obs-summary-actions">
            {watchCount > 0 && onOpenFullView && (
              <button
                type="button"
                className="pier-usage-pill is-warn pu-obs-watch-btn"
                onClick={onOpenFullView}
                data-testid="obs-summary-watch-btn"
              >
                {isEn ? `${watchCount} channel(s) to watch` : `${watchCount} 个通道需关注`}
              </button>
            )}
            {onOpenFullView && (
              <button
                type="button"
                className="pier-usage-btn pu-obs-expand-btn"
                onClick={onOpenFullView}
                data-testid="obs-summary-expand-btn"
              >
                {isEn ? 'Full trends & channels →' : '查看深度趋势与对照 →'}
              </button>
            )}
          </div>
        </div>

        {error && !data ? (
          <div
            className="pier-usage-error pu-obs-error"
            role="alert"
            data-testid="obs-summary-error"
          >
            {error}
          </div>
        ) : (
          <div className="pu-obs-summary-grid" data-testid="obs-summary-grid">
            <div className="pu-obs-summary-item" data-testid="obs-summary-cache-hit">
              <div className="pier-usage-kpi-label">
                <span>{isEn ? 'Cache Hit Rate' : '本周缓存命中率'}</span>
                {comp?.cacheHitRateDeltaPp !== null && comp?.cacheHitRateDeltaPp !== undefined && (
                  <span
                    className={`pier-usage-pill${hitDeltaTone(comp.cacheHitRateDeltaPp) ? ` is-${hitDeltaTone(comp.cacheHitRateDeltaPp)}` : ''}`}
                  >
                    {formatDeltaPp(comp.cacheHitRateDeltaPp)}
                  </span>
                )}
              </div>
              <div className="pu-obs-summary-val">
                {loading && !comp ? '…' : formatRate(comp?.comparedCacheHitRate ?? null)}
              </div>
            </div>

            <div className="pu-obs-summary-item" data-testid="obs-summary-uncached-input">
              <div className="pier-usage-kpi-label">
                <span>{isEn ? 'Avg Uncached / Call' : '单次平均非缓存输入'}</span>
                {comp?.avgUncachedInputRatio !== null &&
                  comp?.avgUncachedInputRatio !== undefined && (
                    <span
                      className={`pier-usage-pill${ratioTone(comp.avgUncachedInputRatio) ? ` is-${ratioTone(comp.avgUncachedInputRatio)}` : ''}`}
                    >
                      {formatRatio(comp.avgUncachedInputRatio)}
                    </span>
                  )}
              </div>
              <div className="pu-obs-summary-val">
                {loading && !comp ? '…' : formatTokens(comp?.comparedAvgUncachedInputPerCall ?? 0)}
              </div>
            </div>

            <div className="pu-obs-summary-item" data-testid="obs-summary-total-input">
              <div className="pier-usage-kpi-label">
                <span>{isEn ? 'Avg Input / Call' : '单次平均总输入'}</span>
                {comp?.avgInputRatio !== null && comp?.avgInputRatio !== undefined && (
                  <span
                    className={`pier-usage-pill${ratioTone(comp.avgInputRatio) ? ` is-${ratioTone(comp.avgInputRatio)}` : ''}`}
                  >
                    {formatRatio(comp.avgInputRatio)}
                  </span>
                )}
              </div>
              <div className="pu-obs-summary-val">
                {loading && !comp ? '…' : formatTokens(comp?.comparedAvgInputPerCall ?? 0)}
              </div>
            </div>

            <div className="pu-obs-summary-item" data-testid="obs-summary-cache-saved">
              <div className="pier-usage-kpi-label">
                <span>{isEn ? 'Cache Saved (Wk)' : '本周缓存节省 Token'}</span>
                {comp && (
                  <span className="pier-usage-pill">
                    {formatExactNumber(comp.currentWeekCalls)} {isEn ? 'calls' : '次'}
                  </span>
                )}
              </div>
              <div className="pu-obs-summary-val">
                {loading && !comp ? '…' : formatTokens(comp?.cacheSavedTokens ?? 0)}
              </div>
            </div>
          </div>
        )}
      </section>
    );
  }

  return (
    <div className="pu-obs-root" data-testid="usage-observability-panel">
      {error && (
        <div className="pier-usage-error pu-obs-error" role="alert" data-testid="obs-full-error">
          {error}
        </div>
      )}

      <section className="pier-usage-kpi-grid" data-testid="obs-kpi-grid">
        <div className="pier-usage-kpi-card" data-testid="obs-kpi-cache-hit">
          <div className="pier-usage-kpi-label">
            <span>{isEn ? 'Cache Hit Rate' : '缓存命中率'}</span>
            {comp?.cacheHitRateDeltaPp !== null && comp?.cacheHitRateDeltaPp !== undefined && (
              <span
                className={`pier-usage-pill${hitDeltaTone(comp.cacheHitRateDeltaPp) ? ` is-${hitDeltaTone(comp.cacheHitRateDeltaPp)}` : ''}`}
              >
                {formatDeltaPp(comp.cacheHitRateDeltaPp)}
              </span>
            )}
          </div>
          <div className="pier-usage-kpi-value">
            {loading && !comp ? '…' : formatRate(comp?.comparedCacheHitRate ?? null)}
          </div>
          <div className="pier-usage-kpi-sub" title={basisNote}>
            {basisNote || (isEn ? 'Weekly cache read / total input' : '缓存读取占总输入比例')}
          </div>
        </div>

        <div className="pier-usage-kpi-card" data-testid="obs-kpi-uncached-input">
          <div className="pier-usage-kpi-label">
            <span>{isEn ? 'Avg Uncached Input' : '单次平均非缓存输入'}</span>
            {comp?.avgUncachedInputRatio !== null && comp?.avgUncachedInputRatio !== undefined && (
              <span
                className={`pier-usage-pill${ratioTone(comp.avgUncachedInputRatio) ? ` is-${ratioTone(comp.avgUncachedInputRatio)}` : ''}`}
              >
                {formatRatio(comp.avgUncachedInputRatio)}
              </span>
            )}
          </div>
          <div className="pier-usage-kpi-value">
            {loading && !comp ? '…' : formatTokens(comp?.comparedAvgUncachedInputPerCall ?? 0)}
          </div>
          <div className="pier-usage-kpi-sub">
            {isEn ? 'Effective quota burn per call' : '直接反映单次调用额度消耗'}
          </div>
        </div>

        <div className="pier-usage-kpi-card" data-testid="obs-kpi-total-input">
          <div className="pier-usage-kpi-label">
            <span>{isEn ? 'Avg Total Input' : '单次平均总输入'}</span>
            {comp?.avgInputRatio !== null && comp?.avgInputRatio !== undefined && (
              <span
                className={`pier-usage-pill${ratioTone(comp.avgInputRatio) ? ` is-${ratioTone(comp.avgInputRatio)}` : ''}`}
              >
                {formatRatio(comp.avgInputRatio)}
              </span>
            )}
          </div>
          <div className="pier-usage-kpi-value">
            {loading && !comp ? '…' : formatTokens(comp?.comparedAvgInputPerCall ?? 0)}
          </div>
          <div className="pier-usage-kpi-sub">
            {isEn ? 'Monitors prompt & tool bloat' : '监控上下文与工具定义膨胀'}
          </div>
        </div>

        <div className="pier-usage-kpi-card" data-testid="obs-kpi-cache-saved">
          <div className="pier-usage-kpi-label">
            <span>{isEn ? 'Cache Saved (This Wk)' : '本周缓存节省 Token'}</span>
            {comp && (
              <span className="pier-usage-pill">
                {formatExactNumber(comp.currentWeekCalls)} {isEn ? 'calls' : '次'}
              </span>
            )}
          </div>
          <div className="pier-usage-kpi-value">
            {loading && !comp ? '…' : formatTokens(comp?.cacheSavedTokens ?? 0)}
          </div>
          <div className="pier-usage-kpi-sub">
            {comp?.currentWeekLowSample
              ? isEn
                ? `Last full wk: ${formatTokens(comp.comparedCacheSavedTokens)}`
                : `上周完整周节省 ${formatTokens(comp.comparedCacheSavedTokens)}`
              : isEn
                ? 'Tokens served from prompt cache'
                : '本周命中缓存读取总量'}
          </div>
        </div>
      </section>

      <div className="pu-obs-charts-grid">
        <section className="pier-usage-card">
          <div className="pier-usage-card-head">
            <h2 className="pier-usage-card-title">
              {isEn ? 'Weekly Cache Hit Rate' : '按周缓存命中率走势'}
            </h2>
          </div>
          <WeeklyCacheHitChart weeks={data?.weeks ?? []} locale={locale} />
        </section>

        <section className="pier-usage-card">
          <div className="pier-usage-card-head">
            <h2 className="pier-usage-card-title">
              {isEn ? 'Weekly Avg Input per Call' : '按周单次平均输入（总输入 vs 非缓存）'}
            </h2>
          </div>
          <WeeklyAvgInputChart weeks={data?.weeks ?? []} locale={locale} />
        </section>
      </div>

      <UsageObservabilityChannelTable
        rows={visibleRows}
        loading={loading}
        hasData={Boolean(data)}
        locale={locale}
        pinnedModel={effectivePinnedModel}
        modelSearch={modelSearch}
        onModelSearchChange={setModelSearch}
        onToggleModelPin={(m) => setPinnedModel((cur) => (cur === m ? '' : m))}
        onClearModelPin={() => setPinnedModel('')}
      />
    </div>
  );
}
