import { useEffect, useState } from 'react';
import type { Session } from '@ai-pier/core';
import { Icon } from './Icon.tsx';
import { cleanSessionTitle } from './escalation-format.ts';
import type { SupervisedDelegationCategory, SupervisedDelegationSummary } from './sidebar-model.ts';

export interface SupervisorActiveBarProps {
  sessionId: string;
  summary: SupervisedDelegationSummary;
  sessionsById: ReadonlyMap<string, Session>;
  isEn: boolean;
  onPreviewSession(sessionId: string): void;
}

export function formatSupervisorActiveSummary(
  summary: Pick<
    SupervisedDelegationSummary,
    'running' | 'reviewing' | 'waitingApproval' | 'waitingInput' | 'managedIdle'
  >,
  isEn: boolean,
): string {
  const parts: string[] = [];
  if (summary.running > 0) {
    parts.push(
      isEn
        ? summary.running === 1
          ? '1 subtask running'
          : `${summary.running} subtasks running`
        : `${summary.running} 个子任务运行中`,
    );
  }
  if (summary.waitingApproval > 0) {
    parts.push(
      isEn ? `${summary.waitingApproval} awaiting approval` : `${summary.waitingApproval} 个待审批`,
    );
  }
  if (summary.waitingInput > 0) {
    parts.push(
      isEn ? `${summary.waitingInput} awaiting input` : `${summary.waitingInput} 个待输入`,
    );
  }
  if (summary.reviewing > 0) {
    parts.push(isEn ? `${summary.reviewing} to review` : `${summary.reviewing} 个待验收`);
  }
  if (summary.managedIdle > 0) {
    parts.push(isEn ? `${summary.managedIdle} managed` : `${summary.managedIdle} 个托管中`);
  }
  return parts.join(' · ');
}

function categoryBadgeLabel(category: SupervisedDelegationCategory, isEn: boolean): string {
  if (category === 'running') return isEn ? 'Running' : '执行中';
  if (category === 'reviewing') return isEn ? 'To review' : '待验收';
  if (category === 'waiting-approval') return isEn ? 'Approval' : '待审批';
  if (category === 'waiting-input') return isEn ? 'Input' : '待输入';
  return isEn ? 'Managed' : '托管中';
}

export function SupervisorActiveBar({
  sessionId,
  summary,
  sessionsById,
  isEn,
  onPreviewSession,
}: SupervisorActiveBarProps) {
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    setExpanded(false);
  }, [sessionId]);

  if (summary.nonEscalatedItems.length === 0) return null;

  const summaryText = formatSupervisorActiveSummary(summary, isEn);
  const dotTone =
    summary.waitingApproval > 0 || summary.waitingInput > 0
      ? 'warning'
      : summary.running > 0
        ? 'running'
        : summary.reviewing > 0
          ? 'warning'
          : 'neutral';

  return (
    <div
      className="matter-supervisor-active-bar"
      data-testid="supervisor-active-bar"
      data-tone={dotTone}
    >
      <div className="matter-supervisor-active-inner">
        <button
          type="button"
          className="matter-supervisor-active-head"
          data-testid="supervisor-active-bar-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          <span className="matter-supervisor-active-summary">
            <span
              className={`matter-supervisor-active-dot is-${dotTone}`}
              data-testid="supervisor-active-dot"
              aria-hidden="true"
            />
            <span className="matter-supervisor-active-text">{summaryText}</span>
          </span>
          <span className="matter-supervisor-active-chevron">
            <span>{expanded ? (isEn ? 'Collapse' : '收起') : isEn ? 'Details' : '展开'}</span>
            <Icon name={expanded ? 'chevronDown' : 'chevronRight'} size={12} />
          </span>
        </button>

        {expanded && (
          <ul className="matter-supervisor-active-list" data-testid="supervisor-active-list">
            {summary.nonEscalatedItems.map(({ delegation: d, session, category }) => {
              const childSession = session ?? sessionsById.get(d.childSessionId);
              const title = cleanSessionTitle(
                childSession?.title,
                d.goal || d.childSessionId.slice(-12),
              );
              const badge = categoryBadgeLabel(category, isEn);
              const rowTitle = d.goal && d.goal !== title ? `${title} · ${d.goal}` : title;
              return (
                <li
                  key={d.id}
                  className="matter-supervisor-active-item"
                  data-testid="supervisor-active-item"
                  data-child-session-id={d.childSessionId}
                  data-category={category}
                >
                  <span className="matter-supervisor-active-item-title" title={rowTitle}>
                    {title}
                  </span>
                  <span className={`matter-supervisor-active-badge is-${category}`}>{badge}</span>
                  <button
                    type="button"
                    className="matter-supervisor-active-open"
                    data-testid={`supervisor-active-open-${d.childSessionId}`}
                    onClick={() => onPreviewSession(d.childSessionId)}
                  >
                    <span>{isEn ? 'Open' : '查看'}</span>
                    <Icon name="arrowRight" size={11} />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
