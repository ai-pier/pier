import { randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import { discoverStandbyCandidates, resolveChannelLabel } from './candidates.ts';
import {
  assertStandbyTrustDomain,
  effectivePoolForMatter,
  pickNextCandidate,
  type StandbyEngineContext,
} from './engine-context.ts';
import {
  commitDurableReturn,
  executeDurableSwitch,
  rollbackPendingSwitch,
  shouldRollbackFailedSwitch,
} from './engine-durability.ts';
import {
  classifyTarget,
  executeStandbyHandover,
  tryReturnViaSessionGroup,
  type ClassifiedStandbyTarget,
} from './engine-handover.ts';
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

export interface FrozenSwitchTarget {
  sessionId: string;
  classification: ClassifiedStandbyTarget;
  activeDuty?: StandbyDuty;
}

async function resolveFrozenTargetForSwitch(
  ctx: StandbyEngineContext,
  input: StandbySwitchInput,
): Promise<FrozenSwitchTarget> {
  if (input.sessionId) {
    const duty = await ctx.store.getActiveDutyBySession(input.sessionId);
    if (duty) {
      if (duty.status === 'switching') {
        throw new PierError('standby_switch_in_progress', '该会话正在切换通道，请稍后再试。', 409);
      }
      const classification = await classifyTarget(ctx.host, duty.standbySessionId);
      const authGroupId = duty.matterId ?? classification.groupId;
      if (input.matterId && authGroupId !== input.matterId) {
        throw new PierError(
          'standby_target_mismatch',
          `指定的会话 ${input.sessionId} 与事项 ${input.matterId} 的权威所属不一致。`,
          409,
        );
      }
      return {
        sessionId: duty.standbySessionId,
        classification: {
          targetKind: duty.targetKind,
          ...(duty.matterId && { matterId: duty.matterId }),
          ...(authGroupId && { groupId: authGroupId }),
          ...(duty.targetKind !== 'session' &&
            classification.successionCandidate && {
              successionCandidate: classification.successionCandidate,
            }),
        },
        activeDuty: duty,
      };
    }

    const redirected = await ctx.host.resolveSessionTarget?.(input.sessionId);
    const effectiveSessionId = redirected?.targetSessionId ?? input.sessionId;
    const redirectedDuty =
      effectiveSessionId !== input.sessionId
        ? await ctx.store.getActiveDutyBySession(effectiveSessionId)
        : undefined;
    if (redirectedDuty?.status === 'switching') {
      throw new PierError('standby_switch_in_progress', '该会话正在切换通道，请稍后再试。', 409);
    }

    const classification = await classifyTarget(ctx.host, effectiveSessionId, input.matterId);
    return {
      sessionId: effectiveSessionId,
      classification: redirectedDuty
        ? {
            targetKind: redirectedDuty.targetKind,
            ...(redirectedDuty.matterId && { matterId: redirectedDuty.matterId }),
            ...(classification.groupId || redirectedDuty.matterId
              ? { groupId: redirectedDuty.matterId ?? classification.groupId }
              : {}),
            ...(redirectedDuty.targetKind !== 'session' &&
              classification.successionCandidate && {
                successionCandidate: classification.successionCandidate,
              }),
          }
        : classification,
      ...(redirectedDuty && { activeDuty: redirectedDuty }),
    };
  }

  const activeByMatter = await ctx.store.getActiveDutyByMatter(input.matterId!);
  if (activeByMatter) {
    if (activeByMatter.status === 'switching') {
      throw new PierError('standby_switch_in_progress', '该事项正在切换通道，请稍后再试。', 409);
    }
    const classification = await classifyTarget(ctx.host, activeByMatter.standbySessionId);
    return {
      sessionId: activeByMatter.standbySessionId,
      classification: {
        targetKind: activeByMatter.targetKind,
        matterId: input.matterId!,
        groupId: input.matterId!,
        ...(classification.successionCandidate && {
          successionCandidate: classification.successionCandidate,
        }),
      },
      activeDuty: activeByMatter,
    };
  }

  const candidates = (await ctx.host.listSuccessionCandidates?.()) ?? [];
  const matched = candidates.find((c) => c.groupId === input.matterId);
  if (!matched) {
    throw new PierError('standby_target_not_found', '未找到可切换的目标会话或事项主控。', 404);
  }
  const classification = await classifyTarget(ctx.host, matched.sessionId, input.matterId);
  return {
    sessionId: matched.sessionId,
    classification,
  };
}

export async function executeReturnLocked(
  ctx: StandbyEngineContext,
  duty: StandbyDuty,
  request?: unknown,
): Promise<StandbyReturnResponse> {
  const policy = await ctx.store.getPolicy();
  await assertStandbyTrustDomain(ctx, {
    policy,
    action: 'return_to_origin',
    sessionId: duty.standbySessionId,
    originSessionId: duty.originSessionId,
    dutyId: duty.id,
    matterId: duty.matterId,
    persistedTrustDomain: duty.trustDomain,
    sourceAgent: duty.standbyAgent,
    sourceProvider: duty.standbyProvider,
    targetAgent: duty.originAgent,
    targetProvider: duty.originProvider,
  });

  const requestId = randomUUID();
  const claimed = await ctx.store.claimDutyForSwitch(duty.id, {
    pendingRequestId: requestId,
    pendingAction: 'return',
    pendingFromSessionId: duty.standbySessionId,
    pendingTargetChannelKey: duty.originChannelKey,
    pendingTargetLabel: duty.originLabel,
    pendingTargetAgent: duty.originAgent,
    pendingTargetProvider: duty.originProvider,
    pendingTargetModel: duty.originModel ?? null,
    pendingTargetEffort: duty.originEffort ?? null,
    pendingReason: 'returned_to_origin',
    updatedAt: ctx.nowIso(),
  });
  if (!claimed) {
    throw new PierError('standby_switch_in_progress', '该会话正在切换通道，请稍后再试。', 409);
  }

  let toSessionId: string;
  try {
    const groupReturn =
      duty.targetKind === 'session'
        ? await tryReturnViaSessionGroup(ctx.host, duty, requestId)
        : undefined;
    if (groupReturn) {
      toSessionId = groupReturn.toSessionId;
    } else {
      const classification: ClassifiedStandbyTarget =
        duty.targetKind === 'session'
          ? { targetKind: 'session' }
          : await classifyTarget(ctx.host, duty.standbySessionId, duty.matterId);
      if (duty.targetKind !== 'session' && classification.targetKind === 'session') {
        throw new PierError(
          'succession_candidate_not_found',
          `顶班目标 ${duty.standbySessionId} 属于 ${duty.targetKind}，当前无法确认其权威接班状态，已拒绝降级创建普通会话。`,
          409,
        );
      }
      const handover = await executeStandbyHandover(ctx.host, {
        fromSessionId: duty.standbySessionId,
        matterId: duty.matterId,
        classification,
        target: {
          agent: duty.originAgent,
          provider: duty.originProvider,
          ...(duty.originModel && { model: duty.originModel }),
          ...(duty.originEffort && { effort: duty.originEffort }),
        },
        note: `原通道 ${duty.originLabel} 已恢复，正在将最新进展交接切回原号。`,
        groupReason: 'standby_return',
        requestId,
        request,
      });
      toSessionId = handover.toSessionId;
    }
  } catch (err) {
    if (await shouldRollbackFailedSwitch(ctx, claimed, requestId, duty.standbySessionId)) {
      await rollbackPendingSwitch(ctx, claimed);
    } else {
      ctx.scheduleRecoveryCheck();
    }
    throw err;
  }

  const updated = await commitDurableReturn(ctx, {
    duty: claimed,
    fromSessionId: duty.standbySessionId,
    toSessionId,
  });
  return { duty: updated, newSessionId: toSessionId };
}

export async function executeManualSwitch(
  ctx: StandbyEngineContext,
  input: StandbySwitchInput,
  request?: unknown,
): Promise<StandbySwitchResponse> {
  const policy = await ctx.store.getPolicy();
  const frozen = await resolveFrozenTargetForSwitch(ctx, input);
  const lockKey = frozen.classification.matterId
    ? `matter:${frozen.classification.matterId}`
    : `session:${frozen.sessionId}`;
  if (ctx.inFlightLocks.has(lockKey)) {
    throw new PierError('standby_switch_in_progress', '该会话正在切换通道，请稍后再试。', 409);
  }

  ctx.inFlightLocks.add(lockKey);
  try {
    if (frozen.activeDuty) {
      if (frozen.activeDuty.standbySessionId !== frozen.sessionId) {
        throw new PierError(
          'standby_matter_duty_conflict',
          '当前活跃顶班记录不属于目标会话，已拒绝覆盖。',
          409,
        );
      }
    } else if (frozen.classification.matterId) {
      const existingMatterDuty = await ctx.store.getActiveDutyByMatter(
        frozen.classification.matterId,
      );
      if (existingMatterDuty) {
        if (
          existingMatterDuty.originSessionId !== frozen.sessionId &&
          existingMatterDuty.standbySessionId !== frozen.sessionId
        ) {
          await ctx.recordEvent({
            kind: 'conflict',
            dutyId: existingMatterDuty.id,
            sessionId: frozen.sessionId,
            matterId: frozen.classification.matterId,
            reason: 'standby_matter_duty_conflict',
            detail: `manual_switch blocked: active duty ${existingMatterDuty.id} belongs to ${existingMatterDuty.originSessionId}->${existingMatterDuty.standbySessionId}`,
          });
          throw new PierError(
            'standby_matter_duty_conflict',
            `该事项已有另一主控会话（${existingMatterDuty.originSessionId}）正在由 ${existingMatterDuty.standbySessionId} 顶班，无法覆盖。`,
            409,
          );
        }
        if (existingMatterDuty.status === 'switching') {
          throw new PierError(
            'standby_switch_in_progress',
            '该会话正在切换通道，请稍后再试。',
            409,
          );
        }
      }
    }

    const cfg = await ctx.host.readSessionConfiguration(frozen.sessionId);
    const currentAgent = cfg.session.agent;
    const currentProvider = normalizeProviderId(cfg.provider ?? cfg.session.provider);
    const currentKey = buildChannelKey(currentAgent, currentProvider);

    const providers = ctx.host.listProviders();
    const runtimes = ctx.host.listRuntimeSources?.() ?? [];
    const candidates = discoverStandbyCandidates(ctx.host, policy, ctx.now());
    const trustMatterId = frozen.classification.groupId ?? frozen.activeDuty?.matterId;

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
      const next = await pickNextCandidate(ctx, {
        policy,
        pool: effectivePoolForMatter(policy, trustMatterId),
        currentAgent,
        currentProvider,
        persistedTrustDomain: frozen.activeDuty?.trustDomain,
        sessionId: frozen.sessionId,
        originSessionId: frozen.activeDuty?.originSessionId,
        matterId: trustMatterId,
        dutyId: frozen.activeDuty?.id,
        action: 'manual_switch',
      });
      if (!next) {
        throw new PierError(
          'no_available_standby',
          '当前没有可用的顺位备用通道（均在冷却中或受安全域限制）。',
          409,
        );
      }
      targetAgent = next.entry.agent;
      targetProvider = normalizeProviderId(next.entry.provider);
      targetModel = next.entry.model;
      targetEffort = next.entry.effort;
      targetLabel = next.entry.label;
    }

    const normalizedTargetProvider = normalizeProviderId(targetProvider);
    const targetChannelKey = buildChannelKey(targetAgent, normalizedTargetProvider);

    if (frozen.activeDuty && frozen.activeDuty.originChannelKey === targetChannelKey) {
      const ret = await executeReturnLocked(ctx, frozen.activeDuty, request);
      return { duty: ret.duty, newSessionId: ret.newSessionId, returned: true };
    }

    const trustCheck = await assertStandbyTrustDomain(ctx, {
      policy,
      action: 'manual_switch',
      sessionId: frozen.sessionId,
      originSessionId: frozen.activeDuty?.originSessionId,
      dutyId: frozen.activeDuty?.id,
      matterId: trustMatterId,
      persistedTrustDomain: frozen.activeDuty?.trustDomain,
      sourceAgent: currentAgent,
      sourceProvider: currentProvider,
      targetAgent,
      targetProvider: normalizedTargetProvider,
    });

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
      frozen.activeDuty?.originLabel ??
      resolveChannelLabel(
        currentAgent,
        currentProvider,
        providers,
        runtimes,
        policy.priorityPool,
        cfg.replySelection?.model,
      );

    return await executeDurableSwitch(ctx, {
      action: 'manual_switch',
      fromSessionId: frozen.sessionId,
      classification: frozen.classification,
      activeDuty: frozen.activeDuty,
      origin: {
        channelKey: currentKey,
        label: originLabel,
        agent: currentAgent,
        provider: currentProvider,
        ...(cfg.replySelection?.model && { model: cfg.replySelection.model }),
        ...(cfg.replySelection?.effort && { effort: cfg.replySelection.effort }),
      },
      target: {
        channelKey: targetChannelKey,
        label: resolvedTargetLabel,
        agent: targetAgent,
        provider: normalizedTargetProvider,
        ...(targetModel && { model: targetModel }),
        ...(targetEffort && { effort: targetEffort }),
      },
      sourceTrustDomain: trustCheck.sourceTrustDomain,
      reason: input.reason || 'manual_switch',
      note: `已手动切换至 ${resolvedTargetLabel} 继续接力当前工作。`,
      request,
    });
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
  if (!duty) {
    throw new PierError('standby_duty_not_found', '未找到活跃的顶班记录。', 404);
  }
  if (duty.status === 'switching') {
    throw new PierError('standby_switch_in_progress', '该会话正在切换通道，请稍后再试。', 409);
  }
  if (duty.status !== 'on_duty' && duty.status !== 'origin_recovered') {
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
): Promise<{ duty?: StandbyDuty; dismissedWorker?: boolean }> {
  const nowIso = ctx.nowIso();
  if (input.workerOnly || input.dismissAll) {
    let dismissedWorker = false;
    const worker = await ctx.store.getWorkerStandby();
    if (worker) {
      const cas = await ctx.store.compareAndSetWorkerStandby(
        { ...worker, dismissedReturnAt: nowIso, updatedAt: nowIso },
        nowIso,
        { dutyId: worker.id, status: worker.status, revision: worker.revision },
      );
      if (cas.updated) {
        dismissedWorker = true;
        await ctx.recordEvent({
          kind: 'return_dismissed',
          dutyId: worker.id,
          originChannelKey: worker.originChannelKey,
          reason: 'user_dismissed_return',
        });
      }
    }
    let lastDuty: StandbyDuty | undefined;
    if (input.dismissAll) {
      const recovered = await ctx.store.listDuties({ statuses: ['origin_recovered'] });
      for (const item of recovered) {
        lastDuty =
          (await ctx.store.updateDuty(item.id, {
            dismissedReturnAt: nowIso,
            updatedAt: nowIso,
          })) ?? item;
        await ctx.recordEvent({
          kind: 'return_dismissed',
          dutyId: item.id,
          sessionId: item.standbySessionId,
          ...(item.matterId && { matterId: item.matterId }),
          originChannelKey: item.originChannelKey,
          reason: 'user_dismissed_return',
        });
      }
    }
    ctx.publishChange('standby.duty_changed', {
      dismissedReturnAt: nowIso,
      dismissedWorker,
    });
    return { ...(lastDuty && { duty: lastDuty }), dismissedWorker };
  }

  const duty = input.dutyId
    ? await ctx.store.getDuty(input.dutyId)
    : await ctx.store.getActiveDutyBySession(input.sessionId!);
  if (!duty || (duty.status !== 'on_duty' && duty.status !== 'origin_recovered')) {
    throw new PierError('standby_duty_not_found', '未找到活跃的顶班记录。', 404);
  }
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
