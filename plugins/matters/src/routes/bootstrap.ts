import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  PierError,
  agentIdPattern,
  pierMcpAccessModes,
  providerIdPattern,
  resolveInheritedPermissionMode,
  type Agent,
  type PierMcpAccess,
  type ReplySettings,
} from '@ai-pier/core';
import {
  matterLimits,
  matterMemoryKeyPattern,
  type BootstrapMatterInput,
  type BootstrapMatterResult,
  type MatterMemoryEntry,
  type UpsertMatterMemoryInput,
} from '../model.ts';
import { buildCoordinatorColdStartPrompt, coldStartLocales } from '../cold-start.ts';
import { emitMemoryUpserted } from '../events.ts';
import type { MatterRouteContext } from './context.ts';
import { sessionIdParam, createMatterProperties } from './schemas.ts';

export function registerBootstrapRoute(
  api: FastifyInstance,
  {
    host,
    store,
    assertMatterAccess,
    assertNoMatterGrant,
    resolveCreationOwner,
    permissionModesForInheritance,
    resolvePierMcp,
  }: MatterRouteContext,
) {
  api.post<{ Body: BootstrapMatterInput }>(
    '/matters/bootstrap',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['title'],
          properties: {
            ...createMatterProperties,
            coordinatorSessionId: sessionIdParam,
            prompt: { type: 'string', maxLength: 64_000 },
            launchCoordinator: { type: 'boolean' },
            locale: { type: 'string', enum: [...coldStartLocales] },
            agent: { type: 'string', pattern: agentIdPattern.source },
            cwd: { type: 'string', minLength: 1, maxLength: 4096 },
            deviceId: { type: 'string', minLength: 1, maxLength: 128 },
            permissionMode: { type: 'string', minLength: 1, maxLength: 64 },
            provider: { type: 'string', pattern: providerIdPattern.source },
            model: { type: 'string', minLength: 1, maxLength: 128 },
            effort: { type: 'string', minLength: 1, maxLength: 32 },
            settings: {
              type: 'object',
              additionalProperties: false,
              properties: {
                model: { type: 'string', minLength: 1, maxLength: 128 },
                effort: { type: 'string', minLength: 1, maxLength: 32 },
                permissionMode: { type: 'string', minLength: 1, maxLength: 64 },
                provider: { type: 'string', pattern: providerIdPattern.source },
              },
            },
            pierMcp: { type: 'string', enum: [...pierMcpAccessModes] },
            requestId: { type: 'string', format: 'uuid' },
            initialMemory: {
              type: 'object',
              additionalProperties: false,
              required: ['content'],
              properties: {
                key: { type: 'string', pattern: matterMemoryKeyPattern.source },
                title: {
                  type: 'string',
                  minLength: 1,
                  maxLength: matterLimits.memoryTitleChars,
                },
                content: {
                  type: 'string',
                  minLength: 1,
                  maxLength: matterLimits.memoryContentChars,
                },
                updatedBy: { type: 'string', maxLength: 200 },
              },
            },
          },
        },
      },
    },
    async (req): Promise<BootstrapMatterResult> => {
      assertNoMatterGrant(req);
      const {
        title,
        parentId,
        summary,
        scopeKey,
        policy,
        coordinatorSessionId: rawCoordinatorSessionId,
        prompt: rawPrompt,
        launchCoordinator,
        locale,
        agent: rawAgent,
        cwd: rawCwd,
        deviceId,
        permissionMode,
        provider,
        model,
        effort,
        settings: rawSettings,
        pierMcp,
        requestId = randomUUID(),
        initialMemory,
      } = req.body;
      if (!title.trim()) {
        throw new PierError('invalid_request', '事项标题不能为空。', 400);
      }
      const hasCoordinatorSession = rawCoordinatorSessionId !== undefined;
      const hasRawPrompt = rawPrompt !== undefined;
      const trimmedPrompt = rawPrompt?.trim();
      const hasPrompt = Boolean(trimmedPrompt);
      const wantsColdStart = launchCoordinator === true && !hasPrompt;
      const wantsLaunch = hasPrompt || wantsColdStart;
      if (hasCoordinatorSession && (hasRawPrompt || launchCoordinator === true)) {
        throw new PierError(
          'invalid_request',
          '不能同时指定 coordinatorSessionId 与启动新主控（prompt / launchCoordinator）；请二选一：原地升格已有会话或启动新主控会话。',
          400,
        );
      }
      const coordinatorId = rawCoordinatorSessionId?.trim();
      if (hasCoordinatorSession && !coordinatorId) {
        throw new PierError('invalid_request', '主控会话 ID 不能为空。', 400);
      }
      if (hasRawPrompt && !hasPrompt && !launchCoordinator) {
        throw new PierError('invalid_request', '首条目标（prompt）不能为空。', 400);
      }
      const hasLaunchOptions = Boolean(
        rawAgent !== undefined ||
        rawCwd !== undefined ||
        deviceId !== undefined ||
        permissionMode !== undefined ||
        provider !== undefined ||
        model !== undefined ||
        effort !== undefined ||
        rawSettings !== undefined ||
        pierMcp !== undefined,
      );
      if (!wantsLaunch && hasLaunchOptions) {
        throw new PierError(
          'invalid_request',
          '仅在提供 prompt 或开启 launchCoordinator 启动新主控会话时可指定 agent、cwd、deviceId、permissionMode、provider、settings 或 pierMcp。',
          400,
        );
      }

      const { principal, ownerId } = await resolveCreationOwner(req, req.body);
      let normalizedMemory: UpsertMatterMemoryInput | undefined;
      if (initialMemory !== undefined) {
        const key = (initialMemory.key ?? 'context').trim().toLowerCase();
        if (!matterMemoryKeyPattern.test(key)) {
          throw new PierError(
            'invalid_request',
            '记忆键仅支持小写字母、数字、点、横线或下划线（1-64 字符）。',
            400,
          );
        }
        const content = initialMemory.content.trim();
        if (!content) {
          throw new PierError('invalid_request', '初始共享记忆内容不能为空。', 400);
        }
        if (content.length > matterLimits.memoryContentChars) {
          throw new PierError(
            'invalid_request',
            `记忆内容长度不能超过 ${matterLimits.memoryContentChars} 字。`,
            400,
          );
        }
        const memTitle = (
          initialMemory.title ?? (key === 'context' ? '事项背景与目标' : key)
        ).trim();
        if (!memTitle) {
          throw new PierError('invalid_request', '记忆标题不能为空。', 400);
        }
        if (memTitle.length > matterLimits.memoryTitleChars) {
          throw new PierError(
            'invalid_request',
            `记忆标题长度不能超过 ${matterLimits.memoryTitleChars} 字。`,
            400,
          );
        }
        normalizedMemory = {
          key,
          title: memTitle,
          content,
          updatedBy:
            initialMemory.updatedBy?.trim() || coordinatorId || principal?.id || 'bootstrap',
        };
      }

      if (coordinatorId) {
        if (principal?.role === 'user') {
          const allowed = await host.authorizeSession(req, 'reply', coordinatorId);
          if (!allowed) {
            throw new PierError('session_access_denied', '无权操作该主控会话。', 403);
          }
        }
        const liveSessions = (await host.listSessions()).sessions;
        if (!liveSessions.some((s) => s.id === coordinatorId)) {
          throw new PierError(
            'session_not_found',
            '未找到指定的主控会话，请确认会话 ID 是否正确。',
            404,
          );
        }
        const existingBinding = await store.getBinding(coordinatorId);
        if (existingBinding) {
          const previousMatter = await store.getMatter(existingBinding.matterId);
          if (previousMatter) await assertMatterAccess(req, 'write', previousMatter);
        }
      }

      let launchTarget:
        | {
            agent: Agent;
            cwd: string;
            deviceId?: string;
            settings?: ReplySettings;
            pierMcp?: PierMcpAccess;
          }
        | undefined;
      if (wantsLaunch) {
        const cwd = rawCwd?.trim();
        if (!cwd) {
          throw new PierError('invalid_request', '启动新主控会话时请指定工作目录 cwd。', 400);
        }
        let targetAgent = rawAgent;
        if (!targetAgent && !deviceId) {
          const uniqueAgents = [...new Set(host.listRuntimeRoots().map((r) => r.agent))];
          targetAgent = uniqueAgents[0];
          if (!targetAgent) {
            const visible =
              principal?.role === 'user'
                ? (await host.listSessionsForRequest(req)).sessions
                : (await host.listSessions()).sessions;
            targetAgent = visible[0]?.agent;
          }
        }
        if (!targetAgent) {
          throw new PierError('invalid_request', '无法自动推断默认运行时，请指定 agent。', 400);
        }
        const mergedSettings: ReplySettings = {
          ...(rawSettings ?? {}),
          ...(provider !== undefined && { provider }),
          ...(model !== undefined && { model }),
          ...(effort !== undefined && { effort }),
          ...(permissionMode !== undefined && { permissionMode }),
        };
        if (!mergedSettings.permissionMode && policy?.defaultPermissionMode) {
          const targetPermissionModes = await permissionModesForInheritance(targetAgent, deviceId);
          const inherited = resolveInheritedPermissionMode(
            policy.defaultPermissionMode,
            targetPermissionModes,
          );
          if (inherited) mergedSettings.permissionMode = inherited;
        }
        const effectivePierMcp = await resolvePierMcp(pierMcp, targetAgent, deviceId);
        launchTarget = {
          agent: targetAgent,
          cwd,
          ...(deviceId && { deviceId }),
          ...(Object.keys(mergedSettings).length && { settings: mergedSettings }),
          ...(effectivePierMcp && { pierMcp: effectivePierMcp }),
        };
      }

      const matter = await store.createMatter({
        title,
        parentId,
        summary,
        ownerId,
        scopeKey,
        policy,
      });
      let memory: MatterMemoryEntry | undefined;
      try {
        if (normalizedMemory) {
          memory = await store.upsertMemory(matter.id, normalizedMemory);
          emitMemoryUpserted(host, matter);
        }
        if (coordinatorId) {
          const binding = await store.assignSession(matter.id, {
            sessionId: coordinatorId,
            role: 'coordinator',
            contextMode: 'collaborate',
          });
          host.notifyWorkspaceChange();
          return {
            matter: await store.requireMatter(matter.id),
            coordinatorSessionId: binding.sessionId,
            binding,
            ...(memory && { memory }),
          };
        }
        if (wantsLaunch && launchTarget) {
          const effectivePrompt = trimmedPrompt
            ? trimmedPrompt
            : buildCoordinatorColdStartPrompt({
                title,
                summary,
                cwd: launchTarget.cwd,
                locale,
              });
          const receipt = await host.createSession({
            agent: launchTarget.agent,
            cwd: launchTarget.cwd,
            ...(launchTarget.deviceId && { deviceId: launchTarget.deviceId }),
            text: effectivePrompt,
            requestId,
            request: req,
            ...(launchTarget.pierMcp && { pierMcp: launchTarget.pierMcp }),
            ...(launchTarget.settings && { settings: launchTarget.settings }),
            pluginData: {
              matters: {
                matterId: matter.id,
                role: 'coordinator',
                contextMode: 'collaborate',
              },
            },
          });
          const createdSessionId = receipt.sessionId;
          const binding = createdSessionId
            ? ((await store.getBinding(createdSessionId)) ??
              (await store.assignSession(matter.id, {
                sessionId: createdSessionId,
                role: 'coordinator',
                contextMode: 'collaborate',
              })))
            : undefined;
          host.notifyWorkspaceChange();
          return {
            matter: await store.requireMatter(matter.id),
            ...(createdSessionId && { coordinatorSessionId: createdSessionId }),
            ...(binding && { binding }),
            ...(memory && { memory }),
            receipt,
          };
        }
        host.notifyWorkspaceChange();
        return {
          matter,
          ...(memory && { memory }),
        };
      } catch (error) {
        await store.deleteMatter(matter.id);
        throw error;
      }
    },
  );
}
