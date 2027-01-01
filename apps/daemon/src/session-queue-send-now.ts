import { createHash } from 'node:crypto';
import {
  PierError,
  type Detail,
  type SendQueuedMessageNowIntent,
  type SendQueuedMessageNowResult,
} from '@ai-pier/core';
import { parseRemote } from './device-hub.ts';
import type { DeviceHub } from './device-hub.ts';
import { FederatedService } from './federated-service.ts';
import { BrokerDetachedError } from './runtime-broker-protocol.ts';
import {
  dispatchQueuedRow,
  isDetailReadyForDrain,
  isTransientDrainError,
  TRANSIENT_REQUEUE_BACKOFF_MS,
  type QueuedDispatchDeps,
} from './session-queue-dispatch.ts';
import {
  effectiveQueuePrincipalId,
  effectiveQueueSubmissionId,
  hasExplicitQueueReplySettings,
  type ClaimQueuedMessageByIdResult,
  type PrioritizeQueuedMessageOutcome,
  type StoredQueuedMessageRow,
} from './session-queue-types.ts';

export interface SendNowDeps extends QueuedDispatchDeps {
  hub?: DeviceHub;
  trackActiveAttempt?(row: StoredQueuedMessageRow): () => void;
  trackActiveSession(sessionId: string): void;
  untrackIfEmpty(sessionId: string): Promise<void>;
}

/**
 * Strict allowlist of pre-delivery steer rejections where the message is guaranteed
 * not to have been delivered to the runtime. Any other error (including `delivery_unknown`
 * or unknown runtime failures) MUST NOT requeue and MUST fail closed to prevent double-send.
 */
const PRE_DELIVERY_STEER_ERROR_CODES = new Set([
  'turn_not_steerable',
  'delivery_unavailable',
  'reply_settings_unavailable',
  'send_in_progress',
  'session_in_use',
  'device_offline',
  'broker_detached',
  'server_shutting_down',
  'turn_not_active',
  'turn_completed',
  'turn_not_found',
  'steer_unavailable',
  'invalid_request',
]);

/**
 * Strict allowlist of stale-turn interrupt errors where the targeted turn has already ended
 * or cannot be interrupted. Never swallow unrelated 409 errors such as `request_conflict`.
 */
const STALE_INTERRUPT_ERROR_CODES = new Set([
  'turn_not_active',
  'turn_completed',
  'turn_not_found',
  'turn_not_interruptible',
  'interrupt_unavailable',
]);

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

function unavailableError(reason: string): PierError {
  return new PierError('queue_send_now_unavailable', reason, 409);
}

function intentConflictError(reason: string): PierError {
  return new PierError('queue_send_now_intent_conflict', reason, 409);
}

