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

const identity = z.string().min(1).optional();
const turnFailure = z.object({
  kind: z.enum(turnFailureKinds),
  code: identity,
  detail: z.string(),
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
  return (
    m.role === 'assistant' &&
    !m.provisional &&
    !m.presentation &&
    m.phase !== 'commentary' &&
    !!m.text.trim()
  );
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
    if (!detail || !source) return false;
    return detail.messages.slice(detail.messages.indexOf(source) + 1).some(finalAnswer);
  }
  const turn = detail?.turns?.find((t) => t.id === turnId);
  if (turn) return ['completed', 'failed', 'interrupted'].includes(turn.status);
  if (detail?.messages.some((m) => m.turnId === turnId && finalAnswer(m))) return true;
  if (source && event?.turnId === turnId) return true;
  if (queued || detail?.turns?.length) return false;
  // Some adapters expose the native turn only on the terminal event.
  return event?.turnId
    ? event.turnId === turnId
    : !!event && !detail?.messages.some((m) => m.turnId);
}

export function reviewOutput(
  state: TerminalState,
  detail: Detail | undefined,
  child?: ChildRound,
  event?: ReviewEvent,
  options?: { requireFreshReply?: boolean },
) {
  const reply = detail?.messages.findLast(
    (m) => m.role === 'assistant' && !m.provisional && !m.presentation && m.text.trim(),
  );
  const input = detail?.messages.findLast((m) => m.role === 'user');
  const historyTurn = detail?.turns?.at(-1)?.id ?? reply?.turnId ?? input?.turnId;
  const last = child?.last;
  const sameInput = last && last.input === input?.id && last.historyTurn === historyTurn;
  const failure: SessionTurnFailure | undefined =
    state === 'failed'
      ? (detail?.lastFailure ?? detail?.session.lastFailure ?? event?.lastFailure)
      : undefined;
  const next = {
    state,
    reply: reply?.id,
    input: input?.id,
    historyTurn,
    updatedAt: detail?.session.updatedAt ?? '',
    turnId:
      event?.turnId ??
      child?.start?.turnId ??
      historyTurn ??
      (sameInput ? last?.turnId : undefined),
    requestId:
      event?.requestId ??
      child?.start?.requestId ??
      (sameInput && !child?.start ? last?.requestId : undefined),
    ...(failure && { failure }),
  };
  if (!last) return next;
  // Separate "new dispatch observed" from "new final answer persisted":
  // When a previous round already produced a final assistant reply (`last.reply`),
  // never advance rounds or replay the stale reply while the snapshot either:
  //   1. contains only the new round's user prompt with no assistant answer yet (e.g.
  //      `readSession(id, 1)` returning only round 2's user message), OR
  //   2. still ends at the exact previous `last.reply` ID (regardless of whether the
  //      adapter emits native `turnId` / `detail.turns`).
  if (state === 'idle' && last.reply) {
    if (!reply && Boolean(input)) return undefined;
    if (next.reply === last.reply) {
      const targetTurnId = event?.turnId ?? child?.start?.turnId;
      const hasReplyGuardContext = Boolean(
        options?.requireFreshReply ||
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
  if (child.start) return next;
  // Only compare native identifiers when both observations carry them. A
  // snapshot and its native terminal may arrive in either order.
  if (state !== 'idle' && last.state !== state) return next;
  if (next.reply && next.reply !== last.reply) return next;
  if (next.input && next.input !== last.input) return next;
  if (historyTurn && last.historyTurn && historyTurn !== last.historyTurn) return next;
  if (event?.turnId && last.turnId && event.turnId !== last.turnId) return next;
  if (event?.requestId && last.requestId && event.requestId !== last.requestId) return next;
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
