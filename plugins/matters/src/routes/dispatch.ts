import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  PierError,
  agentIdPattern,
  pierMcpAccessModes,
  resolveInheritedPermissionMode,
  type Agent,
  type PermissionMode,
  type PierMcpAccess,
  type ReplySettings,
} from '@ai-pier/core';
import {
  matterLimits,
  matterSessionRoles,
  type MatterDefaultPermissionMode,
  type MatterDelegation,
} from '../model.ts';
import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import type { MatterRouteContext } from './context.ts';
import { uuidParam, sessionIdParam } from './schemas.ts';

type SupervisorConfiguration = Awaited<
  ReturnType<PierPluginServerHost['readSessionConfiguration']>
>;
// Provider profiles belong to one device and runtime. Effort belongs to a model.
// Permission mode maps symmetrically across runtimes & devices without silent escalation.
export function dispatchTarget(
  input: { agent?: Agent; cwd?: string; deviceId?: string; settings?: ReplySettings },
  lead?: SupervisorConfiguration,
  options?: {
    targetPermissionModes?: readonly PermissionMode[];
    policyDefaultPermissionMode?: MatterDefaultPermissionMode;
  },
) {
  const agent = input.agent ?? lead?.session.agent;
  const cwd = input.cwd ?? lead?.session.cwd;
  const deviceId = input.deviceId ?? lead?.session.device?.id;
  if (!agent) throw new PierError('invalid_request', '无法从主控继承运行时，请指定 agent。', 400);
  if (!cwd) throw new PierError('invalid_request', '无法从主控继承目录，请指定 cwd。', 400);
  const settings: ReplySettings = {};
  const sameDeviceAndRuntime = Boolean(
    lead && agent === lead.session.agent && deviceId === lead.session.device?.id,
  );
  if (sameDeviceAndRuntime && lead) {
    const current = lead.replySelection;
    const provider = lead.provider ?? lead.session.provider ?? current?.provider;
    if (provider) settings.provider = provider;
    if (!input.settings?.provider || input.settings.provider === (provider ?? 'native')) {
      if (current?.model) settings.model = current.model;
      if (current?.effort && (!input.settings?.model || input.settings.model === current.model))
        settings.effort = current.effort;
    }
  }
  if (!input.settings?.permissionMode) {
    const sourcePermissionMode =
      lead?.replySelection?.permissionMode ?? options?.policyDefaultPermissionMode;
    if (options?.targetPermissionModes !== undefined) {
      const inherited = resolveInheritedPermissionMode(
        sourcePermissionMode,
        options.targetPermissionModes,
      );
      if (inherited) settings.permissionMode = inherited;
    } else if (sameDeviceAndRuntime && lead?.replySelection?.permissionMode) {
      settings.permissionMode = lead.replySelection.permissionMode;
    }
  }
  Object.assign(settings, input.settings);
  return { agent, cwd, deviceId, ...(Object.keys(settings).length && { settings }) };
}

export function registerDispatchRoute(
  api: FastifyInstance,
  {
    host,
    store,
    assertMatterAccess,
    assertNoMatterGrant,
    permissionModesForInheritance,
    resolvePierMcp,
  }: MatterRouteContext,
) {
  api.post<{
    Body: {
      matterId: string;
      supervisorSessionId?: string;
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
      let effectiveSupervisorId = delegate ? supervisorSessionId : undefined;
      if (delegate && !effectiveSupervisorId) {
        const coordinators = (await store.listBindings(matterId)).filter(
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
      const targetAgent = req.body.agent ?? lead?.session.agent;
      const targetDeviceId = req.body.deviceId ?? lead?.session.device?.id;
      let targetPermissionModes: readonly PermissionMode[] | undefined;
      if (
        targetAgent &&
        !req.body.settings?.permissionMode &&
        (lead?.replySelection?.permissionMode || matter.policy.defaultPermissionMode)
      ) {
        targetPermissionModes = await permissionModesForInheritance(targetAgent, targetDeviceId);
      }
      const target = dispatchTarget(req.body, lead, {
        targetPermissionModes,
        policyDefaultPermissionMode: matter.policy.defaultPermissionMode,
      });
      const effectivePierMcp = await resolvePierMcp(pierMcp, target.agent, target.deviceId);
      const receipt = await host.createSession({
        ...target,
        text,
        requestId,
        request: req,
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
