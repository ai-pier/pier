import { randomUUID } from 'node:crypto';
import { PierError, type TrustDomain } from '@ai-pier/core';
import type { StandbyEngineContext } from './engine-context.ts';
import { executeStandbyHandover, type ClassifiedStandbyTarget } from './engine-handover.ts';
import type { StandbyDuty, StandbyRoleScope } from './model.ts';
import type { StandaloneRedirectWrite, UpdateDutyPatch } from './store-types.ts';

export const CLEAR_PENDING_DUTY_FIELDS: Omit<UpdateDutyPatch, 'updatedAt'> = {
  pendingRequestId: null,
  pendingAction: null,
  pendingFromSessionId: null,
  pendingTargetChannelKey: null,
  pendingTargetLabel: null,
  pendingTargetAgent: null,
  pendingTargetProvider: null,
  pendingTargetModel: null,
  pendingTargetEffort: null,
  pendingReason: null,
  pendingPreviousStatus: null,
};

export interface ChannelDescriptor {
  channelKey: string;
  label: string;
  agent: string;
  provider: string;
  model?: string;
  effort?: string;
}

export async function shouldRollbackFailedSwitch(
  ctx: StandbyEngineContext,
  duty: StandbyDuty,
  requestId: string,
  fromSessionId: string,
): Promise<boolean> {
  if (ctx.host.readCreatedSessionId?.(requestId)) {
    return false;
  }
  if (duty.targetKind !== 'session' && ctx.host.inspectSessionSuccession) {
    try {
      const inspected = await ctx.host.inspectSessionSuccession({
        requestId,
        fromSessionId,
        ...(duty.matterId && { groupId: duty.matterId }),
      });
      if (
        inspected.status === 'completed' ||
        inspected.status === 'needs_resume' ||
        inspected.status === 'in_flight'
      ) {
        return false;
      }
    } catch (err) {
      if (
        err instanceof PierError &&
        (err.code === 'succession_adapter_unavailable' ||
          err.code === 'succession_candidate_not_found')
      ) {
        return true;
      }
      ctx.host.log('warn', 'pier.standby.rollback_inspect_failed', {
        dutyId: duty.id,
        requestId,
        code: err instanceof PierError ? err.code : 'succession_inspect_failed',
      });
      return false;
    }
  }
  return true;
}

export async function rollbackPendingSwitch(
  ctx: StandbyEngineContext,
  pendingDuty: StandbyDuty,
): Promise<void> {
  if (pendingDuty.pendingPreviousStatus) {
    await ctx.store.updateDuty(pendingDuty.id, {
      status: pendingDuty.pendingPreviousStatus,
      ...CLEAR_PENDING_DUTY_FIELDS,
      updatedAt: ctx.nowIso(),
    });
    return;
  }
  await ctx.store.deleteDuty(pendingDuty.id);
}

