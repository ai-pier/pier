import { parsePromptEnvelopes, type Activity, type Message, type TurnSummary } from '@ai-pier/core';
import { isActiveSessionState, isValidEvidenceTimestamp } from '../submission-evidence.ts';
import type { SubmissionBaseline, SubmissionInputEntry } from './types.ts';

/** Lower bound offset for restart/lost-mapping strict same-text same-window match. */
export const TEXT_MATCH_BEFORE_MS = 5_000;
/** Upper bound offset for restart/lost-mapping strict same-text same-window match. */
export const TEXT_MATCH_AFTER_MS = 120_000;

const AUTOMATED_USER_ENVELOPE =
  /^\s*<pier-(?:[a-z0-9-]+-(?:events|alert)|peer-message|(?:system|cron|automation|callback|notification)(?:-[a-z0-9-]+)?)(?:\s[^>]*)?>\r?\n/i;

const LEADING_STRUCTURED_ENVELOPE =
  /^\s*<pier-([a-z0-9-]+)(?:\s[^>]*)?>\r?\n([\s\S]*?)\r?\n<\/pier-\1>\s*/i;

const TRAILING_STRUCTURED_ENVELOPE =
  /\r?\n*<pier-([a-z0-9-]+)(?:\s[^>]*)?>\r?\n([\s\S]*?)\r?\n<\/pier-\1>\s*$/i;
