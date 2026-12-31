import type { Message, TurnSummary } from '@ai-pier/core';
import { isValidEvidenceTimestamp } from '../submission-evidence.ts';
import {
  isAutomatedOrForwardedUserMessage,
  parseMessageTimestamp,
  TEXT_MATCH_AFTER_MS,
} from './text-match.ts';
import type { SubmissionBaseline } from './types.ts';

/** Authoritative history whose earliest timestamp is strictly past `anchorAt + 60s` has passed this send. */
export const HISTORY_WINDOW_PASSED_MS = 60_000;

export interface CommittedHumanUserRecord {
  readonly id: string;
  readonly sourceMessageId?: string;
  readonly at: number;
}

export interface CommittedTailWindow {
  /** Authoritative backend flag (`Boolean(detail.history?.before)`) proving earlier history exists behind this tail window. */
  readonly hasEarlier: boolean;
  /** Earliest valid timestamp across committed (`!provisional`) messages in the current window. */
  readonly earliestMessageAt?: number;
  /**
   * Conservative floor of the committed tail window (`min(earliestMessageAt, earliestCommittedTurnStartedAt)`).
   * Remains `undefined` when no committed message carries a timestamp or when the leading non-provisional
   * turn has neither `startedAt` nor any timestamped committed message (fail-closed).
   */
  readonly earliestWindowAt?: number;
  /** Latest valid server timestamp observed in committed messages, non-provisional turns, or `session.updatedAt`. */
  readonly latestServerAt?: number;
  /** Latest valid timestamp of a committed non-reasoning assistant reply in the tail window. */
  readonly latestAssistantReplyAt?: number;
  /** Turn IDs present in the committed window (committed messages and non-provisional turns). */
  readonly windowTurnIds: ReadonlySet<string>;
  /** Committed user message IDs present in the current window (for O(1) baseline overlap checks). */
  readonly committedUserMessageIds: ReadonlySet<string>;
  /** Committed direct-human user messages carrying valid timestamps. */
  readonly committedHumanUsers: readonly CommittedHumanUserRecord[];
}

export interface TailWindowRolloutCandidate {
  readonly requestId: string;
  readonly status: 'pending' | 'success';
  readonly at?: number;
  readonly acceptedAt?: number;
  readonly receiptTurnId?: string;
}

export interface TailWindowRolloutResult {
  /** True when authoritative tail-window facts prove this send has rolled behind `history.before`. */
  readonly rolledOut: boolean;
  /**
   * Future client timestamp when rollout eligibility will be re-evaluated if every structural
   * tail-window fact already holds except the fresh-send age guard (`TEXT_MATCH_AFTER_MS`).
   */
  readonly nextDeadline?: number;
}

/**
 * Single `O(M + T)` pass inspecting the committed tail window of an authoritative `Detail`
 * snapshot. Provisional messages and provisional-only turns are excluded so ghost overlays
 * cannot skew the committed window floor or turn inventory.
 */
export function inspectCommittedTailWindow(input: {
  messages: readonly Message[];
  turns?: readonly TurnSummary[];
  hasEarlier: boolean;
  sessionUpdatedAt?: string;
}): CommittedTailWindow {
  const { messages, turns, hasEarlier, sessionUpdatedAt } = input;
  const committedTurnIds = new Set<string>();
  const provisionalTurnIds = new Set<string>();
  const timestampedTurnIds = new Set<string>();
  const committedUserMessageIds = new Set<string>();
  const committedHumanUsers: CommittedHumanUserRecord[] = [];

  let earliestMessageAt: number | undefined;
  let latestServerAt = parseMessageTimestamp(sessionUpdatedAt);
  let latestAssistantReplyAt: number | undefined;

  const trackLatest = (ms: number | undefined) => {
    if (ms !== undefined && (latestServerAt === undefined || ms > latestServerAt)) {
      latestServerAt = ms;
    }
  };

  for (const message of messages) {
    const turnId = message.turnId?.trim();
    if (message.provisional) {
      if (turnId) provisionalTurnIds.add(turnId);
      continue;
    }
    if (turnId) committedTurnIds.add(turnId);
    const ms = parseMessageTimestamp(message.at);
    if (ms !== undefined) {
      if (turnId) timestampedTurnIds.add(turnId);
      if (earliestMessageAt === undefined || ms < earliestMessageAt) {
        earliestMessageAt = ms;
      }
      trackLatest(ms);
    }
    if (message.role === 'user') {
      committedUserMessageIds.add(message.id);
      if (
        ms !== undefined &&
        message.presentation?.kind !== 'attachment' &&
        !isAutomatedOrForwardedUserMessage(message.text)
      ) {
        committedHumanUsers.push({
          id: message.id,
          ...(message.sourceMessageId && { sourceMessageId: message.sourceMessageId }),
          at: ms,
        });
      }
      continue;
    }
    if (
      message.role === 'assistant' &&
      message.presentation?.kind !== 'reasoning' &&
      (message.text.trim().length > 0 || message.presentation !== undefined) &&
      ms !== undefined &&
      (latestAssistantReplyAt === undefined || ms > latestAssistantReplyAt)
    ) {
      latestAssistantReplyAt = ms;
    }
  }

  const windowTurnIds = new Set<string>(committedTurnIds);
  let earliestTurnStartedAt: number | undefined;
  let firstCommittedTurnMissingTimestamp = false;
  let sawFirstCommittedTurn = false;

  if (turns) {
    for (const turn of turns) {
      const id = turn.id.trim();
      if (!id) continue;
      if (provisionalTurnIds.has(id) && !committedTurnIds.has(id)) continue;
      windowTurnIds.add(id);
      const startedAt = parseMessageTimestamp(turn.startedAt);
      const completedAt = parseMessageTimestamp(turn.completedAt);
      if (!sawFirstCommittedTurn) {
        sawFirstCommittedTurn = true;
        if (startedAt === undefined && !timestampedTurnIds.has(id)) {
          firstCommittedTurnMissingTimestamp = true;
        }
      }
      if (startedAt !== undefined) {
        if (earliestTurnStartedAt === undefined || startedAt < earliestTurnStartedAt) {
          earliestTurnStartedAt = startedAt;
        }
        trackLatest(startedAt);
      }
      trackLatest(completedAt);
    }
  }

  const earliestWindowAt =
    earliestMessageAt !== undefined && !firstCommittedTurnMissingTimestamp
      ? earliestTurnStartedAt !== undefined
        ? Math.min(earliestMessageAt, earliestTurnStartedAt)
        : earliestMessageAt
      : undefined;

  return {
    hasEarlier,
    earliestMessageAt,
    earliestWindowAt,
    latestServerAt,
    latestAssistantReplyAt,
    windowTurnIds,
    committedUserMessageIds,
    committedHumanUsers,
  };
}

