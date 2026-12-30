import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import type { UsageGroupBy, UsageSplitBy, UsageSummaryResponse } from '../model.ts';
import {
  formatExactNumber,
  formatGroupLabel,
  formatPercent,
  formatTokens,
  seriesColor,
  type UsageLocale,
  type UsageTheme,
} from './format.ts';

export interface UsageDistributionProps {
  summary: UsageSummaryResponse | null;
  loading: boolean;
  groupBy: UsageGroupBy;
  onGroupByChange(value: UsageGroupBy): void;
  groupTabs: readonly UsageGroupBy[];
  splitBy: UsageSplitBy;
  seriesIndexByKey: ReadonlyMap<string, number>;
  locale: UsageLocale;
  theme: UsageTheme;
}

const TOP_LIMIT = 5;

export function UsageDistribution({
  summary,
  loading,
  groupBy,
  onGroupByChange,
  groupTabs,
  splitBy,
  seriesIndexByKey,
  locale,
  theme,
}: UsageDistributionProps) {
  const isEn = locale === 'en';
  const rows = (summary?.groups ?? []).slice(0, TOP_LIMIT);
  const maxShare = Math.max(...rows.map((r) => r.share), 0.01);

  return (
    <section
      className="pier-usage-card pier-usage-dist-card"
      data-testid="usage-distribution"
      aria-label={isEn ? 'Usage distribution' : '消耗分布'}
    >
      <div className="pier-usage-card-head">
        <h2 className="pier-usage-card-title">{isEn ? 'Distribution' : '消耗分布'}</h2>
        <PierSelect
          variant="compact"
          locale={locale}
          theme={theme === 'dark' || theme === 'light' ? theme : undefined}
          ariaLabel={isEn ? 'Distribution dimension' : '分布维度'}
          title={isEn ? 'Distribution dimension' : '分布维度'}
          value={groupBy}
          onChange={(next) => onGroupByChange(next as UsageGroupBy)}
          options={groupTabs.map((g) => ({
            value: g,
            label: formatGroupLabel(g, locale),
          }))}
        />
      </div>

      {rows.length === 0 ? (
        <div className="pier-usage-empty pier-usage-dist-empty">
          {loading
            ? isEn
              ? 'Loading…'
              : '加载中…'
            : isEn
              ? 'No usage data yet.'
              : '暂无消耗分布数据。'}
        </div>
      ) : (
        <ul className="pier-usage-dist-list">
          {rows.map((row, idx) => {
            const colorIdx =
              groupBy === splitBy && seriesIndexByKey.has(row.key)
                ? seriesIndexByKey.get(row.key)!
                : idx;
            const color = seriesColor(colorIdx, row.key, theme);
            const barWidth = Math.max(4, Math.round((row.share / maxShare) * 100));
            return (
              <li
                key={row.key}
                className="pier-usage-dist-row"
                data-testid="usage-distribution-row"
                title={`${row.label}: ${formatExactNumber(row.metrics.totalTokens)} (${formatPercent(row.share)})`}
              >
                <div className="pier-usage-dist-row-head">
                  <span className="pier-usage-dist-name">
                    <i
                      className="pier-usage-dot"
                      style={{ background: color }}
                      aria-hidden="true"
                    />
                    <span className="pier-usage-dist-label">{row.label}</span>
                  </span>
                  <span className="pier-usage-dist-values">
                    <span className="pier-usage-dist-tokens">
                      {formatTokens(row.metrics.totalTokens)}
                    </span>
                    <span className="pier-usage-dist-pct">{formatPercent(row.share)}</span>
                  </span>
                </div>
                <div className="pier-usage-dist-track" aria-hidden="true">
                  <span
                    className="pier-usage-dist-fill"
                    style={{ width: `${barWidth}%`, background: color }}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
