import { memo, useId, useState, type ReactNode } from 'react';
import type { TurnSummary } from '@ai-pier/core';
import { workDisclosureLabel } from './flow/run-presentation.ts';
import { resolveWaitLocale } from './flow/waiting-presentation.ts';
import { LiveClock } from './flow/LiveClock.tsx';

export interface WorkDisclosureProps {
  id: string;
  live: boolean;
  start?: number;
  duration?: number;
  status?: TurnSummary['status'];
  toolCount?: number;
  /** A source-specific phase such as waiting for an executor. */
  heading?: string;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  children?: ReactNode;
}

export const WorkDisclosure = memo(function WorkDisclosure({
  id,
  live,
  start,
  duration,
  status,
  toolCount = 0,
  heading,
  expanded: controlledExpanded,
  onExpandedChange,
  children,
}: WorkDisclosureProps) {
  const [localExpanded, setLocalExpanded] = useState(false);
  const region = useId();
  const expanded = controlledExpanded ?? localExpanded;
  const canExpand = children != null;
  const toggle = () => {
    const next = !expanded;
    if (controlledExpanded === undefined) setLocalExpanded(next);
    onExpandedChange?.(next);
  };
  const locale = resolveWaitLocale();
  const label = workDisclosureLabel(live, duration, heading, locale);
  return (
    <div
      data-pier-ui=""
      className="flow-work"
      data-testid="work-group"
      data-message-id={'work:' + id}
    >
      <button
        type="button"
        disabled={!canExpand}
        className="flow-work-toggle"
        aria-expanded={canExpand ? expanded : undefined}
        aria-controls={canExpand ? region : undefined}
        onClick={toggle}
      >
        {live && <span aria-hidden="true" className="flow-work-spinner" />}
        <span>{label}</span>
        {status === 'failed' && <span className="flow-work-error">执行失败</span>}
        {status === 'interrupted' && <span>已中断</span>}
        {status === 'incomplete' && <span className="flow-work-error">未完成</span>}
        {live && toolCount > 0 && <span className="flow-work-count">· 已执行 {toolCount} 步</span>}
        {live && start !== undefined && (
          <LiveClock start={start} locale={locale} className="flow-work-clock" />
        )}
        {canExpand && <span className="flow-work-chevron" aria-hidden="true" />}
      </button>
      {expanded && canExpand && (
        <div id={region} className="flow-work-history">
          {children}
        </div>
      )}
    </div>
  );
});
