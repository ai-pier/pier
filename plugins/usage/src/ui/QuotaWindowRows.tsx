import { useState } from 'react';
import type { QuotaWindow } from '@ai-pier/core';
import type { UsageLocale } from './format.ts';
import { quotaMetricLabel } from './quota-format.ts';
import { formatResetShort, quotaWindowTone, visiblePrimaryWindows } from './quota-display.ts';
import { ChevronIcon } from './icons.tsx';

function WindowRow({
  window,
  now,
  locale,
}: {
  window: QuotaWindow;
  now: number;
  locale: UsageLocale;
}) {
  const en = locale === 'en';
  const percent = window.metric.kind === 'percent' ? window.metric.remainingPercent : undefined;
  const tone = percent === undefined ? 'good' : quotaWindowTone(percent);
  return (
    <li className="pier-qw-row" data-window-id={window.id}>
      <div className="pier-qw-top">
        <span className="pier-qw-name" title={window.label}>
          {window.label}
        </span>
        {percent !== undefined && (
          <span className={`pier-qw-pct is-${tone}`} data-testid="quota-window-percent">
            {Math.round(percent)}%
          </span>
        )}
      </div>
      {percent !== undefined && (
        <div
          role="progressbar"
          aria-label={window.label}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          aria-valuetext={quotaMetricLabel(window.metric, locale)}
          className="pier-qw-track"
          data-tone={tone}
        >
          <span style={{ width: `${Math.max(0, Math.min(100, percent))}%` }} />
        </div>
      )}
      <div className="pier-qw-foot">
        <time dateTime={window.resetsAt} title={window.resetsAt}>
          {formatResetShort(window.resetsAt, now, locale)}
        </time>
        {percent === undefined && (
          <span className="pier-qw-amount">{quotaMetricLabel(window.metric, locale)}</span>
        )}
        {window.state === 'exhausted' && (
          <span className="pier-qw-state is-critical">{en ? 'Exhausted' : '已耗尽'}</span>
        )}
      </div>
    </li>
  );
}

/**
 * Directly visible quota windows: up to four rich rows, with the remainder
 * behind an explicit expand control instead of hiding all windows by default.
 */
export function QuotaWindowRows({
  windows,
  now,
  locale = 'zh',
}: {
  windows: readonly QuotaWindow[];
  now: number;
  locale?: UsageLocale;
}) {
  const [expanded, setExpanded] = useState(false);
  const { primary, extraCount } = visiblePrimaryWindows(windows);
  const shown = expanded ? windows : primary;
  const en = locale === 'en';
  if (windows.length === 0) {
    return <p className="pier-qw-empty">{en ? 'No window quota data yet' : '暂无窗口额度数据'}</p>;
  }
  return (
    <div className="pier-qw-list-wrap">
      <ul className="pier-qw-list">
        {shown.map((window) => (
          <WindowRow key={window.id} window={window} now={now} locale={locale} />
        ))}
      </ul>
      {extraCount > 0 && (
        <button
          type="button"
          className="pier-qw-more"
          aria-expanded={expanded}
          data-testid="quota-windows-expand"
          onClick={() => setExpanded((value) => !value)}
        >
          <span>
            {expanded
              ? en
                ? 'Show fewer'
                : '收起'
              : en
                ? `Show ${extraCount} more`
                : `展开其余 ${extraCount} 项`}
          </span>
          <ChevronIcon className={expanded ? 'is-open' : undefined} />
        </button>
      )}
    </div>
  );
}
