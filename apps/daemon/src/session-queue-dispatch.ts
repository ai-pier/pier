import {
  isBlockingSessionActivity,
  isReadOnlyPermissionMode,
  PierError,
  projectSessionActivity,
  type Detail,
  type QueuedMessage,
  type Receipt,
  type ReplySettings,
  type TurnDelivery,
} from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import type { HumanSendLifecycleEvent } from '@ai-pier/core/plugin';
import {
  annotateLogicalTargetReceipt,
  type DeliveryAdmissionHandle,
  type DeliveryAdmissionInput,
  type ResolvedLogicalTarget,
} from './session-groups/logical-target.ts';
import {
  LogicalDeliveryRerouteError,
  MAX_LOGICAL_DELIVERY_REROUTES,
} from './server/message-admission.ts';
import { parseRemote, type DeviceHub } from './device-hub.ts';
import { dispatchRemoteMessage } from './federated-send.ts';
import { FederatedService } from './federated-service.ts';
import { prepareReplyImages } from './reply-images.ts';
import { stripEffortSetting } from './provider-models.ts';
import type { ProviderStore } from './provider-store.ts';
import { BrokerDetachedError } from './runtime-broker-protocol.ts';
import type { RoutingService } from './routing/service.ts';
import { sessionStream } from './stream-callback.ts';
import { resolveJournalInputBindings } from './storage/input-binding/index.ts';
import {
  attachReceiptAssetIds,
  commitControlledSendAssets,
  stageOperationInputBinding,
} from './input-delivery/binding-lifecycle.ts';
import type { EventStorage } from './storage/event-types.ts';
import type { JournalStorage } from './storage/types.ts';
import {
  effectiveQueuePrincipalId,
  effectiveQueueSubmissionId,
  toQueuedMessage,
  type SessionQueueStore,
  type StoredQueuedMessageRow,
} from './session-queue-types.ts';
import { applyQueueCountToSession, projectSessionQueue } from './server/queue-projection.ts';

export interface QueuedDispatchDeps {
  resolveQueuedTarget?(row: StoredQueuedMessageRow): Promise<ResolvedLogicalTarget>;
  acquireDeliveryAdmission?(input: DeliveryAdmissionInput): Promise<DeliveryAdmissionHandle>;
  store: SessionQueueStore;
  service: PierService;
  hub?: DeviceHub;
  journal: JournalStorage;
  events: EventStorage;
  providerStore: ProviderStore;
  routingService: RoutingService;
  enforceMessagePermissionCeiling(
    sessionId: string,
    settings: ReplySettings | undefined,
    delivery?: TurnDelivery,
  ): Promise<{ settings?: ReplySettings; permissionRevision?: number }>;
  applySendPromptContributors(input: {
    sessionId: string;
    text: string;
    requestId: string;
    pierMcp?: Detail['session']['pierMcp'];
    isHumanSend: boolean;
    localAdminInput?: boolean;
  }): Promise<{ text: string; onDelivered: Array<() => void | Promise<void>> }>;
  emitHumanSend(event: HumanSendLifecycleEvent): void;
  humanSendLifecycleListeners: ReadonlySet<(event: HumanSendLifecycleEvent) => void>;
  onSelectionApplied?(sessionId: string, settings: ReplySettings): void;
  notifyQueueChanged(sessionId: string): Promise<void>;
  scheduleDrain(sessionId: string, delayMs?: number): void;
  log: {
    info(fields: Record<string, unknown>, msg: string): void;
    warn(fields: Record<string, unknown>, msg: string): void;
    error(fields: Record<string, unknown>, msg: string): void;
  };
}

export const TRANSIENT_REQUEUE_BACKOFF_MS = 1_200;

export function extractNativeIdFromSessionId(sessionId: string): string {
  const localId = parseRemote(sessionId)?.session ?? sessionId;
  const split = localId.lastIndexOf('.');
  return split > 0 ? localId.slice(split + 1) : localId;
}

export function isDetailQueueable(detail: Detail): boolean {
  if (detail.access.mode === 'reply') return true;
  if (detail.queueableTurnId || detail.steerableTurnId) return true;
  if (detail.access.reasonCode === 'session_in_use') return true;
  const state = detail.session.activity.state;
  if (
    (state === 'waiting-approval' || state === 'waiting-input') &&
    detail.access.reasonCode === undefined
  ) {
    return true;
  }
  return false;
}

export function isBusyActivityState(state?: string): boolean {
  return state === 'running' || state === 'waiting-approval' || state === 'waiting-input';
}

