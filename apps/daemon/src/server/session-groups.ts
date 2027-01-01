import { detachGroupMember } from './group-promotion.ts';
import { projectVisibleSessionGroup } from '../session-groups/visibility.ts';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  PierError,
  agentIdPattern,
  normalizeReplySettings,
  providerIdPattern,
  sessionGroupIdPattern,
  type Detail,
  type ReplySettings,
  type SessionGroup,
} from '@ai-pier/core';
import { parseRemote } from '../device-hub.ts';
import { FederatedService } from '../federated-service.ts';
import { buildSwitchHandoffText, executeCrossRuntimeFork } from './fork-switch.ts';
import { resolveCrossRuntimeForkCwd } from './fork-settings.ts';
import type { ServerContext } from '../server.ts';

interface SpawnMemberOptions {
  agent: string;
  provider?: string;
  model?: string;
  effort?: string;
  cwd?: string;
  text?: string;
  requestId?: string;
}

interface CreateGroupBody {
  mode: 'link' | 'spawn';
  sourceSessionId: string;
  targetSessionId?: string;
  title?: string;
  activate?: boolean;
  reason?: string;
  spawn?: SpawnMemberOptions;
}

interface AddMemberBody {
  mode: 'link' | 'spawn';
  sessionId?: string;
  sourceSessionId?: string;
  activate?: boolean;
  reason?: string;
  spawn?: SpawnMemberOptions;
}

interface SwitchGroupBody {
  toSessionId: string;
  expectedActiveSessionId?: string;
  expectedRevision?: number;
  reason?: string;
  requestId?: string;
  injectHandoffContext?: boolean;
}

const spawnBodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['agent'],
  properties: {
    agent: { type: 'string', pattern: agentIdPattern.source, maxLength: 64 },
    provider: { type: 'string', pattern: providerIdPattern.source },
    model: { type: 'string', maxLength: 128, pattern: '\\S' },
    effort: { type: 'string', maxLength: 32, pattern: '\\S' },
    cwd: { type: 'string', minLength: 1, maxLength: 4096 },
    text: { type: 'string', maxLength: 32000 },
    requestId: { type: 'string', format: 'uuid' },
  },
};

const groupIdParams = {
  type: 'object',
  required: ['groupId'],
  properties: {
    groupId: { type: 'string', pattern: sessionGroupIdPattern.source, maxLength: 128 },
  },
};

const groupMemberParams = {
  type: 'object',
  required: ['groupId', 'sessionId'],
  properties: {
    groupId: { type: 'string', pattern: sessionGroupIdPattern.source, maxLength: 128 },
    sessionId: { type: 'string', minLength: 1, maxLength: 200 },
  },
};

