import { validateReplyImages } from '../reply-images.ts';
import {
  PierError,
  isPermissionModeWithinCeiling,
  isReadOnlyPermissionMode,
  replyImageLimits,
  resolvePermissionModeForCeiling,
  type PierMcpAccess,
  type ReplyImage,
  type ReplySettings,
  type SessionMention,
  type SessionVisibility,
} from '@ai-pier/core';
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
        settings,
        mentions,
        pierMcp,
        maxPermissionMode,
        visibility,
        ephemeral,
        delegatedOwnerId,
        requestId,
      } = req.body;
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
        const availableModes = await service.sessionPermissionModes(sourceId).catch(() => []);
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

      if (service instanceof FederatedService && parseRemote(sourceId)) {
        // Persist the security intent before the RPC: a timeout/delivery_unknown after
        // the node succeeds must still be reconcilable when the operation is polled.
        if (permissionMode || effectiveMaxPermissionMode || isolation)
          await journal.savePendingOperationSecurity(requestId, {
            permissionMode,
            maxPermissionMode: effectiveMaxPermissionMode,
            isolation,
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
        }
        return remoteReceipt;
      }
      if (await hub?.store.operationRoute(requestId))
        throw new PierError('request_conflict', '这个请求标识已用于远程操作。', 409);
      const prepared = await service.prepareFork(sourceId, {
        text,
        images,
        settings: effectiveSettings,
        pierMcp,
        requestId,
      });
      const fingerprints = images?.length ? await validateReplyImages(images) : undefined;
      const receipt = await journal.dispatch(
        prepared.session,
        text ?? '',
        requestId,
        async () => {
          if (permissionMode || effectiveMaxPermissionMode || isolation)
            await journal.savePendingOperationSecurity(requestId, {
              permissionMode,
              maxPermissionMode: effectiveMaxPermissionMode,
              isolation,
            });
          req.log.info(
            {
              sourceSession: sourceId,
              operationId: requestId,
              provider: effectiveSettings?.provider,
            },
            'pier.fork.dispatch',
          );
          return prepared.deliver((id, update) => {
            void events.stream({ id, cwd: prepared.cwd, agent: prepared.agent }, requestId, update);
          });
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
