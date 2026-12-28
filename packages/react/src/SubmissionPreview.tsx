import type { ReactNode } from 'react';
import type { ParsedSessionMention } from '@ai-pier/core';
import { UserBubble } from './flow/UserBubble.tsx';
import { resolveWaitLocale, type WaitLocale } from './flow/waiting-presentation.ts';

export interface SubmissionPreviewProps {
  /** The same operation identity sent to the source; this preview is not a native receipt. */
  requestId: string;
  text: string;
  at?: string;
  attachments?: ReactNode;
  mentions?: readonly ParsedSessionMention[];
  onPreviewSession?: (sessionId: string) => void;
  onOpenMention?: (mention: ParsedSessionMention) => void;
  accepted?: boolean;
  unlinked?: boolean;
  /** Optional gentle hint shown while `!accepted` (e.g. long-running steer wait). */
  pendingHint?: string;
  locale?: WaitLocale;
  /** Abort an in-flight (`!accepted`) send request and return its draft to the composer. */
  onCancelSend?: () => void;
  /** Copy this submission back to the composer input and remove the local copy. */
  onRestoreToComposer?: () => void;
  /** Remove only this local copy without claiming to unsend an accepted server message. */
  onRemoveCopy?: () => void;
  /** Trigger the shared session turn interrupt when the session is actively running. */
  onInterrupt?: () => void;
  interruptState?: 'idle' | 'pending' | 'requested';
}

/** A locally submitted message, kept separate from the source's authoritative history. */
export function SubmissionPreview({
  requestId,
  text,
  at,
  attachments,
  mentions,
  onPreviewSession,
  onOpenMention,
  accepted,
  unlinked,
  pendingHint,
  locale,
  onCancelSend,
  onRestoreToComposer,
  onRemoveCopy,
  onInterrupt,
  interruptState = 'idle',
}: SubmissionPreviewProps) {
  const isEn = resolveWaitLocale(locale) === 'en';
  const statusText = unlinked
    ? isEn
      ? 'Sent, not yet matched in transcript'
      : '已发送，暂未同步到对话记录'
    : accepted
      ? isEn
        ? 'Sent, syncing…'
        : '已发送，同步中…'
      : pendingHint
        ? pendingHint
        : isEn
          ? 'Sending…'
          : '发送中…';
  const showCancel = !accepted && Boolean(onCancelSend);
  const showInterrupt = Boolean(accepted && onInterrupt);
  const hasActions = showCancel || showInterrupt || Boolean(onRestoreToComposer || onRemoveCopy);
  const interruptLabel =
    interruptState === 'requested'
      ? isEn
        ? 'Interrupt requested'
        : '已请求中断'
      : interruptState === 'pending'
        ? isEn
          ? 'Interrupting…'
          : '正在中断…'
        : isEn
          ? 'Interrupt'
          : '中断';

  return (
    <div data-pier-ui="" className="flow-submission-preview" data-testid="submission-preview">
      <UserBubble
        messages={[{ id: 'submission:' + requestId, role: 'user', text, at }]}
        attachments={attachments}
        mentions={mentions}
        onPreviewSession={onPreviewSession}
        onOpenMention={onOpenMention}
      />
      <div className="flow-submission-status">
        <span role="status">{statusText}</span>
        {hasActions && (
          <div className="flow-submission-actions">
            {showCancel && (
              <button
                className="flow-sync-action"
                type="button"
                data-testid="submission-cancel"
                title={
                  isEn
                    ? 'Best-effort abort of the in-flight request and restore draft; if already accepted by the server, it will not unsend the recorded message'
                    : '尽力中止本地在途请求并将内容放回输入框；若服务端已受理，不会撤回已入库消息'
                }
                onClick={onCancelSend}
              >
                {isEn ? 'Cancel' : '取消发送'}
              </button>
            )}
            {showInterrupt && (
              <button
                className="flow-sync-action"
                type="button"
                data-testid="submission-interrupt"
                disabled={interruptState === 'pending' || interruptState === 'requested'}
                title={isEn ? 'Interrupt the currently running turn' : '中断当前运行中的回复轮次'}
                onClick={onInterrupt}
              >
                {interruptLabel}
              </button>
            )}
            {onRestoreToComposer && (
              <button
                className="flow-sync-action"
                type="button"
                data-testid="submission-restore"
                title={
                  isEn
                    ? 'Copy back to the input box and remove this local copy (does not unsend a delivered message)'
                    : '将内容放回输入框并清除这条本地暂存（不会撤回已入库记录）'
                }
                onClick={onRestoreToComposer}
              >
                {isEn ? 'Restore to input' : '放回输入框'}
              </button>
            )}
            {onRemoveCopy && (
              <button
                className="flow-sync-action"
                type="button"
                data-testid="submission-remove"
                title={
                  isEn
                    ? 'Remove only the local copy; does not unsend a message already received by the server'
                    : '仅清除本地暂存记录，不会撤回服务端已接收的消息'
                }
                onClick={onRemoveCopy}
              >
                {isEn ? 'Clear local copy' : '清除暂存'}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