function brokerDetachedDeliveryUnknown(): PierError {
  return new PierError(
    'delivery_unknown',
    '运行时连接在投递过程中断开，投递结果待对账确认，请核对原会话状态。',
    502,
  );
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

function isPreDeliverySteerError(error: unknown): error is PierError {
  return error instanceof PierError && PRE_DELIVERY_STEER_ERROR_CODES.has(error.code);
}

function isInterruptStaleError(error: unknown): boolean {
  return error instanceof PierError && STALE_INTERRUPT_ERROR_CODES.has(error.code);
}

export function checkSendNowBlockedReason(detail: Detail): string | undefined {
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

async function markFailedAndNotify(
  deps: SendNowDeps,
  row: StoredQueuedMessageRow,
  operationId: string,
  error: unknown,
): Promise<void> {
  const code = error instanceof PierError ? error.code : 'delivery_unknown';
  const message = error instanceof PierError ? error.message : '排队消息投递失败，请核对原会话。';
  await deps.store.markFailed(row.id, code, message, {
    attemptOperationId: operationId,
    attemptVersion: row.payload.attemptVersion,
  });
  if (row.payload.isHumanSend && deps.humanSendLifecycleListeners.size) {
    const principalId = effectiveQueuePrincipalId(row);
    deps.emitHumanSend({
      sessionId: row.sessionId,
      requestId: operationId,
      submissionId: effectiveQueueSubmissionId(row),
      ...(principalId && { principalId }),
      phase: 'failed',
      code,
      deliveryUnknown: code === 'delivery_unknown',
    });
  }
  await deps.notifyQueueChanged(row.sessionId);
  await deps.untrackIfEmpty(row.sessionId);
}

async function dispatchClaimedDirect(
  deps: SendNowDeps,
  row: StoredQueuedMessageRow,
  detail: Detail,
  options?: { notifyBeforeDispatch?: boolean; alreadyTracked?: boolean },
): Promise<SendQueuedMessageNowResult> {
  const releaseAttempt = options?.alreadyTracked ? undefined : deps.trackActiveAttempt?.(row);
  let lifecycleStarted = false;
  try {
    if (options?.notifyBeforeDispatch) {
      await deps.notifyQueueChanged(row.sessionId);
    }
    const receipt = await dispatchQueuedRow(deps, row, detail, {
      rethrowOnFailure: true,
      onHumanLifecycleStarted: () => {
        lifecycleStarted = true;
      },
    });
    await deps.untrackIfEmpty(row.sessionId);
    return {
      sessionId: row.sessionId,
      queuedId: row.id,
      mode: 'dispatched',
      ...(receipt && { receipt }),
    };
  } catch (error) {
    if (error instanceof BrokerDetachedError) {
      throw brokerDetachedDeliveryUnknown();
    }
    if (isTransientDrainError(error)) {
      await deps.store.requeue(row.id, {
        attemptOperationId: row.requestId,
        attemptVersion: row.payload.attemptVersion,
      });
      if (lifecycleStarted && deps.humanSendLifecycleListeners.size) {
        const principalId = effectiveQueuePrincipalId(row);
        deps.emitHumanSend({
          sessionId: row.sessionId,
          requestId: row.requestId,
          submissionId: effectiveQueueSubmissionId(row),
          ...(principalId && { principalId }),
          phase: 'failed',
          code: error instanceof PierError ? error.code : 'send_in_progress',
        });
      }
      await deps.notifyQueueChanged(row.sessionId);
      deps.scheduleDrain(row.sessionId, TRANSIENT_REQUEUE_BACKOFF_MS);
      throw unavailableError(
        error instanceof PierError ? error.message : '会话当前繁忙，已放回队列等待发送。',
      );
    }
    await markFailedAndNotify(deps, row, row.requestId, error);
    throw error;
  } finally {
    releaseAttempt?.();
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
      const claimResult = await deps.store.claimById(sessionId, queuedId);
      if (claimResult.outcome === 'already_dispatching') {
        return { sessionId, queuedId, mode: 'dispatched' };
      }
      if (claimResult.outcome === 'already_settled') {
        const latest = await deps.store.findById(sessionId, queuedId);
        if (latest?.status === 'delivered') {
          return { sessionId, queuedId, mode: 'dispatched' };
        }
      }
      const claimed = assertClaimOutcome(claimResult);
      return dispatchClaimedDirect(deps, claimed, freshDetail, { notifyBeforeDispatch: true });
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
  intent?: SendQueuedMessageNowIntent,
): Promise<SendQueuedMessageNowResult> {
  const existing = assertTargetQueuedStatus(await deps.store.findById(sessionId, queuedId));
  const detail = await readLiveDetail(deps, sessionId);

  const blocked = checkSendNowBlockedReason(detail);
  if (blocked) throw unavailableError(blocked);

  const hasActiveSend = Boolean(await deps.journal.hasActiveSend?.(sessionId));
  const isIdleReady =
    isDetailReadyForDrain(detail) && detail.access.mode === 'reply' && !hasActiveSend;

  // Explicit intent validation: never silently escalate a stale steer/direct/interrupt
  // intent onto a different active turn (e.g. T1 ended -> T2 started).
  if (intent) {
    if (intent.mode === 'direct') {
      if (!isIdleReady) {
        throw intentConflictError('会话已进入新的活跃轮次，无法直接发送，请刷新后确认操作。');
      }
      const claimed = assertClaimOutcome(await deps.store.claimById(sessionId, queuedId));
      return dispatchClaimedDirect(deps, claimed, detail, { notifyBeforeDispatch: true });
    }
    if (intent.mode === 'steer') {
      if (
        hasActiveSend ||
        !detail.steerableTurnId ||
        detail.steerableTurnId !== intent.turnId ||
        hasExplicitQueueReplySettings(existing.payload.settings)
      ) {
        throw intentConflictError(
          '当前活跃轮次已变化或不再支持直接插入，未执行打断，请刷新后确认操作。',
        );
      }
      return executeSteerNow(deps, sessionId, queuedId, detail, detail.steerableTurnId, true);
    }
    if (intent.mode === 'interrupt') {
      if (!detail.interruptibleTurnId || detail.interruptibleTurnId !== intent.turnId) {
        throw intentConflictError('目标可打断轮次已变化，未打断当前轮次，请刷新后确认操作。');
      }
      return interruptAndPrioritize(deps, sessionId, queuedId, detail.interruptibleTurnId);
    }
  }

  // Legacy (intent omitted): preserve safe dispatch order without unexpected behavior changes.
  if (isIdleReady) {
    const claimed = assertClaimOutcome(await deps.store.claimById(sessionId, queuedId));
    return dispatchClaimedDirect(deps, claimed, detail, { notifyBeforeDispatch: true });
  }

  if (
    detail.steerableTurnId &&
    !hasActiveSend &&
    !hasExplicitQueueReplySettings(existing.payload.settings)
  ) {
    return executeSteerNow(deps, sessionId, queuedId, detail, detail.steerableTurnId, false);
  }

  if (detail.interruptibleTurnId) {
    return interruptAndPrioritize(deps, sessionId, queuedId, detail.interruptibleTurnId);
  }

  throw unavailableError(
    hasActiveSend
      ? '当前会话有消息正在投递中，请稍候再试。'
      : '当前会话正在运行且不支持插话或中断，请等待当前轮次完成。',
  );
}

async function executeSteerNow(
  deps: SendNowDeps,
  sessionId: string,
  queuedId: string,
  detail: Detail,
  steerableTurnId: string,
  strictIntent: boolean,
): Promise<SendQueuedMessageNowResult> {
  const steerRequestId = deterministicUuid(
    'queue-send-now-steer',
    sessionId,
    queuedId,
    steerableTurnId,
  );
  const claimed = assertClaimOutcome(
    await deps.store.claimById(sessionId, queuedId, steerRequestId),
  );
  const releaseAttempt = deps.trackActiveAttempt?.(claimed);
  let lifecycleStarted = false;
  try {
    await deps.notifyQueueChanged(sessionId);
    const receipt = await dispatchQueuedRow(deps, claimed, detail, {
      delivery: { mode: 'steer', turnId: steerableTurnId },
      requestIdOverride: steerRequestId,
      rethrowOnFailure: true,
      onHumanLifecycleStarted: () => {
        lifecycleStarted = true;
      },
    });
    await deps.untrackIfEmpty(sessionId);
    return {
      sessionId,
      queuedId,
      mode: 'steered',
      ...(receipt && { receipt }),
    };
  } catch (error) {
    if (error instanceof BrokerDetachedError) {
      // Leave row in `dispatching` with persisted `activeRequestId` for reconciliation/restart recovery.
      throw brokerDetachedDeliveryUnknown();
    }
    if (isPreDeliverySteerError(error)) {
      if (lifecycleStarted && deps.humanSendLifecycleListeners.size) {
        const principalId = effectiveQueuePrincipalId(claimed);
        deps.emitHumanSend({
          sessionId,
          requestId: steerRequestId,
          submissionId: effectiveQueueSubmissionId(claimed),
          ...(principalId && { principalId }),
          phase: 'failed',
          code: error.code,
        });
      }
      if (!strictIntent) {
        const freshDetail = await readLiveDetail(deps, sessionId);
        const stillHasActiveSend = Boolean(await deps.journal.hasActiveSend?.(sessionId));
        const freshBlocked = checkSendNowBlockedReason(freshDetail);
        if (
          !freshBlocked &&
          isDetailReadyForDrain(freshDetail) &&
          freshDetail.access.mode === 'reply' &&
          !stillHasActiveSend
        ) {
          await deps.store.setActiveRequestId(claimed.id, undefined);
          const directRow: StoredQueuedMessageRow = {
            ...claimed,
            payload: {
              ...claimed.payload,
              activeRequestId: undefined,
              attemptOperationId: undefined,
            },
          };
          return await dispatchClaimedDirect(deps, directRow, freshDetail, {
            alreadyTracked: true,
          });
        }
      }
      // Never silently escalate a user-intended non-interrupting steer into an interrupt.
      await deps.store.requeue(claimed.id, {
        attemptOperationId: steerRequestId,
        attemptVersion: claimed.payload.attemptVersion,
      });
      await deps.notifyQueueChanged(sessionId);
      throw strictIntent
        ? intentConflictError('当前轮次已结束或不再支持直接插入，未执行打断，请刷新后确认操作。')
        : unavailableError(error.message ?? '当前轮次暂不支持热插话，消息已保留在队列中。');
    }
    // Ambiguous or non-pre-delivery failure (including `delivery_unknown`): fail closed, NEVER requeue.
    await markFailedAndNotify(deps, claimed, steerRequestId, error);
    throw error;
  } finally {
    releaseAttempt?.();
  }
}
