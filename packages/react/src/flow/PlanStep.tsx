import { memo } from 'react';
import type { Presentation } from '@ai-pier/core';
import { normalizePlanStepStatus, type PlanStepItem } from '@ai-pier/core/timeline';
import type { PierLocale } from '../primitives/shared.ts';
import { RichText } from './RichText.tsx';
import { Disclosure, StepChevron, StepIcon } from './Steps.tsx';
import {
  planCompactFocus,
  planStepStatusLabel,
  summarizePlanSteps,
  type PlanStepState,
  type PlanSummary,
} from './plan-presentation.ts';

type Plan = Extract<Presentation, { kind: 'plan' }>;

export function PlanStatusGlyph({
  state,
  active,
  size = 14,
}: {
  state: PlanStepState;
  active: boolean;
  size?: number;
}) {
  if (state === 'in_progress') {
    return active ? (
      <span className="flow-plan-spinner" aria-hidden="true" />
    ) : (
      <StepIcon name="in_progress" size={size} />
    );
  }
  switch (state) {
    case 'completed':
      return <StepIcon name="completed" size={size} />;
    case 'pending':
      return <StepIcon name="pending" size={size} />;
    case 'skipped':
      return <StepIcon name="skipped" size={size} />;
    case 'failed':
      return <StepIcon name="failed" size={size} />;
    case 'cancelled':
      return <StepIcon name="interrupted" size={size} />;
    default:
      return <StepIcon name="unknown" size={size} />;
  }
}

export function PlanProgressBar({ summary }: { summary: PlanSummary }) {
  return (
    <div
      className="flow-plan-progress"
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={summary.total}
      aria-valuenow={summary.completed}
      aria-label={`${summary.completed} / ${summary.total}`}
    >
      {summary.completedPercent > 0 && (
        <span
          className="flow-plan-progress-seg is-completed"
          style={{ width: `${summary.completedPercent}%` }}
        />
      )}
      {summary.skippedPercent > 0 && (
        <span
          className="flow-plan-progress-seg is-skipped"
          style={{ width: `${summary.skippedPercent}%` }}
        />
      )}
      {summary.failedPercent > 0 && (
        <span
          className="flow-plan-progress-seg is-failed"
          style={{ width: `${summary.failedPercent}%` }}
        />
      )}
    </div>
  );
}

export function PlanStepList({
  steps,
  active,
  locale = 'zh',
}: {
  steps: readonly PlanStepItem[];
  active: boolean;
  locale?: PierLocale;
}) {
  return (
    <ol className="flow-plan-list">
      {steps.map((s, i) => {
        const state = normalizePlanStepStatus(s.status);
        const label = planStepStatusLabel(s.status, state, locale);
        return (
          <li key={i} className="flow-plan-item" data-plan-status={state}>
            <span
              role="img"
              aria-label={label}
              title={label}
              className="flow-plan-item-icon"
              data-plan-status={state}
            >
              <PlanStatusGlyph state={state} active={active} size={14} />
            </span>
            <span className="flow-plan-item-text">{s.text}</span>
            <span className="flow-plan-item-status" data-plan-status={state}>
              {label}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

export interface PlanStepProps {
  plan: Plan;
  text: string;
  active: boolean;
  compact?: boolean;
  locale?: PierLocale;
}

export const PlanStep = memo(function PlanStep({
  plan,
  text,
  active,
  compact = false,
  locale = 'zh',
}: PlanStepProps) {
  const isEn = locale === 'en';
  const steps = plan.steps ?? [];
  const hasSteps = steps.length > 0;
  const note = text.trim();
  const summary = hasSteps ? summarizePlanSteps(steps) : undefined;

  if (compact && hasSteps && summary) {
    const compactLeadState: PlanStepState = summary.failed > 0 ? 'failed' : 'completed';
    const focus = planCompactFocus(summary, locale);
    return (
      <Disclosure
        testId="plan-compact"
        className="flow-plan-compact"
        label={
          <>
            <span
              className="flow-step-status flow-plan-compact-icon"
              data-plan-status={compactLeadState}
              aria-hidden="true"
            >
              <PlanStatusGlyph state={compactLeadState} active={false} size={13} />
            </span>
            <span className="flow-plan-compact-verb">{isEn ? 'Updated steps' : '更新步骤'}</span>
            <span className="flow-plan-compact-sep" aria-hidden="true">
              ·
            </span>
            <span className="flow-plan-compact-count">
              {isEn
                ? `${summary.completed} / ${summary.total} done`
                : `${summary.completed} / ${summary.total} 已完成`}
            </span>
            {focus && (
              <>
                <span className="flow-plan-compact-sep" aria-hidden="true">
                  ·
                </span>
                <span className="flow-plan-compact-focus" title={focus}>
                  {focus}
                </span>
              </>
            )}
            <StepChevron />
          </>
        }
      >
        {note && (
          <div className="flow-plan-note">
            <RichText text={text} active={false} />
          </div>
        )}
        <PlanStepList steps={steps} active={false} locale={locale} />
      </Disclosure>
    );
  }

  return (
    <section
      className={'flow-plan' + (hasSteps ? ' flow-plan-steps' : ' flow-plan-doc')}
      data-testid="plan"
      data-plan-variant={hasSteps ? 'steps' : 'document'}
    >
      <div className="flow-plan-head">
        <div className="flow-plan-title">
          {hasSteps && (
            <span className="flow-plan-title-icon" aria-hidden="true">
              <StepIcon name="checklist" size={14} />
            </span>
          )}
          <strong>{hasSteps ? (isEn ? 'Steps' : '步骤清单') : isEn ? 'Plan' : '计划'}</strong>
        </div>
        {summary && (
          <div className="flow-plan-meta" data-testid="plan-progress">
            <span className="flow-plan-pill">
              {isEn
                ? `${summary.completed} / ${summary.total} done`
                : `${summary.completed} / ${summary.total} 已完成`}
            </span>
            {summary.skipped > 0 && (
              <span className="flow-plan-pill is-skipped">
                {isEn ? `${summary.skipped} skipped` : `${summary.skipped} 已跳过`}
              </span>
            )}
            {summary.failed > 0 && (
              <span className="flow-plan-pill is-failed">
                {isEn ? `${summary.failed} failed` : `${summary.failed} 失败`}
              </span>
            )}
            {summary.cancelled > 0 && (
              <span className="flow-plan-pill is-cancelled">
                {isEn ? `${summary.cancelled} cancelled` : `${summary.cancelled} 已取消`}
              </span>
            )}
          </div>
        )}
      </div>
      {summary && <PlanProgressBar summary={summary} />}
      {note && (
        <div className="flow-plan-note">
          <RichText text={text} active={hasSteps ? false : active} />
        </div>
      )}
      {hasSteps && <PlanStepList steps={steps} active={active} locale={locale} />}
    </section>
  );
});
