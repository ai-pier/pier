import type { UsageCoverageSnapshot, UsagePaceSnapshot, UsageTokenMetrics } from '../model.ts';
import { formatExactNumber, formatPercent, formatTokens } from './format.ts';
import type { UsageLocale } from './format.ts';

export interface FleetCountsLike {
  total: number;
  online: number;
  cachedOffline: number;
  errored: number;
}

export function UsageKpiGrid({
  totals,
  pace,
  coverage,
  isMultiDevice,
  fleetCounts,
  locale,
}: {
  totals?: UsageTokenMetrics;
  pace?: UsagePaceSnapshot;
  coverage?: UsageCoverageSnapshot;
  isMultiDevice: boolean;
  fleetCounts: FleetCountsLike;
  locale: UsageLocale;
}) {
  const isEn = locale === 'en';
  return (
    <section
      className="pier-usage-kpi-grid pier-usage-kpi-strip"
      aria-label={isEn ? 'Key metrics' : '核心指标'}
      data-testid="usage-kpi-strip"
    >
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
        <span className="pier-usage-kpi-value">{pace ? formatTokens(pace.todayTokens) : '—'}</span>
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
            ? isMultiDevice && fleetCounts.total > 1
              ? isEn
                ? `${fleetCounts.total} devices · ${coverage.runtimesScanned.length} runtimes · ${coverage.filesTracked} files`
                : `${fleetCounts.total} 台设备 · ${coverage.runtimesScanned.length} 运行时 · ${coverage.filesTracked} 文件`
              : isEn
                ? `${coverage.runtimesScanned.length} runtimes · ${coverage.filesTracked} files`
                : `${coverage.runtimesScanned.length} 个运行时 · ${coverage.filesTracked} 个文件`
            : ' '}
        </span>
      </div>
    </section>
  );
}