const UUID_IDENTITY_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseMessageTimestamp(at?: string): number | undefined {
  if (!at) return undefined;
  const parsed = Date.parse(at);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export function normalizeSubmissionText(text: string): string {
  return text.replace(/\r\n?/g, '\n').trim();
}

/**
 * Strip structured `<pier-*>` prompt envelopes (peer headers, trailing mentions,
 * and generic leading/trailing runtime or plugin context envelopes) in a bounded
 * convergence loop so outgoing user text can be compared accurately against the
 * stored native transcript text.
 */
export function stripStructuredPromptEnvelopes(raw: string): string {
  let body = raw.replace(/\r\n?/g, '\n');
  for (let pass = 0; pass < 8; pass += 1) {
    if (!body.includes('<pier-')) break;
    const before = body;

    const parsed = parsePromptEnvelopes(body);
    if (parsed.text !== body) {
      body = parsed.text;
    }

    const leading = LEADING_STRUCTURED_ENVELOPE.exec(body);
    if (leading) {
      body = body.slice(leading[0].length).trimStart();
    }

    const trailing = TRAILING_STRUCTURED_ENVELOPE.exec(body);
    if (trailing) {
      body = body.slice(0, trailing.index).trimEnd();
    }

    if (body === before) break;
  }
  return body;
}

/**
 * Identify structured automated callback, system-update, or peer-forwarded messages
 * stored under `role === 'user'`. Used to prevent automated deliveries from evicting
 * an unlinked human send.
 */
export function isAutomatedOrForwardedUserMessage(text: string): boolean {
  if (!text) return false;
  if (parsePromptEnvelopes(text).peer) return true;
  if (AUTOMATED_USER_ENVELOPE.test(text)) return true;
  if (!text.includes('<pier-')) return false;

  // Detect standalone non-mention `<pier-*>` envelopes carrying no user-authored body.
  let body = text.replace(/\r\n?/g, '\n').trim();
  let strippedNonMention = false;
  for (let pass = 0; pass < 8; pass += 1) {
    if (!body.includes('<pier-')) break;
    const before = body;
    const leading = LEADING_STRUCTURED_ENVELOPE.exec(body);
    if (leading && leading[1]!.toLowerCase() !== 'mentions') {
      strippedNonMention = true;
      body = body.slice(leading[0].length).trimStart();
    }
    const trailing = TRAILING_STRUCTURED_ENVELOPE.exec(body);
    if (trailing && trailing[1]!.toLowerCase() !== 'mentions') {
      strippedNonMention = true;
      body = body.slice(0, trailing.index).trimEnd();
    }
    if (body === before) break;
  }
  return strippedNonMention && body.trim().length === 0;
}

/** Compare a native transcript user message against normalized outgoing text, tolerating injected `<pier-*>` envelopes. */
export function matchesOutgoingText(message: Message, normalizedTarget: string): boolean {
  if (!normalizedTarget) return false;
  if (normalizeSubmissionText(message.text) === normalizedTarget) return true;
  if (!message.text.includes('<pier-')) return false;
  const stripped = stripStructuredPromptEnvelopes(message.text);
  return stripped !== message.text && normalizeSubmissionText(stripped) === normalizedTarget;
}

/** Count committed native image attachments associated with the user message at `index`. */
export function countLandedAttachmentsForUserMessage(
  messages: readonly Message[],
  index: number,
): number {
  const target = messages[index];
  if (!target) return 0;
  const hasNativeMediaKey = (message: Message) =>
    message.presentation?.kind === 'attachment' &&
    Boolean(message.presentation.assetId || message.presentation.imageKey);

  if (target.sourceMessageId) {
    let count = 0;
    for (const message of messages) {
      if (
        !message.provisional &&
        message.role === 'user' &&
        message.sourceMessageId === target.sourceMessageId &&
        hasNativeMediaKey(message)
      ) {
        count += 1;
      }
    }
    if (count > 0) return count;
  }

  let count = 0;
  for (let i = index - 1; i >= 0; i -= 1) {
    const candidate = messages[i]!;
    if (
      candidate.provisional ||
      candidate.role !== 'user' ||
      candidate.presentation?.kind !== 'attachment'
    ) {
      break;
    }
    if (target.turnId !== undefined && candidate.turnId !== target.turnId) break;
    if (hasNativeMediaKey(candidate)) count += 1;
  }
  for (let i = index + 1; i < messages.length; i += 1) {
    const candidate = messages[i]!;
    if (
      candidate.provisional ||
      candidate.role !== 'user' ||
      candidate.presentation?.kind !== 'attachment'
    ) {
      break;
    }
    if (target.turnId !== undefined && candidate.turnId !== target.turnId) break;
    if (hasNativeMediaKey(candidate)) count += 1;
  }
  return count;
}

/** Return true when `messageIndex` precedes the first committed row of `referenceTurnId`. */
export function isMessageEarlierThanTurn(
  messages: readonly Message[],
  messageIndex: number,
  referenceTurnId?: string,
): boolean {
  const ref = referenceTurnId?.trim();
  if (!ref) return false;
  for (let i = 0; i < messages.length; i += 1) {
    const candidate = messages[i]!;
    if (candidate.provisional) continue;
    if (candidate.turnId === ref) {
      return messageIndex < i;
    }
  }
  return false;
}

interface CommittedReplyInspection {
  readonly hasReply: boolean;
  readonly hasFinalAnswer: boolean;
  readonly replyTurnId?: string;
  readonly latestReplyAt?: number;
  readonly latestReplyWholeSecond: boolean;
}

function isCommittedUserInputRow(message: Message): boolean {
  return (
    !message.provisional &&
    message.role === 'user' &&
    (!message.presentation || message.presentation.kind === 'attachment')
  );
}

/**
 * Inspect committed non-reasoning assistant replies belonging to the user message at `userIndex`.
 *
 * When a runtime drains multiple consecutive `USER_INPUT` turns in a single batch (e.g.
 * `turn-23927/28/29` containing only user inputs followed by `turn-23930` holding the shared
 * reply), Phase 1 walks across contiguous committed user-only turns (skipping no non-user
 * notices/tools/errors) and Phase 2 inspects only the batch's trailing turn (`replyTurnId`).
 */
function inspectCommittedAssistantReplyForUserMessage(
  messages: readonly Message[],
  userIndex: number,
  turnStatusById?: ReadonlyMap<string, TurnSummary['status']>,
): CommittedReplyInspection {
  const userMsg = messages[userIndex];
  if (!userMsg || !isCommittedUserInputRow(userMsg)) {
    return { hasReply: false, hasFinalAnswer: false, latestReplyWholeSecond: false };
  }

  let scanStart = userIndex + 1;
  let batchTurnId = userMsg.turnId;
  while (scanStart < messages.length) {
    const candidate = messages[scanStart]!;
    if (candidate.provisional) {
      scanStart += 1;
      continue;
    }
    if (isCommittedUserInputRow(candidate)) {
      if (candidate.turnId !== undefined && candidate.turnId !== batchTurnId) {
        const prevStatus = batchTurnId ? turnStatusById?.get(batchTurnId) : undefined;
        if (prevStatus === 'failed' || prevStatus === 'interrupted') break;
        batchTurnId = candidate.turnId;
      }
      scanStart += 1;
      continue;
    }
    break;
  }

  let hasReply = false;
  let hasFinalAnswer = false;
  let latestReplyAt: number | undefined;
  let latestReplyWholeSecond = false;
  for (let j = scanStart; j < messages.length; j += 1) {
    const next = messages[j]!;
    if (next.provisional) continue;
    if (batchTurnId !== undefined) {
      if (next.turnId !== undefined && next.turnId !== batchTurnId) break;
    } else if (next.role === 'user' && next.presentation?.kind !== 'attachment') {
      break;
    }
    if (next.role !== 'assistant') continue;
    if (next.presentation?.kind === 'reasoning') continue;
    if (next.text.trim().length > 0 || next.presentation !== undefined) {
      hasReply = true;
      if (next.phase === 'final_answer') hasFinalAnswer = true;
      const parsedAt = parseMessageTimestamp(next.at);
      if (parsedAt !== undefined && (latestReplyAt === undefined || parsedAt >= latestReplyAt)) {
        latestReplyAt = parsedAt;
        latestReplyWholeSecond = parsedAt % 1000 === 0;
      }
    }
  }
  return {
    hasReply,
    hasFinalAnswer,
    ...(hasReply && batchTurnId !== undefined && { replyTurnId: batchTurnId }),
    latestReplyAt,
    latestReplyWholeSecond,
  };
}

/** Return true when the committed user message at `userIndex` already has a committed assistant reply. */
export function hasCommittedAssistantReplyForUserMessage(
  messages: readonly Message[],
  userIndex: number,
): boolean {
  return inspectCommittedAssistantReplyForUserMessage(messages, userIndex).hasReply;
}

function isTerminalTurnStatus(status: TurnSummary['status'] | undefined): boolean {
  return status === 'completed' || status === 'failed' || status === 'interrupted';
}

/**
 * Reconcile an acknowledged (`status === 'success'`) submission whose native user row
 * lacks causal `operationId`/`sourceMessageId` echo (e.g. after a daemon restart or on
 * a non-proving runtime) when ALL four deterministic completion facts hold:
 * 1. An unclaimed, committed, post-baseline user message within `[submittedAt - 5s, anchorAt + 120s]`
 *    matches the outgoing text (accounting for injected `<pier-*>` envelopes).
 * 2. Every uploaded image attachment (if any) has already landed with a native media key.
 * 3. A committed non-reasoning assistant reply already follows that user message in the same turn/exchange.
 * 4. The matched turn is terminal (`completed`/`failed`/`interrupted`) or the session is no longer active.
 */
export function findSettledRepliedUserMessageMatch(params: {
  send: SubmissionInputEntry;
  messages: readonly Message[];
  turnStatusById: ReadonlyMap<string, TurnSummary['status']>;
  activeTurnIds: ReadonlySet<string>;
  sessionActivityState?: Activity['state'];
  baseline?: SubmissionBaseline;
  otherLocalRequestIds: ReadonlySet<string>;
  claimedMessageIds: ReadonlySet<string>;
}): string | undefined {
  const {
    send,
    messages,
    turnStatusById,
    activeTurnIds,
    sessionActivityState,
    baseline,
    otherLocalRequestIds,
    claimedMessageIds,
  } = params;
  if (send.status !== 'success') return undefined;

  const normalizedTarget = normalizeSubmissionText(send.outgoing.text);
  if (!normalizedTarget) return undefined;

  const submittedAt = isValidEvidenceTimestamp(send.at) ? send.at : undefined;
  const acceptedAt = isValidEvidenceTimestamp(send.acceptedAt) ? send.acceptedAt : undefined;
  const anchorAt = acceptedAt ?? submittedAt;
  if (anchorAt === undefined) return undefined;

  const imageCount = send.outgoing.images?.length ?? 0;
  const candidateIsAutomated = isAutomatedOrForwardedUserMessage(send.outgoing.text);
  const windowStart = (submittedAt ?? anchorAt) - TEXT_MATCH_BEFORE_MS;
  const windowEnd = anchorAt + TEXT_MATCH_AFTER_MS;
  const sessionInactive = !isActiveSessionState(sessionActivityState);

  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i]!;
    if (message.provisional) continue;
    if (message.role !== 'user' || message.presentation?.kind === 'attachment') continue;
    if (claimedMessageIds.has(message.id)) continue;
    if (message.operationId && message.operationId !== send.outgoing.requestId) continue;
    if (message.sourceMessageId && otherLocalRequestIds.has(message.sourceMessageId)) continue;
    if (
      message.sourceMessageId &&
      UUID_IDENTITY_PATTERN.test(message.sourceMessageId) &&
      message.sourceMessageId !== send.outgoing.requestId &&
      message.sourceMessageId !== send.clientId
    ) {
      continue;
    }
    if (baseline && baseline.committedUserMessageIds.has(message.id)) continue;

    if (
      send.deliveryMode === 'steer' &&
      send.receiptTurnId &&
      message.turnId &&
      message.turnId !== send.receiptTurnId &&
      (activeTurnIds.has(send.receiptTurnId) ||
        isMessageEarlierThanTurn(messages, i, send.receiptTurnId))
    ) {
      continue;
    }

    if (!candidateIsAutomated && isAutomatedOrForwardedUserMessage(message.text)) continue;

    const msgAt = parseMessageTimestamp(message.at);
    if (msgAt === undefined || msgAt < windowStart || msgAt > windowEnd) continue;
    if (!matchesOutgoingText(message, normalizedTarget)) continue;

    if (imageCount > 0 && countLandedAttachmentsForUserMessage(messages, i) < imageCount) {
      continue;
    }

    const reply = inspectCommittedAssistantReplyForUserMessage(messages, i, turnStatusById);
    if (!reply.hasReply) continue;
    const replyTurnId = reply.replyTurnId ?? message.turnId;
    const turnTerminal =
      replyTurnId !== undefined && isTerminalTurnStatus(turnStatusById.get(replyTurnId));
    // While background tasks or watchdogs keep the session active (or delay turn.completed),
    // a committed `final_answer` reply still proves this prompt landed and was answered.
    if (!sessionInactive && !turnTerminal && !reply.hasFinalAnswer) continue;
    // Causal timestamp guard: a reply completed strictly before this send started belongs to
    // an earlier turn (e.g. consecutive identical prompts across a reload) and must never settle it.
    if (reply.latestReplyAt !== undefined) {
      const causalFloor = submittedAt ?? anchorAt;
      const minReplyAt = reply.latestReplyWholeSecond
        ? Math.floor(causalFloor / 1000) * 1000
        : causalFloor;
      if (reply.latestReplyAt < minReplyAt) continue;
    }

    return message.id;
  }

  return undefined;
}

