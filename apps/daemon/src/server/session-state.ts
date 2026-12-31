import {
  PierError,
  isPermissionModeWithinCeiling,
  normalizeQueuedSenderLabel,
  replyImageLimits,
  type Detail,
  type QueuedMessageSender,
  type Receipt,
  type ReplyImage,
  type ReplySettings,
  type TurnDelivery,
  type Session,
} from '@ai-pier/core';
import { parseRemote } from '../device-hub.ts';
import { dispatchRemoteMessage } from '../federated-send.ts';
import { FederatedService } from '../federated-service.ts';
import { PreClaimInFlightRegistry, type PreClaimOwner } from './pre-claim-inflight.ts';
import { prepareReplyImages } from '../reply-images.ts';
import { annotateSession } from '../session-annotations.ts';
import { isBusyActivityState } from '../session-queue-dispatch.ts';
import { computeQueueRequestDigest } from '../session-queue-types.ts';
import {
  extractNativeIdFromSessionId,
  projectQueueOntoDetail,
  type SessionQueueManager,
} from '../session-queue-manager.ts';
import { applyQueueCountToSession } from './queue-projection.ts';
import { sessionStream } from '../stream-callback.ts';
import type { ServerRuntime } from '../server.ts';
import { resolveSendNowIfBusy, resolveSteerIfBusy } from './message-send-now.ts';

const SYSTEM_MESSAGE_SENDER_KINDS = new Set<string>(['cron', 'plugin', 'system']);

