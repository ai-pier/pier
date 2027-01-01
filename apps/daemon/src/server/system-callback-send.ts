import {
  PierError,
  normalizeQueuedSenderLabel,
  replyImageLimits,
  type QueuedMessageSender,
  type Receipt,
  type ReplyImage,
  type ReplySettings,
  type TurnDelivery,
} from '@ai-pier/core';
import { parseRemote } from '../device-hub.ts';
import { dispatchRemoteMessage } from '../federated-send.ts';
import { FederatedService } from '../federated-service.ts';
import { prepareReplyImages } from '../reply-images.ts';
import { isBusyActivityState } from '../session-queue-dispatch.ts';
import type { SessionQueueManager } from '../session-queue-manager.ts';
import { computeQueueRequestDigest } from '../session-queue-types.ts';
import { sessionStream } from '../stream-callback.ts';
import type { ServerRuntime } from '../server.ts';
import { resolveSendNowIfBusy, resolveSteerIfBusy } from './message-send-now.ts';
import { acquireAdmittedDeliveryGate } from './message-admission.ts';
import type { SessionGroupService } from '../session-groups/logical-target.ts';

const SYSTEM_MESSAGE_SENDER_KINDS = new Set<string>(['cron', 'plugin', 'system']);

export interface SystemCallbackSendOptions {
  logicalTarget?: string;
  rawTarget?: string;
  knownGroupId?: string;
  skipGroupActiveCheck?: boolean;
  images?: readonly ReplyImage[];
  queueIfBusy?: boolean;
  sendNowIfBusy?: boolean;
  steerIfBusy?: boolean;
  sender?: { kind: 'cron' | 'plugin' | 'system'; label?: string; pluginId?: string };
  sessionQueue?: SessionQueueManager;
  beforeSend?: (effectiveSettings?: ReplySettings) => Promise<void>;
}

export interface SystemCallbackSendDeps extends Pick<
  ServerRuntime,
  'service' | 'hub' | 'journal' | 'events' | 'isDraining' | 'shutdownPhases'
> {
  sessionGroups?: SessionGroupService;
  resolvePermissionPolicy(
    sessionId: string,
    replySelection?: ReplySettings,
  ): Promise<{ settings?: ReplySettings; permissionRevision: number }>;
  verifyShareableSession(id: string): Promise<void>;
}

export function buildSystemSendShuttingDownError(retryAfterSec: number): PierError {
  return new PierError(
    'server_shutting_down',
    '服务正在关闭，暂不接受新的系统消息。',
    503,
    undefined,
    {
      maintenance: true,
      retryAfterSec,
    },
  );
}