/**
 * Detect a committed native user input that arrived strictly AFTER this operation's
 * baseline without causal identity proof (e.g. external same-text input or an adapter
 * unable to echo `operationId`/`sourceMessageId`).
 *
 * Returns `true` ONLY when an unowned post-baseline native input matches our outgoing
 * text (or an unowned native user image attachment arrived for a pure-image send).
 * Never claims messages already owned by another local request.
 */
export function hasUnprovenPostBaselineNativeArrival(params: {
  send: SubmissionInputEntry;
  committedUserMessages: readonly Message[];
  baseline?: SubmissionBaseline;
  otherLocalRequestIds: ReadonlySet<string>;
  claimedMessageIds: ReadonlySet<string>;
}): boolean {
  const { send, committedUserMessages, baseline, otherLocalRequestIds, claimedMessageIds } = params;
  const normalizedTarget = normalizeSubmissionText(send.outgoing.text);
  const imageCount = send.outgoing.images?.length ?? 0;
  const isPureImage = normalizedTarget.length === 0 && imageCount > 0;
  if (!normalizedTarget && !isPureImage) return false;

  const submittedAt = isValidEvidenceTimestamp(send.at) ? send.at : undefined;
  const acceptedAt = isValidEvidenceTimestamp(send.acceptedAt) ? send.acceptedAt : undefined;
  const anchorAt = submittedAt ?? acceptedAt;
  const candidateIsAutomated = isAutomatedOrForwardedUserMessage(send.outgoing.text);

  for (const message of committedUserMessages) {
    if (claimedMessageIds.has(message.id)) continue;
    if (message.operationId && otherLocalRequestIds.has(message.operationId)) continue;
    if (message.sourceMessageId && otherLocalRequestIds.has(message.sourceMessageId)) continue;
    if (message.operationId === send.outgoing.requestId) continue;
    if (message.sourceMessageId === send.outgoing.requestId) continue;

    // Strictly post-baseline check: if we captured a baseline snapshot before send,
    // any message present in the baseline cannot be a post-baseline arrival.
    if (baseline) {
      if (baseline.committedUserMessageIds.has(message.id)) continue;
    } else if (anchorAt !== undefined) {
      const msgAt = parseMessageTimestamp(message.at);
      if (msgAt === undefined || msgAt < anchorAt - TEXT_MATCH_BEFORE_MS) continue;
    } else {
      continue;
    }

    if (isPureImage) {
      if (
        message.presentation?.kind === 'attachment' &&
        (message.presentation.assetId || message.presentation.imageKey)
      ) {
        return true;
      }
      continue;
    }

    if (message.presentation?.kind === 'attachment') continue;
    if (!candidateIsAutomated && isAutomatedOrForwardedUserMessage(message.text)) continue;
    if (matchesOutgoingText(message, normalizedTarget)) {
      return true;
    }
  }
  return false;
}
