import type { Session } from '@ai-pier/core';
import { formatMergedCopyText, type MessageExcerpt } from '@ai-pier/react';

export function describeForwardExcerpts(
  excerpts: readonly MessageExcerpt[],
  sourceTitle: string,
  isEn: boolean,
): { modalTitle: string; previewMeta: string; previewText: string; isLongPreview: boolean } {
  const first = excerpts[0]!;
  const isBatch = excerpts.length > 1;
  const isPartial = !isBatch && first.isPartialSelection === true;
  const roleLabel = first.role === 'user' ? (isEn ? 'User' : '用户') : isEn ? 'Assistant' : '助手';
  const previewMeta = isBatch
    ? isEn
      ? `${excerpts.length} excerpts · ${sourceTitle}`
      : `共 ${excerpts.length} 条片段 · ${sourceTitle}`
    : isPartial
      ? isEn
        ? `${roleLabel} · Selection · ${sourceTitle}`
        : `${roleLabel} · 选区 · ${sourceTitle}`
      : `${roleLabel} · ${sourceTitle}`;
  const previewText = isBatch ? formatMergedCopyText(excerpts, { isEn }) : first.text;
  const modalTitle = isBatch
    ? isEn
      ? `Forward ${excerpts.length} messages`
      : `合并转发（${excerpts.length} 条）`
    : isPartial
      ? isEn
        ? 'Forward selection'
        : '转发选区'
      : isEn
        ? 'Forward message'
        : '转发消息';
  const isLongPreview = isBatch || previewText.length > 160 || previewText.split('\n').length > 3;
  return { modalTitle, previewMeta, previewText, isLongPreview };
}

export interface ForwardMessageModalFooterProps {
  isEn: boolean;
  sending: boolean;
  canAct: boolean;
  canSendNow: boolean;
  errorText: string | null;
  recoveryTarget: Session | null;
  onSendNow(): void;
  onInsertDraft(): void;
  onReviewTarget?(target: Session): void;
}

export function ForwardMessageModalFooter({
  isEn,
  sending,
  canAct,
  canSendNow,
  errorText,
  recoveryTarget,
  onSendNow,
  onInsertDraft,
  onReviewTarget,
}: ForwardMessageModalFooterProps) {
  const lockMessage =
    !errorText && recoveryTarget
      ? isEn
        ? 'Target session has an unconfirmed message pending verification. Please review it before sending again.'
        : '目标会话存在未确认投递的消息，请先前往目标会话核对后再发送或写入草稿。'
      : null;
  const visibleError = errorText ?? lockMessage;

  return (
    <>
      {visibleError && (
        <div className="fwd-error-wrap">
          <div className="fwd-error" role="alert" data-testid="forward-error">
            <span className="fwd-error-text">{visibleError}</span>
            {recoveryTarget && onReviewTarget && (
              <button
                type="button"
                className="fwd-error-action"
                data-testid="forward-review-target-btn"
                onClick={() => onReviewTarget(recoveryTarget)}
              >
                {isEn ? 'Review in target session' : '前往目标会话核对'}
              </button>
            )}
          </div>
        </div>
      )}
      <footer className="fwd-modal-footer" data-testid="forward-modal-actions">
        <button
          type="button"
          className="fwd-btn-secondary"
          data-testid="forward-send-btn"
          disabled={!canSendNow}
          onClick={onSendNow}
        >
          {sending ? (isEn ? 'Sending…' : '发送中…') : isEn ? 'Send now' : '立即发送'}
        </button>
        <button
          type="button"
          className="fwd-btn-primary"
          data-testid="forward-draft-btn"
          disabled={!canAct}
          onClick={onInsertDraft}
        >
          {isEn ? 'Insert into draft & open' : '填入目标草稿并跳转'}
        </button>
      </footer>
    </>
  );
}