export function isDetailReadyForDrain(detail: Detail): boolean {
  if (detail.session.device && !detail.session.device.online) return false;
  const projected = projectSessionActivity({
    activity: detail.session.activity,
    approvals: detail.approvals,
    pendingQuestionsCount: detail.pendingQuestions?.length,
  });
  if (projected.state === 'running' || isBlockingSessionActivity(projected)) {
    return false;
  }
  if (projected.state === 'unknown') return false;
  if (detail.access.mode === 'read-only' && detail.access.reasonCode === 'session_in_use') {
    return false;
  }
  return true;
}

export async function projectQueueOntoDetail(
  sessionId: string,
  detail: Detail,
  store?: SessionQueueStore,
): Promise<Detail> {
  const queueable = store ? isDetailQueueable(detail) : undefined;
  const daemonItems = store ? (await store.listActive(sessionId)).map(toQueuedMessage) : [];
  const snapshot = projectSessionQueue({
    sessionId,
    nativeItems: detail.queuedMessages,
    daemonItems,
  });
  const merged = snapshot.totalCount > 0 ? [...snapshot.items] : undefined;
  const nextSession = applyQueueCountToSession(detail.session, snapshot.totalCount);

  if (
    queueable === detail.queueable &&
    nextSession === detail.session &&
    merged === undefined &&
    !detail.queuedMessages
  ) {
    return detail;
  }
  return {
    ...detail,
    session: nextSession,
    ...(queueable !== undefined && { queueable }),
    ...(merged !== undefined ? { queuedMessages: merged } : { queuedMessages: undefined }),
  };
}

export function isTransientDrainError(error: unknown): boolean {
  if (!(error instanceof PierError)) return false;
  return (
    error.code === 'send_in_progress' ||
    error.code === 'session_in_use' ||
    error.code === 'device_offline' ||
    error.code === 'broker_detached' ||
    error.code === 'server_shutting_down'
  );
}

export interface DispatchQueuedRowOptions {
  delivery?: TurnDelivery;
  requestIdOverride?: string;
  rethrowOnFailure?: boolean;
  onHumanLifecycleStarted?: () => void;
}

