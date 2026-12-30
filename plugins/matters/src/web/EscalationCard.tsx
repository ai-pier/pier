import { Icon } from './Icon.tsx';
import { EscalationCustomReply } from './EscalationCustomReply.tsx';
import { escalationReasonText, isLongEscalationReason } from './escalation-format.ts';
import type { MatterDelegation } from '../model.ts';
import type { PendingCardEntry } from './pending-escalation-resolves.ts';

export type EscalationStatusAction = 'completed' | 'active' | 'cancelled';

export interface EscalationCardProps {
  d: MatterDelegation;
  viewRole: 'child' | 'supervisor';
  isEn: boolean;
  canReply: boolean;
  serverResolveSupported: boolean;
  busy: boolean;
  /** Stable key of the in-flight decision control, used for per-option sending state. */
  busyDecisionKey: string;
  reasonExpanded: boolean;
  collapsed: boolean;
  pendingEntry?: PendingCardEntry;
  matterTitle?: string;
  /** Already Markdown-cleaned child session title. */
  childTitle: string;
  onToggleCollapsed: () => void;
  onToggleReason: () => void;
  onOpenChild: () => void;
  onOpenMatter: () => void;
  onOptionDecision: (optionIndex: number) => void;
  onCustomDecision: (text: string) => void;
  onVerify: () => void;
  onStatusAction: (next: EscalationStatusAction) => void;
}

const OPTION_LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];

