import type { Receipt } from '@ai-pier/core';
import { isShutdownPreDeliveryFailure, isTransientCallbackFailure } from './callback-errors.ts';
import type { Delivery, ReviewTerminal } from './callback-state.ts';
import type { MatterDelegation } from './model.ts';
import type { DelegationTransitionPatch } from './store-types.ts';

export type CallbackSignal =
  | { kind: 'ack'; receipt: Receipt }
  | { kind: 'terminal'; event: ReviewTerminal }
  | { kind: 'unconfirmed'; code: string; bumpAttempt?: boolean }
  | { kind: 'reconcile_retry'; code: string; retryLimit?: number }
  | { kind: 'unconfirmed_timeout'; reason: string }
  | { kind: 'failure'; code: string; busyLimit?: number }
  | { kind: 'resnapshot'; requestId: string; payloadText: string }
  | {
      kind: 'abort_ineligible';
      requestId: string;
      attempt: number;
      preserveReplay?: boolean;
    };

export type ObserveChange = { patch: DelegationTransitionPatch; delivery?: Delivery };

function stripPendingPayload(delivery: Delivery): Delivery {
  const {
    pendingTargetSessionId: _target,
    pendingPayloadText: _payload,
    replayRequestId: _replay,
    ...rest
  } = delivery;
  return rest;
}

function replaySnapshotFields(delivery: Delivery): Partial<Delivery> {
  return {
    ...(delivery.pendingTargetSessionId && {
      pendingTargetSessionId: delivery.pendingTargetSessionId,
    }),
    ...(delivery.pendingPayloadText && { pendingPayloadText: delivery.pendingPayloadText }),
    replayRequestId: true,
  };
}

function matches(delivery: Delivery, event: ReviewTerminal): boolean {
  if (event.requestId && event.requestId !== delivery.requestId) return false;
  if (event.turnId && delivery.turnId && event.turnId !== delivery.turnId) return false;
  return (
    event.requestId === delivery.requestId ||
    Boolean(event.turnId && event.turnId === delivery.turnId)
  );
}

function finish(delivery: Delivery, event: ReviewTerminal, isChildBusy: boolean): ObserveChange {
  // Keep the correlated terminal until the child is known to be quiescent.
  // A genuine new child round replaces this generation and its evidence.
  if (event.type === 'turn.completed' && isChildBusy) {
    return { delivery: { ...delivery, early: event }, patch: {} };
  }
  const review: Delivery = {
    requestId: delivery.requestId,
    attempt: delivery.attempt,
    phase: delivery.phase,
    turnId: delivery.turnId ?? event.turnId,
  };
  if (event.type === 'turn.completed') {
    return {
      delivery: review,
      patch: { status: 'completed', pendingCallback: false, closeReason: 'auto_idle' },
    };
  }
  return {
    delivery: { ...review, phase: 'stopped' },
    patch: {
      lastSummary: `主控验收轮次未成功结束（${event.type}），请人工核对。请求 ${delivery.requestId}`,
    },
  };
}

