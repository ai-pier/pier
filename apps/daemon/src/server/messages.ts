import { prepareReplyImages } from '../reply-images.ts';
import { sessionStream } from '../stream-callback.ts';
import { BrokerDetachedError } from '../runtime-broker-protocol.ts';
import {
  PierError,
  formatPeerMessageEnvelope,
  normalizeReplySettings,
  parsePeerMessageEnvelope,
  type PeerMessageReplyMode,
  replyImageLimits,
  type Receipt,
  type ReplyImage,
  type ReplySettings,
  type TurnDelivery,
  type Session,
  type SessionMention,
} from '@ai-pier/core';
import { assertMentionsAllowed, resolveAndFormatMentions } from '../mentions.ts';
import { parseRemote } from '../device-hub.ts';
import { dispatchRemoteMessage } from '../federated-send.ts';
import { FederatedService } from '../federated-service.ts';
import { stripEffortSetting } from '../provider-models.ts';
import { computeQueueRequestDigest } from '../session-queue-types.ts';
import { isBusyActivityState } from '../session-queue-manager.ts';
import { buildAuthoritativeQueuedSender } from './message-queue-helpers.ts';
import {
  annotateRedirectReceipt,
  prependSessionRedirectNotice,
} from '../session-target-redirect.ts';
import { params, messageBody } from './schemas.ts';
import type { FastifyInstance } from 'fastify';
import type { ServerContext } from '../server.ts';

