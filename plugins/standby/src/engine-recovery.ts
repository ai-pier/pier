import { PierError } from '@ai-pier/core';
import { buildActiveExhaustionMap, extractRemainingPercent } from './candidates.ts';
import type { StandbyEngineContext } from './engine-context.ts';
import { evaluateWorkerStandbyRecovery } from './engine-recipe.ts';
import { executeReturnToOrigin } from './engine-switch.ts';
import {
  recoverPendingSwitches,
  type RecoverPendingSwitchesResult,
} from './engine-switch-recovery.ts';
import type { StandbyDuty, StandbyPolicy } from './model.ts';
import { isSlotActivelyExhausted } from './recipe-links.ts';

export { recoverPendingSwitches, type RecoverPendingSwitchesResult };

export const MAX_RECOVERY_TIMER_DELAY_MS = 60 * 60_000;
export const RECOVERY_RETRY_DELAY_MS = 60_000;
export const IN_FLIGHT_SWITCH_RETRY_DELAY_MS = 5_000;
export const OBSERVED_RECOVERY_PROOF_TTL_MS = 5 * 60_000;

export type StandbySessionIdleState = 'idle' | 'running' | 'unknown';

export async function readSessionIdleState(
  ctx: StandbyEngineContext,
  sessionId: string,
): Promise<StandbySessionIdleState> {
  try {
    const detail = await ctx.host.readSession(sessionId, 1);
    const state = detail.session.activity?.state;
    if (state === 'idle' || state === 'failed' || state === 'interrupted') {
      return 'idle';
    }
    if (state === 'running' || state === 'waiting-approval' || state === 'waiting-input') {
      return 'running';
    }
    return 'unknown';
  } catch (err) {
    ctx.host.log('debug', 'pier.standby.read_session_state_failed', {
      sessionId,
      code: err instanceof PierError ? err.code : 'read_failed',
    });
    return 'unknown';
  }
}

export interface EvaluateRecoveryOptions {
  remainingPercentOverride?: number;
  fromRecoveryEvent?: boolean;
  recoveryEventReason?: string;
}

