import { PierError, parsePeerMessageEnvelope, type Activity, type Receipt } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import {
  callback,
  delegationCloseReason,
  delegationRearmMeta,
  type DelegationRearmMeta,
} from './callback-state.ts';
import { isTerminalActivityState, type ReviewEvent } from './child-round.ts';
import type { DelegationInput, MatterDelegation, MatterSessionBinding } from './model.ts';
import type { DelegationTransitionPatch, MattersStoreLike } from './store-types.ts';

export type DelegationRearmSenderKind = 'agent' | 'human';

export interface DelegationRearmGeneration {
  delegationId: string;
  status: MatterDelegation['status'];
  autoRounds: number;
  lastReplyId?: string;
  deliveryRequestId?: string;
  completedAt?: string;
}

export interface DelegationAutoRearmEngine {
  sessionEventSequence(sessionId: string): number;
  rearmDelegationAfterSend(params: {
    sessionId: string;
    matterId: string;
    requestId: string;
    seqBeforeSend: number;
    senderKind: DelegationRearmSenderKind;
    captured?: DelegationRearmGeneration;
  }): Promise<MatterDelegation | undefined>;
}

export interface DelegationAutoRearmDeps {
  store: MattersStoreLike;
  host: PierPluginServerHost;
  sessionEventSequence(sessionId: string): number;
  getActivity(sessionId: string): Activity | undefined;
  reconcileChild(
    delegation: MatterDelegation,
    activity: Activity,
    event?: ReviewEvent,
  ): Promise<MatterDelegation>;
  armWatchdog(): void;
  stopped(): boolean;
}

export interface DelegationRearmHumanInput {
  input: DelegationInput;
  terminalDelivery: boolean;
}

export function shouldAttemptDelegationAutoRearm(input: {
  sessionId: string;
  text: string;
  isHumanSend: boolean;
}): boolean {
  // Only skip genuine top-level Matters callback/escalation envelopes; plain references to
  // `<pier-matter-events>` inside rework instructions must still auto-rearm.
  const trimmed = input.text.trimStart();
  if (
    trimmed.startsWith('<pier-matter-events') ||
    trimmed.startsWith('<pier-matter-escalation-alert')
  )
    return false;
  const peer = parsePeerMessageEnvelope(input.text).meta;
  if (peer?.replyMode === 'send-back') return false;
  if (peer?.fromSessionId && peer.fromSessionId === input.sessionId) return false;
  return true;
}

export function composeDeliveredHooks(
  ...hooks: Array<(() => void | Promise<void>) | undefined>
): (() => Promise<void>) | undefined {
  const active = hooks.filter((hook): hook is () => void | Promise<void> => Boolean(hook));
  if (!active.length) return undefined;
  return async () => {
    for (const hook of active) {
      await hook();
    }
  };
}

export async function prepareDelegationAutoRearm(input: {
  sessionId: string;
  matterId: string;
  text: string;
  requestId: string;
  isHumanSend: boolean;
  store: MattersStoreLike;
  engine: DelegationAutoRearmEngine;
}): Promise<(() => Promise<void>) | undefined> {
  if (!shouldAttemptDelegationAutoRearm(input)) return undefined;
  const seqBeforeSend = input.engine.sessionEventSequence(input.sessionId);
  const senderKind: DelegationRearmSenderKind = input.isHumanSend ? 'human' : 'agent';
  const latest = (
    await input.store.listDelegations({
      matterId: input.matterId,
      childSessionId: input.sessionId,
    })
  )[0];
  const captured: DelegationRearmGeneration | undefined = latest
    ? {
        delegationId: latest.id,
        status: latest.status,
        autoRounds: latest.autoRounds,
        lastReplyId: callback(latest).child?.last?.reply,
        deliveryRequestId: callback(latest).delivery?.requestId,
        completedAt: latest.completedAt,
      }
    : undefined;
  return async () => {
    await input.engine.rearmDelegationAfterSend({
      sessionId: input.sessionId,
      matterId: input.matterId,
      requestId: input.requestId,
      seqBeforeSend,
      senderKind,
      captured,
    });
  };
}

/**
 * Unified generation guard applied BEFORE every re-arm branch (`reviewing` AND
 * `completed(auto_idle)`): if a newer round has already produced a reply, advanced
 * `autoRounds`, queued a fresh review delivery, or re-closed at a later `completedAt`,
 * a late `onDelivered` hook from an earlier send MUST never reopen the delegation.
 */