/**
 * Determine whether an acknowledged local submission (`status === 'success'`), including
 * strong-identity `steer` copies and legacy stored drafts, has deterministically rolled
 * behind an authoritative paginated tail window (`hasEarlier === true`).
 *
 * Fail-closed invariants protecting fresh/active/genuinely-lost sends:
 * 1. Never fires without `hasEarlier === true` (unpaginated/full views keep unlanded copies).
 * 2. Never fires while `receiptTurnId` is still active or still present in the tail window.
 * 3. Never fires while any pre-send `baseline` committed user row remains in the window.
 * 4. Never fires while `earliestWindowAt <= anchorAt + HISTORY_WINDOW_PASSED_MS + clockLeadMs`
 *    (so an active turn started before the send, or a behind-clock mobile device, is safe).
 * 5. Requires real committed progress strictly past `windowCutoff` (non-reasoning assistant
 *    reply or unowned direct-human user message).
 * 6. Requires client-clock elapsed age `>= TEXT_MATCH_AFTER_MS` (returning `nextDeadline`
 *    if only the age guard remains so live tabs settle deterministically without reload).
 */
export function evaluateTailWindowRollout(input: {
  candidate: TailWindowRolloutCandidate;
  tailWindow: CommittedTailWindow;
  activeTurnIds?: ReadonlySet<string>;
  baseline?: SubmissionBaseline;
  otherLocalRequestIds: ReadonlySet<string>;
  claimedMessageIds: ReadonlySet<string>;
  now: number;
}): TailWindowRolloutResult {
  const {
    candidate,
    tailWindow,
    activeTurnIds,
    baseline,
    otherLocalRequestIds,
    claimedMessageIds,
    now,
  } = input;

  if (candidate.status !== 'success') return { rolledOut: false };
  if (!tailWindow.hasEarlier) return { rolledOut: false };

  const validAcceptedAt = isValidEvidenceTimestamp(candidate.acceptedAt)
    ? candidate.acceptedAt
    : undefined;
  const validSubmittedAt = isValidEvidenceTimestamp(candidate.at) ? candidate.at : undefined;
  const anchorAt = validAcceptedAt ?? validSubmittedAt;
  if (anchorAt === undefined) return { rolledOut: false };

  const normalizedTurnId = candidate.receiptTurnId?.trim() || undefined;
  if (normalizedTurnId) {
    if (activeTurnIds?.has(normalizedTurnId)) return { rolledOut: false };
    if (tailWindow.windowTurnIds.has(normalizedTurnId)) return { rolledOut: false };
  }

  if (baseline && baseline.committedUserMessageIds.size > 0) {
    for (const id of baseline.committedUserMessageIds) {
      if (tailWindow.committedUserMessageIds.has(id)) {
        return { rolledOut: false };
      }
    }
  }

  if (tailWindow.earliestWindowAt === undefined) return { rolledOut: false };

  const clockLeadMs =
    tailWindow.latestServerAt !== undefined ? Math.max(0, tailWindow.latestServerAt - now) : 0;
  const windowCutoff = anchorAt + HISTORY_WINDOW_PASSED_MS + clockLeadMs;

  if (tailWindow.earliestWindowAt <= windowCutoff) {
    return { rolledOut: false };
  }

  const hasReplyProgress =
    tailWindow.latestAssistantReplyAt !== undefined &&
    tailWindow.latestAssistantReplyAt > windowCutoff;
  let hasHumanUserProgress = false;
  if (!hasReplyProgress) {
    for (const user of tailWindow.committedHumanUsers) {
      if (user.at <= windowCutoff) continue;
      if (user.sourceMessageId === candidate.requestId) continue;
      if (claimedMessageIds.has(user.id)) continue;
      if (user.sourceMessageId && otherLocalRequestIds.has(user.sourceMessageId)) continue;
      hasHumanUserProgress = true;
      break;
    }
  }
  if (!hasReplyProgress && !hasHumanUserProgress) {
    return { rolledOut: false };
  }

  if (now - anchorAt < TEXT_MATCH_AFTER_MS) {
    return { rolledOut: false, nextDeadline: anchorAt + TEXT_MATCH_AFTER_MS };
  }

  return { rolledOut: true };
}
