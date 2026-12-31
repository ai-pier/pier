import { z } from 'zod';
import {
  hasWaiting,
  turnFailureKinds,
  type Activity,
  type Detail,
  type PierEvent,
  type SessionTurnFailure,
} from '@ai-pier/core';
import type { DelegationInput } from './model.ts';
import {
  currentTurnFinalReply,
  extractToolOnlySummary,
  isFinalAssistantMessage,
  isHistoricalTurnReplay,
  isMismatchedInFlightStart,
  isProvenToolOnlyCompletion,
  isSlidOutConsumed,
  isTerminalReviewEvent,
  rememberReviewedTurns,
  resolveCurrentTurnId,
  turnCompletionInfo,
} from './child-round-window.ts';

export {
  extractToolOnlySummary,
  isFinalAssistantMessage,
  isMismatchedInFlightStart,
} from './child-round-window.ts';

const identity = z.string().min(1).optional();
const turnFailureLink = z.object({
  url: z.string().min(1).max(2048),
  label: identity,
});
const turnFailure = z.object({
  kind: z.enum(turnFailureKinds),
  code: identity,
  detail: z.string(),
  links: z.array(turnFailureLink).max(4).optional(),
  resetsAt: identity,
  retryable: z.boolean(),
  observedAt: identity,
  agent: identity,
  providerId: identity,
});
const dispatch = z.object({ turnId: identity, requestId: identity });
const reviewed = dispatch.extend({
  state: z.enum(['idle', 'failed', 'interrupted']),
  reply: identity,
  input: identity,
  historyTurn: identity,
  turnCompletedAt: identity,
  reviewedTurns: z.array(z.string().min(1)).max(32).optional(),
  updatedAt: z.string(),
  failure: turnFailure.optional(),
});

// The last reviewed output and the current dispatch are distinct facts.
// Neither the catalog observation clock nor the callback clock identifies a reply.
export const childRound = z.object({
  last: reviewed.optional(),
  start: dispatch.optional(),
  deferredReview: z.boolean().optional(),
  terminalDuringSend: dispatch.extend({ state: reviewed.shape.state }).optional(),
  waiting: z.boolean().optional(),
});
export type ChildRound = z.infer<typeof childRound>;
export type ReviewEvent = Partial<
  Pick<PierEvent, 'type' | 'messageId' | 'turnId' | 'requestId' | 'lastFailure'>
>;
export type TerminalState = z.infer<typeof reviewed>['state'];

export function isTerminalActivityState(
  state: Activity['state'] | undefined,
): state is TerminalState {
  return state === 'idle' || state === 'failed' || state === 'interrupted';
}

export function eventActivityState(event: PierEvent): Activity['state'] | undefined {
  if (
    (event.type === 'session.activity' || event.type === 'session.discovered') &&
    event.activity
  ) {
    return event.activity.state;
  }
  if (event.type === 'session.failed') return 'failed';
  if (event.type === 'turn.started') return 'running';
  if (event.type === 'turn.completed') return 'idle';
  if (event.type === 'turn.failed') return 'failed';
  if (event.type === 'turn.interrupted') return 'interrupted';
  return undefined;
}

export function isWaitingActivityState(state: Activity['state'] | undefined): boolean {
  return state === 'waiting-approval' || state === 'waiting-input';
}

export function waitingOnActors(activity?: Activity) {
  return activity?.state === 'idle' && hasWaiting(activity);
}

export function isSupervisorBusy(activity?: Activity): boolean {
  return (
    activity?.state === 'running' ||
    isWaitingActivityState(activity?.state) ||
    waitingOnActors(activity)
  );
}

export function blocksReview(activity?: Activity, outcome?: Activity['state']) {
  return (
    activity?.state === 'running' ||
    isWaitingActivityState(activity?.state) ||
    (outcome !== 'failed' && outcome !== 'interrupted' && waitingOnActors(activity))
  );
}

