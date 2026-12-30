import {
  parsePromptEnvelopes,
  sessionMentionLimits,
  type Activity,
  type Message,
  type SessionMention,
} from '@ai-pier/core';
import type { DraftImage } from './draft-images.ts';
import type { PersistedDraftAttachment } from './draft-attachments.ts';
import {
  CLEARED_REQUEST_ENVELOPE,
  EMPTY_REQUEST_ENVELOPE,
  readDraftPendingReconciles,
  upsertPendingReconcile,
  type Draft,
} from './draft-schema.ts';
import { combineDraftText } from './draft-events.ts';
import { computeDraftContentSignature } from './send-in-progress-details.ts';
import {
  evaluateSubmissionEvidence,
  isValidEvidenceTimestamp,
  SYNC_ACTION_GRACE_MS,
  SYNC_NEEDS_REVIEW_MS,
  SYNC_UNLINKED_GRACE_MS,
  type SubmissionReconcilePhase,
} from './submission-evidence.ts';

export {
  isValidEvidenceTimestamp as isValidTimestamp,
  SYNC_ACTION_GRACE_MS,
  SYNC_NEEDS_REVIEW_MS,
  SYNC_UNLINKED_GRACE_MS,
  type SubmissionReconcilePhase,
};
/** Authoritative history whose earliest timestamp is strictly past `submittedAt + 60s` has passed this send. */
export const HISTORY_WINDOW_PASSED_MS = 60_000;
/** A strictly newer user message after `submittedAt + 5s` proves conversation moved on. */
export const NEWER_USER_TURN_GRACE_MS = 5_000;
/** Lower bound offset for restart/lost-mapping strict same-text same-window match. */
export const TEXT_MATCH_BEFORE_MS = 5_000;
/** Upper bound offset for restart/lost-mapping strict same-text same-window match. */
export const TEXT_MATCH_AFTER_MS = 120_000;

export interface ReconcileCandidate {
  requestId: string;
  text: string;
  imageCount: number;
  status: 'pending' | 'success';
  at?: number;
  acceptedAt?: number;
  clientId?: string;
  receiptTurnId?: string;
  deliveryMode?: 'steer' | 'queue';
  stored?: boolean;
}

export type ReconcileReason = 'history_window_passed' | 'newer_user_turn' | 'text_window_matched';

export interface UnlinkedEvaluation {
  /** Authoritative transcript proves this local copy already landed or was passed; safe to clean up. */
  autoSettled: boolean;
  reason?: ReconcileReason;
  /** Matched server message ID when `reason === 'text_window_matched'`, to prevent double-claiming. */
  matchedMessageId?: string;
  /** Explicit reconciliation state-machine phase. */
  phase: SubmissionReconcilePhase;
  /** True when the copy should be presented as unlinked rather than still syncing. */
  unlinked: boolean;
  /** True when clear/restore controls should be offered to the user. */
  canManage: boolean;
  /** Earliest future timestamp (epoch ms) when `canManage`, `phase`, or `unlinked` will change. */
  nextDeadline?: number;
}

export function formatSubmissionTimestamp(at?: number): string | undefined {
  return isValidEvidenceTimestamp(at) ? new Date(at).toISOString() : undefined;
}

/**
 * Guard pending-send cancellation against races where the mutation already settled
 * (e.g. transitioned to `'success'` and entered handoff) right as the user clicked Cancel.
 */
export function canCancelPendingSubmission(input: {
  hasInflightEntry: boolean;
  mutationStatus?: 'idle' | 'pending' | 'success' | 'error';
}): boolean {
  if (input.mutationStatus !== undefined && input.mutationStatus !== 'pending') {
    return false;
  }
  return input.hasInflightEntry || input.mutationStatus === 'pending';
}

