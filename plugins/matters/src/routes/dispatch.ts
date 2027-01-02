import { fullReply } from '../callback-delivery.ts';
import type { DispatchPrompt } from '../prompts.ts';
import {
  cleanupWorktree,
  collectDiffFromCommit,
  collectGitBaseline,
  normalizeWorktreeBranch,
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
  type Session,
  type PermissionMode,
  type PierMcpAccess,
  isPermissionModeWithinCeiling,
  isReadOnlyPermissionMode,
  permissionSemanticTier,
  resolveInheritedPermissionMode,
  resolvePermissionModeForCeiling,
  type Receipt,
  type ReplySettings,
} from '@ai-pier/core';
import {
  mergeRoutedReplySettings,
  nonInheritableSupervisorEfforts,
  resolveOrchestratedChildRoute,
  routingNeeds,
  routingRiskLevels,
  routingRolePattern,
  type RoutingDecision,
} from '@ai-pier/core/routing';
import {
  dispatchModes,
  isExecutionMode,
  worktreePolicies,
  matterLimits,
  matterSessionRoles,
  type DispatchMode,
  type DispatchMatterInput,
  type DispatchFacts,
  type MatterDelegation,
  type MatterSettings,
  type MatterSessionRole,
} from '../model.ts';
import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import type { MatterRouteContext } from './context.ts';
import { uuidParam, sessionIdParam } from './schemas.ts';
import { assertNotDemotedCoordinator } from '../handover.ts';
import { dispatchContextRefsJsonSchema, maxDispatchedPromptChars } from '../context-pack.ts';
import { doneWhenInputJsonSchema, normalizeDoneWhenInput } from '../done-when.ts';
import { clampDelegationStallTimeoutMs, stallWatchdogLimits } from '../stall-watchdog.ts';
import { applyDispatchContextPreamble } from './dispatch-context.ts';

type SupervisorConfiguration = Awaited<
  ReturnType<PierPluginServerHost['readSessionConfiguration']>
>;

export function resolveDispatchProfile(
  { dispatchProfiles: profiles }: MatterSettings,
  { agent, settings }: Pick<DispatchMatterInput, 'agent' | 'settings'>,
  role: MatterSessionRole,
  mode?: DispatchMode,
) {
  const coordinator = role === 'coordinator' ? profiles.coordinator : undefined;
  const { agent: presetAgent, ...preset } = coordinator ?? (mode && profiles[mode]) ?? {};
  if (agent && presetAgent && agent !== presetAgent) {
    return { agent, settings: { ...settings } };
  }
  if (settings?.provider && settings.provider !== preset.provider) {
    delete preset.model;
    delete preset.effort;
  } else if (settings?.model && settings.model !== preset.model) {
    delete preset.effort;
  }
  return { agent: agent ?? presetAgent, settings: { ...preset, ...settings } };
}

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
  // A review of a local checkout stays local even if its supervisor is remote.
  const deviceId = 'deviceId' in input ? input.deviceId : lead?.session.device?.id;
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

/**
 * Resolve the concrete permission mode for analysis tasks or execution with read-only permissions.
 *
 * On runtimes with `plan` but no native `read-only` sandbox, even read-only shell
 * commands can stall in `plan`. All analysis modes may inherit existing full access
 * there unless the caller narrows permissions or uses a read-only credential.
 * The task remains read-only for prompts, automatic worktrees and Pier MCP.
 */
export function resolveReadOnlyDispatchPermissionMode(input: {
  mode: DispatchMode;
  preferred: string;
  modes: readonly PermissionMode[];
  ceiling?: string;
  requested?: string;
  matterDefaultMode?: string;
  callerAccess?: PierMcpAccess;
}): string {
  const { mode, preferred, modes, ceiling, requested, matterDefaultMode, callerAccess } = input;
  const hasReadOnlySandbox = modes.some((entry) => entry.id === 'read-only');
  const hasPlanOnlyReadOnly = !hasReadOnlySandbox && modes.some((entry) => entry.id === 'plan');
  const inheritedAuthority = ceiling ?? matterDefaultMode;
  if (
    !isExecutionMode(mode) &&
    hasPlanOnlyReadOnly &&
    callerAccess !== 'read' &&
    (!requested || permissionSemanticTier(requested) === 'full') &&
    permissionSemanticTier(inheritedAuthority) === 'full'
  ) {
    const fullMode = resolveInheritedPermissionMode(inheritedAuthority, modes);
    if (fullMode && permissionSemanticTier(fullMode) === 'full') {
      return fullMode;
    }
  }
  const permissionMode = resolvePermissionModeForCeiling(preferred, modes);
  if (
    !permissionMode ||
    !isReadOnlyPermissionMode(permissionMode) ||
    (ceiling && !isPermissionModeWithinCeiling(permissionMode, ceiling))
  ) {
    throw new PierError(
      'permission_mode_unavailable',
      '目标运行时不支持只读权限，无法派发只读任务，请改派给支持只读模式的运行时。',
      409,
    );
  }
  return permissionMode;
}