export function observeCallbackDelivery(
  d: MatterDelegation,
  delivery: Delivery | undefined,
  signal: CallbackSignal,
  isChildBusy: boolean,
): ObserveChange | undefined {
  if (
    !delivery ||
    d.pendingCallback ||
    (d.status !== 'reviewing' && d.status !== 'waiting-approval') ||
    delivery.phase === 'busy' ||
    delivery.phase === 'retry_wait' ||
    delivery.phase === 'stopped' ||
    delivery.phase === 'supervisor_unavailable'
  ) {
    return;
  }
  const { requestId, attempt } = delivery;
  if (signal.kind === 'terminal') {
    const { event } = signal;
    if (
      d.status !== 'reviewing' ||
      (!event.requestId && !event.turnId) ||
      (event.requestId && event.requestId !== requestId)
    ) {
      return;
    }
    if (delivery.phase === 'delivered') {
      return matches(delivery, event) ? finish(delivery, event, isChildBusy) : undefined;
    }
    // Native completion can precede the journal acknowledgement. Never infer
    // acceptance from the event alone or replace a request-scoped observation.
    if (
      delivery.early &&
      (delivery.early.requestId || (!event.requestId && delivery.early.turnId === event.turnId))
    ) {
      return;
    }
    return { delivery: { ...delivery, early: event }, patch: {} };
  }
  if (signal.kind === 'abort_ineligible') {
    if (
      delivery.requestId !== signal.requestId ||
      delivery.attempt !== signal.attempt ||
      (delivery.phase !== 'sending' && delivery.phase !== 'unconfirmed')
    ) {
      return;
    }
    if (signal.preserveReplay && delivery.replayRequestId && delivery.pendingPayloadText) {
      return {
        delivery: {
          phase: 'retry_wait',
          requestId,
          attempt,
          ...replaySnapshotFields(delivery),
        },
        patch: { pendingCallback: true },
      };
    }
    return { delivery: undefined, patch: { pendingCallback: true } };
  }
  if (signal.kind === 'resnapshot') {
    if (delivery.requestId !== signal.requestId || delivery.phase !== 'sending') return;
    return {
      delivery: { ...delivery, pendingPayloadText: signal.payloadText },
      patch: {},
    };
  }
  if (delivery.phase === 'delivered') return;
  if (
    signal.kind === 'ack' &&
    (!signal.receipt.sessionId || signal.receipt.sessionId === d.supervisorSessionId)
  ) {
    const { turnStatus } = signal.receipt;
    const turnId = signal.receipt.queuedId ? undefined : signal.receipt.turnId;
    const ack: Delivery = { requestId, attempt, phase: 'delivered', ...(turnId && { turnId }) };
    if (turnStatus === 'failed') {
      return finish(ack, { type: 'turn.failed', requestId }, isChildBusy);
    }
    if (delivery.early && matches(ack, delivery.early)) {
      return finish(ack, delivery.early, isChildBusy);
    }
    return {
      delivery: ack,
      patch:
        !turnId && d.status === 'reviewing'
          ? { lastSummary: `主控已接收验收消息，尚无关联轮次，请核对请求 ${requestId}。` }
          : delivery.phase === 'unconfirmed'
            ? { lastSummary: `主控已接收消息，等待关联轮次结束。请求 ${requestId}` }
            : {},
    };
  }
  if (signal.kind === 'reconcile_retry') {
    const retryLimit = signal.retryLimit;
    if (retryLimit === undefined || attempt < retryLimit) {
      return {
        delivery: {
          phase: 'retry_wait',
          requestId,
          attempt: attempt + 1,
          recoverableCode: signal.code,
          ...replaySnapshotFields(delivery),
        },
        patch: { pendingCallback: true },
      };
    }
    return {
      delivery: stripPendingPayload({ ...delivery, phase: 'stopped' }),
      patch: {
        status: 'needs-human',
        pendingCallback: false,
        escalation: {
          reason: `主控验收消息对账补投已达上限（${signal.code}），请人工核查主控与子会话结果。 请求 ${requestId}`,
          raisedBy: 'system',
          raisedAt: new Date().toISOString(),
        },
        bumpEscalationRevision: true,
      },
    };
  }
  if (signal.kind === 'unconfirmed_timeout') {
    return {
      delivery: stripPendingPayload({ ...delivery, phase: 'stopped' }),
      patch: {
        status: 'needs-human',
        pendingCallback: false,
        escalation: {
          reason: signal.reason,
          raisedBy: 'system',
          raisedAt: new Date().toISOString(),
        },
        bumpEscalationRevision: true,
      },
    };
  }
  if (signal.kind !== 'failure') {
    const code = signal.kind === 'ack' ? 'session_mismatch' : signal.code;
    const bumpAttempt = signal.kind === 'unconfirmed' && Boolean(signal.bumpAttempt);
    const nowIso = new Date().toISOString();
    const unconfirmedSince = delivery.unconfirmedSince ?? nowIso;
    const unconfirmedAttempts =
      delivery.phase === 'unconfirmed'
        ? (delivery.unconfirmedAttempts ?? 0) + (bumpAttempt ? 1 : 0)
        : 0;
    // Preserve `'delivery_unknown'` origin so subsequent backoff ticks know send() already returned.
    const unconfirmedCode =
      delivery.phase === 'unconfirmed' && delivery.unconfirmedCode === 'delivery_unknown'
        ? 'delivery_unknown'
        : code;
    const lastSummary = `主控验收消息送达待核（${code}），请核对请求 ${requestId}，系统不会自动重发。`;
    if (
      delivery.phase === 'unconfirmed' &&
      !bumpAttempt &&
      delivery.unconfirmedSince !== undefined &&
      delivery.unconfirmedCode === unconfirmedCode &&
      d.lastSummary === lastSummary
    ) {
      return;
    }
    return {
      delivery: {
        ...delivery,
        phase: 'unconfirmed',
        unconfirmedSince,
        unconfirmedAttempts,
        unconfirmedCode,
      },
      patch: { lastSummary },
    };
  }
  const { code, busyLimit } = signal;
  const preserveReplay = delivery.replayRequestId === true && Boolean(delivery.pendingPayloadText);
  // Shutdown/broker-detach pre-delivery rejections NEVER mark `needs-human`; always roll back
  // to `pendingCallback = true` (`retry_wait`) so the restarted daemon cleanly delivers once.
  if (isShutdownPreDeliveryFailure(code)) {
    return {
      delivery: {
        phase: 'retry_wait',
        requestId,
        attempt,
        recoverableCode: code,
        ...(preserveReplay && replaySnapshotFields(delivery)),
      },
      patch: { pendingCallback: true },
    };
  }
  const isTransient = isTransientCallbackFailure(code);
  if (isTransient && busyLimit !== undefined && attempt < busyLimit) {
    return {
      delivery: {
        phase: code === 'send_in_progress' ? 'busy' : 'retry_wait',
        requestId,
        attempt: attempt + 1,
        ...(code !== 'send_in_progress' && { recoverableCode: code }),
        ...(preserveReplay && replaySnapshotFields(delivery)),
      },
      patch: { pendingCallback: true },
    };
  }
  const reason =
    code === 'delivery_unknown'
      ? `主控验收消息送达状态未知（${code}），请先核对主控会话，再人工查看子会话结果。`
      : `无法自动唤醒主控会话进行验收（${code}），请人工查看子会话结果。`;
  return {
    delivery: isTransient
      ? stripPendingPayload({
          ...delivery,
          phase: 'supervisor_unavailable',
          recoverableCode: code,
          resumeStatus: d.status,
        })
      : stripPendingPayload({ ...delivery, phase: 'stopped' }),
    patch: {
      status: 'needs-human',
      pendingCallback: false,
      escalation: {
        reason: reason + ' 请求 ' + requestId,
        raisedBy: 'system',
        raisedAt: new Date().toISOString(),
      },
      bumpEscalationRevision: true,
    },
  };
}
