import { EventEmitter } from 'node:events';
import { z } from 'zod';
import { PierError, type SessionTurnFailure } from '@ai-pier/core';
import { isTransientCallbackFailure } from './callback-errors.ts';
import {
  observeCallbackDelivery,
  type CallbackSignal,
  type ObserveChange,
} from './callback-observe.ts';
import { childRound, type ChildRound } from './child-round.ts';
import { advanceStallProgress } from './stall-watchdog.ts';
import {
  closeReasonSchema,
  encodeRearmMeta,
  parseRearmMeta,
  type DelegationCloseReason,
  type DelegationRearmMeta,
} from './rearm-meta.ts';
export { type CallbackSignal } from './callback-observe.ts';
export {
  delegationCloseReasons,
  encodeRearmMeta,
  MAX_ANCHORED_REPLY_CHARS,
  rearmMetaSchema,
  type DelegationCloseReason,
  type DelegationRearmMeta,
} from './rearm-meta.ts';
import type { MatterDelegation, UpdateDelegationInput } from './model.ts';
import type { DelegationRow, DelegationTransitionPatch } from './store-types.ts';

const terminal = z.object({
  type: z.enum(['turn.completed', 'turn.failed', 'turn.interrupted']),
  requestId: z.string().min(1).optional(),
  turnId: z.string().min(1).optional(),
});
export type ReviewTerminal = z.infer<typeof terminal>;

const resumeStatusSchema = z.enum(['reviewing', 'waiting-approval']);
export type CallbackResumeStatus = z.infer<typeof resumeStatusSchema>;

const deliverySchema = z.object({
  requestId: z.uuid(),
  attempt: z.int().nonnegative(),
  phase: z.enum([
    'sending',
    'busy',
    'retry_wait',
    'unconfirmed',
    'delivered',
    'stopped',
    'supervisor_unavailable',
  ]),
  turnId: z.string().min(1).optional(),
  early: terminal.optional(),
  recoverableCode: z.string().min(1).optional(),
  resumeStatus: resumeStatusSchema.optional(),
  unconfirmedSince: z.iso.datetime().optional(),
  unconfirmedAttempts: z.int().nonnegative().optional(),
  unconfirmedCode: z.string().min(1).optional(),
  pendingTargetSessionId: z.string().min(1).optional(),
  pendingPayloadText: z.string().min(1).optional(),
  replayRequestId: z.boolean().optional(),
  nativeAccepted: z.boolean().optional(),
});
export type Delivery = z.infer<typeof deliverySchema>;

export type EscalationAlertState = 'claimed' | 'delivered' | 'failed';

// Store metadata is intentionally absent from the wire representation of a delegation.
const metadata = Symbol('callback');
type Callback = {
  revision: number;
  delivery?: Delivery;
  deferredDelivery?: Delivery;
  child?: ChildRound;
  closeReason?: DelegationCloseReason;
  rearmMeta?: DelegationRearmMeta;
  escalationAlertedRevision?: number;
  escalationAlertState?: EscalationAlertState;
  escalationAlertRequestId?: string;
};
// Both stores write the child checkpoint and the callback in one locked update.
// Existing delivery records predate child checkpoints and remain readable.
// Keep `callback_json` strictly compatible with legacy strictObject readers;
// new metadata lives in dedicated nullable columns (`close_reason`, `rearm_meta_json`).
const stored = z.union([
  deliverySchema
    .extend({ child: childRound.optional() })
    .transform(({ child, ...delivery }) => ({ child, delivery })),
  z.strictObject({ child: childRound, deferredDelivery: deliverySchema.optional() }),
]);
function encode(delivery?: Delivery, child?: ChildRound, deferredDelivery?: Delivery) {
  return delivery || child ? JSON.stringify({ ...delivery, child, deferredDelivery }) : null;
}

export function delegationCloseReason(d: MatterDelegation): DelegationCloseReason | undefined {
  return callback(d).closeReason;
}

export function delegationRearmMeta(d: MatterDelegation): DelegationRearmMeta | undefined {
  return callback(d).rearmMeta;
}

export function delegationEscalationAlertedRevision(d: MatterDelegation): number | undefined {
  return callback(d).escalationAlertedRevision;
}

