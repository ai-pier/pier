import { useId, useState } from 'react';
import type { ActivityWaitItem } from '@ai-pier/core';
import { LiveClock } from './flow/LiveClock.tsx';
import {
  resolveWaitLocale,
  waitingPresentation,
  waitKindLabel,
  type WaitLocale,
} from './flow/waiting-presentation.ts';

export interface WaitingLineProps {
  waiting: readonly ActivityWaitItem[];
  locale?: WaitLocale;
  className?: string;
}

function WaitGlyph() {
  return (
    <span className="flow-waiting-glyph" aria-hidden="true">
      <span className="flow-waiting-dot" />
    </span>
  );
}

/**
 * Soft "Waiting for …" status line for outstanding subagents/tasks/timers.
 * It is intentionally independent of the running bar so an idle main turn can
 * still advertise background waits without locking the composer.
 */
export function WaitingLine({ waiting, locale, className }: WaitingLineProps) {
  const resolvedLocale = resolveWaitLocale(locale);
  const presentation = waitingPresentation(waiting, resolvedLocale);
  const [expanded, setExpanded] = useState(false);
  const regionId = useId();
  if (!presentation) return null;
  const expandable = waiting.length > 1 || waiting.some((item) => item.label || item.id);

  return (
    <div
      data-pier-ui=""
      data-waiting-line=""
      data-waiting-kinds={presentation.groups.map((group) => group.kind).join(' ')}
      data-waiting-count={presentation.total}
      className={className ? 'flow-waiting ' + className : 'flow-waiting'}
    >
      <span className="flow-waiting-sr-only" role="status">
        {presentation.headline}
      </span>
      <button
        type="button"
        className="flow-waiting-toggle"
        aria-expanded={expandable ? expanded : undefined}
        aria-controls={expandable ? regionId : undefined}
        title={presentation.description}
        onClick={expandable ? () => setExpanded((value) => !value) : undefined}
      >
        <WaitGlyph />
        <span className="flow-waiting-label">{presentation.headline}</span>
        {presentation.start !== undefined && (
          <LiveClock
            start={presentation.start}
            locale={resolvedLocale}
            className="flow-waiting-clock"
          />
        )}
        {expandable && (
          <span
            className={'flow-waiting-chevron' + (expanded ? ' is-open' : '')}
            aria-hidden="true"
          >
            ▾
          </span>
        )}
      </button>
      {expandable && expanded && (
        <ul id={regionId} className="flow-waiting-detail">
          {waiting.map((item, index) => {
            const start = item.since ? Date.parse(item.since) : NaN;
            const name = waitKindLabel(item.kind, resolvedLocale, item.count ?? 1);
            const title = item.label || item.id || name;
            return (
              <li key={item.id ?? item.label ?? index} data-waiting-kind={item.kind}>
                <span className="flow-waiting-detail-name">{title}</span>
                <span className="flow-waiting-detail-kind">{name}</span>
                {Number.isFinite(start) && (
                  <LiveClock start={start} locale={resolvedLocale} className="flow-waiting-clock" />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
