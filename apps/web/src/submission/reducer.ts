import { parsePromptEnvelopes, type Message } from '@ai-pier/core';
import type { LocalImagePreview } from '@ai-pier/react';
import {
  collectActiveTurnIds,
  evaluateSubmissionEvidence,
  isValidEvidenceTimestamp,
} from '../submission-evidence.ts';
import {
  evaluateAttachmentsOnlySync,
  evaluateUnlinkedSubmission,
  findEarliestMessageTimestamp,
  isAutomatedOrForwardedUserMessage,
  normalizeSubmissionText,
  parseMessageTimestamp,
  TEXT_MATCH_AFTER_MS,
  TEXT_MATCH_BEFORE_MS,
} from '../submission-reconcile.ts';
import { advanceMonotonicStage, submissionScopeKey } from './baseline.ts';
import type {
  IndexedTranscriptInputs,
  SubmissionBaseline,
  SubmissionInputEntry,
  SubmissionLifecycleStage,
  SubmissionPreviewItem,
  SubmissionProjectionInput,
  SubmissionProjectionResult,
} from './types.ts';

function attachmentKeysOf(
  messages: readonly Message[],
  options?: { allowUnmaterializedFallback?: boolean },
): string[] {
  const keys: string[] = [];
  for (const message of messages) {
    if (message.presentation?.kind !== 'attachment') continue;
    const key = message.presentation.assetId ?? message.presentation.imageKey;
    if (key) {
      keys.push(key);
    } else if (
      options?.allowUnmaterializedFallback &&
      (message.presentation.imageSource === 'input' ||
        message.presentation.mediaType?.startsWith('image/'))
    ) {
      keys.push(message.id);
    }
  }
  return keys;
}

function indexTranscriptInputs(messages: readonly Message[]): IndexedTranscriptInputs {
  const committedByOpOrSourceId = new Map<string, Message[]>();
  const provisionalByOpOrSourceId = new Map<string, Message[]>();
  const committedUserMessages: Message[] = [];

  const pushUnique = (map: Map<string, Message[]>, key: string, message: Message) => {
    let list = map.get(key);
    if (!list) {
      list = [];
      map.set(key, list);
    }
    if (!list.includes(message)) list.push(message);
  };

  for (const message of messages) {
    if (message.role !== 'user') continue;
    if (message.provisional) {
      if (message.operationId) pushUnique(provisionalByOpOrSourceId, message.operationId, message);
      if (message.sourceMessageId) {
        pushUnique(provisionalByOpOrSourceId, message.sourceMessageId, message);
      }
      continue;
    }
    committedUserMessages.push(message);
    if (message.operationId) pushUnique(committedByOpOrSourceId, message.operationId, message);
    if (message.sourceMessageId) {
      pushUnique(committedByOpOrSourceId, message.sourceMessageId, message);
    }
  }

  return { committedByOpOrSourceId, provisionalByOpOrSourceId, committedUserMessages };
}

