import type { Detail, TurnSummary } from '@ai-pier/core';
import { parseValidMatterTimestampMs } from './delegation-precedence.ts';
import type { DelegationInput } from './model.ts';
import type { ChildRound, ReviewEvent } from './child-round.ts';

const delegationInputUpdatedAtByRef = new WeakMap<DelegationInput, string>();

/**
 * Associates a persisted `updated_at` timestamp with a {@link DelegationInput} instance
 * without adding enumerable fields to its public object shape.
 */
export function recordDelegationInputUpdatedAt(input: DelegationInput, updatedAt: string): void {
  delegationInputUpdatedAtByRef.set(input, updatedAt);
}

export function delegationInputUpdatedAt(input: DelegationInput): string | undefined {
  return input.updatedAt ?? delegationInputUpdatedAtByRef.get(input);
}

export function isFinalAssistantMessage(m: Detail['messages'][number]): boolean {
  return (
    m.role === 'assistant' &&
    !m.provisional &&
    !m.presentation &&
    m.phase !== 'commentary' &&
    Boolean(m.text.trim())
  );
}

export function isCommentaryAssistantMessage(m: Detail['messages'][number]): boolean {
  return (
    m.role === 'assistant' &&
    !m.provisional &&
    !m.presentation &&
    m.phase === 'commentary' &&
    Boolean(m.text.trim())
  );
}

export function isTerminalReviewEvent(event?: ReviewEvent): boolean {
  return (
    event?.type === 'turn.completed' ||
    event?.type === 'turn.failed' ||
    event?.type === 'turn.interrupted' ||
    event?.type === 'session.failed'
  );
}

function isExecutionMessage(m: Detail['messages'][number]): boolean {
  return !m.provisional && m.role !== 'system';
}

/**
 * Extracts the completion timestamp of a specific structured turn strictly from its own
 * `completedAt` or non-system execution messages belonging to that turn. Never consults
 * `system` messages or bare `detail.session.updatedAt`.
 */
export function turnCompletionInfo(
  detail: Detail,
  turn: TurnSummary,
): { iso?: string; ms: number } {
  const directMs = parseValidMatterTimestampMs(turn.completedAt);
  if (Number.isFinite(directMs) && turn.completedAt) {
    return { iso: turn.completedAt, ms: directMs };
  }
  let bestIso: string | undefined;
  let bestMs = Number.NaN;
  const consider = (ts?: string) => {
    if (!ts) return;
    const ms = parseValidMatterTimestampMs(ts);
    if (Number.isFinite(ms) && (!Number.isFinite(bestMs) || ms > bestMs)) {
      bestMs = ms;
      bestIso = ts;
    }
  };
  for (const message of detail.messages) {
    if (!isExecutionMessage(message) || message.turnId !== turn.id) continue;
    consider(message.completedAt);
    consider(message.at);
  }
  return { iso: bestIso, ms: bestMs };
}

/**
 * When a long-running child session undergoes many context compactions, an earlier
 * non-queued `delivered` input can slide completely out of the default transcript window
 * (`detail.history?.before` is set). Only treat such an input as consumed when a real
 * structured terminal turn in the window proves completion strictly after `input.updatedAt`
 * (never from system messages or bare `session.updatedAt`).
 */
export function isSlidOutConsumed(
  input: DelegationInput,
  detail: Detail | undefined,
  event?: ReviewEvent,
): boolean {
  if (!detail?.history?.before) return false;
  if (input.delivery === 'queue' || !!input.queuedId) return false;
  const latestTurn = detail.turns?.at(-1);
  if (!latestTurn || !['completed', 'failed', 'interrupted'].includes(latestTurn.status)) {
    return false;
  }
  const activityState = detail.session.activity.state;
  const terminalActivity =
    activityState === 'idle' || activityState === 'failed' || activityState === 'interrupted';
  if (!terminalActivity && !isTerminalReviewEvent(event)) {
    return false;
  }
  const inputUpdatedMs = parseValidMatterTimestampMs(delegationInputUpdatedAt(input));
  const { ms: turnCompletedMs } = turnCompletionInfo(detail, latestTurn);
  return (
    Number.isFinite(inputUpdatedMs) &&
    Number.isFinite(turnCompletedMs) &&
    turnCompletedMs > inputUpdatedMs
  );
}

/**
 * Resolves the final assistant reply strictly scoped to the current latest turn (or after
 * the latest committed user prompt when turns/turnIds are absent), preventing a tool-only
 * round from borrowing an earlier round's `PRIOR_TEXT` or `OTHER_ANSWER`.
 */
