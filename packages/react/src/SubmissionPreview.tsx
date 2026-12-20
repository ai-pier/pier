import type { ReactNode } from 'react';
import type { ParsedSessionMention } from '@ai-pier/core';
import { UserBubble } from './flow/UserBubble.tsx';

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
  onRemoveCopy?: () => void;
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
  onRemoveCopy,
}: SubmissionPreviewProps) {
  return (
    <div data-pier-ui="" className="flow-submission-preview" data-testid="submission-preview">
      <UserBubble
        messages={[{ id: 'submission:' + requestId, role: 'user', text, at }]}
        attachments={attachments}
        mentions={mentions}
        onPreviewSession={onPreviewSession}
        onOpenMention={onOpenMention}
      />
      <div className="flow-submission-status" role="status">
        {unlinked
          ? '已发送，回执未能关联原生消息'
          : accepted
            ? '已发送，正在同步会话记录'
            : '正在提交，等待原生会话确认'}
        {onRemoveCopy && (
          <button type="button" onClick={onRemoveCopy}>
            移除本地副本
          </button>
        )}
      </div>
    </div>
  );
}