export function delegationEscalationAlertState(
  d: MatterDelegation,
): EscalationAlertState | undefined {
  return callback(d).escalationAlertState;
}

export function delegationEscalationAlertRequestId(d: MatterDelegation): string | undefined {
  return callback(d).escalationAlertRequestId;
}

export function storedDelegation(row: DelegationRow, delegation: MatterDelegation) {
  const revision = z.int().nonnegative().parse(Number(row.callback_revision));
  const record =
    row.callback_json === null ? undefined : stored.parse(JSON.parse(row.callback_json));
  const parsedCloseReason =
    row.close_reason != null ? closeReasonSchema.safeParse(row.close_reason) : undefined;
  const closeReason = parsedCloseReason?.success ? parsedCloseReason.data : undefined;
  const rearmMeta = parseRearmMeta(row.rearm_meta_json);
  const rawAlerted =
    row.escalation_alerted_revision !== null && row.escalation_alerted_revision !== undefined
      ? Number(row.escalation_alerted_revision)
      : Number.NaN;
  const escalationAlertedRevision =
    Number.isInteger(rawAlerted) && rawAlerted >= 0 ? rawAlerted : undefined;
  const rawAlertState = row.escalation_alert_state;
  const escalationAlertState: EscalationAlertState | undefined =
    rawAlertState === 'claimed' || rawAlertState === 'delivered' || rawAlertState === 'failed'
      ? rawAlertState
      : escalationAlertedRevision !== undefined
        ? 'delivered'
        : undefined;
  const rawAlertReqId =
    typeof row.escalation_alert_request_id === 'string'
      ? row.escalation_alert_request_id.trim()
      : '';
  const escalationAlertRequestId = rawAlertReqId || undefined;
  return Object.defineProperty(delegation, metadata, {
    value: {
      revision,
      ...record,
      ...(closeReason && { closeReason }),
      ...(rearmMeta && { rearmMeta }),
      ...(escalationAlertedRevision !== undefined && { escalationAlertedRevision }),
      ...(escalationAlertState !== undefined && { escalationAlertState }),
      ...(escalationAlertRequestId !== undefined && { escalationAlertRequestId }),
    },
  });
}

export function callback(d: MatterDelegation): Callback {
  if (!(metadata in d)) throw new Error('Missing delegation callback revision');
  return (d as MatterDelegation & { [metadata]: Callback })[metadata];
}

/**
 * True only when a delegation was escalated by the system solely due to a
 * definite pre-delivery transient supervisor failure and has no active human
 * escalation resolution claim. Manual / child `matter_escalate`, `delivery_unknown`,
 * and permanent failures always return `false`.
 */
export function isRecoverableSupervisorUnavailable(d: MatterDelegation): boolean {
  if (d.status !== 'needs-human') return false;
  if (d.escalation?.raisedBy !== 'system') return false;
  if (d.pendingEscalationClaim) return false;
  const delivery = callback(d).delivery;
  if (delivery?.phase !== 'supervisor_unavailable') return false;
  if (!delivery.recoverableCode || !isTransientCallbackFailure(delivery.recoverableCode)) {
    return false;
  }
  return delivery.resumeStatus === 'reviewing' || delivery.resumeStatus === 'waiting-approval';
}

// A claim blocks its original supervisor until an explicit change removes it.
// Read the owner under the write lock, then notify only after commit. Pending
// rows remain the source of work, including when another process restarts.
function blockingSupervisor(d: MatterDelegation) {
  const phase = callback(d).delivery?.phase;
  return phase === 'sending' || phase === 'unconfirmed' ? d.supervisorSessionId : undefined;
}

export class CallbackReleases extends EventEmitter<{ released: [supervisor: string] }> {
  committed(supervisor: string | undefined) {
    if (supervisor !== undefined) this.emit('released', supervisor);
  }
}

