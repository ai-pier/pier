import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useMutation, useMutationState, useQueries, useQueryClient } from '@tanstack/react-query';
import type { PierClient, ReplySettings } from '@ai-pier/sdk';
import { type Detail, type Receipt, type ReplyImage } from '@ai-pier/core';

import { usePierKeys } from './pier-cache.ts';
import { requestComposerFocus, subscribeSentDrafts, writeComposerDraft } from './composer-draft.ts';
import { getDraftStorageNamespace, loadDraft, sentDraftId, sentDrafts } from './environment.ts';
import { discardImages, draftImageOptions, draftImageUrl } from './draft-images.ts';
import { buildRestoredComposerDraft, canCancelPendingSubmission } from './submission-reconcile.ts';
import {
  captureSubmissionBaseline,
  projectSubmissions,
  readSessionBaselines,
  releaseSubmissionBaseline,
  type SubmissionInputEntry,
  type SubmissionLifecycleStage,
  type SubmissionOutgoingPayload,
  type SubmissionPreviewItem,
} from './submission/index.ts';

export type Outgoing = SubmissionOutgoingPayload;
export type { SubmissionPreviewItem };

interface AcceptedSend {
  receipt: Receipt;
  acceptedAt: number;
  images?: ReplyImage[];
  cancelled?: boolean;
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

/**
 * Single-projection hook reconciling in-flight mutations, persisted sent drafts,
 * queue state, and transcript messages into zero-duplicate previews and image handoffs.
 */
export function useSubmissionPreviews(detail: Detail, options?: { detailUpdatedAt?: number }) {
  const { session, access, steerableTurnId, queueableTurnId, queueable } = detail;
  const cache = useQueryClient();
  const [decoded, setDecoded] = useState(() => new Set<string>());
  const [clockTick, setClockTick] = useState(0);
  const now = Date.now();
  const canCompose =
    access.mode === 'reply' ||
    access.reasonCode === 'session_in_use' ||
    Boolean(steerableTurnId || queueableTurnId || queueable);

  const scopeSignature = `${session.id}\0${getDraftStorageNamespace()}`;
  const scopeStateRef = useRef({ signature: scopeSignature, epoch: 1 });
  const monotonicStagesRef = useRef(new Map<string, SubmissionLifecycleStage>());
  if (scopeStateRef.current.signature !== scopeSignature) {
    scopeStateRef.current = {
      signature: scopeSignature,
      epoch: scopeStateRef.current.epoch + 1,
    };
    monotonicStagesRef.current = new Map<string, SubmissionLifecycleStage>();
  }
  const scopeEpoch = scopeStateRef.current.epoch;

  useEffect(() => {
    setDecoded(new Set());
    return () => {
      monotonicStagesRef.current.clear();
    };
  }, [scopeSignature]);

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

  type SendRecord = SubmissionInputEntry & {
    mutation?: (typeof mutations)[number]['mutation'];
  };
  const sends = new Map<string, SendRecord>();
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
    if (requestId && key === sentDraftId(session.id, requestId)) {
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
        hasLiveMutation: false,
      });
    }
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
      hasLiveMutation: true,
    });
  }

  const photos = [...sends.values()].flatMap((s) => s.outgoing.images ?? []);
  const loaded = useQueries({ queries: photos.map(draftImageOptions) });
  const locals = new Map(photos.map((photo, i) => [photo.key, loaded[i]?.data]));

  function release(send: SendRecord, releaseOptions?: { preserveImages?: boolean }) {
    if (send.mutation) cache.getMutationCache().remove(send.mutation);
    if (send.stored) {
      writeComposerDraft(sentDraftId(session.id, send.outgoing.requestId), { text: '' });
      if (!releaseOptions?.preserveImages && send.outgoing.images?.length) {
        const activeDraftKeys = new Set(
          (loadDraft(session.id).images ?? []).map((image) => image.key),
        );
        const unreferenced = send.outgoing.images.filter(
          (image) => !activeDraftKeys.has(image.key),
        );
        if (unreferenced.length) void discardImages(unreferenced);
      }
    }
    if (!releaseOptions?.preserveImages) {
      for (const photo of send.outgoing.images ?? []) {
        cache.removeQueries({ queryKey: draftImageOptions(photo).queryKey, exact: true });
      }
    }
    releaseSubmissionBaseline(session.id, send.outgoing.requestId);
  }

  function restoreCopyToComposer(requestId: string) {
    const send = sends.get(requestId);
    if (!send) return;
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

  function cancelPendingSend(requestId: string) {
    const send = sends.get(requestId);
    if (!send) return;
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
    releaseSubmissionBaseline(session.id, send.outgoing.requestId);
    const current = loadDraft(session.id);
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

  const projection = projectSubmissions({
    sessionId: session.id,
    scopeEpoch,
    detail,
    detailUpdatedAt: options?.detailUpdatedAt,
    sends,
    localImages: locals,
    decodedKeys: decoded,
    baselines: readSessionBaselines(session.id),
    monotonicStages: monotonicStagesRef.current,
    canCompose,
    now,
    resolvePreviewUrl: (_photoKey, local) => draftImageUrl(local),
    onNativeImageReady: (decodedKey) =>
      setDecoded((current) =>
        current.has(decodedKey) ? current : new Set(current).add(decodedKey),
      ),
    onCancelPending: cancelPendingSend,
    onRestoreCopy: restoreCopyToComposer,
    onRemoveCopy: (requestId) => {
      const send = sends.get(requestId);
      if (send) release(send);
    },
  });

  useEffect(() => {
    if (projection.nextDeadline === undefined) return;
    const delay = Math.max(1, projection.nextDeadline - Date.now());
    const timer = window.setTimeout(() => setClockTick((tick) => tick + 1), delay);
    return () => window.clearTimeout(timer);
  }, [projection.nextDeadline, clockTick]);

  useLayoutEffect(() => {
    for (const [key, stage] of projection.nextStages) {
      monotonicStagesRef.current.set(key, stage);
    }
    if (projection.settledRequestIds.length > 0) {
      const settledPrefixes = projection.settledRequestIds.map(
        (reqId) => JSON.stringify([session.id, reqId]).slice(0, -1) + ',',
      );
      for (const reqId of projection.settledRequestIds) {
        const send = sends.get(reqId);
        if (send) release(send);
      }
      setDecoded((current) => {
        if (current.size === 0) return current;
        let changed = false;
        const next = new Set<string>();
        for (const item of current) {
          if (settledPrefixes.some((prefix) => item.startsWith(prefix))) {
            changed = true;
            continue;
          }
          next.add(item);
        }
        return changed ? next : current;
      });
    }
  });

  return {
    pending: projection.pending,
    copies: projection.copies,
    unconfirmed: projection.unconfirmed,
    imagePreviews: projection.imagePreviews,
    photosInThread: projection.photosInThread,
  };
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
      const latestMessages =
        cache.getQueryData<Detail>(keys.session(id))?.messages ?? detail.messages;
      captureSubmissionBaseline(id, requestId, latestMessages);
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
      const latestMessages = cache.getQueryData<Detail>(keys.session(sessionId))?.messages;
      if (latestMessages) {
        captureSubmissionBaseline(sessionId, requestId, latestMessages);
      }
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