function matchesOutgoingText(message: Message, normalizedTarget: string): boolean {
  if (!normalizedTarget) return false;
  if (normalizeSubmissionText(message.text) === normalizedTarget) return true;
  const parsed = parsePromptEnvelopes(message.text).text;
  return parsed !== message.text && normalizeSubmissionText(parsed) === normalizedTarget;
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
function hasUnprovenPostBaselineNativeArrival(params: {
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

/**
 * Single-projection deterministic reducer for all active/persisted session submissions.
 *
 * Zero-Duplicate-Bubble Invariants:
 * 1. Exact committed native match (`operationId` / `sourceMessageId`) takes precedence
 *    (even while HTTP ACK is still pending) -> `bound -> nativeReady`.
 * 2. Exact same-operation adapter provisional takes second precedence (EVEN WHEN
 *    `status === 'pending'` OR `images.length > 0`) -> NEVER draws a second text bubble;
 *    merges local image previews onto the provisional's attachment slots and retains the
 *    durable local copy until native commit.
 * 3. Post-baseline unproven native arrival (external same-text input or non-proving
 *    runtime) transitions the local operation into the independent `unconfirmed` status
 *    area ("已接收，待确认关联") — NEVER draws a second text bubble, NEVER mis-binds local
 *    images to unproven native inputs, and NEVER deletes the unique local draft.
 * 4. Only when neither committed native, same-operation provisional, nor unproven arrival
 *    exists does it render a single local optimistic `SubmissionPreview`.
 */
export function projectSubmissions(input: SubmissionProjectionInput): SubmissionProjectionResult {
  const {
    sessionId,
    scopeEpoch,
    detail,
    detailUpdatedAt,
    sends,
    localImages,
    decodedKeys,
    baselines,
    monotonicStages,
    canCompose,
    now,
    resolvePreviewUrl,
    onNativeImageReady,
    onCancelPending,
    onRestoreCopy,
    onRemoveCopy,
  } = input;

  const { messages, session, queuedMessages = [] } = detail;
  const activeTurnIds = collectActiveTurnIds(detail);
  const indexed = indexTranscriptInputs(messages);

  const queuedClientIds = new Set<string>();
  const queuedIds = new Set<string>();
  for (const item of queuedMessages) {
    if (item.clientMessageId) queuedClientIds.add(item.clientMessageId);
    if (item.id) queuedIds.add(item.id);
  }

  const exactMatches = new Map<
    string,
    {
      committed: readonly Message[];
      linked: boolean;
      provisional: readonly Message[];
      provisionalVisible: boolean;
    }
  >();
  const claimedMessageIds = new Set<string>();
  const allLocalRequestIds = new Set<string>(sends.keys());

  for (const send of sends.values()) {
    const { requestId } = send.outgoing;
    const committed = indexed.committedByOpOrSourceId.get(requestId) ?? [];
    const linked =
      committed.length > 0 &&
      (send.clientId === undefined || send.clientId === requestId) &&
      committed.every((m) => m.turnId === committed[0]!.turnId);
    if (linked) {
      for (const m of committed) claimedMessageIds.add(m.id);
      exactMatches.set(requestId, {
        committed,
        linked: true,
        provisional: [],
        provisionalVisible: false,
      });
      continue;
    }
    const provisional = indexed.provisionalByOpOrSourceId.get(requestId) ?? [];
    exactMatches.set(requestId, {
      committed: [],
      linked: false,
      provisional,
      provisionalVisible: provisional.length > 0,
    });
  }

  const earliestMessageAt = findEarliestMessageTimestamp(messages);
  const imagePreviews = new Map<string, LocalImagePreview>();
  const photosInThread = new Set<string>();
  const activePreviewPhotoKeys = new Set<string>();
  const pending: SubmissionPreviewItem[] = [];
  const copies: SubmissionPreviewItem[] = [];
  const unconfirmed: SubmissionPreviewItem[] = [];
  const settledRequestIds: string[] = [];
  const nextStages = new Map<string, SubmissionLifecycleStage>();

  let nextDeadline: number | undefined;
  const trackDeadline = (deadline: number | undefined) => {
    if (deadline === undefined) return;
    nextDeadline = nextDeadline === undefined ? deadline : Math.min(nextDeadline, deadline);
  };

  for (const send of sends.values()) {
    const { status, outgoing, clientId } = send;
    const { requestId, images = [] } = outgoing;
    const scopeKey = submissionScopeKey(scopeEpoch, sessionId, requestId);
    const prevStage = monotonicStages.get(scopeKey);
    const isQueuedSend = outgoing.delivery?.mode === 'queue' || Boolean(send.queuedReceipt);
    const match = exactMatches.get(requestId)!;

    // Rule 0: Once monotonically settled (`nativeReady`) in this scopeEpoch, stale older
    // detail snapshots cannot resurrect the preview.
    if (prevStage === 'nativeReady' && status === 'success') {
      nextStages.set(scopeKey, 'nativeReady');
      settledRequestIds.push(requestId);
      continue;
    }

    // Rule 1: Authoritative queue handoff.
    if (isQueuedSend) {
      const inAuthoritativeQueue =
        queuedClientIds.has(requestId) ||
        (Boolean(clientId) && queuedClientIds.has(clientId!)) ||
        (Boolean(send.queuedId) && queuedIds.has(send.queuedId!));
      if (status === 'success' && (inAuthoritativeQueue || match.linked)) {
        nextStages.set(
          scopeKey,
          advanceMonotonicStage(prevStage, match.linked ? 'nativeReady' : 'queued'),
        );
        settledRequestIds.push(requestId);
        continue;
      }
    }

    for (const photo of images) photosInThread.add(photo.key);

    // Rule 2: Exact committed native input (`linked === true`) — highest priority even while pending.
    if (match.linked) {
      const nativeAttachmentKeys = attachmentKeysOf(match.committed);
      let handoffPending = false;
      const pairedCount = Math.min(images.length, nativeAttachmentKeys.length);
      for (let index = 0; index < pairedCount; index += 1) {
        const photo = images[index]!;
        const imageKey = nativeAttachmentKeys[index]!;
        const decodedKey = JSON.stringify([sessionId, requestId, imageKey]);
        if (decodedKeys.has(decodedKey)) continue;
        handoffPending = true;
        const local = send.images?.[index] ?? localImages.get(photo.key);
        if (!local) continue;
        activePreviewPhotoKeys.add(photo.key);
        imagePreviews.set(imageKey, {
          sourceMessageId: requestId,
          src: resolvePreviewUrl(photo.key, local),
          onNativeReady: () => onNativeImageReady(decodedKey),
        });
      }

      if (images.length > nativeAttachmentKeys.length) {
        nextStages.set(scopeKey, advanceMonotonicStage(prevStage, 'bound'));
        const partialEval = evaluateAttachmentsOnlySync({
          status,
          at: send.at,
          acceptedAt: send.acceptedAt,
          requestId,
          clientId,
          receiptTurnId: send.receiptTurnId,
          deliveryMode: send.deliveryMode,
          activeTurnIds,
          sessionActivityState: session.activity.state,
          authoritativeHistoryUpdatedAt: detailUpdatedAt,
          stored: send.stored,
          now,
        });
        trackDeadline(partialEval.nextDeadline);
        pending.push({
          outgoing,
          status,
          at: send.at,
          acceptedAt: send.acceptedAt,
          lifecycleStage: 'bound',
          reconcilePhase: partialEval.phase,
          attachmentsOnly: true,
          missingImages: images.slice(nativeAttachmentKeys.length),
          unlinked: partialEval.unlinked,
          removeCopy: partialEval.canManage ? () => onRemoveCopy(requestId) : undefined,
        });
        continue;
      }

      if (status === 'success' && !handoffPending) {
        nextStages.set(scopeKey, 'nativeReady');
        settledRequestIds.push(requestId);
      } else {
        nextStages.set(scopeKey, advanceMonotonicStage(prevStage, 'bound'));
      }
      continue;
    }

    // Rule 3: Exact same-operation adapter provisional is ALREADY visible in transcript.
    // Applies EVEN WHEN `status === 'pending'` OR `images.length > 0`!
    // Never renders a second text bubble; merges local image previews onto provisional slots
    // while retaining the durable local draft until committed native arrives.
    if (!isQueuedSend && match.provisionalVisible) {
      const stage = advanceMonotonicStage(
        prevStage,
        status === 'pending' ? 'submitting' : 'accepted',
      );
      nextStages.set(scopeKey, stage);
      const provisionalAttachmentKeys = attachmentKeysOf(match.provisional, {
        allowUnmaterializedFallback: true,
      });
      const pairedCount = Math.min(images.length, provisionalAttachmentKeys.length);
      for (let index = 0; index < pairedCount; index += 1) {
        const photo = images[index]!;
        const imageKey = provisionalAttachmentKeys[index]!;
        const local = send.images?.[index] ?? localImages.get(photo.key);
        if (!local) continue;
        activePreviewPhotoKeys.add(photo.key);
        // Intentionally omit settling `onNativeReady` on transient provisional slots so the
        // durable local copy and preview stay alive until committed native handoff finishes.
        imagePreviews.set(imageKey, {
          sourceMessageId: requestId,
          src: resolvePreviewUrl(photo.key, local),
        });
      }
      if (images.length > provisionalAttachmentKeys.length) {
        const partialEval = evaluateAttachmentsOnlySync({
          status,
          at: send.at,
          acceptedAt: send.acceptedAt,
          requestId,
          clientId,
          receiptTurnId: send.receiptTurnId,
          deliveryMode: send.deliveryMode,
          activeTurnIds,
          sessionActivityState: session.activity.state,
          authoritativeHistoryUpdatedAt: detailUpdatedAt,
          stored: send.stored,
          now,
        });
        trackDeadline(partialEval.nextDeadline);
        pending.push({
          outgoing,
          status,
          at: send.at,
          acceptedAt: send.acceptedAt,
          lifecycleStage: stage,
          reconcilePhase: partialEval.phase,
          attachmentsOnly: true,
          missingImages: images.slice(provisionalAttachmentKeys.length),
          unlinked: partialEval.unlinked,
          removeCopy: partialEval.canManage ? () => onRemoveCopy(requestId) : undefined,
        });
      }
      continue;
    }

    // Rule 4: Stale out-of-order detail snapshot after this submission already proved `bound`.
    if (prevStage === 'bound') {
      nextStages.set(scopeKey, 'bound');
      continue;
    }

    // Build sibling set and baseline lookup before checking pending vs unproven native arrival.
    const otherLocalRequestIds = new Set<string>();
    for (const localId of allLocalRequestIds) {
      if (localId !== requestId) otherLocalRequestIds.add(localId);
    }
    const baseline = baselines.get(requestId);

    // Strict boundary for legacy pre-Wave8 cold-restart stored drafts (>2min old, no live mutation,
    // no `acceptedAt`, no baseline). All live/accepted sends prohibit same-text auto-claiming.
    const isLegacyColdRestartDraft = Boolean(
      status === 'success' &&
      send.stored &&
      !send.hasLiveMutation &&
      send.acceptedAt === undefined &&
      !baseline &&
      send.at !== undefined &&
      now - send.at > TEXT_MATCH_AFTER_MS,
    );

    if (isLegacyColdRestartDraft) {
      const legacyEval = evaluateUnlinkedSubmission({
        candidate: {
          requestId,
          text: outgoing.text,
          imageCount: images.length,
          status,
          at: send.at,
          acceptedAt: send.acceptedAt,
          clientId,
          receiptTurnId: send.receiptTurnId,
          deliveryMode: send.deliveryMode,
          stored: send.stored,
        },
        messages,
        earliestMessageAt,
        otherLocalRequestIds,
        claimedMessageIds,
        activeTurnIds,
        sessionActivityState: session.activity.state,
        authoritativeHistoryUpdatedAt: detailUpdatedAt,
        now,
      });
      if (legacyEval.autoSettled) {
        if (legacyEval.matchedMessageId) claimedMessageIds.add(legacyEval.matchedMessageId);
        nextStages.set(scopeKey, 'nativeReady');
        settledRequestIds.push(requestId);
        continue;
      }
      trackDeadline(legacyEval.nextDeadline);
      const list = legacyEval.phase === 'unlinked' && !images.length ? copies : pending;
      list.push({
        outgoing,
        status,
        at: send.at,
        acceptedAt: send.acceptedAt,
        lifecycleStage: advanceMonotonicStage(prevStage, 'accepted'),
        reconcilePhase: legacyEval.phase,
        attachmentsOnly: false,
        unlinked: legacyEval.unlinked,
        removeCopy: legacyEval.canManage ? () => onRemoveCopy(requestId) : undefined,
        restoreToComposer:
          legacyEval.canManage && canCompose ? () => onRestoreCopy(requestId) : undefined,
      });
      continue;
    }

    // Rule 5: Post-baseline unproven native arrival (external same-text input or non-proving
    // runtime) — checked for BOTH `pending` and `success` so a second duplicate text bubble is
    // NEVER rendered even if unproven native arrives before HTTP ACK.
    if (
      !isQueuedSend &&
      hasUnprovenPostBaselineNativeArrival({
        send,
        committedUserMessages: indexed.committedUserMessages,
        baseline,
        otherLocalRequestIds,
        claimedMessageIds,
      })
    ) {
      const stage = advanceMonotonicStage(prevStage, 'unconfirmed');
      nextStages.set(scopeKey, stage);
      unconfirmed.push({
        outgoing,
        status,
        at: send.at,
        acceptedAt: send.acceptedAt,
        lifecycleStage: stage,
        reconcilePhase: 'unconfirmed',
        attachmentsOnly: false,
        unlinked: false,
        unconfirmed: true,
        cancelSend: status === 'pending' ? () => onCancelPending(requestId) : undefined,
        removeCopy: status === 'success' ? () => onRemoveCopy(requestId) : undefined,
        restoreToComposer:
          status === 'success' && canCompose ? () => onRestoreCopy(requestId) : undefined,
      });
      continue;
    }

    // Rule 6: HTTP request still in flight and neither native, provisional, nor unproven arrival is visible.
    if (status === 'pending') {
      const stage = advanceMonotonicStage(prevStage, 'submitting');
      nextStages.set(scopeKey, stage);
      pending.push({
        outgoing,
        status,
        at: send.at,
        acceptedAt: send.acceptedAt,
        lifecycleStage: stage,
        reconcilePhase: 'sending',
        attachmentsOnly: false,
        unlinked: false,
        cancelSend: () => onCancelPending(requestId),
      });
      continue;
    }

    // No native arrival yet: evaluate bounded evidence deadlines (never pure same-text claim).
    const evidence = evaluateSubmissionEvidence({
      status,
      requestId,
      clientId,
      receiptTurnId: send.receiptTurnId,
      deliveryMode: send.deliveryMode,
      submittedAt: send.at,
      acceptedAt: send.acceptedAt,
      stored: send.stored,
      linked: false,
      activeTurnIds,
      sessionActivityState: session.activity.state,
      authoritativeHistoryUpdatedAt: detailUpdatedAt,
      now,
    });
    const stage = advanceMonotonicStage(prevStage, isQueuedSend ? 'queued' : 'accepted');
    nextStages.set(scopeKey, stage);
    trackDeadline(evidence.nextDeadline);
    const list = evidence.phase === 'unlinked' && !images.length ? copies : pending;
    list.push({
      outgoing,
      status,
      at: send.at,
      acceptedAt: send.acceptedAt,
      lifecycleStage: stage,
      reconcilePhase: evidence.phase,
      attachmentsOnly: false,
      unlinked: evidence.unlinked,
      removeCopy: evidence.canManage ? () => onRemoveCopy(requestId) : undefined,
      restoreToComposer:
        evidence.canManage && canCompose ? () => onRestoreCopy(requestId) : undefined,
    });
  }

  return {
    pending,
    copies,
    unconfirmed,
    imagePreviews,
    photosInThread,
    activePreviewPhotoKeys,
    settledRequestIds,
    nextStages,
    nextDeadline,
  };
}