// Progress notes and limit edits do not reassign the work or invalidate
// evidence. Resetting the round counter is a new generation even at zero.
export function callbackAfterEdit(current: MatterDelegation, input: UpdateDelegationInput) {
  const {
    revision,
    delivery,
    deferredDelivery,
    child,
    closeReason: currentCloseReason,
    rearmMeta: currentRearmMeta,
  } = callback(current);
  const supervisorChanged =
    input.supervisorSessionId !== undefined &&
    input.supervisorSessionId.trim() !== current.supervisorSessionId;
  const recoverOnRebind =
    supervisorChanged &&
    input.status === undefined &&
    input.escalation === undefined &&
    isRecoverableSupervisorUnavailable(current);
  const finalStatus = recoverOnRebind ? delivery!.resumeStatus! : (input.status ?? current.status);
  const nextCloseReason: DelegationCloseReason | undefined =
    finalStatus !== 'completed'
      ? undefined
      : input.status === 'completed'
        ? 'explicit'
        : currentCloseReason;
  const closeReasonChanged = nextCloseReason !== currentCloseReason;
  const changed =
    supervisorChanged ||
    (input.status !== undefined && input.status !== current.status) ||
    closeReasonChanged ||
    (input.goal !== undefined && input.goal.trim() !== current.goal) ||
    (input.acceptanceCriteria !== undefined &&
      input.acceptanceCriteria.trim() !== (current.acceptanceCriteria ?? '')) ||
    input.resetAutoRounds ||
    input.escalation !== undefined;
  const preserveRecoverable =
    !recoverOnRebind &&
    !supervisorChanged &&
    input.status === undefined &&
    input.escalation === undefined &&
    isRecoverableSupervisorUnavailable(current);
  const nextRearmMeta: DelegationRearmMeta | undefined =
    input.resetAutoRounds || finalStatus === 'completed' || finalStatus === 'cancelled'
      ? undefined
      : currentRearmMeta
        ? {
            ...currentRearmMeta,
            ...(changed && { restorableAutoIdle: undefined, pendingReplyTurnId: undefined }),
          }
        : undefined;
  return {
    released: recoverOnRebind
      ? input.supervisorSessionId!.trim()
      : changed
        ? blockingSupervisor(current)
        : undefined,
    revision: changed ? revision + 1 : revision,
    json: encode(
      changed && !preserveRecoverable ? undefined : delivery,
      input.resetAutoRounds ? undefined : child,
      changed ? undefined : deferredDelivery,
    ),
    closeReason: nextCloseReason ?? null,
    rearmMetaJson: encodeRearmMeta(nextRearmMeta),
    ...(recoverOnRebind && { recoveredStatus: delivery!.resumeStatus! }),
  };
}

export interface CallbackCandidate {
  delegation: MatterDelegation;
  finalReply?: string;
  digest?: string;
  lastFailure?: SessionTurnFailure;
}
export interface CallbackBatch {
  supervisor: string;
  requestId: string;
  candidates: CallbackCandidate[];
  /**
   * Optional deterministic envelope formatter invoked under the claim lock against the
   * exact claimed subset so `pendingTargetSessionId` + `pendingPayloadText` persist
   * atomically with `phase: 'sending'`.
   */
  formatEnvelope?: (claimed: readonly MatterDelegation[], requestId: string) => string;
  /**
   * Pre-rendered exact payload text when replaying an unconfirmed `operation_not_found`
   * batch under its original `requestId`.
   */
  replayPayloadText?: string;
}

export function childBusy(d: MatterDelegation) {
  return (
    d.status === 'reviewing' &&
    (callback(d).child?.waiting ||
      d.lastChildActivity === 'running' ||
      Boolean(delegationRearmMeta(d)?.pendingReplyTurnId))
  );
}