export async function evaluateDutyRecovery(
  ctx: StandbyEngineContext,
  duty: StandbyDuty,
  policy: StandbyPolicy,
  options: EvaluateRecoveryOptions = {},
): Promise<void> {
  if (duty.status !== 'on_duty') return;

  const casExpected = {
    status: 'on_duty' as const,
    standbySessionId: duty.standbySessionId,
    updatedAt: duty.updatedAt,
  };

  const nowMs = ctx.now();
  const rawExhaustions = ctx.host.listQuotaExhaustions?.() ?? [];
  const activeExhaustions = buildActiveExhaustionMap(rawExhaustions, nowMs);
  const activeExhaustion = activeExhaustions.get(duty.originChannelKey);
  const originSlotExhausted = isSlotActivelyExhausted(
    {
      agent: duty.originAgent,
      provider: duty.originProvider,
      ...(duty.originModel && { model: duty.originModel }),
    },
    rawExhaustions,
    nowMs,
  );
  const bypassCooldownCheck =
    Boolean(options.fromRecoveryEvent) && options.recoveryEventReason !== 'expired';
  if (!bypassCooldownCheck && originSlotExhausted && activeExhaustion) {
    const expMs = Date.parse(activeExhaustion.expiresAt);
    const nextCheckAt =
      Number.isFinite(expMs) && expMs > nowMs ? new Date(expMs).toISOString() : null;
    if (duty.nextRecoveryCheckAt !== nextCheckAt) {
      const updated = await ctx.store.updateDuty(
        duty.id,
        {
          nextRecoveryCheckAt: nextCheckAt,
          updatedAt: ctx.nowIso(),
        },
        casExpected,
      );
      if (updated) ctx.scheduleRecoveryCheck();
    }
    return;
  }

  const switchedMs = Date.parse(duty.switchedAt);
  const hysteresisMs = policy.hysteresisMinutes * 60_000;
  const dueMs = switchedMs + hysteresisMs;
  if (Number.isFinite(switchedMs) && nowMs < dueMs) {
    const updated = await ctx.store.updateDuty(
      duty.id,
      {
        nextRecoveryCheckAt: new Date(dueMs).toISOString(),
        updatedAt: ctx.nowIso(),
      },
      casExpected,
    );
    if (updated) ctx.scheduleRecoveryCheck();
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
      remainingPercent = extractRemainingPercent(overview, duty.originAgent, duty.originProvider);
    } catch (err) {
      quotaReadFailed = true;
      ctx.host.log('debug', 'pier.standby.quota_overview_unavailable', {
        dutyId: duty.id,
        code: err instanceof PierError ? err.code : 'quota_overview_failed',
      });
    }
  }
  if (remainingPercent === undefined && !quotaReadFailed && !options.fromRecoveryEvent) {
    const cached = ctx.observedRecoveryProofs.get(duty.originChannelKey);
    if (cached && nowMs - cached.observedAtMs <= OBSERVED_RECOVERY_PROOF_TTL_MS) {
      remainingPercent = cached.remainingPercent;
    }
  }

  const deferCheck = async () => {
    const updated = await ctx.store.updateDuty(
      duty.id,
      {
        nextRecoveryCheckAt: new Date(nowMs + RECOVERY_RETRY_DELAY_MS).toISOString(),
        updatedAt: ctx.nowIso(),
      },
      casExpected,
    );
    if (updated) ctx.scheduleRecoveryCheck();
  };

  if (remainingPercent !== undefined && remainingPercent < policy.recoveryMinRemainPct) {
    await deferCheck();
    return;
  }
  if (quotaReadFailed && policy.recoveryMinRemainPct > 0) {
    await deferCheck();
    return;
  }
  // V5 QA-5.7 / QA-5.8: Whenever recoveryMinRemainPct > 0, missing or non-finite
  // remainingPercent MUST NEVER promote a duty to origin_recovered regardless of
  // returnMode or recovery event reason.
  const missingRequiredRemainPct =
    policy.recoveryMinRemainPct > 0 && remainingPercent === undefined;
  if (missingRequiredRemainPct) {
    await deferCheck();
    return;
  }

  // Fail-closed: only proceed when standby session is positively confirmed idle.
  const idleState = await readSessionIdleState(ctx, duty.standbySessionId);
  if (idleState !== 'idle') {
    await deferCheck();
    return;
  }

  const nowIso = ctx.nowIso();
  const updated = await ctx.store.updateDuty(
    duty.id,
    {
      status: 'origin_recovered',
      recoveredAt: nowIso,
      dismissedReturnAt: null,
      nextRecoveryCheckAt: null,
      updatedAt: nowIso,
    },
    casExpected,
  );
  if (!updated) return;

  await ctx.recordEvent({
    kind: 'origin_recovered',
    dutyId: updated.id,
    sessionId: updated.standbySessionId,
    ...(updated.matterId && { matterId: updated.matterId }),
    originChannelKey: updated.originChannelKey,
    targetChannelKey: updated.standbyChannelKey,
    reason: 'quota_recovered',
    ...(remainingPercent !== undefined && { detail: `remainingPct=${remainingPercent}` }),
  });
  ctx.publishChange(
    'standby.origin_recovered',
    {
      dutyId: updated.id,
      status: updated.status,
      standbySessionId: updated.standbySessionId,
      originLabel: updated.originLabel,
    },
    updated.standbySessionId,
    updated.id,
  );
  ctx.scheduleRecoveryCheck();

  if (policy.returnMode === 'auto_idle') {
    await executeReturnToOrigin(ctx, { dutyId: updated.id });
  }
}

export class StandbyRecoveryDriver {
  private readonly ctx: StandbyEngineContext;
  private unsubscribeGroup?: () => void;
  private timerHandle: unknown;
  private closed = false;
  private processing: Promise<void> | undefined;
  private scheduleSeq = 0;

  constructor(ctx: StandbyEngineContext) {
    this.ctx = ctx;
  }

