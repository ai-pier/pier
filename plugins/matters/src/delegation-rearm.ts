import { parsePeerMessageEnvelope, type Activity } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import { callback, delegationCloseReason } from './callback-state.ts';
import { isTerminalActivityState, type ReviewEvent } from './child-round.ts';
import type { DelegationInput, MatterDelegation } from './model.ts';
import type { MattersStoreLike } from './store-types.ts';

export type DelegationRearmSenderKind = 'agent' | 'human';

export interface DelegationAutoRearmEngine {
  sessionEventSequence(sessionId: string): number;
  rearmDelegationAfterSend(params: {
    sessionId: string;
    matterId: string;
    requestId: string;
    seqBeforeSend: number;
    senderKind: DelegationRearmSenderKind;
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
  if (input.text.includes('<pier-matter-events')) return false;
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

export function prepareDelegationAutoRearm(input: {
  sessionId: string;
  matterId: string;
  text: string;
  requestId: string;
  isHumanSend: boolean;
  engine: DelegationAutoRearmEngine;
}): (() => Promise<void>) | undefined {
  if (!shouldAttemptDelegationAutoRearm(input)) return undefined;
  const seqBeforeSend = input.engine.sessionEventSequence(input.sessionId);
  const senderKind: DelegationRearmSenderKind = input.isHumanSend ? 'human' : 'agent';
  return async () => {
    await input.engine.rearmDelegationAfterSend({
      sessionId: input.sessionId,
      matterId: input.matterId,
      requestId: input.requestId,
      seqBeforeSend,
      senderKind,
    });
  };
}

/**
 * Unified single source of truth for auto-rearming a delegation back to `active`
 * whenever either a supervisor/agent or a human delivers a follow-up message to a
 * child whose latest delegation in the active matter is `reviewing` or was auto-closed
 * by `supervisor_review_turn_idle` (`auto_idle`).
 *
 * Strictly ignores explicit closures (`explicit`), archive/done/unassign closures,
 * cancelled/paused-by-human/needs-human rows, exhausted auto-round budgets,
 * self-loops, archived/handed-over supervisors, inactive matters, and replayed requestIds.
 */
export async function rearmDelegationOnSend(
  deps: DelegationAutoRearmDeps,
  params: {
    sessionId: string;
    matterId: string;
    requestId: string;
    seqBeforeSend: number;
    senderKind: DelegationRearmSenderKind;
    onlyAutoIdle?: boolean;
    humanInput?: DelegationRearmHumanInput;
  },
): Promise<MatterDelegation | undefined> {
  if (deps.stopped()) return undefined;
  const { sessionId, matterId, requestId, seqBeforeSend, senderKind, onlyAutoIdle, humanInput } =
    params;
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
    supervisorBinding.workState === 'archived' ||
    supervisorBinding.handedOverTo
  ) {
    return undefined;
  }

  const latestCallback = callback(latest);
  if (latestCallback.lastRearmRequestId === requestId) return undefined;

  if (latest.status === 'reviewing') {
    if (onlyAutoIdle) return undefined;
    // Fast-completion guard: if the child already produced a new round during send
    // and ChildReviews already queued a fresh callback, never overwrite it back to active.
    if (deps.sessionEventSequence(sessionId) > seqBeforeSend && latest.pendingCallback) {
      return undefined;
    }
  } else if (latest.status === 'completed') {
    if (delegationCloseReason(latest) !== 'auto_idle') return undefined;
    if (latest.autoRounds >= latest.maxAutoRounds) return undefined;
  } else {
    return undefined;
  }

  const rearmed = await deps.store.transitionDelegation(latest.id, {
    expected: latest,
    status: 'active',
    pendingCallback: false,
    rearmRequestId: requestId,
    ...(humanInput && {
      bumpInputRev: true,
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

  // Fast-completion reconciliation: if the child already reached a terminal state
  // while the send was in flight (before this delivered hook ran), reconcile now
  // against the preserved `child.last` checkpoint so the new reply is never missed
  // and the previous round's reply is never re-delivered.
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
