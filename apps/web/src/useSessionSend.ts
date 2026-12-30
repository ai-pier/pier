import { useCallback, useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { useMutation, useMutationState, useQueries, useQueryClient } from '@tanstack/react-query';
import type { PierClient, ReplySettings } from '@ai-pier/sdk';
import {
  type Detail,
  type Receipt,
  type ReplyImage,
  type SessionMention,
  type TurnDelivery,
} from '@ai-pier/core';
import type { LocalImagePreview } from '@ai-pier/react';

import { usePierKeys } from './pier-cache.ts';
import { requestComposerFocus, subscribeSentDrafts, writeComposerDraft } from './composer-draft.ts';
import { loadDraft, sentDraftId, sentDrafts } from './environment.ts';
import {
  discardImages,
  draftImageOptions,
  draftImageUrl,
  type DraftImage,
} from './draft-images.ts';
import type { PersistedDraftAttachment } from './draft-attachments.ts';
import {
  buildRestoredComposerDraft,
  buildSubmissionMessageIndex,
  canCancelPendingSubmission,
  evaluateAttachmentsOnlySync,
  evaluateUnlinkedSubmission,
  findEarliestMessageTimestamp,
  matchSubmissionFromIndex,
  type SubmissionReconcilePhase,
} from './submission-reconcile.ts';
import { collectActiveTurnIds } from './submission-evidence.ts';

export interface Outgoing {
  storageNamespace?: string;
  delivery?: TurnDelivery;
  sendNowIfBusy?: boolean;
  images?: DraftImage[];
  attachments?: PersistedDraftAttachment[];
  mentions?: SessionMention[];
  requestId: string;
  text: string;
  /** Original user-authored text before appending attachment blocks (for restore/cancel). */
  rawText?: string;
  settings?: ReplySettings;
}

interface AcceptedSend {
  receipt: Receipt;
  acceptedAt: number;
  images?: ReplyImage[];
  cancelled?: boolean;
}

export interface SubmissionPreviewItem {
  outgoing: Outgoing;
  status: 'pending' | 'success';
  at?: number;
  acceptedAt?: number;
  reconcilePhase?: SubmissionReconcilePhase;
  unlinked?: boolean;
  attachmentsOnly?: boolean;
  cancelSend?: () => void;
  restoreToComposer?: () => void;
  removeCopy?: () => void;
}

interface InflightSendEntry {
  controller: AbortController;
  cancelled: boolean;
}

const inflightSends = new Map<string, InflightSendEntry>();

function inflightKey(sessionId: string, requestId: string): string {
  return `${sessionId}\0${requestId}`;
}

export class SendCancelledError extends Error {
  constructor() {
    super('Send cancelled by user');
    this.name = 'SendCancelledError';
  }
}

export function isSendCancelledError(error: unknown): boolean {
  return error instanceof SendCancelledError;
}

/** Register an AbortController for an in-flight session send so previews can cancel it cleanly. */
export function registerInflightSend(
  sessionId: string,
  requestId: string,
): {
  entry: InflightSendEntry;
  cleanup: () => void;
} {
  const key = inflightKey(sessionId, requestId);
  const entry: InflightSendEntry = { controller: new AbortController(), cancelled: false };
  inflightSends.set(key, entry);
  return {
    entry,
    cleanup: () => {
      if (inflightSends.get(key) === entry) inflightSends.delete(key);
    },
  };
}

/** Only a native input with this request identity takes over a local copy.
 * The receipt alone never identifies which user message opened a turn. */
export function useSubmissionPreviews(detail: Detail, options?: { detailUpdatedAt?: number }) {
  const {
    messages,
    session,
    access,
    steerableTurnId,
    queueableTurnId,
    queueable,
    queuedMessages = [],
  } = detail;
  const activeTurnIds = collectActiveTurnIds(detail);
  const cache = useQueryClient();
  const [decoded, setDecoded] = useState(() => new Set<string>());
  const [clockTick, setClockTick] = useState(0);
  const now = Date.now();
  const canCompose =
    access.mode === 'reply' ||
    access.reasonCode === 'session_in_use' ||
    Boolean(steerableTurnId || queueableTurnId || queueable);

  const mutations = useMutationState({
    filters: { mutationKey: ['reply', session.id], exact: true },
    select: (mutation) => ({
      mutation,
      outgoing: mutation.state.variables as Outgoing,
      result: mutation.state.data as AcceptedSend | undefined,
      status: mutation.state.status,
      at: mutation.state.submittedAt,
    }),
  });
  const subscribeSent = useCallback(
    (listener: () => void) => subscribeSentDrafts(session.id, listener),
    [session.id],
  );
  const keys = useSyncExternalStore(subscribeSent, () => JSON.stringify(sentDrafts(session.id)));
  type Send = SubmissionPreviewItem & {
    mutation?: (typeof mutations)[number]['mutation'];
    clientId?: string;
    receiptTurnId?: string;
    deliveryMode?: 'steer' | 'queue';
    images?: ReplyImage[];
    stored?: boolean;
    queuedReceipt?: boolean;
    queuedId?: string;
  };
  const sends = new Map<string, Send>();
  for (const key of JSON.parse(keys) as string[]) {
    const {
      requestId,
      text,
      rawText,
      images,
      attachments,
      mentions,
      receiptClientId,
      receiptTurnId,
      deliveryMode,
      queued,
      queuedId,
      submittedAt,
      acceptedAt,
    } = loadDraft(key);
    if (requestId && key === sentDraftId(session.id, requestId))
      sends.set(requestId, {
        outgoing: { requestId, text, rawText, images, attachments, mentions },
        status: 'success',
        stored: true,
        at: submittedAt,
        acceptedAt,
        clientId: receiptClientId,
        receiptTurnId,
        deliveryMode,
        queuedReceipt: Boolean(queued || queuedId),
        queuedId,
      });
  }
  for (const { mutation, outgoing, status, result, at } of mutations) {
    if (status !== 'success' && status !== 'pending') continue;
    if (result?.cancelled) continue;
    const prev = sends.get(outgoing.requestId);
    const receiptQueued =
      result !== undefined
        ? result.receipt.queued === false
          ? false
          : Boolean(result.receipt.queued || result.receipt.queuedId)
        : Boolean(prev?.queuedReceipt);
    const deliveryMode: 'steer' | 'queue' | undefined = receiptQueued
      ? 'queue'
      : outgoing.delivery?.mode === 'steer'
        ? 'steer'
        : prev?.deliveryMode;
    sends.set(outgoing.requestId, {
      mutation,
      outgoing,
      status,
      at: prev?.at ?? at,
      acceptedAt: prev?.acceptedAt ?? result?.acceptedAt,
      images: result?.images,
      clientId: result?.receipt.clientMessageId ?? prev?.clientId,
      receiptTurnId: result?.receipt.turnId ?? outgoing.delivery?.turnId ?? prev?.receiptTurnId,
      deliveryMode,
      stored: Boolean(prev?.stored),
      queuedReceipt: receiptQueued,
      queuedId: receiptQueued ? (result?.receipt.queuedId ?? prev?.queuedId) : undefined,
    });
  }
  const photos = [...sends.values()].flatMap((s) => s.outgoing.images ?? []);
  const loaded = useQueries({ queries: photos.map(draftImageOptions) });
  const locals = new Map(photos.map((photo, i) => [photo.key, loaded[i].data]));
  const imagePreviews = new Map<string, LocalImagePreview>();
  const photosInThread = new Set<string>();
  const pending: SubmissionPreviewItem[] = [];
  const copies: SubmissionPreviewItem[] = [];
  const settled: Send[] = [];

  function release({ mutation, outgoing, stored }: Send, options?: { preserveImages?: boolean }) {
    if (mutation) cache.getMutationCache().remove(mutation);
    if (stored) {
      writeComposerDraft(sentDraftId(session.id, outgoing.requestId), { text: '' });
      if (!options?.preserveImages && outgoing.images?.length) {
        const activeDraftKeys = new Set(
          (loadDraft(session.id).images ?? []).map((image) => image.key),
        );
        const unreferenced = outgoing.images.filter((image) => !activeDraftKeys.has(image.key));
        if (unreferenced.length) void discardImages(unreferenced);
      }
    }
    if (!options?.preserveImages) {
      for (const photo of outgoing.images ?? [])
        cache.removeQueries({ queryKey: draftImageOptions(photo).queryKey, exact: true });
    }
  }

  function restoreCopyToComposer(send: Send) {
    const current = loadDraft(session.id);
    const nextDraft = buildRestoredComposerDraft(current, {
      requestId: send.outgoing.requestId,
      text: send.outgoing.rawText ?? send.outgoing.text,
      mentions: send.outgoing.mentions,
      images: send.outgoing.images,
      attachments: send.outgoing.attachments,
    });
    writeComposerDraft(session.id, nextDraft);
    release(send, { preserveImages: true });
    requestComposerFocus(session.id);
  }

  function cancelPendingSend(send: Send) {
    const entry = inflightSends.get(inflightKey(session.id, send.outgoing.requestId));
    if (
      !canCancelPendingSubmission({
        hasInflightEntry: Boolean(entry),
        mutationStatus: send.mutation?.state.status,
      })
    ) {
      return;
    }
    if (entry) {
      entry.cancelled = true;
      entry.controller.abort();
    }
    if (send.mutation) {
      cache.getMutationCache().remove(send.mutation);
    }
    const current = loadDraft(session.id);
    // Preserve `requestId` so `useReplyComposer` reconciles `/api/operations/:id` before
    // releasing the lock: if the server already claimed it (`submitted`), we inform the user
    // and auto-clear once completed; if `operation_not_found`, the lock releases immediately.
    const nextDraft = buildRestoredComposerDraft(
      current,
      {
        requestId: send.outgoing.requestId,
        text: send.outgoing.rawText ?? send.outgoing.text,
        mentions: send.outgoing.mentions,
        images: send.outgoing.images,
        attachments: send.outgoing.attachments,
      },
      { preserveRequestId: true },
    );
    writeComposerDraft(session.id, nextDraft);
    requestComposerFocus(session.id);
  }

  // Pass 1: build O(M) message & queue lookup indices, then resolve exact-ID matches in O(P + M)
  // so provisional overlays never destroy durable local copies and auto-reconcile never double-claims.
  const messageIndex = buildSubmissionMessageIndex(messages);
  const queuedClientIds = new Set<string>();
  const queuedIds = new Set<string>();
  for (const item of queuedMessages) {
    if (item.clientMessageId) queuedClientIds.add(item.clientMessageId);
    if (item.id) queuedIds.add(item.id);
  }
  const exactMatches = new Map<
    string,
    { input: readonly Detail['messages'][number][]; linked: boolean; provisionalVisible: boolean }
  >();
  const claimedMessageIds = new Set<string>();
  const allLocalRequestIds = new Set<string>(sends.keys());
  for (const send of sends.values()) {
    const { requestId, text } = send.outgoing;
    const match = matchSubmissionFromIndex(messageIndex, {
      requestId,
      text,
      clientId: send.clientId,
    });
    exactMatches.set(requestId, match);
    if (match.linked) {
      for (const message of match.input) claimedMessageIds.add(message.id);
    }
  }

  const earliestMessageAt = findEarliestMessageTimestamp(messages);
  let nextDeadline: number | undefined;
  function trackDeadline(deadline: number | undefined) {
    if (deadline === undefined) return;
    nextDeadline = nextDeadline === undefined ? deadline : Math.min(nextDeadline, deadline);
  }

  // Pass 2: reconcile, classify, and attach actions.
  for (const send of sends.values()) {
    const { status, outgoing, clientId } = send;
    const { requestId, images = [] } = outgoing;
    const isQueuedSend = outgoing.delivery?.mode === 'queue' || Boolean(send.queuedReceipt);
    const exact = exactMatches.get(requestId);
    const input = exact?.input ?? [];
    const linked = exact?.linked ?? false;
    const provisionalVisible = exact?.provisionalVisible ?? false;

    if (isQueuedSend) {
      const inAuthoritativeQueue =
        queuedClientIds.has(requestId) ||
        (Boolean(clientId) && queuedClientIds.has(clientId!)) ||
        (Boolean(send.queuedId) && queuedIds.has(send.queuedId!));
      if (status === 'success' && (inAuthoritativeQueue || linked)) {
        settled.push(send);
        continue;
      }
      // Still pending or waiting for `detail.queuedMessages` / committed transcript handoff:
      // fall through to standard preview & bounded reconcile so queued messages never vanish.
    }

    for (const photo of images) photosInThread.add(photo.key);
    const attachments = input.flatMap((m) =>
      m.presentation?.kind === 'attachment' && m.presentation.imageKey
        ? [m.presentation.imageKey]
        : [],
    );

    if (!linked) {
      if (status === 'pending') {
        pending.push({
          ...send,
          reconcilePhase: 'sending',
          attachmentsOnly: false,
          unlinked: false,
          cancelSend: () => cancelPendingSend(send),
        });
        continue;
      }

      // A transient provisional overlay is currently visible in the transcript for this send:
      // keep the durable local copy intact (never release/evict it) while avoiding a duplicate
      // text bubble on screen; if the provisional overlay expires before commit, this local copy
      // seamlessly takes over immediately.
      if (!isQueuedSend && provisionalVisible && !images.length) {
        continue;
      }

      const otherLocalRequestIds = new Set<string>();
      for (const localId of allLocalRequestIds) {
        if (localId !== requestId) otherLocalRequestIds.add(localId);
      }
      const evaluation = evaluateUnlinkedSubmission({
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
        authoritativeHistoryUpdatedAt: options?.detailUpdatedAt,
        now,
      });

      if (evaluation.autoSettled) {
        if (evaluation.matchedMessageId) claimedMessageIds.add(evaluation.matchedMessageId);
        settled.push(send);
        continue;
      }

      trackDeadline(evaluation.nextDeadline);
      const list = evaluation.phase === 'unlinked' && !images.length ? copies : pending;
      list.push({
        ...send,
        reconcilePhase: evaluation.phase,
        attachmentsOnly: false,
        unlinked: evaluation.unlinked,
        removeCopy: evaluation.canManage ? () => release(send) : undefined,
        restoreToComposer:
          evaluation.canManage && canCompose ? () => restoreCopyToComposer(send) : undefined,
      });
      continue;
    }

    if (images.length && attachments.length !== images.length) {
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
        authoritativeHistoryUpdatedAt: options?.detailUpdatedAt,
        stored: send.stored,
        now,
      });
      trackDeadline(partialEval.nextDeadline);
      pending.push({
        ...send,
        reconcilePhase: partialEval.phase,
        attachmentsOnly: true,
        unlinked: partialEval.unlinked,
        removeCopy: partialEval.canManage ? () => release(send) : undefined,
      });
      continue;
    }

    let handoff = false;
    images.forEach((photo, index) => {
      const imageKey = attachments[index];
      const key = JSON.stringify([session.id, requestId, imageKey]);
      if (decoded.has(key)) return;
      handoff = true;
      const local = send.images?.[index] ?? locals.get(photo.key);
      if (!local) return;
      imagePreviews.set(imageKey, {
        sourceMessageId: requestId,
        src: draftImageUrl(local),
        onNativeReady: () =>
          setDecoded((current) => (current.has(key) ? current : new Set(current).add(key))),
      });
    });
    if (status === 'success' && !handoff) settled.push(send);
  }

  useEffect(() => {
    if (nextDeadline === undefined) return;
    const delay = Math.max(1, nextDeadline - Date.now());
    const timer = window.setTimeout(() => setClockTick((tick) => tick + 1), delay);
    return () => window.clearTimeout(timer);
  }, [nextDeadline, clockTick]);

  useLayoutEffect(() => {
    for (const send of settled) release(send);
  });

  return { pending, copies, imagePreviews, photosInThread };
}

