import { prepareReplyImages } from '../reply-images.ts';
import { createNativeSession } from '../create-session.ts';
import { newSessionStream } from '../stream-callback.ts';
import {
  PierError,
  isPermissionModeWithinCeiling,
  isReadOnlyPermissionMode,
  nativeProviderId,
  normalizeReplySettings,
  replyImageLimits,
  resolvePermissionModeForCeiling,
  type Detail,
  type PierMcpAccess,
  type ReplyImage,
  type ReplySettings,
  type SessionMention,
  type SessionVisibility,
} from '@ai-pier/core';
import { stripEffortSetting } from '../provider-models.ts';
import { assertMentionsAllowed, resolveAndFormatMentions } from '../mentions.ts';
import { parseRemote } from '../device-hub.ts';
import { FederatedService } from '../federated-service.ts';
import { resolveSessionOwner } from '../hub-policy.ts';
import { params, forkBodySchema } from './schemas.ts';
import type { FastifyInstance } from 'fastify';
import type { ServerContext } from '../server.ts';

const switchHandoffExcerptLimit = 1200;

/**
 * Generic handoff prompt for a cross-runtime switch. It carries only source
 * identity, title and a bounded latest-progress excerpt so the successor runtime
 * can continue without replaying the whole transcript. No plugin concepts.
 */
function buildSwitchHandoffText(source: Detail, userText: string | undefined): string {
  const title = source.session.title?.trim();
  const latestAssistant = [...source.messages]
    .reverse()
    .find((message) => message.role === 'assistant' && message.text.trim());
  const excerpt = latestAssistant?.text
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, switchHandoffExcerptLimit);
  const header = [
    `【跨 Runtime 接续】请接续源会话 ${source.session.id}${title ? `《${title}》` : ''} 的工作，沿用既有目标、约束与约定，不要重复已完成的步骤。`,
    excerpt ? `源会话最近进展：${excerpt}` : undefined,
  ]
    .filter((line): line is string => Boolean(line))
    .join('\n');
  const instruction = userText?.trim();
  return instruction ? `${header}\n\n${instruction}` : header;
}

