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
import type { RoutingDecision } from '@ai-pier/core/routing';
import { matterLimits, matterSessionRoles, type MatterDelegation } from '../model.ts';
import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import type { MatterRouteContext } from './context.ts';
import { uuidParam, sessionIdParam } from './schemas.ts';
import { assertNotDemotedCoordinator } from '../handover.ts';

type SupervisorConfiguration = Awaited<
  ReturnType<PierPluginServerHost['readSessionConfiguration']>
>;

const nonInheritableEfforts = new Set(['xhigh', 'max', 'ultra', 'persistent']);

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

  const settings: ReplySettings = {};
  if (hasRouted && routed?.settings) {
    if (routed.settings.provider) settings.provider = routed.settings.provider;
    if (routed.settings.model) settings.model = routed.settings.model;
    if (routed.settings.effort) settings.effort = routed.settings.effort;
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
        if (current?.effort && !explicit.model && !nonInheritableEfforts.has(current.effort)) {
          settings.effort = current.effort;
        }
      }
    }
  }
  Object.assign(settings, explicit);
  return { agent, cwd, deviceId, ...(Object.keys(settings).length && { settings }) };
}

export function registerDispatchRoute(
  api: FastifyInstance,
  { host, store, assertMatterAccess, assertNoMatterGrant, resolvePierMcp }: MatterRouteContext,
) {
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
        pierMcp,
        maxAutoRounds,
        requestId = randomUUID(),
      } = req.body;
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
      const leadProvider = lead
        ? (lead.provider ?? lead.session.provider ?? lead.replySelection?.provider)
        : undefined;
      const sameDeviceHint = Boolean(
        lead && (!targetDeviceId || targetDeviceId === lead.session.device?.id),
      );
      const inheritedHint =
        sameDeviceHint && lead
          ? {
              agent: lead.session.agent,
              ...(leadProvider && { provider: leadProvider }),
              ...(lead.replySelection?.model && { model: lead.replySelection.model }),
            }
          : undefined;

      let routed: RoutingDecision | undefined;
      if (host.resolveRoute) {
        const decision = await host.resolveRoute(req, {
          operation: 'create',
          role: 'work',
          explicit: explicitSelection,
          ...(inheritedHint && { inherited: inheritedHint }),
          target: {
            ...(targetDeviceId && { deviceId: targetDeviceId }),
            ...(targetCwd && { cwd: targetCwd }),
          },
          scope: 'matter',
          scopeId: matterId,
          ancestorScopeIds,
        });
        if (decision.status === 'recommended') {
          routed = decision;
        } else if (decision.status === 'needs_observation') {
          throw new PierError(
            'needs_observation',
            decision.observationHint ?? '配额状态未验证或已过期，请刷新配额后再派发。',
            409,
          );
        } else if (
          decision.status === 'blocked' &&
          decision.reasons[0] !== 'no_available_channel'
        ) {
          const code = decision.reasons[0] ?? 'route_blocked';
          const status = code === 'route_forbidden' ? 403 : 409;
          throw new PierError(code, decision.blockedReason ?? '路由约束阻塞派发。', status);
        }
      }

      const target = dispatchTarget(req.body, lead, routed);
      await host.assertDispatchRouteAllowed?.(req, {
        role: 'work',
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
      const effectivePierMcp = await resolvePierMcp(pierMcp, target.agent, target.deviceId);
      const receipt = await host.createSession({
        ...target,
        text,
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
