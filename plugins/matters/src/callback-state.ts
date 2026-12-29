import { EventEmitter } from 'node:events';
import { z } from 'zod';
import { PierError, type Receipt, type SessionTurnFailure } from '@ai-pier/core';
import { isTransientCallbackFailure } from './callback-errors.ts';
import { childRound, type ChildRound } from './child-round.ts';
import { advanceStallProgress } from './stall-watchdog.ts';
import {
  closeReasonSchema,
  encodeRearmMeta,
  parseRearmMeta,
  type DelegationCloseReason,
  type DelegationRearmMeta,
} from './rearm-meta.ts';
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
});
type Delivery = z.infer<typeof deliverySchema>;

// Store metadata is intentionally absent from the wire representation of a delegation.
const metadata = Symbol('callback');
type Callback = {
  revision: number;
  delivery?: Delivery;
  deferredDelivery?: Delivery;
  child?: ChildRound;
  closeReason?: DelegationCloseReason;
  rearmMeta?: DelegationRearmMeta;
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

export function storedDelegation(row: DelegationRow, delegation: MatterDelegation) {
  const revision = z.int().nonnegative().parse(Number(row.callback_revision));
  const record =
    row.callback_json === null ? undefined : stored.parse(JSON.parse(row.callback_json));
  const parsedCloseReason =
    row.close_reason != null ? closeReasonSchema.safeParse(row.close_reason) : undefined;
  const closeReason = parsedCloseReason?.success ? parsedCloseReason.data : undefined;
  const rearmMeta = parseRearmMeta(row.rearm_meta_json);
  return Object.defineProperty(delegation, metadata, {
    value: {
      revision,
      ...record,
      ...(closeReason && { closeReason }),
      ...(rearmMeta && { rearmMeta }),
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
  const claims: { id: string; digest?: string; child: string; json: string }[] = [];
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
    if (delivery) {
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
    const state: Delivery = {
      phase: 'sending',
      requestId: batch.requestId,
      attempt: delivery?.attempt ?? 0,
    };
    claims.push({
      id: d.id,
      digest: candidate.digest,
      child: d.childSessionId,
      json: encode(state, callback(d).child)!,
    });
  }
  return claims;
}

export type CallbackSignal =
  | { kind: 'ack'; receipt: Receipt }
  | { kind: 'terminal'; event: ReviewTerminal }
  | { kind: 'unconfirmed'; code: string }
  | { kind: 'failure'; code: string; busyLimit?: number }
  | { kind: 'abort_ineligible'; requestId: string; attempt: number };

function matches(delivery: Delivery, event: ReviewTerminal) {
  if (event.requestId && event.requestId !== delivery.requestId) return false;
  if (event.turnId && delivery.turnId && event.turnId !== delivery.turnId) return false;
  return (
    event.requestId === delivery.requestId ||
    Boolean(event.turnId && event.turnId === delivery.turnId)
  );
}

type Change = { patch: DelegationTransitionPatch; delivery?: Delivery };
function finish(d: MatterDelegation, delivery: Delivery, event: ReviewTerminal): Change {
  // Keep the correlated terminal until the child is known to be quiescent.
  // A genuine new child round replaces this generation and its evidence.
  if (event.type === 'turn.completed' && childBusy(d)) {
    return { delivery: { ...delivery, early: event }, patch: {} };
  }
  const review = { ...delivery, early: undefined, turnId: delivery.turnId ?? event.turnId };
  if (event.type === 'turn.completed') {
    return {
      delivery: review,
      patch: { status: 'completed', pendingCallback: false, closeReason: 'auto_idle' },
    };
  }
  return {
    delivery: { ...review, phase: 'stopped' },
    patch: {
      lastSummary: `主控验收轮次未成功结束（${event.type}），请人工核对。请求 ${delivery.requestId}`,
    },
  };
}

function observe(d: MatterDelegation, signal: CallbackSignal): Change | undefined {
  const { delivery } = callback(d);
  if (
    !delivery ||
    d.pendingCallback ||
    (d.status !== 'reviewing' && d.status !== 'waiting-approval') ||
    delivery.phase === 'busy' ||
    delivery.phase === 'retry_wait' ||
    delivery.phase === 'stopped' ||
    delivery.phase === 'supervisor_unavailable'
  )
    return;
  const { requestId, attempt } = delivery;
  if (signal.kind === 'terminal') {
    const { event } = signal;
    if (
      d.status !== 'reviewing' ||
      (!event.requestId && !event.turnId) ||
      (event.requestId && event.requestId !== requestId)
    )
      return;
    if (delivery.phase === 'delivered') {
      return matches(delivery, event) ? finish(d, delivery, event) : undefined;
    }
    // Native completion can precede the journal acknowledgement. Never infer
    // acceptance from the event alone or replace a request-scoped observation.
    if (
      delivery.early &&
      (delivery.early.requestId || (!event.requestId && delivery.early.turnId === event.turnId))
    )
      return;
    return { delivery: { ...delivery, early: event }, patch: {} };
  }
  if (signal.kind === 'abort_ineligible') {
    if (
      delivery.requestId !== signal.requestId ||
      delivery.attempt !== signal.attempt ||
      (delivery.phase !== 'sending' && delivery.phase !== 'unconfirmed')
    ) {
      return;
    }
    return { delivery: undefined, patch: { pendingCallback: true } };
  }
  if (delivery.phase === 'delivered') return;
  if (
    signal.kind === 'ack' &&
    (!signal.receipt.sessionId || signal.receipt.sessionId === d.supervisorSessionId)
  ) {
    const { turnStatus } = signal.receipt;
    const turnId = signal.receipt.queuedId ? undefined : signal.receipt.turnId;
    const ack: Delivery = { requestId, attempt, phase: 'delivered', ...(turnId && { turnId }) };
    if (turnStatus === 'failed') return finish(d, ack, { type: 'turn.failed', requestId });
    if (delivery.early && matches(ack, delivery.early)) return finish(d, ack, delivery.early);
    return {
      delivery: ack,
      patch:
        !turnId && d.status === 'reviewing'
          ? { lastSummary: `主控已接收验收消息，尚无关联轮次，请核对请求 ${requestId}。` }
          : delivery.phase === 'unconfirmed'
            ? { lastSummary: `主控已接收消息，等待关联轮次结束。请求 ${requestId}` }
            : {},
    };
  }
  if (signal.kind !== 'failure') {
    const code = signal.kind === 'ack' ? 'session_mismatch' : signal.code;
    const lastSummary = `主控验收消息送达待核（${code}），请核对请求 ${requestId}，系统不会自动重发。`;
    if (delivery.phase === 'unconfirmed' && d.lastSummary === lastSummary) return;
    return { delivery: { ...delivery, phase: 'unconfirmed' }, patch: { lastSummary } };
  }
  const { code, busyLimit } = signal;
  const isTransient = isTransientCallbackFailure(code);
  if (isTransient && busyLimit !== undefined && attempt < busyLimit) {
    return {
      delivery: {
        phase: code === 'send_in_progress' ? 'busy' : 'retry_wait',
        requestId,
        attempt: attempt + 1,
        ...(code !== 'send_in_progress' && { recoverableCode: code }),
      },
      patch: { pendingCallback: true },
    };
  }
  const reason =
    code === 'delivery_unknown'
      ? `主控验收消息送达状态未知（${code}），请先核对主控会话，再人工查看子会话结果。`
      : `无法自动唤醒主控会话进行验收（${code}），请人工查看子会话结果。`;
  return {
    delivery: isTransient
      ? {
          ...delivery,
          phase: 'supervisor_unavailable',
          recoverableCode: code,
          resumeStatus: d.status,
        }
      : { ...delivery, phase: 'stopped' },
    patch: {
      status: 'needs-human',
      pendingCallback: false,
      escalation: {
        reason: reason + ' 请求 ' + requestId,
        raisedBy: 'system',
        raisedAt: new Date().toISOString(),
      },
      bumpEscalationRevision: true,
    },
  };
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
  const change: Change | undefined = input.observation
    ? observe(current, input.observation)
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