export function EscalationCard({
  d,
  viewRole,
  isEn,
  canReply,
  serverResolveSupported,
  busy,
  busyDecisionKey,
  reasonExpanded,
  collapsed,
  pendingEntry,
  matterTitle,
  childTitle,
  onToggleCollapsed,
  onToggleReason,
  onOpenChild,
  onOpenMatter,
  onOptionDecision,
  onCustomDecision,
  onVerify,
  onStatusAction,
}: EscalationCardProps) {
  const reason =
    escalationReasonText(d.escalation?.reason, d.lastSummary) ||
    (isEn
      ? 'This delegated task needs your decision to continue.'
      : '该托管子任务已触发人工升级，请拍板决定下一步。');
  const options = d.escalation?.options ?? [];
  const hasOptions = options.length > 0;
  const longReason = isLongEscalationReason(reason);
  const optionKey = (idx: number) => `${d.id}:option:${idx}`;
  const customKey = `${d.id}:custom`;
  const replyDisabled = !canReply || !serverResolveSupported;

  const badge = (
    <span className="matter-esc-badge">
      <Icon name="alert" size={12} />
      <span>
        {viewRole === 'supervisor'
          ? isEn
            ? 'Child Needs Decision'
            : '子任务待拍板'
          : isEn
            ? 'Needs Decision'
            : '待人工拍板'}
      </span>
    </span>
  );

  if (collapsed) {
    return (
      <article
        className="matter-escalation-card is-collapsed"
        data-testid="thread-escalation-card"
        data-delegation-id={d.id}
        data-view-role={viewRole}
        data-collapsed="true"
      >
        <div className="matter-esc-collapsed-row">
          {badge}
          <span className="matter-esc-collapsed-sep" aria-hidden="true">
            ·
          </span>
          <span
            className="matter-esc-collapsed-summary"
            title={viewRole === 'supervisor' ? childTitle : d.goal}
          >
            {viewRole === 'supervisor' ? childTitle : d.goal}
          </span>
          {hasOptions && (
            <>
              <span className="matter-esc-collapsed-sep" aria-hidden="true">
                ·
              </span>
              <span className="matter-esc-collapsed-count">
                {isEn
                  ? `${options.length} option${options.length > 1 ? 's' : ''} to choose`
                  : `${options.length} 个方案待选`}
              </span>
            </>
          )}
          {!hasOptions && (
            <>
              <span className="matter-esc-collapsed-sep" aria-hidden="true">
                ·
              </span>
              <span className="matter-esc-collapsed-count">
                {isEn ? 'custom decision needed' : '待自定义拍板'}
              </span>
            </>
          )}
          <button
            type="button"
            className="matter-esc-collapse-btn"
            data-testid="escalation-collapse-btn"
            aria-expanded="false"
            onClick={onToggleCollapsed}
          >
            <span>{isEn ? 'Expand' : '展开'}</span>
            <Icon name="chevronDown" size={12} />
          </button>
        </div>
      </article>
    );
  }

  return (
    <article
      className="matter-escalation-card"
      data-testid="thread-escalation-card"
      data-delegation-id={d.id}
      data-view-role={viewRole}
      data-collapsed="false"
    >
      <div className="matter-esc-head">
        {badge}
        {viewRole === 'supervisor' && (
          <button
            type="button"
            className="matter-esc-child-link"
            data-testid="escalation-child-link"
            title={
              isEn ? `Preview child session: ${childTitle}` : `在右侧查看子会话：${childTitle}`
            }
            onClick={onOpenChild}
          >
            <span>{childTitle}</span>
            <Icon name="arrowRight" size={11} />
          </button>
        )}
        {matterTitle && (
          <button
            type="button"
            className="matter-esc-matter-link"
            title={isEn ? `Matter · ${matterTitle}` : `所属事项 · ${matterTitle}`}
            onClick={onOpenMatter}
          >
            <Icon name="matter" size={11} />
            <span>{matterTitle}</span>
          </button>
        )}
        <span className="matter-esc-head-tail">
          <span className="matter-esc-rounds">
            {isEn
              ? `${d.autoRounds}/${d.maxAutoRounds} rounds`
              : `自动 ${d.autoRounds}/${d.maxAutoRounds} 轮`}
          </span>
          <button
            type="button"
            className="matter-esc-collapse-btn"
            data-testid="escalation-collapse-btn"
            aria-expanded="true"
            title={
              isEn
                ? 'Collapse to 1-line bar to inspect messages below'
                : '收起为单行提醒条，方便查看下方对话'
            }
            onClick={onToggleCollapsed}
          >
            <span>{isEn ? 'Collapse card' : '收起卡片'}</span>
          </button>
        </span>
      </div>

      <p className="matter-esc-goal" title={d.goal}>
        <strong>{isEn ? 'Goal' : '任务目标'}</strong>
        <span>{d.goal}</span>
      </p>

      <div className="matter-esc-reason-wrap">
        <p
          className={'matter-esc-reason' + (longReason && !reasonExpanded ? ' is-clamped' : '')}
          data-testid="escalation-reason"
        >
          {reason}
        </p>
        {longReason && (
          <button
            type="button"
            className="matter-esc-reason-toggle"
            data-testid="escalation-reason-toggle"
            aria-expanded={reasonExpanded}
            onClick={onToggleReason}
          >
            {reasonExpanded
              ? isEn
                ? 'Show less'
                : '收起说明'
              : isEn
                ? 'Expand full details'
                : '展开完整说明'}
          </button>
        )}
      </div>

      {pendingEntry && (
        <div
          className="matter-esc-pending-notice"
          role="status"
          data-testid="escalation-pending-verify"
        >
          <span>
            {isEn
              ? `Pending verification for operation ${pendingEntry.requestId.slice(0, 8)}… — click to check receipt without resending.`
              : `待核对原操作（${pendingEntry.requestId.slice(0, 8)}…）：上次投递结果未确认，点击可核对回执（不会自动重发）。`}
          </span>
          <button
            type="button"
            className="matter-esc-btn"
            data-testid="escalation-verify-btn"
            disabled={busy || !canReply || !serverResolveSupported}
            onClick={onVerify}
          >
            {busy && busyDecisionKey === `${d.id}:verify`
              ? isEn
                ? 'Verifying…'
                : '核对中…'
              : isEn
                ? 'Verify Receipt'
                : '核对原操作'}
          </button>
        </div>
      )}

      {!serverResolveSupported && (
        <div
          className="matter-esc-pending-notice"
          role="status"
          data-testid="escalation-host-upgrade-hint"
        >
          <span>
            {isEn
              ? 'Current Pier host version does not support server-side decision actions. Upgrade Pier host or use the status buttons below.'
              : '当前 Pier 宿主版本不支持快捷拍板，请升级 Pier 宿主或使用下方状态按钮。'}
          </span>
        </div>
      )}

      {hasOptions && (
        <div
          className="matter-esc-decision-box"
          data-testid="escalation-decision-box"
          role="group"
          aria-label={isEn ? 'Choose a decision' : '请选择处理方案'}
        >
          <div className="matter-esc-decision-head">
            <strong className="matter-esc-decision-title">
              {isEn ? 'Choose a decision' : '请选择处理方案'}
            </strong>
            <span className="matter-esc-decision-sub">
              {canReply
                ? isEn
                  ? 'Click an option to reply & resume'
                  : '点击选项直接拍板并恢复托管'
                : isEn
                  ? 'Session cannot accept replies right now; use actions below'
                  : '当前会话暂不可回复，请使用下方操作'}
            </span>
          </div>
          <div className="matter-esc-options-list">
            {options.map((opt, idx) => {
              const isSendingThis = busyDecisionKey === optionKey(idx);
              const badgeLetter = OPTION_LETTERS[idx] ?? String(idx + 1);
              return (
                <button
                  key={idx}
                  type="button"
                  className={'matter-esc-option-btn' + (isSendingThis ? ' is-sending' : '')}
                  data-testid="escalation-option-btn"
                  disabled={busy || !canReply || !serverResolveSupported}
                  title={
                    !serverResolveSupported
                      ? isEn
                        ? 'Upgrade Pier host to enable server-side decision actions, or use status actions below'
                        : '请升级 Pier 宿主以启用快捷拍板，或使用下方状态按钮'
                      : canReply
                        ? isEn
                          ? `Send "${opt}" and resume delegation`
                          : `发送拍板意见「${opt}」并恢复托管`
                        : isEn
                          ? 'Session cannot accept replies right now; use status actions below'
                          : '当前会话暂不可回复，可直接通过下方按钮更新托管状态'
                  }
                  onClick={() => onOptionDecision(idx)}
                >
                  <span className="matter-esc-option-key" aria-hidden="true">
                    {badgeLetter}
                  </span>
                  <span className="matter-esc-option-text">{opt}</span>
                  <span className="matter-esc-option-cta" aria-hidden="true">
                    {isSendingThis ? (isEn ? 'Sending…' : '发送中…') : isEn ? 'Choose →' : '选择 →'}
                  </span>
                </button>
              );
            })}
          </div>
          <div className="matter-esc-custom-inline-slot">
            <EscalationCustomReply
              isEn={isEn}
              busy={busy && busyDecisionKey === customKey}
              disabled={replyDisabled || busy}
              variant="inline"
              onSubmit={onCustomDecision}
            />
          </div>
        </div>
      )}

      {!hasOptions && !canReply && serverResolveSupported && (
        <div
          className="matter-esc-pending-notice"
          role="status"
          data-testid="escalation-reply-unavailable-hint"
        >
          <span>
            {isEn
              ? 'Session cannot accept replies right now; use the actions below.'
              : '当前会话暂不可回复，请使用下方操作。'}
          </span>
        </div>
      )}

      {!hasOptions && (
        <EscalationCustomReply
          isEn={isEn}
          busy={busy && busyDecisionKey === customKey}
          disabled={replyDisabled || busy}
          variant="primary"
          onSubmit={onCustomDecision}
        />
      )}

      <div className="matter-esc-actions is-secondary-bar">
        <span className="matter-esc-actions-label">{isEn ? 'Other actions' : '其他操作'}</span>
        <button
          type="button"
          className="matter-esc-btn is-secondary"
          data-testid="escalation-complete-btn"
          disabled={busy}
          onClick={() => onStatusAction('completed')}
        >
          <Icon name="check" size={12} />
          <span>{isEn ? 'Mark Completed' : '标为已完成'}</span>
        </button>
        <button
          type="button"
          className="matter-esc-btn is-secondary"
          data-testid="escalation-resume-btn"
          disabled={busy}
          onClick={() => onStatusAction('active')}
        >
          <span>{isEn ? 'Resume Delegation' : '恢复托管'}</span>
        </button>
        <button
          type="button"
          className="matter-esc-btn is-danger"
          data-testid="escalation-cancel-btn"
          disabled={busy}
          onClick={() => onStatusAction('cancelled')}
        >
          <span>{isEn ? 'Cancel Delegation' : '取消托管'}</span>
        </button>
      </div>
    </article>
  );
}