export async function dispatchQueuedRow(
  deps: QueuedDispatchDeps,
  row: StoredQueuedMessageRow,
  probedDetail?: Detail,
  options?: DispatchQueuedRowOptions,
): Promise<Receipt | undefined> {
  const { store } = deps;
  const { payload } = row;
  let sessionId = row.sessionId;
  const requestId = options?.requestIdOverride ?? row.requestId;
  const attemptGuard = {
    attemptOperationId: requestId,
    attemptVersion: row.payload.attemptVersion,
  };
  const submissionId = effectiveQueueSubmissionId(row);
  const principalId = effectiveQueuePrincipalId(row);
  const identityFields = {
    submissionId,
    ...(principalId && { principalId }),
  };
  const delivery = options?.delivery;

  let startedHumanLifecycle = false;
  const beginHumanLifecycle = () => {
    if (!payload.isHumanSend || !deps.humanSendLifecycleListeners.size) return;
    startedHumanLifecycle = true;
    options?.onHumanLifecycleStarted?.();
    deps.emitHumanSend({
      sessionId,
      requestId,
      ...identityFields,
      phase: 'dispatching',
      delivery: delivery?.mode ?? 'queue',
      textPreview: payload.text.slice(0, 240),
    });
  };

  try {
    let target: ResolvedLogicalTarget | undefined;
    let effectiveSettings: ReplySettings | undefined;
    let contributed!: { text: string; onDelivered: Array<() => void | Promise<void>> };
    let receipt!: Receipt;
    let executedNewSend = false;

    for (let rerouteAttempt = 0; rerouteAttempt < MAX_LOGICAL_DELIVERY_REROUTES; rerouteAttempt++) {
      sessionId = row.sessionId;
      target = await deps.resolveQueuedTarget?.(row);
      if (payload.logicalTarget && !target?.isLogical) {
        throw new PierError('logical_target_not_found', '无法解析排队消息的逻辑目标。', 404);
      }
      if (target && target.resolvedSessionId !== sessionId) {
        if (options?.rethrowOnFailure || delivery) {
          throw new PierError('session_group_inactive_member', '立即发送的会话已不再活跃。', 409);
        }
        sessionId = target.resolvedSessionId;
        if (probedDetail?.session.id !== sessionId)
          probedDetail = await deps.service.read(sessionId, {
            recentTurns: 1,
            toolBodies: 'on-demand',
          });
        if (!isDetailReadyForDrain(probedDetail))
          throw new PierError('session_in_use', '目标会话忙碌。', 409);
      }
      if (probedDetail?.session.id !== sessionId) probedDetail = undefined;
      const isRemote = deps.service instanceof FederatedService && Boolean(parseRemote(sessionId));
      const enforced = await deps.enforceMessagePermissionCeiling(
        sessionId,
        payload.settings,
        delivery,
      );
      effectiveSettings = enforced.settings;
      if (!isRemote && (effectiveSettings?.effort || effectiveSettings?.serviceTier)) {
        let boundProvider: string | undefined;
        let fallbackModel: string | undefined;
        try {
          const detail =
            probedDetail ??
            (await deps.service.read(sessionId, {
              recentTurns: 1,
              toolBodies: 'on-demand',
            }));
          boundProvider = detail.provider ?? detail.session.provider;
          fallbackModel = detail.replySelection?.model;
        } catch {
          if (effectiveSettings.serviceTier) {
            throw new PierError(
              'reply_settings_unavailable',
              '无法读取会话配置以校验速度档位，请稍后重试。',
              409,
            );
          }
          effectiveSettings = stripEffortSetting(effectiveSettings);
        }
        if (boundProvider && effectiveSettings) {
          effectiveSettings = await deps.providerStore.sanitizeProxySettings(
            boundProvider,
            effectiveSettings,
            fallbackModel,
          );
        }
      }

      await deps.routingService.assertSessionMessageAllowed(
        undefined,
        sessionId,
        effectiveSettings,
      );

      contributed = await deps.applySendPromptContributors({
        sessionId,
        text: payload.text,
        requestId,
        pierMcp: probedDetail?.session.pierMcp,
        isHumanSend: payload.isHumanSend,
        localAdminInput:
          payload.localAdminInput === true &&
          !row.ownerId &&
          !isRemote &&
          !deps.journal.sessionCredentials.isRestrictedSession(sessionId) &&
          !isReadOnlyPermissionMode(effectiveSettings?.permissionMode),
      });
      const finalText = contributed.text;

      const acquireGate = async (): Promise<() => void> => {
        if (!deps.acquireDeliveryAdmission) return () => {};
        const admission = await deps.acquireDeliveryAdmission({
          rawTarget: payload.logicalTarget ?? row.sessionId,
          candidateSessionId: sessionId,
          knownGroupId: target?.groupId,
          isLogicalTarget: Boolean(payload.logicalTarget),
        });
        if (admission.status === 'reroute') {
          if (options?.rethrowOnFailure || delivery) {
            throw new PierError('session_group_inactive_member', '立即发送的会话已不再活跃。', 409);
          }
          throw new LogicalDeliveryRerouteError(admission.nextSessionId);
        }
        let released = false;
        return () => {
          if (released) return;
          released = true;
          admission.release();
        };
      };

      try {
        if (isRemote && deps.service instanceof FederatedService) {
          if (finalText.length > 64_000) {
            throw new PierError('invalid_request', '附加上下文后超出远程设备的消息长度限制。', 400);
          }
          const existedRemoteBefore = Boolean(await deps.hub?.store.operationRoute(requestId));
          const remoteSettings =
            effectiveSettings && !payload.settings?.permissionMode
              ? (() => {
                  const { permissionMode: _inherited, ...rest } = effectiveSettings;
                  return Object.keys(rest).length > 0 ? rest : undefined;
                })()
              : effectiveSettings;
          const releaseGate = await acquireGate();
          try {
            beginHumanLifecycle();
            const remoteResult = await dispatchRemoteMessage(
              deps.service,
              sessionId,
              requestId,
              {
                text: finalText,
                ...(delivery && { delivery }),
                ...(payload.images?.length && { images: payload.images }),
                ...(remoteSettings && { settings: remoteSettings }),
              },
              delivery ? undefined : effectiveSettings?.permissionMode,
              { identityText: payload.text },
            );
            receipt = remoteResult.receipt;
            executedNewSend =
              remoteResult.dispatched !== undefined
                ? remoteResult.dispatched
                : !existedRemoteBefore;
            if (!payload.settings?.permissionMode && remoteResult.appliedPermission) {
              await deps.journal.rememberSessionPermissionMode(
                sessionId,
                remoteResult.appliedPermission,
                {
                  expectedRevision: enforced.permissionRevision,
                },
              );
            }
          } finally {
            releaseGate();
          }
        } else {
          const inputBindings = resolveJournalInputBindings(deps.journal);
          const preparedImages = payload.images?.length
            ? await prepareReplyImages(payload.images)
            : undefined;
          const { cwd, agent, deliver } = await deps.service.prepareSend(
            sessionId,
            finalText,
            preparedImages?.images,
            effectiveSettings,
            requestId,
            delivery,
          );
          const releaseGate = await acquireGate();
          try {
            receipt = await deps.journal.dispatch(
              sessionId,
              finalText,
              requestId,
              async () => {
                executedNewSend = true;
                beginHumanLifecycle();
                const controlledAssets = await commitControlledSendAssets({
                  store: inputBindings,
                  sessionId,
                  operationId: requestId,
                  preparedImages,
                });
                await stageOperationInputBinding({
                  store: inputBindings,
                  sessionId,
                  operationId: requestId,
                  assets: controlledAssets,
                  state: 'submitted',
                });
                if (payload.isHumanSend && deps.humanSendLifecycleListeners.size) {
                  await deps.journal.savePendingOperationSecurity(requestId, {
                    humanSend: {
                      delivery: delivery?.mode ?? 'queue',
                      ...identityFields,
                    },
                  });
                }
                const deliverPromise = deliver(
                  sessionStream(deps.events, { id: sessionId, cwd, agent }, requestId),
                  controlledAssets,
                );
                releaseGate();
                return attachReceiptAssetIds(await deliverPromise, controlledAssets);
              },
              {
                cwd,
                kind: 'message',
                identityText: payload.text,
                images: preparedImages?.fingerprints,
                settings: effectiveSettings,
                identitySettings: payload.settings ?? null,
                ...(delivery && { delivery }),
                ...(enforced.permissionRevision !== undefined && {
                  permissionRevision: enforced.permissionRevision,
                }),
              },
            );
          } finally {
            releaseGate();
          }
        }
        break;
      } catch (err) {
        if (
          err instanceof LogicalDeliveryRerouteError &&
          rerouteAttempt + 1 < MAX_LOGICAL_DELIVERY_REROUTES
        ) {
          probedDetail = undefined;
          continue;
        }
        throw err;
      }
    }

    if (target) receipt = annotateLogicalTargetReceipt(receipt, target);
    const markedDelivered = await store.markDelivered(row.id, receipt, attemptGuard, {
      allowUpgradeFromUnknownFailed: true,
    });
    if (!markedDelivered) {
      deps.log.warn(
        { sessionId, queuedId: row.id, operationId: requestId },
        'pier.queue.mark_delivered_skipped',
      );
    }
    if (startedHumanLifecycle) {
      deps.emitHumanSend({
        sessionId,
        requestId,
        ...identityFields,
        phase: 'delivered',
        delivery: delivery?.mode ?? (receipt.queued || receipt.queuedId ? 'queue' : 'start'),
        receipt,
      });
    }
    if (executedNewSend) {
      if (effectiveSettings) {
        deps.onSelectionApplied?.(sessionId, effectiveSettings);
      }
      for (const cb of contributed.onDelivered) {
        try {
          await cb();
        } catch {
          deps.log.error(
            { sessionId, operationId: requestId, queuedId: row.id },
            'pier.queue.plugin_delivery_hook_failed',
          );
        }
      }
    }
    if (payload.archiveScope) {
      try {
        if (await deps.journal.isSessionArchived(sessionId, payload.archiveScope)) {
          await deps.journal.setSessionArchived(sessionId, false, payload.archiveScope);
          await deps.events.notifyDirectoryChange();
        }
      } catch {
        // Best-effort unarchive after delivery.
      }
    }
    await deps.notifyQueueChanged(row.sessionId);
    deps.log.info(
      {
        sessionId,
        queuedId: row.id,
        operationId: requestId,
        nativeTurn: receipt.turnId,
        ...(delivery && { deliveryMode: delivery.mode }),
      },
      'pier.queue.delivered',
    );
    if (await store.hasActive(row.sessionId)) {
      deps.scheduleDrain(row.sessionId, 120);
    }
    return receipt;
  } catch (error) {
    if (options?.rethrowOnFailure) throw error;
    if (error instanceof BrokerDetachedError) return undefined;
    if (isTransientDrainError(error)) {
      await store.requeue(row.id, attemptGuard);
      await deps.notifyQueueChanged(row.sessionId);
      deps.scheduleDrain(row.sessionId, TRANSIENT_REQUEUE_BACKOFF_MS);
      return undefined;
    }
    const code = error instanceof PierError ? error.code : 'delivery_unknown';
    const message = error instanceof PierError ? error.message : '排队消息投递失败，请核对原会话。';
    await store.markFailed(row.id, code, message, attemptGuard);
    if (startedHumanLifecycle || (payload.isHumanSend && deps.humanSendLifecycleListeners.size)) {
      deps.emitHumanSend({
        sessionId,
        requestId,
        ...identityFields,
        phase: 'failed',
        code,
        deliveryUnknown: code === 'delivery_unknown',
      });
    }
    await deps.notifyQueueChanged(row.sessionId);
    deps.log.warn(
      { sessionId, queuedId: row.id, operationId: requestId, code },
      'pier.queue.dispatch_failed',
    );
    if (await store.hasActive(row.sessionId)) {
      deps.scheduleDrain(row.sessionId, 120);
    }
    return undefined;
  }
}