export function newDispatch(event: PierEvent, child?: ChildRound) {
  if (event.type !== 'turn.started' || (!event.turnId && !event.requestId)) return;
  for (const known of [child?.start, child?.last]) {
    if (event.turnId && event.turnId === known?.turnId) return;
    if (event.requestId && event.requestId === known?.requestId) return;
  }
  return { turnId: event.turnId, requestId: event.requestId };
}

function finalAnswer(m: Detail['messages'][number]) {
  return isFinalAssistantMessage(m);
}

// A queue receipt may refer to the currently running (older) turn. Only
// the committed user message identifies the turn which consumed the queue.
export function consumed(input: DelegationInput, detail: Detail | undefined, event?: ReviewEvent) {
  if (input.state !== 'delivered') return false;
  const queued = input.delivery === 'queue' || !!input.queuedId;
  const key = input.clientMessageId ?? input.requestId;
  const source = detail?.messages.find(
    (m) => m.role === 'user' && !m.provisional && m.sourceMessageId === key,
  );
  const directTurn =
    input.turnId ??
    (event?.requestId === input.requestId ||
    (input.clientMessageId !== undefined && event?.requestId === input.clientMessageId)
      ? event.turnId
      : undefined);
  const turnId = source?.turnId ?? (queued ? undefined : directTurn);
  if (!turnId) {
    // A cached terminal can predate this send. On histories without turn IDs,
    // require a committed answer following this specific user message.
    if (!detail) return false;
    if (!source) return !queued && isSlidOutConsumed(input, detail, event);
    return detail.messages.slice(detail.messages.indexOf(source) + 1).some(finalAnswer);
  }
  const turn = detail?.turns?.find((t) => t.id === turnId);
  if (turn) return ['completed', 'failed', 'interrupted'].includes(turn.status);
  if (detail?.messages.some((m) => m.turnId === turnId && finalAnswer(m))) return true;
  if (source && event?.turnId === turnId) return true;
  if (!queued && !source && isSlidOutConsumed(input, detail, event)) return true;
  if (queued || detail?.turns?.length) return false;
  // Some adapters expose the native turn only on the terminal event.
  if (event?.turnId) return event.turnId === turnId;
  const matchesRequest =
    Boolean(event?.requestId) &&
    (event?.requestId === input.requestId ||
      (input.clientMessageId !== undefined && event?.requestId === input.clientMessageId));
  return isTerminalReviewEvent(event) && matchesRequest && !detail?.messages.some((m) => m.turnId);
}