export function registerSessionGroupRoutes(api: FastifyInstance, ctx: ServerContext) {
  const {
    service,
    hub,
    journal,
    events,
    observer,
    providerStore,
    routingService,
    sessionGroups,
    sendSystemCallbackMessage,
    sessionQueue,
    shareGrants,
    principals,
    checkPrincipalSession,
    authorizePrincipalSession,
    notifySessionCreated,
  } = ctx;

  function assertNotShareGrant(req: FastifyRequest) {
    if (shareGrants.has(req)) {
      throw new PierError('share_scope_denied', '单会话分享凭证无权操作逻辑会话组。', 403);
    }
  }

  async function projectGroupForRequest(
    req: FastifyRequest,
    group: SessionGroup,
  ): Promise<SessionGroup | undefined> {
    const principal = principals.get(req);
    if (!principal || principal.role === 'admin') return group;
    return projectVisibleSessionGroup(group, (sid) =>
      checkPrincipalSession(principal, 'read', sid, req),
    );
  }

  async function requireProjectedGroupForRequest(
    req: FastifyRequest,
    group: SessionGroup,
  ): Promise<SessionGroup> {
    const projected = await projectGroupForRequest(req, group);
    if (!projected) {
      throw new PierError('session_access_denied', '无权访问该逻辑会话组。', 403);
    }
    return projected;
  }

  async function authorizeSessionForAction(
    req: FastifyRequest,
    action: 'read' | 'reply' | 'manage',
    sessionId: string,
  ): Promise<void> {
    const principal = principals.get(req);
    if (principal?.role === 'user') {
      await authorizePrincipalSession(principal, action, sessionId, req);
    }
  }

  async function spawnMemberSession(
    req: FastifyRequest,
    sourceSessionId: string,
    spawn: SpawnMemberOptions,
  ): Promise<string> {
    const sourceDetail: Detail = await service.read(sourceSessionId, {
      recentTurns: 3,
      toolBodies: 'on-demand',
    });
    const targetAgent = spawn.agent.trim();
    const remoteRef = parseRemote(sourceSessionId);
    const isRemoteSource = service instanceof FederatedService && remoteRef !== undefined;
    const requestedCwd = spawn.cwd?.trim() || undefined;
    const targetRuntime = !isRemoteSource
      ? service.runtimeSources().find((rt) => rt.id === targetAgent && rt.canCreate)
      : undefined;
    const { cwd: effectiveCwd, alignedToBoundCwd } = resolveCrossRuntimeForkCwd({
      requestedCwd,
      sourceCwd: sourceDetail.session.cwd,
      boundCwd: targetRuntime?.boundCwd,
      isRemote: isRemoteSource,
      authorizeDirectory: !isRemoteSource ? (cwd) => service.authorizeDirectory(cwd) : undefined,
    });
    const rawSettings: ReplySettings | undefined = normalizeReplySettings({
      ...(spawn.provider ? { provider: spawn.provider } : {}),
      ...(spawn.model ? { model: spawn.model } : {}),
      ...(spawn.effort ? { effort: spawn.effort } : {}),
    });
    const parentLock = await journal.sessionPermissionLock(sourceSessionId);
    const rememberedPermission = await journal.sessionPermissionMode(sourceSessionId);
    const effectiveSettings: ReplySettings | undefined =
      rawSettings || rememberedPermission
        ? {
            ...rawSettings,
            ...(rememberedPermission && !rawSettings?.permissionMode
              ? { permissionMode: rememberedPermission }
              : {}),
          }
        : undefined;
    await routingService.assertDispatchRouteAllowed(req, {
      ...(isRemoteSource && remoteRef?.device ? { deviceId: remoteRef.device } : {}),
      agent: targetAgent,
      cwd: effectiveCwd,
      provider: effectiveSettings?.provider,
      model: effectiveSettings?.model,
      effort: effectiveSettings?.effort,
    });

    const receipt = await executeCrossRuntimeFork({
      ctx: {
        service,
        hub,
        journal,
        events,
        observer,
        notifySessionCreated,
        providerStore,
      },
      log: req.log,
      sourceId: sourceSessionId,
      sourceDetail,
      targetAgent,
      effectiveCwd,
      alignedToBoundCwd,
      text: spawn.text,
      images: undefined,
      effectiveSettings,
      explicitEffort: Boolean(spawn.effort),
      inheritedPierMcp: sourceDetail.session.pierMcp,
      permissionMode: effectiveSettings?.permissionMode,
      effectiveMaxPermissionMode: parentLock?.maxPermissionMode,
      isolation: undefined,
      requestId: spawn.requestId ?? randomUUID(),
      isRemoteSource,
      remoteDeviceId: remoteRef?.device,
    });
    if (!receipt.sessionId) {
      throw new PierError(
        'session_group_spawn_failed',
        '拉起新成员会话成功但未返回 sessionId。',
        502,
      );
    }
    if (!isRemoteSource) {
      observer.hintSession(receipt.sessionId);
      try {
        const spawnedDetail = await service.read(receipt.sessionId, {
          recentTurns: 1,
          toolBodies: 'on-demand',
        });
        const model =
          spawnedDetail.replySelection?.model ??
          spawnedDetail.lastReplyModel ??
          effectiveSettings?.model;
        await events.upsertCatalogSession({
          ...spawnedDetail.session,
          ...(model ? { model } : {}),
        });
      } catch {
        /* catalog will catch up via observer */
      }
    }
    return receipt.sessionId;
  }

  api.get('/session-groups', async (req) => {
    assertNotShareGrant(req);
    const all = await sessionGroups.list();
    const principal = principals.get(req);
    if (!principal || principal.role === 'admin') {
      return { groups: all };
    }
    const visible: SessionGroup[] = [];
    for (const group of all) {
      const projected = await projectGroupForRequest(req, group);
      if (projected) visible.push(projected);
    }
    return { groups: visible };
  });

  api.get<{ Params: { groupId: string } }>(
    '/session-groups/:groupId',
    { schema: { params: groupIdParams } },
    async (req) => {
      assertNotShareGrant(req);
      const group = await sessionGroups.getByGroupId(req.params.groupId);
      if (!group) {
        throw new PierError('session_group_not_found', '逻辑会话组不存在。', 404);
      }
      const projected = await projectGroupForRequest(req, group);
      if (!projected) {
        throw new PierError('session_access_denied', '无权访问该逻辑会话组。', 403);
      }
      return projected;
    },
  );

  api.post<{ Body: CreateGroupBody }>(
    '/session-groups',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['mode', 'sourceSessionId'],
          properties: {
            mode: { enum: ['link', 'spawn'] },
            sourceSessionId: { type: 'string', minLength: 1, maxLength: 200 },
            targetSessionId: { type: 'string', minLength: 1, maxLength: 200 },
            title: { type: 'string', maxLength: 160 },
            activate: { type: 'boolean' },
            reason: { type: 'string', maxLength: 240 },
            spawn: spawnBodySchema,
          },
        },
      },
    },
    async (req) => {
      assertNotShareGrant(req);
      const { mode, sourceSessionId, targetSessionId, title, activate, reason, spawn } = req.body;
      const sourceId = sourceSessionId.trim();
      await authorizeSessionForAction(req, 'reply', sourceId);
      const sourceGroup = await sessionGroups.getBySessionId(sourceId);
      if (sourceGroup && sourceGroup.activeSessionId !== sourceId) {
        await authorizeSessionForAction(req, 'reply', sourceGroup.activeSessionId);
      }

      let secondSessionId: string;
      let targetGroup: SessionGroup | undefined;
      if (mode === 'link') {
        if (!targetSessionId?.trim()) {
          throw new PierError('invalid_request', 'link 模式必须提供 targetSessionId。', 400);
        }
        secondSessionId = targetSessionId.trim();
        if (secondSessionId === sourceId) {
          throw new PierError('invalid_request', '不能将同一个会话重复加入逻辑会话组。', 400);
        }
        await authorizeSessionForAction(req, 'reply', secondSessionId);
        targetGroup = await sessionGroups.getBySessionId(secondSessionId);
        if (targetGroup && targetGroup.activeSessionId !== secondSessionId) {
          await authorizeSessionForAction(req, 'reply', targetGroup.activeSessionId);
        }
      } else {
        if (!spawn) {
          throw new PierError('invalid_request', 'spawn 模式必须提供 spawn 参数。', 400);
        }
        secondSessionId = await spawnMemberSession(req, sourceId, spawn);
        targetGroup = await sessionGroups.getBySessionId(secondSessionId);
      }

      if (targetGroup && targetGroup.groupId !== sourceGroup?.groupId) {
        throw new PierError(
          'session_group_member_conflict',
          '目标会话已归属其他逻辑会话组，单会话最多归属 1 个组。',
          409,
          undefined,
          { groupId: targetGroup.groupId, sessionId: secondSessionId },
        );
      }

      const group = await sessionGroups.createOrJoin({
        ...(sourceGroup
          ? {
              groupId: sourceGroup.groupId,
              expectedGroupId: sourceGroup.groupId,
              expectedRevision: sourceGroup.revision,
              expectedActiveSessionId: sourceGroup.activeSessionId,
            }
          : { expectNewGroup: true }),
        activeSessionId: sourceGroup ? sourceGroup.activeSessionId : sourceId,
        memberSessionIds: [sourceId, secondSessionId],
        ...(title !== undefined && { title }),
        ...(activate ? { activateSessionId: secondSessionId } : {}),
        ...(reason ? { reason } : {}),
        authRequest: req,
      });
      await events.notifyDirectoryChange();
      return {
        group: await requireProjectedGroupForRequest(req, group),
        addedSessionId: secondSessionId,
      };
    },
  );

  api.post<{ Params: { groupId: string }; Body: AddMemberBody }>(
    '/session-groups/:groupId/members',
    {
      schema: {
        params: groupIdParams,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['mode'],
          properties: {
            mode: { enum: ['link', 'spawn'] },
            sessionId: { type: 'string', minLength: 1, maxLength: 200 },
            sourceSessionId: { type: 'string', minLength: 1, maxLength: 200 },
            activate: { type: 'boolean' },
            reason: { type: 'string', maxLength: 240 },
            spawn: spawnBodySchema,
          },
        },
      },
    },
    async (req) => {
      assertNotShareGrant(req);
      const existing = await sessionGroups.getByGroupId(req.params.groupId);
      if (!existing) {
        throw new PierError('session_group_not_found', '逻辑会话组不存在。', 404);
      }
      await authorizeSessionForAction(req, 'reply', existing.activeSessionId);

      const { mode, sessionId, sourceSessionId, activate, reason, spawn } = req.body;
      let addedSessionId: string;
      if (mode === 'link') {
        if (!sessionId?.trim()) {
          throw new PierError('invalid_request', 'link 模式必须提供 sessionId。', 400);
        }
        addedSessionId = sessionId.trim();
        await authorizeSessionForAction(req, 'reply', addedSessionId);
        if (principals.get(req)?.role === 'user') {
          const addedGroup = await sessionGroups.getBySessionId(addedSessionId);
          if (addedGroup && addedGroup.activeSessionId !== addedSessionId) {
            await authorizeSessionForAction(req, 'reply', addedGroup.activeSessionId);
          }
        }
      } else {
        if (!spawn) {
          throw new PierError('invalid_request', 'spawn 模式必须提供 spawn 参数。', 400);
        }
        const anchorSessionId = sourceSessionId?.trim() || existing.activeSessionId;
        await authorizeSessionForAction(req, 'reply', anchorSessionId);
        addedSessionId = await spawnMemberSession(req, anchorSessionId, spawn);
      }

      const group = await sessionGroups.createOrJoin({
        groupId: existing.groupId,
        expectedGroupId: existing.groupId,
        expectedRevision: existing.revision,
        expectedActiveSessionId: existing.activeSessionId,
        activeSessionId: existing.activeSessionId,
        memberSessionIds: [existing.activeSessionId, addedSessionId],
        ...(activate ? { activateSessionId: addedSessionId } : {}),
        ...(reason ? { reason } : {}),
        authRequest: req,
      });
      await events.notifyDirectoryChange();
      return {
        group: await requireProjectedGroupForRequest(req, group),
        addedSessionId,
      };
    },
  );

  api.post<{ Params: { groupId: string }; Body: SwitchGroupBody }>(
    '/session-groups/:groupId/switch',
    {
      schema: {
        params: groupIdParams,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['toSessionId'],
          properties: {
            toSessionId: { type: 'string', minLength: 1, maxLength: 200 },
            expectedActiveSessionId: { type: 'string', minLength: 1, maxLength: 200 },
            expectedRevision: { type: 'integer', minimum: 1 },
            reason: { type: 'string', maxLength: 240 },
            requestId: { type: 'string', minLength: 1, maxLength: 128 },
            injectHandoffContext: { type: 'boolean' },
          },
        },
      },
    },
    async (req) => {
      assertNotShareGrant(req);
      const existing = await sessionGroups.getByGroupId(req.params.groupId);
      if (!existing) {
        throw new PierError('session_group_not_found', '逻辑会话组不存在。', 404);
      }
      await authorizeSessionForAction(req, 'reply', existing.activeSessionId);
      await authorizeSessionForAction(req, 'reply', req.body.toSessionId);

      if (
        (req.body.expectedRevision !== undefined &&
          req.body.expectedRevision !== existing.revision) ||
        (req.body.expectedActiveSessionId !== undefined &&
          req.body.expectedActiveSessionId !== existing.activeSessionId)
      ) {
        throw new PierError(
          'session_group_conflict',
          '逻辑会话组状态已变更，请刷新后重试。',
          409,
          undefined,
          {
            groupId: existing.groupId,
            activeSessionId: existing.activeSessionId,
            revision: existing.revision,
          },
        );
      }

      const previousActiveId = existing.activeSessionId;
      const group = await sessionGroups.switchActive(req.params.groupId, req.body.toSessionId, {
        expectedActiveSessionId: existing.activeSessionId,
        expectedRevision: existing.revision,
        ...(req.body.reason !== undefined && { reason: req.body.reason }),
        ...(req.body.requestId !== undefined && { requestId: req.body.requestId }),
        authRequest: req,
      });

      let handoffContextDelivered = false;
      if (req.body.injectHandoffContext && previousActiveId !== group.activeSessionId) {
        try {
          const sourceDetail = await service.read(previousActiveId, {
            recentTurns: 2,
            toolBodies: 'on-demand',
          });
          const handoffText = buildSwitchHandoffText(
            sourceDetail,
            '你已被切换为该逻辑会话组当前唯一活跃会话，请承接上下文继续处理后续指令。',
          );
          await sendSystemCallbackMessage(group.activeSessionId, handoffText, randomUUID(), {
            queueIfBusy: true,
            sessionQueue,
            sender: { kind: 'system', label: 'Session Group' },
          });
          handoffContextDelivered = true;
        } catch (error) {
          req.log.warn(
            {
              groupId: group.groupId,
              fromSessionId: previousActiveId,
              toSessionId: group.activeSessionId,
              error: error instanceof Error ? error.message : String(error),
            },
            'pier.session_groups.handoff_context_delivery_skipped',
          );
        }
      }

      await events.notifyDirectoryChange();
      return {
        group: await requireProjectedGroupForRequest(req, group),
        fromSessionId: previousActiveId,
        handoffContextDelivered,
      };
    },
  );

  api.delete<{
    Params: { groupId: string; sessionId: string };
    Querystring: {
      expectedRevision?: string;
      promoteSessionId?: string;
      strictPromote?: string;
      reason?: string;
    };
  }>(
    '/session-groups/:groupId/members/:sessionId',
    {
      schema: {
        params: groupMemberParams,
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            expectedRevision: { type: 'string', pattern: '^[1-9][0-9]{0,14}$' },
            promoteSessionId: { type: 'string', minLength: 1, maxLength: 200 },
            strictPromote: { enum: ['true', 'false', '1', '0'] },
            reason: { type: 'string', maxLength: 240 },
          },
        },
      },
    },
    async (req) => {
      assertNotShareGrant(req);
      const existing = await sessionGroups.getByGroupId(req.params.groupId);
      if (!existing) {
        throw new PierError('session_group_not_found', '逻辑会话组不存在。', 404);
      }
      await authorizeSessionForAction(req, 'reply', existing.activeSessionId);
      await authorizeSessionForAction(req, 'reply', req.params.sessionId);

      const result = await detachGroupMember(ctx, req, existing, req.params.sessionId, {
        ...req.query,
        expectedRevision: req.query.expectedRevision
          ? Number(req.query.expectedRevision)
          : undefined,
        strictPromote: req.query.strictPromote === 'true' || req.query.strictPromote === '1',
      });
      await events.notifyDirectoryChange();
      if (!result.group) return result;
      const projected = await requireProjectedGroupForRequest(req, result.group);
      return { ...result, group: projected };
    },
  );
}
