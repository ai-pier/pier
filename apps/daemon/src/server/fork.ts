import { prepareReplyImages } from '../reply-images.ts';
import { newSessionStream } from '../stream-callback.ts';
import {
  PierError,
  isPermissionModeWithinCeiling,
  isReadOnlyPermissionMode,
  nativeProviderId,
  normalizeReplySettings,
  replyImageLimits,
  type Detail,
  type PierMcpAccess,
  type ReplyImage,
  type ReplySettings,
  type SessionMention,
  type SessionVisibility,
} from '@ai-pier/core';
import {
  resolveCrossRuntimeForkCwd,
  resolveForkPermissionSettings,
  sanitizeForkModelAndEffort,
} from './fork-settings.ts';
import { executeCrossRuntimeFork } from './fork-switch.ts';
import { stripEffortSetting } from '../provider-models.ts';
import { assertMentionsAllowed, resolveAndFormatMentions } from '../mentions.ts';
import { parseRemote } from '../device-hub.ts';
import { FederatedService } from '../federated-service.ts';
import { resolveSessionOwner } from '../hub-policy.ts';
import { params, forkBodySchema } from './schemas.ts';
import type { FastifyInstance } from 'fastify';
import type { ServerContext } from '../server.ts';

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
      cwd?: string;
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
        cwd: requestedCwdRaw,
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
      const requestedCwd = requestedCwdRaw?.trim() || undefined;
      const remoteRef = parseRemote(sourceId);
      const isRemoteSource = service instanceof FederatedService && remoteRef !== undefined;
      // Only an explicit target runtime needs a source read upfront: same-runtime forks keep
      // the native fork hot path untouched. Bounded turn window avoids full-history overhead.
      const sourceDetail = targetAgent
        ? await service.read(sourceId, { recentTurns: 3, toolBodies: 'on-demand' })
        : undefined;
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
      if (targetCeiling || requestedMode) {
        // Permissionless adapters return `[]` without throwing; propagate real lookup
        // errors fail-closed instead of masking them as `[]` and stripping modes.
        const availableModes =
          crossRuntime && targetAgent
            ? isRemoteSource && service instanceof FederatedService && remoteRef
              ? await service.remotePermissionModes(remoteRef.device, targetAgent)
              : await service.permissionModes(targetAgent)
            : await service.sessionPermissionModes(sourceId);
        const resolvedPermissions = resolveForkPermissionSettings({
          settings: effectiveSettings,
          requestedMode,
          targetCeiling,
          availableModes,
          crossRuntime,
          authorizedViaReadOnlyFork,
        });
        effectiveSettings = resolvedPermissions.settings;
        effectiveMaxPermissionMode = resolvedPermissions.effectiveMaxPermissionMode;
      }

      let resolvedSwitchCwd: { cwd: string; alignedToBoundCwd: boolean } | undefined;
      let targetRemoteRuntime:
        | Awaited<ReturnType<FederatedService['remoteRuntimes']>>[number]
        | undefined;
      if (crossRuntime && targetAgent && sourceDetail) {
        if (isRemoteSource && service instanceof FederatedService && remoteRef) {
          const remoteRuntimes = await service.remoteRuntimes(remoteRef.device).catch(() => []);
          targetRemoteRuntime = remoteRuntimes.find((rt) => rt.id === targetAgent);
          resolvedSwitchCwd = resolveCrossRuntimeForkCwd({
            requestedCwd,
            sourceCwd: sourceDetail.session.cwd,
            boundCwd: targetRemoteRuntime?.boundCwd,
            isRemote: true,
          });
        } else {
          const localRuntime = service
            .runtimeSources()
            .find((rt) => rt.id === targetAgent && rt.canCreate);
          resolvedSwitchCwd = resolveCrossRuntimeForkCwd({
            requestedCwd,
            sourceCwd: sourceDetail.session.cwd,
            boundCwd: localRuntime?.boundCwd,
            authorizeDirectory: (dir) => service.authorizeDirectory(dir),
          });
        }
      }

      let cachedForkSource: Detail | undefined = sourceDetail;
      let switchedProvider = false;
      const needsSourceContext = Boolean(
        (!isRemoteSource &&
          (effectiveSettings?.model ||
            effectiveSettings?.effort ||
            effectiveSettings?.serviceTier ||
            effectiveSettings?.provider)) ||
        (isRemoteSource && !crossRuntime && effectiveSettings?.provider),
      );
      if (needsSourceContext) {
        try {
          cachedForkSource ??= await service.read(sourceId, {
            recentTurns: 1,
            toolBodies: 'on-demand',
          });
          const sourceProviderId =
            cachedForkSource.provider ?? cachedForkSource.session.provider ?? nativeProviderId;
          const resolvedTargetAgent =
            crossRuntime && targetAgent ? targetAgent : cachedForkSource.session.agent;
          const targetRuntime =
            !isRemoteSource && crossRuntime && targetAgent
              ? service.runtimeSources().find((rt) => rt.id === targetAgent && rt.canCreate)
              : undefined;
          const explicitProvider = effectiveSettings?.provider;
          const targetProviderId =
            explicitProvider ??
            (!isRemoteSource && crossRuntime && targetAgent
              ? (providerStore.defaultForWireApis(targetRuntime?.supportedWireApis, targetAgent) ??
                nativeProviderId)
              : sourceProviderId);
          switchedProvider = !crossRuntime && targetProviderId !== sourceProviderId;
          const callerExplicitEffort = rawSettings?.effort !== undefined;
          const inheritedSourceEffort =
            !callerExplicitEffort && (crossRuntime || switchedProvider)
              ? cachedForkSource.replySelection?.effort
              : undefined;
          const settingsForSanitize =
            inheritedSourceEffort && !effectiveSettings?.effort
              ? { ...effectiveSettings, effort: inheritedSourceEffort }
              : effectiveSettings;
          if (
            !isRemoteSource &&
            (settingsForSanitize?.model ||
              settingsForSanitize?.effort ||
              settingsForSanitize?.serviceTier)
          ) {
            effectiveSettings = await sanitizeForkModelAndEffort({
              service,
              providerStore,
              sourceId,
              sourceProviderId,
              sourceModel: cachedForkSource.replySelection?.model,
              targetAgent: resolvedTargetAgent,
              targetProviderId,
              targetCwd: resolvedSwitchCwd?.cwd ?? cachedForkSource.session.cwd,
              crossRuntime,
              explicitEffort: callerExplicitEffort,
              settings: settingsForSanitize,
              onWarn: (code) => {
                req.log.warn(
                  { sourceSession: sourceId, operationId: requestId, code },
                  'pier.fork.model_catalog_context_unavailable',
                );
              },
            });
          }
        } catch (error) {
          if (
            error instanceof PierError &&
            (error.code === 'reply_settings_invalid' ||
              error.code === 'reply_settings_unavailable' ||
              error.code === 'invalid_request')
          ) {
            throw error;
          }
          req.log.warn(
            {
              sourceSession: sourceId,
              operationId: requestId,
              code: error instanceof PierError ? error.code : 'session_read_failed',
            },
            'pier.fork.proxy_effort_context_unavailable',
          );
          const explicitProvider = effectiveSettings?.provider;
          if (!isRemoteSource && (effectiveSettings?.effort || effectiveSettings?.serviceTier)) {
            effectiveSettings =
              explicitProvider && explicitProvider !== nativeProviderId
                ? await providerStore.sanitizeProxySettings(
                    explicitProvider,
                    effectiveSettings,
                    undefined,
                    { principal: principals.get(req) },
                  )
                : stripEffortSetting(effectiveSettings);
          }
        }
      }

      if (!shareGrants.has(req)) {
        if (crossRuntime && targetAgent) {
          await routingService.assertDispatchRouteAllowed(req, {
            ...(remoteRef?.device && { deviceId: remoteRef.device }),
            agent: targetAgent,
            cwd: resolvedSwitchCwd?.cwd ?? sourceDetail?.session.cwd,
            provider: effectiveSettings?.provider,
            model: effectiveSettings?.model,
            effort: effectiveSettings?.effort,
          });
        } else if (switchedProvider && cachedForkSource) {
          await routingService.assertDispatchRouteAllowed(req, {
            ...(remoteRef?.device && { deviceId: remoteRef.device }),
            agent: cachedForkSource.session.agent,
            cwd: cachedForkSource.session.cwd,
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
      const targetSupportsPierMcp =
        crossRuntime && targetAgent
          ? isRemoteSource
            ? targetRemoteRuntime?.supportsPierMcp !== false
            : service.creationCapabilities(targetAgent).pierMcp
          : true;
      const derivedPierMcp: PierMcpAccess | undefined =
        sourceDetail?.session.pierMcp ?? (switchReadOnly ? 'read' : undefined);
      const inheritedPierMcp: PierMcpAccess | undefined =
        pierMcp ?? (targetSupportsPierMcp ? derivedPierMcp : undefined);

      if (crossRuntime && targetAgent && sourceDetail) {
        return executeCrossRuntimeFork({
          ctx: { service, hub, journal, events, observer, notifySessionCreated, providerStore },
          log: req.log,
          sourceId,
          sourceDetail,
          targetAgent,
          effectiveCwd: resolvedSwitchCwd?.cwd ?? sourceDetail.session.cwd,
          alignedToBoundCwd: resolvedSwitchCwd?.alignedToBoundCwd === true,
          text,
          images,
          effectiveSettings,
          explicitEffort: rawSettings?.effort !== undefined,
          inheritedPierMcp,
          permissionMode,
          effectiveMaxPermissionMode,
          isolation,
          requestId,
          isRemoteSource,
          remoteDeviceId: remoteRef?.device,
        });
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
          ...(permissionMode && { permissionMode, persistPermission: true }),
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
            ...(permissionMode && { permissionMode, persistPermission: true }),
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