export function currentTurnFinalReply(
  detail: Detail | undefined,
  latestTurn: TurnSummary | undefined,
  latestUser: Detail['messages'][number] | undefined,
): Detail['messages'][number] | undefined {
  if (!detail) return undefined;
  if (latestTurn) {
    const hasTurnTaggedMessages = detail.messages.some((m) => !m.provisional && Boolean(m.turnId));
    if (hasTurnTaggedMessages) {
      return detail.messages.findLast(
        (m) => m.turnId === latestTurn.id && isFinalAssistantMessage(m),
      );
    }
  }
  if (latestUser) {
    const userIdx = detail.messages.lastIndexOf(latestUser);
    if (userIdx >= 0) {
      const afterUser = detail.messages.slice(userIdx + 1);
      const hasExecutionAfterUser = afterUser.some(
        (m) => isFinalAssistantMessage(m) || isCommentaryAssistantMessage(m) || m.role === 'tool',
      );
      if (hasExecutionAfterUser) {
        return afterUser.findLast(isFinalAssistantMessage);
      }
    }
  }
  return detail.messages.findLast(isFinalAssistantMessage);
}

/**
 * Rejects out-of-order historical turn replays (e.g. replaying `t4` after `t35` was
 * already reviewed) by enforcing monotonic turn position and completion-time watermarks.
 */
export function isHistoricalTurnReplay(
  detail: Detail | undefined,
  latestTurn: TurnSummary | undefined,
  last: NonNullable<ChildRound['last']>,
  child: ChildRound | undefined,
  consumedInput?: boolean,
): boolean {
  if (!detail || !latestTurn) return false;
  if (latestTurn.id === last.historyTurn || latestTurn.id === last.turnId) return false;
  if (last.historyTurn && detail.turns) {
    const lastIdx = detail.turns.findIndex((t) => t.id === last.historyTurn);
    const curIdx = detail.turns.lastIndexOf(latestTurn);
    if (lastIdx >= 0 && curIdx >= 0 && curIdx <= lastIdx) return true;
  }
  const lastCompletedMs = parseValidMatterTimestampMs(last.turnCompletedAt);
  if (!Number.isFinite(lastCompletedMs)) return false;
  const { ms: currentCompletedMs } = turnCompletionInfo(detail, latestTurn);
  const currentMs = Number.isFinite(currentCompletedMs)
    ? currentCompletedMs
    : parseValidMatterTimestampMs(latestTurn.startedAt);
  if (Number.isFinite(currentMs)) {
    if (currentMs < lastCompletedMs) return true;
    if (currentMs === lastCompletedMs && !child?.start && !consumedInput) return true;
  }
  return false;
}

export function latestRoundMessages(
  detail: Detail,
  historyTurn?: string,
  priorReplyId?: string,
): Detail['messages'] {
  if (historyTurn) {
    const byTurn = detail.messages.filter((m) => !m.provisional && m.turnId === historyTurn);
    if (byTurn.length > 0) return byTurn;
  }
  const priorIdx = priorReplyId ? detail.messages.findIndex((m) => m.id === priorReplyId) : -1;
  let startExclusive = priorIdx;
  for (let i = detail.messages.length - 1; i > priorIdx; i--) {
    if (detail.messages[i]!.role === 'user' && !detail.messages[i]!.provisional) {
      startExclusive = i;
      break;
    }
  }
  return detail.messages.slice(startExclusive + 1).filter((m) => !m.provisional);
}

/**
 * Extracts a concise, locatable summary when a child turn legitimately ends in `idle`
 * after tool execution without a trailing `final_answer` text block (e.g., `commentary`
 * followed by `tool_use -> tool_result -> last-prompt`).
 */
export function extractToolOnlySummary(
  detail: Detail,
  historyTurn?: string,
  priorReplyId?: string,
): string | undefined {
  const roundMsgs = latestRoundMessages(detail, historyTurn, priorReplyId);
  const commentary = roundMsgs.findLast(isCommentaryAssistantMessage);
  if (commentary) {
    return commentary.text.trim().slice(0, 600);
  }
  const toolMsg = roundMsgs.findLast((m) => m.role === 'tool');
  if (toolMsg) {
    const snippet = toolMsg.text.trim();
    return snippet
      ? `[工具调用收尾] ${snippet.slice(0, 560)}`
      : '[工具调用收尾] 本轮以工具调用结束，无额外总结文本。';
  }
  return undefined;
}

export function isProvenToolOnlyCompletion(
  detail: Detail | undefined,
  last: NonNullable<ChildRound['last']>,
  child: ChildRound | undefined,
  priorReplyId: string | undefined,
  consumedInput?: boolean,
): boolean {
  if (!detail || detail.session.activity.state !== 'idle') return false;
  const latestTurn = detail.turns?.at(-1);
  if (latestTurn && latestTurn.status !== 'completed') return false;
  if (isHistoricalTurnReplay(detail, latestTurn, last, child, consumedInput)) return false;
  const hasNewCompletedTurn = Boolean(
    latestTurn &&
    latestTurn.status === 'completed' &&
    latestTurn.id !== last.historyTurn &&
    latestTurn.id !== last.turnId,
  );
  if (!hasNewCompletedTurn && !consumedInput) return false;
  const roundMsgs = latestRoundMessages(detail, latestTurn?.id, priorReplyId);
  const hasTool = roundMsgs.some((m) => m.role === 'tool');
  if (hasTool) return true;
  return hasNewCompletedTurn && roundMsgs.some(isCommentaryAssistantMessage);
}
