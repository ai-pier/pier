import { useLayoutEffect, useState } from 'react';
import { useMutation, useMutationState, useQueryClient } from '@tanstack/react-query';
import type { PierClient, ReplySettings } from '@ai-pier/sdk';
import {
  parsePromptEnvelopes,
  type Detail,
  type Receipt,
  type ReplyImage,
  type SessionMention,
  type TurnDelivery,
} from '@ai-pier/core';
import type { LocalImagePreview } from '@ai-pier/react';

import { pierKeys } from './pier-cache.ts';
import { draftImageOptions, draftImageUrl, type DraftImage } from './draft-images.ts';
export interface Outgoing {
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
interface SendContext {
  priorTurns?: Set<string | undefined>;
}

function legacyOpeningInput(messages: Detail['messages'], turnId: string, outgoing: Outgoing) {
  // Turn-only receipts identify the opening input of a newly created turn.
  // A steer can never use this contract. Retire it with turn-only nodes.
  if (outgoing.delivery) return;
  const turn = messages.filter((m) => m.turnId === turnId);
  const opening = turn[0];
  if (opening?.role !== 'user' || !opening.sourceMessageId) return;
  const input = turn.filter((m) => m.role === 'user');
  if (!input.every((m) => m.sourceMessageId === opening.sourceMessageId)) return;
  const actual = parsePromptEnvelopes(
    input
      .filter((m) => !m.presentation)
      .map((m) => m.text)
      .join('\n'),
  );
  if (
    !actual.peer &&
    input.filter((m) => m.presentation?.kind === 'attachment').length ===
      (outgoing.images?.length ?? 0)
  )
    return input;
}

/** The native input takes over the bubble. Local image bytes remain available
 * to that input's thumbnails until their native replacements are decoded. */
export function useSubmissionPreviews({ messages, session }: Detail) {
  const cache = useQueryClient();
  const [decoded, setDecoded] = useState(() => new Set<string>());
  const sends = useMutationState({
    filters: { mutationKey: ['reply', session.id], exact: true },
    select: (mutation) => ({
      mutation,
      outgoing: mutation.state.variables as Outgoing,
      context: mutation.state.context as SendContext | undefined,
      result: mutation.state.data as AcceptedSend | undefined,
      status: mutation.state.status,
      at: mutation.state.submittedAt,
    }),
  });
  const imagePreviews = new Map<string, LocalImagePreview>();
  const photosInThread = new Set<string>();
  const pending: typeof sends = [];
  const settled: typeof sends = [];
  for (const send of sends) {
    const { status, outgoing, result, context } = send;
    if (status !== 'pending' && status !== 'success') continue;
    // Queued input belongs to the native queue, not the current transcript.
    if (outgoing.delivery?.mode === 'queue') {
      if (status === 'success') settled.push(send);
      continue;
    }
    const receipt = result?.receipt;
    const turnId = receipt?.turnId;
    const legacyTurn =
      !receipt?.clientMessageId && turnId && context?.priorTurns && !context.priorTurns.has(turnId);
    const matching = messages.filter(
      (m) => m.role === 'user' && m.sourceMessageId === outgoing.requestId,
    );
    const input = matching.length
      ? matching
      : legacyTurn
        ? legacyOpeningInput(messages, turnId, outgoing)
        : undefined;
    if (!input) {
      if (status === 'pending' || receipt?.clientMessageId || legacyTurn) {
        pending.push(send);
        for (const photo of outgoing.images ?? []) photosInThread.add(photo.key);
      } else settled.push(send);
      continue;
    }
    const images = input.flatMap((m) =>
      m.presentation?.kind === 'attachment' && m.presentation.imageKey
        ? [m.presentation.imageKey]
        : [],
    );
    let handoff = false;
    if (outgoing.images?.length === images.length) {
      outgoing.images.forEach((photo, index) => {
        const imageKey = images[index];
        photosInThread.add(photo.key);
        if (decoded.has(imageKey)) return;
        const local =
          result?.images?.[index] ??
          cache.getQueryData<ReplyImage>(draftImageOptions(photo).queryKey);
        if (!local) return;
        handoff = true;
        imagePreviews.set(imageKey, {
          src: draftImageUrl(local),
          onNativeReady: () =>
            setDecoded((current) =>
              current.has(imageKey) ? current : new Set(current).add(imageKey),
            ),
        });
      });
    }
    if (status === 'success' && !handoff) settled.push(send);
  }
  useLayoutEffect(() => {
    for (const { mutation, outgoing } of settled) {
      cache.getMutationCache().remove(mutation);
      for (const photo of outgoing.images ?? [])
        cache.removeQueries({ queryKey: draftImageOptions(photo).queryKey, exact: true });
    }
  }, [cache, settled]);
  return { pending, imagePreviews, photosInThread };
}

/** Both the composer and protocol cards deliver through the same session-scoped mutation and receipt. */
export function useSessionSend(
  detail: Detail,
  client: PierClient,
  acknowledged?: (outgoing: Outgoing) => void,
) {
  const { id } = detail.session;
  const cache = useQueryClient();
  return useMutation({
    mutationKey: ['reply', id],
    onMutate: (): SendContext => ({
      // Configuration is available only when Codex can open a new turn.
      priorTurns:
        detail.session.agent === 'codex' && detail.canConfigureReply
          ? new Set([
              ...(detail.turns ?? []).map(({ id }) => id),
              ...detail.messages.map(({ turnId }) => turnId),
            ])
          : undefined,
    }),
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
    onSuccess: (_receipt, outgoing) => acknowledged?.(outgoing),
    onSettled: () => {
      // Refresh after the outcome. A slow inventory read must not hold the
      // send in the pending state after the native result has arrived.
      void Promise.all([
        cache.invalidateQueries({ queryKey: pierKeys.session(id) }),
        cache.invalidateQueries({ queryKey: pierKeys.catalog }),
      ]);
    },
  });
}
