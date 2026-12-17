import { randomUUID } from 'node:crypto';
import { PierError, type Detail } from '@ai-pier/core';
import type { Delegation, Review } from './model.ts';
import type { DelegationInput } from './store.ts';

export function invalidate(d: Delegation) {
  d.reviewRev++;
  d.pendingCallback = false;
  delete d.callbackRequestId;
  delete d.callbackKind;
  if (d.status === 'reviewing') d.status = 'active';
}

export function intervene(
  d: Delegation,
  reason: string,
  options?: string[],
  remainingBlocking?: Review['findings'],
) {
  invalidate(d);
  d.status = 'needs-human';
  d.escalation = { escalationRevision: d.reviewRev, reason, options, remainingBlocking };
}

export function schedule(d: Delegation, kind: 'review' | 'revise') {
  d.pendingCallback = true;
  d.callbackKind = kind;
  d.callbackRequestId = randomUUID();
}

export function closed(d: Delegation) {
  return d.status === 'completed' || d.status === 'cancelled';
}

export function idle(detail: Detail) {
  return (
    detail.session.activity.state === 'idle' &&
    !detail.queuedMessages?.length &&
    !detail.turns?.some((t) => t.status === 'running') &&
    !detail.steerableTurnId &&
    !detail.queueableTurnId &&
    !detail.interruptibleTurnId
  );
}

export function lastResult(detail: Detail) {
  const turn = detail.turns?.at(-1);
  if (turn && turn.status !== 'completed') return;
  const message = detail.messages.findLast(
    (m) =>
      m.role === 'assistant' &&
      !m.provisional &&
      !m.presentation &&
      m.phase !== 'commentary' &&
      (!turn || !m.turnId || m.turnId === turn.id),
  );
  if (!message && !turn) return;
  return { id: turn?.id ?? message?.turnId ?? message!.id, summary: message?.text.slice(0, 500) };
}

export function terminalFailedTurnIndex(
  input: DelegationInput,
  detail: Detail,
): number | undefined {
  const queued = input.delivery === 'queue' || !!input.queuedId;
  const source =
    input.clientMessageId &&
    detail.messages.find(
      (m) => m.role === 'user' && m.sourceMessageId === input.clientMessageId && !m.provisional,
    );
  if (queued && !source) return undefined;
  const turnId = queued ? source && source.turnId : input.turnId || (source && source.turnId);
  if (!turnId || !detail.turns?.length) return undefined;
  const idx = detail.turns.findIndex((t) => t.id === turnId);
  if (idx === -1) return undefined;
  const status = detail.turns[idx].status;
  return status === 'failed' || status === 'interrupted' ? idx : undefined;
}

export function consumed(input: DelegationInput, detail: Detail) {
  const queued = input.delivery === 'queue' || !!input.queuedId;
  const source =
    input.clientMessageId &&
    detail.messages.find(
      (m) => m.role === 'user' && m.sourceMessageId === input.clientMessageId && !m.provisional,
    );
  if (queued && !source) return false;
  const turnId = queued ? source && source.turnId : input.turnId || (source && source.turnId);
  if (!turnId) return false;
  const turn = detail.turns?.find((t) => t.id === turnId);
  return turn
    ? turn.status === 'completed'
    : detail.messages.some(
        (m) =>
          m.role === 'assistant' &&
          m.turnId === turnId &&
          !m.provisional &&
          m.phase !== 'commentary',
      );
}

export function blockingList(review?: Review) {
  return (
    review?.findings
      ?.filter((f) => f.level === 'blocking')
      .map((f, i) =>
        [
          String(i + 1) + '. ' + f.title,
          f.location,
          '触发路径 ' + f.triggerPath,
          '修复要求 ' + f.fix,
        ]
          .filter(Boolean)
          .join('\n'),
      )
      .join('\n') ?? ''
  );
}

export function stale(): never {
  throw new PierError('review_stale', '产出或托管状态已变化，请重新核对最新轮次。', 409);
}