function hasNewerGeneration(
  latest: MatterDelegation,
  captured?: DelegationRearmGeneration,
): boolean {
  if (!captured || captured.delegationId !== latest.id) return false;
  if (latest.autoRounds > captured.autoRounds) return true;
  const latestCb = callback(latest);
  const latestReplyId = latestCb.child?.last?.reply;
  if (latestReplyId && latestReplyId !== captured.lastReplyId) return true;
  if (
    captured.completedAt &&
    latest.status === 'completed' &&
    latest.completedAt &&
    latest.completedAt > captured.completedAt
  ) {
    return true;
  }
  if (
    captured.status === 'reviewing' &&
    latest.status === 'reviewing' &&
    latest.pendingCallback &&
    latestCb.delivery?.requestId !== captured.deliveryRequestId
  ) {
    return true;
  }
  return false;
}

/**
 * Unified single source of truth for auto-rearming a delegation back to `active`
 * whenever either a supervisor/agent or a human delivers a follow-up message to a
 * child whose latest delegation in the active matter is `reviewing` or was auto-closed
 * by `supervisor_review_turn_idle` (`auto_idle`).
 *
 * Enforces in-transaction coordinator eligibility, round budgets, unified generation
 * protection, DAG cycle prevention, reversible queued human re-arm metadata, and
 * replay idempotency.
 */
export async function rearmDelegationOnSend(
  deps: DelegationAutoRearmDeps,
  params: {
    sessionId: string;
    matterId: string;
    requestId: string;
    seqBeforeSend: number;
    senderKind: DelegationRearmSenderKind;
    captured?: DelegationRearmGeneration;
    onlyAutoIdle?: boolean;
    humanInput?: DelegationRearmHumanInput;
  },
): Promise<MatterDelegation | undefined> {
  if (deps.stopped()) return undefined;
  const {
    sessionId,
    matterId,
    requestId,
    seqBeforeSend,
    senderKind,
    captured,
    onlyAutoIdle,
    humanInput,
  } = params;
  const matter = await deps.store.getMatter(matterId);
  if (!matter || matter.status !== 'active') return undefined;

  const binding = await deps.store.getBinding(sessionId);
  if (!binding || binding.matterId !== matter.id || binding.workState === 'archived') {
    return undefined;
  }

  const delegations = await deps.store.listDelegations({
    matterId: matter.id,
    childSessionId: sessionId,
  });
  const latest = delegations[0];
  if (!latest || latest.childSessionId !== sessionId) return undefined;
  if (latest.supervisorSessionId === sessionId) return undefined;

  const supervisorBinding = await deps.store.getBinding(latest.supervisorSessionId);
  if (
    !supervisorBinding ||
    supervisorBinding.matterId !== matter.id ||
    supervisorBinding.role !== 'coordinator' ||
    supervisorBinding.workState === 'archived' ||
    supervisorBinding.handedOverTo
  ) {
    return undefined;
  }

  const latestCallback = callback(latest);
  const existingMeta = delegationRearmMeta(latest);
  if (
    existingMeta?.lastRearmRequestId === requestId ||
    existingMeta?.handledRequestIds?.includes(requestId) ||
    (await deps.store.hasHandledDelegationRequest(latest.id, requestId))
  ) {
    return undefined;
  }

  // Unified generation & round-budget gates BEFORE both `reviewing` and `completed(auto_idle)`.
  if (hasNewerGeneration(latest, captured)) return undefined;
  if (latest.autoRounds >= latest.maxAutoRounds) return undefined;

  if (latest.status === 'reviewing') {
    if (onlyAutoIdle) return undefined;
  } else if (latest.status === 'completed') {
    if (delegationCloseReason(latest) !== 'auto_idle') return undefined;
  } else {
    return undefined;
  }

  const keepRestorable =
    latest.status === 'completed' &&
    senderKind === 'human' &&
    (!humanInput || Boolean(humanInput.input.queuedId));
  const preservedReplyId = latestCallback.child?.last?.reply ?? existingMeta?.lastDeliveredReplyId;
  const nextRearmMeta: DelegationRearmMeta = {
    lastRearmRequestId: requestId,
    rearmedBaseRounds: latest.autoRounds,
    ...(preservedReplyId && { lastDeliveredReplyId: preservedReplyId }),
    ...(keepRestorable && {
      restorableAutoIdle: {
        completedAt: latest.completedAt ?? new Date().toISOString(),
        previousWorkState: binding.workState,
      },
    }),
  };

  let rearmed: MatterDelegation | undefined;
  try {
    rearmed = await deps.store.transitionDelegation(latest.id, {
      expected: latest,
      status: 'active',
      pendingCallback: false,
      rearmRequestId: requestId,
      rearmMeta: nextRearmMeta,
      requireCoordinatorSupervisor: true,
      rejectIfHandledRequestId: requestId,
      ...(humanInput && {
        bumpInputRev: true,
        recordHandledRequestIds: [requestId],
        ...(!humanInput.terminalDelivery && { input: humanInput.input }),
      }),
      child: {
        ...latestCallback.child,
        waiting: true,
        start: undefined,
        deferredReview: undefined,
        terminalDuringSend: undefined,
      },
    });
  } catch (error) {
    if (error instanceof PierError && error.code === 'delegation_cycle') {
      deps.host.log('warn', 'pier.matters.delegation_auto_rearm_skipped_cycle', {
        matterId: matter.id,
        delegationId: latest.id,
        childSessionId: sessionId,
        supervisorSessionId: latest.supervisorSessionId,
        requestId,
      });
      return undefined;
    }
    throw error;
  }
  if (!rearmed) return undefined;

  if (latest.status === 'completed' && binding.role === 'member' && binding.workState === 'done') {
    await deps.store.updateSessionIndex(sessionId, {
      workState: 'active',
      expectedMatterId: matter.id,
    });
  }

  deps.host.log('info', 'pier.matters.delegation_auto_rearmed', {
    matterId: matter.id,
    delegationId: rearmed.id,
    childSessionId: sessionId,
    supervisorSessionId: rearmed.supervisorSessionId,
    previousStatus: latest.status,
    senderKind,
    requestId,
    autoRounds: rearmed.autoRounds,
    maxAutoRounds: rearmed.maxAutoRounds,
  });
  deps.armWatchdog();
  deps.host.notifyWorkspaceChange();

  return reconcileAfterRearm(deps, rearmed, {
    sessionId,
    requestId,
    seqBeforeSend,
    humanInput,
  });
}

