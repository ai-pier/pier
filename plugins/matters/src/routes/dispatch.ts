import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  PierError,
  agentIdPattern,
  pierMcpAccessModes,
  type Agent,
  type PierMcpAccess,
  type ReplySettings,
} from '@ai-pier/core';
import {
  mergeRoutedReplySettings,
  nonInheritableSupervisorEfforts,
  resolveOrchestratedChildRoute,
  routingNeeds,
  routingRiskLevels,
  routingRolePattern,
  type RoutingBudget,
  type RoutingDecision,
  type RoutingNeed,
  type RoutingRiskLevel,
} from '@ai-pier/core/routing';
import { matterLimits, matterSessionRoles, type MatterDelegation } from '../model.ts';
import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import type { MatterRouteContext } from './context.ts';
import { uuidParam, sessionIdParam } from './schemas.ts';
import { assertNotDemotedCoordinator } from '../handover.ts';
import {
  dispatchContextRefsJsonSchema,
  maxDispatchedPromptChars,
  type DispatchContextRefs,
} from '../context-pack.ts';
import { applyDispatchContextPreamble } from './dispatch-context.ts';

type SupervisorConfiguration = Awaited<
  ReturnType<PierPluginServerHost['readSessionConfiguration']>
>;

// Provider profiles belong to one device and runtime. Effort belongs to a model.
// Permission mode is resolved by the daemon's shared creation chain from the
// supervisor session and the matter policy resolver; this helper only resolves
// runtime-independent routing and model settings without implicitly inheriting
// high-cost efforts (such as `xhigh`) from a supervisor session.
export function dispatchTarget(
  input: { agent?: Agent; cwd?: string; deviceId?: string; settings?: ReplySettings },
  lead?: SupervisorConfiguration,
  routed?: RoutingDecision,
) {
  const explicit = input.settings ?? {};
  const hasRouted = routed?.status === 'recommended' && Boolean(routed.agent);
  const agent = input.agent ?? (hasRouted ? routed!.agent : undefined) ?? lead?.session.agent;
  const cwd = input.cwd ?? lead?.session.cwd;
  const deviceId = input.deviceId ?? lead?.session.device?.id;
  if (!agent) throw new PierError('invalid_request', '无法从主控继承运行时，请指定 agent。', 400);
  if (!cwd) throw new PierError('invalid_request', '无法从主控继承目录，请指定 cwd。', 400);

  let settings: ReplySettings = {};
  if (hasRouted && routed?.settings) {
    settings = mergeRoutedReplySettings(explicit, routed);
  } else {
    const sameDeviceAndRuntime = Boolean(
      lead && agent === lead.session.agent && deviceId === lead.session.device?.id,
    );
    if (sameDeviceAndRuntime && lead) {
      const current = lead.replySelection;
      const provider = lead.provider ?? lead.session.provider ?? current?.provider;
      if (provider) settings.provider = provider;
      if (!explicit.provider || explicit.provider === (provider ?? 'native')) {
        if (current?.model) settings.model = current.model;
        if (
          current?.effort &&
          !explicit.model &&
          !nonInheritableSupervisorEfforts.has(current.effort)
        ) {
          settings.effort = current.effort;
        }
      }
    }
    Object.assign(settings, explicit);
  }
  return { agent, cwd, deviceId, ...(Object.keys(settings).length && { settings }) };
}