export function createSystemCallbackSender({
  service,
  hub,
  journal,
  events,
  sessionGroups,
  isDraining,
  shutdownPhases,
  resolvePermissionPolicy,
  verifyShareableSession,
}: SystemCallbackSendDeps) {
  async function executeSystemCallbackMessage(
    sessionId: string,
    text: string,
    requestId: string,
    options?: SystemCallbackSendOptions,
  ): Promise<Receipt> {
    if (options?.steerIfBusy && (options?.queueIfBusy || options?.sendNowIfBusy)) {
      throw new PierError(
        'invalid_request',
        'steerIfBusy 不能与 queueIfBusy 或 sendNowIfBusy 同时使用。',
        400,
      );
    }
    const images = options?.images;
    if (images && images.length > replyImageLimits.count) {
      throw new PierError('invalid_image', `一次最多发送 ${replyImageLimits.count} 张图片。`, 400);
    }
    const rawSenderKind: unknown = options?.sender?.kind;
    let senderKind: 'cron' | 'plugin' | 'system' = 'plugin';
    if (rawSenderKind !== undefined) {
      if (typeof rawSenderKind !== 'string' || !SYSTEM_MESSAGE_SENDER_KINDS.has(rawSenderKind)) {
        throw new PierError(
          'invalid_request',
          '系统消息发送方类型仅支持 cron、plugin 或 system。',
          400,
        );
      }
      senderKind = rawSenderKind as 'cron' | 'plugin' | 'system';
    }
    const acquireSystemGate = (): Promise<() => void> => {
      if (!sessionGroups) return Promise.resolve(() => {});
      return acquireAdmittedDeliveryGate(sessionGroups, {
        rawTarget: options?.rawTarget ?? options?.logicalTarget ?? sessionId,
        candidateSessionId: sessionId,
        knownGroupId: options?.knownGroupId,
        isLogicalTarget: Boolean(options?.logicalTarget),
        skipGroupActiveCheck: options?.skipGroupActiveCheck === true,
      });
    };

    const policy = await resolvePermissionPolicy(sessionId, undefined);
    const effectiveSettings = policy.settings;
    await options?.beforeSend?.(effectiveSettings);

    const queue =
      options?.queueIfBusy &&
      !options?.sendNowIfBusy &&
      !options?.steerIfBusy &&
      options.sessionQueue?.enabled
        ? options.sessionQueue
        : undefined;
    const activeQueue = options?.sessionQueue?.enabled ? options.sessionQueue : undefined;
    const isRemote = service instanceof FederatedService && Boolean(parseRemote(sessionId));
    const preparedImages = images?.length ? await prepareReplyImages(images) : undefined;
    const enqueueSystem = async (enqueueOptions?: {
      skipAutoDrain?: boolean;
    }): Promise<Receipt> => {
      if (!activeQueue) {
        throw new PierError('send_in_progress', '目标会话当前正在发送消息，请稍后再试。', 409);
      }
      if (isRemote) {
        if (text.length > 64_000) {
          throw new PierError('invalid_request', '附加上下文后超出远程设备的消息长度限制。', 400);
        }
        await verifyShareableSession(sessionId);
      } else {
        if (await hub?.store.operationRoute(requestId)) {
          throw new PierError('request_conflict', '这个请求标识已用于远程操作。', 409);
        }
        // Fail-closed precheck aligned with messages.ts: validate target session authorization
        // and writability before queueing so read-only/invalid targets never receive `queued: true`.
        await service.prepareSend(
          sessionId,
          text,
          preparedImages?.images,
          effectiveSettings,
          requestId,
        );
      }
      const label = normalizeQueuedSenderLabel(options?.sender?.label);
      const pluginId = normalizeQueuedSenderLabel(options?.sender?.pluginId);
      const sender: QueuedMessageSender = {
        kind: senderKind,
        ...(label && { label }),
        ...(pluginId && { pluginId }),
      };
      const digest = computeQueueRequestDigest({
        text,
        imageFingerprints: preparedImages?.fingerprints,
        settings: effectiveSettings,
      });
      const releaseEnqueueGate = await acquireSystemGate();
      try {
        const { receipt } = await activeQueue.enqueue(
          {
            sessionId,
            requestId,
            payload: {
              logicalTarget: options?.logicalTarget,
              text,
              ...(images?.length && { images: [...images] }),
              ...(effectiveSettings && { settings: effectiveSettings }),
              sender,
              isHumanSend: false,
              digest,
            },
          },
          enqueueOptions,
        );
        return receipt;
      } finally {
        releaseEnqueueGate();
      }
    };

    // Idempotency aligned with messages.ts: if requestId already exists in daemon queue
    // (including terminal delivered/cancelled/failed rows), always converge through enqueue().
    if (activeQueue) {
      const existingQueued = await activeQueue.findByRequestId(requestId);
      if (existingQueued) {
        return enqueueSystem();
      }
    }

    let activeDelivery: TurnDelivery | undefined;
    let activeEffectiveSettings = effectiveSettings;
    if (options?.steerIfBusy) {
      const resolved = await resolveSteerIfBusy({
        targetSessionId: sessionId,
        requestId,
        service,
        hub,
        journal,
      });
      if (resolved.delivery) {
        activeDelivery = resolved.delivery;
        activeEffectiveSettings = undefined;
      }
    } else if (options?.sendNowIfBusy && options.sessionQueue) {
      const resolved = await resolveSendNowIfBusy({
        targetSessionId: sessionId,
        requestedSessionId: sessionId,
        redirected: false,
        requestId,
        service,
        hub,
        journal,
        sessionQueue: options.sessionQueue,
        enqueueToDaemon: enqueueSystem,
      });
      if (resolved.action === 'handled') return resolved.receipt;
      if (resolved.delivery) {
        activeDelivery = resolved.delivery;
        activeEffectiveSettings = undefined;
      }
    } else if (queue) {
      const observed = await events.observedActivityState?.(sessionId);
      let busy =
        Boolean(await journal.hasActiveSend?.(sessionId)) || (await queue.hasActive(sessionId));
      if (!busy) {
        if (isRemote) {
          busy = isBusyActivityState(observed);
        } else if (isBusyActivityState(observed) || observed === undefined) {
          try {
            const snapshot = await service.read(sessionId, {
              recentTurns: 1,
              toolBodies: 'on-demand',
            });
            busy =
              isBusyActivityState(snapshot.session.activity.state) ||
              (snapshot.access.mode === 'read-only' &&
                snapshot.access.reasonCode === 'session_in_use');
          } catch {
            // Proceed to normal authorization/send path on read errors.
          }
        }
      }
      if (busy) {
        return enqueueSystem();
      }
    }

    if (isRemote && service instanceof FederatedService) {
      const releaseRemoteGate = await acquireSystemGate();
      try {
        const result = await dispatchRemoteMessage(
          service,
          sessionId,
          requestId,
          {
            text,
            ...(activeDelivery && { delivery: activeDelivery }),
            ...(images?.length && { images: [...images] }),
          },
          activeEffectiveSettings?.permissionMode,
          options?.sendNowIfBusy || options?.steerIfBusy ? { identityDelivery: null } : undefined,
        );
        options?.sessionQueue?.notifySessionIdleHint(sessionId);
        return result.receipt;
      } catch (error) {
        releaseRemoteGate();
        if (
          queue &&
          !options?.sendNowIfBusy &&
          !options?.steerIfBusy &&
          error instanceof PierError &&
          (error.code === 'send_in_progress' || error.code === 'session_in_use')
        ) {
          return enqueueSystem();
        }
        throw error;
      } finally {
        releaseRemoteGate();
      }
    }
    if (await hub?.store.operationRoute(requestId)) {
      throw new PierError('request_conflict', '这个请求标识已用于远程操作。', 409);
    }
    const { cwd, agent, deliver } = await service.prepareSend(
      sessionId,
      text,
      preparedImages?.images,
      activeEffectiveSettings,
      requestId,
      activeDelivery,
    );
    const releaseLocalGate = await acquireSystemGate();
    try {
      const receipt = await journal.dispatch(
        sessionId,
        text,
        requestId,
        async () => {
          const deliverPromise = deliver(
            sessionStream(events, { id: sessionId, cwd, agent }, requestId),
          );
          releaseLocalGate();
          return await deliverPromise;
        },
        {
          cwd,
          kind: 'message',
          ...(preparedImages?.fingerprints && { images: preparedImages.fingerprints }),
          identitySettings: null,
          ...(activeEffectiveSettings && { settings: activeEffectiveSettings }),
          ...(activeDelivery && { delivery: activeDelivery }),
          identityDelivery: null,
          ...(activeEffectiveSettings?.permissionMode && {
            permissionRevision: policy.permissionRevision,
          }),
        },
      );
      options?.sessionQueue?.notifySessionIdleHint(sessionId);
      return receipt;
    } catch (error) {
      releaseLocalGate();
      if (
        queue &&
        !options?.sendNowIfBusy &&
        !options?.steerIfBusy &&
        error instanceof PierError &&
        (error.code === 'send_in_progress' || error.code === 'session_in_use')
      ) {
        return enqueueSystem();
      }
      throw error;
    } finally {
      releaseLocalGate();
    }
  }

  return async function sendSystemCallbackMessage(
    sessionId: string,
    text: string,
    requestId: string,
    options?: SystemCallbackSendOptions,
  ): Promise<Receipt> {
    const barrier = shutdownPhases.barrier;
    if (isDraining() || !barrier.isAdmitting()) {
      throw buildSystemSendShuttingDownError(barrier.getRetryAfterSeconds());
    }
    const tracked = await barrier.trackAsync(
      {
        kind: 'task',
        resource: 'broker',
        label: 'system-send',
        allowInheritedWhenClosed: false,
      },
      () => executeSystemCallbackMessage(sessionId, text, requestId, options),
    );
    if (!tracked.admitted) {
      throw buildSystemSendShuttingDownError(barrier.getRetryAfterSeconds());
    }
    return tracked.value;
  };
}
