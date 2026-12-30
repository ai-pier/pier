import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  PierError,
  agentIdPattern,
  pierMcpAccessModes,
  providerIdPattern,
  type Agent,
  type PierMcpAccess,
  type ReplySettings,
} from '@ai-pier/core';
import {
  formatCompactCoordinatorHint,
  matterLimits,
  matterMemoryKeyPattern,
  worktreePolicies,
  type BootstrapMatterInput,
  type BootstrapMatterMemoryInput,
  type BootstrapMatterResult,
  type MatterMemoryEntry,
  type MatterPolicyInput,
  type UpsertMatterMemoryInput,
} from '../model.ts';
import { buildCoordinatorColdStartPrompt, coldStartLocales } from '../cold-start.ts';
import { prepareBootstrapWorktree } from '../bootstrap-worktree.ts';
import { assertSessionGroupable } from '../session-protection.ts';
import { emitMemoryUpserted } from '../events.ts';
import {
  localizeText,
  maxBootstrapInitialMemories,
  templateToInitialMemories,
  type MatterStarterTemplate,
} from '../starter-templates.ts';
import type { MatterRouteContext } from './context.ts';
import { sessionIdParam, createMatterProperties } from './schemas.ts';

function normalizeMemoryInput(
  raw: BootstrapMatterMemoryInput | UpsertMatterMemoryInput,
  fallbackUpdatedBy: string,
): UpsertMatterMemoryInput {
  const key = (raw.key ?? 'context').trim().toLowerCase();
  if (!matterMemoryKeyPattern.test(key)) {
    throw new PierError(
      'invalid_request',
      '记忆键仅支持小写字母、数字、点、横线或下划线（1-64 字符）。',
      400,
    );
  }
  const content = raw.content.trim();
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
  const memTitle = (raw.title ?? (key === 'context' ? '事项背景与目标' : key)).trim();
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
  return {
    key,
    title: memTitle,
    content,
    updatedBy: raw.updatedBy?.trim() || fallbackUpdatedBy,
  };
}

function resolveInitialMemories(opts: {
  template?: MatterStarterTemplate;
  locale?: BootstrapMatterInput['locale'];
  initialMemory?: BootstrapMatterMemoryInput;
  initialMemories?: readonly UpsertMatterMemoryInput[];
  fallbackUpdatedBy: string;
}): UpsertMatterMemoryInput[] {
  const { template, locale, initialMemory, initialMemories, fallbackUpdatedBy } = opts;
  if (initialMemories !== undefined) {
    if (initialMemories.length > maxBootstrapInitialMemories) {
      throw new PierError(
        'invalid_request',
        `初始共享记忆最多支持 ${maxBootstrapInitialMemories} 条。`,
        400,
      );
    }
    const seen = new Set<string>();
    const normalized: UpsertMatterMemoryInput[] = [];
    for (const entry of initialMemories) {
      const item = normalizeMemoryInput(entry, fallbackUpdatedBy);
      if (seen.has(item.key)) {
        throw new PierError('invalid_request', `初始共享记忆包含重复的键：${item.key}。`, 400);
      }
      seen.add(item.key);
      normalized.push(item);
    }
    if (initialMemory !== undefined) {
      const single = normalizeMemoryInput(initialMemory, fallbackUpdatedBy);
      const existingIdx = normalized.findIndex((item) => item.key === single.key);
      if (existingIdx >= 0) {
        normalized[existingIdx] = single;
      } else {
        if (normalized.length >= maxBootstrapInitialMemories) {
          throw new PierError(
            'invalid_request',
            `初始共享记忆最多支持 ${maxBootstrapInitialMemories} 条。`,
            400,
          );
        }
        normalized.push(single);
      }
    }
    return normalized;
  }

  const fromTemplate = template
    ? templateToInitialMemories(template, locale, fallbackUpdatedBy)
    : [];
  if (initialMemory === undefined) return fromTemplate;

  const single = normalizeMemoryInput(initialMemory, fallbackUpdatedBy);
  const existingIdx = fromTemplate.findIndex((item) => item.key === single.key);
  if (existingIdx >= 0) {
    fromTemplate[existingIdx] = single;
    return fromTemplate;
  }
  if (fromTemplate.length >= maxBootstrapInitialMemories) {
    throw new PierError(
      'invalid_request',
      `初始共享记忆最多支持 ${maxBootstrapInitialMemories} 条。`,
      400,
    );
  }
  return [...fromTemplate, single];
}