  // Core owns membership. A user can switch or dissolve the group while this plugin is absent.
  async reconcileGroups(): Promise<void> {
    const { host, store, now } = this.ctx;
    const groups = host.sessionGroups;
    if (!groups) return;
    const convergeDuty = async (
      duty: StandbyDuty,
      returned: boolean,
      extraSessions: readonly string[] = [],
    ) => {
      if (duty.status !== 'on_duty' && duty.status !== 'origin_recovered') return;
      const updatedAt = new Date(now()).toISOString();
      const updated = await store.updateDuty(
        duty.id,
        {
          updatedAt,
          status: returned ? 'returned' : 'cancelled',
          ...(returned && { returnedAt: updatedAt }),
          lastReason: '会话组已手动切换或解散',
          nextRecoveryCheckAt: null,
        },
        { status: duty.status, standbySessionId: duty.standbySessionId, updatedAt: duty.updatedAt },
      );
      if (updated) {
        await store.deleteRedirectsForSessions([
          duty.originSessionId,
          duty.standbySessionId,
          ...extraSessions,
        ]);
      }
    };
    const reconcile = async (duty: StandbyDuty) => {
      if (!duty.groupId || (duty.status !== 'on_duty' && duty.status !== 'origin_recovered'))
        return;
      const current = await groups.getByGroupId(duty.groupId);
      if (current?.activeSessionId === duty.standbySessionId) return;
      const returned = current?.activeSessionId === duty.originSessionId;
      await convergeDuty(duty, returned);
    };
    for (const duty of await store.listActiveGroupDuties()) await reconcile(duty);
    this.unsubscribeGroup?.();
    this.unsubscribeGroup = host.registerSessionGroupSwitchHook?.({
      onSwitched: async ({ groupId, fromSessionId, toSessionId }) => {
        const matched = new Map<string, StandbyDuty>();
        const byFrom = await store.getActiveDutyBySession(fromSessionId);
        if (byFrom && byFrom.groupId === groupId && byFrom.status !== 'switching') {
          matched.set(byFrom.id, byFrom);
        }
        for (const groupDuty of await store.listActiveGroupDuties()) {
          if (groupDuty.groupId === groupId && groupDuty.status !== 'switching') {
            matched.set(groupDuty.id, groupDuty);
          }
        }
        if (matched.size === 0) return;
        for (const duty of matched.values()) {
          if (toSessionId === duty.standbySessionId) continue;
          await convergeDuty(duty, toSessionId === duty.originSessionId);
        }
        await this.scheduleNext();
      },
      onDissolved: async ({ groupId, promotedSessionId, previousMemberSessionIds }) => {
        const matched = new Map<string, StandbyDuty>();
        for (const groupDuty of await store.listActiveGroupDuties()) {
          if (groupDuty.groupId === groupId && groupDuty.status !== 'switching') {
            matched.set(groupDuty.id, groupDuty);
          }
        }
        for (const sessionId of previousMemberSessionIds) {
          const bySession = await store.getActiveDutyBySession(sessionId);
          if (bySession && bySession.status !== 'switching') {
            matched.set(bySession.id, bySession);
          }
        }
        const redirectTargets = new Set<string>(previousMemberSessionIds);
        for (const duty of matched.values()) {
          redirectTargets.add(duty.originSessionId);
          redirectTargets.add(duty.standbySessionId);
          await convergeDuty(duty, promotedSessionId === duty.originSessionId, [
            ...previousMemberSessionIds,
          ]);
        }
        await store.deleteRedirectsForSessions([...redirectTargets]);
        await this.scheduleNext();
      },
    });
  }

  private clearTimer(): void {
    if (this.timerHandle !== undefined) {
      this.ctx.scheduler.clearTimeout(this.timerHandle);
      this.timerHandle = undefined;
    }
  }