export function reviewOutput(
  state: TerminalState,
  detail: Detail | undefined,
  child?: ChildRound,
  event?: ReviewEvent,
  options?: { requireFreshReply?: boolean; lastDeliveredReplyId?: string; consumedInput?: boolean },
) {
  const explicitTurn = event?.turnId ?? child?.start?.turnId;
  const explicitRequest = event?.requestId ?? child?.start?.requestId;
  const latestTurn = detail?.turns?.at(-1);
  const currentTurnId = resolveCurrentTurnId(detail, latestTurn, explicitTurn);
  const input = detail?.messages.findLast((m) => m.role === 'user' && !m.provisional);
  const rawReply = currentTurnFinalReply(detail, currentTurnId, input);
  const historyTurn = currentTurnId ?? rawReply?.turnId ?? input?.turnId;
  const turnCompletedAt =
    detail && (latestTurn || currentTurnId)
      ? turnCompletionInfo(detail, latestTurn, currentTurnId).iso
      : undefined;
  const last = child?.last;
  const priorReplyId = last?.reply ?? options?.lastDeliveredReplyId;
  // A failed/interrupted round that produced no new final answer MUST NOT inherit any
  // previously delivered reply ID (`FIRST_ANSWER`) — even on repeated failure signals
  // after `last.reply` was cleared on the first failure report.
  const reply =
    state !== 'idle' && priorReplyId && rawReply?.id === priorReplyId ? undefined : rawReply;
  const sameInput = last && last.input === input?.id && last.historyTurn === historyTurn;
  const staleHistoryForExplicitTurn = Boolean(
    explicitTurn && historyTurn && explicitTurn !== historyTurn,
  );
  const explicitTurnConflictsLast = Boolean(
    explicitTurn && last?.turnId && explicitTurn !== last.turnId,
  );
  const distinctRequestFailure = Boolean(
    state !== 'idle' && last && explicitRequest && explicitRequest !== last.requestId,
  );
  const failure: SessionTurnFailure | undefined =
    state === 'failed'
      ? (detail?.lastFailure ?? detail?.session.lastFailure ?? event?.lastFailure)
      : undefined;
  const nextTurnId =
    explicitTurn ??
    (distinctRequestFailure && historyTurn === last?.historyTurn
      ? undefined
      : (historyTurn ?? (sameInput ? last?.turnId : undefined)));
  const reviewedTurns = rememberReviewedTurns(
    last?.reviewedTurns,
    last?.historyTurn,
    last?.turnId,
    historyTurn,
    nextTurnId,
  );
  const next = {
    state,
    reply: reply?.id,
    input: input?.id,
    historyTurn,
    ...(turnCompletedAt && { turnCompletedAt }),
    ...(reviewedTurns && { reviewedTurns }),
    updatedAt: detail?.session.updatedAt ?? '',
    turnId: nextTurnId,
    requestId:
      explicitRequest ??
      (!staleHistoryForExplicitTurn && !explicitTurnConflictsLast && sameInput && !child?.start
        ? last?.requestId
        : undefined),
    ...(failure && { failure }),
  };
  // In-flight dispatch mismatch guard (applies to round 1 `!last` as well as subsequent
  // rounds across idle/failed/interrupted): a mismatched turnId or requestId event must
  // never settle or consume `child.start`.
  if (isMismatchedInFlightStart(child, event, detail, rawReply, priorReplyId)) return undefined;
  if (!last) return next;
  // Monotonic turn guard: never allow an older historical turn, timestamp-less stale turn,
  // or late `turn.completed(t-4)` while history stays at `t-35` to advance rounds or fire
  // duplicate callbacks.
  if (
    state === 'idle' &&
    isHistoricalTurnReplay(
      detail,
      latestTurn,
      currentTurnId,
      last,
      child,
      event,
      options?.consumedInput,
    )
  ) {
    return undefined;
  }
  // Separate "new dispatch observed" from "new final answer persisted":
  // When a previous round already produced a final assistant reply (`priorReplyId`),
  // never advance rounds or replay the stale reply while the snapshot either:
  //   1. has NO final assistant message at all (empty snapshot, commentary-only, or
  //      user-only sliding window slice), OR
  //   2. still ends at the exact previous `priorReplyId` under any real dispatch/history
  //      signal (requestId, re-arm, user input, or structured turn history).
  if (state === 'idle' && priorReplyId) {
    if (
      (!reply || next.reply === priorReplyId) &&
      isProvenToolOnlyCompletion(detail, last, child, event, priorReplyId, options?.consumedInput)
    ) {
      return { ...next, reply: undefined };
    }
    if (detail && !reply) return undefined;
    if (next.reply === priorReplyId) {
      const targetTurnId = event?.turnId ?? child?.start?.turnId;
      const hasRequestIdDispatch = Boolean(event?.requestId || child?.start?.requestId);
      const hasReplyGuardContext = Boolean(
        options?.requireFreshReply ||
        hasRequestIdDispatch ||
        last.input ||
        reply?.turnId ||
        last.historyTurn ||
        detail?.turns?.length ||
        (input &&
          Boolean(targetTurnId) &&
          detail!.messages.indexOf(input) > detail!.messages.indexOf(reply!)),
      );
      if (hasReplyGuardContext) return undefined;
    }
  }
  // A late failure/interrupted signal carrying the exact same `event.requestId` as the
  // already-recorded failed round (without a conflicting explicit `event.turnId`) is
  // always duplicate noise for that prior round — even if history or `child.start` has
  // already moved on to a newer round.
  if (
    state !== 'idle' &&
    last.state === state &&
    event?.requestId &&
    last.requestId &&
    event.requestId === last.requestId &&
    (!event.turnId || !last.turnId || event.turnId === last.turnId)
  ) {
    return undefined;
  }
  if (child.start) return next;
  // Only compare native identifiers when both observations carry them. A
  // snapshot and its native terminal may arrive in either order.
  if (state !== 'idle' && last.state !== state) return next;
  // Same failed/interrupted round identity: delayed history catch-up (e.g. user message
  // and failed turn summary landing after initial failure, even when `turnId` arrives later)
  // MUST merge idempotently into the same round without bumping `autoRounds`. Never merge
  // across explicitly conflicting `turnId` or `requestId`.
  if (state !== 'idle' && last.state === state) {
    const conflictingTurn = Boolean(next.turnId && last.turnId && next.turnId !== last.turnId);
    const conflictingRequest = Boolean(
      explicitRequest && last.requestId && explicitRequest !== last.requestId,
    );
    if (!conflictingTurn && !conflictingRequest) {
      const sameRequest = Boolean(
        explicitRequest && last.requestId && explicitRequest === last.requestId,
      );
      const sameTurn = Boolean(next.turnId && last.turnId && next.turnId === last.turnId);
      if (sameRequest || sameTurn) return undefined;
    }
  }
  if (next.reply && next.reply !== last.reply) return next;
  if (next.input && next.input !== last.input) return next;
  if (historyTurn && last.historyTurn && historyTurn !== last.historyTurn) return next;
  if (event?.turnId && last.turnId && event.turnId !== last.turnId) return next;
  if (event?.requestId && last.requestId && event.requestId !== last.requestId) return next;
  // Idempotently merge repeated failure/interrupted reports for the same round when no
  // new reply/input/turnId/requestId arrived (ignore catalog `updatedAt` churn).
  if (state !== 'idle' && last.state === state) {
    return undefined;
  }
  if (
    !next.reply &&
    !last.reply &&
    !historyTurn &&
    !last.historyTurn &&
    next.updatedAt &&
    last.updatedAt &&
    next.updatedAt !== last.updatedAt
  )
    return next;
}