export function registerDispatchRoute(
  api: FastifyInstance,
  ctx: MatterRouteContext,
  worktreeBase?: string,
) {
  const {
    host,
    store,
    assertMatterAccess,
    assertNoMatterGrant,
    resolvePierMcp,
    permissionModesForInheritance,
    matterPermissionMode,
    dispatchPrompts,
    pendingDispatches,
  } = ctx;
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
            branch: { type: 'string', minLength: 1, maxLength: 128 },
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
            doneWhen: doneWhenInputJsonSchema,
            stallTimeoutMs: {
              type: 'integer',
              minimum: 0,
              maximum: stallWatchdogLimits.maxTimeoutMs,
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
        mode = 'work',
        targetDelegationId,
        branch,
        baseBranch,
        text,
        goal,
        acceptanceCriteria,
        doneWhen,
        stallTimeoutMs,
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
      const trustedCaller = host.getTrustedCallerSession?.(req);
      const caller = trustedCaller ?? host.getMcpCaller?.(req);
      const matterSettings = await store.getSettings();
      const pilotEnabled = matterSettings.autoGroupEnabled;
      async function checkConfirmation(id: string, creation = false) {
        if (!pilotEnabled) return;
        const first = creation ? await store.getIntake(id) : undefined;
        const sessionId = creation ? first?.sessionId : id;
        const pending = sessionId ? await store.sessionIntakes(sessionId, true) : [first];
        const associated = sessionId && (await store.getBinding(sessionId, matterId));
        if (
          pending.some(
            (i) =>
              needsConfirmation(i) &&
              (!associated ||
                i?.targetMatterId === matterId ||
                i?.suggestion?.matterIds?.includes(matterId)),
          )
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
      if (pilotEnabled) {
        const ref = caller?.sessionId ?? caller?.requestId ?? callerSessionId;
        const owner = ref ? await store.getCoordinator(ref) : undefined;
        if (owner && !owner.optedOut) {
          const link = await store.getBinding(owner.sessionId, matterId);
          if (
            !link ||
            link.role !== 'coordinator' ||
            link.workState !== 'active' ||
            link.contextMode !== 'collaborate'
          )
            throw new PierError(
              'intake_required',
              '请先查询候选并确认当前需求所属事项，再派发任务。',
              409,
            );
          if (!candidateCallerIds.includes(owner.sessionId))
            await checkConfirmation(owner.sessionId);
        } else if (caller?.requestId) {
          const pending = await store.getIntake(caller.requestId);
          if (pending && !pending.sessionId)
            throw new PierError('intake_pending', '请等待会话创建回执。', 409);
        }
      }
      const execution = isExecutionMode(mode);
      const effectiveRole = routingRole ?? mode;
      const requiredNeeds = new Set(needs);
      if (mode === 'visual') requiredNeeds.add('images');
      const normalizedNeeds = requiredNeeds.size ? [...requiredNeeds] : undefined;
      const matter = await store.requireMatter(matterId);
      await assertMatterAccess(req, 'write', matter);
      if (!goal.trim() || !text.trim())
        throw new PierError('invalid_request', '任务目标和首条指令不能为空。', 400);
      const normalizedBranch = branch !== undefined ? normalizeWorktreeBranch(branch) : undefined;
      const normalizedDoneWhen = normalizeDoneWhenInput(doneWhen);
      const normalizedStallTimeoutMs = clampDelegationStallTimeoutMs(stallTimeoutMs);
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
      const resolvedInitial = resolveDispatchProfile(matterSettings, req.body, childRole, mode);
      let agent = resolvedInitial.agent;
      let explicitSettings: ReplySettings = resolvedInitial.settings;
      if (!req.body.agent && !req.body.settings?.provider && host.resolveDispatchProfileOverride) {
        const presetLibrary = await store.getPresetLibrary();
        const activeRecipeId = presetLibrary.lastAppliedId?.trim() || undefined;
        const override = await host.resolveDispatchProfileOverride({
          role: effectiveRole,
          scopeId: matterId,
          ...(activeRecipeId && { recipeId: activeRecipeId }),
          currentProfile: {
            ...(agent && { agent }),
            ...(explicitSettings.provider && { provider: explicitSettings.provider }),
            ...(explicitSettings.model && { model: explicitSettings.model }),
            ...(explicitSettings.effort && { effort: explicitSettings.effort }),
          },
        });
        if (
          override &&
          (override.agent !== undefined ||
            override.provider !== undefined ||
            override.model !== undefined ||
            override.effort !== undefined)
        ) {
          if (override.agent) agent = override.agent;
          const nextSettings: ReplySettings = { ...explicitSettings };
          if (override.provider !== undefined) {
            const providerChanged = override.provider !== explicitSettings.provider;
            nextSettings.provider = override.provider;
            if (providerChanged && override.model === undefined) {
              delete nextSettings.model;
              delete nextSettings.effort;
            }
          }
          if (override.model !== undefined) {
            const modelChanged = override.model !== explicitSettings.model;
            nextSettings.model = override.model;
            if (modelChanged && override.effort === undefined) {
              delete nextSettings.effort;
            }
          }
          if (override.effort !== undefined) {
            nextSettings.effort = override.effort;
          }
          explicitSettings = nextSettings;
        }
      }
      if (!effectiveSupervisorId && req.body.worktree === 'create')
        throw new PierError('invalid_request', '创建托管工作副本需要关联主控托管单。', 400);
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
          !review.dispatchMode ||
          review.dispatchMode === 'review'
        )
          throw new PierError(
            'invalid_review_target',
            '请选择同事项同主控的未取消任务，不能关联其他审查单。',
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
      const targetDeviceId =
        req.body.deviceId ?? (review ? review.deviceId : lead?.session.device?.id);
      const targetCwd = req.body.cwd ?? review?.cwd ?? lead?.session.cwd;
      const ancestors = await store.ancestorChain(matterId);
      const ancestorScopeIds = [...ancestors].reverse().map((ancestor) => ancestor.id);

      // P0-3: Auto-selection runs ONLY for coordinator-delegated child creations
      // (`delegate === true` with an active supervisor). Non-delegated creations keep
      // explicit/manual parameters untouched while still enforcing hard `forbid` rules.
      let routed: RoutingDecision | undefined;
      if (delegate && effectiveSupervisorId && lead) {
        const explicitSelection = {
          ...(agent && { agent }),
          ...(explicitSettings.provider && { provider: explicitSettings.provider }),
          ...(explicitSettings.model && { model: explicitSettings.model }),
          ...(explicitSettings.effort && { effort: explicitSettings.effort }),
          ...(explicitSettings.permissionMode && {
            permissionMode: explicitSettings.permissionMode,
          }),
        };
        const leadProvider =
          lead.provider ?? lead.session.provider ?? lead.replySelection?.provider;
        const canInherit =
          targetDeviceId === lead.session.device?.id && (!agent || agent === lead.session.agent);
        const inheritedHint = canInherit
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

      const target = dispatchTarget(
        { agent, cwd: targetCwd, deviceId: targetDeviceId, settings: explicitSettings },
        lead,
        routed,
      );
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
      const remote =
        !!target.deviceId &&
        !(await host.listDevices()).some((d) => d.local && d.id === target.deviceId);
      if (!remote && host.getRequestPrincipal(req)?.role === 'user')
        throw new PierError('device_access_denied', '无权在汇总中心本机新建会话。', 403);
      const ceiling = lead?.replySelection?.permissionMode;
      const requested = target.settings?.permissionMode;
      if (execution && requested && ceiling && !isPermissionModeWithinCeiling(requested, ceiling))
        throw new PierError('permission_ceiling_exceeded', '派发权限不得超过主控当前权限。', 409);
      const matterDefaultMode =
        !ceiling && (!execution || !requested) ? await matterPermissionMode(matter) : undefined;
      const preferred = execution
        ? (requested ?? ceiling ?? matterDefaultMode)
        : mode === 'plan'
          ? 'plan'
          : 'read-only';
      const readOnly = isReadOnlyPermissionMode(preferred);
      if (readOnly && preferred) {
        const modes = await permissionModesForInheritance(target.agent, target.deviceId);
        const permissionMode = resolveReadOnlyDispatchPermissionMode({
          mode,
          preferred,
          modes,
          ceiling,
          requested,
          matterDefaultMode,
          callerAccess: trustedCaller?.access,
        });
        target.settings = { ...target.settings, permissionMode };
      }
      const worktreePolicy = effectiveSupervisorId
        ? (req.body.worktree ??
          (matterSettings.autoWorktreeEnabled && execution && !readOnly && !remote
            ? 'auto'
            : 'none'))
        : 'none';
      if (
        !readOnly &&
        pierMcp &&
        worktreePolicy !== 'none' &&
        !remote &&
        !(await host.creationCapabilities(target.agent, target.deviceId)).pierMcp
      )
        throw new PierError('pier_mcp_unavailable', '此来源不支持在新会话中接入 Pier MCP。', 409);
      const mcp = await resolvePierMcp(
        readOnly ? undefined : pierMcp,
        target.agent,
        target.deviceId,
      );
      const effectivePierMcp = readOnly && mcp ? 'read' : mcp;
      const finalText = await applyDispatchContextPreamble(ctx, req, {
        matter,
        ancestors,
        role: effectiveRole,
        text,
        useContextPack,
        contextRefs,
        targetHasMcp: Boolean(effectivePierMcp),
      });
      if (finalText.length > maxDispatchedPromptChars) {
        throw new PierError(
          'invalid_request',
          `派发最终正文长度不能超过 ${maxDispatchedPromptChars} 字符。`,
          400,
        );
      }
      const authorizeDirectory = host.authorizeDirectory?.bind(host);
      const prompt: DispatchPrompt = { matterSettings, mode, readOnly };
      if (review) {
        const context: NonNullable<DispatchPrompt['reviewTarget']> = { delegation: review };
        if (review.dispatchMode && !isExecutionMode(review.dispatchMode)) {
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
        branch: normalizedBranch,
        goal,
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
          execution &&
          !readOnly &&
          worktreePolicy === 'none' &&
          (await store.listDelegations({ onlyOpen: true })).some(
            (d) =>
              d.dispatchMode &&
              isExecutionMode(d.dispatchMode) &&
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
            ...(normalizedDoneWhen && {
              doneWhen: normalizedDoneWhen.map(({ updatedAt: _omitUpdatedAt, ...item }) => item),
            }),
            ...(normalizedStallTimeoutMs !== undefined && {
              stallTimeoutMs: normalizedStallTimeoutMs,
            }),
            maxAutoRounds,
            dispatch,
          },
        };
        dispatchPrompts.set(pluginData, prompt);
        // Native discovery can beat the receipt. Only defer new candidates, never infer a binding.
        const matchesTarget = (s: Session) =>
          s.agent === target.agent &&
          s.device?.id === (remote ? target.deviceId : undefined) &&
          (!s.cwd || s.cwd === cwd);
        const existing = new Set(
          (await host.listSessions()).sessions.filter(matchesTarget).map((s) => s.id),
        );
        const pending = {
          matterId,
          observed: false,
          matches: (s: Session) => matchesTarget(s) && !existing.has(s.id),
        };
        pendingDispatches.add(pending);
        try {
          receipt = await host.createSession({
            ...target,
            cwd,
            text: finalText,
            requestId,
            request: req,
            ...(effectiveSupervisorId && { supervisorSessionId: effectiveSupervisorId }),
            ...(effectivePierMcp && { pierMcp: effectivePierMcp }),
            pluginData,
          });
        } finally {
          pendingDispatches.delete(pending);
          if (pending.observed) host.notifyWorkspaceChange();
        }
      } catch (error) {
        if (
          created &&
          !(
            error instanceof PierError &&
            ['delivery_unknown', 'plugin_binding_failed'].includes(error.code)
          )
        )
          await cleanupWorktree(worktree, { cancel: true, authorizeDirectory });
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