export function claimable(batch: CallbackBatch, current: MatterDelegation[]) {
  const candidates = new Map(batch.candidates.map((c) => [c.delegation.id, c]));
  const isReplay = batch.replayPayloadText !== undefined;
  const matched: Array<{
    delegation: MatterDelegation;
    candidate: CallbackCandidate;
    delivery?: Delivery;
  }> = [];
  for (const d of current) {
    const { delivery, revision } = callback(d);
    if (blockingSupervisor(d) !== undefined) return [];
    const candidate = candidates.get(d.id);
    const sealedBudgetPending =
      d.status === 'reviewing' &&
      d.pendingCallback &&
      d.autoRounds >= d.maxAutoRounds &&
      Boolean(callback(d).child?.last?.reply);
    if (
      !candidate ||
      d.supervisorSessionId !== batch.supervisor ||
      !d.pendingCallback ||
      (childBusy(d) && !sealedBudgetPending) ||
      (d.status !== 'reviewing' && d.status !== 'waiting-approval') ||
      candidate.delegation.inputRev !== d.inputRev ||
      callback(candidate.delegation).revision !== revision
    )
      continue;
    if (isReplay) {
      if (
        !delivery ||
        delivery.replayRequestId !== true ||
        (delivery.phase !== 'retry_wait' && delivery.phase !== 'busy') ||
        delivery.requestId !== batch.requestId ||
        delivery.pendingTargetSessionId !== batch.supervisor ||
        delivery.pendingPayloadText !== batch.replayPayloadText
      ) {
        continue;
      }
      const candidateDelivery = callback(candidate.delegation).delivery;
      if (
        candidateDelivery?.phase !== delivery.phase ||
        candidateDelivery.requestId !== delivery.requestId ||
        candidateDelivery.attempt !== delivery.attempt
      )
        continue;
    } else if (delivery) {
      if (delivery.replayRequestId) continue;
      if (delivery.phase === 'busy' || delivery.phase === 'retry_wait') {
        const candidateDelivery = callback(candidate.delegation).delivery;
        if (
          candidateDelivery?.phase !== delivery.phase ||
          candidateDelivery.requestId !== delivery.requestId ||
          candidateDelivery.attempt !== delivery.attempt
        )
          continue;
      } else {
        continue;
      }
    }
    matched.push({ delegation: d, candidate, delivery });
  }
  if (!matched.length) return [];
  const payloadText =
    batch.replayPayloadText ??
    batch.formatEnvelope?.(
      matched.map((m) => m.delegation),
      batch.requestId,
    );
  return matched.map(({ delegation: d, candidate, delivery }) => {
    const state: Delivery = {
      phase: 'sending',
      requestId: batch.requestId,
      attempt: delivery?.attempt ?? 0,
      ...(payloadText && {
        pendingTargetSessionId: batch.supervisor,
        pendingPayloadText: payloadText,
      }),
      ...(isReplay && { replayRequestId: true }),
    };
    return {
      id: d.id,
      digest: candidate.digest,
      child: d.childSessionId,
      json: encode(state, callback(d).child)!,
    };
  });
}

