import { useMemo, useState } from 'react';
import type { UsageHeatmapDay } from '../model.ts';
import { formatExactNumber, formatTokens, type UsageLocale } from './format.ts';

const MONTH_NAMES_EN = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];
const MONTH_NAMES_ZH = [
  '1月',
  '2月',
  '3月',
  '4月',
  '5月',
  '6月',
  '7月',
  '8月',
  '9月',
  '10月',
  '11月',
  '12月',
];

function dayOfWeekUtc(dateStr: string): number {
  const ms = Date.parse(`${dateStr}T00:00:00Z`);
  return Number.isFinite(ms) ? new Date(ms).getUTCDay() : 0;
}

export function ActivityHeatmap({
  days,
  locale,
}: {
  days: readonly UsageHeatmapDay[];
  locale: UsageLocale;
}) {
  const isEn = locale === 'en';
  const [hovered, setHovered] = useState<UsageHeatmapDay | null>(null);

  const { columns, monthLabels, activeDays } = useMemo(() => {
    if (!days.length) {
      return {
        columns: [] as Array<Array<UsageHeatmapDay | null>>,
        monthLabels: [] as Array<{ col: number; label: string }>,
        activeDays: 0,
      };
    }
    const firstDow = dayOfWeekUtc(days[0].date);
    const padded: Array<UsageHeatmapDay | null> = [
      ...Array.from({ length: firstDow }, () => null),
      ...days,
    ];
    const cols: Array<Array<UsageHeatmapDay | null>> = [];
    for (let i = 0; i < padded.length; i += 7) {
      const week = padded.slice(i, i + 7);
      while (week.length < 7) week.push(null);
      cols.push(week);
    }

    const months: Array<{ col: number; label: string }> = [];
    let lastMonth = -1;
    let lastCol = -4;
    cols.forEach((week, colIdx) => {
      const firstReal = week.find((d) => d !== null);
      if (!firstReal) return;
      const monthIdx = Number(firstReal.date.slice(5, 7)) - 1;
      if (monthIdx !== lastMonth && monthIdx >= 0 && monthIdx < 12) {
        if (colIdx - lastCol >= 3) {
          months.push({
            col: colIdx,
            label: isEn ? MONTH_NAMES_EN[monthIdx] : MONTH_NAMES_ZH[monthIdx],
          });
          lastCol = colIdx;
        }
        lastMonth = monthIdx;
      }
    });

    const active = days.filter((d) => d.totalTokens > 0).length;
    return { columns: cols, monthLabels: months, activeDays: active };
  }, [days, isEn]);

  const cellSize = 11;
  const gap = 3;
  const step = cellSize + gap;
  const leftMargin = 28;
  const topMargin = 18;
  const svgW = leftMargin + columns.length * step + 4;
  const svgH = topMargin + 7 * step + 4;

  const weekdayLabels = isEn
    ? [
        { row: 1, label: 'Mon' },
        { row: 3, label: 'Wed' },
        { row: 5, label: 'Fri' },
      ]
    : [
        { row: 1, label: '一' },
        { row: 3, label: '三' },
        { row: 5, label: '五' },
      ];

  return (
    <div className="pier-usage-heatmap-wrap">
      <div className="pier-usage-heatmap-meta">
        <span className="pier-usage-muted">
          {hovered
            ? `${hovered.date} · ${formatExactNumber(hovered.totalTokens)} tokens (${hovered.callCount} ${isEn ? 'calls' : '次调用'})`
            : isEn
              ? `${activeDays} active days in the last 53 weeks`
              : `近 53 周内活跃 ${activeDays} 天`}
        </span>
        <span className="pier-usage-heatmap-scale" aria-hidden="true">
          <span>{isEn ? 'Less' : '少'}</span>
          {[0, 1, 2, 3, 4].map((lvl) => (
            <i key={lvl} className={`pier-usage-heat-swatch lvl-${lvl}`} />
          ))}
          <span>{isEn ? 'More' : '多'}</span>
        </span>
      </div>

      <div className="pier-usage-heatmap-scroll">
        <svg
          width={svgW}
          height={svgH}
          viewBox={`0 0 ${svgW} ${svgH}`}
          className="pier-usage-heatmap-svg"
          role="img"
          aria-label={isEn ? '53-week token usage heatmap' : '53 周日历热力图'}
          onMouseLeave={() => setHovered(null)}
        >
          {monthLabels.map((m) => (
            <text
              key={`${m.col}-${m.label}`}
              x={leftMargin + m.col * step}
              y={11}
              className="pier-usage-axis-label"
            >
              {m.label}
            </text>
          ))}
          {weekdayLabels.map((w) => (
            <text
              key={w.row}
              x={leftMargin - 6}
              y={topMargin + w.row * step + 9}
              textAnchor="end"
              className="pier-usage-axis-label"
            >
              {w.label}
            </text>
          ))}
          {columns.map((week, colIdx) =>
            week.map((day, rowIdx) => {
              if (!day) return null;
              return (
                <rect
                  key={day.date}
                  x={leftMargin + colIdx * step}
                  y={topMargin + rowIdx * step}
                  width={cellSize}
                  height={cellSize}
                  rx={2.5}
                  className={`pier-usage-heat-cell lvl-${day.level}`}
                  onMouseEnter={() => setHovered(day)}
                >
                  <title>{`${day.date}: ${formatTokens(day.totalTokens)} (${day.callCount})`}</title>
                </rect>
              );
            }),
          )}
        </svg>
      </div>
    </div>
  );
}
