import {
  PierError,
  type Detail,
  type PeerMessageReplyMode,
  type Receipt,
  type ReplyImage,
  type ReplySettings,
  type SendQueuedMessageNowResult,
  type SessionMention,
  type TurnDelivery,
} from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import type { DeviceHub } from '../device-hub.ts';
import { isDetailReadyForDrain } from '../session-queue-dispatch.ts';
import type { SessionQueueManager } from '../session-queue-manager.ts';
import { checkSendNowBlockedReason } from '../session-queue-send-now.ts';
import { hasExplicitQueueReplySettings } from '../session-queue-types.ts';
import { annotateRedirectReceipt } from '../session-target-redirect.ts';
import type { JournalStorage } from '../storage/types.ts';

export interface MessageRouteBody {
  text: string;
  requestId: string;
  images?: ReplyImage[];
  settings?: ReplySettings;
  delivery?: TurnDelivery;
  queueIfBusy?: boolean;
  sendNowIfBusy?: boolean;
  mentions?: SessionMention[];
  actor?: 'agent';
  fromSessionId?: string;
  replyMode?: PeerMessageReplyMode;
}

export type SendNowIfBusyResolution =
  | { action: 'direct'; delivery?: TurnDelivery }
  | { action: 'handled'; receipt: Receipt };

function mergeSendNowReceipt(input: {
  queuedReceipt: Receipt;
  sendNowResult: SendQueuedMessageNowResult;
  targetSessionId: string;
  requestedSessionId: string;
  redirected: boolean;
  requestId: string;
}): Receipt {
  const {
    queuedReceipt,
    sendNowResult,
    targetSessionId,
    requestedSessionId,
    redirected,
    requestId,
  } = input;

  let merged: Receipt;
  if (sendNowResult.mode === 'interrupt_and_dispatch') {
    merged = {
      ...queuedReceipt,
      sessionId: queuedReceipt.sessionId ?? targetSessionId,
      clientMessageId: queuedReceipt.clientMessageId ?? requestId,
      queued: true,
      queuedId: sendNowResult.queuedId,
      queuePosition: 1,
      ...(sendNowResult.interruptedTurnId && {
        interruptedTurnId: sendNowResult.interruptedTurnId,
      }),
    };
  } else {
    merged = sendNowResult.receipt
      ? {
          ...sendNowResult.receipt,
          nativeId: sendNowResult.receipt.nativeId || queuedReceipt.nativeId,
          sessionId: sendNowResult.receipt.sessionId ?? targetSessionId,
          clientMessageId: sendNowResult.receipt.clientMessageId ?? requestId,
          queued: false,
          queuedId: sendNowResult.queuedId,
        }
      : {
          nativeId: queuedReceipt.nativeId,
          sessionId: targetSessionId,
          clientMessageId: requestId,
          queued: false,
          queuedId: sendNowResult.queuedId,
        };
  }

  return redirected ? annotateRedirectReceipt(merged, requestedSessionId, targetSessionId) : merged;
}

/**
 * Single source of truth for `sendNowIfBusy: true` on `POST /api/sessions/:id/messages`.
 *
 * - Idle with no active send/queue -> zero-overhead direct dispatch.
 * - Running + steerable (no explicit reply settings) -> direct live steer.
 * - Running + interruptible -> idempotently persist via `enqueueToDaemon()`, then delegate
 *   atomic prioritize + interrupt + 80ms drain to `sessionQueue.sendNow`.
 * - Blocked or neither idle/steerable/interruptible -> fail-closed 409 `queue_send_now_unavailable`
 *   (never silently leaves the message queued).
 */
