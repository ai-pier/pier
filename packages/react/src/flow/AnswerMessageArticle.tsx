import { useContext, useMemo, type ReactNode } from 'react';
import type { Message, ParsedSessionMention } from '@ai-pier/core';
import { BubbleTransformer, UserBubble } from './UserBubble.tsx';
import {
  buildAssistantMessageExcerpt,
  buildUserMessageExcerpt,
  type MessageExcerpt,
} from './message-excerpt.ts';
import { MessageActionBar } from './MessageActionBar.tsx';
import { useLongPress } from './useLongPress.ts';

export interface UserMessageBlockProps {
  sessionId: string;
  messages: readonly Message[];
  pinnedTime?: boolean;
  isEn: boolean;
  attachments?: ReactNode;
  onPreviewSession?: (sessionId: string) => void;
  onOpenMention?: (mention: ParsedSessionMention) => void;
  onQuote?: (excerpt: MessageExcerpt) => void;
  onForward?: (excerpt: MessageExcerpt) => void;
  onOpenSheet: (excerpt: MessageExcerpt) => void;
}

export function UserMessageBlock({
  sessionId,
  messages,
  pinnedTime,
  isEn,
  attachments,
  onPreviewSession,
  onOpenMention,
  onQuote,
  onForward,
  onOpenSheet,
}: UserMessageBlockProps) {
  const transform = useContext(BubbleTransformer);
  const excerpt = useMemo(
    () => buildUserMessageExcerpt(sessionId, messages, transform),
    [sessionId, messages, transform],
  );
  return (
    <UserBubble
      messages={messages}
      pinnedTime={pinnedTime}
      onPreviewSession={onPreviewSession}
      onOpenMention={onOpenMention}
      attachments={attachments}
      onLongPress={excerpt ? () => onOpenSheet(excerpt) : undefined}
      actionSlot={
        excerpt ? (
          <MessageActionBar
            excerpt={excerpt}
            isEn={isEn}
            onQuote={onQuote}
            onForward={onForward}
            onOpenSheet={onOpenSheet}
          />
        ) : undefined
      }
    />
  );
}

export interface AnswerMessageArticleProps {
  sessionId: string;
  message: Message;
  isStreaming: boolean;
  isEn: boolean;
  onQuote?: (excerpt: MessageExcerpt) => void;
  onForward?: (excerpt: MessageExcerpt) => void;
  onOpenSheet: (excerpt: MessageExcerpt) => void;
  children: ReactNode;
}

export function AnswerMessageArticle({
  sessionId,
  message,
  isStreaming,
  isEn,
  onQuote,
  onForward,
  onOpenSheet,
  children,
}: AnswerMessageArticleProps) {
  const excerpt = useMemo(
    () => (isStreaming ? null : buildAssistantMessageExcerpt(sessionId, message)),
    [isStreaming, sessionId, message],
  );
  const longPress = useLongPress({
    enabled: Boolean(excerpt),
    onLongPress: () => {
      if (excerpt) onOpenSheet(excerpt);
    },
  });

  return (
    <article
      className="entry entry-assistant"
      data-testid="message"
      data-role={message.role}
      data-message-id={message.id}
      {...longPress}
    >
      {children}
      {excerpt && (
        <MessageActionBar
          excerpt={excerpt}
          isEn={isEn}
          onQuote={onQuote}
          onForward={onForward}
          onOpenSheet={onOpenSheet}
        />
      )}
    </article>
  );
}
