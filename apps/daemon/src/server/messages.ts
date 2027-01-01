import { sessionStream } from '../stream-callback.ts';
import {
  PierError,
  isReadOnlyPermissionMode,
  normalizeReplySettings,
  parsePeerMessageEnvelope,
  replyImageLimits,
  type Receipt,
} from '@ai-pier/core';
import { resolveJournalInputBindings } from '../storage/input-binding/index.ts';
import {
  attachReceiptAssetIds,
  commitControlledSendAssets,
  stageOperationInputBinding,
} from '../input-delivery/binding-lifecycle.ts';
import { prepareMessageEnvelope } from '../input-delivery/envelope.ts';
import { runMessagePreflight } from '../input-delivery/preflight.ts';
import { executeRemoteSessionMessage } from '../input-delivery/remote-dispatch.ts';
import { assertMentionsAllowed } from '../mentions.ts';
import { parseRemote } from '../device-hub.ts';
import { validateRemoteQueuedReplySettings } from '../device-node-reply-validation.ts';
import { FederatedService } from '../federated-service.ts';
import {
  buildAuthoritativeQueuedSender,
  buildQueueEnqueueInput,
  commitMessageDelivered,
  runWithHumanSendLifecycle,
  sanitizeLocalProxyEffort,
  shouldAutoQueueBusyMessage,
} from './message-queue-helpers.ts';
import { resolveSendNowIfBusy, type MessageRouteBody } from './message-send-now.ts';
import { resolvePreClaimOwner } from './pre-claim-inflight.ts';
import { annotateRedirectReceipt } from '../session-target-redirect.ts';
import { annotateLogicalTargetReceipt } from '../session-groups/logical-target.ts';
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
    preClaimInFlight,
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
    peerMessageContributors,
    applySendPromptContributors,
    providerStore,
    routingService,
    sessionQueue,
    sessionSummaryProjector,
    successionRegistry,
    sessionGroups,
  }: ServerContext,
) {
  const inputBindings = resolveJournalInputBindings(journal);
  if (inputBindings) service.attachInputBindings(inputBindings);

  api.post<{ Params: { id: string }; Body: MessageRouteBody }>(
    '/sessions/:id/messages',
    {
      schema: { params, body: messageBody },
      bodyLimit: Math.ceil(replyImageLimits.totalBytes / 3) * 4 + 400_000,
    },
    async (req, reply) => {
      const {
        text: rawText,
        requestId,
        images,
        settings: rawSettings,
        mentions,
        delivery,
        queueIfBusy,
        sendNowIfBusy,
        skipGroupActiveCheck,
        fromSessionId,
        replyMode,
      } = req.body;
      const settings = normalizeReplySettings(rawSettings);
      const peer = fromSessionId !== undefined || replyMode !== undefined;
      const internal = isInternalAgentToolRequest(req.headers);
      const isAutomation = isInternalAutomationRequest(req.headers);
      const internalSender = internalSenderMeta(req.headers);
      if (req.body.actor === 'agent' || (peer && !internal && !isAutomation)) requireAdmin(req);
      if (skipGroupActiveCheck && !internal && !isAutomation) requireAdmin(req);
      if (replyMode === 'send-back' && (!fromSessionId || fromSessionId === req.params.id))
        throw new PierError('invalid_request', 'send-back 需要不同于目标的来源会话 ID。', 400);
      if (delivery?.mode === 'steer' && !delivery.turnId?.trim())
        throw new PierError('invalid_request', 'steer 模式需要提供活跃轮次 turnId。', 400);
      const principal = principals.get(req);
      if (fromSessionId && principal?.role === 'user') {
        const resolvedFrom = await sessionGroups.resolveTarget(fromSessionId);
        await authorizePrincipalSession(principal, 'mention', resolvedFrom.resolvedSessionId, req);
      }
      const isHumanSend = !peer && req.body.actor !== 'agent' && !internal && !isAutomation;
      const rawParamId = req.params.id;
      const resolvedLogical = await sessionGroups.resolveTarget(rawParamId);
      const requestedSessionId = resolvedLogical.resolvedSessionId;
      if (resolvedLogical.isLogical) {
        if (replyMode === 'send-back' && fromSessionId === requestedSessionId)
          throw new PierError('invalid_request', 'send-back 需要不同于目标的来源会话 ID。', 400);
        if (principal?.role === 'user')
          await authorizePrincipalSession(principal, 'reply', requestedSessionId, req);
      }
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
      if (!resolvedLogical.isLogical) {
        await sessionGroups.assertWritableSessionMember(targetSessionId, {
          skipGroupActiveCheck: skipGroupActiveCheck === true,
        });
      }
      const annotateDeliveryReceipt = (receipt: Receipt): Receipt => {
        const withRedirect = redirectedTarget
          ? annotateRedirectReceipt(receipt, requestedSessionId, targetSessionId)
          : receipt;
        return annotateLogicalTargetReceipt(withRedirect, {
          ...resolvedLogical,
          resolvedSessionId: targetSessionId,
        });
      };
      if ((delivery || queueIfBusy === true || sendNowIfBusy === true) && shareGrants.has(req))
        throw new PierError('share_scope_denied', '分享链接不支持引导、排队或打断发送。', 403);
      if (sendNowIfBusy === true && delivery?.mode === 'queue')
        throw new PierError(
          'invalid_request',
          'sendNowIfBusy 不能与 delivery.mode="queue" 同时使用。',
          400,
        );
      assertMentionsAllowed(shareGrants.has(req), mentions);
      const forwarded = parsePeerMessageEnvelope(rawText);
      if (forwarded.meta && !peer)
        throw new PierError('invalid_request', '请通过结构化字段指定跨会话来源。', 400);
      if (!forwarded.text.trim() && !images?.length && !mentions?.length)
        throw new PierError('invalid_request', '请填写消息或添加图片。', 400);

      const preClaim = preClaimInFlight.register({
        requestId,
        sessionId: targetSessionId,
        kind: 'message',
        owner: resolvePreClaimOwner({ principal, shareGrant: shareGrants.get(req) }),
        rawRequest: req.raw,
        rawReply: reply.raw,
      });
      const callerAccess = {
        ...(principal?.id && { principalId: principal.id }),
        isAdmin: !shareGrants.has(req) && (!principal || principal.role === 'admin'),
        isShareGrant: shareGrants.has(req),
      };
      const isBusyContention = (error: unknown) =>
        error instanceof PierError &&
        (error.code === 'send_in_progress' || error.code === 'session_in_use');
      try {
        const isRemoteMessage =
          service instanceof FederatedService && Boolean(parseRemote(targetSessionId));
        const mcpCallerSessionId =
          internal && typeof req.headers['x-pier-mcp-session-id'] === 'string'
            ? req.headers['x-pier-mcp-session-id']
            : undefined;
        const contribute = !shareGrants.has(req) && sendPromptContributors.length > 0;
        const isNativeTurnQueue = delivery?.mode === 'queue' && Boolean(delivery.turnId?.trim());
        const explicitDaemonQueue = delivery?.mode === 'queue' && !isNativeTurnQueue;
        const allowAutoQueue =
          sessionQueue.enabled &&
          !shareGrants.has(req) &&
          delivery?.mode !== 'steer' &&
          !isNativeTurnQueue &&
          sendNowIfBusy !== true &&
          queueIfBusy !== false;

        const preflight = await runMessagePreflight({
          targetSessionId,
          requestId,
          isRemoteMessage,
          isShareGrant: shareGrants.has(req),
          fromSessionId,
          mcpCallerSessionId,
          mentions,
          images,
          settings,
          delivery,
          explicitDaemonQueue,
          directory,
          service,
          hub,
          sessionQueue,
          enforceMessagePermissionCeiling,
          onCatalogUnavailable: (code) =>
            req.log.warn({ operationId: requestId, code }, 'pier.send.catalog_unavailable'),
        });
        const { sessions, receiver, receiverPierMcp, preparedImages } = preflight;

        const { envelopeText, preparedText, onPeerAccepted } = await prepareMessageEnvelope({
          forwardedText: forwarded.text,
          peer,
          fromSessionId,
          replyMode,
          redirected: Boolean(redirectedTarget),
          mentions,
          sessions,
          receiver,
          receiverPierMcp,
          targetSessionId,
          requestId,
          localDeviceName,
          isShareGrant: shareGrants.has(req),
          isRemoteMessage,
          isRestrictedSession: journal.sessionCredentials.isRestrictedSession(targetSessionId),
          service,
          directory,
          authorizeMention:
            principal?.role === 'user'
              ? (targetId) => authorizePrincipalSession(principal, 'mention', targetId, req)
              : undefined,
          resolveMentionTarget: (id) => sessionGroups.resolveTarget(id),
          peerMessageContributors,
        });

        let activeDelivery = delivery;
        let activeEnforced = preflight.enforced;
        let effectiveSettings = activeEnforced.settings;
        if (!isRemoteMessage && (effectiveSettings?.effort || effectiveSettings?.serviceTier)) {
          effectiveSettings = await sanitizeLocalProxyEffort({
            targetSessionId,
            requestId,
            settings: effectiveSettings,
            service,
            providerStore,
            principal: principals.get(req),
            warn: (fields, msg) => req.log.warn(fields, msg),
          });
        }
        if (!shareGrants.has(req)) {
          await routingService.assertSessionMessageAllowed(req, targetSessionId, effectiveSettings);
        }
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

        const localAdminInput =
          isHumanSend &&
          principal?.role === 'admin' &&
          !shareGrants.has(req) &&
          !isRemoteMessage &&
          !journal.sessionCredentials.isRestrictedSession(targetSessionId);
        const enqueueToDaemon = async (enqueueOptions?: {
          skipAutoDrain?: boolean;
        }): Promise<Receipt> => {
          if (isRemoteMessage) {
            if (envelopeText.length > 64_000)
              throw new PierError(
                'invalid_request',
                '附加上下文后超出远程设备的消息长度限制。',
                400,
              );
            await verifyShareableSession(targetSessionId);
            if (effectiveSettings?.serviceTier) {
              await validateRemoteQueuedReplySettings({
                service,
                targetSessionId,
                settings: effectiveSettings,
              });
            }
          } else {
            if (await hub?.store.operationRoute(requestId))
              throw new PierError('request_conflict', '这个请求标识已用于远程操作。', 409);
            // Validate target authorization, provider fork requirement, and disallowedTools fail-closed before queueing.
            await service.prepareSend(
              targetSessionId,
              preparedText,
              preparedImages?.images,
              settings,
              requestId,
            );
          }
          const enqueueInput = buildQueueEnqueueInput({
            sessionId: targetSessionId,
            requestId,
            envelopeText: preparedText,
            identityText: envelopeText,
            images,
            imageFingerprints: preparedImages?.fingerprints,
            settings,
            mentionCount: mentions?.length,
            actor: req.body.actor,
            fromSessionId,
            replyMode,
            isHumanSend,
            localAdminInput,
            archiveScope: shareGrants.has(req) ? undefined : archiveScopeForPrincipal(principal),
            principal,
            sender: authoritativeSender,
          });
          preClaim.assertNotAborted();
          const { result: enqueueResult, receipt } = await sessionQueue.enqueue(
            enqueueInput,
            enqueueOptions,
          );
          if (!enqueueResult.deduplicated) {
            // Invariant I-C3: queued settings MUST NOT become applied `replySelection`
            // until the queued turn actually starts executing in `dispatchQueuedRow`.
            for (const accept of onPeerAccepted) accept();
          }
          if (isHumanSend && !enqueueResult.deduplicated) {
            for (const listener of [...humanSendListeners]) listener(targetSessionId);
            if (humanSendLifecycleListeners.size) {
              const target = {
                sessionId: targetSessionId,
                requestId,
                submissionId: requestId,
                ...(principal?.id && { principalId: principal.id }),
              };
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
          return annotateDeliveryReceipt(receipt);
        };

        // Idempotency: if this requestId already lives in the daemon queue, always resolve through it.
        if (preflight.existingQueued) {
          return await enqueueToDaemon();
        }

        if (explicitDaemonQueue) {
          return await enqueueToDaemon();
        }

        if (sendNowIfBusy === true) {
          const resolved = await resolveSendNowIfBusy({
            targetSessionId,
            requestedSessionId,
            redirected: Boolean(redirectedTarget),
            requestId,
            delivery: activeDelivery,
            explicitSettings: settings,
            service,
            hub,
            journal,
            sessionQueue,
            enqueueToDaemon,
          });
          if (resolved.action === 'handled') return annotateDeliveryReceipt(resolved.receipt);
          if (resolved.delivery !== activeDelivery) {
            activeDelivery = resolved.delivery;
            activeEnforced = await enforceMessagePermissionCeiling(
              targetSessionId,
              settings,
              activeDelivery,
            );
            effectiveSettings = activeEnforced.settings;
          }
        }

        if (
          allowAutoQueue &&
          (await shouldAutoQueueBusyMessage({
            targetSessionId,
            requestId,
            isRemoteMessage,
            receiver,
            peer,
            actor: req.body.actor,
            queueIfBusy,
            internal,
            isAutomation,
            journal,
            hub,
            events,
            service,
            sessionQueue,
          }))
        ) {
          return await enqueueToDaemon();
        }

        let text = preparedText;
        let onSendDelivered: Array<() => void | Promise<void>> = [];
        if (contribute) {
          const contributed = await applySendPromptContributors({
            sessionId: targetSessionId,
            text,
            requestId,
            pierMcp: receiverPierMcp,
            isHumanSend,
            localAdminInput:
              localAdminInput && !isReadOnlyPermissionMode(effectiveSettings?.permissionMode),
          });
          text = contributed.text;
          onSendDelivered = contributed.onDelivered;
        }
        if (isHumanSend) {
          for (const listener of [...humanSendListeners]) {
            listener(targetSessionId);
          }
        }
        const commitDelivered = (executed: boolean) => {
          if (executed && effectiveSettings) {
            sessionSummaryProjector.recordSelection(targetSessionId, effectiveSettings);
          }
          return commitMessageDelivered({
            executed,
            onSendDelivered: [...onPeerAccepted, ...onSendDelivered],
            requestId,
            targetSessionId,
            isShareGrant: shareGrants.has(req),
            archiveScope: shareGrants.has(req)
              ? undefined
              : archiveScopeForPrincipal(principals.get(req)),
            journal,
            events,
            log: req.log,
          });
        };
        const dispatch = (send: (begin: () => void) => Promise<Receipt>) =>
          runWithHumanSendLifecycle(
            {
              sessionId: targetSessionId,
              requestId,
              principalId: principal?.id,
              mode: activeDelivery?.mode ?? 'start',
              rawText,
              isHumanSend,
              humanSendLifecycleListeners,
              emitHumanSend,
            },
            send,
          );
        if (service instanceof FederatedService && parseRemote(targetSessionId)) {
          const remoteReceipt = await executeRemoteSessionMessage({
            service,
            hub,
            journal,
            targetSessionId,
            requestId,
            text,
            envelopeText,
            images,
            settings,
            effectiveSettings,
            permissionRevision: activeEnforced.permissionRevision,
            delivery,
            activeDelivery,
            sendNowIfBusy,
            allowAutoQueue,
            callerAccess,
            assertNotAborted: () => preClaim.assertNotAborted(),
            dispatch,
            isBusyContention,
            enqueueToDaemon: () => enqueueToDaemon(),
            commitDelivered,
            notifySessionIdleHint: () => sessionQueue.notifySessionIdleHint(targetSessionId),
          });
          return annotateDeliveryReceipt(remoteReceipt);
        }

        if (preflight.existingRemoteRoute || (await hub?.store.operationRoute(requestId)))
          throw new PierError('request_conflict', '这个请求标识已用于远程操作。', 409);
        // Authorize before serving a retained receipt, including after a change of project scope.
        const { cwd, agent, deliver } = await service.prepareSend(
          targetSessionId,
          text,
          preparedImages?.images,
          effectiveSettings,
          requestId,
          activeDelivery,
        );
        preClaim.assertNotAborted();
        const fingerprints = preparedImages?.fingerprints;
        let receipt: Receipt;
        let localExecuted = false;
        const dispatchStart = performance.now();
        try {
          receipt = await dispatch((begin) =>
            journal.dispatch(
              targetSessionId,
              text,
              requestId,
              async () => {
                // Only the journal claim owner dispatches. Replays cannot invalidate a live send.
                localExecuted = true;
                begin();
                const controlledAssets = await commitControlledSendAssets({
                  store: inputBindings,
                  sessionId: targetSessionId,
                  operationId: requestId,
                  preparedImages,
                });
                await stageOperationInputBinding({
                  store: inputBindings,
                  sessionId: targetSessionId,
                  operationId: requestId,
                  assets: controlledAssets,
                  state: 'submitted',
                });
                if (isHumanSend && humanSendLifecycleListeners.size) {
                  await journal.savePendingOperationSecurity(requestId, {
                    humanSend: {
                      delivery: activeDelivery?.mode ?? 'start',
                      submissionId: requestId,
                      ...(principal?.id && { principalId: principal.id }),
                    },
                  });
                }
                req.log.info(
                  {
                    session: targetSessionId,
                    ...(redirectedTarget && { redirectedFromSessionId: requestedSessionId }),
                    operationId: requestId,
                    ...preflight.timings,
                  },
                  'pier.send.dispatch',
                );
                const rawReceipt = await deliver(
                  sessionStream(events, { id: targetSessionId, cwd, agent }, requestId),
                  controlledAssets,
                );
                return attachReceiptAssetIds(rawReceipt, controlledAssets);
              },
              {
                cwd,
                kind: 'message',
                identityText: envelopeText,
                images: fingerprints,
                settings: effectiveSettings,
                identitySettings: settings ?? null,
                delivery: activeDelivery,
                identityDelivery: delivery ?? null,
                ...callerAccess,
                ...(activeEnforced.permissionRevision !== undefined && {
                  permissionRevision: activeEnforced.permissionRevision,
                }),
              },
            ),
          );
        } catch (error) {
          if (allowAutoQueue && isBusyContention(error)) return await enqueueToDaemon();
          throw error;
        }
        await commitDelivered(localExecuted);
        sessionQueue.notifySessionIdleHint(targetSessionId);
        req.log.info(
          {
            session: targetSessionId,
            ...(redirectedTarget && { redirectedFromSessionId: requestedSessionId }),
            operationId: requestId,
            nativeTurn: receipt.turnId,
            turnStatus: receipt.turnStatus,
            dispatchMs: Math.round((performance.now() - dispatchStart) * 100) / 100,
          },
          'pier.send.acknowledged',
        );
        return annotateDeliveryReceipt(receipt);
      } finally {
        preClaim.release();
      }
    },
  );
}
