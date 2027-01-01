import { PierError } from '@ai-pier/core';
import type { StandbyEngineContext } from './engine-context.ts';
import {
  commitDurableReturn,
  commitDurableSwitch,
  rollbackPendingSwitch,
} from './engine-durability.ts';
import { ensureSessionsInSameGroup } from './engine-handover.ts';
import type { StandbyDuty } from './model.ts';

const SWITCHING_RECOVERY_PAGE_SIZE = 200;

export interface RecoverPendingSwitchesResult {
  recovered: number;
  rolledBack: number;
  pending: number;
}

async function resumePendingSuccession(
  ctx: StandbyEngineContext,
  duty: StandbyDuty,
  reqId: string,
  fromSessionId: string,
): Promise<{ status: 'completed'; toSessionId: string } | { status: 'in_flight' }> {
  if (!ctx.host.executeSessionSuccession) {
    return { status: 'in_flight' };
  }
  try {
    const targetAgent = duty.pendingTargetAgent ?? duty.standbyAgent;
    const targetProvider = duty.pendingTargetProvider ?? duty.standbyProvider;
    const targetModel = duty.pendingTargetModel ?? duty.standbyModel;
    const targetEffort = duty.pendingTargetEffort ?? duty.standbyEffort;
    const resumed = await ctx.host.executeSessionSuccession({
      fromSessionId,
      ...(duty.matterId && { groupId: duty.matterId }),
      reason: 'escape',
      requestId: reqId,
      distillBeforeCutover: false,
      note:
        duty.pendingAction === 'return'
          ? `恢复未完成切回：原通道 ${duty.originLabel} 接力提交。`
          : `恢复未完成顶班：接力提交至 ${duty.pendingTargetLabel ?? duty.standbyLabel}。`,
      targetOverride: {
        agent: targetAgent,
        provider: targetProvider,
        ...(targetModel && { model: targetModel }),
        ...(targetEffort && { effort: targetEffort }),
      },
    });
    if (resumed.toSessionId && resumed.toSessionId !== fromSessionId) {
      return { status: 'completed', toSessionId: resumed.toSessionId };
    }
    return { status: 'in_flight' };
  } catch (err) {
    ctx.host.log('warn', 'pier.standby.recover_resume_succession_failed', {
      dutyId: duty.id,
      requestId: reqId,
      code: err instanceof PierError ? err.code : 'resume_succession_failed',
    });
    return { status: 'in_flight' };
  }
}

async function resolveCompletedHandoverSessionId(
  ctx: StandbyEngineContext,
  duty: StandbyDuty,
): Promise<
  { status: 'completed'; toSessionId: string } | { status: 'in_flight' } | { status: 'failed' }
> {
  const reqId = duty.pendingRequestId;
  const fromSessionId = duty.pendingFromSessionId ?? duty.originSessionId;

  if (reqId && duty.targetKind !== 'session' && ctx.host.inspectSessionSuccession) {
    try {
      const inspected = await ctx.host.inspectSessionSuccession({
        requestId: reqId,
        fromSessionId,
        ...(duty.matterId && { groupId: duty.matterId }),
      });
      if (inspected.status === 'completed' && inspected.toSessionId !== fromSessionId) {
        return { status: 'completed', toSessionId: inspected.toSessionId };
      }
      if (inspected.status === 'needs_resume') {
        return resumePendingSuccession(ctx, duty, reqId, fromSessionId);
      }
      if (inspected.status === 'in_flight') {
        return { status: 'in_flight' };
      }
      if (inspected.status === 'failed') {
        return { status: 'failed' };
      }
    } catch (err) {
      ctx.host.log('warn', 'pier.standby.recover_inspect_succession_failed', {
        dutyId: duty.id,
        requestId: reqId,
        code: err instanceof PierError ? err.code : 'inspect_succession_failed',
      });
      return { status: 'in_flight' };
    }
  }

  if (reqId) {
    const created = ctx.host.readCreatedSessionId?.(reqId);
    if (created && created !== fromSessionId) {
      return { status: 'completed', toSessionId: created };
    }
    try {
      const op = await ctx.host.readOperation(reqId);
      if (op) {
        if (op.state === 'completed') {
          const opSessionId = op.receipt?.sessionId ?? op.sessionId;
          if (opSessionId && opSessionId !== fromSessionId) {
            return { status: 'completed', toSessionId: opSessionId };
          }
        }
        if (op.state === 'submitted' || op.state === 'unknown') {
          return { status: 'in_flight' };
        }
        if (op.state === 'failed') {
          if (op.error?.code === 'delivery_unknown') {
            return { status: 'in_flight' };
          }
          return { status: 'failed' };
        }
      }
    } catch (err) {
      ctx.host.log('warn', 'pier.standby.recover_read_operation_failed', {
        dutyId: duty.id,
        requestId: reqId,
        code: err instanceof PierError ? err.code : 'read_operation_failed',
      });
      return { status: 'in_flight' };
    }
  }

  if (fromSessionId && ctx.host.resolveSessionTarget) {
    try {
      const resolved = await ctx.host.resolveSessionTarget(fromSessionId);
      if (
        resolved?.targetSessionId &&
        resolved.targetSessionId !== fromSessionId &&
        resolved.targetSessionId !== duty.standbySessionId
      ) {
        return { status: 'completed', toSessionId: resolved.targetSessionId };
      }
    } catch (err) {
      ctx.host.log('debug', 'pier.standby.recover_resolve_target_failed', {
        dutyId: duty.id,
        code: err instanceof PierError ? err.code : 'resolve_target_failed',
      });
    }
  }

  return { status: 'failed' };
}

