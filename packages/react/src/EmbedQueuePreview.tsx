import { useState } from 'react';
import {
  stripQueuedMessagePreview,
  type Detail,
  type QueuedMessage,
  type SendQueuedMessageNowIntent,
} from '@ai-pier/core';
import type { PierSessionEmbedClient } from './SessionEmbed.tsx';

type SendNowMode = 'direct' | 'steer' | 'interrupt';

function resolveSendNowMode(
  detail: Detail | null | undefined,
  readOnly: boolean,
): SendNowMode | undefined {
  if (!detail || readOnly) return undefined;
  if (detail.session.device && !detail.session.device.online) return undefined;
  const state = detail.session.activity.state;
  if (state === 'waiting-approval' || state === 'waiting-input') return undefined;
  if (detail.approvals?.some((approval) => !approval.outcome)) return undefined;
  if (detail.pendingQuestions?.length) return undefined;
  if (
    detail.access.mode === 'read-only' &&
    (detail.access.reasonCode === 'session_in_use' ||
      detail.access.reasonCode === 'share_read_only')
  ) {
    return undefined;
  }
  if (state !== 'running' && state !== 'unknown' && detail.access.mode === 'reply') {
    return 'direct';
  }
  if (detail.steerableTurnId) return 'steer';
  if (detail.interruptibleTurnId) return 'interrupt';
  return undefined;
}

function sendNowTitle(mode: SendNowMode | undefined, isEn: boolean): string {
  if (mode === 'steer') return isEn ? 'Steer into current turn immediately' : '插话立即发送';
  if (mode === 'interrupt')
    return isEn ? 'Interrupt current turn and send immediately' : '打断当前轮并立即发送';
  return isEn ? 'Send immediately' : '立即发送';
}

function sendNowLabel(mode: SendNowMode | undefined, isEn: boolean): string {
  if (mode === 'steer') return isEn ? 'Insert now' : '直接插入';
  if (mode === 'interrupt') return isEn ? 'Interrupt & send' : '打断插入';
  return isEn ? 'Send now' : '立即发送';
}

function resolveItemSendNowMode(
  item: QueuedMessage,
  baseMode: SendNowMode | undefined,
  canInterruptNow: boolean,
): SendNowMode | undefined {
  if (!baseMode) return undefined;
  if (baseMode === 'steer' && item.hasSettings) {
    return canInterruptNow ? 'interrupt' : undefined;
  }
  return baseMode;
}

function resolveEmbedSendNowIntent(
  mode: SendNowMode | undefined,
  detail: Detail | null | undefined,
): SendQueuedMessageNowIntent | undefined {
  if (mode === 'steer' && detail?.steerableTurnId) {
    return { mode: 'steer', turnId: detail.steerableTurnId };
  }
  if (mode === 'interrupt' && detail?.interruptibleTurnId) {
    return { mode: 'interrupt', turnId: detail.interruptibleTurnId };
  }
  if (mode === 'direct') {
    return { mode: 'direct' };
  }
  return undefined;
}