async function reconcileAfterRearm(
  deps: DelegationAutoRearmDeps,
  rearmed: MatterDelegation,
  params: {
    sessionId: string;
    requestId: string;
    seqBeforeSend: number;
    humanInput?: DelegationRearmHumanInput;
  },
): Promise<MatterDelegation> {
  const { sessionId, requestId, seqBeforeSend, humanInput } = params;
  if (humanInput?.terminalDelivery && !(await deps.store.hasOpenChildDelegations(sessionId))) {
    return deps.reconcileChild(
      rearmed,
      { state: 'failed' },
      {
        type: 'turn.failed',
        requestId,
        turnId: humanInput.input.turnId,
      },
    );
  }
  if (humanInput?.input.queuedId) return rearmed;
  const activity = deps.getActivity(sessionId);
  if (
    deps.sessionEventSequence(sessionId) > seqBeforeSend &&
    activity &&
    isTerminalActivityState(activity.state) &&
    !(await deps.store.hasOpenChildDelegations(sessionId))
  ) {
    return deps.reconcileChild(rearmed, activity);
  }
  return rearmed;
}

/**
 * Entry point used by `handleHumanSendLifecycle` when no open delegation exists for
 * the child session: on `delivered`, re-arm an `auto_idle` completed delegation if eligible.
 */
export async function handleClosedDelegationHumanDelivered(
  deps: DelegationAutoRearmDeps,
  params: {
    sessionId: string;
    requestId: string;
    rawRequestId: string;
    delivery?: DelegationInput['delivery'];
    textPreview?: string;
    receipt: Receipt;
    seqBeforeSend: number;
  },
): Promise<MatterDelegation | undefined> {
  const binding = await deps.store.getBinding(params.sessionId);
  if (!binding) return undefined;
  const terminalDelivery = params.receipt.turnStatus === 'failed' && !params.receipt.queuedId;
  return rearmDelegationOnSend(deps, {
    sessionId: params.sessionId,
    matterId: binding.matterId,
    requestId: params.requestId,
    seqBeforeSend: params.seqBeforeSend,
    senderKind: 'human',
    onlyAutoIdle: true,
    humanInput: {
      terminalDelivery,
      input: {
        requestId: params.requestId,
        state: 'delivered',
        delivery: params.delivery,
        textPreview: params.textPreview,
        turnId: params.receipt.turnId,
        queuedId: params.receipt.queuedId,
        clientMessageId:
          params.receipt.clientMessageId ??
          (params.rawRequestId !== params.requestId ? params.rawRequestId : undefined),
      },
    },
  });
}