export async function commitDurableSwitch(
  ctx: StandbyEngineContext,
  params: {
    duty: StandbyDuty;
    action: 'auto_switch' | 'manual_switch';
    fromSessionId: string;
    toSessionId: string;
    target: ChannelDescriptor;
    reason: string;
    originLabel: string;
    originChannelKey: string;
    groupId?: string;
    roleScope?: StandbyRoleScope;
  },
): Promise<StandbyDuty> {
  const commitIso = ctx.nowIso();
  const redirect: StandaloneRedirectWrite | undefined =
    params.duty.targetKind === 'session'
      ? {
          fromSessionId: params.fromSessionId,
          toSessionId: params.toSessionId,
          rootSessionId: params.duty.originSessionId,
          updatedAt: commitIso,
        }
      : undefined;

  const committed =
    (await ctx.store.completeDutySwitch(
      params.duty.id,
      {
        standbySessionId: params.toSessionId,
        standbyChannelKey: params.target.channelKey,
        standbyLabel: params.target.label,
        standbyAgent: params.target.agent,
        standbyProvider: params.target.provider,
        standbyModel: params.target.model ?? null,
        standbyEffort: params.target.effort ?? null,
        ...(params.groupId !== undefined && { groupId: params.groupId }),
        ...(params.roleScope !== undefined && { roleScope: params.roleScope }),
        status: 'on_duty',
        switchedAt: commitIso,
        recoveredAt: null,
        dismissedReturnAt: null,
        nextRecoveryCheckAt: null,
        lastReason: params.reason,
        ...CLEAR_PENDING_DUTY_FIELDS,
        updatedAt: commitIso,
      },
      redirect,
    )) ?? params.duty;

  await ctx.recordEvent({
    kind: params.action,
    dutyId: committed.id,
    sessionId: params.toSessionId,
    ...(committed.matterId && { matterId: committed.matterId }),
    originChannelKey: params.originChannelKey,
    targetChannelKey: params.target.channelKey,
    reason: params.reason,
    detail: `${params.originLabel} -> ${params.target.label}`,
  });
  ctx.publishChange(
    'standby.duty_changed',
    {
      dutyId: committed.id,
      status: committed.status,
      originSessionId: committed.originSessionId,
      standbySessionId: committed.standbySessionId,
      standbyLabel: committed.standbyLabel,
    },
    committed.standbySessionId,
    committed.id,
  );
  ctx.scheduleRecoveryCheck();
  return committed;
}

export async function commitDurableReturn(
  ctx: StandbyEngineContext,
  params: {
    duty: StandbyDuty;
    fromSessionId: string;
    toSessionId: string;
  },
): Promise<StandbyDuty> {
  const commitIso = ctx.nowIso();
  const returnedToOriginSession =
    params.duty.targetKind === 'session' && params.toSessionId === params.duty.originSessionId;
  const redirect: StandaloneRedirectWrite | undefined =
    params.duty.targetKind === 'session' && !returnedToOriginSession
      ? {
          fromSessionId: params.fromSessionId,
          toSessionId: params.toSessionId,
          rootSessionId: params.duty.originSessionId,
          updatedAt: commitIso,
        }
      : undefined;
  const deleteRedirectSessionIds = returnedToOriginSession
    ? [params.duty.originSessionId, params.fromSessionId, params.duty.standbySessionId]
    : undefined;

  const updated = (await ctx.store.completeDutySwitch(
    params.duty.id,
    {
      status: 'returned',
      returnedAt: commitIso,
      nextRecoveryCheckAt: null,
      ...CLEAR_PENDING_DUTY_FIELDS,
      updatedAt: commitIso,
    },
    redirect,
    deleteRedirectSessionIds ? { deleteRedirectSessionIds } : undefined,
  )) ?? {
    ...params.duty,
    status: 'returned' as const,
    returnedAt: commitIso,
    updatedAt: commitIso,
  };

  await ctx.recordEvent({
    kind: 'return_completed',
    dutyId: updated.id,
    sessionId: params.toSessionId,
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
      newSessionId: params.toSessionId,
      originLabel: updated.originLabel,
    },
    params.toSessionId,
    updated.id,
  );
  ctx.scheduleRecoveryCheck();
  return updated;
}