export function EmbedQueuePreview({
  sessionId,
  detail,
  queuedMessages,
  client,
  readOnly,
  isEn,
  onChanged,
}: {
  sessionId: string;
  detail: Detail | null;
  queuedMessages: readonly QueuedMessage[];
  client: PierSessionEmbedClient;
  readOnly: boolean;
  isEn: boolean;
  onChanged: () => void | Promise<void>;
}) {
  const [sendingIds, setSendingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [cancellingIds, setCancellingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [actionError, setActionError] = useState('');

  if (queuedMessages.length === 0) return null;

  const baseSendNowMode = resolveSendNowMode(detail, readOnly);
  const canInterruptNow = Boolean(detail?.interruptibleTurnId);
  const canInvokeSendNow =
    !readOnly && Boolean(client.sendQueuedMessageNow) && Boolean(baseSendNowMode);
  const canInvokeCancel = !readOnly && Boolean(client.cancelQueuedMessage);
  const head = queuedMessages[0]!;
  const headSendNowMode = canInvokeSendNow
    ? resolveItemSendNowMode(head, baseSendNowMode, canInterruptNow)
    : undefined;
  const headOperable = head.source !== 'native' && head.cancellable !== false;
  const headSending = sendingIds.has(head.id);
  const headBusy = headSending || cancellingIds.has(head.id);
  const headTooltip = sendNowTitle(headSendNowMode, isEn);

  async function handleSendNow(queuedId: string, mode: SendNowMode | undefined) {
    if (!canInvokeSendNow || !client.sendQueuedMessageNow) return;
    if (sendingIds.has(queuedId) || cancellingIds.has(queuedId)) return;
    const intent = resolveEmbedSendNowIntent(mode, detail);
    setActionError('');
    setSendingIds((prev) => new Set(prev).add(queuedId));
    try {
      await client.sendQueuedMessageNow(sessionId, queuedId, intent ? { intent } : {});
      await onChanged();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setSendingIds((prev) => {
        if (!prev.has(queuedId)) return prev;
        const next = new Set(prev);
        next.delete(queuedId);
        return next;
      });
    }
  }

  async function handleCancel(queuedId: string) {
    if (!canInvokeCancel || !client.cancelQueuedMessage) return;
    if (sendingIds.has(queuedId) || cancellingIds.has(queuedId)) return;
    setActionError('');
    setCancellingIds((prev) => new Set(prev).add(queuedId));
    try {
      await client.cancelQueuedMessage(sessionId, queuedId);
      await onChanged();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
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
    <div className="pier-delivery-queue-shell">
      {actionError && (
        <div className="pier-delivery-queue-error" role="alert">
          <span>{actionError}</span>
        </div>
      )}
      <details className="pier-delivery-queue" data-testid="pier-embed-queue-preview">
        <summary className="pier-delivery-queue-summary">
          <span className="pier-delivery-queue-count">
            {isEn ? `${queuedMessages.length} queued` : `已排队 ${queuedMessages.length} 条`}
          </span>
          <span className="pier-delivery-queue-next">
            {stripQueuedMessagePreview(head.text).text || (isEn ? 'Image' : '图片')}
          </span>
          {headSendNowMode && headOperable && (
            <button
              type="button"
              className="pier-delivery-queue-action is-primary is-head"
              data-testid="pier-embed-queue-head-send-now"
              title={headTooltip}
              disabled={headBusy}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                void handleSendNow(head.id, headSendNowMode);
              }}
            >
              {headSending ? (isEn ? 'Sending…' : '发送中…') : sendNowLabel(headSendNowMode, isEn)}
            </button>
          )}
        </summary>
        <ol className="pier-delivery-queue-list">
          {queuedMessages.map((item) => {
            const operable = item.source !== 'native' && item.cancellable !== false;
            const itemMode = canInvokeSendNow
              ? resolveItemSendNowMode(item, baseSendNowMode, canInterruptNow)
              : undefined;
            const isSending = sendingIds.has(item.id);
            const isCancelling = cancellingIds.has(item.id);
            const busy = isSending || isCancelling;
            return (
              <li key={item.id} className="pier-delivery-queue-item">
                <span className="pier-delivery-queue-item-text">
                  {item.sender?.label ? `[${item.sender.label}] ` : ''}
                  {stripQueuedMessagePreview(item.text).text || (isEn ? 'Image' : '图片')}
                </span>
                {operable && (itemMode || canInvokeCancel) && (
                  <span className="pier-delivery-queue-item-actions">
                    {itemMode && (
                      <button
                        type="button"
                        className="pier-delivery-queue-action is-primary"
                        data-testid="pier-embed-queue-item-send-now"
                        title={sendNowTitle(itemMode, isEn)}
                        disabled={busy}
                        onClick={() => void handleSendNow(item.id, itemMode)}
                      >
                        {isSending ? (isEn ? 'Sending…' : '发送中…') : sendNowLabel(itemMode, isEn)}
                      </button>
                    )}
                    {canInvokeCancel && (
                      <button
                        type="button"
                        className="pier-delivery-queue-action"
                        data-testid="pier-embed-queue-item-cancel"
                        disabled={busy}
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
              </li>
            );
          })}
        </ol>
      </details>
    </div>
  );
}
