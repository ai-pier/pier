import { createNativeSession } from '../create-session.ts';
import { replyImageSchema } from '../reply-images.ts';
import {
  PierError,
  isPermissionModeWithinCeiling,
  isReadOnlyPermissionMode,
  normalizeReplySettings,
  replyImageLimits,
  resolvePermissionModeForCeiling,
  agentIdPattern,
  pierMcpAccessModes,
  sessionVisibilities,
  type Agent,
  type PierMcpAccess,
  type ReplyImage,
  type ReplySettings,
  type SessionMention,
  type SessionVisibility,
} from '@ai-pier/core';
import { resolveAndFormatMentions } from '../mentions.ts';
import { normalizeSessionReference } from '../permission-defaults.ts';
import { applyCreatePermissionChain, createPermissionResolutionDeps } from './permission-chain.ts';
import { replySettingsSchema, sessionMentionsSchema, sessionTitleSchema } from './schemas.ts';
import type { FastifyInstance } from 'fastify';
import type { ServerContext } from '../server.ts';
export function registerCreateRoutes(
  api: FastifyInstance,
  {
    service,
    hub,
    journal,
    providerStore,
    events,
    directory,
    observer,
    principals,
    requireAdmin,
    localCreation,
    applyCreatePromptContributors,
    notifySessionCreated,
    sessionSummaryProjector,
    trustedCallers,
    extensionHost,
    permissionDefaultResolvers,
    workspacePermissionSettings,
    routingService,
    sessionGroups,
    app,
  }: ServerContext,
) {
  const permissionDeps = createPermissionResolutionDeps({
    extensionHost,
    permissionDefaultResolvers,
    workspacePermissionSettings,
    app,
  });
  api.post<{
    Body: {
      agent: Agent;
      cwd: string;
      text: string;
      requestId: string;
      title?: string;
      images?: ReplyImage[];
      settings?: ReplySettings;
      mentions?: SessionMention[];
      pierMcp?: PierMcpAccess;
      maxPermissionMode?: string;
      visibility?: SessionVisibility;
      ephemeral?: boolean;
      delegatedOwnerId?: string;
      callerSessionId?: string;
      supervisorSessionId?: string;
      sourceSessionId?: string;
      lineageKind?: 'fork' | 'switch-runtime';
    };
  }>(
    '/sessions',
    {
      bodyLimit: Math.ceil(replyImageLimits.totalBytes / 3) * 4 + 400_000,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['agent', 'cwd', 'text', 'requestId'],
          properties: {
            agent: { type: 'string', pattern: agentIdPattern.source },
            cwd: { type: 'string', minLength: 1, maxLength: 4096 },
            text: { type: 'string', maxLength: 64000 },
            requestId: { type: 'string', format: 'uuid' },
            title: sessionTitleSchema,
            images: replyImageSchema,
            settings: replySettingsSchema,
            mentions: sessionMentionsSchema,
            pierMcp: { type: 'string', enum: [...pierMcpAccessModes] },
            maxPermissionMode: { type: 'string', minLength: 1, maxLength: 64, pattern: '\\S' },
            visibility: { type: 'string', enum: [...sessionVisibilities] },
            ephemeral: { type: 'boolean' },
            delegatedOwnerId: { type: 'string', minLength: 1, maxLength: 256, pattern: '\\S' },
            callerSessionId: { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S' },
            supervisorSessionId: { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S' },
            sourceSessionId: { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S' },
            lineageKind: { type: 'string', enum: ['fork', 'switch-runtime'] },
            pluginData: { type: 'object', additionalProperties: true },
          },
        },
      },
    },
    async (req) => {
      requireAdmin(req);
      if (await hub?.store.operationRoute(req.body.requestId))
        throw new PierError('request_conflict', '这个请求标识已用于远程操作。', 409);
      const {
        mentions,
        pluginData,
        maxPermissionMode,
        visibility,
        ephemeral,
        delegatedOwnerId,
        callerSessionId,
        supervisorSessionId,
        sourceSessionId,
        lineageKind,
        ...rest
      } = req.body as typeof req.body & {
        pluginData?: Record<string, unknown>;
      };
      const trustedCaller = trustedCallers.get(req as object);
      const normalizedSourceId = normalizeSessionReference(sourceSessionId);
      const chainCallerSessionId =
        normalizeSessionReference(callerSessionId) ??
        normalizeSessionReference(trustedCaller?.sessionId) ??
        normalizedSourceId;
      const chainSupervisorSessionId = normalizeSessionReference(supervisorSessionId);
      const sourceLock = normalizedSourceId
        ? await journal.sessionPermissionLock(normalizedSourceId)
        : undefined;
      const normalizedInputSettings = normalizeReplySettings(rest.settings);
      const resolvedSettings = await applyCreatePermissionChain(permissionDeps, {
        agent: rest.agent,
        cwd: rest.cwd,
        requestId: rest.requestId,
        settings: normalizedInputSettings,
        ...(chainCallerSessionId && { callerSessionId: chainCallerSessionId }),
        ...(chainSupervisorSessionId && { supervisorSessionId: chainSupervisorSessionId }),
        ...(pluginData && { pluginData }),
      });
      const requestedMaxMode = maxPermissionMode?.trim() || undefined;
      if (
        sourceLock &&
        requestedMaxMode &&
        !isPermissionModeWithinCeiling(requestedMaxMode, sourceLock.maxPermissionMode)
      ) {
        throw new PierError(
          'permission_locked',
          '源会话已锁定权限上限，新建接续会话不得突破该上限。',
          403,
        );
      }
      const trimmedMaxMode = requestedMaxMode ?? sourceLock?.maxPermissionMode;
      let effectiveMaxMode = trimmedMaxMode;
      let effectiveSettings = resolvedSettings;
      if (trimmedMaxMode) {
        if (
          rest.settings?.permissionMode &&
          !isPermissionModeWithinCeiling(rest.settings.permissionMode, trimmedMaxMode)
        ) {
          throw new PierError(
            'permission_locked',
            '所选权限模式超出该会话的 maxPermissionMode 上限。',
            403,
          );
        }
        const availableModes = await service.permissionModes(rest.agent).catch(() => []);
        const resolvedCeiling =
          resolvePermissionModeForCeiling(trimmedMaxMode, availableModes) ?? trimmedMaxMode;
        effectiveMaxMode = resolvedCeiling;
        const resolvedMode = resolvedSettings?.permissionMode;
        if (!resolvedMode) {
          effectiveSettings = { ...resolvedSettings, permissionMode: resolvedCeiling };
        } else if (!isPermissionModeWithinCeiling(resolvedMode, resolvedCeiling)) {
          effectiveSettings = { ...resolvedSettings, permissionMode: resolvedCeiling };
        } else if (
          rest.settings?.permissionMode &&
          availableModes.length > 0 &&
          !availableModes.some((mode) => mode.id === rest.settings!.permissionMode) &&
          isReadOnlyPermissionMode(rest.settings.permissionMode)
        ) {
          effectiveSettings = { ...resolvedSettings, permissionMode: resolvedCeiling };
        }
      }
      const prepared = await localCreation(
        req,
        { ...rest, ...(effectiveSettings && { settings: effectiveSettings }) },
        pluginData,
      );
      const pierMcp = prepared?.pierMcp ?? rest.pierMcp;
      const resolved = mentions?.length
        ? await resolveAndFormatMentions({
            text: prepared?.text ?? rest.text,
            mentions,
            receiverDeviceId: undefined,
            receiverHasMcp: !!pierMcp && !prepared?.restrictedPluginId,
            service,
            directory,
            resolveMentionTarget: (id) => sessionGroups.resolveTarget(id),
          })
        : undefined;
      const finalText = await applyCreatePromptContributors(
        resolved?.text ?? prepared?.text ?? rest.text,
        prepared?.restrictedPluginId ? undefined : pierMcp,
        pluginData,
        req,
      );
      const isolation =
        visibility !== undefined || ephemeral !== undefined || delegatedOwnerId !== undefined
          ? {
              ...(visibility !== undefined && { visibility }),
              ...(ephemeral !== undefined && { ephemeral }),
              ...(delegatedOwnerId !== undefined && {
                delegatedOwnerId: delegatedOwnerId.trim(),
              }),
            }
          : undefined;
      if (effectiveSettings?.effort || effectiveSettings?.serviceTier) {
        const createRuntime = service
          .runtimeSources()
          .find((rt) => rt.id === rest.agent && rt.canCreate);
        const effectiveProvider =
          effectiveSettings.provider ??
          providerStore.defaultForWireApis(createRuntime?.supportedWireApis, rest.agent);
        effectiveSettings = await providerStore.sanitizeProxySettings(
          effectiveProvider,
          effectiveSettings,
          undefined,
          { principal: principals.get(req) },
        );
      }
      await routingService.assertDispatchRouteAllowed(req, {
        agent: rest.agent,
        cwd: rest.cwd,
        provider: effectiveSettings?.provider,
        model: effectiveSettings?.model,
        effort: effectiveSettings?.effort,
      });
      const receipt = await createNativeSession(
        service,
        journal,
        events,
        {
          ...rest,
          ...(sourceSessionId && { sourceSessionId }),
          ...(lineageKind && { lineageKind }),
          ...(effectiveSettings && { settings: effectiveSettings }),
          ...prepared,
          text: finalText,
          maxPermissionMode: effectiveMaxMode,
          isolation,
          ...(pluginData && { pluginData }),
          ...(principals.get(req) && { principal: principals.get(req) }),
        },
        undefined,
        providerStore,
      );
      if (receipt.sessionId) {
        if (effectiveSettings) {
          sessionSummaryProjector.recordSelection(receipt.sessionId, effectiveSettings);
        }
        try {
          await notifySessionCreated({
            sessionId: receipt.sessionId,
            agent: rest.agent,
            cwd: rest.cwd,
            requestId: rest.requestId,
            pierMcp,
            pluginData,
            ...(sourceSessionId && { sourceSessionId }),
            ...(lineageKind && { lineageKind }),
          });
        } finally {
          observer.hintSession(receipt.sessionId);
        }
      }
      return receipt;
    },
  );
}
