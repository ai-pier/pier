import { memo, useContext, useMemo, type ReactNode } from 'react';
import type { Message, ParsedSessionMention } from '@ai-pier/core';
import { BubbleTransformer, UserBubble } from './UserBubble.tsx';
import {
  buildAssistantMessageExcerpt,
  buildUserMessageExcerpt,
  type MessageExcerpt,
} from './message-excerpt.ts';
import { messageExcerptKey } from './message-multiselect.ts';
import { MessageActionBar } from './MessageActionBar.tsx';
import { CheckIcon } from './MessageActionIcons.tsx';
import type { MessageActionsResolver } from './TextSelectionActionPopover.tsx';
import { isInteractiveTarget, useLongPress } from './useLongPress.ts';

function SelectCheckbox({
  checked,
  isEn,
  onToggle,
}: {
  checked: boolean;
  isEn: boolean;
  onToggle(): void;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={
        checked
          ? isEn
            ? 'Deselect message'
            : '取消选择此消息'
          : isEn
            ? 'Select message'
            : '选择此消息'
      }
      className={'flow-msg-select-box' + (checked ? ' is-checked' : '')}
      data-testid="message-select-checkbox"
      onClick={(event) => {
        event.stopPropagation();
        onToggle();
      }}
    >
      <span className="flow-msg-select-indicator" aria-hidden="true">
        {checked && <CheckIcon size={12} />}
      </span>
    </button>
  );
}

export interface UserMessageBlockProps {
  sessionId: string;
  messages: readonly Message[];
  pinnedTime?: boolean;
  isEn: boolean;
  attachments?: ReactNode;
  multiSelectActive?: boolean;
  selectedMessageKeys?: ReadonlySet<string>;
  onPreviewSession?: (sessionId: string) => void;
  onOpenMention?: (mention: ParsedSessionMention) => void;
  onQuote?: (excerpt: MessageExcerpt) => void;
  onForward?: (excerpt: MessageExcerpt) => void;
  onEnterMultiSelect?: (excerpt: MessageExcerpt) => void;
  onToggleMultiSelect?: (excerpt: MessageExcerpt) => void;
  onOpenSheet: (excerpt: MessageExcerpt) => void;
  resolveMessageActions?: MessageActionsResolver;
}

export const UserMessageBlock = memo(function UserMessageBlock({
  sessionId,
  messages,
  pinnedTime,
  isEn,
  attachments,
  multiSelectActive = false,
  selectedMessageKeys,
  onPreviewSession,
  onOpenMention,
  onQuote,
  onForward,
  onEnterMultiSelect,
  onToggleMultiSelect,
  onOpenSheet,
  resolveMessageActions,
}: UserMessageBlockProps) {
  const transform = useContext(BubbleTransformer);
  const excerpt = useMemo(
    () => buildUserMessageExcerpt(sessionId, messages, transform),
    [sessionId, messages, transform],
  );
  const isSelected = Boolean(
    multiSelectActive && excerpt && selectedMessageKeys?.has(messageExcerptKey(excerpt)),
  );
  const handleToggle = () => {
    if (excerpt) onToggleMultiSelect?.(excerpt);
  };

  return (
    <UserBubble
      messages={messages}
      pinnedTime={pinnedTime}
      onPreviewSession={onPreviewSession}
      onOpenMention={onOpenMention}
      attachments={attachments}
      selectableMessage={Boolean(excerpt)}
      multiSelectActive={multiSelectActive && Boolean(excerpt)}
      multiSelected={isSelected}
      onToggleMultiSelect={multiSelectActive && excerpt ? handleToggle : undefined}
      selectControl={
        multiSelectActive && excerpt ? (
          <SelectCheckbox checked={isSelected} isEn={isEn} onToggle={handleToggle} />
        ) : undefined
      }
      onLongPress={!multiSelectActive && excerpt ? () => onOpenSheet(excerpt) : undefined}
      actionSlot={
        !multiSelectActive && excerpt ? (
          <MessageActionBar
            excerpt={excerpt}
            isEn={isEn}
            onQuote={onQuote}
            onForward={onForward}
            onEnterMultiSelect={onEnterMultiSelect}
            onOpenSheet={onOpenSheet}
            resolveMessageActions={resolveMessageActions}
          />
        ) : undefined
      }
    />
  );
});

