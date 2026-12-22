import { z } from 'zod';
import { hasWaiting, type Activity, type Detail, type PierEvent } from '@ai-pier/core';
import type { DelegationInput } from './model.ts';

const identity = z.string().min(1).optional();
const dispatch = z.object({ turnId: identity, requestId: identity });
const reviewed = dispatch.extend({
  state: z.enum(['idle', 'failed', 'interrupted']),
  reply: identity,
  input: identity,
  historyTurn: identity,
  updatedAt: z.string(),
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
export type ReviewEvent = Partial<Pick<PierEvent, 'type' | 'messageId' | 'turnId' | 'requestId'>>;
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
  if (event.type === 'turn.started') return 'running';
  if (event.type === 'turn.completed') return 'idle';
  if (event.type === 'turn.failed') return 'failed';
  if (event.type === 'turn.interrupted') return 'interrupted';
  return undefined;
}

export function waitingOnActors(activity?: Activity) {
  return activity?.state === 'idle' && hasWaiting(activity);
}

export function blocksReview(activity?: Activity, outcome?: Activity['state']) {
  return (
    activity?.state === 'running' ||
    activity?.state === 'waiting-approval' ||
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

// A queue receipt may refer to the currently running (older) turn. Only
// the committed user message identifies the turn which consumed the queue.
export function consumed(input: DelegationInput, detail: Detail | undefined, event?: ReviewEvent) {
  if (input.state !== 'delivered') return false;
  const queued = input.delivery === 'queue' || !!input.queuedId;
  const source =
    input.clientMessageId &&
    detail?.messages.find(
      (m) => m.role === 'user' && !m.provisional && m.sourceMessageId === input.clientMessageId,
    );
  const turnId = (source && source.turnId) || (!queued && input.turnId);
  if (!turnId) return !queued && !input.turnId;
  const turn = detail?.turns?.find((t) => t.id === turnId);
  if (turn)
    return (
      turn.status === 'completed' || (!queued && ['failed', 'interrupted'].includes(turn.status))
    );
  if (
    detail?.messages.some(
      (m) =>
        m.role === 'assistant' &&
        m.turnId === turnId &&
        !m.provisional &&
        !m.presentation &&
        m.phase !== 'commentary' &&
        m.text.trim(),
    )
  )
    return true;
  if (queued || detail?.turns?.length) return false;
  // Some adapters expose the native turn only on the terminal event.
  return event?.turnId ? event.turnId === turnId : !detail?.messages.some((m) => m.turnId);
}

export function reviewOutput(
  state: TerminalState,
  detail: Detail | undefined,
  child?: ChildRound,
  event?: ReviewEvent,
) {
  const reply = detail?.messages.findLast(
    (m) => m.role === 'assistant' && !m.provisional && !m.presentation && m.text.trim(),
  );
  const input = detail?.messages.findLast((m) => m.role === 'user');
  const historyTurn = detail?.turns?.at(-1)?.id ?? reply?.turnId ?? input?.turnId;
  const last = child?.last;
  const sameInput = last && last.input === input?.id && last.historyTurn === historyTurn;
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
  };
  if (!last || child.start) return next;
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
