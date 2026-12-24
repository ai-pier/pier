import { useRef } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Detail, ProviderProfile, SessionMention } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { encodeImages, discardImages, type DraftImage } from './draft-images.ts';
import { loadDraft, navigate, problem } from './environment.ts';
import { writeComposerDraft } from './composer-draft.ts';
import { shouldRotateForkRequestId } from './fork-request-id.ts';
import { pierKeys } from './pier-cache.ts';
import { presetSelection } from './execution-preset-selection.ts';
import type { ExecutionPresetState } from './useExecutionPresets.ts';

export interface ComposerForkPlan {
  provider: ProviderProfile;
  agent?: string;
  agentLabel?: string;
  model?: string;
  effort?: string;
  permissionMode?: string;
}

export type ComposerForkPayload = ComposerForkPlan & {
  text: string;
  images?: DraftImage[];
  mentions?: SessionMention[];
  requestId: string;
};

export function useComposerFork({
  detail,
  client,
  deviceId,
  record,
  complete,
  onError,
}: {
  detail: Detail;
  client: PierClient;
  deviceId?: string;
  record: ExecutionPresetState['record'];
  complete(): void;
  onError(error: string): void;
}) {
  const cache = useQueryClient();
  const inFlightRef = useRef(false);
  const { id, agent, agentLabel } = detail.session;
  const mutation = useMutation({
    mutationFn: async (plan: ComposerForkPayload) => {
      const images = plan.images?.length ? await encodeImages(plan.images) : undefined;
      return client.fork(id, plan.requestId, {
        agent: plan.agent,
        text: plan.text,
        images,
        mentions: plan.mentions,
        settings: {
          provider: plan.provider.id,
          model: plan.model,
          effort: plan.effort,
          permissionMode: plan.permissionMode,
        },
      });
    },
    onSuccess: (receipt, plan) => {
      record({
        ...presetSelection(
          client,
          deviceId,
          { agent: plan.agent ?? agent, agentLabel: plan.agentLabel ?? agentLabel },
          plan.provider,
          plan,
        ),
        requestId: plan.requestId,
      });
      const current = loadDraft(id);
      writeComposerDraft(id, { text: '', settings: current.settings });
      if (current.images?.length) void discardImages(current.images);
      complete();
      void cache.invalidateQueries({ queryKey: pierKeys.catalog });
      if (receipt.sessionId) navigate(receipt.sessionId);
    },
    onError: (cause, plan) => {
      if (shouldRotateForkRequestId(cause)) {
        const current = loadDraft(id);
        if (current.forkRequestId === plan.requestId) {
          writeComposerDraft(id, { ...current, forkRequestId: undefined });
        }
      }
      onError(problem(cause));
    },
    onSettled: () => {
      inFlightRef.current = false;
    },
  });

  function submitFork(plan: ComposerForkPayload) {
    if (inFlightRef.current || mutation.isPending) return;
    inFlightRef.current = true;
    mutation.mutate(plan);
  }

  return {
    isPending: mutation.isPending,
    error: mutation.error,
    submitFork,
  };
}
