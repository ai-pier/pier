import { useState } from 'react';
import type { QuotaWindow } from '@ai-pier/core';
import type { UsageLocale } from './format.ts';
import { quotaExactTime, quotaMetricLabel } from './quota-format.ts';
import {
  compactWindowLabel,
  formatResetCompact,
  quotaWindowTone,
  visiblePrimaryWindows,
} from './quota-display.ts';
import { ChevronIcon } from './icons.tsx';

function hasValidReset(resetIso: string | undefined): resetIso is string {
  return Boolean(resetIso && Number.isFinite(Date.parse(resetIso)));
}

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
  const shortLabel = compactWindowLabel(window.label, locale);
  const isDisabled = window.state === 'disabled';
  const isExhausted = window.state === 'exhausted';
  const resetsAt = hasValidReset(window.resetsAt) ? window.resetsAt : undefined;
  const resetTitle = resetsAt ? quotaExactTime(resetsAt, locale) : undefined;

  if (isDisabled) {
    const disabledLabel = en ? 'Disabled' : '暂不生效';
    return (
      <li
        className="pier-qw-row is-disabled"
        data-window-id={window.id}
        data-window-state="disabled"
        title={window.label}
        aria-label={`${window.label} · ${disabledLabel}`}
      >
        <div className="pier-qw-top">
          <span className="pier-qw-name" title={window.label}>
            {shortLabel}
          </span>
          <span className="pier-qw-state is-disabled" data-testid="quota-window-disabled">
            {disabledLabel}
          </span>
        </div>
        <div className="pier-qw-track is-disabled" aria-hidden="true" />
        <div className="pier-qw-foot">
          {resetsAt ? (
            <time dateTime={resetsAt} title={resetTitle}>
              {formatResetCompact(resetsAt, now, locale)}
            </time>
          ) : (
            <span className="pier-qw-muted-note" title={window.label}>
              {en ? 'Inactive' : '当前未启用'}
            </span>
          )}
        </div>
      </li>
    );
  }

  const percent = window.metric.kind === 'percent' ? window.metric.remainingPercent : undefined;
  const tone = isExhausted ? 'critical' : percent === undefined ? 'good' : quotaWindowTone(percent);
  const showFoot = Boolean(resetsAt) || percent === undefined || isExhausted;
  return (
    <li
      className="pier-qw-row"
      data-window-id={window.id}
      data-window-state={window.state ?? undefined}
      data-metric="remaining"
    >
      <div className="pier-qw-top">
        <span className="pier-qw-name" title={window.label}>
          {shortLabel}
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
      {showFoot && (
        <div className="pier-qw-foot">
          {resetsAt && (
            <time dateTime={resetsAt} title={resetTitle}>
              {formatResetCompact(resetsAt, now, locale)}
            </time>
          )}
          {percent === undefined && (
            <span className="pier-qw-amount">{quotaMetricLabel(window.metric, locale)}</span>
          )}
          {isExhausted && (
            <span className="pier-qw-state is-critical">{en ? 'Exhausted' : '已耗尽'}</span>
          )}
        </div>
      )}
    </li>
  );
}

/**
 * Directly visible quota windows: compact 2-column micro-bar grid when two or
 * more windows are shown, with up to four primary cells and the remainder
 * behind an explicit expand control.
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
      <ul
        className={`pier-qw-list${shown.length >= 2 ? ' is-grid' : ''}`}
        data-count={shown.length}
      >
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
