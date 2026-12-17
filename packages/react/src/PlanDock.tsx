import { useId, useMemo, useState } from 'react';
import type { Message, TurnSummary } from '@ai-pier/core';
import { selectActivePlan } from '@ai-pier/core/timeline';
import type { PierLocale } from './primitives/shared.ts';
import { planDockHeadline, summarizePlanSteps } from './flow/plan-presentation.ts';
import type { FileLinkRef } from './flow/file-link.ts';
import { RichText } from './flow/RichText.tsx';
import { PlanProgressBar, PlanStepList, StepIcon } from './flow/Steps.tsx';

export interface PlanDockProps {
  /** Session ID; switching sessions automatically collapses the dock back to its compact row. */
  sessionId?: string;
  messages: readonly Message[];
  turns?: readonly TurnSummary[];
  /** Only show while the session is actively running. */
  active: boolean;
  /** UI language (default `'zh'`). */
  locale?: PierLocale;
  /** Invoked when the user clicks a `file://` artifact link inside the plan note. */
  onOpenFile?: (ref: FileLinkRef) => void;
  className?: string;
}

export function PlanDock({
  sessionId,
  messages,
  turns,
  active,
  locale = 'zh',
  onOpenFile,
  className,
}: PlanDockProps) {
  const isEn = locale === 'en';
  const panelId = useId();
  const [expandedKey, setExpandedKey] = useState<string | null>(null);

  const plan = useMemo(
    () => selectActivePlan(messages, { active, turns }),
    [messages, active, turns],
  );

  if (!plan) return null;

  const planKey = `${sessionId ?? ''}:${plan.exchangeId}`;
  const open = expandedKey === planKey;
  const summary = summarizePlanSteps(plan.steps);
  const headline = planDockHeadline(summary, locale);
  const note = plan.text.trim();
  const leadState =
    summary.inProgress > 0
      ? 'in_progress'
      : summary.failed > 0
        ? 'failed'
        : summary.allDone
          ? 'completed'
          : 'pending';

  return (
    <section
      data-pier-ui=""
      data-plan-dock=""
      data-testid="plan-dock"
      data-expanded={open ? 'true' : 'false'}
      className={className ? `flow-plan-dock ${className}` : 'flow-plan-dock'}
      aria-label={isEn ? 'Active steps progress' : '当前步骤进度'}
    >
      <button
        type="button"
        className="flow-plan-dock-bar"
        data-testid="plan-dock-toggle"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setExpandedKey((current) => (current === planKey ? null : planKey))}
      >
        <span className="flow-plan-dock-lead" data-plan-status={leadState} aria-hidden="true">
          {summary.inProgress > 0 ? (
            <span className="flow-plan-spinner" />
          ) : (
            <StepIcon name="checklist" size={14} />
          )}
        </span>
        <span className="flow-plan-dock-count" data-testid="plan-dock-count">
          {summary.completed}/{summary.total}
        </span>
        <span className="flow-plan-dock-summary" data-testid="plan-dock-current" title={headline}>
          {headline}
        </span>
        {summary.failed > 0 && (
          <span className="flow-plan-dock-flag is-failed">
            {isEn ? `${summary.failed} failed` : `${summary.failed} 失败`}
          </span>
        )}
        {summary.skipped > 0 && open && (
          <span className="flow-plan-dock-flag is-skipped">
            {isEn ? `${summary.skipped} skipped` : `${summary.skipped} 跳过`}
          </span>
        )}
        <span className="flow-plan-dock-chevron" aria-hidden="true">
          <StepIcon name="chevron" size={13} />
        </span>
      </button>
      {open && (
        <div id={panelId} className="flow-plan-dock-panel" data-testid="plan-dock-panel">
          <PlanProgressBar summary={summary} />
          <div className="flow-plan-dock-scroll">
            {note && (
              <div className="flow-plan-note">
                <RichText text={plan.text} active={false} onOpenFile={onOpenFile} />
              </div>
            )}
            <PlanStepList steps={plan.steps} active={true} locale={locale} />
          </div>
        </div>
      )}
    </section>
  );
}
