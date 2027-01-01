import { selectExchanges } from '@ai-pier/core/timeline';
import { extractMentionDigest, type Detail } from '@ai-pier/core';
import { callback, delegationRearmMeta } from './callback-state.ts';
import type { MatterDelegation } from './model.ts';

export function fullReply(detail: Detail, anchoredReplyId?: string, afterReplyId?: string) {
  const isFinalAssistant = (m: Detail['messages'][number]) =>
    m.role === 'assistant' &&
    !m.provisional &&
    !m.presentation &&
    m.phase !== 'commentary' &&
    Boolean(m.text.trim());
  if (anchoredReplyId) {
    const idx = detail.messages.findIndex((m) => m.id === anchoredReplyId && isFinalAssistant(m));
    if (idx < 0) return undefined;
    const anchored = detail.messages[idx]!;
    // Strictly bound to messages strictly AFTER both `afterReplyId` (previous round's reply)
    // and the latest `user` message before `anchoredReplyId`, and AT OR BEFORE `anchoredReplyId`
    // so neither earlier rounds nor later appends leak into this round's reply.
    const afterIdx =
      afterReplyId && afterReplyId !== anchoredReplyId
        ? detail.messages.findIndex((m) => m.id === afterReplyId)
        : -1;
    let lastUserIdx = -1;
    for (let i = idx - 1; i >= 0; i--) {
      if (detail.messages[i]!.role === 'user') {
        lastUserIdx = i;
        break;
      }
    }
    const startExclusive = Math.max(afterIdx >= 0 && afterIdx < idx ? afterIdx : -1, lastUserIdx);
    const startIdx = startExclusive + 1;
    const bounded = detail.messages.slice(startIdx, idx + 1);
    if (anchored.turnId) {
      const sameTurn = bounded.filter((m) => m.turnId === anchored.turnId && isFinalAssistant(m));
      if (sameTurn.length) return sameTurn.map((m) => m.text).join('\n\n');
    }
    // Without native `turnId`, collect all non-commentary final assistant bubbles in
    // `(startExclusive, idx]` directly rather than letting `selectExchanges()` split
    // consecutive `phase: 'final_answer'` bubbles into separate exchanges.
    const answers = bounded.filter(isFinalAssistant);
    if (answers.length) return answers.map((m) => m.text).join('\n\n');
    return anchored.text;
  }
  const turn = detail.turns?.at(-1);
  if (turn && turn.status !== 'completed') return;
  const turnMessages = turn && detail.messages.filter((m) => m.turnId === turn.id);
  const latest = turnMessages?.length
    ? turnMessages
    : selectExchanges(detail.messages).at(-1)?.answer;
  if (!latest || (turn && !turnMessages?.length && latest.some((m) => m.turnId))) return;
  return latest
    .filter(isFinalAssistant)
    .map((m) => m.text)
    .join('\n\n');
}

function clipSafe(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return trimmed.slice(0, maxChars).replace(/[\uD800-\uDBFF]$/, '');
}

export function resolveAnchoredReviewReply(
  detail: Detail | undefined,
  delegation: MatterDelegation,
): { finalReply?: string; digest?: string; anchored: boolean } {
  const childLast = callback(delegation).child?.last;
  const isFailedOrInterrupted =
    delegation.lastChildActivity === 'failed' ||
    delegation.lastChildActivity === 'interrupted' ||
    childLast?.state === 'failed' ||
    childLast?.state === 'interrupted';
  const anchoredId = childLast?.reply;

  if (delegation.status !== 'reviewing') {
    return { finalReply: undefined, anchored: false };
  }

  // A failed/interrupted round without its own fresh reply MUST NOT inherit or replay
  // a previous round's completed answer (`FIRST_ANSWER`) in either `finalReply` or `digest`.
  if (isFailedOrInterrupted && !anchoredId) {
    const safeFailureDigest =
      delegation.lastSummary &&
      (delegation.lastSummary.startsWith('[执行失败]') ||
        delegation.lastSummary.startsWith('[已中断]'))
        ? delegation.lastSummary
        : delegation.lastChildActivity === 'failed' || childLast?.state === 'failed'
          ? '[执行失败] 本轮执行失败'
          : '[已中断] 本轮执行已中断';
    return {
      finalReply: undefined,
      digest: safeFailureDigest,
      anchored: true,
    };
  }

  if (!anchoredId) {
    // When `childLast` explicitly recorded an `idle` round with no final assistant reply
    // (e.g. a tool-only / commentary-only turn), use the persisted round summary directly
    // and never scrape older turns from `detail`.
    if (childLast?.state === 'idle' && delegation.lastSummary) {
      return {
        finalReply: undefined,
        digest: delegation.lastSummary,
        anchored: true,
      };
    }
    return {
      finalReply: detail ? fullReply(detail) : undefined,
      anchored: false,
    };
  }

  const persisted = delegationRearmMeta(delegation)?.anchoredReply;
  const afterReplyId = persisted?.id === anchoredId ? persisted.afterReplyId : undefined;
  const fromDetail = detail ? fullReply(detail, anchoredId, afterReplyId) : undefined;
  const text = fromDetail ?? (persisted?.id === anchoredId ? persisted.text : undefined);
  if (text) {
    const trimmedText = text.trim();
    let digest: string;
    if (trimmedText.length <= 600 && !trimmedText.includes('```')) {
      digest = trimmedText;
    } else if (fromDetail && detail) {
      const idx = detail.messages.findIndex((m) => m.id === anchoredId);
      const afterIdx =
        afterReplyId && afterReplyId !== anchoredId
          ? detail.messages.findIndex((m) => m.id === afterReplyId)
          : -1;
      let lastUserIdx = -1;
      for (let i = idx - 1; i >= 0; i--) {
        if (detail.messages[i]!.role === 'user') {
          lastUserIdx = i;
          break;
        }
      }
      const startExclusive = Math.max(afterIdx >= 0 && afterIdx < idx ? afterIdx : -1, lastUserIdx);
      const startIdx = startExclusive + 1;
      const slicedDetail: Detail =
        idx >= 0 ? { ...detail, messages: detail.messages.slice(startIdx, idx + 1) } : detail;
      digest = extractMentionDigest(slicedDetail) ?? clipSafe(text, 600);
    } else {
      digest = clipSafe(text, 600);
    }
    return {
      finalReply: text,
      digest,
      anchored: true,
    };
  }
  // Legacy row whose anchored reply slid out of the history window and has no persisted
  // `anchoredReply`: fall back ONLY to the persisted delegation summary (never extract a
  // newer generation's answer from `detail`).
  return {
    finalReply: undefined,
    digest: delegation.lastSummary,
    anchored: true,
  };
}
