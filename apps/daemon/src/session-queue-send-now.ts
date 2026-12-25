import { createHash } from 'node:crypto';
import {
  PierError,
  type Detail,
  type ReplySettings,
  type SendQueuedMessageNowResult,
} from '@ai-pier/core';
import { parseRemote } from './device-hub.ts';
import type { DeviceHub } from './device-hub.ts';
import { FederatedService } from './federated-service.ts';
import {
  dispatchQueuedRow,
  isDetailReadyForDrain,
  isTransientDrainError,
  TRANSIENT_REQUEUE_BACKOFF_MS,
  type QueuedDispatchDeps,
} from './session-queue-dispatch.ts';
import type {
  ClaimQueuedMessageByIdResult,
  PrioritizeQueuedMessageOutcome,
  StoredQueuedMessageRow,
} from './session-queue-types.ts';

export interface SendNowDeps extends QueuedDispatchDeps {
  hub?: DeviceHub;
  trackActiveSession(sessionId: string): void;
  untrackIfEmpty(sessionId: string): Promise<void>;
}

function deterministicUuid(
  namespace: string,
  sessionId: string,
  queuedId: string,
  turnId: string,
): string {
  const bytes = createHash('sha256')
    .update(`pier:${namespace}:${sessionId}:${queuedId}:${turnId}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function hasPendingHumanInteraction(detail: Detail): boolean {
  const state = detail.session.activity.state;
  if (state === 'waiting-approval' || state === 'waiting-input') return true;
  if (detail.approvals?.some((approval) => !approval.outcome)) return true;
  if (detail.pendingQuestions?.length) return true;
  return false;
}

function hasExplicitReplySettings(settings?: ReplySettings): boolean {
  if (!settings) return false;
  return Boolean(
    settings.model ||
    settings.effort ||
    settings.permissionMode ||
    settings.provider ||
    settings.disallowedTools?.length,
  );
}

function unavailableError(reason: string): PierError {
  return new PierError('queue_send_now_unavailable', reason, 409);
}

function assertTargetQueuedStatus(row: StoredQueuedMessageRow | undefined): StoredQueuedMessageRow {
  if (!row) {
    throw new PierError('queue_item_not_found', '未找到对应的排队消息。', 404);
  }
  if (row.status === 'dispatching') {
    throw new PierError('queue_dispatching', '该消息已进入发送流程，无需重复触发。', 409);
  }
  if (row.status !== 'queued') {
    throw new PierError('queue_already_settled', '该排队消息已送达或已取消。', 409);
  }
  return row;
}

function assertClaimOutcome(
  claimed: ClaimQueuedMessageByIdResult,
): Extract<ClaimQueuedMessageByIdResult, { outcome: 'claimed' }>['row'] {
  if (claimed.outcome === 'claimed') return claimed.row;
  if (claimed.outcome === 'not_found') {
    throw new PierError('queue_item_not_found', '未找到对应的排队消息。', 404);
  }
  if (claimed.outcome === 'already_dispatching') {
    throw new PierError('queue_dispatching', '该消息已进入发送流程，无需重复触发。', 409);
  }
  if (claimed.outcome === 'session_dispatching') {
    throw new PierError('queue_dispatching', '当前会话已有排队消息正在发送，请稍候。', 409);
  }
  throw new PierError('queue_already_settled', '该排队消息已送达或已取消。', 409);
}

function assertPrioritizeOutcome(outcome: PrioritizeQueuedMessageOutcome): void {
  if (outcome === 'prioritized') return;
  if (outcome === 'not_found') {
    throw new PierError('queue_item_not_found', '未找到对应的排队消息。', 404);
  }
  if (outcome === 'already_dispatching') {
    throw new PierError('queue_dispatching', '该消息已进入发送流程，无法重新排序。', 409);
  }
  throw new PierError('queue_already_settled', '该排队消息已送达或已取消。', 409);
}

function isSteerFallbackError(error: unknown): boolean {
  if (!(error instanceof PierError)) return false;
  return (
    error.code === 'delivery_unavailable' ||
    error.code === 'reply_settings_unavailable' ||
    error.code === 'send_in_progress' ||
    error.code === 'turn_not_active' ||
    error.code === 'turn_completed' ||
    error.code === 'turn_not_found' ||
    error.code === 'steer_unavailable'
  );
}

function isInterruptStaleError(error: unknown): boolean {
  if (!(error instanceof PierError)) return false;
  return (
    error.code === 'interrupt_unavailable' ||
    error.code === 'turn_not_active' ||
    error.code === 'turn_completed' ||
    error.code === 'turn_not_found' ||
    error.status === 409
  );
}

function checkBlockedReason(detail: Detail): string | undefined {
  if (detail.session.device && !detail.session.device.online) {
    return '目标设备当前离线，无法立即发送。';
  }
  if (hasPendingHumanInteraction(detail)) {
    return '当前会话正在等待审批或提问回复，请先完成交互后再立即发送。';
  }
  if (detail.access.mode === 'read-only' && detail.access.reasonCode === 'session_in_use') {
    return '原客户端正在占用该会话，当前无法立即发送。';
  }
  if (
    detail.access.mode === 'read-only' &&
    !detail.steerableTurnId &&
    !detail.interruptibleTurnId
  ) {
    return detail.access.reason || '当前会话处于只读状态，无法立即发送。';
  }
  return undefined;
}

async function readLiveDetail(deps: SendNowDeps, sessionId: string): Promise<Detail> {
  try {
    return await deps.service.read(sessionId, {
      recentTurns: 1,
      toolBodies: 'on-demand',
    });
  } catch (error) {
    if (error instanceof PierError && error.code === 'device_offline') {
      throw unavailableError('目标设备当前离线，无法立即发送。');
    }
    throw error;
  }
}

async function dispatchClaimedDirect(
  deps: SendNowDeps,
  row: StoredQueuedMessageRow,
  detail: Detail,
): Promise<SendQueuedMessageNowResult> {
  try {
    const receipt = await dispatchQueuedRow(deps, row, detail, { rethrowOnFailure: true });
    await deps.untrackIfEmpty(row.sessionId);
    return {
      sessionId: row.sessionId,
      queuedId: row.id,
      mode: 'dispatched',
      ...(receipt && { receipt }),
    };
  } catch (error) {
    if (isTransientDrainError(error)) {
      await deps.store.requeue(row.id);
      await deps.notifyQueueChanged(row.sessionId);
      deps.scheduleDrain(row.sessionId, TRANSIENT_REQUEUE_BACKOFF_MS);
      throw unavailableError(
        error instanceof PierError ? error.message : '会话当前繁忙，已放回队列等待发送。',
      );
    }
    const code = error instanceof PierError ? error.code : 'delivery_unknown';
    const message = error instanceof PierError ? error.message : '排队消息投递失败，请核对原会话。';
    await deps.store.markFailed(row.id, code, message);
    if (row.payload.isHumanSend && deps.humanSendLifecycleListeners.size) {
      deps.emitHumanSend({
        sessionId: row.sessionId,
        requestId: row.requestId,
        phase: 'failed',
        code,
        deliveryUnknown: code === 'delivery_unknown',
      });
    }
    await deps.notifyQueueChanged(row.sessionId);
    await deps.untrackIfEmpty(row.sessionId);
    throw error;
  }
}

async function interruptAndPrioritize(
  deps: SendNowDeps,
  sessionId: string,
  queuedId: string,
  turnId: string,
): Promise<SendQueuedMessageNowResult> {
  assertPrioritizeOutcome(await deps.store.prioritize(sessionId, queuedId));
  deps.trackActiveSession(sessionId);
  await deps.notifyQueueChanged(sessionId);

  const interruptRequestId = deterministicUuid(
    'queue-send-now-interrupt',
    sessionId,
    queuedId,
    turnId,
  );
  try {
    if (deps.service instanceof FederatedService && parseRemote(sessionId)) {
      await deps.service.dispatchRemote(sessionId, 'interrupt', interruptRequestId, { turnId });
    } else {
      if (await deps.hub?.store.operationRoute(interruptRequestId)) {
        throw new PierError('request_conflict', '这个请求标识已用于远程操作。', 409);
      }
      const { cwd, deliver } = await deps.service.prepareInterrupt(sessionId, turnId);
      await deps.journal.dispatch(sessionId, turnId, interruptRequestId, deliver, {
        cwd,
        kind: 'interrupt',
      });
    }
    deps.log.info(
      { sessionId, queuedId, operationId: interruptRequestId, nativeTurn: turnId },
      'pier.queue.send_now_interrupted',
    );
  } catch (error) {
    if (!isInterruptStaleError(error)) throw error;
    const freshDetail = await readLiveDetail(deps, sessionId);
    const hasActiveSend = Boolean(await deps.journal.hasActiveSend?.(sessionId));
    if (
      isDetailReadyForDrain(freshDetail) &&
      freshDetail.access.mode === 'reply' &&
      !hasActiveSend
    ) {
      const claimed = assertClaimOutcome(await deps.store.claimById(sessionId, queuedId));
      await deps.notifyQueueChanged(sessionId);
      return dispatchClaimedDirect(deps, claimed, freshDetail);
    }
    throw unavailableError(
      error instanceof PierError
        ? error.message
        : '当前轮次无法中断，该消息已置顶，将在当前轮结束后优先发送。',
    );
  }

  deps.scheduleDrain(sessionId, 80);
  return {
    sessionId,
    queuedId,
    mode: 'interrupt_and_dispatch',
    interruptedTurnId: turnId,
  };
}

export async function sendQueuedMessageNow(
  deps: SendNowDeps,
  sessionId: string,
  queuedId: string,
): Promise<SendQueuedMessageNowResult> {
  const existing = assertTargetQueuedStatus(await deps.store.findById(sessionId, queuedId));
  const detail = await readLiveDetail(deps, sessionId);

  const blocked = checkBlockedReason(detail);
  if (blocked) throw unavailableError(blocked);

  const hasActiveSend = Boolean(await deps.journal.hasActiveSend?.(sessionId));

  // Case 1: Session is idle and ready -> claim target row and dispatch directly.
  if (isDetailReadyForDrain(detail) && detail.access.mode === 'reply' && !hasActiveSend) {
    const claimed = assertClaimOutcome(await deps.store.claimById(sessionId, queuedId));
    await deps.notifyQueueChanged(sessionId);
    return dispatchClaimedDirect(deps, claimed, detail);
  }

  // Case 2: Session supports live steer and queued row carries no explicit reply settings.
  if (
    detail.steerableTurnId &&
    !hasActiveSend &&
    !hasExplicitReplySettings(existing.payload.settings)
  ) {
    const claimed = assertClaimOutcome(await deps.store.claimById(sessionId, queuedId));
    await deps.notifyQueueChanged(sessionId);
    const steerRequestId = deterministicUuid(
      'queue-send-now-steer',
      sessionId,
      queuedId,
      detail.steerableTurnId,
    );
    try {
      const receipt = await dispatchQueuedRow(deps, claimed, detail, {
        delivery: { mode: 'steer', turnId: detail.steerableTurnId },
        requestIdOverride: steerRequestId,
        rethrowOnFailure: true,
      });
      await deps.untrackIfEmpty(sessionId);
      return {
        sessionId,
        queuedId,
        mode: 'steered',
        ...(receipt && { receipt }),
      };
    } catch (error) {
      if (isSteerFallbackError(error)) {
        const freshDetail = await readLiveDetail(deps, sessionId);
        const stillHasActiveSend = Boolean(await deps.journal.hasActiveSend?.(sessionId));
        const freshBlocked = checkBlockedReason(freshDetail);
        if (
          !freshBlocked &&
          isDetailReadyForDrain(freshDetail) &&
          freshDetail.access.mode === 'reply' &&
          !stillHasActiveSend
        ) {
          return dispatchClaimedDirect(deps, claimed, freshDetail);
        }
        await deps.store.requeue(claimed.id);
        await deps.notifyQueueChanged(sessionId);
        if (!freshBlocked && freshDetail.interruptibleTurnId) {
          return interruptAndPrioritize(deps, sessionId, queuedId, freshDetail.interruptibleTurnId);
        }
        throw unavailableError(
          freshBlocked ??
            (error instanceof PierError
              ? error.message
              : '当前轮次暂不支持热插话，消息已保留在队列中。'),
        );
      }
      await deps.store.requeue(claimed.id);
      await deps.notifyQueueChanged(sessionId);
      throw error;
    }
  }

  // Case 3: Session is running and interruptible -> prioritize to head + interrupt current turn + schedule drain.
  if (detail.interruptibleTurnId) {
    return interruptAndPrioritize(deps, sessionId, queuedId, detail.interruptibleTurnId);
  }

  // Case 4: Not idle, not steerable, not interruptible -> fail closed with clear reason.
  throw unavailableError(
    hasActiveSend
      ? '当前会话有消息正在投递中，请稍候再试。'
      : '当前会话正在运行且不支持插话或中断，请等待当前轮次完成。',
  );
}
