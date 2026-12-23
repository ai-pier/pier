import { useEffect, useMemo, useRef, useState } from 'react';
import type { Chart } from 'chart.js';
import { MarkdownTable } from './MarkdownTable.tsx';
import { rows, string, type CardItem, type Series } from './view-data.ts';

// Persona's documented chart series and named role colors (UI version 6).
const palette = ['#0285ff', '#1baf7a', '#6250d6', '#e87ba4'];
const hues: Readonly<Record<string, string>> = {
  red: '#e3474c',
  orange: '#d25d04',
  amber: '#b57a00',
  yellow: '#9c8500',
  green: '#189a4d',
  teal: '#0f8a9c',
  blue: '#0285ff',
  indigo: '#5b5bd6',
  purple: '#9a4fd0',
  pink: '#d6407f',
  gray: '#7c8087',
};
const tones: Readonly<Record<string, string>> = {
  positive: '#0e6e34',
  caution: '#9c4700',
  danger: '#b42b33',
  neutral: '#696a73',
};
const lookup = (colors: Readonly<Record<string, string>>, key?: string) =>
  key && Object.hasOwn(colors, key) ? colors[key] : undefined;
const slices = [...palette, hues.teal, hues.amber, hues.indigo, hues.orange];
export function CardChart({ item }: { item: CardItem }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [error, setError] = useState('');
  const series = useMemo(
    (): Series[] =>
      rows(item.series)
        .map((s) => ({
          name: string(s.name),
          tone: string(s.tone),
          color: string(s.color),
          points: rows(s.points).flatMap((p) =>
            typeof p.value === 'number' && Number.isFinite(p.value)
              ? [{ label: string(p.label), value: p.value, display: string(p.display) }]
              : [],
          ),
        }))
        .filter((s) => s.points.length),
    [item],
  );
  const kind = item.kind === 'donut' ? 'doughnut' : item.kind === 'line' ? 'line' : 'bar';
  useEffect(() => {
    const target = canvas.current;
    if (!target || !series.length) return;
    let disposed = false;
    let chart: Chart | undefined;
    setError('');
    void import('chart.js/auto')
      .then(({ default: ChartJS }) => {
        if (disposed) return;
        let paletteSlot = 0;
        const colors = series.map(
          (s) =>
            lookup(hues, s.color) ??
            (s.tone
              ? (lookup(tones, s.tone) ?? tones.neutral)
              : palette[paletteSlot++ % palette.length]),
        );
        chart = new ChartJS(target, {
          type: kind,
          data: {
            labels: series[0].points.map((p) => p.label),
            datasets: series.map((s, i) => ({
              label: s.name || string(item.label) || string(item.unit),
              data: s.points.map((p) => p.value),
              borderColor: kind === 'doughnut' ? '#ffffff' : colors[i],
              backgroundColor:
                kind === 'doughnut'
                  ? s.points.map((_, j) =>
                      j === 0 && lookup(hues, s.color) ? hues[s.color!] : slices[j % slices.length],
                    )
                  : colors[i],
              borderWidth: kind === 'line' ? 2 : 1,
            })),
          },
          options: {
            animation: false,
            responsive: true,
            maintainAspectRatio: false,
            plugins: { legend: { display: series.length > 1 || kind === 'doughnut' } },
            ...(kind === 'doughnut'
              ? {}
              : { scales: { x: { stacked: !!item.stacked }, y: { stacked: !!item.stacked } } }),
          },
        });
      })
      .catch(() => {
        if (!disposed) setError('图表绘制失败，可查看下方数据。');
      });
    return () => {
      disposed = true;
      chart?.destroy();
    };
  }, [item, series, kind]);
  return (
    <figure className="flow-chart" aria-label={string(item.label) || '图表'}>
      {error ? (
        <p role="status">{error}</p>
      ) : (
        <div className="flow-canvas">
          <canvas ref={canvas} aria-hidden="true" />
        </div>
      )}
      {(string(item.center) || string(item.detail)) && (
        <figcaption>
          {[string(item.center), string(item.detail)].filter(Boolean).join(' · ')}
        </figcaption>
      )}
      <details>
        <summary>图表数据</summary>
        <MarkdownTable>
          <thead>
            <tr>
              <th>数据项</th>
              <th>数值</th>
            </tr>
          </thead>
          <tbody>
            {series.flatMap((s, i) =>
              s.points.map((p, j) => (
                <tr key={i + '-' + j}>
                  <th>{[s.name, p.label].filter(Boolean).join(' · ')}</th>
                  <td>{p.display || p.value + (item.unit ? ' ' + string(item.unit) : '')}</td>
                </tr>
              )),
            )}
          </tbody>
        </MarkdownTable>
      </details>
    </figure>
  );
}