export function registerForkRoutes(
  api: FastifyInstance,
  {
    service,
    hub,
    journal,
    events,
    directory,
    observer,
    shareGrants,
    principals,
    checkPrincipalSession,
    authorizePrincipalSession,
    notifySessionCreated,
    providerStore,
    routingService,
  }: ServerContext,
) {
  api.post<{
    Params: { id: string };
    Body: {
      text?: string;
      images?: ReplyImage[];
      settings?: ReplySettings;
      mentions?: SessionMention[];
      pierMcp?: PierMcpAccess;
      maxPermissionMode?: string | null;
      visibility?: SessionVisibility;
      ephemeral?: boolean;
      delegatedOwnerId?: string;
      requestId: string;
      agent?: string;
    };
  }>(
    '/sessions/:id/fork',
    {
      bodyLimit: Math.ceil(replyImageLimits.totalBytes / 3) * 4 + 400_000,
      schema: { params, body: forkBodySchema },
    },
    async (req) => {
      const {
        text: rawText,
        images,
        settings: rawSettings,
        mentions,
        pierMcp,
        maxPermissionMode,
        visibility,
        ephemeral,
        delegatedOwnerId,
        requestId,
        agent: targetAgentRaw,
      } = req.body;
      const settings = normalizeReplySettings(rawSettings);
      assertMentionsAllowed(shareGrants.has(req), mentions);
      const principal = principals.get(req);
      const sourceId = req.params.id;
      const parentLock = await journal.sessionPermissionLock(sourceId);
      if (maxPermissionMode === null) {
        if (parentLock) {
          throw new PierError(
            'permission_locked',
            '源会话已锁定权限上限，禁止解除权限上限锁。',
            403,
          );
        }
        throw new PierError('invalid_request', 'maxPermissionMode 不能为空值。', 400);
      }
      const requestedMode = settings?.permissionMode?.trim() || undefined;
      const requestedMax = maxPermissionMode?.trim() || undefined;
      if (
        requestedMax &&
        requestedMode &&
        !isPermissionModeWithinCeiling(requestedMode, requestedMax)
      ) {
        throw new PierError(
          'permission_locked',
          '所选权限模式超出该会话的 maxPermissionMode 上限。',
          403,
        );
      }
      const isExplicitlyReadOnly =
        (requestedMax !== undefined && isReadOnlyPermissionMode(requestedMax)) ||
        (requestedMax === undefined &&
          requestedMode !== undefined &&
          isReadOnlyPermissionMode(requestedMode));
      const isExplicitlyNonReadOnly =
        (requestedMode !== undefined && !isReadOnlyPermissionMode(requestedMode)) ||
        (requestedMax !== undefined && !isReadOnlyPermissionMode(requestedMax));

      let authorizedViaReadOnlyFork = false;
      if (principal?.role === 'user') {
        if (isExplicitlyNonReadOnly) {
          const hasReply = await checkPrincipalSession(principal, 'reply', sourceId, req);
          if (!hasReply) {
            const hasForkReadOnly = await checkPrincipalSession(
              principal,
              'fork-readonly',
              sourceId,
              req,
            );
            if (hasForkReadOnly) {
              throw new PierError(
                'permission_locked',
                '当前仅有只读 Fork 权限，禁止以非只读权限模式 Fork 会话。',
                403,
              );
            }
            throw new PierError('session_access_denied', '无权访问此会话。', 403);
          }
        } else if (isExplicitlyReadOnly) {
          const hasForkReadOnly = await checkPrincipalSession(
            principal,
            'fork-readonly',
            sourceId,
            req,
          );
          if (hasForkReadOnly) {
            authorizedViaReadOnlyFork = true;
          } else {
            const hasReply = await checkPrincipalSession(principal, 'reply', sourceId, req);
            if (!hasReply) {
              throw new PierError('session_access_denied', '无权访问此会话。', 403);
            }
          }
        } else {
          const hasReply = await checkPrincipalSession(principal, 'reply', sourceId, req);
          if (!hasReply) {
            const hasForkReadOnly = await checkPrincipalSession(
              principal,
              'fork-readonly',
              sourceId,
              req,
            );
            if (hasForkReadOnly) {
              authorizedViaReadOnlyFork = true;
            } else {
              throw new PierError('session_access_denied', '无权访问此会话。', 403);
            }
          }
        }
      }

      const targetAgent = targetAgentRaw?.trim() || undefined;
      const remoteRef = parseRemote(sourceId);
      const isRemoteSource = service instanceof FederatedService && remoteRef !== undefined;
      // Only an explicit target runtime needs a source read: same-runtime forks keep
      // the native fork hot path untouched.
      const sourceDetail = targetAgent ? await service.read(sourceId) : undefined;
      const crossRuntime = Boolean(
        targetAgent && sourceDetail && sourceDetail.session.agent !== targetAgent,
      );

      if (parentLock) {
        if (
          requestedMode &&
          !isPermissionModeWithinCeiling(requestedMode, parentLock.maxPermissionMode)
        ) {
          throw new PierError(
            'permission_locked',
            '源会话已锁定权限上限，Fork 不得突破该上限。',
            403,
          );
        }
        if (
          requestedMax &&
          !isPermissionModeWithinCeiling(requestedMax, parentLock.maxPermissionMode)
        ) {
          throw new PierError(
            'permission_locked',
            '源会话已锁定权限上限，Fork 不得解除或提高该上限。',
            403,
          );
        }
      }

      const targetCeiling = authorizedViaReadOnlyFork
        ? (requestedMax ?? requestedMode ?? 'read-only')
        : (requestedMax ??
          (isExplicitlyReadOnly ? requestedMode : undefined) ??
          parentLock?.maxPermissionMode);

      let effectiveSettings = settings;
      let effectiveMaxPermissionMode: string | undefined;
      if (targetCeiling) {
        const availableModes =
          crossRuntime && targetAgent
            ? isRemoteSource && service instanceof FederatedService && remoteRef
              ? await service.remotePermissionModes(remoteRef.device, targetAgent).catch(() => [])
              : await service.permissionModes(targetAgent).catch(() => [])
            : await service.sessionPermissionModes(sourceId).catch(() => []);
        const resolvedCeiling =
          resolvePermissionModeForCeiling(targetCeiling, availableModes) ?? targetCeiling;
        let resolvedPermissionMode = requestedMode;
        if (!resolvedPermissionMode) {
          resolvedPermissionMode = resolvedCeiling;
        } else if (
          availableModes.length > 0 &&
          !availableModes.some((mode) => mode.id === resolvedPermissionMode) &&
          isReadOnlyPermissionMode(resolvedPermissionMode)
        ) {
          resolvedPermissionMode =
            resolvePermissionModeForCeiling(resolvedPermissionMode, availableModes) ??
            resolvedPermissionMode;
        }
        effectiveMaxPermissionMode = resolvedCeiling;
        effectiveSettings = { ...settings, permissionMode: resolvedPermissionMode };
      }

      if (!isRemoteSource && effectiveSettings?.effort) {
        const explicitProvider = effectiveSettings.provider;
        const explicitModel = effectiveSettings.model;
        if (explicitProvider && explicitProvider !== nativeProviderId && explicitModel) {
          effectiveSettings = await providerStore.sanitizeProxySettings(
            explicitProvider,
            effectiveSettings,
          );
        } else if (explicitProvider !== nativeProviderId) {
          try {
            const forkSource =
              sourceDetail ??
              (await service.read(sourceId, { recentTurns: 1, toolBodies: 'on-demand' }));
            const sourceProviderId =
              forkSource.provider ?? forkSource.session.provider ?? nativeProviderId;
            const targetRuntime =
              crossRuntime && targetAgent
                ? service.runtimeSources().find((rt) => rt.id === targetAgent && rt.canCreate)
                : undefined;
            const targetProviderId =
              explicitProvider ??
              (crossRuntime && targetAgent
                ? (providerStore.defaultForWireApis(
                    targetRuntime?.supportedWireApis,
                    targetAgent,
                  ) ?? nativeProviderId)
                : sourceProviderId);
            if (targetProviderId !== nativeProviderId) {
              const sameProvider = !crossRuntime && targetProviderId === sourceProviderId;
              effectiveSettings = await providerStore.sanitizeProxySettings(
                targetProviderId,
                effectiveSettings,
                sameProvider ? forkSource.replySelection?.model : undefined,
              );
            }
          } catch (error) {
            req.log.warn(
              {
                sourceSession: sourceId,
                operationId: requestId,
                code: error instanceof PierError ? error.code : 'session_read_failed',
              },
              'pier.fork.proxy_effort_context_unavailable',
            );
            effectiveSettings = explicitProvider
              ? await providerStore.sanitizeProxySettings(explicitProvider, effectiveSettings)
              : stripEffortSetting(effectiveSettings);
          }
        }
      }

      if (!shareGrants.has(req)) {
        if (crossRuntime && targetAgent) {
          await routingService.assertDispatchRouteAllowed(req, {
            ...(remoteRef?.device && { deviceId: remoteRef.device }),
            agent: targetAgent,
            cwd: sourceDetail?.session.cwd,
            provider: effectiveSettings?.provider,
            model: effectiveSettings?.model,
            effort: effectiveSettings?.effort,
          });
        } else {
          await routingService.assertSessionMessageAllowed(req, sourceId, effectiveSettings);
        }
      }

      const trimmedDelegated = delegatedOwnerId?.trim() || undefined;
      const isLockedReadOnly = Boolean(
        effectiveMaxPermissionMode && isReadOnlyPermissionMode(effectiveMaxPermissionMode),
      );
      if (principal?.role === 'user' && trimmedDelegated !== undefined) {
        if (trimmedDelegated !== principal.id) {
          throw new PierError('forbidden', '普通用户禁止将 delegatedOwnerId 指定为其他用户。', 403);
        }
        if (!isLockedReadOnly) {
          throw new PierError(
            'forbidden',
            '普通用户仅可在只读 Fork 场景下指定 delegatedOwnerId。',
            403,
          );
        }
      }
      const sourceOwnerId = (await resolveSessionOwner(hub, sourceId)).ownerId;
      const effectiveDelegatedOwnerId =
        trimmedDelegated ??
        (principal?.role === 'user' && isLockedReadOnly && sourceOwnerId !== principal.id
          ? principal.id
          : undefined);

      let text = rawText;
      if (mentions?.length) {
        const catalog = await directory.read().catch(() => ({ sessions: [] }));
        const receiver = catalog.sessions.find((s) => s.id === sourceId);
        const resolved = await resolveAndFormatMentions({
          text: rawText ?? '',
          mentions,
          receiverSessionId: sourceId,
          receiverDeviceId: parseRemote(sourceId)?.device ?? receiver?.device?.id,
          receiverHasMcp:
            !journal.sessionCredentials.isRestrictedSession(sourceId) &&
            !!(pierMcp ?? receiver?.pierMcp),
          service,
          directory,
          authorizeMention:
            principal?.role === 'user'
              ? (targetId) => authorizePrincipalSession(principal, 'mention', targetId, req)
              : undefined,
        });
        text = resolved.text;
      }

      const isolation =
        visibility !== undefined ||
        ephemeral !== undefined ||
        effectiveDelegatedOwnerId !== undefined
          ? {
              ...(visibility !== undefined && { visibility }),
              ...(ephemeral !== undefined && { ephemeral }),
              ...(effectiveDelegatedOwnerId !== undefined && {
                delegatedOwnerId: effectiveDelegatedOwnerId,
              }),
            }
          : undefined;
      const permissionMode = effectiveSettings?.permissionMode;
      const switchReadOnly =
        authorizedViaReadOnlyFork ||
        isReadOnlyPermissionMode(effectiveMaxPermissionMode) ||
        isReadOnlyPermissionMode(effectiveSettings?.permissionMode);
      const inheritedPierMcp: PierMcpAccess | undefined =
        pierMcp ?? sourceDetail?.session.pierMcp ?? (switchReadOnly ? 'read' : undefined);

      if (crossRuntime && targetAgent && sourceDetail) {
        const switchText = buildSwitchHandoffText(sourceDetail, text);
        const lineageMeta = {
          agent: targetAgent,
          cwd: sourceDetail.session.cwd,
          requestId,
          ...(inheritedPierMcp && { pierMcp: inheritedPierMcp }),
          sourceSessionId: sourceId,
          lineageKind: 'switch-runtime' as const,
        };
        const notifyLineage = {
          agent: targetAgent,
          cwd: sourceDetail.session.cwd,
          requestId,
          ...(inheritedPierMcp && { pierMcp: inheritedPierMcp }),
          sourceSessionId: sourceId,
          lineageKind: 'switch-runtime' as const,
        };
        if (isRemoteSource && service instanceof FederatedService && remoteRef) {
          // Persist lineage + security before the RPC so a delivery_unknown
          // reconciliation still drives idempotent inheritance on the center.
          await journal.savePendingOperationSecurity(requestId, {
            permissionMode,
            maxPermissionMode: effectiveMaxPermissionMode,
            isolation,
            sessionCreated: lineageMeta,
          });
          const remoteReceipt = await service.createRemoteSession(remoteRef.device, {
            agent: targetAgent,
            cwd: sourceDetail.session.cwd,
            text: switchText,
            requestId,
            ...(inheritedPierMcp && { pierMcp: inheritedPierMcp }),
            ...(images?.length && { images }),
            ...(effectiveSettings && { settings: effectiveSettings }),
            ...(effectiveMaxPermissionMode && { maxPermissionMode: effectiveMaxPermissionMode }),
            ...(isolation && { isolation }),
            sourceSessionId: sourceId,
            lineageKind: 'switch-runtime',
          });
          if (remoteReceipt.sessionId) {
            if (effectiveMaxPermissionMode)
              await journal.lockSessionPermissionMode(
                remoteReceipt.sessionId,
                effectiveMaxPermissionMode,
              );
            if (permissionMode)
              await journal.rememberSessionPermissionMode(remoteReceipt.sessionId, permissionMode);
            if (isolation) await journal.setSessionIsolation(remoteReceipt.sessionId, isolation);
            await notifySessionCreated({
              sessionId: remoteReceipt.sessionId,
              deviceId: remoteRef.device,
              ...notifyLineage,
            });
          }
          return remoteReceipt;
        }
        if (await hub?.store.operationRoute(requestId))
          throw new PierError('request_conflict', '这个请求标识已用于远程操作。', 409);
        const switchReceipt = await createNativeSession(
          service,
          journal,
          events,
          {
            agent: targetAgent,
            cwd: sourceDetail.session.cwd,
            text: switchText,
            requestId,
            ...(images?.length && { images }),
            settings: effectiveSettings,
            ...(inheritedPierMcp && { pierMcp: inheritedPierMcp }),
            maxPermissionMode: effectiveMaxPermissionMode,
            isolation,
            sourceSessionId: sourceId,
            lineageKind: 'switch-runtime',
          },
          undefined,
          providerStore,
        );
        if (switchReceipt.sessionId)
          await notifySessionCreated({ sessionId: switchReceipt.sessionId, ...notifyLineage });
        observer.wake();
        req.log.info(
          {
            sourceSession: sourceId,
            switchedSession: switchReceipt.sessionId,
            targetAgent,
            operationId: requestId,
          },
          'pier.fork.switch_runtime.acknowledged',
        );
        return switchReceipt;
      }

      if (service instanceof FederatedService && remoteRef) {
        const remoteSourceSummary =
          sourceDetail?.session ??
          (await service.hub.cachedSession(sourceId).catch(() => undefined));
        const lineageMeta = {
          agent: remoteSourceSummary?.agent ?? remoteRef.session.split('.')[0] ?? '',
          cwd: remoteSourceSummary?.cwd ?? '',
          requestId,
          ...(pierMcp && { pierMcp }),
          sourceSessionId: sourceId,
          lineageKind: 'fork' as const,
        };
        // Persist the security intent before the RPC: a timeout/delivery_unknown after
        // the node succeeds must still be reconcilable when the operation is polled.
        await journal.savePendingOperationSecurity(requestId, {
          permissionMode,
          maxPermissionMode: effectiveMaxPermissionMode,
          isolation,
          sessionCreated: lineageMeta,
        });
        const remoteReceipt = await service.remoteFork(sourceId, {
          text,
          images,
          settings: effectiveSettings,
          pierMcp,
          requestId,
          ...(effectiveMaxPermissionMode && { maxPermissionMode: effectiveMaxPermissionMode }),
        });
        const { sessionId } = remoteReceipt;
        if (sessionId) {
          if (effectiveMaxPermissionMode)
            await journal.lockSessionPermissionMode(sessionId, effectiveMaxPermissionMode);
          if (permissionMode)
            await journal.rememberSessionPermissionMode(sessionId, permissionMode);
          if (isolation) await journal.setSessionIsolation(sessionId, isolation);
          await notifySessionCreated({
            sessionId,
            deviceId: remoteRef.device,
            ...lineageMeta,
          });
        }
        return remoteReceipt;
      }
      if (await hub?.store.operationRoute(requestId))
        throw new PierError('request_conflict', '这个请求标识已用于远程操作。', 409);
      const preparedImages = images?.length ? await prepareReplyImages(images) : undefined;
      const prepared = await service.prepareFork(sourceId, {
        text,
        images: preparedImages?.images,
        settings: effectiveSettings,
        pierMcp,
        requestId,
      });
      const fingerprints = preparedImages?.fingerprints;
      const forkLineageMeta = {
        agent: prepared.agent,
        cwd: prepared.cwd,
        requestId,
        ...(pierMcp && { pierMcp }),
        sourceSessionId: sourceId,
        lineageKind: 'fork' as const,
      };
      const receipt = await journal.dispatch(
        prepared.session,
        text ?? '',
        requestId,
        async () => {
          await journal.savePendingOperationSecurity(requestId, {
            permissionMode,
            maxPermissionMode: effectiveMaxPermissionMode,
            isolation,
            sessionCreated: forkLineageMeta,
          });
          req.log.info(
            {
              sourceSession: sourceId,
              operationId: requestId,
              provider: effectiveSettings?.provider,
            },
            'pier.fork.dispatch',
          );
          return prepared.deliver(newSessionStream(events, prepared, requestId));
        },
        {
          cwd: prepared.cwd,
          kind: 'fork',
          images: fingerprints,
          settings: effectiveSettings,
          creation: true,
          sourceSession: sourceId,
          pierMcp,
        },
      );
      observer.wake();
      if (receipt.sessionId)
        await notifySessionCreated({ sessionId: receipt.sessionId, ...forkLineageMeta });
      req.log.info(
        {
          sourceSession: sourceId,
          forkedSession: receipt.sessionId,
          operationId: requestId,
          provider: effectiveSettings?.provider,
        },
        'pier.fork.acknowledged',
      );
      return receipt;
    },
  );
}
