import { useState } from 'react';
import type { UsageTimeseriesBucket, UsageTimeseriesSeriesKey } from '../model.ts';
import {
  formatBucketTick,
  formatExactNumber,
  formatTokens,
  seriesColor,
  type UsageLocale,
  type UsageTheme,
} from './format.ts';

function niceMax(value: number): number {
  if (value <= 0) return 100;
  const exp = Math.floor(Math.log10(value));
  const base = Math.pow(10, exp);
  const norm = value / base;
  const nice = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
  return nice * base;
}

export function StackedBarChart({
  buckets,
  seriesKeys,
  granularity,
  locale,
  theme,
}: {
  buckets: readonly UsageTimeseriesBucket[];
  seriesKeys: readonly UsageTimeseriesSeriesKey[];
  granularity: 'hour' | 'day';
  locale: UsageLocale;
  theme: UsageTheme;
}) {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const isEn = locale === 'en';

  if (buckets.length === 0) {
    return (
      <div className="pier-usage-empty">
        {isEn ? 'No activity in this time range.' : '所选时间窗口内暂无用量记录。'}
      </div>
    );
  }

  const width = 680;
  const height = 188;
  const padLeft = 52;
  const padRight = 12;
  const padTop = 10;
  const padBottom = 26;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const maxVal = niceMax(Math.max(...buckets.map((b) => b.totals.totalTokens), 1));
  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => ({
    value: Math.round(maxVal * f),
    y: padTop + plotH * (1 - f),
  }));

  const count = buckets.length;
  const slotW = plotW / Math.max(count, 1);
  const barW = Math.max(2, Math.min(28, slotW * 0.68));
  const maxXLabels = 7;
  const xStep = Math.max(1, Math.ceil(count / maxXLabels));

  const effectiveSeries =
    seriesKeys.length > 0
      ? seriesKeys
      : [{ key: '__total__', label: isEn ? 'Total Tokens' : '总 Token' }];

  const hovered = hoveredIdx !== null ? buckets[hoveredIdx] : undefined;

  return (
    <div className="pier-usage-chart-wrap" onMouseLeave={() => setHoveredIdx(null)}>
      <div className="pier-usage-chart-svg-shell" data-testid="usage-trend-plot">
        <svg
          className="pier-usage-chart-svg"
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-label={isEn ? 'Token usage over time' : '分时 Token 用量柱状图'}
        >
          {yTicks.map((tick) => (
            <g key={tick.value}>
              <line
                x1={padLeft}
                x2={width - padRight}
                y1={tick.y}
                y2={tick.y}
                className="pier-usage-grid-line"
              />
              <text
                x={padLeft - 8}
                y={tick.y + 3.5}
                textAnchor="end"
                className="pier-usage-axis-label"
              >
                {formatTokens(tick.value)}
              </text>
            </g>
          ))}

          {buckets.map((bucket, idx) => {
            const cx = padLeft + idx * slotW + slotW / 2;
            const x = cx - barW / 2;
            const isHovered = hoveredIdx === idx;
            let currentTop = padTop + plotH;

            const segments: Array<{ key: string; y: number; h: number; color: string }> = [];
            if (seriesKeys.length > 0 && bucket.splits) {
              effectiveSeries.forEach((s, sIdx) => {
                const val = bucket.splits?.[s.key] ?? 0;
                if (val <= 0) return;
                const segH = Math.max(1, (val / maxVal) * plotH);
                currentTop -= segH;
                segments.push({
                  key: s.key,
                  y: Math.max(padTop, currentTop),
                  h: segH,
                  color: seriesColor(sIdx, s.key, theme),
                });
              });
            } else {
              const val = bucket.totals.totalTokens;
              if (val > 0) {
                const segH = Math.max(1, (val / maxVal) * plotH);
                segments.push({
                  key: '__total__',
                  y: padTop + plotH - segH,
                  h: segH,
                  color: seriesColor(0, '__total__', theme),
                });
              }
            }

            const showTick = idx % xStep === 0 || idx === count - 1;
            const hideLastOverlap =
              idx === count - 1 &&
              count > 1 &&
              (count - 1) % xStep !== 0 &&
              (count - 1) % xStep < xStep * 0.5;

            return (
              <g
                key={bucket.bucket}
                className="pier-usage-bar-col"
                onMouseEnter={() => setHoveredIdx(idx)}
              >
                <rect
                  x={padLeft + idx * slotW}
                  y={padTop}
                  width={slotW}
                  height={plotH}
                  fill={isHovered ? 'var(--pier-usage-hover-col)' : 'transparent'}
                />
                {segments.map((seg, segIdx) => (
                  <rect
                    key={seg.key}
                    data-trend-bar="true"
                    x={x}
                    y={seg.y}
                    width={barW}
                    height={seg.h}
                    rx={segIdx === segments.length - 1 ? Math.min(2.5, barW / 2) : 0}
                    fill={seg.color}
                    opacity={hoveredIdx !== null && !isHovered ? 0.55 : 0.94}
                  />
                ))}
                {showTick && !hideLastOverlap && (
                  <text x={cx} y={height - 8} textAnchor="middle" className="pier-usage-axis-label">
                    {formatBucketTick(bucket.bucket, granularity)}
                  </text>
                )}
              </g>
            );
          })}
        </svg>

        {hovered && hoveredIdx !== null && (
          <div
            className="pier-usage-tooltip"
            style={{
              left: `${Math.min(72, Math.max(8, ((hoveredIdx + 0.5) / count) * 100))}%`,
            }}
          >
            <div className="pier-usage-tooltip-title">{hovered.bucket}</div>
            <div className="pier-usage-tooltip-row is-total">
              <span>{isEn ? 'Total' : '总计'}</span>
              <span className="mono">{formatExactNumber(hovered.totals.totalTokens)}</span>
            </div>
            {seriesKeys.length > 0 && hovered.splits && (
              <div className="pier-usage-tooltip-splits">
                {effectiveSeries.map((s, sIdx) => {
                  const val = hovered.splits?.[s.key] ?? 0;
                  if (val <= 0) return null;
                  return (
                    <div key={s.key} className="pier-usage-tooltip-row">
                      <span className="pier-usage-tooltip-key">
                        <i
                          className="pier-usage-dot"
                          style={{ background: seriesColor(sIdx, s.key, theme) }}
                        />
                        {s.label}
                      </span>
                      <span className="mono">{formatTokens(val)}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {seriesKeys.length > 0 && (
        <div className="pier-usage-legend" role="list">
          {effectiveSeries.map((s, idx) => (
            <span key={s.key} className="pier-usage-legend-item" role="listitem" title={s.label}>
              <i
                className="pier-usage-dot"
                style={{ background: seriesColor(idx, s.key, theme) }}
              />
              <span className="pier-usage-legend-text">{s.label}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
