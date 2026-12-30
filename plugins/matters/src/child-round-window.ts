import type { Detail, TurnSummary } from '@ai-pier/core';
import { parseValidMatterTimestampMs } from './delegation-precedence.ts';
import type { DelegationInput } from './model.ts';
import type { ChildRound, ReviewEvent } from './child-round.ts';

const delegationInputUpdatedAtByRef = new WeakMap<DelegationInput, string>();

const MAX_REVIEWED_TURN_IDS = 32;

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

export function rememberReviewedTurns(
  existing: readonly string[] | undefined,
  ...ids: Array<string | undefined>
): string[] | undefined {
  const out = existing ? [...existing] : [];
  for (const id of ids) {
    if (!id) continue;
    const idx = out.indexOf(id);
    if (idx >= 0) out.splice(idx, 1);
    out.push(id);
  }
  if (out.length === 0) return undefined;
  return out.length > MAX_REVIEWED_TURN_IDS ? out.slice(-MAX_REVIEWED_TURN_IDS) : out;
}

export function wasTurnAlreadyReviewed(
  last: NonNullable<ChildRound['last']>,
  turnId: string | undefined,
): boolean {
  if (!turnId) return false;
  if (turnId === last.historyTurn || turnId === last.turnId) return true;
  return Boolean(last.reviewedTurns?.includes(turnId));
}

/**
 * Resolves the active turn identity for the tail of `detail`:
 * - Prefers the latest structured turn in `detail.turns`.
 * - When `detail.turns` is absent/empty and earlier messages carry `turnId` while trailing
 *   execution messages are untagged, prefers `explicitTurnId` (`event?.turnId ?? child?.start?.turnId`)
 *   so untagged tail messages never fall back to an older tagged turn (e.g. `t-1`).
 * - Returns `undefined` for purely untagged histories without `detail.turns`.
 */
export function resolveCurrentTurnId(
  detail: Detail | undefined,
  latestTurn: TurnSummary | undefined,
  explicitTurnId?: string,
): string | undefined {
  if (!detail) return latestTurn?.id;
  if (latestTurn?.id) return latestTurn.id;
  let lastTaggedIdx = -1;
  let lastTaggedTurnId: string | undefined;
  for (let i = detail.messages.length - 1; i >= 0; i--) {
    const m = detail.messages[i]!;
    if (isExecutionMessage(m) && m.turnId) {
      lastTaggedIdx = i;
      lastTaggedTurnId = m.turnId;
      break;
    }
  }
  if (!lastTaggedTurnId) return undefined;
  let hasUntaggedExecutionAfter = false;
  let hasUntaggedUserAfter = false;
  for (let i = lastTaggedIdx + 1; i < detail.messages.length; i++) {
    const m = detail.messages[i]!;
    if (isExecutionMessage(m) && !m.turnId) {
      hasUntaggedExecutionAfter = true;
      if (m.role === 'user') hasUntaggedUserAfter = true;
    }
  }
  if (hasUntaggedExecutionAfter) {
    if (explicitTurnId) return explicitTurnId;
    if (hasUntaggedUserAfter) return undefined;
  }
  return lastTaggedTurnId;
}

/**
 * Extracts the completion timestamp of a specific turn strictly from `turn.completedAt` or
 * non-system execution messages belonging to `turnId`. Never consults `system` messages or
 * bare `detail.session.updatedAt`.
 */