function mergeTemplatePolicy(
  template: MatterStarterTemplate | undefined,
  explicitPolicy: MatterPolicyInput | undefined,
): MatterPolicyInput | undefined {
  if (!template) return explicitPolicy;
  return {
    ...template.defaultPolicy,
    ...(explicitPolicy ?? {}),
  };
}

export function registerBootstrapRoute(
  api: FastifyInstance,
  {
    host,
    store,
    starterTemplates,
    assertMatterAccess,
    assertNoMatterGrant,
    buildCoordinatorPromotionInstruction,
    resolveCreationOwner,
    resolvePierMcp,
  }: MatterRouteContext,
  worktreeBase?: string,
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
            templateId: { type: 'string', minLength: 1, maxLength: 64 },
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
            worktree: { type: 'string', enum: [...worktreePolicies] },
            branch: { type: 'string', minLength: 1, maxLength: 120 },
            baseBranch: { type: 'string', minLength: 1, maxLength: 120 },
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
            initialMemories: {
              type: 'array',
              maxItems: maxBootstrapInitialMemories,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['key', 'title', 'content'],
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
    },
    async (req): Promise<BootstrapMatterResult> => {
      assertNoMatterGrant(req);
      const {
        title,
        parentId,
        summary,
        scopeKey,
        policy,
        contextPacks,
        templateId: rawTemplateId,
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
        requestId: explicitRequestId,
        worktree: requestedWorktree,
        branch: requestedBranch,
        baseBranch: requestedBaseBranch,
        initialMemory,
        initialMemories,
      } = req.body;
      const requestId = explicitRequestId ?? randomUUID();
      if (!title.trim()) {
        throw new PierError('invalid_request', '事项标题不能为空。', 400);
      }

      if (explicitRequestId && store.getBootstrapOperation) {
        const existingOp = await store.getBootstrapOperation(explicitRequestId);
        if (existingOp) {
          const existingMatter = await store.getMatter(existingOp.matterId);
          if (existingMatter) {
            await assertMatterAccess(req, 'read', existingMatter);
            const binding = existingOp.coordinatorSessionId
              ? await store.getBinding(existingOp.coordinatorSessionId, existingMatter.id)
              : undefined;
            const recorded = await host.readOperation(explicitRequestId);
            return {
              matter: existingMatter,
              ...(existingOp.coordinatorSessionId && {
                coordinatorSessionId: existingOp.coordinatorSessionId,
              }),
              ...(binding && { binding }),
              ...(recorded?.receipt && { receipt: recorded.receipt }),
              ...(existingOp.worktree && {
                worktree: existingOp.worktree,
                worktreeManaged: existingOp.worktree.managed === true,
              }),
            };
          }
        }
      }

      let template: MatterStarterTemplate | undefined;
      if (rawTemplateId !== undefined) {
        const normalizedId = rawTemplateId.trim();
        template = starterTemplates.find((item) => item.id === normalizedId);
        if (!template) {
          throw new PierError(
            'invalid_template',
            `未找到指定的事项起手模板：${normalizedId || rawTemplateId}。`,
            400,
          );
        }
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
      const fallbackUpdatedBy = coordinatorId || principal?.id || 'bootstrap';
      const normalizedMemories = resolveInitialMemories({
        template,
        locale,
        initialMemory,
        initialMemories,
        fallbackUpdatedBy,
      });

      if (coordinatorId) {
        await assertSessionGroupable(host, coordinatorId);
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
        // The matter policy tier is contributed through the generic permission
        // resolver during host.createSession and mapped to the target runtime.
        const effectivePierMcp = await resolvePierMcp(pierMcp, targetAgent, deviceId);
        launchTarget = {
          agent: targetAgent,
          cwd,
          ...(deviceId && { deviceId }),
          ...(Object.keys(mergedSettings).length && { settings: mergedSettings }),
          ...(effectivePierMcp && { pierMcp: effectivePierMcp }),
        };
      }

      const effectiveSummary =
        summary !== undefined
          ? summary
          : template
            ? localizeText(template.subtitle, locale)
            : undefined;
      const effectivePolicy = mergeTemplatePolicy(template, policy);
      const hintAddon = template ? localizeText(template.coordinatorHintAddon, locale) : undefined;

      const matter = await store.createMatter({
        title,
        parentId,
        summary: effectiveSummary,
        ownerId,
        scopeKey,
        policy: effectivePolicy,
        contextPacks,
      });
      await store.upsertBootstrapOperation?.({
        requestId,
        matterId: matter.id,
      });
      const writtenMemories: MatterMemoryEntry[] = [];
      try {
        if (normalizedMemories.length > 0) {
          for (const entry of normalizedMemories) {
            writtenMemories.push(await store.upsertMemory(matter.id, entry));
          }
          emitMemoryUpserted(host, matter);
        }
        const memoryFields =
          writtenMemories.length > 0
            ? { memory: writtenMemories[0], memories: writtenMemories }
            : {};
        if (coordinatorId) {
          const binding = await store.assignSession(matter.id, {
            sessionId: coordinatorId,
            role: 'coordinator',
            contextMode: 'collaborate',
            ...(hintAddon && { pendingHintAddon: hintAddon }),
          });
          const promotedMatter = await store.requireMatter(matter.id);
          const { instruction, markedIntroduced } = await buildCoordinatorPromotionInstruction(
            req,
            promotedMatter,
            binding.sessionId,
            { addon: hintAddon },
          );
          const latestBinding = markedIntroduced
            ? ((await store.getBinding(binding.sessionId)) ?? binding)
            : binding;
          host.notifyWorkspaceChange();
          return {
            matter: promotedMatter,
            ...(template && { templateId: template.id }),
            coordinatorSessionId: latestBinding.sessionId,
            binding: latestBinding,
            ...memoryFields,
            coordinatorHint: formatCompactCoordinatorHint(promotedMatter.title, hintAddon),
            ...(instruction && { instruction }),
          };
        }
        if (wantsLaunch && launchTarget) {
          let effectiveCwd = launchTarget.cwd;
          let worktreeInfo: import('../worktree.ts').WorktreeInfo | undefined;
          let worktreeManaged: boolean | undefined;
          if (requestedWorktree !== undefined) {
            const prepared = await prepareBootstrapWorktree({
              host,
              requestId,
              cwd: launchTarget.cwd,
              title,
              deviceId: launchTarget.deviceId,
              permissionMode: launchTarget.settings?.permissionMode,
              worktree: requestedWorktree,
              branch: requestedBranch,
              baseBranch: requestedBaseBranch,
              worktreeBase,
            });
            effectiveCwd = prepared.cwd;
            worktreeInfo = prepared.worktree;
            worktreeManaged = prepared.worktreeManaged;
            await store.upsertBootstrapOperation?.({
              requestId,
              matterId: matter.id,
              worktree: worktreeInfo,
            });
          }
          const effectivePrompt = trimmedPrompt
            ? trimmedPrompt
            : template
              ? localizeText(template.starterPrompt, locale)
              : buildCoordinatorColdStartPrompt({
                  title,
                  summary: effectiveSummary,
                  cwd: effectiveCwd,
                  locale,
                });
          const receipt = await host.createSession({
            agent: launchTarget.agent,
            cwd: effectiveCwd,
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
                ...(hintAddon && { coordinatorHintAddon: hintAddon }),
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
          await store.upsertBootstrapOperation?.({
            requestId,
            matterId: matter.id,
            ...(createdSessionId && { coordinatorSessionId: createdSessionId }),
            ...(worktreeInfo && { worktree: worktreeInfo }),
          });
          host.notifyWorkspaceChange();
          return {
            matter: await store.requireMatter(matter.id),
            ...(template && { templateId: template.id }),
            ...(createdSessionId && { coordinatorSessionId: createdSessionId }),
            ...(binding && { binding }),
            ...memoryFields,
            receipt,
            ...(worktreeInfo && { worktree: worktreeInfo }),
            ...(worktreeManaged !== undefined && { worktreeManaged }),
            ...(hintAddon && { coordinatorHint: hintAddon }),
          };
        }
        host.notifyWorkspaceChange();
        return {
          matter,
          ...(template && { templateId: template.id }),
          ...memoryFields,
        };
      } catch (error) {
        await store.deleteMatter(matter.id);
        throw error;
      }
    },
  );
}
