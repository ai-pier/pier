import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { stripQueuedMessagePreview, type Detail, type QueuedMessage } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { problem } from './environment.ts';
import { usePierKeys } from './pier-cache.ts';

export interface SessionQueueBarProps {
  messages?: Detail['queuedMessages'];
  sessionId?: string;
  client?: PierClient;
  onCancel?: (queuedId: string) => Promise<void> | void;
  onOpenSession?: (sessionId: string) => void;
  isEn?: boolean;
}

function formatEnqueuedClock(iso?: string): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function senderBadgeParts(
  item: QueuedMessage,
  isEn: boolean,
): {
  icon: string;
  label: string;
  tone: 'user' | 'agent' | 'cron' | 'plugin' | 'system' | 'native';
  title?: string;
  sessionId?: string;
} {
  const sender = item.sender;
  if (!sender) {
    return {
      icon: '',
      label: isEn ? 'Native queue' : '原生队列',
      tone: 'native',
    };
  }
  switch (sender.kind) {
    case 'user':
      return {
        icon: '',
        label: sender.label || (isEn ? 'You' : '你'),
        tone: 'user',
      };
    case 'agent': {
      const label = sender.label || sender.sessionId || 'Agent';
      const titleParts = [label];
      if (sender.agent) titleParts.push(sender.agent);
      if (sender.deviceName) titleParts.push(sender.deviceName);
      if (sender.replyMode) titleParts.push(sender.replyMode);
      return {
        icon: '🤖',
        label,
        tone: 'agent',
        title: titleParts.join(' · '),
        sessionId: sender.sessionId,
      };
    }
    case 'cron':
      return {
        icon: '⏰',
        label: sender.label || (isEn ? 'Scheduled task' : '定时任务'),
        tone: 'cron',
      };
    case 'plugin':
      return {
        icon: '🔌',
        label: sender.label || (isEn ? 'Plugin' : '插件'),
        tone: 'plugin',
      };
    case 'system':
      return {
        icon: '',
        label: sender.label || (isEn ? 'System' : '系统'),
        tone: 'system',
      };
  }
}

function formatPreview(item: QueuedMessage, isEn: boolean) {
  const parsed = stripQueuedMessagePreview(item.text);
  const mentionCount = item.mentionCount ?? parsed.mentionCount;
  const fallback = item.hasImages
    ? isEn
      ? 'Image attachment'
      : '图片附件'
    : mentionCount > 0
      ? isEn
        ? 'Session reference'
        : '引用会话'
      : isEn
        ? 'Message'
        : '消息';
  return {
    text: parsed.text || fallback,
    mentionCount,
  };
}

function SenderChip({
  item,
  isEn,
  onOpenSession,
  interactive,
}: {
  item: QueuedMessage;
  isEn: boolean;
  onOpenSession?: (sessionId: string) => void;
  interactive: boolean;
}) {
  const badge = senderBadgeParts(item, isEn);
  const className = `session-queue-sender is-${badge.tone}`;
  if (interactive && badge.sessionId && onOpenSession) {
    return (
      <button
        type="button"
        className={`${className} is-link`}
        data-testid="queue-sender-link"
        title={badge.title ?? badge.label}
        onClick={(e) => {
          e.stopPropagation();
          onOpenSession(badge.sessionId!);
        }}
      >
        {badge.icon && (
          <span className="session-queue-sender-icon" aria-hidden="true">
            {badge.icon}
          </span>
        )}
        <span className="session-queue-sender-text">{badge.label}</span>
      </button>
    );
  }
  return (
    <span className={className} title={badge.title ?? badge.label} data-testid="queue-sender-badge">
      {badge.icon && (
        <span className="session-queue-sender-icon" aria-hidden="true">
          {badge.icon}
        </span>
      )}
      <span className="session-queue-sender-text">{badge.label}</span>
    </span>
  );
}