// Called under the delegation write lock. A normal state transition starts a new
// generation. An observation belongs only to the exact claimed generation.
export function transition(current: MatterDelegation, input: DelegationTransitionPatch) {
  const {
    revision,
    deferredDelivery,
    closeReason: currentCloseReason,
    rearmMeta: currentRearmMeta,
  } = callback(current);
  // Replay idempotency: never re-apply the same auto-rearm requestId twice.
  if (input.rearmRequestId && currentRearmMeta?.lastRearmRequestId === input.rearmRequestId) return;
  // Both stores call this with the current row locked. A resolution claim
  // can arrive without changing the callback revision read by the route.
  if (
    current.pendingEscalationClaim &&
    (input.status === 'active' || input.status === 'paused-by-human')
  )
    throw new PierError('escalation_resolve_in_progress', '已有拍板操作正在处理中。', 409);
  // Never auto-recover a delegation while a human escalation claim is in flight.
  if (
    current.pendingEscalationClaim &&
    current.status === 'needs-human' &&
    (input.status === 'reviewing' || input.status === 'waiting-approval')
  )
    return;
  if (
    input.expected &&
    (input.expected.id !== current.id ||
      input.expected.inputRev !== current.inputRev ||
      callback(input.expected).revision !== revision)
  )
    return;
  if (input.observation) {
    const expected = input.expected && callback(input.expected).delivery;
    const currentDelivery = callback(current).delivery;
    if (
      !expected ||
      expected.requestId !== currentDelivery?.requestId ||
      expected.attempt !== currentDelivery.attempt
    )
      return;
  }
  const change: ObserveChange | undefined = input.observation
    ? observeCallbackDelivery(
        current,
        callback(current).delivery,
        input.observation,
        childBusy(current),
      )
    : { patch: input };
  if (!change) return;
  const { patch } = change;
  // A transient activity observation cannot drop an outstanding claim,
  // invalidate its receipt or release the supervisor queue.
  const child = patch.child ?? callback(current).child;
  const status = patch.status ?? current.status;
  // Suspend the old receipt outside the claimable generation. Only a definite
  // failure restores it; a confirmed new input invalidates it.
  const suspended =
    status === 'active' && child?.deferredReview !== undefined
      ? (deferredDelivery ?? callback(current).delivery)
      : undefined;
  const delivery = input.progressOnly
    ? callback(current).delivery
    : patch.input?.state === 'failed' && status === 'reviewing'
      ? deferredDelivery
      : change.delivery;
  const escalationRevision = current.escalationRevision + (patch.bumpEscalationRevision ? 1 : 0);
  let escalation = patch.escalation === undefined ? current.escalation : patch.escalation;
  if (patch.bumpEscalationRevision && escalation)
    escalation = { ...escalation, escalationRevision };
  const now = new Date().toISOString();
  const pending =
    (status === 'reviewing' || status === 'waiting-approval') &&
    (patch.pendingCallback ?? current.pendingCallback);
  const pendingSince = pending
    ? current.pendingCallback
      ? (current.pendingSince ?? now)
      : now
    : null;
  let stallWatchdog = current.stallWatchdog;
  if (patch.stallWatchdog !== undefined) {
    stallWatchdog = patch.stallWatchdog ?? undefined;
  } else if (patch.bumpInputRev) {
    stallWatchdog = advanceStallProgress(current.stallWatchdog, now, 'input');
  } else if (status === 'active' && current.status !== 'active') {
    stallWatchdog = advanceStallProgress(current.stallWatchdog, now, 'resumed');
  } else if (status === 'reviewing' && patch.child?.last) {
    stallWatchdog = advanceStallProgress(current.stallWatchdog, now, 'turn_completed');
  }
  const closeReason: DelegationCloseReason | undefined =
    status === 'completed'
      ? (patch.closeReason ?? (current.status === 'completed' ? currentCloseReason : undefined))
      : undefined;
  let nextRearmMeta: DelegationRearmMeta | undefined =
    patch.rearmMeta === null
      ? undefined
      : patch.rearmMeta !== undefined
        ? patch.rearmMeta
        : currentRearmMeta;
  if (patch.rearmRequestId) {
    nextRearmMeta = { ...nextRearmMeta, lastRearmRequestId: patch.rearmRequestId };
  }
  // Once a genuine turn starts, finishes to review, or reaches a terminal/manual state,
  // drop any queued rollback voucher; preserve `pendingReplyTurnId` during progressOnly
  // and supervisor observation writes (e.g. `delivery.early`) while staying in `reviewing`.
  const clearPendingReplyTurnId =
    status === 'completed' ||
    status === 'cancelled' ||
    status === 'needs-human' ||
    status === 'paused-by-human' ||
    (status !== 'active' &&
      !input.progressOnly &&
      !input.observation &&
      !patch.rearmMeta?.pendingReplyTurnId);
  if (
    nextRearmMeta &&
    (status === 'reviewing' ||
      status === 'completed' ||
      status === 'cancelled' ||
      status === 'needs-human' ||
      status === 'paused-by-human' ||
      Boolean(patch.child?.start))
  ) {
    nextRearmMeta = {
      ...nextRearmMeta,
      restorableAutoIdle: undefined,
      ...(clearPendingReplyTurnId && { pendingReplyTurnId: undefined }),
    };
  }
  const completedAt =
    status === 'completed' || status === 'cancelled'
      ? (patch.completedAt ?? current.completedAt ?? now)
      : null;
  const closeReasonChanged = closeReason !== currentCloseReason;
  return {
    status,
    autoRounds: patch.autoRounds ?? current.autoRounds,
    activity: patch.lastChildActivity ?? current.lastChildActivity ?? null,
    summary: patch.lastSummary ?? current.lastSummary ?? null,
    escalation: escalation ? JSON.stringify(escalation) : null,
    escalationRevision,
    clearClaim: Boolean(patch.bumpEscalationRevision) || status !== 'needs-human',
    pending,
    pendingSince,
    now,
    completedAt,
    released: input.observation || input.progressOnly ? undefined : blockingSupervisor(current),
    revision:
      (input.observation || input.progressOnly) && current.status === status && !closeReasonChanged
        ? revision
        : revision + 1,
    json: encode(delivery, child, suspended),
    closeReason: closeReason ?? null,
    rearmMetaJson: encodeRearmMeta(nextRearmMeta),
    stallWatchdogJson: stallWatchdog ? JSON.stringify(stallWatchdog) : null,
  };
}