export async function executeDurableSwitch(
  ctx: StandbyEngineContext,
  params: {
    action: 'auto_switch' | 'manual_switch';
    fromSessionId: string;
    classification: ClassifiedStandbyTarget;
    activeDuty?: StandbyDuty;
    origin: ChannelDescriptor;
    target: ChannelDescriptor;
    sourceTrustDomain?: TrustDomain;
    roleScope?: StandbyRoleScope;
    reason: string;
    note: string;
    request?: unknown;
  },
): Promise<{ duty: StandbyDuty; newSessionId: string }> {
  const requestId = randomUUID();
  const nowIso = ctx.nowIso();

  let pendingDuty: StandbyDuty;
  if (params.activeDuty) {
    if (params.activeDuty.standbySessionId !== params.fromSessionId) {
      throw new PierError(
        'standby_matter_duty_conflict',
        '当前活跃顶班记录不属于目标会话，已拒绝覆盖。',
        409,
      );
    }
    const claimed = await ctx.store.claimDutyForSwitch(params.activeDuty.id, {
      pendingRequestId: requestId,
      pendingAction: 'switch',
      pendingFromSessionId: params.fromSessionId,
      pendingTargetChannelKey: params.target.channelKey,
      pendingTargetLabel: params.target.label,
      pendingTargetAgent: params.target.agent,
      pendingTargetProvider: params.target.provider,
      pendingTargetModel: params.target.model ?? null,
      pendingTargetEffort: params.target.effort ?? null,
      pendingReason: params.reason,
      updatedAt: nowIso,
    });
    if (!claimed) {
      throw new PierError('standby_switch_in_progress', '该会话正在切换通道，请稍后再试。', 409);
    }
    pendingDuty = claimed;
  } else {
    pendingDuty = await ctx.store.createDuty({
      id: randomUUID(),
      ...(params.classification.matterId && { matterId: params.classification.matterId }),
      targetKind: params.classification.targetKind,
      originSessionId: params.fromSessionId,
      standbySessionId: '',
      originChannelKey: params.origin.channelKey,
      originLabel: params.origin.label,
      standbyChannelKey: params.target.channelKey,
      standbyLabel: params.target.label,
      originAgent: params.origin.agent,
      originProvider: params.origin.provider,
      ...(params.origin.model && { originModel: params.origin.model }),
      ...(params.origin.effort && { originEffort: params.origin.effort }),
      standbyAgent: params.target.agent,
      standbyProvider: params.target.provider,
      ...(params.target.model && { standbyModel: params.target.model }),
      ...(params.target.effort && { standbyEffort: params.target.effort }),
      ...(params.sourceTrustDomain && { trustDomain: params.sourceTrustDomain }),
      ...(params.roleScope && { roleScope: params.roleScope }),
      status: 'switching',
      switchedAt: nowIso,
      lastReason: params.reason,
      pendingRequestId: requestId,
      pendingAction: 'switch',
      pendingFromSessionId: params.fromSessionId,
      pendingTargetChannelKey: params.target.channelKey,
      pendingTargetLabel: params.target.label,
      pendingTargetAgent: params.target.agent,
      pendingTargetProvider: params.target.provider,
      ...(params.target.model && { pendingTargetModel: params.target.model }),
      ...(params.target.effort && { pendingTargetEffort: params.target.effort }),
      pendingReason: params.reason,
      updatedAt: nowIso,
    });
  }

  let toSessionId: string;
  let groupId: string | undefined;
  try {
    const handover = await executeStandbyHandover(ctx.host, {
      fromSessionId: params.fromSessionId,
      matterId: params.classification.matterId,
      classification: params.classification,
      target: {
        agent: params.target.agent,
        provider: params.target.provider,
        ...(params.target.model && { model: params.target.model }),
        ...(params.target.effort && { effort: params.target.effort }),
      },
      note: params.note,
      requestId,
      request: params.request,
    });
    toSessionId = handover.toSessionId;
    groupId = handover.groupId;
  } catch (err) {
    if (await shouldRollbackFailedSwitch(ctx, pendingDuty, requestId, params.fromSessionId)) {
      await rollbackPendingSwitch(ctx, pendingDuty);
    } else {
      ctx.scheduleRecoveryCheck();
    }
    throw err;
  }

  const duty = await commitDurableSwitch(ctx, {
    duty: pendingDuty,
    action: params.action,
    fromSessionId: params.fromSessionId,
    toSessionId,
    target: params.target,
    reason: params.reason,
    originLabel: params.activeDuty?.originLabel ?? params.origin.label,
    originChannelKey: params.activeDuty?.originChannelKey ?? params.origin.channelKey,
    ...(groupId && { groupId }),
    ...(params.roleScope && { roleScope: params.roleScope }),
  });
  return { duty, newSessionId: toSessionId };
}
