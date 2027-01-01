import { randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import {
  discoverStandbyCandidates,
  isTrustDomainCompliant,
  resolveChannelLabel,
  resolveChannelTrustDomain,
} from './candidates.ts';
import {
  effectivePoolForMatter,
  pickNextCandidate,
  resolveSourceTrustDomain,
  type StandbyEngineContext,
} from './engine-context.ts';
import { executeStandbyHandover } from './engine-handover.ts';
import {
  buildChannelKey,
  normalizeProviderId,
  type StandbyDismissReturnInput,
  type StandbyDuty,
  type StandbyReturnInput,
  type StandbyReturnResponse,
  type StandbySwitchInput,
  type StandbySwitchResponse,
} from './model.ts';

interface ResolvedTargetSession {
  sessionId: string;
  matterId?: string;
  activeDuty?: StandbyDuty;
}

async function resolveTargetSessionForSwitch(
  ctx: StandbyEngineContext,
  input: StandbySwitchInput,
): Promise<ResolvedTargetSession> {
  if (input.sessionId) {
    const duty = await ctx.store.getActiveDutyBySession(input.sessionId);
    if (duty) {
      return {
        sessionId: duty.standbySessionId,
        matterId: duty.matterId ?? input.matterId,
        activeDuty: duty,
      };
    }
    const redirected = await ctx.host.resolveSessionTarget?.(input.sessionId);
    const effectiveSessionId = redirected?.targetSessionId ?? input.sessionId;
    const redirectedDuty =
      effectiveSessionId !== input.sessionId
        ? await ctx.store.getActiveDutyBySession(effectiveSessionId)
        : undefined;
    return {
      sessionId: effectiveSessionId,
      matterId: redirectedDuty?.matterId ?? input.matterId,
      activeDuty: redirectedDuty,
    };
  }

  const activeByMatter = await ctx.store.getActiveDutyByMatter(input.matterId!);
  if (activeByMatter) {
    return {
      sessionId: activeByMatter.standbySessionId,
      matterId: input.matterId,
      activeDuty: activeByMatter,
    };
  }
  const candidates = (await ctx.host.listSuccessionCandidates?.()) ?? [];
  const matched = candidates.find((c) => c.groupId === input.matterId);
  if (!matched) {
    throw new PierError('standby_target_not_found', '未找到可切换的目标会话或事项主控。', 404);
  }
  return { sessionId: matched.sessionId, matterId: matched.groupId };
}

export async function executeReturnLocked(
  ctx: StandbyEngineContext,
  duty: StandbyDuty,
  request?: unknown,
): Promise<StandbyReturnResponse> {
  const handover = await executeStandbyHandover(ctx.host, {
    fromSessionId: duty.standbySessionId,
    matterId: duty.matterId,
    target: {
      agent: duty.originAgent,
      provider: duty.originProvider,
      ...(duty.originModel && { model: duty.originModel }),
      ...(duty.originEffort && { effort: duty.originEffort }),
    },
    note: `原通道 ${duty.originLabel} 已恢复，正在将最新进展交接切回原号。`,
    request,
  });

  const nowIso = ctx.nowIso();
  const updated = (await ctx.store.updateDuty(duty.id, {
    status: 'returned',
    returnedAt: nowIso,
    updatedAt: nowIso,
  })) ?? { ...duty, status: 'returned' as const, returnedAt: nowIso, updatedAt: nowIso };
  ctx.pendingRecoveryDutyIds.delete(duty.id);

  await ctx.recordEvent({
    kind: 'return_completed',
    dutyId: updated.id,
    sessionId: handover.toSessionId,
    ...(updated.matterId && { matterId: updated.matterId }),
    originChannelKey: updated.standbyChannelKey,
    targetChannelKey: updated.originChannelKey,
    reason: 'returned_to_origin',
    detail: `${updated.standbyLabel} -> ${updated.originLabel}`,
  });
  ctx.publishChange(
    'standby.returned',
    {
      dutyId: updated.id,
      status: updated.status,
      newSessionId: handover.toSessionId,
      originLabel: updated.originLabel,
    },
    handover.toSessionId,
    updated.id,
  );
  return { duty: updated, newSessionId: handover.toSessionId };
}

export async function executeManualSwitch(
  ctx: StandbyEngineContext,
  input: StandbySwitchInput,
  request?: unknown,
): Promise<StandbySwitchResponse> {
  const policy = await ctx.store.getPolicy();
  const resolved = await resolveTargetSessionForSwitch(ctx, input);
  const lockKey = resolved.matterId
    ? `matter:${resolved.matterId}`
    : `session:${resolved.sessionId}`;
  if (ctx.inFlightLocks.has(lockKey)) {
    throw new PierError('standby_switch_in_progress', '该会话正在切换通道，请稍后再试。', 409);
  }

  ctx.inFlightLocks.add(lockKey);
  try {
    const cfg = await ctx.host.readSessionConfiguration(resolved.sessionId);
    const currentAgent = cfg.session.agent;
    const currentProvider = normalizeProviderId(cfg.provider ?? cfg.session.provider);
    const currentKey = buildChannelKey(currentAgent, currentProvider);

    const providers = ctx.host.listProviders();
    const runtimes = ctx.host.listRuntimeSources?.() ?? [];
    const candidates = discoverStandbyCandidates(ctx.host, policy, ctx.now());

    let targetAgent = input.agent?.trim();
    let targetProvider = input.provider ? normalizeProviderId(input.provider) : undefined;
    let targetModel = input.model?.trim();
    let targetEffort = input.effort?.trim();
    let targetLabel: string | undefined;

    if (input.candidateId) {
      const fromPool = policy.priorityPool.find((p) => p.id === input.candidateId);
      const fromDiscovered = candidates.find(
        (c) =>
          c.id === input.candidateId || buildChannelKey(c.agent, c.provider) === input.candidateId,
      );
      const picked = fromPool ?? fromDiscovered;
      if (!picked) {
        throw new PierError('candidate_not_found', '未找到指定的备用通道。', 404);
      }
      targetAgent = picked.agent;
      targetProvider = normalizeProviderId(picked.provider);
      targetModel = targetModel ?? picked.model;
      targetEffort = targetEffort ?? picked.effort;
      targetLabel = picked.label;
    } else if (!targetAgent) {
      const sourceTrust =
        resolved.activeDuty?.trustDomain ??
        resolveSourceTrustDomain(
          ctx.host,
          policy,
          currentAgent,
          currentProvider,
          resolved.matterId,
        );
      const nextPoolEntry = await pickNextCandidate(ctx, {
        policy,
        pool: effectivePoolForMatter(policy, resolved.matterId),
        currentChannelKey: currentKey,
        sourceTrustDomain: sourceTrust,
        sessionId: resolved.sessionId,
        matterId: resolved.matterId,
      });
      if (!nextPoolEntry) {
        throw new PierError(
          'no_available_standby',
          '当前没有可用的顺位备用通道（均在冷却中或受安全域限制）。',
          409,
        );
      }
      targetAgent = nextPoolEntry.agent;
      targetProvider = normalizeProviderId(nextPoolEntry.provider);
      targetModel = nextPoolEntry.model;
      targetEffort = nextPoolEntry.effort;
      targetLabel = nextPoolEntry.label;
    }

    const normalizedTargetProvider = normalizeProviderId(targetProvider);
    const targetChannelKey = buildChannelKey(targetAgent, normalizedTargetProvider);
    const sourceTrustDomain =
      resolved.activeDuty?.trustDomain ??
      resolveSourceTrustDomain(ctx.host, policy, currentAgent, currentProvider, resolved.matterId);
    const candidateTrust = resolveChannelTrustDomain(
      targetAgent,
      normalizedTargetProvider,
      providers,
      runtimes,
    );

    if (
      !isTrustDomainCompliant({
        sourceTrustDomain,
        candidateTrustDomain: candidateTrust,
        strictTrustDomain: policy.strictTrustDomain,
      })
    ) {
      await ctx.recordEvent({
        kind: 'trust_domain_blocked',
        sessionId: resolved.sessionId,
        ...(resolved.matterId && { matterId: resolved.matterId }),
        originChannelKey: currentKey,
        targetChannelKey,
        reason: 'strict_trust_domain',
        detail: `manual_switch blocked: source=${sourceTrustDomain ?? 'none'} candidate=${candidateTrust ?? 'undeclared'}`,
      });
      throw new PierError(
        'trust_domain_blocked',
        '当前会话受合规安全域保护，无法切换到非同安全域通道。',
        403,
      );
    }

    if (resolved.activeDuty && resolved.activeDuty.originChannelKey === targetChannelKey) {
      const ret = await executeReturnLocked(ctx, resolved.activeDuty, request);
      return { duty: ret.duty, newSessionId: ret.newSessionId, returned: true };
    }

    const resolvedTargetLabel =
      targetLabel ??
      resolveChannelLabel(
        targetAgent,
        normalizedTargetProvider,
        providers,
        runtimes,
        policy.priorityPool,
        targetModel,
      );
    const originLabel =
      resolved.activeDuty?.originLabel ??
      resolveChannelLabel(
        currentAgent,
        currentProvider,
        providers,
        runtimes,
        policy.priorityPool,
        cfg.replySelection?.model,
      );

    const handover = await executeStandbyHandover(ctx.host, {
      fromSessionId: resolved.sessionId,
      matterId: resolved.matterId,
      target: {
        agent: targetAgent,
        provider: normalizedTargetProvider,
        ...(targetModel && { model: targetModel }),
        ...(targetEffort && { effort: targetEffort }),
      },
      note: `已手动切换至 ${resolvedTargetLabel} 继续接力当前工作。`,
      request,
    });

    const nowIso = ctx.nowIso();
    let duty: StandbyDuty;
    if (resolved.activeDuty) {
      const updated = await ctx.store.updateDuty(resolved.activeDuty.id, {
        standbySessionId: handover.toSessionId,
        standbyChannelKey: targetChannelKey,
        standbyLabel: resolvedTargetLabel,
        standbyAgent: targetAgent,
        standbyProvider: normalizedTargetProvider,
        standbyModel: targetModel ?? null,
        standbyEffort: targetEffort ?? null,
        status: 'on_duty',
        switchedAt: nowIso,
        recoveredAt: null,
        dismissedReturnAt: null,
        lastReason: input.reason || 'manual_switch',
        updatedAt: nowIso,
      });
      duty = updated ?? resolved.activeDuty;
    } else {
      duty = await ctx.store.createDuty({
        id: randomUUID(),
        ...(handover.matterId && { matterId: handover.matterId }),
        targetKind: handover.targetKind,
        originSessionId: resolved.sessionId,
        standbySessionId: handover.toSessionId,
        originChannelKey: currentKey,
        originLabel,
        standbyChannelKey: targetChannelKey,
        standbyLabel: resolvedTargetLabel,
        originAgent: currentAgent,
        originProvider: currentProvider,
        ...(cfg.replySelection?.model && { originModel: cfg.replySelection.model }),
        ...(cfg.replySelection?.effort && { originEffort: cfg.replySelection.effort }),
        standbyAgent: targetAgent,
        standbyProvider: normalizedTargetProvider,
        ...(targetModel && { standbyModel: targetModel }),
        ...(targetEffort && { standbyEffort: targetEffort }),
        ...(sourceTrustDomain && { trustDomain: sourceTrustDomain }),
        status: 'on_duty',
        switchedAt: nowIso,
        lastReason: input.reason || 'manual_switch',
        updatedAt: nowIso,
      });
    }

    await ctx.recordEvent({
      kind: 'manual_switch',
      dutyId: duty.id,
      sessionId: handover.toSessionId,
      ...(duty.matterId && { matterId: duty.matterId }),
      originChannelKey: currentKey,
      targetChannelKey,
      reason: input.reason || 'manual_switch',
      detail: `${originLabel} -> ${resolvedTargetLabel}`,
    });
    ctx.publishChange(
      'standby.duty_changed',
      {
        dutyId: duty.id,
        status: duty.status,
        originSessionId: duty.originSessionId,
        standbySessionId: duty.standbySessionId,
        standbyLabel: duty.standbyLabel,
      },
      duty.standbySessionId,
      duty.id,
    );
    return { duty, newSessionId: handover.toSessionId };
  } finally {
    ctx.inFlightLocks.delete(lockKey);
  }
}

export async function executeReturnToOrigin(
  ctx: StandbyEngineContext,
  input: StandbyReturnInput,
  request?: unknown,
): Promise<StandbyReturnResponse> {
  const duty = input.dutyId
    ? await ctx.store.getDuty(input.dutyId)
    : await ctx.store.getActiveDutyBySession(input.sessionId!);
  if (!duty || (duty.status !== 'on_duty' && duty.status !== 'origin_recovered')) {
    throw new PierError('standby_duty_not_found', '未找到活跃的顶班记录。', 404);
  }
  const lockKey = duty.matterId ? `matter:${duty.matterId}` : `session:${duty.standbySessionId}`;
  if (ctx.inFlightLocks.has(lockKey)) {
    throw new PierError('standby_switch_in_progress', '该会话正在切换通道，请稍后再试。', 409);
  }
  ctx.inFlightLocks.add(lockKey);
  try {
    return await executeReturnLocked(ctx, duty, request);
  } finally {
    ctx.inFlightLocks.delete(lockKey);
  }
}

export async function executeDismissReturn(
  ctx: StandbyEngineContext,
  input: StandbyDismissReturnInput,
): Promise<{ duty: StandbyDuty }> {
  const duty = input.dutyId
    ? await ctx.store.getDuty(input.dutyId)
    : await ctx.store.getActiveDutyBySession(input.sessionId!);
  if (!duty || (duty.status !== 'on_duty' && duty.status !== 'origin_recovered')) {
    throw new PierError('standby_duty_not_found', '未找到活跃的顶班记录。', 404);
  }
  const nowIso = ctx.nowIso();
  const updated = (await ctx.store.updateDuty(duty.id, {
    dismissedReturnAt: nowIso,
    updatedAt: nowIso,
  })) ?? { ...duty, dismissedReturnAt: nowIso, updatedAt: nowIso };
  await ctx.recordEvent({
    kind: 'return_dismissed',
    dutyId: updated.id,
    sessionId: updated.standbySessionId,
    ...(updated.matterId && { matterId: updated.matterId }),
    originChannelKey: updated.originChannelKey,
    reason: 'user_dismissed_return',
  });
  ctx.publishChange(
    'standby.duty_changed',
    {
      dutyId: updated.id,
      status: updated.status,
      standbySessionId: updated.standbySessionId,
      dismissedReturnAt: updated.dismissedReturnAt,
    },
    updated.standbySessionId,
    updated.id,
  );
  return { duty: updated };
}