export function parseMessageTimestamp(at?: string): number | undefined {
  if (!at) return undefined;
  const parsed = Date.parse(at);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export function normalizeSubmissionText(text: string): string {
  return text.replace(/\r\n?/g, '\n').trim();
}

export interface SubmissionMessageIndex {
  /** Committed (`!provisional`) user messages grouped by `sourceMessageId`. */
  readonly committedBySourceId: ReadonlyMap<string, readonly Message[]>;
  /** All messages grouped by `turnId`. */
  readonly byTurnId: ReadonlyMap<string, readonly Message[]>;
  /** `sourceMessageId` values currently rendered by non-attachment provisional user overlays. */
  readonly provisionalSourceIds: ReadonlySet<string>;
  /** Normalized text values currently rendered by non-attachment provisional user overlays. */
  readonly provisionalNormalizedTexts: ReadonlySet<string>;
}

const EMPTY_MESSAGE_LIST: readonly Message[] = [];

/**
 * Single `O(M)` pass over transcript messages to pre-index committed user inputs,
 * turn buckets, and provisional overlays so reconciling `P` pending/local submissions
 * runs in `O(P + M)` instead of `O(P × M)`.
 */
export function buildSubmissionMessageIndex(messages: readonly Message[]): SubmissionMessageIndex {
  const committedBySourceId = new Map<string, Message[]>();
  const byTurnId = new Map<string, Message[]>();
  const provisionalSourceIds = new Set<string>();
  const provisionalNormalizedTexts = new Set<string>();

  for (const message of messages) {
    if (message.turnId) {
      let turnList = byTurnId.get(message.turnId);
      if (!turnList) {
        turnList = [];
        byTurnId.set(message.turnId, turnList);
      }
      turnList.push(message);
    }
    if (message.role !== 'user') continue;
    if (message.provisional) {
      if (message.presentation?.kind !== 'attachment') {
        if (message.sourceMessageId) provisionalSourceIds.add(message.sourceMessageId);
        const normalized = normalizeSubmissionText(message.text);
        if (normalized.length > 0) provisionalNormalizedTexts.add(normalized);
      }
      continue;
    }
    if (message.sourceMessageId) {
      let list = committedBySourceId.get(message.sourceMessageId);
      if (!list) {
        list = [];
        committedBySourceId.set(message.sourceMessageId, list);
      }
      list.push(message);
    }
  }

  return {
    committedBySourceId,
    byTurnId,
    provisionalSourceIds,
    provisionalNormalizedTexts,
  };
}

/**
 * Resolve exact committed input linkage and provisional visibility for one submission
 * in `O(1)` average time using a prebuilt `SubmissionMessageIndex`.
 */
export function matchSubmissionFromIndex(
  index: SubmissionMessageIndex,
  candidate: { requestId: string; text: string; clientId?: string },
): { input: readonly Message[]; linked: boolean; provisionalVisible: boolean } {
  const { requestId, text, clientId } = candidate;
  const input = index.committedBySourceId.get(requestId) ?? EMPTY_MESSAGE_LIST;
  const linked =
    input.length > 0 &&
    (clientId === undefined || clientId === requestId) &&
    input.every((m) => m.turnId === input[0]!.turnId);
  if (linked) {
    return { input, linked: true, provisionalVisible: false };
  }
  const normalizedText = normalizeSubmissionText(text);
  const provisionalVisible =
    index.provisionalSourceIds.has(requestId) ||
    (normalizedText.length > 0 && index.provisionalNormalizedTexts.has(normalizedText));
  return { input, linked: false, provisionalVisible };
}

const AUTOMATED_USER_ENVELOPE =
  /^\s*<pier-(?:[a-z0-9-]+-events|peer-message|(?:system|cron|automation|callback|notification)(?:-[a-z0-9-]+)?)(?:\s[^>]*)?>\r?\n/i;

/**
 * Identify structured automated callback / peer-forwarded messages stored under `role === 'user'`.
 * Used to prevent automatic callbacks or cross-session deliveries from evicting an unlinked human send.
 */
export function isAutomatedOrForwardedUserMessage(text: string): boolean {
  if (!text) return false;
  if (parsePromptEnvelopes(text).peer) return true;
  return AUTOMATED_USER_ENVELOPE.test(text);
}

function matchesOutgoingText(message: Message, normalizedTarget: string): boolean {
  if (!normalizedTarget) return false;
  if (normalizeSubmissionText(message.text) === normalizedTarget) return true;
  const parsed = parsePromptEnvelopes(message.text).text;
  return parsed !== message.text && normalizeSubmissionText(parsed) === normalizedTarget;
}

function countLandedAttachmentsForUserMessage(messages: readonly Message[], index: number): number {
  const target = messages[index];
  if (target.sourceMessageId) {
    let count = 0;
    for (const message of messages) {
      if (
        !message.provisional &&
        message.role === 'user' &&
        message.sourceMessageId === target.sourceMessageId &&
        message.presentation?.kind === 'attachment' &&
        Boolean(message.presentation.imageKey)
      ) {
        count += 1;
      }
    }
    if (count > 0) return count;
  }

  let count = 0;
  // Scan contiguous user attachment messages immediately before/after the prompt within the same turn.
  for (let i = index - 1; i >= 0; i -= 1) {
    const candidate = messages[i];
    if (
      candidate.provisional ||
      candidate.role !== 'user' ||
      candidate.presentation?.kind !== 'attachment'
    )
      break;
    if (target.turnId !== undefined && candidate.turnId !== target.turnId) break;
    if (candidate.presentation.imageKey) count += 1;
  }
  for (let i = index + 1; i < messages.length; i += 1) {
    const candidate = messages[i];
    if (
      candidate.provisional ||
      candidate.role !== 'user' ||
      candidate.presentation?.kind !== 'attachment'
    )
      break;
    if (target.turnId !== undefined && candidate.turnId !== target.turnId) break;
    if (candidate.presentation.imageKey) count += 1;
  }
  return count;
}

export function findEarliestMessageTimestamp(messages: readonly Message[]): number | undefined {
  let earliest: number | undefined;
  for (const message of messages) {
    if (message.provisional) continue;
    const ms = parseMessageTimestamp(message.at);
    if (ms !== undefined && (earliest === undefined || ms < earliest)) {
      earliest = ms;
    }
  }
  return earliest;
}

/**
 * Evaluate a non-linked (`!linked`) submission against authoritative transcript messages and wall time.
 *
 * Strict exact-ID matching (`m.role === 'user' && m.sourceMessageId === requestId`) is handled
 * before calling this helper. This function handles:
 * 1) Deterministic auto-reconciliation for `status === 'success'` when authoritative history proves
 *    the submission already landed or was passed (compaction, pagination, newer user turn, or
 *    restart/lost-mapping same-text same-window match).
 * 2) Bounded sync grace timers (`SYNC_ACTION_GRACE_MS` -> controls; `SYNC_UNLINKED_GRACE_MS` ->
 *    `unlinked`), plus immediate `unlinked` for legacy stored drafts missing `submittedAt`.
 */
export function evaluateUnlinkedSubmission(input: {
  candidate: ReconcileCandidate;
  messages: readonly Message[];
  earliestMessageAt?: number;
  otherLocalRequestIds: ReadonlySet<string>;
  claimedMessageIds: ReadonlySet<string>;
  activeTurnIds?: ReadonlySet<string>;
  sessionActivityState?: Activity['state'];
  authoritativeHistoryUpdatedAt?: number;
  now: number;
}): UnlinkedEvaluation {
  const {
    candidate,
    messages,
    otherLocalRequestIds,
    claimedMessageIds,
    activeTurnIds,
    sessionActivityState,
    authoritativeHistoryUpdatedAt,
    now,
  } = input;
  if (candidate.status !== 'success') {
    return { autoSettled: false, phase: 'sending', unlinked: false, canManage: false };
  }

  const submittedAt = isValidEvidenceTimestamp(candidate.at) ? candidate.at : undefined;
  const acceptedAt = isValidEvidenceTimestamp(candidate.acceptedAt)
    ? candidate.acceptedAt
    : undefined;
  const anchorAt = acceptedAt ?? submittedAt;
  const hasImages = candidate.imageCount > 0;
  const normalizedTarget = normalizeSubmissionText(candidate.text);
  const candidateIsAutomated = isAutomatedOrForwardedUserMessage(candidate.text);
  const isStrongSteer =
    candidate.deliveryMode === 'steer' &&
    candidate.clientId !== undefined &&
    candidate.clientId === candidate.requestId;

  if (anchorAt !== undefined) {
    const earliestMessageAt = input.earliestMessageAt ?? findEarliestMessageTimestamp(messages);

    // (a) History window moved strictly past `anchorAt + 60s` (compacted or paged out).
    // Strong-identity steer copies are never evicted solely by pagination/window movement.
    if (
      !isStrongSteer &&
      earliestMessageAt !== undefined &&
      earliestMessageAt > anchorAt + HISTORY_WINDOW_PASSED_MS
    ) {
      return {
        autoSettled: true,
        reason: 'history_window_passed',
        phase: 'linked',
        unlinked: false,
        canManage: false,
      };
    }

    // (b) A strictly newer *direct human* committed user turn (`> anchorAt + 5s`) already exists
    // in authoritative history after the session has settled back to an inactive state.
    // Never evict an unlinked local copy while the session is still running/waiting (rapid back-to-back
    // sends can commit out of order), for strong-identity steer copies, or because of provisional
    // overlays, automated event callbacks, cross-session peer envelopes, or sibling local submissions.
    const isActiveSession =
      sessionActivityState === 'running' ||
      sessionActivityState === 'waiting-approval' ||
      sessionActivityState === 'waiting-input';
    if (!hasImages && !isActiveSession && !isStrongSteer) {
      for (const message of messages) {
        if (message.provisional) continue;
        if (message.role !== 'user' || message.presentation?.kind === 'attachment') continue;
        if (message.sourceMessageId === candidate.requestId) continue;
        if (claimedMessageIds.has(message.id)) continue;
        if (message.sourceMessageId && otherLocalRequestIds.has(message.sourceMessageId)) continue;
        if (isAutomatedOrForwardedUserMessage(message.text)) continue;
        const msgAt = parseMessageTimestamp(message.at);
        if (msgAt === undefined || msgAt <= anchorAt + NEWER_USER_TURN_GRACE_MS) continue;
        return {
          autoSettled: true,
          reason: 'newer_user_turn',
          phase: 'linked',
          unlinked: false,
          canManage: false,
        };
      }
    }

    // (c) Restart/lost-mapping: strict same normalized text within `[anchorAt - 5s, anchorAt + 120s]`,
    // committed (never provisional), not bound to another local requestId and not already claimed.
    if (normalizedTarget.length > 0) {
      const windowStart = (submittedAt ?? anchorAt) - TEXT_MATCH_BEFORE_MS;
      const windowEnd = anchorAt + TEXT_MATCH_AFTER_MS;
      for (let i = 0; i < messages.length; i += 1) {
        const message = messages[i];
        if (message.provisional) continue;
        if (message.role !== 'user' || message.presentation?.kind === 'attachment') continue;
        if (claimedMessageIds.has(message.id)) continue;
        if (message.sourceMessageId && otherLocalRequestIds.has(message.sourceMessageId)) continue;
        if (
          isStrongSteer &&
          candidate.receiptTurnId &&
          message.turnId &&
          message.turnId !== candidate.receiptTurnId
        ) {
          continue;
        }
        if (!candidateIsAutomated && isAutomatedOrForwardedUserMessage(message.text)) continue;
        const msgAt = parseMessageTimestamp(message.at);
        if (msgAt === undefined || msgAt < windowStart || msgAt > windowEnd) continue;
        if (!matchesOutgoingText(message, normalizedTarget)) continue;
        // Preserve local image previews unless the native attachments have also landed.
        if (hasImages) {
          const landedImages = countLandedAttachmentsForUserMessage(messages, i);
          if (landedImages < candidate.imageCount) continue;
        }
        return {
          autoSettled: true,
          reason: 'text_window_matched',
          matchedMessageId: message.id,
          phase: 'linked',
          unlinked: false,
          canManage: false,
        };
      }
    }
  }

  const evidence = evaluateSubmissionEvidence({
    status: candidate.status,
    requestId: candidate.requestId,
    clientId: candidate.clientId,
    receiptTurnId: candidate.receiptTurnId,
    deliveryMode: candidate.deliveryMode,
    submittedAt,
    acceptedAt,
    stored: candidate.stored,
    linked: false,
    activeTurnIds,
    sessionActivityState,
    authoritativeHistoryUpdatedAt,
    now,
  });

  return {
    autoSettled: false,
    phase: evidence.phase,
    unlinked: evidence.unlinked,
    canManage: evidence.canManage,
    nextDeadline: evidence.nextDeadline,
  };
}

/**
 * Evaluate bounded timeout state for a linked submission whose image attachments have not all landed yet.
 */
export function evaluateAttachmentsOnlySync(input: {
  status: 'pending' | 'success';
  at?: number;
  acceptedAt?: number;
  requestId?: string;
  clientId?: string;
  receiptTurnId?: string;
  deliveryMode?: 'steer' | 'queue';
  activeTurnIds?: ReadonlySet<string>;
  sessionActivityState?: Activity['state'];
  authoritativeHistoryUpdatedAt?: number;
  stored?: boolean;
  now: number;
}): {
  phase: SubmissionReconcilePhase;
  unlinked: boolean;
  canManage: boolean;
  nextDeadline?: number;
} {
  const evidence = evaluateSubmissionEvidence({
    status: input.status,
    requestId: input.requestId ?? 'attachments',
    clientId: input.clientId ?? input.requestId ?? 'attachments',
    receiptTurnId: input.receiptTurnId,
    deliveryMode: input.deliveryMode,
    submittedAt: input.at,
    acceptedAt: input.acceptedAt,
    stored: input.stored,
    linked: false,
    activeTurnIds: input.activeTurnIds,
    sessionActivityState: input.sessionActivityState,
    authoritativeHistoryUpdatedAt: input.authoritativeHistoryUpdatedAt,
    now: input.now,
  });
  return {
    phase: evidence.phase,
    unlinked: evidence.unlinked,
    canManage: evidence.canManage,
    nextDeadline: evidence.nextDeadline,
  };
}

function mergeMentions(
  existing: readonly SessionMention[] | undefined,
  restored: readonly SessionMention[] | undefined,
): SessionMention[] | undefined {
  if (!existing?.length && !restored?.length) return undefined;
  const seen = new Set<string>();
  const merged: SessionMention[] = [];
  for (const item of [...(existing ?? []), ...(restored ?? [])]) {
    if (seen.has(item.sessionId)) continue;
    seen.add(item.sessionId);
    merged.push(item);
    if (merged.length >= sessionMentionLimits.count) break;
  }
  return merged.length ? merged : undefined;
}

function mergeDraftImages(
  existing: readonly DraftImage[] | undefined,
  restored: readonly DraftImage[] | undefined,
): DraftImage[] | undefined {
  if (!existing?.length && !restored?.length) return undefined;
  const seen = new Set<string>();
  const merged: DraftImage[] = [];
  for (const item of [...(existing ?? []), ...(restored ?? [])]) {
    if (seen.has(item.key)) continue;
    seen.add(item.key);
    merged.push(item);
  }
  return merged.length ? merged : undefined;
}

function mergeDraftAttachments(
  existing?: readonly PersistedDraftAttachment[],
  restored?: readonly PersistedDraftAttachment[],
): PersistedDraftAttachment[] | undefined {
  if (!existing?.length && !restored?.length) return undefined;
  const merged: PersistedDraftAttachment[] = [];
  const seen = new Set<string>();
  for (const item of [...(existing ?? []), ...(restored ?? [])]) {
    if (seen.has(item.key)) continue;
    seen.add(item.key);
    merged.push(item);
  }
  return merged.length ? merged : undefined;
}

/**
 * Pure draft merge used by both "放回输入框" (restore unlinked/syncing copy) and "取消发送" (cancel pending).
 * Never overwrites newer text the user has already started typing.
 */
export function buildRestoredComposerDraft(
  current: Draft,
  payload: {
    requestId: string;
    text: string;
    mentions?: readonly SessionMention[];
    images?: readonly DraftImage[];
    attachments?: readonly PersistedDraftAttachment[];
  },
  options?: { preserveRequestId?: boolean },
): Draft {
  const preserveRequestId = options?.preserveRequestId === true;
  // Pending send cancellation when the editable draft still owns this exact requestId:
  // unlock or keep locked in place without duplicating its text or injecting formatted attachments.
  if (current.requestId === payload.requestId) {
    const nextDraft: Draft = {
      ...current,
      text: current.text || payload.text,
      mentions: mergeMentions(current.mentions, payload.mentions),
      images: mergeDraftImages(current.images, payload.images),
      attachments: mergeDraftAttachments(current.attachments, payload.attachments),
      ...(preserveRequestId ? { failedSend: undefined } : CLEARED_REQUEST_ENVELOPE),
    };
    return preserveRequestId
      ? {
          ...nextDraft,
          requestDraftSignature: computeDraftContentSignature(nextDraft),
          requestCancelled: true,
        }
      : nextDraft;
  }

  const hasCurrentPayload = Boolean(
    current.text.trim() ||
    current.images?.length ||
    current.attachments?.length ||
    current.mentions?.length,
  );
  // When cancelling an in-flight send while the user has ALREADY started typing an unrelated
  // new draft in the composer, NEVER merge the cancelled text or bind the cancelled requestId
  // onto the new draft — otherwise settling the cancelled operation would wipe the user's work.
  if (preserveRequestId && hasCurrentPayload) {
    const preview = payload.text.trim().slice(0, 120);
    return {
      ...current,
      pendingReconcile: undefined,
      pendingReconciles: upsertPendingReconcile(readDraftPendingReconciles(current), {
        requestId: payload.requestId,
        at: Date.now(),
        ...(preview ? { textPreview: preview } : {}),
      }),
    };
  }

  const existingText = current.text;
  const restoredText = payload.text;
  const nextText = !existingText.trim()
    ? restoredText
    : !restoredText.trim() ||
        normalizeSubmissionText(existingText) === normalizeSubmissionText(restoredText)
      ? existingText
      : combineDraftText(existingText, restoredText);

  const restoredDraft: Draft = {
    ...current,
    text: nextText,
    mentions: mergeMentions(current.mentions, payload.mentions),
    images: mergeDraftImages(current.images, payload.images),
    attachments: mergeDraftAttachments(current.attachments, payload.attachments),
    ...(preserveRequestId ? { requestId: payload.requestId } : EMPTY_REQUEST_ENVELOPE),
    ...(current.failedSend?.requestId === payload.requestId ? { failedSend: undefined } : {}),
  };
  return preserveRequestId
    ? {
        ...restoredDraft,
        requestDraftSignature: computeDraftContentSignature(restoredDraft),
        requestCancelled: true,
      }
    : restoredDraft;
}