export function SessionQueueBar({
  messages,
  sessionId,
  client,
  onCancel,
  onOpenSession,
  isEn = false,
}: SessionQueueBarProps) {
  const cache = useQueryClient();
  const keys = usePierKeys();
  const [cancellingIds, setCancellingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [cancelError, setCancelError] = useState('');

  if (!messages?.length) return null;

  const head = messages[0]!;
  const headPreview = formatPreview(head, isEn);
  const canInvokeCancel = Boolean(onCancel || (client && sessionId));

  async function handleCancel(queuedId: string) {
    if (!canInvokeCancel || cancellingIds.has(queuedId)) return;
    setCancelError('');
    setCancellingIds((prev) => new Set(prev).add(queuedId));
    try {
      if (onCancel) {
        await onCancel(queuedId);
      } else if (client && sessionId) {
        await client.cancelQueuedMessage(sessionId, queuedId);
        void cache.invalidateQueries({ queryKey: keys.session(sessionId) });
      }
    } catch (error) {
      setCancelError(problem(error));
    } finally {
      setCancellingIds((prev) => {
        if (!prev.has(queuedId)) return prev;
        const next = new Set(prev);
        next.delete(queuedId);
        return next;
      });
    }
  }

  return (
    <details className="session-queue-bar" data-testid="reply-queue">
      <summary className="session-queue-summary">
        <span className="session-queue-heading">
          <span className="session-queue-dot" aria-hidden="true" />
          <strong>
            {isEn ? `Queued · ${messages.length}` : `已排队 ${messages.length} 条 · 等待发送`}
          </strong>
        </span>
        <span className="session-queue-head-preview">
          <SenderChip item={head} isEn={isEn} interactive={false} />
          <span className="session-queue-head-text">{headPreview.text}</span>
        </span>
        <span className="session-queue-chevron" aria-hidden="true">
          ▾
        </span>
      </summary>
      {cancelError && (
        <div className="session-queue-error" role="alert" data-testid="queue-cancel-error">
          <span>{cancelError}</span>
          <button
            type="button"
            className="session-queue-error-close"
            aria-label={isEn ? 'Dismiss error' : '关闭提示'}
            onClick={() => setCancelError('')}
          >
            ×
          </button>
        </div>
      )}
      <ol className="session-queue-list">
        {messages.map((item, index) => {
          const preview = formatPreview(item, isEn);
          const timeText = formatEnqueuedClock(item.enqueuedAt);
          const isCancellable =
            canInvokeCancel && item.cancellable !== false && item.source !== 'native';
          const isCancelling = cancellingIds.has(item.id);
          return (
            <li
              key={item.id}
              className="session-queue-item"
              data-testid="queue-item"
              data-queued-id={item.id}
            >
              <div className="session-queue-item-head">
                <span className="session-queue-pos">#{index + 1}</span>
                <SenderChip item={item} isEn={isEn} onOpenSession={onOpenSession} interactive />
                {timeText && (
                  <time className="session-queue-time" data-testid="queue-item-time">
                    {timeText}
                  </time>
                )}
                {item.hasImages && (
                  <span className="session-queue-meta-tag" data-testid="queue-item-images">
                    {isEn ? 'Image' : '图片'}
                  </span>
                )}
                {preview.mentionCount > 0 && (
                  <span className="session-queue-meta-tag" data-testid="queue-item-mentions">
                    @{preview.mentionCount}
                  </span>
                )}
                {isCancellable && (
                  <button
                    type="button"
                    className="session-queue-cancel"
                    data-testid="queue-item-cancel"
                    disabled={isCancelling}
                    onClick={() => void handleCancel(item.id)}
                  >
                    {isCancelling ? (isEn ? 'Cancelling…' : '取消中…') : isEn ? 'Cancel' : '取消'}
                  </button>
                )}
              </div>
              <div className="session-queue-item-body" data-testid="queue-item-preview">
                {preview.text}
              </div>
            </li>
          );
        })}
      </ol>
    </details>
  );
}

export function ComposerDeliveryIndicator({
  canSteer,
  canQueue,
  isEn,
}: {
  canSteer: boolean;
  canQueue: boolean;
  isEn: boolean;
}) {
  if (canSteer || !canQueue) return null;
  return (
    <span className="session-delivery-pill" data-testid="composer-delivery-pill">
      {isEn ? 'Add to queue' : '加入排队'}
    </span>
  );
}