/**
 * When a duplicate failure/interrupted signal matches the current failed round
 * (`sameRequest || sameTurn`) after delayed history catch-up, merge newly learned
 * identity fields (`turnId`, `requestId`, `input`, `historyTurn`) in place without
 * advancing `autoRounds`, touching `reply`, or absorbing history that belongs to a
 * newer round (`r3 / t-3`).
 */
export function mergeSameRoundFailureIdentity(
  state: TerminalState,
  detail: Detail | undefined,
  child?: ChildRound,
  event?: ReviewEvent,
  options?: { activeRequestId?: string },
): ChildRound['last'] | undefined {
  const last = child?.last;
  if (state === 'idle' || !last || last.state !== state) return undefined;
  const eventTurnId = event?.turnId;
  const eventRequestId = event?.requestId;
  if (eventTurnId && last.turnId && eventTurnId !== last.turnId) return undefined;
  if (eventRequestId && last.requestId && eventRequestId !== last.requestId) return undefined;

  const targetRequestId = eventRequestId ?? last.requestId;
  const userMessages = detail?.messages.filter((m) => m.role === 'user' && !m.provisional) ?? [];
  const latestUser = userMessages.at(-1);
  const rawReply = detail?.messages.findLast(isFinalAssistantMessage);
  const latestHistoryTurn = detail?.turns?.at(-1)?.id ?? rawReply?.turnId ?? latestUser?.turnId;

  // Locate a history user message provably owned by `targetRequestId` or `eventTurnId / last.turnId`.
  const matchedByRequest = targetRequestId
    ? userMessages.findLast((m) => m.sourceMessageId === targetRequestId)
    : undefined;
  const targetTurnId = eventTurnId ?? last.turnId ?? matchedByRequest?.turnId;
  const matchedByTurn = targetTurnId
    ? userMessages.findLast((m) => m.turnId === targetTurnId)
    : undefined;

  const sameRequest = Boolean(
    eventRequestId && last.requestId && eventRequestId === last.requestId,
  );
  const sameTurn = Boolean(
    (eventTurnId ?? (matchedByRequest ? matchedByRequest.turnId : latestHistoryTurn)) &&
    last.turnId &&
    (eventTurnId ?? (matchedByRequest ? matchedByRequest.turnId : latestHistoryTurn)) ===
      last.turnId,
  );
  if (!sameRequest && !sameTurn) return undefined;

  // Guard against polluting an older failed round (`r2`) with history that has already
  // moved on to a newer round (`r3 / t-3`).
  const startMovedOn = Boolean(
    (child?.start?.requestId && targetRequestId && child.start.requestId !== targetRequestId) ||
    (child?.start?.turnId && targetTurnId && child.start.turnId !== targetTurnId),
  );
  const rearmMovedOn = Boolean(
    options?.activeRequestId && targetRequestId && options.activeRequestId !== targetRequestId,
  );
  const latestBelongsToOtherRequest = Boolean(
    latestUser?.sourceMessageId &&
    targetRequestId &&
    latestUser.sourceMessageId !== targetRequestId,
  );
  const lastInputIdx = last.input ? userMessages.findIndex((m) => m.id === last.input) : -1;
  const newUsersAfterLast = lastInputIdx >= 0 ? userMessages.slice(lastInputIdx + 1) : userMessages;
  const lastTurnIdx =
    last.historyTurn && detail?.turns
      ? detail.turns.findIndex((t) => t.id === last.historyTurn)
      : -1;
  const newTurnsAfterLast =
    lastTurnIdx >= 0 && detail?.turns ? detail.turns.slice(lastTurnIdx + 1) : (detail?.turns ?? []);
  const ambiguousUnprovenLatest =
    !matchedByRequest &&
    !matchedByTurn &&
    (startMovedOn ||
      rearmMovedOn ||
      latestBelongsToOtherRequest ||
      newUsersAfterLast.length > 1 ||
      newTurnsAfterLast.length > 1);

  let nextTurnId = last.turnId;
  let nextInput = last.input;
  let nextHistoryTurn = last.historyTurn;

  if (matchedByRequest) {
    nextTurnId = eventTurnId ?? last.turnId ?? matchedByRequest.turnId;
    nextInput = matchedByRequest.id;
    nextHistoryTurn = matchedByRequest.turnId ?? last.historyTurn;
  } else if (matchedByTurn) {
    nextTurnId = targetTurnId;
    nextInput = matchedByTurn.id;
    nextHistoryTurn = targetTurnId;
  } else if (eventTurnId) {
    nextTurnId = last.turnId ?? eventTurnId;
    if (!ambiguousUnprovenLatest && latestHistoryTurn === eventTurnId) {
      nextInput = latestUser?.id ?? last.input;
      nextHistoryTurn = eventTurnId;
    }
  } else if (!ambiguousUnprovenLatest) {
    // Only adopt unproven latest history when no turnId conflict exists and history has
    // not moved on to another round.
    if (!last.turnId && latestHistoryTurn && latestHistoryTurn !== last.historyTurn) {
      nextTurnId = latestHistoryTurn;
      nextInput = latestUser?.id ?? last.input;
      nextHistoryTurn = latestHistoryTurn;
    } else if (last.turnId && latestHistoryTurn === last.turnId) {
      nextInput = latestUser?.id ?? last.input;
      nextHistoryTurn = latestHistoryTurn;
    }
  }

  const nextRequestId = last.requestId ?? eventRequestId;
  if (
    nextTurnId === last.turnId &&
    nextRequestId === last.requestId &&
    nextInput === last.input &&
    nextHistoryTurn === last.historyTurn
  ) {
    return undefined;
  }
  return {
    ...last,
    ...(nextTurnId !== undefined && { turnId: nextTurnId }),
    ...(nextRequestId !== undefined && { requestId: nextRequestId }),
    ...(nextInput !== undefined && { input: nextInput }),
    ...(nextHistoryTurn !== undefined && { historyTurn: nextHistoryTurn }),
  };
}