/**
 * Order-independent backfill: if `SendPromptContributor.onDelivered` re-armed a delegation
 * to `active` BEFORE `handleHumanSendLifecycle(delivered)` entered the queue for the same
 * `requestId`, persist the missing `delegation_inputs` record idempotently using
 * `progressOnly: true` so existing `callback_json` delivery state is never wiped, and
 * strictly no-op if the request was already handled/consumed or the delegation advanced.
 */
export async function backfillRearmedHumanInput(
  deps: DelegationAutoRearmDeps,
  delegation: MatterDelegation,
  params: {
    sessionId: string;
    requestId: string;
    rawRequestId: string;
    delivery?: DelegationInput['delivery'];
    textPreview?: string;
    receipt: Receipt;
    seqBeforeSend: number;
  },
): Promise<MatterDelegation | undefined> {
  if (delegation.status !== 'active') return undefined;
  if (callback(delegation).delivery) return undefined;
  const meta = delegationRearmMeta(delegation);
  if (!meta || meta.lastRearmRequestId !== params.requestId) return undefined;
  if (
    meta.handledRequestIds?.includes(params.requestId) ||
    (await deps.store.hasHandledDelegationRequest(delegation.id, params.requestId))
  ) {
    return undefined;
  }
  if (meta.rearmedBaseRounds !== undefined && delegation.autoRounds > meta.rearmedBaseRounds) {
    return undefined;
  }
  const terminalDelivery = params.receipt.turnStatus === 'failed' && !params.receipt.queuedId;
  const input: DelegationInput = {
    requestId: params.requestId,
    state: 'delivered',
    delivery: params.delivery,
    textPreview: params.textPreview,
    turnId: params.receipt.turnId,
    queuedId: params.receipt.queuedId,
    clientMessageId:
      params.receipt.clientMessageId ??
      (params.rawRequestId !== params.requestId ? params.rawRequestId : undefined),
  };
  const nextMeta: DelegationRearmMeta = {
    ...meta,
    ...(!params.receipt.queuedId && { restorableAutoIdle: undefined }),
  };
  const updated = await deps.store.transitionDelegation(delegation.id, {
    expected: delegation,
    progressOnly: true,
    rejectIfHandledRequestId: params.requestId,
    recordHandledRequestIds: [params.requestId],
    ...(!terminalDelivery && { input }),
    bumpInputRev: true,
    clearUnknown: true,
    rearmMeta: nextMeta,
  });
  if (!updated) return undefined;
  deps.host.notifyWorkspaceChange();
  return reconcileAfterRearm(deps, updated, {
    sessionId: params.sessionId,
    requestId: params.requestId,
    seqBeforeSend: params.seqBeforeSend,
    humanInput: { input, terminalDelivery },
  });
}

/**
 * When a queued human send that re-armed an `auto_idle` delegation is cancelled or fails
 * definitively before any turn starts, build the atomic rollback patch to restore the
 * original `completed (auto_idle)` state, `completedAt`, and member `workState`.
 */
export function buildAutoIdleRollbackPatch(
  delegation: MatterDelegation,
  inputs: readonly DelegationInput[],
  nextInput: DelegationInput,
  requestId: string,
): Partial<DelegationTransitionPatch> | undefined {
  if (nextInput.state !== 'failed' || delegation.status !== 'active') return undefined;
  const meta = delegationRearmMeta(delegation);
  const restorable = meta?.restorableAutoIdle;
  if (!restorable) return undefined;
  if (callback(delegation).child?.start) return undefined;
  if (!inputs.every((item) => item.requestId === requestId || item.state === 'failed')) {
    return undefined;
  }
  const restoreMemberWorkState: MatterSessionBinding['workState'] | undefined =
    restorable.previousWorkState === 'done' || restorable.previousWorkState === 'archived'
      ? restorable.previousWorkState
      : undefined;
  return {
    status: 'completed',
    closeReason: 'auto_idle',
    completedAt: restorable.completedAt,
    pendingCallback: false,
    ...(restoreMemberWorkState && { restoreMemberWorkState }),
    rearmMeta: { ...meta, restorableAutoIdle: undefined, pendingReplyTurnId: undefined },
  };
}
