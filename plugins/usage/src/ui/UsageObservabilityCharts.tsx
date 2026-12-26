import { useState } from 'react';
import type { UsageObservabilityWeekBucket } from '../observability-model.ts';
import { formatExactNumber, formatTokens, type UsageLocale } from './format.ts';

function niceMax(value: number): number {
  if (value <= 0) return 100;
  const exp = Math.floor(Math.log10(value));
  const base = Math.pow(10, exp);
  const norm = value / base;
  const nice = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
  return nice * base;
}

function shortDate(isoDate: string): string {
  return isoDate.length >= 10 ? isoDate.slice(5, 10) : isoDate;
}

function formatRatePct(rate: number | null): string {
  return rate === null ? '—' : `${(rate * 100).toFixed(1)}%`;
}

export function WeeklyCacheHitChart({
  weeks,
  locale,
}: {
  weeks: readonly UsageObservabilityWeekBucket[];
  locale: UsageLocale;
}) {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const isEn = locale === 'en';

  const hasData = weeks.some((w) => w.calls > 0);
  if (!hasData) {
    return (
      <div className="pier-usage-empty">
        {isEn ? 'No calls recorded in the selected weeks.' : '所选周度窗口内暂无调用数据。'}
      </div>
    );
  }

  const width = 540;
  const height = 212;
  const padL = 44;
  const padR = 16;
  const padT = 16;
  const padB = 30;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const count = weeks.length;
  const slotW = plotW / Math.max(count, 1);
  const barW = Math.max(8, Math.min(26, slotW * 0.44));
  const xStep = Math.max(1, Math.ceil(count / 6));

  const yForRate = (r: number) => padT + plotH * (1 - Math.max(0, Math.min(1, r)));
  const ref90Y = yForRate(0.9);

  const lineSegments: string[] = [];
  let currentPath = '';
  weeks.forEach((w, idx) => {
    if (w.cacheHitRate === null) {
      if (currentPath) {
        lineSegments.push(currentPath);
        currentPath = '';
      }
      return;
    }
    const cx = padL + idx * slotW + slotW / 2;
    const cy = yForRate(w.cacheHitRate);
    currentPath += currentPath
      ? ` L ${cx.toFixed(1)} ${cy.toFixed(1)}`
      : `M ${cx.toFixed(1)} ${cy.toFixed(1)}`;
  });
  if (currentPath) lineSegments.push(currentPath);

  const hovered = hoveredIdx !== null ? weeks[hoveredIdx] : undefined;

  return (
    <div className="pu-obs-chart-wrap" onMouseLeave={() => setHoveredIdx(null)}>
      <div className="pu-obs-svg-shell">
        <svg
          className="pu-obs-svg"
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-label={isEn ? 'Weekly cache hit rate trend' : '按周缓存命中率趋势图'}
          data-testid="obs-chart-cache-hit"
        >
          {[0, 0.25, 0.5, 0.75, 1].map((tick) => {
            const y = yForRate(tick);
            return (
              <g key={tick}>
                <line x1={padL} x2={width - padR} y1={y} y2={y} className="pier-usage-grid-line" />
                <text x={padL - 7} y={y + 3.5} textAnchor="end" className="pier-usage-axis-label">
                  {Math.round(tick * 100)}%
                </text>
              </g>
            );
          })}

          <line x1={padL} x2={width - padR} y1={ref90Y} y2={ref90Y} className="pu-obs-ref-line" />
          <text x={width - padR - 2} y={ref90Y - 4} textAnchor="end" className="pu-obs-ref-label">
            90%
          </text>

          {weeks.map((w, idx) => {
            const cx = padL + idx * slotW + slotW / 2;
            const isHovered = hoveredIdx === idx;
            const barH = w.cacheHitRate !== null ? Math.max(2, w.cacheHitRate * plotH) : 0;
            const showTick = idx % xStep === 0 || idx === count - 1;
            return (
              <g key={w.weekStart} className="pu-obs-col" onMouseEnter={() => setHoveredIdx(idx)}>
                <rect
                  x={padL + idx * slotW}
                  y={padT}
                  width={slotW}
                  height={plotH}
                  fill={isHovered ? 'var(--pier-usage-hover-col)' : 'transparent'}
                />
                {w.cacheHitRate !== null && (
                  <rect
                    x={cx - barW / 2}
                    y={padT + plotH - barH}
                    width={barW}
                    height={barH}
                    rx={3}
                    className={w.isCurrentWeek ? 'pu-obs-bar-hit is-current' : 'pu-obs-bar-hit'}
                  />
                )}
                {showTick && (
                  <text x={cx} y={height - 8} textAnchor="middle" className="pier-usage-axis-label">
                    {shortDate(w.weekStart)}
                  </text>
                )}
              </g>
            );
          })}

          {lineSegments.map((d, i) => (
            <path key={i} d={d} className="pu-obs-line-hit" fill="none" />
          ))}

          {weeks.map((w, idx) => {
            if (w.cacheHitRate === null) return null;
            const cx = padL + idx * slotW + slotW / 2;
            const cy = yForRate(w.cacheHitRate);
            return (
              <circle
                key={w.weekStart}
                cx={cx}
                cy={cy}
                r={hoveredIdx === idx ? 4.5 : 3.2}
                className={w.isCurrentWeek ? 'pu-obs-dot-hit is-current' : 'pu-obs-dot-hit'}
              />
            );
          })}
        </svg>

        {hovered && hoveredIdx !== null && (
          <div
            className="pier-usage-tooltip"
            style={{
              left: `${Math.min(72, Math.max(22, ((hoveredIdx + 0.5) / count) * 100))}%`,
            }}
          >
            <div className="pier-usage-tooltip-title">
              {shortDate(hovered.weekStart)} ~ {shortDate(hovered.weekEnd)}
              {hovered.isCurrentWeek ? (isEn ? ' (This wk)' : '（本周）') : ''}
            </div>
            <div className="pier-usage-tooltip-row is-total">
              <span>{isEn ? 'Cache Hit' : '缓存命中率'}</span>
              <span className="mono">{formatRatePct(hovered.cacheHitRate)}</span>
            </div>
            <div className="pier-usage-tooltip-row">
              <span>{isEn ? 'Cache Write' : '缓存写入占比'}</span>
              <span className="mono">{formatRatePct(hovered.cacheWriteRate)}</span>
            </div>
            <div className="pier-usage-tooltip-row">
              <span>{isEn ? 'Calls' : '调用次数'}</span>
              <span className="mono">{formatExactNumber(hovered.calls)}</span>
            </div>
          </div>
        )}
      </div>

      <div className="pier-usage-legend" role="list">
        <span className="pier-usage-legend-item" role="listitem">
          <i className="pier-usage-dot pu-obs-swatch-hit" />
          <span>{isEn ? 'Cache Hit Rate' : '缓存命中率'}</span>
        </span>
        <span className="pier-usage-legend-item" role="listitem">
          <i className="pu-obs-swatch-ref" />
          <span>{isEn ? '90% Reference' : '90% 参考线'}</span>
        </span>
      </div>
    </div>
  );
}

