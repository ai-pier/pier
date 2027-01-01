import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  stripQueuedMessagePreview,
  type Detail,
  type QueuedMessage,
  type SendQueuedMessageNowIntent,
} from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { problem } from './environment.ts';
import { usePierKeys } from './pier-cache.ts';
import { getActivePluginHost } from './plugin-host.ts';

export type SessionQueueSendNowMode = 'direct' | 'steer' | 'interrupt';

export interface SessionQueueBarProps {
  messages?: Detail['queuedMessages'];
  sessionId?: string;
  client?: PierClient;
  onCancel?: (queuedId: string) => Promise<void> | void;
  onSendNow?: (queuedId: string, intent?: SendQueuedMessageNowIntent) => Promise<void> | void;
  canSendNow?: boolean;
  sendNowMode?: SessionQueueSendNowMode;
  canInterruptNow?: boolean;
  steerableTurnId?: string;
  interruptibleTurnId?: string;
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

function pickLocalizedLabel(value: unknown, isEn: boolean): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (value && typeof value === 'object') {
    const rec = value as { zh?: unknown; en?: unknown };
    const preferred = isEn ? (rec.en ?? rec.zh) : (rec.zh ?? rec.en);
    if (typeof preferred === 'string') return preferred.trim() || undefined;
  }
  return undefined;
}