export function registerMessageRoutes(
  api: FastifyInstance,
  {
    service,
    hub,
    journal,
    events,
    directory,
    localDeviceName,
    enforceMessagePermissionCeiling,
    verifyShareableSession,
    shareGrants,
    principals,
    archiveScopeForPrincipal,
    requireAdmin,
    authorizePrincipalSession,
    isInternalAgentToolRequest,
    isInternalAutomationRequest,
    internalSenderMeta,
    humanSendListeners,
    humanSendLifecycleListeners,
    emitHumanSend,
    sendPromptContributors,
    applySendPromptContributors,
    providerStore,
    routingService,
    sessionQueue,
    sessionSummaryProjector,
    successionRegistry,
  }: ServerContext,
) {
  api.post<{
    Params: { id: string };
    Body: {
      text: string;
      requestId: string;
      images?: ReplyImage[];
      settings?: ReplySettings;
      delivery?: TurnDelivery;
      queueIfBusy?: boolean;
      mentions?: SessionMention[];
      actor?: 'agent';
      fromSessionId?: string;
      replyMode?: PeerMessageReplyMode;
    };
  }>(
    '/sessions/:id/messages',
    {
      schema: { params, body: messageBody },
      bodyLimit: Math.ceil(replyImageLimits.totalBytes / 3) * 4 + 400_000,
    },
    async (req) => {
      const {
        text: rawText,
        requestId,
        images,
        settings: rawSettings,
        mentions,
        delivery,
        queueIfBusy,
        fromSessionId,
        replyMode,
      } = req.body;
      const settings = normalizeReplySettings(rawSettings);
      const peer = fromSessionId !== undefined || replyMode !== undefined;
      const internal = isInternalAgentToolRequest(req.headers);
      const isAutomation = isInternalAutomationRequest(req.headers);
      const internalSender = internalSenderMeta(req.headers);
      if (req.body.actor === 'agent' || (peer && !internal)) requireAdmin(req);
      if (replyMode === 'send-back' && (!fromSessionId || fromSessionId === req.params.id))
        throw new PierError('invalid_request', 'send-back 需要不同于目标的来源会话 ID。', 400);
      if (delivery?.mode === 'steer' && !delivery.turnId?.trim())
        throw new PierError('invalid_request', 'steer 模式需要提供活跃轮次 turnId。', 400);
      const principal = principals.get(req);
      if (fromSessionId && principal?.role === 'user')
        await authorizePrincipalSession(principal, 'mention', fromSessionId, req);
      const isHumanSend = !peer && req.body.actor !== 'agent' && !internal && !isAutomation;
      const requestedSessionId = req.params.id;
      const redirectedTarget = !isHumanSend
        ? await successionRegistry.resolveSessionTarget(requestedSessionId)
        : undefined;
      const targetSessionId = redirectedTarget?.targetSessionId ?? requestedSessionId;
      if (redirectedTarget) {
        if (replyMode === 'send-back' && fromSessionId === targetSessionId)
          throw new PierError('invalid_request', 'send-back 需要不同于目标的来源会话 ID。', 400);
        if (principal?.role === 'user')
          await authorizePrincipalSession(principal, 'reply', targetSessionId, req);
      }
      if ((delivery || queueIfBusy === true) && shareGrants.has(req))
        throw new PierError('share_scope_denied', '分享链接不支持引导或排队。', 403);
      assertMentionsAllowed(shareGrants.has(req), mentions);
      const forwarded = parsePeerMessageEnvelope(rawText);
      if (forwarded.meta && !peer)
        throw new PierError('invalid_request', '请通过结构化字段指定跨会话来源。', 400);
      if (!forwarded.text.trim() && !images?.length && !mentions?.length)
        throw new PierError('invalid_request', '请填写消息或添加图片。', 400);

      const isRemoteMessage =
        service instanceof FederatedService && Boolean(parseRemote(targetSessionId));
      const mcpCallerSessionId =
        internal && typeof req.headers['x-pier-mcp-session-id'] === 'string'
          ? req.headers['x-pier-mcp-session-id']
          : undefined;
      const contribute = !shareGrants.has(req) && sendPromptContributors.length > 0;
      let sessions: readonly Session[] = [];
      if (
        fromSessionId ||
        mcpCallerSessionId ||
        mentions?.length ||
        contribute ||
        isRemoteMessage
      ) {
        try {
          sessions = (await directory.read()).sessions;
        } catch (error) {
          req.log.warn(
            {
              operationId: requestId,
              code: error instanceof PierError ? error.code : 'catalog_unavailable',
            },
            'pier.send.catalog_unavailable',
          );
        }
      }
      const receiver = sessions.find((s) => s.id === targetSessionId);
      // Rebuild a forwarded header from authorized fields. Never reuse a supplied display title.
      let envelopeText = forwarded.text;
      if (peer) {
        const sender = fromSessionId ? sessions.find((s) => s.id === fromSessionId) : undefined;
        envelopeText = formatPeerMessageEnvelope(envelopeText, {
          fromSessionId,
          replyMode,
          ...(sender && {
            fromTitle: sender.title,
            fromAgent: sender.agent,
            fromDevice: sender.device?.name ?? localDeviceName,
          }),
        });
      }
      if (redirectedTarget) {
        envelopeText = prependSessionRedirectNotice(envelopeText);
      }
      if (mentions?.length) {
        const resolved = await resolveAndFormatMentions({
          text: envelopeText,
          catalog: sessions,
          mentions,
          receiverSessionId: targetSessionId,
          receiverDeviceId: parseRemote(targetSessionId)?.device ?? receiver?.device?.id,
          receiverHasMcp:
            !!receiver?.pierMcp && !journal.sessionCredentials.isRestrictedSession(targetSessionId),
          service,
          directory,
          authorizeMention:
            principal?.role === 'user'
              ? (targetId) => authorizePrincipalSession(principal, 'mention', targetId, req)
              : undefined,
        });
        envelopeText = resolved.text;
      }

      const isNativeTurnQueue = delivery?.mode === 'queue' && Boolean(delivery.turnId?.trim());
      const explicitDaemonQueue = delivery?.mode === 'queue' && !isNativeTurnQueue;
      const allowAutoQueue =
        sessionQueue.enabled &&
        !shareGrants.has(req) &&
        delivery?.mode !== 'steer' &&
        !isNativeTurnQueue &&
        queueIfBusy !== false;

      const enforced = await enforceMessagePermissionCeiling(
        targetSessionId,
        settings,
        explicitDaemonQueue ? undefined : delivery,
      );
      let effectiveSettings = enforced.settings;
      if (!isRemoteMessage && effectiveSettings?.effort) {
        try {
          const detail = await service.read(targetSessionId, {
            recentTurns: 1,
            toolBodies: 'on-demand',
          });
          const boundProvider = detail.provider ?? detail.session.provider;
          if (boundProvider) {
            effectiveSettings = await providerStore.sanitizeProxySettings(
              boundProvider,
              effectiveSettings,
              detail.replySelection?.model,
              { principal: principals.get(req) },
            );
          }
        } catch (error) {
          req.log.warn(
            {
              session: targetSessionId,
              operationId: requestId,
              code: error instanceof PierError ? error.code : 'session_read_failed',
            },
            'pier.send.proxy_effort_context_unavailable',
          );
          effectiveSettings = stripEffortSetting(effectiveSettings);
        }
      }
      if (!shareGrants.has(req)) {
        await routingService.assertSessionMessageAllowed(req, targetSessionId, effectiveSettings);
      }
      if (effectiveSettings) {
        sessionSummaryProjector.recordSelection(targetSessionId, effectiveSettings);
      }

      const preparedImages = images?.length ? await prepareReplyImages(images) : undefined;
      const authoritativeSender = buildAuthoritativeQueuedSender({
        fromSessionId,
        replyMode,
        actor: req.body.actor,
        isInternalAgentTool: internal,
        isInternalAutomation: isAutomation,
        internalSenderMeta: internalSender,
        mcpCallerSessionId,
        sessions,
        localDeviceName,
        principal,
      });

      const enqueueToDaemon = async (): Promise<Receipt> => {
        if (isRemoteMessage) {
          if (envelopeText.length > 64_000)
            throw new PierError('invalid_request', '附加上下文后超出远程设备的消息长度限制。', 400);
          await verifyShareableSession(targetSessionId);
        } else {
          if (await hub?.store.operationRoute(requestId))
            throw new PierError('request_conflict', '这个请求标识已用于远程操作。', 409);
          // Validate target authorization, provider fork requirement, and disallowedTools fail-closed before queueing.
          await service.prepareSend(
            targetSessionId,
            envelopeText,
            preparedImages?.images,
            settings,
            requestId,
          );
        }
        const digest = computeQueueRequestDigest({
          text: envelopeText,
          imageFingerprints: preparedImages?.fingerprints,
          settings,
          fromSessionId,
          replyMode,
          actor: req.body.actor,
        });
        const { receipt } = await sessionQueue.enqueue({
          sessionId: targetSessionId,
          requestId,
          ...(principal?.role === 'user' && { ownerId: principal.id }),
          payload: {
            text: envelopeText,
            ...(images?.length && { images }),
            ...(settings && { settings }),
            ...(mentions?.length && { mentionCount: mentions.length }),
            ...(req.body.actor && { actor: req.body.actor }),
            ...(fromSessionId && { fromSessionId }),
            ...(replyMode && { replyMode }),
            isHumanSend,
            ...(!shareGrants.has(req) && { archiveScope: archiveScopeForPrincipal(principal) }),
            sender: authoritativeSender,
            digest,
          },
        });
        if (isHumanSend) {
          for (const listener of [...humanSendListeners]) listener(targetSessionId);
          if (humanSendLifecycleListeners.size) {
            const target = { sessionId: targetSessionId, requestId };
            emitHumanSend({
              ...target,
              phase: 'dispatching',
              delivery: 'queue',
              textPreview: rawText.slice(0, 240),
            });
            emitHumanSend({ ...target, phase: 'delivered', delivery: 'queue', receipt });
          }
        }
        req.log.info(
          {
            session: targetSessionId,
            ...(redirectedTarget && { redirectedFromSessionId: requestedSessionId }),
            operationId: requestId,
            queuedId: receipt.queuedId,
            queuePosition: receipt.queuePosition,
            senderKind: authoritativeSender.kind,
          },
          'pier.queue.enqueued',
        );
        return redirectedTarget
          ? annotateRedirectReceipt(receipt, requestedSessionId, targetSessionId)
          : receipt;
      };

      // Idempotency: if this requestId already lives in the daemon queue, always resolve through it.
      if (sessionQueue.enabled && !shareGrants.has(req)) {
        const existingQueued = await sessionQueue.findByRequestId(requestId);
        if (existingQueued) {
          return await enqueueToDaemon();
        }
      }

      if (explicitDaemonQueue) {
        return await enqueueToDaemon();
      }

      if (allowAutoQueue) {
        const alreadyRecorded =
          (await journal.hasOperation(requestId)) ||
          Boolean(await hub?.store.operationRoute(requestId));
        if (!alreadyRecorded) {
          if (await sessionQueue.hasActive(targetSessionId)) {
            return await enqueueToDaemon();
          }
          if (await journal.hasActiveSend?.(targetSessionId)) {
            return await enqueueToDaemon();
          }
          let busyState = isRemoteMessage
            ? receiver?.activity.state
            : await events.observedActivityState?.(targetSessionId);
          const shouldConfirmLiveState =
            !isRemoteMessage &&
            (isBusyActivityState(busyState) ||
              (!busyState &&
                (peer ||
                  req.body.actor === 'agent' ||
                  queueIfBusy === true ||
                  internal ||
                  isAutomation)));
          if (shouldConfirmLiveState) {
            try {
              const probed = await service.read(targetSessionId, {
                recentTurns: 1,
                toolBodies: 'on-demand',
              });
              busyState = probed.session.activity.state;
              if (
                probed.access.mode === 'read-only' &&
                probed.access.reasonCode === 'session_in_use'
              ) {
                return await enqueueToDaemon();
              }
            } catch {
              // Fall through to standard authorization/dispatch path to surface real error;
              // never trap a local send on a stale cached busyState when live state cannot be read.
              busyState = undefined;
            }
          }
          if (isBusyActivityState(busyState)) {
            return await enqueueToDaemon();
          }
        }
      }

      let text = envelopeText;
      let onSendDelivered: Array<() => void | Promise<void>> = [];
      if (contribute) {
        const contributed = await applySendPromptContributors({
          sessionId: targetSessionId,
          text,
          requestId,
          pierMcp: receiver?.pierMcp,
          isHumanSend,
        });
        text = contributed.text;
        onSendDelivered = contributed.onDelivered;
      }
      if (isHumanSend) {
        for (const listener of [...humanSendListeners]) {
          listener(targetSessionId);
        }
      }
      const commitSendDelivered = async () => {
        for (const cb of onSendDelivered) {
          try {
            await cb();
          } catch {
            req.log.error(
              { requestId, sessionId: targetSessionId },
              'pier.plugin.delivery_hook_failed',
            );
            throw new PierError(
              'plugin_delivery_hook_failed',
              '消息已投递，插件处理失败。请按操作标识核对回执。',
              500,
            );
          }
        }
        if (shareGrants.has(req)) return;
        const scope = archiveScopeForPrincipal(principals.get(req));
        try {
          if (await journal.isSessionArchived(targetSessionId, scope)) {
            await journal.setSessionArchived(targetSessionId, false, scope);
            await events.notifyDirectoryChange();
          }
        } catch (err) {
          req.log.warn(
            {
              session: targetSessionId,
              code: err instanceof PierError ? err.code : 'archive_restore_failed',
            },
            'pier.session.archive_restore_failed',
          );
        }
      };
      const dispatch = async (send: (begin: () => void) => Promise<Receipt>) => {
        const target = { sessionId: targetSessionId, requestId };
        const mode = delivery?.mode ?? 'start';
        let started = false;
        const begin = () => {
          if (!isHumanSend || !humanSendLifecycleListeners.size) return;
          started = true;
          emitHumanSend({
            ...target,
            phase: 'dispatching',
            delivery: mode,
            textPreview: rawText.slice(0, 240),
          });
        };
        try {
          const receipt = await send(begin);
          if (started) emitHumanSend({ ...target, phase: 'delivered', delivery: mode, receipt });
          return receipt;
        } catch (error) {
          if (!started || error instanceof BrokerDetachedError) throw error;
          const code = error instanceof PierError ? error.code : 'delivery_unknown';
          emitHumanSend({
            ...target,
            phase: 'failed',
            code,
            deliveryUnknown: code === 'delivery_unknown',
          });
          throw error;
        }
      };
      if (service instanceof FederatedService && parseRemote(targetSessionId)) {
        if (text.length > 64_000)
          throw new PierError('invalid_request', '附加上下文后超出远程设备的消息长度限制。', 400);
        let appliedPermission: string | undefined;
        const remoteSettings =
          effectiveSettings && !settings?.permissionMode
            ? (() => {
                const { permissionMode: _inherited, ...rest } = effectiveSettings;
                return Object.keys(rest).length > 0 ? rest : undefined;
              })()
            : effectiveSettings;
        let remoteReceipt: Receipt;
        try {
          remoteReceipt = await dispatch(async (begin) => {
            begin();
            const result = await dispatchRemoteMessage(
              service,
              targetSessionId,
              requestId,
              {
                text,
                ...(delivery && { delivery }),
                ...(images?.length && { images }),
                ...(remoteSettings && { settings: remoteSettings }),
              },
              effectiveSettings?.permissionMode,
            );
            appliedPermission = result.appliedPermission;
            return result.receipt;
          });
        } catch (error) {
          if (
            allowAutoQueue &&
            error instanceof PierError &&
            (error.code === 'send_in_progress' || error.code === 'session_in_use')
          ) {
            return await enqueueToDaemon();
          }
          throw error;
        }
        if (appliedPermission) {
          await journal.rememberSessionPermissionMode(targetSessionId, appliedPermission, {
            expectedRevision: enforced.permissionRevision,
          });
        }
        await commitSendDelivered();
        sessionQueue.notifySessionIdleHint(targetSessionId);
        return redirectedTarget
          ? annotateRedirectReceipt(remoteReceipt, requestedSessionId, targetSessionId)
          : remoteReceipt;
      }

      if (await hub?.store.operationRoute(requestId))
        throw new PierError('request_conflict', '这个请求标识已用于远程操作。', 409);
      // Authorize before serving a retained receipt, including after a change of project scope.
      const { cwd, agent, deliver } = await service.prepareSend(
        targetSessionId,
        text,
        preparedImages?.images,
        effectiveSettings,
        requestId,
        delivery,
      );
      const fingerprints = preparedImages?.fingerprints;
      let receipt: Receipt;
      try {
        receipt = await dispatch((begin) =>
          journal.dispatch(
            targetSessionId,
            text,
            requestId,
            async () => {
              // Only the journal claim owner dispatches. Replays cannot invalidate a live send.
              begin();
              if (isHumanSend && humanSendLifecycleListeners.size) {
                await journal.savePendingOperationSecurity(requestId, {
                  humanSend: { delivery: delivery?.mode ?? 'start' },
                });
              }
              req.log.info(
                {
                  session: targetSessionId,
                  ...(redirectedTarget && { redirectedFromSessionId: requestedSessionId }),
                  operationId: requestId,
                },
                'pier.send.dispatch',
              );
              return deliver(sessionStream(events, { id: targetSessionId, cwd, agent }, requestId));
            },
            {
              cwd,
              kind: 'message',
              images: fingerprints,
              settings: effectiveSettings,
              identitySettings: settings ?? null,
              delivery,
              ...(enforced.permissionRevision !== undefined && {
                permissionRevision: enforced.permissionRevision,
              }),
            },
          ),
        );
      } catch (error) {
        if (
          allowAutoQueue &&
          error instanceof PierError &&
          (error.code === 'send_in_progress' || error.code === 'session_in_use')
        ) {
          return await enqueueToDaemon();
        }
        throw error;
      }
      await commitSendDelivered();
      sessionQueue.notifySessionIdleHint(targetSessionId);
      req.log.info(
        {
          session: targetSessionId,
          ...(redirectedTarget && { redirectedFromSessionId: requestedSessionId }),
          operationId: requestId,
          nativeTurn: receipt.turnId,
          turnStatus: receipt.turnStatus,
        },
        'pier.send.acknowledged',
      );
      return redirectedTarget
        ? annotateRedirectReceipt(receipt, requestedSessionId, targetSessionId)
        : receipt;
    },
  );
}
