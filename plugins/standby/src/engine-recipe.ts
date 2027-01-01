import { randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import type {
  DispatchProfileOverrideContext,
  DispatchProfileOverrideResult,
  SessionSuccessionCandidate,
} from '@ai-pier/core/plugin';
import { extractRemainingPercent, resolveChannelLabel } from './candidates.ts';
import {
  assertStandbyTrustDomain,
  evaluateStandbyTrustDomain,
  isMatterInScope,
  readSessionConfigSafe,
  type StandbyEngineContext,
} from './engine-context.ts';
import { executeDurableSwitch } from './engine-durability.ts';
import { classifyTarget } from './engine-handover.ts';
import { RECOVERY_RETRY_DELAY_MS, type EvaluateRecoveryOptions } from './engine-recovery.ts';
import { executeReturnToOrigin } from './engine-switch.ts';
import {
  buildChannelKey,
  normalizeProviderId,
  type StandbyPolicy,
  type StandbyRecipeSlot,
  type StandbyReturnRecipeInput,
  type StandbyReturnRecipeResponse,
  type StandbyWorkerDuty,
} from './model.ts';
import {
  isSlotActivelyExhausted,
  matchesSlotExhaustion,
  sameRecipeSlot,
  WORKER_OVERRIDE_ROLES,
  type ExhaustionScope,
} from './recipe-links.ts';

function slotLabel(ctx: StandbyEngineContext, slot: StandbyRecipeSlot): string {
  return resolveChannelLabel(
    slot.agent,
    slot.provider,
    ctx.host.listProviders(),
    ctx.host.listRuntimeSources?.() ?? [],
    [],
    slot.model,
  );
}

export async function resolveWorkerDispatchOverride(
  ctx: StandbyEngineContext,
  overrideCtx: DispatchProfileOverrideContext,
): Promise<DispatchProfileOverrideResult | undefined> {
  if (!WORKER_OVERRIDE_ROLES.has(overrideCtx.role)) return undefined;
  const workerDuty = await ctx.store.getWorkerStandby();
  if (!workerDuty) return undefined;

  const policy = await ctx.store.getPolicy();
  const targetSlot: StandbyRecipeSlot = {
    agent: workerDuty.standbyAgent,
    provider: workerDuty.standbyProvider,
    ...(workerDuty.standbyModel && { model: workerDuty.standbyModel }),
    ...(workerDuty.standbyEffort && { effort: workerDuty.standbyEffort }),
    ...(policy.linkedRecipe?.standbyWorker?.trustDomain && {
      trustDomain: policy.linkedRecipe.standbyWorker.trustDomain,
    }),
  };

  await assertStandbyTrustDomain(ctx, {
    policy,
    action: 'auto_switch',
    sessionId: 'worker-dispatch',
    ...(overrideCtx.matterId && { matterId: overrideCtx.matterId }),
    persistedTrustDomain: workerDuty.trustDomain,
    sourceAgent: workerDuty.originAgent,
    sourceProvider: workerDuty.originProvider,
    targetAgent: targetSlot.agent,
    targetProvider: targetSlot.provider,
    targetFallbackTrustDomain: targetSlot.trustDomain,
  });

  const activeExhaustions = ctx.host.listQuotaExhaustions?.() ?? [];
  if (isSlotActivelyExhausted(targetSlot, activeExhaustions, ctx.now())) {
    await ctx.recordEvent({
      kind: 'candidate_unavailable',
      ...(overrideCtx.matterId && { matterId: overrideCtx.matterId }),
      originChannelKey: workerDuty.originChannelKey,
      targetChannelKey: workerDuty.standbyChannelKey,
      reason: 'standby_worker_cooling',
      detail: `worker override blocked because standby worker ${workerDuty.standbyChannelKey} is cooling`,
    });
    throw new PierError(
      'standby_worker_unavailable',
      '替补方案的干活通道当前也已耗尽额度，无法自动改派。',
      409,
    );
  }

  return {
    agent: targetSlot.agent,
    provider: targetSlot.provider,
    ...(targetSlot.model && { model: targetSlot.model }),
    ...(targetSlot.effort && { effort: targetSlot.effort }),
    reason: 'standby_worker_override',
  };
}

export async function activateWorkerStandbyIfEligible(
  ctx: StandbyEngineContext,
  policy: StandbyPolicy,
  reason: string,
): Promise<StandbyWorkerDuty | undefined> {
  const linked = policy.linkedRecipe;
  if (!linked?.primaryWorker) return undefined;

  const existing = await ctx.store.getWorkerStandby();
  const standbyWorker = linked.standbyWorker;
  if (!standbyWorker) {
    await ctx.recordEvent({
      kind: 'candidate_unavailable',
      originChannelKey: buildChannelKey(linked.primaryWorker.agent, linked.primaryWorker.provider),
      reason: 'no_standby_worker_slot',
      detail: `linked standby recipe ${linked.standbyRecipeId} has no worker slot`,
    });
    return undefined;
  }

  const originKey = buildChannelKey(linked.primaryWorker.agent, linked.primaryWorker.provider);
  const standbyKey = buildChannelKey(standbyWorker.agent, standbyWorker.provider);

  if (
    existing &&
    existing.originChannelKey === originKey &&
    existing.standbyChannelKey === standbyKey &&
    (existing.originModel ?? '') === (linked.primaryWorker.model ?? '') &&
    (existing.standbyModel ?? '') === (standbyWorker.model ?? '')
  ) {
    return existing;
  }

  const activeExhaustions = ctx.host.listQuotaExhaustions?.() ?? [];
  if (
    sameRecipeSlot(linked.primaryWorker, standbyWorker) ||
    isSlotActivelyExhausted(standbyWorker, activeExhaustions, ctx.now())
  ) {
    await ctx.recordEvent({
      kind: 'candidate_unavailable',
      originChannelKey: originKey,
      targetChannelKey: standbyKey,
      reason: 'standby_worker_cooling',
      detail: `standby worker ${standbyKey} is unavailable or same as exhausted origin`,
    });
    return undefined;
  }

  const trustCheck = await evaluateStandbyTrustDomain(ctx, {
    policy,
    action: 'auto_switch',
    sessionId: 'worker-pool',
    persistedTrustDomain: linked.primaryWorker.trustDomain,
    sourceAgent: linked.primaryWorker.agent,
    sourceProvider: linked.primaryWorker.provider,
    targetAgent: standbyWorker.agent,
    targetProvider: standbyWorker.provider,
    targetFallbackTrustDomain: standbyWorker.trustDomain,
  });
  if (!trustCheck.allowed) {
    return undefined;
  }

  const nowIso = ctx.nowIso();
  const duty: StandbyWorkerDuty = {
    id: randomUUID(),
    status: 'on_duty',
    ...(linked.primaryRecipeId && { primaryRecipeId: linked.primaryRecipeId }),
    ...(linked.primaryRecipeName && { primaryRecipeName: linked.primaryRecipeName }),
    standbyRecipeId: linked.standbyRecipeId,
    ...(linked.standbyRecipeName && { standbyRecipeName: linked.standbyRecipeName }),
    originChannelKey: originKey,
    originAgent: linked.primaryWorker.agent,
    originProvider: normalizeProviderId(linked.primaryWorker.provider),
    ...(linked.primaryWorker.model && { originModel: linked.primaryWorker.model }),
    ...(linked.primaryWorker.effort && { originEffort: linked.primaryWorker.effort }),
    standbyChannelKey: standbyKey,
    standbyAgent: standbyWorker.agent,
    standbyProvider: normalizeProviderId(standbyWorker.provider),
    ...(standbyWorker.model && { standbyModel: standbyWorker.model }),
    ...(standbyWorker.effort && { standbyEffort: standbyWorker.effort }),
    ...(trustCheck.sourceTrustDomain && { trustDomain: trustCheck.sourceTrustDomain }),
    switchedAt: nowIso,
    lastReason: reason,
    updatedAt: nowIso,
  };

  await ctx.store.setWorkerStandby(duty, nowIso);

  // Sync existing active lead duties to roleScope='both' when worker also enters standby.
  const activeLeads = await ctx.store.listDuties({ statuses: ['on_duty', 'origin_recovered'] });
  for (const leadDuty of activeLeads) {
    if (leadDuty.roleScope !== 'both') {
      await ctx.store.updateDuty(leadDuty.id, { roleScope: 'both', updatedAt: nowIso });
    }
  }

  await ctx.recordEvent({
    kind: 'auto_switch',
    dutyId: duty.id,
    originChannelKey: originKey,
    targetChannelKey: standbyKey,
    reason,
    detail: `worker_only: ${slotLabel(ctx, linked.primaryWorker)} -> ${slotLabel(ctx, standbyWorker)}`,
  });
  ctx.publishChange(
    'standby.duty_changed',
    {
      dutyId: duty.id,
      roleScope: activeLeads.length > 0 ? 'both' : 'worker_only',
      status: duty.status,
      standbyChannelKey: duty.standbyChannelKey,
      standbyRecipeId: duty.standbyRecipeId,
    },
    undefined,
    duty.id,
  );
  ctx.scheduleRecoveryCheck();
  return duty;
}

export async function handleLinkedRecipeExhaustion(
  ctx: StandbyEngineContext,
  params: {
    policy: StandbyPolicy;
    exhaustion: ExhaustionScope;
    reason: string;
    targetSessionId?: string;
    recentHandled: Map<string, number>;
  },
): Promise<{ leadHit: boolean; workerHit: boolean; handled: boolean }> {
  const { policy, exhaustion, reason } = params;
  const linked = policy.linkedRecipe;
  if (!policy.enabled || !linked) {
    return { leadHit: false, workerHit: false, handled: false };
  }

  const leadHit = linked.primaryLead
    ? matchesSlotExhaustion(linked.primaryLead, exhaustion)
    : false;
  const workerHit = linked.primaryWorker
    ? matchesSlotExhaustion(linked.primaryWorker, exhaustion)
    : false;

  if (!leadHit && !workerHit) {
    return { leadHit: false, workerHit: false, handled: false };
  }

  let activeWorker = await ctx.store.getWorkerStandby();
  if (workerHit) {
    const activated = await activateWorkerStandbyIfEligible(ctx, policy, reason);
    if (activated) activeWorker = activated;
  }

  if (leadHit) {
    const standbyLead = linked.standbyLead;
    const originKey = buildChannelKey(exhaustion.agent, exhaustion.provider);
    const activeExhaustions = ctx.host.listQuotaExhaustions?.() ?? [];
    if (
      !standbyLead ||
      (linked.primaryLead && sameRecipeSlot(linked.primaryLead, standbyLead)) ||
      isSlotActivelyExhausted(standbyLead, activeExhaustions, ctx.now())
    ) {
      await ctx.recordEvent({
        kind: 'candidate_unavailable',
        originChannelKey: originKey,
        ...(standbyLead && {
          targetChannelKey: buildChannelKey(standbyLead.agent, standbyLead.provider),
        }),
        reason: standbyLead ? 'standby_lead_cooling' : 'no_standby_lead_slot',
        detail: `linked standby recipe ${linked.standbyRecipeId} lead slot unavailable`,
      });
    } else {
      const candidates =
        (await ctx.host
          .listSuccessionCandidates?.()
          .catch(() => [] as readonly SessionSuccessionCandidate[])) ?? [];
      const matchingCandidates = params.targetSessionId
        ? candidates.filter((c) => c.sessionId === params.targetSessionId)
        : candidates;

      for (const candidate of matchingCandidates) {
        if (candidate.isCutoverBlocked) continue;
        if (!isMatterInScope(policy, candidate.groupId)) continue;

        const cfg = await readSessionConfigSafe(ctx.host, candidate.sessionId);
        const sessionAgent = cfg?.session.agent;
        if (!sessionAgent) continue;
        const sessionProvider = normalizeProviderId(cfg.provider ?? cfg.session.provider);
        const sessionModel = cfg.replySelection?.model;
        if (
          !matchesSlotExhaustion(
            {
              agent: sessionAgent,
              provider: sessionProvider,
              ...(sessionModel && { model: sessionModel }),
            },
            exhaustion,
          )
        ) {
          continue;
        }

        const lockKey = `matter:${candidate.groupId}`;
        if (ctx.inFlightLocks.has(lockKey)) continue;
        const dedupeKey = `${lockKey}:${originKey}:${exhaustion.model ?? '*'}`;
        const last = params.recentHandled.get(dedupeKey);
        if (last !== undefined && ctx.now() - last < 5_000) continue;

        ctx.inFlightLocks.add(lockKey);
        try {
          const existingDuty = await ctx.store.getActiveDutyByMatter(candidate.groupId);
          if (existingDuty) {
            if (existingDuty.status === 'switching') continue;
            if (existingDuty.originSessionId === candidate.sessionId) continue;
            if (existingDuty.standbySessionId !== candidate.sessionId) continue;
          }

          const trustCheck = await evaluateStandbyTrustDomain(ctx, {
            policy,
            action: 'auto_switch',
            sessionId: candidate.sessionId,
            originSessionId: existingDuty?.originSessionId,
            dutyId: existingDuty?.id,
            matterId: candidate.groupId,
            persistedTrustDomain: existingDuty?.trustDomain ?? linked.primaryLead?.trustDomain,
            sourceAgent: sessionAgent,
            sourceProvider: sessionProvider,
            targetAgent: standbyLead.agent,
            targetProvider: standbyLead.provider,
            targetFallbackTrustDomain: standbyLead.trustDomain,
          });
          if (!trustCheck.allowed) continue;

          params.recentHandled.set(dedupeKey, ctx.now());
          const classification = await classifyTarget(
            ctx.host,
            candidate.sessionId,
            candidate.groupId,
          );
          const originLabel = resolveChannelLabel(
            sessionAgent,
            sessionProvider,
            ctx.host.listProviders(),
            ctx.host.listRuntimeSources?.() ?? [],
            [],
            sessionModel,
          );
          const targetLabel = slotLabel(ctx, standbyLead);
          const standbyChannelKey = buildChannelKey(standbyLead.agent, standbyLead.provider);
          await executeDurableSwitch(ctx, {
            action: 'auto_switch',
            fromSessionId: candidate.sessionId,
            classification,
            activeDuty: existingDuty,
            roleScope: activeWorker ? 'both' : 'lead_only',
            origin: {
              channelKey: buildChannelKey(sessionAgent, sessionProvider),
              label: originLabel,
              agent: sessionAgent,
              provider: sessionProvider,
              ...(sessionModel && { model: sessionModel }),
              ...(cfg.replySelection?.effort && { effort: cfg.replySelection.effort }),
            },
            target: {
              channelKey: standbyChannelKey,
              label: targetLabel,
              agent: standbyLead.agent,
              provider: normalizeProviderId(standbyLead.provider),
              ...(standbyLead.model && { model: standbyLead.model }),
              ...(standbyLead.effort && { effort: standbyLead.effort }),
            },
            sourceTrustDomain: trustCheck.sourceTrustDomain,
            reason,
            note: `主力方案主控 ${originLabel} 额度已耗尽，已自动交接至替补方案「${linked.standbyRecipeName ?? linked.standbyRecipeId}」（${targetLabel}）。`,
          });
        } finally {
          ctx.inFlightLocks.delete(lockKey);
        }
      }
    }
  }

  return { leadHit, workerHit, handled: true };
}

export async function evaluateWorkerStandbyRecovery(
  ctx: StandbyEngineContext,
  workerDuty: StandbyWorkerDuty,
  policy: StandbyPolicy,
  options: EvaluateRecoveryOptions = {},
): Promise<void> {
  if (workerDuty.status !== 'on_duty') return;

  const nowMs = ctx.now();
  const originSlot: StandbyRecipeSlot = {
    agent: workerDuty.originAgent,
    provider: workerDuty.originProvider,
    ...(workerDuty.originModel && { model: workerDuty.originModel }),
  };
  const activeExhaustions = ctx.host.listQuotaExhaustions?.() ?? [];
  const stillExhausted = isSlotActivelyExhausted(originSlot, activeExhaustions, nowMs);
  const bypassCooldownCheck =
    Boolean(options.fromRecoveryEvent) && options.recoveryEventReason !== 'expired';

  const deferCheck = async (dueMs: number) => {
    const nextCheckAt = new Date(dueMs).toISOString();
    if (workerDuty.nextRecoveryCheckAt !== nextCheckAt) {
      await ctx.store.setWorkerStandby(
        { ...workerDuty, nextRecoveryCheckAt: nextCheckAt, updatedAt: ctx.nowIso() },
        ctx.nowIso(),
      );
      ctx.scheduleRecoveryCheck();
    }
  };

  if (!bypassCooldownCheck && stillExhausted) {
    await deferCheck(nowMs + RECOVERY_RETRY_DELAY_MS);
    return;
  }

  const switchedMs = Date.parse(workerDuty.switchedAt);
  const dueMs = switchedMs + policy.hysteresisMinutes * 60_000;
  if (Number.isFinite(switchedMs) && nowMs < dueMs) {
    await deferCheck(dueMs);
    return;
  }

  let remainingPercent =
    typeof options.remainingPercentOverride === 'number' &&
    Number.isFinite(options.remainingPercentOverride)
      ? options.remainingPercentOverride
      : undefined;
  let quotaReadFailed = false;
  if (remainingPercent === undefined && ctx.host.readQuotaOverview) {
    try {
      const overview = await ctx.host.readQuotaOverview();
      remainingPercent = extractRemainingPercent(
        overview,
        workerDuty.originAgent,
        workerDuty.originProvider,
      );
    } catch {
      quotaReadFailed = true;
    }
  }

  if (remainingPercent !== undefined && remainingPercent < policy.recoveryMinRemainPct) {
    await deferCheck(nowMs + RECOVERY_RETRY_DELAY_MS);
    return;
  }
  if (policy.recoveryMinRemainPct > 0 && (quotaReadFailed || remainingPercent === undefined)) {
    await deferCheck(nowMs + RECOVERY_RETRY_DELAY_MS);
    return;
  }

  const nowIso = ctx.nowIso();
  const nextDuty: StandbyWorkerDuty = {
    ...workerDuty,
    status: 'origin_recovered',
    recoveredAt: nowIso,
    dismissedReturnAt: undefined,
    nextRecoveryCheckAt: undefined,
    updatedAt: nowIso,
  };
  await ctx.store.setWorkerStandby(nextDuty, nowIso);
  await ctx.recordEvent({
    kind: 'origin_recovered',
    dutyId: nextDuty.id,
    originChannelKey: nextDuty.originChannelKey,
    targetChannelKey: nextDuty.standbyChannelKey,
    reason: 'worker_quota_recovered',
    ...(remainingPercent !== undefined && { detail: `remainingPct=${remainingPercent}` }),
  });
  ctx.publishChange(
    'standby.origin_recovered',
    {
      dutyId: nextDuty.id,
      roleScope: 'worker_only',
      status: nextDuty.status,
      originChannelKey: nextDuty.originChannelKey,
    },
    undefined,
    nextDuty.id,
  );
  ctx.scheduleRecoveryCheck();

  if (policy.returnMode === 'auto_idle') {
    await ctx.store.setWorkerStandby(null, ctx.nowIso());
    await ctx.recordEvent({
      kind: 'return_completed',
      dutyId: nextDuty.id,
      originChannelKey: nextDuty.standbyChannelKey,
      targetChannelKey: nextDuty.originChannelKey,
      reason: 'worker_auto_returned',
    });
    ctx.publishChange(
      'standby.returned',
      { dutyId: nextDuty.id, roleScope: 'worker_only', status: 'returned' },
      undefined,
      nextDuty.id,
    );
  }
}

export async function executeReturnRecipe(
  ctx: StandbyEngineContext,
  input: StandbyReturnRecipeInput = {},
  request?: unknown,
): Promise<StandbyReturnRecipeResponse> {
  const scope = input.scope ?? 'all';
  const force = input.force === true;
  const returnedLeadDutyIds: string[] = [];
  const newSessionIds: string[] = [];
  let returnedWorker = false;

  if (scope === 'all' || scope === 'lead_only') {
    const activeLeads = await ctx.store.listDuties({ statuses: ['on_duty', 'origin_recovered'] });
    for (const duty of activeLeads) {
      if (!force && duty.status !== 'origin_recovered') continue;
      const res = await executeReturnToOrigin(ctx, { dutyId: duty.id }, request);
      returnedLeadDutyIds.push(duty.id);
      if (res.newSessionId) newSessionIds.push(res.newSessionId);
    }
  }

  let workerDuty = await ctx.store.getWorkerStandby();
  if ((scope === 'all' || scope === 'worker_only') && workerDuty) {
    if (force || workerDuty.status === 'origin_recovered') {
      const nowIso = ctx.nowIso();
      await ctx.store.setWorkerStandby(null, nowIso);
      returnedWorker = true;
      await ctx.recordEvent({
        kind: 'return_completed',
        dutyId: workerDuty.id,
        originChannelKey: workerDuty.standbyChannelKey,
        targetChannelKey: workerDuty.originChannelKey,
        reason: 'worker_returned_to_origin',
      });
      ctx.publishChange(
        'standby.returned',
        { dutyId: workerDuty.id, roleScope: 'worker_only', status: 'returned' },
        undefined,
        workerDuty.id,
      );
      workerDuty = null;
    }
  }

  const remainingLeads = await ctx.store.listDuties({ statuses: ['on_duty', 'origin_recovered'] });
  if (returnedWorker && remainingLeads.length > 0) {
    const nowIso = ctx.nowIso();
    for (const leadDuty of remainingLeads) {
      if (leadDuty.roleScope === 'both') {
        await ctx.store.updateDuty(leadDuty.id, { roleScope: 'lead_only', updatedAt: nowIso });
      }
    }
  }

  if (returnedLeadDutyIds.length === 0 && !returnedWorker) {
    throw new PierError(
      'standby_nothing_ready_to_return',
      '当前没有已满足恢复条件的可切回档位。',
      409,
    );
  }

  return {
    returnedLeadDutyIds,
    returnedWorker,
    remainingLeadDutyIds: remainingLeads.map((d) => d.id),
    remainingWorkerActive: Boolean(workerDuty),
    newSessionIds,
  };
}
