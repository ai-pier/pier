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
      <div className="flow-submission-status">
        <span role="status">
          {unlinked ? '已发送，暂未同步到对话记录' : accepted ? '已发送，同步中…' : '发送中…'}
        </span>
        {onRemoveCopy && (
          <button className="flow-sync-action" type="button" onClick={onRemoveCopy}>
            清除暂存
          </button>
        )}
      </div>
    </div>
  );
}