export function turnCompletionInfo(
  detail: Detail,
  turn: TurnSummary | undefined,
  turnId?: string,
): { iso?: string; ms: number } {
  const directMs = parseValidMatterTimestampMs(turn?.completedAt);
  if (Number.isFinite(directMs) && turn?.completedAt) {
    return { iso: turn.completedAt, ms: directMs };
  }
  const targetId = turn?.id ?? turnId;
  if (!targetId) return { ms: Number.NaN };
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
    if (!isExecutionMessage(message) || message.turnId !== targetId) continue;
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
 * Slices non-provisional messages belonging strictly to the current turn boundary:
 * - Never includes messages explicitly tagged with a different `turnId`.
 * - In mixed tagged/untagged histories, starts strictly after the last message tagged
 *   with a different `turnId` (and after `priorReplyId` / latest user prompt when present).
 */
export function latestRoundMessages(
  detail: Detail,
  currentTurnId?: string,
  priorReplyId?: string,
): Detail['messages'] {
  const priorIdx = priorReplyId ? detail.messages.findIndex((m) => m.id === priorReplyId) : -1;
  if (currentTurnId) {
    let lastOtherTurnIdx = priorIdx;
    for (let i = detail.messages.length - 1; i > priorIdx; i--) {
      const m = detail.messages[i]!;
      if (!m.provisional && m.turnId && m.turnId !== currentTurnId) {
        lastOtherTurnIdx = i;
        break;
      }
    }
    const tail = detail.messages
      .slice(lastOtherTurnIdx + 1)
      .filter((m) => !m.provisional && (!m.turnId || m.turnId === currentTurnId));
    if (tail.length > 0) return tail;
    return detail.messages.filter((m) => !m.provisional && m.turnId === currentTurnId);
  }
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
 * Resolves the final assistant reply strictly scoped to `currentTurnId` (or after the latest
 * committed user prompt when no turnId applies), preventing tool-only rounds—even with missing
 * `detail.turns` or mixed tagged/untagged messages—from borrowing `PRIOR_TEXT` or `OTHER_ANSWER`.
 */
export function currentTurnFinalReply(
  detail: Detail | undefined,
  currentTurnId: string | undefined,
  latestUser: Detail['messages'][number] | undefined,
): Detail['messages'][number] | undefined {
  if (!detail) return undefined;
  if (currentTurnId) {
    const roundMsgs = latestRoundMessages(detail, currentTurnId);
    return roundMsgs.findLast(isFinalAssistantMessage);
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
 * Detects an in-flight dispatch mismatch where a late/unrelated terminal event contradicts
 * `child.start`:
 * - Any conflicting `requestId` (`event.requestId !== child.start.requestId`) is always a mismatch.
 * - Any conflicting `turnId` (`event.turnId !== child.start.turnId`) is a mismatch whenever
 *   the transcript carries structured turn/request identity, the event turn was already reviewed,
 *   or no fresh final assistant answer landed (preserving turn-less adapters that emit synthetic
 *   per-edge turn IDs alongside a genuinely new final assistant reply).
 */
export function isMismatchedInFlightStart(
  child: ChildRound | undefined,
  event: ReviewEvent | undefined,
  detail?: Detail,
  rawReply?: Detail['messages'][number],
  priorReplyId?: string,
): boolean {
  if (child?.start?.requestId && event?.requestId && event.requestId !== child.start.requestId) {
    return true;
  }
  if (child?.start?.turnId && event?.turnId && event.turnId !== child.start.turnId) {
    const hasStructuredContext = Boolean(
      detail?.turns?.length ||
      detail?.messages.some((m) => !m.provisional && Boolean(m.turnId)) ||
      child.start.requestId ||
      event.requestId ||
      child.last?.reviewedTurns?.includes(event.turnId),
    );
    const hasFreshFinalAnswer = Boolean(rawReply && rawReply.id !== priorReplyId);
    return hasStructuredContext || !hasFreshFinalAnswer;
  }
  return false;
}

/**
 * Rejects out-of-order historical turn replays (e.g. replaying `t-4` after `t-35` was
 * already reviewed, including timestamp-less old turns or late `turn.completed(t-4)` while
 * history stays at `t-35`) by enforcing reviewed-turn membership, turn position, and
 * completion-time watermarks.
 */
export function isHistoricalTurnReplay(
  detail: Detail | undefined,
  latestTurn: TurnSummary | undefined,
  currentTurnId: string | undefined,
  last: NonNullable<ChildRound['last']>,
  child: ChildRound | undefined,
  event: ReviewEvent | undefined,
  consumedInput?: boolean,
): boolean {
  // 0. In-flight dispatch mismatch: a late terminal event for a different turn/request
  // (e.g. late `turn.completed(t-4)` while `child.start` is awaiting `t-36`) must NEVER
  // settle or consume the active dispatch.
  const latestReply = currentTurnFinalReply(detail, currentTurnId, undefined);
  if (isMismatchedInFlightStart(child, event, detail, latestReply, last.reply)) {
    return true;
  }

  const matchesStartTurn = Boolean(
    child?.start?.turnId && event?.turnId && event.turnId === child.start.turnId,
  );
  const matchesStartRequest = Boolean(
    child?.start?.requestId && event?.requestId && event.requestId === child.start.requestId,
  );
  const hasMatchingDispatch = Boolean(
    consumedInput ||
    matchesStartTurn ||
    matchesStartRequest ||
    (child?.start && !event?.turnId && !event?.requestId),
  );

  // 1. Late event carrying a previously reviewed turnId (e.g. `t-4` after `t-35`) or
  // naming a different turn while history is still parked at `last.historyTurn`.
  if (event?.turnId && event.turnId !== last.turnId && event.turnId !== last.historyTurn) {
    if (last.reviewedTurns?.includes(event.turnId)) return true;
    if (detail?.turns?.length) {
      const evIdx = detail.turns.findIndex((t) => t.id === event.turnId);
      const lastIdx = last.historyTurn
        ? detail.turns.findIndex((t) => t.id === last.historyTurn)
        : -1;
      if (evIdx >= 0 && lastIdx >= 0 && evIdx <= lastIdx) return true;
    }
    if (
      !hasMatchingDispatch &&
      currentTurnId &&
      currentTurnId === last.historyTurn &&
      event.turnId !== currentTurnId
    ) {
      return true;
    }
  }

  if (!detail || !currentTurnId) return false;
  if (currentTurnId === last.historyTurn || currentTurnId === last.turnId) return false;

  // 2. Snapshot head is a turn that was already reviewed in an earlier round.
  if (last.reviewedTurns?.includes(currentTurnId)) return true;

  // 3. Turn ordering inside `detail.turns`.
  let provenStrictlyAfterInList = false;
  if (last.historyTurn && detail.turns?.length && latestTurn) {
    const lastIdx = detail.turns.findIndex((t) => t.id === last.historyTurn);
    const curIdx = detail.turns.lastIndexOf(latestTurn);
    if (lastIdx >= 0 && curIdx >= 0) {
      if (curIdx <= lastIdx) return true;
      provenStrictlyAfterInList = true;
    }
  }

  // 4. Completion-time watermark: once `last.turnCompletedAt` is established, a turn that
  // is older, equal (without matching dispatch), or completely missing timestamps (without
  // list proof or matching dispatch) cannot prove it is newer than `last`.
  const lastCompletedMs = parseValidMatterTimestampMs(last.turnCompletedAt);
  if (!Number.isFinite(lastCompletedMs)) return false;
  const { ms: currentCompletedMs } = turnCompletionInfo(detail, latestTurn, currentTurnId);
  const currentMs = Number.isFinite(currentCompletedMs)
    ? currentCompletedMs
    : parseValidMatterTimestampMs(latestTurn?.startedAt);
  if (Number.isFinite(currentMs)) {
    if (currentMs < lastCompletedMs) return true;
    if (currentMs === lastCompletedMs && !hasMatchingDispatch) return true;
    return false;
  }
  return !hasMatchingDispatch && !provenStrictlyAfterInList;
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
  explicitTurnId?: string,
): string | undefined {
  const currentTurnId =
    historyTurn ?? resolveCurrentTurnId(detail, detail.turns?.at(-1), explicitTurnId);
  const roundMsgs = latestRoundMessages(detail, currentTurnId, priorReplyId);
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
  event: ReviewEvent | undefined,
  priorReplyId: string | undefined,
  consumedInput?: boolean,
): boolean {
  if (!detail || detail.session.activity.state !== 'idle') return false;
  const latestTurn = detail.turns?.at(-1);
  if (latestTurn && latestTurn.status !== 'completed') return false;
  const explicitTurnId = event?.turnId ?? child?.start?.turnId;
  const currentTurnId = resolveCurrentTurnId(detail, latestTurn, explicitTurnId);
  if (
    isHistoricalTurnReplay(detail, latestTurn, currentTurnId, last, child, event, consumedInput)
  ) {
    return false;
  }
  const hasNewTurnIdentity = Boolean(currentTurnId && !wasTurnAlreadyReviewed(last, currentTurnId));
  const hasNewCompletedTurn = Boolean(
    hasNewTurnIdentity && (!latestTurn || latestTurn.status === 'completed'),
  );
  if (!hasNewCompletedTurn && !consumedInput) return false;
  const roundMsgs = latestRoundMessages(detail, currentTurnId, priorReplyId);
  const hasTool = roundMsgs.some((m) => m.role === 'tool');
  if (hasTool) return true;
  return Boolean(latestTurn && hasNewCompletedTurn && roundMsgs.some(isCommentaryAssistantMessage));
}