/** Both the composer and protocol cards deliver through the same session-scoped mutation and receipt. */
export function useSessionSend(
  detail: Detail,
  client: PierClient,
  acknowledged?: (
    outgoing: Outgoing,
    receipt: Receipt,
    submittedAt?: number,
    acceptedAt?: number,
  ) => void,
  failed?: (outgoing: Outgoing, error: unknown) => void,
) {
  const { id } = detail.session;
  const cache = useQueryClient();
  const keys = usePierKeys();
  return useMutation({
    mutationKey: ['reply', id],
    mutationFn: async ({
      text,
      requestId,
      images,
      mentions,
      settings,
      delivery,
      sendNowIfBusy,
    }: Outgoing): Promise<AcceptedSend> => {
      const { entry, cleanup } = registerInflightSend(id, requestId);
      try {
        const inputImages = images?.length
          ? await Promise.all(images.map((photo) => cache.fetchQuery(draftImageOptions(photo))))
          : undefined;
        if (entry.cancelled || entry.controller.signal.aborted) {
          throw new SendCancelledError();
        }
        const receipt = await client.send(id, text, requestId, {
          signal: entry.controller.signal,
          delivery,
          ...(sendNowIfBusy && { sendNowIfBusy: true }),
          images: inputImages,
          mentions,
          settings,
        });
        return {
          receipt,
          acceptedAt: Date.now(),
          images: inputImages,
          cancelled: entry.cancelled || undefined,
        };
      } catch (error) {
        if (entry.cancelled) throw new SendCancelledError();
        throw error;
      } finally {
        cleanup();
      }
    },
    onSuccess: ({ receipt, acceptedAt, cancelled }, outgoing) => {
      if (cancelled) return;
      // Trigger immediate session state refresh on successful accept (especially steer).
      void cache.invalidateQueries({ queryKey: keys.session(id) });
      if (acknowledged) {
        const mutation = cache.getMutationCache().find({
          mutationKey: ['reply', id],
          exact: true,
          predicate: (m) => m.state.variables === outgoing,
        });
        acknowledged(outgoing, receipt, mutation?.state.submittedAt, acceptedAt);
      }
    },
    onError: (error, outgoing) => {
      if (isSendCancelledError(error)) return;
      failed?.(outgoing, error);
    },
    onSettled: () => {
      // Refresh after the outcome. A slow inventory read must not hold the
      // send in the pending state after the native result has arrived.
      void Promise.all([
        cache.invalidateQueries({ queryKey: keys.session(id) }),
        cache.invalidateQueries({ queryKey: keys.catalog }),
      ]);
    },
  });
}

/** Direct thread message mutation sharing the same inflight abort registry and cache invalidation. */
export function useDirectSessionSend(sessionId: string, client: PierClient) {
  const cache = useQueryClient();
  const keys = usePierKeys();
  return useMutation({
    mutationKey: ['reply', sessionId],
    mutationFn: async ({ text, requestId }: { text: string; requestId: string }) => {
      const { entry, cleanup } = registerInflightSend(sessionId, requestId);
      try {
        const receipt = await client.send(sessionId, text, requestId, {
          signal: entry.controller.signal,
        });
        return { receipt, cancelled: entry.cancelled || undefined };
      } catch (error) {
        if (entry.cancelled) throw new SendCancelledError();
        throw error;
      } finally {
        cleanup();
      }
    },
    onSettled: () => {
      if (!sessionId) return;
      void Promise.all([
        cache.invalidateQueries({ queryKey: keys.session(sessionId) }),
        cache.invalidateQueries({ queryKey: keys.catalog }),
      ]);
    },
  });
}