export function registerDispatchRoute(api: FastifyInstance, ctx: MatterRouteContext) {
  const { host, store, assertMatterAccess, assertNoMatterGrant, resolvePierMcp } = ctx;
  api.post<{
    Body: {
      matterId: string;
      supervisorSessionId?: string;
      callerSessionId?: string;
      delegate?: boolean;
      agent?: Agent;
      cwd?: string;
      text: string;
      goal: string;
      acceptanceCriteria?: string;
      childRole?: 'member' | 'coordinator';
      role?: string;
      risk?: RoutingRiskLevel;
      needs?: RoutingNeed[];
      budget?: RoutingBudget;
      useContextPack?: boolean;
      contextRefs?: DispatchContextRefs;
      deviceId?: string;
      settings?: ReplySettings;
      pierMcp?: PierMcpAccess;
      maxAutoRounds?: number;
      requestId?: string;
    };
  }>(
    '/matters/dispatch',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['matterId', 'text', 'goal'],
          properties: {
            matterId: uuidParam,
            supervisorSessionId: sessionIdParam,
            callerSessionId: sessionIdParam,
            delegate: { type: 'boolean' },
            agent: { type: 'string', pattern: agentIdPattern.source },
            cwd: { type: 'string', minLength: 1, maxLength: 4096 },
            text: { type: 'string', minLength: 1, maxLength: 64_000 },
            goal: { type: 'string', minLength: 1, maxLength: matterLimits.goalChars },
            acceptanceCriteria: {
              type: 'string',
              maxLength: matterLimits.acceptanceChars,
            },
            childRole: { type: 'string', enum: [...matterSessionRoles] },
            role: { type: 'string', pattern: routingRolePattern.source },
            risk: { type: 'string', enum: [...routingRiskLevels] },
            needs: {
              type: 'array',
              maxItems: 8,
              items: { type: 'string', enum: [...routingNeeds] },
            },
            budget: {
              type: 'object',
              additionalProperties: false,
              properties: {
                allowLongRun: { type: 'boolean' },
                weeklyReservePercent: { type: 'number', minimum: 0, maximum: 100 },
                requireFreshQuota: { type: 'boolean' },
              },
            },
            useContextPack: { type: 'boolean' },
            contextRefs: dispatchContextRefsJsonSchema,
            deviceId: { type: 'string', minLength: 1, maxLength: 128 },
            settings: {
              type: 'object',
              additionalProperties: false,
              properties: {
                model: { type: 'string', minLength: 1, maxLength: 128 },
                effort: { type: 'string', minLength: 1, maxLength: 32 },
                permissionMode: { type: 'string', minLength: 1, maxLength: 64 },
                provider: { type: 'string', minLength: 1, maxLength: 64 },
              },
            },
            pierMcp: { type: 'string', enum: [...pierMcpAccessModes] },
            maxAutoRounds: {
              type: 'integer',
              minimum: 0,
              maximum: matterLimits.maxAutoRounds,
            },
            requestId: { type: 'string', format: 'uuid' },
          },
        },
      },
    },
    async (req) => {
      assertNoMatterGrant(req);
      const {
        matterId,
        supervisorSessionId,
        callerSessionId,
        delegate = true,
        text,
        goal,
        acceptanceCriteria,
        childRole = 'member',
        role: routingRole,
        risk,
        needs,
        budget,
        useContextPack = true,
        contextRefs,
        pierMcp,
        maxAutoRounds,
        requestId = randomUUID(),
      } = req.body;
      const effectiveRole = routingRole ?? 'work';
      const normalizedNeeds = needs?.length ? [...new Set(needs)] : undefined;
      const matter = await store.requireMatter(matterId);
      await assertMatterAccess(req, 'write', matter);
      if (!goal.trim() || !text.trim())
        throw new PierError('invalid_request', '任务目标和首条指令不能为空。', 400);
      const bindings = await store.listBindings(matterId);
      const trustedCallerId = host.getTrustedCallerSession?.(req)?.sessionId;
      const candidateCallerIds = [trustedCallerId, callerSessionId, supervisorSessionId].filter(
        (id): id is string => Boolean(id),
      );
      if (candidateCallerIds.length > 0) {
        assertNotDemotedCoordinator(bindings, candidateCallerIds);
      }
      let effectiveSupervisorId = delegate ? supervisorSessionId : undefined;
      if (delegate && !effectiveSupervisorId) {
        const coordinators = bindings.filter(
          (b) => b.role === 'coordinator' && b.workState !== 'archived',
        );
        if (coordinators.length === 1) {
          effectiveSupervisorId = coordinators[0].sessionId;
        } else if (coordinators.length > 1) {
          throw new PierError(
            'ambiguous_supervisor',
            '当前事项存在多个主控会话，请显式传入 supervisorSessionId（CLI 用 --supervisor），或传 delegate=false / --no-delegate 跳过自动托管。',
            400,
          );
        }
      }
      let lead: SupervisorConfiguration | undefined;
      if (effectiveSupervisorId) {
        try {
          lead = await host.readSessionConfiguration(effectiveSupervisorId);
        } catch (error) {
          if (!req.body.agent && error instanceof PierError && error.status === 404)
            throw new PierError('invalid_request', '主控会话不存在，无法继承 agent。', 400);
          throw error;
        }
      }
      const targetDeviceId = req.body.deviceId ?? lead?.session.device?.id;
      const targetCwd = req.body.cwd ?? lead?.session.cwd;
      const ancestors = await store.ancestorChain(matterId);
      const ancestorScopeIds = [...ancestors].reverse().map((ancestor) => ancestor.id);

      // P0-3: Auto-selection runs ONLY for coordinator-delegated child creations
      // (`delegate === true` with an active supervisor). Non-delegated creations keep
      // explicit/manual parameters untouched while still enforcing hard `forbid` rules.
      let routed: RoutingDecision | undefined;
      if (delegate && effectiveSupervisorId && lead) {
        const explicitSettings = req.body.settings ?? {};
        const explicitSelection = {
          ...(req.body.agent && { agent: req.body.agent }),
          ...(explicitSettings.provider && { provider: explicitSettings.provider }),
          ...(explicitSettings.model && { model: explicitSettings.model }),
          ...(explicitSettings.effort && { effort: explicitSettings.effort }),
          ...(explicitSettings.permissionMode && {
            permissionMode: explicitSettings.permissionMode,
          }),
        };
        const leadProvider =
          lead.provider ?? lead.session.provider ?? lead.replySelection?.provider;
        const sameDeviceHint = !targetDeviceId || targetDeviceId === lead.session.device?.id;
        const inheritedHint = sameDeviceHint
          ? {
              agent: lead.session.agent,
              ...(leadProvider && { provider: leadProvider }),
              ...(lead.replySelection?.model && { model: lead.replySelection.model }),
            }
          : undefined;

        routed = await resolveOrchestratedChildRoute(host, req, {
          role: effectiveRole,
          ...(risk && { risk }),
          ...(normalizedNeeds && { needs: normalizedNeeds }),
          ...(budget && { budget }),
          explicit: explicitSelection,
          ...(inheritedHint && { inherited: inheritedHint }),
          deviceId: targetDeviceId,
          cwd: targetCwd,
          scope: 'matter',
          scopeId: matterId,
          ancestorScopeIds,
        });
      }

      const target = dispatchTarget(req.body, lead, routed);
      await host.assertDispatchRouteAllowed?.(req, {
        role: effectiveRole,
        deviceId: target.deviceId,
        cwd: target.cwd,
        agent: target.agent,
        provider: target.settings?.provider,
        model: target.settings?.model,
        effort: target.settings?.effort,
        scope: 'matter',
        scopeId: matterId,
        ancestorScopeIds,
      });
      const finalText = await applyDispatchContextPreamble(ctx, req, {
        matter,
        ancestors,
        role: effectiveRole,
        text,
        useContextPack,
        contextRefs,
      });
      if (finalText.length > maxDispatchedPromptChars) {
        throw new PierError(
          'invalid_request',
          `派发最终正文长度不能超过 ${maxDispatchedPromptChars} 字符。`,
          400,
        );
      }
      const effectivePierMcp = await resolvePierMcp(pierMcp, target.agent, target.deviceId);
      const receipt = await host.createSession({
        ...target,
        text: finalText,
        requestId,
        request: req,
        ...(effectiveSupervisorId && { supervisorSessionId: effectiveSupervisorId }),
        ...(effectivePierMcp && { pierMcp: effectivePierMcp }),
        pluginData: {
          matters: {
            matterId,
            role: childRole,
            contextMode: 'collaborate',
            ...(effectiveSupervisorId && { supervisorSessionId: effectiveSupervisorId }),
            goal,
            acceptanceCriteria,
            maxAutoRounds,
          },
        },
      });
      const childSessionId = receipt.sessionId;
      let delegation: MatterDelegation | undefined;
      if (childSessionId && effectiveSupervisorId) {
        delegation = (
          await store.listDelegations({
            supervisorSessionId: effectiveSupervisorId,
            childSessionId,
          })
        ).find((d) => d.matterId === matterId);
      }
      return { receipt, delegation };
    },
  );
}
