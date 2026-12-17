import { createNativeSession } from '../create-session.ts';
import { replyImageSchema } from '../reply-images.ts';
import {
  PierError,
  isPermissionModeWithinCeiling,
  isReadOnlyPermissionMode,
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
import { replySettingsSchema, sessionMentionsSchema } from './schemas.ts';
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
    requireAdmin,
    localCreation,
    applyCreatePromptContributors,
    notifySessionCreated,
  }: ServerContext,
) {
  api.post<{
    Body: {
      agent: Agent;
      cwd: string;
      text: string;
      requestId: string;
      images?: ReplyImage[];
      settings?: ReplySettings;
      mentions?: SessionMention[];
      pierMcp?: PierMcpAccess;
      maxPermissionMode?: string;
      visibility?: SessionVisibility;
      ephemeral?: boolean;
      delegatedOwnerId?: string;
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
            images: replyImageSchema,
            settings: replySettingsSchema,
            mentions: sessionMentionsSchema,
            pierMcp: { type: 'string', enum: [...pierMcpAccessModes] },
            maxPermissionMode: { type: 'string', minLength: 1, maxLength: 64, pattern: '\\S' },
            visibility: { type: 'string', enum: [...sessionVisibilities] },
            ephemeral: { type: 'boolean' },
            delegatedOwnerId: { type: 'string', minLength: 1, maxLength: 256, pattern: '\\S' },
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
        ...rest
      } = req.body as typeof req.body & {
        pluginData?: Record<string, unknown>;
      };
      const trimmedMaxMode = maxPermissionMode?.trim() || undefined;
      let effectiveMaxMode = trimmedMaxMode;
      let effectiveSettings = rest.settings;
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
        if (!rest.settings?.permissionMode) {
          effectiveSettings = { ...rest.settings, permissionMode: resolvedCeiling };
        } else if (
          availableModes.length > 0 &&
          !availableModes.some((mode) => mode.id === rest.settings!.permissionMode) &&
          isReadOnlyPermissionMode(rest.settings.permissionMode)
        ) {
          effectiveSettings = { ...rest.settings, permissionMode: resolvedCeiling };
        }
      }
      const resolveLocalMentions = async (receiverHasMcp: boolean) =>
        mentions?.length
          ? await resolveAndFormatMentions({
              text: rest.text,
              mentions,
              receiverDeviceId: undefined,
              receiverHasMcp,
              service,
              directory,
            })
          : undefined;
      const resolved = await resolveLocalMentions(!!rest.pierMcp);
      const withMentions = resolved ? resolved.text : rest.text;
      const contributedText = await applyCreatePromptContributors(
        withMentions,
        rest.pierMcp,
        pluginData,
        req,
      );
      const restricted = localCreation(
        req,
        {
          ...rest,
          ...(effectiveSettings && { settings: effectiveSettings }),
          text: contributedText,
        },
        pluginData,
      );
      let finalText = restricted?.text ?? contributedText;
      if (restricted?.restrictedPluginId && mentions?.length && rest.pierMcp) {
        const suffix = restricted.text.slice(contributedText.length);
        const resolvedRestricted = await resolveLocalMentions(false);
        const restrictedContributed = await applyCreatePromptContributors(
          resolvedRestricted ? resolvedRestricted.text : rest.text,
          rest.pierMcp,
          pluginData,
          req,
        );
        finalText = restrictedContributed + suffix;
      }
      const receipt = await createNativeSession(
        service,
        journal,
        events,
        {
          ...rest,
          ...(effectiveSettings && { settings: effectiveSettings }),
          ...restricted,
          text: finalText,
        },
        undefined,
        providerStore,
      );
      if (receipt.sessionId) {
        if (effectiveMaxMode) {
          await journal.lockSessionPermissionMode(receipt.sessionId, effectiveMaxMode);
        }
        if (visibility !== undefined || ephemeral !== undefined || delegatedOwnerId !== undefined) {
          await journal.setSessionIsolation(receipt.sessionId, {
            ...(visibility !== undefined && { visibility }),
            ...(ephemeral !== undefined && { ephemeral }),
            ...(delegatedOwnerId !== undefined && {
              delegatedOwnerId: delegatedOwnerId.trim(),
            }),
          });
        }
        await notifySessionCreated({
          sessionId: receipt.sessionId,
          agent: rest.agent,
          cwd: rest.cwd,
          requestId: rest.requestId,
          pierMcp: restricted?.pierMcp ?? rest.pierMcp,
          pluginData,
        });
      }
      return receipt;
    },
  );
}
