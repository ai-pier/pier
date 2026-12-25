import { memo, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Message, TurnSummary } from '@ai-pier/core';
import { selectActivePlan, type ActivePlan } from '@ai-pier/core/timeline';
import type { PierLocale } from './primitives/shared.ts';
import { planDockHeadline, summarizePlanSteps } from './flow/plan-presentation.ts';
import type { FileLinkRef } from './flow/file-link.ts';
import { RichText } from './flow/RichText.tsx';
import { PlanProgressBar, PlanStatusGlyph, PlanStepList, StepIcon } from './flow/Steps.tsx';

export interface PlanDockProps {
  /** Session ID; switching sessions automatically collapses the dock back to its compact row. */
  sessionId?: string;
  messages: readonly Message[];
  turns?: readonly TurnSummary[];
  /** Pass the snapshot metadata when messages are paginated. */
  latestPlan?: ActivePlan;
  /** Animates the current step. Unfinished work remains visible while idle. */
  active: boolean;
  /** UI language (default `'zh'`). */
  locale?: PierLocale;
  /** Invoked when the user clicks a `file://` artifact link inside the plan note. */
  onOpenFile?: (ref: FileLinkRef) => void;
  className?: string;
}

export const PlanDock = memo(function PlanDock({
  sessionId,
  messages,
  turns,
  latestPlan,
  active,
  locale = 'zh',
  onOpenFile,
  className,
}: PlanDockProps) {
  const plan = useMemo(
    () => selectActivePlan(messages, { active, turns, latestPlan }),
    [messages, active, turns, latestPlan],
  );
  return plan ? (
    <Checklist
      key={sessionId}
      plan={plan}
      active={active}
      locale={locale}
      onOpenFile={onOpenFile}
      className={className}
    />
  ) : null;
});

function Checklist({
  plan,
  active,
  locale,
  onOpenFile,
  className,
}: {
  plan: ActivePlan;
  active: boolean;
  locale: PierLocale;
  onOpenFile?: (ref: FileLinkRef) => void;
  className?: string;
}) {
  const isEn = locale === 'en';
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const summary = summarizePlanSteps(plan.steps);
  const current = summary.currentStep ?? summary.firstFailedStep;
  const index = current ? plan.steps.indexOf(current) : -1;
  // Scroll only the inner list. Moving the viewport here would displace the editor.
  useLayoutEffect(() => {
    if (!open || !scroll.current) return;
    const list = scroll.current;
    const row = list.querySelectorAll<HTMLElement>('.flow-plan-item')[index];
    if (!row) {
      list.scrollTop = 0;
      return;
    }
    const offset = row.getBoundingClientRect().top - list.getBoundingClientRect().top;
    list.scrollTop += offset - Math.max(0, (list.clientHeight - row.offsetHeight) / 2);
  }, [open, index, current?.text]);
  const headline = planDockHeadline(summary, locale);
  const note = plan.text.trim();
  const leadState =
    summary.currentState ??
    (summary.failed
      ? 'failed'
      : summary.allDone
        ? 'completed'
        : summary.settledWithSkips
          ? 'skipped'
          : summary.cancelled
            ? 'cancelled'
            : 'unknown');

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
        onClick={() => setOpen(!open)}
      >
        <span className="flow-plan-dock-lead" data-plan-status={leadState} aria-hidden="true">
          <PlanStatusGlyph state={leadState} active={active} size={17} />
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
      <div id={panelId} className="flow-plan-dock-reveal" inert={!open} aria-hidden={!open}>
        <div className="flow-plan-dock-panel" data-testid="plan-dock-panel">
          <PlanProgressBar summary={summary} />
          <div className="flow-plan-dock-scroll" ref={scroll}>
            <PlanStepList steps={plan.steps} active={active} locale={locale} />
            {note && (
              <div className="flow-plan-note">
                <RichText text={plan.text} active={false} onOpenFile={onOpenFile} />
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