export function createSessionState({
  service,
  hub,
  journal,
  events,
  directory,
  sessionSummaryProjector,
}: ServerRuntime) {
  /**
   * Resolve the durable permission policy for a session.
   *
   * Precedence, from strongest to weakest: the immutable security ceiling, the
   * revisioned durable preference (`session_permissions`, the cross-restart
   * fact), then the transient live selection projected by the source. A live
   * mode is never used to widen a new turn: the route can flip between the
   * probe and adapter dispatch, so deriving an envelope from transient state
   * could escalate the turn and then overwrite the durable preference.
   */
  async function resolvePermissionPolicy(
    sessionId: string,
    replySelection?: ReplySettings,
  ): Promise<{ settings?: ReplySettings; permissionRevision: number }> {
    const [lock, preference] = await Promise.all([
      journal.sessionPermissionLock(sessionId),
      journal.sessionPermissionPreference(sessionId),
    ]);
    if (lock) {
      if (replySelection?.permissionMode) {
        if (isPermissionModeWithinCeiling(replySelection.permissionMode, lock.maxPermissionMode))
          return { settings: replySelection, permissionRevision: preference.revision };
        return {
          settings: { ...replySelection, permissionMode: lock.maxPermissionMode },
          permissionRevision: preference.revision,
        };
      }
      const effective =
        preference.mode && isPermissionModeWithinCeiling(preference.mode, lock.maxPermissionMode)
          ? preference.mode
          : lock.maxPermissionMode;
      return {
        settings: { ...replySelection, permissionMode: effective },
        permissionRevision: preference.revision,
      };
    }
    if (replySelection?.permissionMode)
      return { settings: replySelection, permissionRevision: preference.revision };
    if (!preference.mode) return { settings: replySelection, permissionRevision: 0 };
    return {
      settings: { ...replySelection, permissionMode: preference.mode },
      permissionRevision: preference.revision,
    };
  }

  async function applyRememberedPermissionMode(
    sessionId: string,
    replySelection?: ReplySettings,
  ): Promise<ReplySettings | undefined> {
    return (await resolvePermissionPolicy(sessionId, replySelection)).settings;
  }

  /**
   * Enforce the permission ceiling and attach the durable mode an implicit send
   * must run under.
   *
   * An explicit client choice is only ceiling-checked; it is never rewritten
   * or stripped here. Explicit steer/queue already asserts the live route and
   * inherits nothing. For delivery-less sends the envelope always carries the
   * ceiling-safe durable mode: it is a same-value no-op for a matching steer,
   * yields the authoritative structured conflict for a divergent live turn
   * (recovered by a manual settings-free interjection), and stays bounded if the
   * route flips to a new turn before dispatch. The returned revision lets
   * completion writeback use optimistic concurrency so a newer preference wins.
   */
  async function enforceMessagePermissionCeiling(
    sessionId: string,
    settings: ReplySettings | undefined,
    delivery?: TurnDelivery,
  ): Promise<{ settings?: ReplySettings; permissionRevision?: number }> {
    if (settings?.permissionMode) {
      const [lock, preference] = await Promise.all([
        journal.sessionPermissionLock(sessionId),
        journal.sessionPermissionPreference(sessionId),
      ]);
      if (lock && !isPermissionModeWithinCeiling(settings.permissionMode, lock.maxPermissionMode)) {
        throw new PierError(
          'permission_locked',
          '该会话已锁定权限上限，禁止超出锁定权限模式。',
          403,
        );
      }
      // Capture the revision the explicit choice was based on so completion
      // writeback cannot overwrite a preference that landed mid-dispatch.
      return { settings, permissionRevision: preference.revision };
    }
    // Explicit steer/queue already asserts the live route: inherit nothing.
    if (delivery) return { settings };

    const policy = await resolvePermissionPolicy(sessionId, settings);
    if (!policy.settings?.permissionMode) return { settings };
    return { settings: policy.settings, permissionRevision: policy.permissionRevision };
  }

  async function annotateSingleSession(
    sessionId: string,
    session: Session,
    archiveScope?: string,
  ): Promise<Session> {
    const [meta, lock, customTitle, archived] = await Promise.all([
      journal.sessionIsolation(sessionId),
      journal.sessionPermissionLock(sessionId),
      journal.sessionTitle(sessionId),
      archiveScope !== undefined && journal.isSessionArchived(sessionId, archiveScope),
    ]);
    const annotated = annotateSession(session, meta, lock, customTitle, archived);
    return sessionSummaryProjector.projectSession(sessionId, annotated);
  }

  async function withRememberedPermission(
    sessionId: string,
    detail: Detail,
    archiveScope?: string,
  ): Promise<Detail> {
    if (detail.replySelection) {
      sessionSummaryProjector.recordSelection(sessionId, detail.replySelection);
    }
    const [replySelection, annotatedSession, projected] = await Promise.all([
      applyRememberedPermissionMode(sessionId, detail.replySelection),
      annotateSingleSession(sessionId, detail.session, archiveScope),
      projectQueueOntoDetail(sessionId, detail, journal.sessionQueue),
    ]);
    const session = applyQueueCountToSession(
      annotatedSession,
      projected.queuedMessages?.length ?? 0,
    );
    if (
      replySelection === projected.replySelection &&
      session === projected.session &&
      projected === detail
    ) {
      return detail;
    }
    return { ...projected, replySelection, session };
  }

  const preClaimInFlight = new PreClaimInFlightRegistry();

  async function readRecordedOperation(
    requestId: string,
    preClaimCaller?: { owner: PreClaimOwner; allowedSessionId?: string },
  ) {
    if (service instanceof FederatedService) {
      const remote = await service.remoteOperation(requestId);
      if (remote) {
        // Remote operations have no Hub-local sends row; bind durable security meta
        // to the real created/forked session once the node confirms completion, or
        // clear stale op-meta once the node confirms a terminal failure.
        if (remote.state === 'completed' && remote.receipt?.sessionId)
          await journal.applyPendingOperationSecurity(requestId, remote.receipt.sessionId);
        else if (remote.state === 'failed') await journal.clearPendingOperationSecurity(requestId);
        return remote;
      }
    }
    try {
      return await journal.operation(requestId, (id, cwd) =>
        service instanceof FederatedService
          ? service.authorizeRecordAsync(id, cwd)
          : service.authorizeRecord(id, cwd),
      );
    } catch (error) {
      if (!(error instanceof PierError) || error.code !== 'operation_not_found') {
        throw error;
      }
      const queueStore = journal.sessionQueue;
      const queued = queueStore ? await queueStore.findByRequestId(requestId) : undefined;
      if (!queued || !queueStore) {
        const preClaim = preClaimInFlight.getForCaller(
          requestId,
          preClaimCaller?.owner ?? { ownerKind: 'admin' },
          preClaimCaller?.allowedSessionId,
        );
        if (!preClaim) throw error;
        await verifyShareableSession(preClaim.sessionId);
        return {
          requestId,
          sessionId: preClaim.sessionId,
          cwd: preClaim.cwd,
          kind: preClaim.kind,
          recordedAt: preClaim.recordedAt,
          state: 'submitted' as const,
        };
      }
      await verifyShareableSession(queued.sessionId);
      const nativeId = extractNativeIdFromSessionId(queued.sessionId);
      if (queued.status === 'queued' || queued.status === 'dispatching') {
        const active = await queueStore.listActive(queued.sessionId);
        const idx = active.findIndex((item) => item.id === queued.id);
        return {
          requestId,
          sessionId: queued.sessionId,
          cwd: '',
          kind: 'message' as const,
          recordedAt: queued.createdAt,
          state: 'submitted' as const,
          receipt: {
            nativeId,
            sessionId: queued.sessionId,
            queued: true,
            queuedId: queued.id,
            queuePosition: idx >= 0 ? idx + 1 : 1,
            clientMessageId: requestId,
          },
        };
      }
      if (queued.status === 'cancelled') {
        return {
          requestId,
          sessionId: queued.sessionId,
          cwd: '',
          kind: 'message' as const,
          recordedAt: queued.createdAt,
          state: 'failed' as const,
          error: {
            code: 'queue_cancelled',
            message: '排队消息已取消。',
            status: 409,
          },
        };
      }
      if (queued.status === 'failed') {
        return {
          requestId,
          sessionId: queued.sessionId,
          cwd: '',
          kind: 'message' as const,
          recordedAt: queued.createdAt,
          state: 'failed' as const,
          error: {
            code: queued.errorCode ?? 'send_failed',
            message: queued.errorMessage ?? '排队消息投递失败。',
            status: 500,
          },
        };
      }
      return {
        requestId,
        sessionId: queued.sessionId,
        cwd: '',
        kind: 'message' as const,
        recordedAt: queued.createdAt,
        state: 'completed' as const,
        receipt: {
          nativeId,
          sessionId: queued.sessionId,
          clientMessageId: requestId,
        },
      };
    }
  }

  async function sendSystemCallbackMessage(
    sessionId: string,
    text: string,
    requestId: string,
    options?: {
      images?: readonly ReplyImage[];
      queueIfBusy?: boolean;
      sendNowIfBusy?: boolean;
      steerIfBusy?: boolean;
      sender?: { kind: 'cron' | 'plugin' | 'system'; label?: string };
      sessionQueue?: SessionQueueManager;
      beforeSend?: (effectiveSettings?: ReplySettings) => Promise<void>;
    },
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
      const sender: QueuedMessageSender = {
        kind: senderKind,
        ...(label && { label }),
      };
      const digest = computeQueueRequestDigest({
        text,
        imageFingerprints: preparedImages?.fingerprints,
        settings: effectiveSettings,
      });
      const { receipt } = await activeQueue.enqueue(
        {
          sessionId,
          requestId,
          payload: {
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
    try {
      const receipt = await journal.dispatch(
        sessionId,
        text,
        requestId,
        () => deliver(sessionStream(events, { id: sessionId, cwd, agent }, requestId)),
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
    }
  }

  async function verifyShareableSession(id: string) {
    const remote = parseRemote(id);
    if (remote && service instanceof FederatedService) {
      const known =
        (await service.hub.store.get(remote.device))?.sessions.some(
          (s) => s.id === remote.session,
        ) === true;
      if (known) return;
      const list = await directory.read();
      if (list.sessions.some((s) => s.id === id)) return;
      throw new PierError('session_not_found', '会话不存在。', 404);
    }
    await service.authorize(id);
  }
  async function resolveSessionForRename(id: string): Promise<{
    getOriginalTitle(): Promise<string>;
  }> {
    const remote = parseRemote(id);
    if (remote && service instanceof FederatedService) {
      const found = (await service.hub.store.get(remote.device))?.sessions.find(
        (s) => s.id === remote.session,
      );
      if (!found) throw new PierError('session_not_found', '会话不存在。', 404);
      return { getOriginalTitle: async () => found.title };
    }
    const authorized = await service.authorize(id);
    return {
      getOriginalTitle: async () => {
        if ('title' in authorized.session && typeof authorized.session.title === 'string') {
          return authorized.session.title;
        }
        return (await authorized.adapter.lookup(authorized.nativeId)).title;
      },
    };
  }

  return {
    applyRememberedPermissionMode,
    enforceMessagePermissionCeiling,
    annotateSingleSession,
    withRememberedPermission,
    readRecordedOperation,
    preClaimInFlight,
    sendSystemCallbackMessage,
    verifyShareableSession,
    resolveSessionForRename,
  };
}
