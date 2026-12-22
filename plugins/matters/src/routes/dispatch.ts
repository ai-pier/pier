import { fullReply } from '../callback-delivery.ts';
import type { DispatchPrompt } from '../prompts.ts';
import {
  cleanupWorktree,
  collectDiffFromCommit,
  collectGitBaseline,
  prepareWorktree,
} from '../worktree.ts';
import { needsConfirmation } from '../grouping.ts';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  PierError,
  agentIdPattern,
  pierMcpAccessModes,
  type Agent,
  isPermissionModeWithinCeiling,
  isReadOnlyPermissionMode,
  resolvePermissionModeForCeiling,
  type Receipt,
  type ReplySettings,
} from '@ai-pier/core';
import {
  dispatchModes,
  worktreePolicies,
  matterLimits,
  matterSessionRoles,
  type DispatchMatterInput,
  type DispatchFacts,
  type MatterDelegation,
} from '../model.ts';
import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import type { MatterRouteContext } from './context.ts';
import { uuidParam, sessionIdParam } from './schemas.ts';
import { assertNotDemotedCoordinator } from '../handover.ts';

type SupervisorConfiguration = Awaited<
  ReturnType<PierPluginServerHost['readSessionConfiguration']>
>;
// Provider profiles belong to one device and runtime. Effort belongs to a model.
// Permission mode is resolved by the daemon's shared creation chain from the
// supervisor session and the matter policy resolver; this helper only inherits
// runtime-independent routing and model settings.
export function dispatchTarget(
  input: { agent?: Agent; cwd?: string; deviceId?: string; settings?: ReplySettings },
  lead?: SupervisorConfiguration,
  review?: MatterDelegation,
) {
  const agent = input.agent ?? lead?.session.agent;
  const cwd = input.cwd ?? review?.cwd ?? lead?.session.cwd;
  const deviceId = input.deviceId ?? (review ? review.deviceId : lead?.session.device?.id);
  if (!agent) throw new PierError('invalid_request', '无法从主控继承运行时，请指定 agent。', 400);
  if (!cwd) throw new PierError('invalid_request', '无法从主控继承目录，请指定 cwd。', 400);
  const settings: ReplySettings = {};
  const sameDeviceAndRuntime = Boolean(
    lead && agent === lead.session.agent && deviceId === lead.session.device?.id,
  );
  if (sameDeviceAndRuntime && lead) {
    const current = lead.replySelection;
    const provider = lead.provider ?? lead.session.provider ?? current?.provider;
    if (provider && input.settings?.provider === undefined) settings.provider = provider;
    if (
      input.settings?.provider === undefined ||
      input.settings.provider === (provider ?? 'native')
    ) {
      if (current?.model) settings.model = current.model;
      if (current?.effort && (!input.settings?.model || input.settings.model === current.model))
        settings.effort = current.effort;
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
    resolvePierMcp,
    permissionModesForInheritance,
    matterPermissionMode,
    dispatchPrompts,
  }: MatterRouteContext,
  worktreeBase?: string,
) {
  api.post<{ Body: DispatchMatterInput }>(
    '/matters/dispatch',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['matterId', 'text', 'goal'],
          properties: {
            matterId: uuidParam,
            mode: { type: 'string', enum: [...dispatchModes] },
            targetDelegationId: uuidParam,
            worktree: { type: 'string', enum: [...worktreePolicies] },
            baseBranch: { type: 'string', minLength: 1, maxLength: 256 },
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
        mode = 'work',
        targetDelegationId,
        baseBranch,
        text,
        goal,
        acceptanceCriteria,
        childRole = 'member',
        pierMcp,
        maxAutoRounds,
        requestId = randomUUID(),
      } = req.body;
      const caller = host.getTrustedCallerSession?.(req) ?? host.getMcpCaller?.(req);
      async function checkConfirmation(id: string, creation = false) {
        if (
          needsConfirmation(creation ? await store.getIntake(id) : await store.getSessionIntake(id))
        )
          throw new PierError(
            'intake_confirmation_required',
            '当前会话正在等待用户确认重复任务或归组建议，请先停手等待用户确认后再派发子任务。',
            409,
          );
      }
      if (caller?.requestId) await checkConfirmation(caller.requestId, true);
      const candidateCallerIds = [
        ...new Set(
          [caller?.sessionId, callerSessionId, supervisorSessionId].filter((id): id is string =>
            Boolean(id),
          ),
        ),
      ];
      for (const id of candidateCallerIds) await checkConfirmation(id);
      const matter = await store.requireMatter(matterId);
      await assertMatterAccess(req, 'write', matter);
      if (!goal.trim() || !text.trim())
        throw new PierError('invalid_request', '任务目标和首条指令不能为空。', 400);
      const bindings = await store.listBindings(matterId);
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
      if (effectiveSupervisorId && !candidateCallerIds.includes(effectiveSupervisorId))
        await checkConfirmation(effectiveSupervisorId);
      const experimental = await store.getExperimentalSettings();
      const { agent: presetAgent, ...preset } =
        (experimental.enabled && experimental.dispatchProfiles[mode]) || {};
      const agent = req.body.agent ?? presetAgent;
      const overrides = req.body.settings;
      if (req.body.agent && presetAgent && req.body.agent !== presetAgent) {
        delete preset.provider;
        delete preset.model;
        delete preset.effort;
      } else if (overrides?.provider && overrides.provider !== preset.provider) {
        delete preset.model;
        delete preset.effort;
      } else if (overrides?.model && overrides.model !== preset.model) {
        delete preset.effort;
      }
      if (!effectiveSupervisorId && req.body.worktree === 'create')
        throw new PierError('invalid_request', '创建托管工作副本需要关联主控托管单。', 400);
      const worktreePolicy = !effectiveSupervisorId
        ? 'none'
        : (req.body.worktree ??
          (experimental.enabled && experimental.autoWorktreeEnabled ? 'auto' : 'none'));
      let review: MatterDelegation | undefined;
      if (targetDelegationId) {
        if (mode !== 'review')
          throw new PierError('invalid_request', '只有审查任务可关联待审托管单。');
        review = await store.getDelegation(targetDelegationId);
        if (
          !review ||
          review.matterId !== matterId ||
          review.supervisorSessionId !== effectiveSupervisorId ||
          review.status === 'cancelled' ||
          (review.dispatchMode !== 'work' && review.dispatchMode !== 'plan')
        )
          throw new PierError(
            'invalid_review_target',
            '请选择同事项同主控的未取消执行或方案托管单。',
            409,
          );
        if (!(await host.authorizeSession(req, 'read', review.childSessionId)))
          throw new PierError('session_access_denied', '无权读取待审会话。', 403);
      }
      let lead: SupervisorConfiguration | undefined;
      if (effectiveSupervisorId) {
        if (
          host.getRequestPrincipal(req)?.role === 'user' &&
          !(await host.authorizeSession(req, 'reply', effectiveSupervisorId))
        )
          throw new PierError('session_access_denied', '无权操作该主控会话。', 403);
        try {
          lead = await host.readSessionConfiguration(effectiveSupervisorId);
        } catch (error) {
          if (!agent && error instanceof PierError && error.status === 404)
            throw new PierError('invalid_request', '主控会话不存在，无法继承 agent。', 400);
          throw error;
        }
      }
      const target = dispatchTarget(
        { ...req.body, agent, settings: { ...preset, ...req.body.settings } },
        lead,
        review,
      );
      const remote =
        !!target.deviceId &&
        !(await host.listDevices()).some((d) => d.local && d.id === target.deviceId);
      if (!remote && host.getRequestPrincipal(req)?.role === 'user')
        throw new PierError('device_access_denied', '无权在汇总中心本机新建会话。', 403);
      const ceiling = lead?.replySelection?.permissionMode;
      const requested = target.settings?.permissionMode;
      if (
        mode === 'work' &&
        requested &&
        ceiling &&
        !isPermissionModeWithinCeiling(requested, ceiling)
      )
        throw new PierError('permission_ceiling_exceeded', '派发权限不得超过主控当前权限。', 409);
      const preferred =
        mode === 'work'
          ? (requested ?? ceiling ?? (await matterPermissionMode(matter)))
          : mode === 'plan'
            ? 'plan'
            : 'read-only';
      const readOnly = isReadOnlyPermissionMode(preferred);
      if (readOnly && preferred) {
        const modes = await permissionModesForInheritance(target.agent, target.deviceId);
        const permissionMode = resolvePermissionModeForCeiling(preferred, modes);
        if (
          !permissionMode ||
          !isReadOnlyPermissionMode(permissionMode) ||
          (ceiling && !isPermissionModeWithinCeiling(permissionMode, ceiling))
        )
          throw new PierError(
            'permission_mode_unavailable',
            '目标运行时不支持只读权限，无法派发只读审查或方案任务，请改派给支持只读模式的运行时。',
            409,
          );
        target.settings = { ...target.settings, permissionMode };
      }
      const mcp = await resolvePierMcp(
        readOnly ? undefined : pierMcp,
        target.agent,
        target.deviceId,
      );
      const effectivePierMcp = readOnly && mcp ? 'read' : mcp;
      const authorizeDirectory = host.authorizeDirectory?.bind(host);
      const prompt: DispatchPrompt = { experimental, mode, readOnly };
      if (review) {
        const context: NonNullable<DispatchPrompt['reviewTarget']> = { delegation: review };
        if (review.dispatchMode === 'plan') {
          const output = fullReply(await host.readSession(review.childSessionId, 1));
          context.output =
            output && output.length > 20_000
              ? output.slice(0, 19_990).replace(/[\uD800-\uDBFF]$/, '') + '\n（终稿已截断）'
              : output;
        } else if (!review.deviceId && review.cwd && review.worktreeBaseCommit) {
          context.diff = await collectDiffFromCommit(
            review.cwd,
            review.worktreeBaseCommit,
            authorizeDirectory,
          );
        }
        prompt.reviewTarget = context;
      }
      const operation = worktreePolicy !== 'none' && (await host.readOperation?.(requestId));
      const { cwd, worktree, created } = await prepareWorktree({
        requestId,
        hasOperation: !!operation,
        cwd: target.cwd,
        mode,
        worktree: worktreePolicy,
        baseBranch,
        worktreeBase,
        readOnly,
        remote,
        authorizeDirectory,
      });
      let receipt: Receipt;
      let collisionWarning: string | undefined;
      try {
        if (readOnly)
          prompt.gitBaseline = remote
            ? { status: 'remote', cwd }
            : await collectGitBaseline(cwd, authorizeDirectory);
        if (
          mode === 'work' &&
          !readOnly &&
          worktreePolicy === 'none' &&
          (await store.listDelegations({ onlyOpen: true })).some(
            (d) =>
              d.dispatchMode === 'work' &&
              d.cwd === cwd &&
              d.deviceId === (remote ? target.deviceId : undefined),
          )
        )
          collisionWarning = '同目录已有其他开放的执行任务，请协调修改范围或使用独立工作副本。';
        const dispatch: DispatchFacts = {
          dispatchMode: mode,
          targetDelegationId,
          worktreeManaged: worktree.managed,
          worktreePath: worktree.path,
          worktreeBranch: worktree.branch,
          worktreeRepoRoot: worktree.repoRoot,
          worktreeBaseBranch: worktree.baseBranch,
          worktreeBaseCommit: worktree.baseCommit,
        };
        const pluginData = {
          matters: {
            matterId,
            role: childRole,
            contextMode: 'collaborate',
            supervisorSessionId: effectiveSupervisorId,
            goal,
            acceptanceCriteria,
            maxAutoRounds,
            dispatch,
          },
        };
        dispatchPrompts.set(pluginData, prompt);
        receipt = await host.createSession({
          ...target,
          cwd,
          text,
          requestId,
          request: req,
          ...(effectiveSupervisorId && { supervisorSessionId: effectiveSupervisorId }),
          ...(effectivePierMcp && { pierMcp: effectivePierMcp }),
          pluginData,
        });
      } catch (error) {
        if (
          created &&
          !(
            error instanceof PierError &&
            ['delivery_unknown', 'plugin_binding_failed'].includes(error.code)
          )
        )
          await cleanupWorktree(worktree, { cancel: true });
        throw error;
      }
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
      return { receipt, delegation, worktree, collisionWarning };
    },
  );
}