function resolveRegisteredPluginLabel(
  pluginId: string | undefined,
  rawLabel: string | undefined,
  isEn: boolean,
): string | undefined {
  const host = pluginId ? getActivePluginHost() : undefined;
  if (host && pluginId) {
    const view = host.workspaceViews.find((entry) => entry.pluginId === pluginId);
    if (view) {
      const localized = pickLocalizedLabel(view.view.title, isEn);
      const enTitle = pickLocalizedLabel(view.view.title, true);
      if (localized && (!rawLabel || rawLabel === enTitle || rawLabel === pluginId)) {
        return localized;
      }
    }
    const tab = host.sidePaneTabs.find((entry) => entry.pluginId === pluginId);
    if (tab) {
      const localized = pickLocalizedLabel(tab.tab.title, isEn);
      const enTitle = pickLocalizedLabel(tab.tab.title, true);
      if (localized && (!rawLabel || rawLabel === enTitle || rawLabel === pluginId)) {
        return localized;
      }
    }
  }
  return rawLabel || pluginId;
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
    case 'cron': {
      const resolved = resolveRegisteredPluginLabel(sender.pluginId, sender.label, isEn);
      return {
        icon: '⏰',
        label: resolved || (isEn ? 'Scheduled task' : '定时任务'),
        tone: 'cron',
      };
    }
    case 'plugin': {
      const resolved = resolveRegisteredPluginLabel(sender.pluginId, sender.label, isEn);
      return {
        icon: '🔌',
        label: resolved || (isEn ? 'Plugin' : '插件'),
        tone: 'plugin',
      };
    }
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

function sendNowTooltip(mode: SessionQueueSendNowMode | undefined, isEn: boolean): string {
  if (mode === 'steer') {
    return isEn ? 'Steer into current turn immediately' : '插话立即发送';
  }
  if (mode === 'interrupt') {
    return isEn ? 'Interrupt current turn and send immediately' : '打断当前轮并立即发送';
  }
  return isEn ? 'Send immediately' : '立即发送';
}

function sendNowLabel(mode: SessionQueueSendNowMode | undefined, isEn: boolean): string {
  if (mode === 'steer') {
    return isEn ? 'Insert now' : '直接插入';
  }
  if (mode === 'interrupt') {
    return isEn ? 'Interrupt & send' : '打断插入';
  }
  return isEn ? 'Send now' : '立即发送';
}

function resolveItemSendNowMode(
  item: QueuedMessage,
  canSendNow: boolean,
  baseMode: SessionQueueSendNowMode | undefined,
  canInterruptNow: boolean,
): SessionQueueSendNowMode | undefined {
  if (!canSendNow) return undefined;
  if (baseMode === 'steer' && item.hasSettings) {
    return canInterruptNow ? 'interrupt' : undefined;
  }
  return baseMode ?? 'direct';
}

function resolveSendNowIntent(
  mode: SessionQueueSendNowMode | undefined,
  steerableTurnId: string | undefined,
  interruptibleTurnId: string | undefined,
): SendQueuedMessageNowIntent | undefined {
  if (mode === 'steer' && steerableTurnId) {
    return { mode: 'steer', turnId: steerableTurnId };
  }
  if (mode === 'interrupt' && interruptibleTurnId) {
    return { mode: 'interrupt', turnId: interruptibleTurnId };
  }
  if (mode === 'direct') {
    return { mode: 'direct' };
  }
  return undefined;
}

export function SessionQueueBar({
  messages,
  sessionId,
  client,
  onCancel,
  onSendNow,
  canSendNow = false,
  sendNowMode,
  canInterruptNow = false,
  steerableTurnId,
  interruptibleTurnId,
  onOpenSession,
  isEn = false,
}: SessionQueueBarProps) {
  const cache = useQueryClient();
  const keys = usePierKeys();
  const [cancellingIds, setCancellingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [sendingNowIds, setSendingNowIds] = useState<ReadonlySet<string>>(() => new Set());
  const [actionError, setActionError] = useState('');

  if (!messages?.length && !actionError) return null;

  const head = messages?.[0];
  const headPreview = head ? formatPreview(head, isEn) : undefined;
  const canInvokeCancel = Boolean(onCancel || (client && sessionId));
  const canInvokeSendNow = Boolean(onSendNow || (client && sessionId));
  const showSendNow = canSendNow && canInvokeSendNow;
  const headSendNowMode = head
    ? resolveItemSendNowMode(head, showSendNow, sendNowMode, canInterruptNow)
    : undefined;
  const headCanSendNow =
    Boolean(head && headSendNowMode) && head?.cancellable !== false && head?.source !== 'native';
  const headSendingNow = head ? sendingNowIds.has(head.id) : false;
  const headBusy = head ? headSendingNow || cancellingIds.has(head.id) : false;
  const headSendNowTitle = sendNowTooltip(headSendNowMode, isEn);

  async function handleCancel(queuedId: string) {
    if (!canInvokeCancel || cancellingIds.has(queuedId) || sendingNowIds.has(queuedId)) return;
    setActionError('');
    setCancellingIds((prev) => new Set(prev).add(queuedId));
    try {
      if (onCancel) {
        await onCancel(queuedId);
      } else if (client && sessionId) {
        await client.cancelQueuedMessage(sessionId, queuedId);
        void cache.invalidateQueries({ queryKey: keys.session(sessionId) });
      }
    } catch (error) {
      setActionError(problem(error));
    } finally {
      setCancellingIds((prev) => {
        if (!prev.has(queuedId)) return prev;
        const next = new Set(prev);
        next.delete(queuedId);
        return next;
      });
    }
  }

  async function handleSendNow(queuedId: string, itemMode: SessionQueueSendNowMode | undefined) {
    if (!showSendNow || sendingNowIds.has(queuedId) || cancellingIds.has(queuedId)) return;
    const intent = resolveSendNowIntent(itemMode, steerableTurnId, interruptibleTurnId);
    setActionError('');
    setSendingNowIds((prev) => new Set(prev).add(queuedId));
    try {
      if (onSendNow) {
        await onSendNow(queuedId, intent);
      } else if (client && sessionId) {
        await client.sendQueuedMessageNow(sessionId, queuedId, intent ? { intent } : {});
        void cache.invalidateQueries({ queryKey: keys.session(sessionId) });
      }
    } catch (error) {
      setActionError(problem(error));
    } finally {
      setSendingNowIds((prev) => {
        if (!prev.has(queuedId)) return prev;
        const next = new Set(prev);
        next.delete(queuedId);
        return next;
      });
    }
  }

  return (
    <div className="session-queue-shell">
      {actionError && (
        <div className="session-queue-error" role="alert" data-testid="queue-cancel-error">
          <span className="session-queue-error-text">{actionError}</span>
          <button
            type="button"
            className="session-queue-error-close"
            aria-label={isEn ? 'Dismiss error' : '关闭提示'}
            onClick={() => setActionError('')}
          >
            ×
          </button>
        </div>
      )}
      {messages && messages.length > 0 && head && headPreview && (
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
            {headCanSendNow && (
              <button
                type="button"
                className={
                  'session-queue-send-now is-head' +
                  (headSendNowMode === 'interrupt' ? ' is-interrupt' : '')
                }
                data-testid="queue-head-send-now"
                title={headSendNowTitle}
                disabled={headBusy}
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  void handleSendNow(head.id, headSendNowMode);
                }}
              >
                {headSendingNow
                  ? isEn
                    ? 'Sending…'
                    : '发送中…'
                  : sendNowLabel(headSendNowMode, isEn)}
              </button>
            )}
            <span className="session-queue-chevron" aria-hidden="true">
              ▾
            </span>
          </summary>
          <ol className="session-queue-list">
            {messages.map((item, index) => {
              const preview = formatPreview(item, isEn);
              const timeText = formatEnqueuedClock(item.enqueuedAt);
              const isOperable = item.cancellable !== false && item.source !== 'native';
              const isCancellable = canInvokeCancel && isOperable;
              const itemSendNowMode = resolveItemSendNowMode(
                item,
                showSendNow,
                sendNowMode,
                canInterruptNow,
              );
              const isSendableNow = Boolean(itemSendNowMode) && isOperable;
              const isCancelling = cancellingIds.has(item.id);
              const isSendingNow = sendingNowIds.has(item.id);
              const isItemBusy = isCancelling || isSendingNow;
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
                    {(isSendableNow || isCancellable) && (
                      <span className="session-queue-item-actions">
                        {isSendableNow && (
                          <button
                            type="button"
                            className={
                              'session-queue-send-now' +
                              (itemSendNowMode === 'interrupt' ? ' is-interrupt' : '')
                            }
                            data-testid="queue-item-send-now"
                            title={sendNowTooltip(itemSendNowMode, isEn)}
                            disabled={isItemBusy}
                            onClick={() => void handleSendNow(item.id, itemSendNowMode)}
                          >
                            {isSendingNow
                              ? isEn
                                ? 'Sending…'
                                : '发送中…'
                              : sendNowLabel(itemSendNowMode, isEn)}
                          </button>
                        )}
                        {isCancellable && (
                          <button
                            type="button"
                            className="session-queue-cancel"
                            data-testid="queue-item-cancel"
                            disabled={isItemBusy}
                            onClick={() => void handleCancel(item.id)}
                          >
                            {isCancelling
                              ? isEn
                                ? 'Cancelling…'
                                : '取消中…'
                              : isEn
                                ? 'Cancel'
                                : '取消'}
                          </button>
                        )}
                      </span>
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
      )}
    </div>
  );
}

export {
  ComposerDeliveryControl,
  ComposerDeliveryIndicator,
  type ComposerDeliveryControlProps,
} from './ComposerDeliveryControl.tsx';