export interface AnswerMessageArticleProps {
  sessionId: string;
  message: Message;
  isStreaming: boolean;
  isEn: boolean;
  multiSelectActive?: boolean;
  selectedMessageKeys?: ReadonlySet<string>;
  onQuote?: (excerpt: MessageExcerpt) => void;
  onForward?: (excerpt: MessageExcerpt) => void;
  onEnterMultiSelect?: (excerpt: MessageExcerpt) => void;
  onToggleMultiSelect?: (excerpt: MessageExcerpt) => void;
  onOpenSheet: (excerpt: MessageExcerpt) => void;
  resolveMessageActions?: MessageActionsResolver;
  children: ReactNode;
}

export const AnswerMessageArticle = memo(function AnswerMessageArticle({
  sessionId,
  message,
  isStreaming,
  isEn,
  multiSelectActive = false,
  selectedMessageKeys,
  onQuote,
  onForward,
  onEnterMultiSelect,
  onToggleMultiSelect,
  onOpenSheet,
  resolveMessageActions,
  children,
}: AnswerMessageArticleProps) {
  const transform = useContext(BubbleTransformer);
  const pluginPills = useMemo(
    () => (isStreaming || message.presentation ? [] : (transform(message.text).pills ?? [])),
    [isStreaming, message.presentation, message.text, transform],
  );
  const excerpt = useMemo(
    () => (isStreaming ? null : buildAssistantMessageExcerpt(sessionId, message)),
    [isStreaming, sessionId, message],
  );
  const canSelect = Boolean(multiSelectActive && excerpt);
  const isSelected = Boolean(canSelect && selectedMessageKeys?.has(messageExcerptKey(excerpt!)));
  const longPress = useLongPress({
    enabled: Boolean(excerpt && !multiSelectActive),
    onLongPress: () => {
      if (excerpt) onOpenSheet(excerpt);
    },
  });

  const handleToggle = () => {
    if (excerpt) onToggleMultiSelect?.(excerpt);
  };

  const pillsNode =
    pluginPills.length > 0 ? (
      <div className="flow-answer-plugin-pills" data-testid="answer-plugin-pills">
        {pluginPills.map((pill, index) => (
          <span
            key={`${pill.label}-${index}`}
            data-tone={pill.tone}
            className="flow-plugin-tag"
            title={pill.title}
          >
            {pill.label}
          </span>
        ))}
      </div>
    ) : null;

  return (
    <article
      className={
        'entry entry-assistant' +
        (canSelect ? ' is-multiselect' : '') +
        (isSelected ? ' is-selected' : '')
      }
      data-testid="message"
      data-role={message.role}
      data-message-id={message.id}
      data-selectable-message={excerpt ? 'true' : undefined}
      data-selected={isSelected ? 'true' : undefined}
      data-has-plugin-pills={pluginPills.length > 0 ? 'true' : undefined}
      onClick={
        canSelect
          ? (event) => {
              if (isInteractiveTarget(event.target)) return;
              handleToggle();
            }
          : undefined
      }
      {...longPress}
    >
      {canSelect ? (
        <>
          <SelectCheckbox checked={isSelected} isEn={isEn} onToggle={handleToggle} />
          <div className="flow-msg-select-body">
            {pillsNode}
            {children}
          </div>
        </>
      ) : (
        <>
          {pillsNode}
          {children}
        </>
      )}
      {!multiSelectActive && excerpt && (
        <MessageActionBar
          excerpt={excerpt}
          isEn={isEn}
          onQuote={onQuote}
          onForward={onForward}
          onEnterMultiSelect={onEnterMultiSelect}
          onOpenSheet={onOpenSheet}
          resolveMessageActions={resolveMessageActions}
        />
      )}
    </article>
  );
});