  async scheduleNext(): Promise<void> {
    if (this.closed) return;
    const seq = ++this.scheduleSeq;
    this.clearTimer();

    const [pending, workerDuty, switchingSample] = await Promise.all([
      this.ctx.store.listPendingRecoveryDuties(),
      this.ctx.store.getWorkerStandby(),
      this.ctx.store.listSwitchingDuties({ limit: 1 }),
    ]);
    if (this.closed || seq !== this.scheduleSeq) return;

    let earliestMs = Number.POSITIVE_INFINITY;
    for (const duty of pending) {
      if (!duty.nextRecoveryCheckAt) continue;
      const ms = Date.parse(duty.nextRecoveryCheckAt);
      if (Number.isFinite(ms) && ms < earliestMs) {
        earliestMs = ms;
      }
    }
    if (workerDuty?.status === 'on_duty' && workerDuty.nextRecoveryCheckAt) {
      const ms = Date.parse(workerDuty.nextRecoveryCheckAt);
      if (Number.isFinite(ms) && ms < earliestMs) {
        earliestMs = ms;
      }
    }
    if (switchingSample.length > 0) {
      const retryMs = this.ctx.now() + IN_FLIGHT_SWITCH_RETRY_DELAY_MS;
      if (retryMs < earliestMs) {
        earliestMs = retryMs;
      }
    }
    if (!Number.isFinite(earliestMs)) return;

    const delayMs = Math.min(Math.max(0, earliestMs - this.ctx.now()), MAX_RECOVERY_TIMER_DELAY_MS);
    this.timerHandle = this.ctx.scheduler.setTimeout(() => {
      this.timerHandle = undefined;
      void this.processDue().catch((err) => {
        this.ctx.host.log('warn', 'pier.standby.recovery_timer_failed', {
          code: err instanceof PierError ? err.code : 'recovery_timer_failed',
        });
      });
    }, delayMs);
  }

  async processDue(): Promise<void> {
    if (this.closed) return;
    if (this.processing) {
      await this.processing;
      return;
    }
    const run = (async () => {
      const switchingSample = await this.ctx.store.listSwitchingDuties({ limit: 1 });
      if (!this.closed && switchingSample.length > 0) {
        try {
          await recoverPendingSwitches(this.ctx);
        } catch (err) {
          this.ctx.host.log('warn', 'pier.standby.due_switching_recovery_failed', {
            code: err instanceof PierError ? err.code : 'due_switching_recovery_failed',
          });
        }
      }
      const [policy, pending, workerDuty] = await Promise.all([
        this.ctx.store.getPolicy(),
        this.ctx.store.listPendingRecoveryDuties(),
        this.ctx.store.getWorkerStandby(),
      ]);
      const nowMs = this.ctx.now();
      for (const duty of pending) {
        if (this.closed) break;
        if (!duty.nextRecoveryCheckAt) continue;
        const dueMs = Date.parse(duty.nextRecoveryCheckAt);
        if (Number.isFinite(dueMs) && dueMs > nowMs) continue;
        try {
          await evaluateDutyRecovery(this.ctx, duty, policy);
        } catch (err) {
          this.ctx.host.log('warn', 'pier.standby.due_recovery_evaluate_failed', {
            dutyId: duty.id,
            code: err instanceof PierError ? err.code : 'due_recovery_failed',
          });
        }
      }
      if (!this.closed && workerDuty?.status === 'on_duty' && workerDuty.nextRecoveryCheckAt) {
        const dueMs = Date.parse(workerDuty.nextRecoveryCheckAt);
        if (!Number.isFinite(dueMs) || dueMs <= nowMs) {
          try {
            await evaluateWorkerStandbyRecovery(this.ctx, workerDuty, policy);
          } catch (err) {
            this.ctx.host.log('warn', 'pier.standby.due_worker_recovery_failed', {
              dutyId: workerDuty.id,
              code: err instanceof PierError ? err.code : 'due_worker_recovery_failed',
            });
          }
        }
      }
    })();
    this.processing = run;
    try {
      await run;
    } finally {
      if (this.processing === run) this.processing = undefined;
      if (!this.closed) {
        await this.scheduleNext();
      }
    }
  }

  close(): void {
    this.unsubscribeGroup?.();
    this.closed = true;
    this.scheduleSeq += 1;
    this.clearTimer();
  }
}
