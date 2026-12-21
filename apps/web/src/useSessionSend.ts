import { useLayoutEffect, useState, useSyncExternalStore } from 'react';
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
import { subscribeComposerDraft, writeComposerDraft } from './composer-draft.ts';
import { loadDraft, sentDraftId, sentDrafts } from './environment.ts';
import {
  discardImages,
  draftImageOptions,
  draftImageUrl,
  type DraftImage,
} from './draft-images.ts';
export interface Outgoing {
  storageNamespace?: string;
  delivery?: TurnDelivery;
  images?: DraftImage[];
  mentions?: SessionMention[];
  requestId: string;
  text: string;
  settings?: ReplySettings;
}
interface AcceptedSend {
  receipt: Receipt;
  images?: ReplyImage[];
}
interface Preview {
  outgoing: Outgoing;
  status: 'pending' | 'success';
  at?: number;
  unlinked?: boolean;
  attachmentsOnly?: boolean;
  removeCopy?: () => void;
}

/** Only a native input with this request identity takes over a local copy.
 * The receipt alone never identifies which user message opened a turn. */
export function useSubmissionPreviews({ messages, session }: Detail) {
  const cache = useQueryClient();
  const [decoded, setDecoded] = useState(() => new Set<string>());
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
  const keys = useSyncExternalStore(subscribeComposerDraft, () =>
    JSON.stringify(sentDrafts(session.id)),
  );
  type Send = Preview & {
    mutation?: (typeof mutations)[number]['mutation'];
    clientId?: string;
    images?: ReplyImage[];
    stored?: boolean;
  };
  const sends = new Map<string, Send>();
  for (const key of JSON.parse(keys) as string[]) {
    const { requestId, text, images, mentions, receiptClientId, submittedAt } = loadDraft(key);
    if (requestId && key === sentDraftId(session.id, requestId))
      sends.set(requestId, {
        outgoing: { requestId, text, images, mentions },
        status: 'success',
        stored: true,
        at: submittedAt,
        clientId: receiptClientId,
      });
  }
  for (const { mutation, outgoing, status, result, at } of mutations) {
    if (status !== 'success' && status !== 'pending') continue;
    sends.set(outgoing.requestId, {
      mutation,
      outgoing,
      status,
      at,
      images: result?.images,
      clientId: result?.receipt.clientMessageId,
      stored: sends.has(outgoing.requestId),
    });
  }
  const photos = [...sends.values()].flatMap((s) => s.outgoing.images ?? []);
  const loaded = useQueries({ queries: photos.map(draftImageOptions) });
  const locals = new Map(photos.map((photo, i) => [photo.key, loaded[i].data]));
  const imagePreviews = new Map<string, LocalImagePreview>();
  const photosInThread = new Set<string>();
  const pending: Preview[] = [];
  const copies: Preview[] = [];
  const settled: Send[] = [];
  function release({ mutation, outgoing, stored }: Send) {
    if (mutation) cache.getMutationCache().remove(mutation);
    if (stored) {
      writeComposerDraft(sentDraftId(session.id, outgoing.requestId), { text: '' });
      if (outgoing.images?.length) void discardImages(outgoing.images);
    }
    for (const photo of outgoing.images ?? [])
      cache.removeQueries({ queryKey: draftImageOptions(photo).queryKey, exact: true });
  }
  for (const send of sends.values()) {
    const { status, outgoing, clientId } = send;
    if (outgoing.delivery?.mode === 'queue') {
      if (status === 'success') settled.push(send);
      continue;
    }
    const { requestId, images = [] } = outgoing;
    for (const photo of images) photosInThread.add(photo.key);
    const input = messages.filter((m) => m.role === 'user' && m.sourceMessageId === requestId);
    const linked =
      input.length > 0 &&
      (clientId === undefined || clientId === requestId) &&
      input.every((m) => m.turnId === input[0].turnId);
    const attachments = input.flatMap((m) =>
      m.presentation?.kind === 'attachment' && m.presentation.imageKey
        ? [m.presentation.imageKey]
        : [],
    );
    if (!linked || (images.length && attachments.length !== images.length)) {
      const unlinked = status === 'success' && !linked && clientId !== requestId;
      const list = unlinked && !images.length ? copies : pending;
      list.push({
        ...send,
        attachmentsOnly: linked,
        unlinked,
        removeCopy: unlinked ? () => release(send) : undefined,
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
  useLayoutEffect(() => {
    for (const send of settled) release(send);
  });
  return { pending, copies, imagePreviews, photosInThread };
}

/** Both the composer and protocol cards deliver through the same session-scoped mutation and receipt. */
export function useSessionSend(
  detail: Detail,
  client: PierClient,
  acknowledged?: (outgoing: Outgoing, receipt: Receipt, submittedAt?: number) => void,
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
    }: Outgoing): Promise<AcceptedSend> => {
      const inputImages = images?.length
        ? await Promise.all(images.map((photo) => cache.fetchQuery(draftImageOptions(photo))))
        : undefined;
      const receipt = await client.send(id, text, requestId, {
        delivery,
        images: inputImages,
        mentions,
        settings,
      });
      return { receipt, images: inputImages };
    },
    onSuccess: ({ receipt }, outgoing) => {
      if (acknowledged) {
        const mutation = cache.getMutationCache().find({
          mutationKey: ['reply', id],
          exact: true,
          predicate: (m) => m.state.variables === outgoing,
        });
        acknowledged(outgoing, receipt, mutation?.state.submittedAt);
      }
    },
    onError: (error, outgoing) => {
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