async function resolveRecoveredGroupId(
  ctx: StandbyEngineContext,
  fromSessionId: string,
  toSessionId: string,
  fallbackGroupId: string | undefined,
  reason: string,
): Promise<string | undefined> {
  if (!ctx.host.sessionGroups) return fallbackGroupId;
  const ensured = await ensureSessionsInSameGroup(ctx.host, fromSessionId, toSessionId, reason);
  if (ensured) return ensured;
  try {
    const existing = await ctx.host.sessionGroups.getBySessionId(toSessionId);
    if (existing?.groupId) return existing.groupId;
  } catch (err) {
    ctx.host.log('debug', 'pier.standby.recover_group_lookup_failed', {
      sessionId: toSessionId,
      code: err instanceof PierError ? err.code : 'group_lookup_failed',
    });
  }
  return fallbackGroupId;
}

/**
 * Cursor-paginated recovery of ALL persisted `switching` duties (never truncated at 200).
 * Reconciles each pending handover against authoritative succession/operation state and
 * reconnects the durable logical SessionGroup affiliation before committing.
 */
export async function recoverPendingSwitches(
  ctx: StandbyEngineContext,
): Promise<RecoverPendingSwitchesResult> {
  let recovered = 0;
  let rolledBack = 0;
  let pending = 0;
  let afterId: string | undefined;

  while (true) {
    const batch = await ctx.store.listSwitchingDuties({
      limit: SWITCHING_RECOVERY_PAGE_SIZE,
      ...(afterId && { afterId }),
    });
    if (batch.length === 0) break;

    for (const duty of batch) {
      const outcome = await resolveCompletedHandoverSessionId(ctx, duty);
      if (outcome.status === 'in_flight') {
        pending += 1;
        continue;
      }
      if (outcome.status === 'failed') {
        await rollbackPendingSwitch(ctx, duty);
        rolledBack += 1;
        continue;
      }

      const fromSessionId = duty.pendingFromSessionId ?? duty.originSessionId;
      if (duty.pendingAction === 'return') {
        await resolveRecoveredGroupId(
          ctx,
          fromSessionId,
          outcome.toSessionId,
          duty.groupId,
          'standby_return',
        );
        await commitDurableReturn(ctx, {
          duty,
          fromSessionId,
          toSessionId: outcome.toSessionId,
        });
      } else {
        const groupId = await resolveRecoveredGroupId(
          ctx,
          fromSessionId,
          outcome.toSessionId,
          duty.groupId,
          'standby_switch',
        );
        await commitDurableSwitch(ctx, {
          duty,
          action: duty.pendingReason === 'manual_switch' ? 'manual_switch' : 'auto_switch',
          fromSessionId,
          toSessionId: outcome.toSessionId,
          ...(groupId && { groupId }),
          target: {
            channelKey: duty.pendingTargetChannelKey ?? duty.standbyChannelKey,
            label: duty.pendingTargetLabel ?? duty.standbyLabel,
            agent: duty.pendingTargetAgent ?? duty.standbyAgent,
            provider: duty.pendingTargetProvider ?? duty.standbyProvider,
            ...(duty.pendingTargetModel
              ? { model: duty.pendingTargetModel }
              : duty.standbyModel
                ? { model: duty.standbyModel }
                : {}),
            ...(duty.pendingTargetEffort
              ? { effort: duty.pendingTargetEffort }
              : duty.standbyEffort
                ? { effort: duty.standbyEffort }
                : {}),
          },
          reason: duty.pendingReason ?? duty.lastReason ?? 'recovered_switch',
          originLabel: duty.originLabel,
          originChannelKey: duty.originChannelKey,
        });
      }
      recovered += 1;
    }

    if (batch.length < SWITCHING_RECOVERY_PAGE_SIZE) break;
    afterId = batch[batch.length - 1]!.id;
  }

  return { recovered, rolledBack, pending };
}