export async function resolveSendNowIfBusy(input: {
  targetSessionId: string;
  requestedSessionId: string;
  redirected: boolean;
  requestId: string;
  delivery?: TurnDelivery;
  explicitSettings?: ReplySettings;
  service: PierService;
  hub?: DeviceHub;
  journal: JournalStorage;
  sessionQueue: SessionQueueManager;
  enqueueToDaemon(options?: { skipAutoDrain?: boolean }): Promise<Receipt>;
}): Promise<SendNowIfBusyResolution> {
  const {
    targetSessionId,
    requestedSessionId,
    redirected,
    requestId,
    delivery,
    explicitSettings,
    service,
    hub,
    journal,
    sessionQueue,
    enqueueToDaemon,
  } = input;

  const alreadyRecorded =
    (await journal.hasOperation(requestId)) || Boolean(await hub?.store.operationRoute(requestId));
  if (alreadyRecorded) {
    return { action: 'direct', delivery };
  }

  const hasActiveQueue = sessionQueue.enabled && (await sessionQueue.hasActive(targetSessionId));
  const hasActiveSend = Boolean(await journal.hasActiveSend?.(targetSessionId));

  let probed: Detail;
  try {
    probed = await service.read(targetSessionId, {
      recentTurns: 1,
      toolBodies: 'on-demand',
    });
  } catch (error) {
    if (error instanceof PierError && error.code === 'device_offline') {
      throw new PierError('queue_send_now_unavailable', '目标设备当前离线，无法立即发送。', 409);
    }
    throw error;
  }

  const isIdleReady =
    !hasActiveSend && isDetailReadyForDrain(probed) && probed.access.mode === 'reply';
  if (isIdleReady && !hasActiveQueue) {
    return { action: 'direct', delivery };
  }

  const blocked = checkSendNowBlockedReason(probed);
  if (blocked) {
    throw new PierError('queue_send_now_unavailable', blocked, 409);
  }

  if (isIdleReady) {
    return { action: 'direct', delivery };
  }

  if (
    !hasActiveSend &&
    probed.steerableTurnId &&
    !hasExplicitQueueReplySettings(explicitSettings)
  ) {
    return {
      action: 'direct',
      delivery: delivery ?? { mode: 'steer', turnId: probed.steerableTurnId },
    };
  }

  if (probed.interruptibleTurnId) {
    if (!sessionQueue.enabled) {
      throw new PierError('queue_unavailable', '当前服务实例未启用持久消息队列。', 503);
    }
    const queuedReceipt = await enqueueToDaemon({ skipAutoDrain: true });
    if (!queuedReceipt.queuedId) {
      return { action: 'handled', receipt: queuedReceipt };
    }
    let sendNowResult: SendQueuedMessageNowResult;
    try {
      sendNowResult = await sessionQueue.sendNow(targetSessionId, queuedReceipt.queuedId, {
        mode: 'interrupt',
        turnId: probed.interruptibleTurnId,
      });
    } catch (error) {
      const latestRow = await sessionQueue.findById(targetSessionId, queuedReceipt.queuedId);
      if (latestRow?.status === 'delivered') {
        const converged = mergeSendNowReceipt({
          queuedReceipt,
          sendNowResult: {
            sessionId: targetSessionId,
            queuedId: queuedReceipt.queuedId,
            mode: 'dispatched',
          },
          targetSessionId,
          requestedSessionId,
          redirected,
          requestId,
        });
        return { action: 'handled', receipt: converged };
      }
      if (latestRow?.status === 'dispatching') {
        if (error instanceof PierError && error.code === 'delivery_unknown') {
          throw error;
        }
        const converged = mergeSendNowReceipt({
          queuedReceipt,
          sendNowResult: {
            sessionId: targetSessionId,
            queuedId: queuedReceipt.queuedId,
            mode: 'dispatched',
          },
          targetSessionId,
          requestedSessionId,
          redirected,
          requestId,
        });
        return { action: 'handled', receipt: converged };
      }
      if (latestRow?.status === 'queued') {
        await sessionQueue.cancel(targetSessionId, queuedReceipt.queuedId).catch(() => {});
        if (
          error instanceof PierError &&
          (error.code === 'queue_dispatching' || error.code === 'session_dispatching')
        ) {
          throw new PierError('queue_send_now_unavailable', error.message, 409);
        }
      }
      throw error;
    }
    return {
      action: 'handled',
      receipt: mergeSendNowReceipt({
        queuedReceipt,
        sendNowResult,
        targetSessionId,
        requestedSessionId,
        redirected,
        requestId,
      }),
    };
  }

  throw new PierError(
    'queue_send_now_unavailable',
    hasActiveSend
      ? '当前会话有消息正在投递中，请稍候再试。'
      : '当前会话正在运行且不支持直接插入或中断，请等待当前轮次完成。',
    409,
  );
}