export function WeeklyAvgInputChart({
  weeks,
  locale,
}: {
  weeks: readonly UsageObservabilityWeekBucket[];
  locale: UsageLocale;
}) {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const isEn = locale === 'en';

  const hasData = weeks.some((w) => w.calls > 0);
  if (!hasData) {
    return (
      <div className="pier-usage-empty">
        {isEn ? 'No calls recorded in the selected weeks.' : '所选周度窗口内暂无调用数据。'}
      </div>
    );
  }

  const width = 540;
  const height = 212;
  const padL = 52;
  const padR = 16;
  const padT = 16;
  const padB = 30;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const count = weeks.length;
  const slotW = plotW / Math.max(count, 1);
  const barW = Math.max(8, Math.min(24, slotW * 0.42));
  const xStep = Math.max(1, Math.ceil(count / 6));

  const maxVal = niceMax(
    Math.max(...weeks.map((w) => Math.max(w.avgInputPerCall, w.avgUncachedInputPerCall)), 100),
  );
  const yForVal = (val: number) => padT + plotH * (1 - Math.max(0, Math.min(1, val / maxVal)));

  const buildPath = (pick: (w: UsageObservabilityWeekBucket) => number): string[] => {
    const segs: string[] = [];
    let cur = '';
    weeks.forEach((w, idx) => {
      if (w.calls <= 0) {
        if (cur) {
          segs.push(cur);
          cur = '';
        }
        return;
      }
      const cx = padL + idx * slotW + slotW / 2;
      const cy = yForVal(pick(w));
      cur += cur ? ` L ${cx.toFixed(1)} ${cy.toFixed(1)}` : `M ${cx.toFixed(1)} ${cy.toFixed(1)}`;
    });
    if (cur) segs.push(cur);
    return segs;
  };

  const uncachedPaths = buildPath((w) => w.avgUncachedInputPerCall);
  const hovered = hoveredIdx !== null ? weeks[hoveredIdx] : undefined;

  return (
    <div className="pu-obs-chart-wrap" onMouseLeave={() => setHoveredIdx(null)}>
      <div className="pu-obs-svg-shell">
        <svg
          className="pu-obs-svg"
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-label={isEn ? 'Weekly average input tokens per call' : '按周单次平均输入趋势图'}
          data-testid="obs-chart-avg-input"
        >
          {[0, 0.25, 0.5, 0.75, 1].map((f) => {
            const val = Math.round(maxVal * f);
            const y = padT + plotH * (1 - f);
            return (
              <g key={f}>
                <line x1={padL} x2={width - padR} y1={y} y2={y} className="pier-usage-grid-line" />
                <text x={padL - 7} y={y + 3.5} textAnchor="end" className="pier-usage-axis-label">
                  {formatTokens(val)}
                </text>
              </g>
            );
          })}

          {weeks.map((w, idx) => {
            const cx = padL + idx * slotW + slotW / 2;
            const isHovered = hoveredIdx === idx;
            const barH = w.calls > 0 ? Math.max(2, (w.avgInputPerCall / maxVal) * plotH) : 0;
            const showTick = idx % xStep === 0 || idx === count - 1;
            return (
              <g key={w.weekStart} className="pu-obs-col" onMouseEnter={() => setHoveredIdx(idx)}>
                <rect
                  x={padL + idx * slotW}
                  y={padT}
                  width={slotW}
                  height={plotH}
                  fill={isHovered ? 'var(--pier-usage-hover-col)' : 'transparent'}
                />
                {w.calls > 0 && (
                  <rect
                    x={cx - barW / 2}
                    y={padT + plotH - barH}
                    width={barW}
                    height={barH}
                    rx={3}
                    className={w.isCurrentWeek ? 'pu-obs-bar-input is-current' : 'pu-obs-bar-input'}
                  />
                )}
                {showTick && (
                  <text x={cx} y={height - 8} textAnchor="middle" className="pier-usage-axis-label">
                    {shortDate(w.weekStart)}
                  </text>
                )}
              </g>
            );
          })}

          {uncachedPaths.map((d, i) => (
            <path key={i} d={d} className="pu-obs-line-uncached" fill="none" />
          ))}

          {weeks.map((w, idx) => {
            if (w.calls <= 0) return null;
            const cx = padL + idx * slotW + slotW / 2;
            const cy = yForVal(w.avgUncachedInputPerCall);
            return (
              <circle
                key={w.weekStart}
                cx={cx}
                cy={cy}
                r={hoveredIdx === idx ? 4.5 : 3.2}
                className="pu-obs-dot-uncached"
              />
            );
          })}
        </svg>

        {hovered && hoveredIdx !== null && (
          <div
            className="pier-usage-tooltip"
            style={{
              left: `${Math.min(72, Math.max(22, ((hoveredIdx + 0.5) / count) * 100))}%`,
            }}
          >
            <div className="pier-usage-tooltip-title">
              {shortDate(hovered.weekStart)} ~ {shortDate(hovered.weekEnd)}
            </div>
            <div className="pier-usage-tooltip-row is-total">
              <span>{isEn ? 'Avg Total In' : '单次总输入'}</span>
              <span className="mono">{formatTokens(hovered.avgInputPerCall)}</span>
            </div>
            <div className="pier-usage-tooltip-row">
              <span>{isEn ? 'Avg Uncached' : '单次非缓存'}</span>
              <span className="mono">{formatTokens(hovered.avgUncachedInputPerCall)}</span>
            </div>
            <div className="pier-usage-tooltip-row">
              <span>{isEn ? 'Avg Output' : '单次输出'}</span>
              <span className="mono">{formatTokens(hovered.avgOutputPerCall)}</span>
            </div>
          </div>
        )}
      </div>

      <div className="pier-usage-legend" role="list">
        <span className="pier-usage-legend-item" role="listitem">
          <i className="pier-usage-dot pu-obs-swatch-input" />
          <span>{isEn ? 'Avg Total Input / Call' : '单次平均总输入'}</span>
        </span>
        <span className="pier-usage-legend-item" role="listitem">
          <i className="pier-usage-dot pu-obs-swatch-uncached" />
          <span>{isEn ? 'Avg Uncached Input / Call' : '单次平均非缓存输入'}</span>
        </span>
      </div>
    </div>
  );
}
