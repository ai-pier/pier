import { useRef } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  nativeProviderId,
  type Detail,
  type ProviderProfile,
  type SessionMention,
} from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { encodeImages, discardImages, type DraftImage } from './draft-images.ts';
import { loadDraft, navigate, problem } from './environment.ts';
import { writeComposerDraft } from './composer-draft.ts';
import { pierKeys } from './pier-cache.ts';
import { presetSelection } from './execution-preset-selection.ts';
import type { ExecutionPresetState } from './useExecutionPresets.ts';
import { resolveValidatedForkSettings } from './execution-labels.ts';
import { isPathWithinBoundCwd } from './bound-cwd.ts';
import { loadModelCatalog } from './model-catalog-cache.ts';
import { newForkRequestId, shouldRotateForkRequestId } from './fork-request-id.ts';

export interface ComposerForkPlan {
  provider: ProviderProfile;
  agent?: string;
  agentLabel?: string;
  canListModels?: boolean;
  boundCwd?: string;
  model?: string;
  effort?: string;
  permissionMode?: string;
}

function forkAttemptSignature(
  sessionId: string,
  plan: ComposerForkPlan & {
    text: string;
    images?: DraftImage[];
    mentions?: SessionMention[];
  },
): string {
  return JSON.stringify([
    sessionId,
    plan.agent ?? '',
    plan.provider.id,
    plan.boundCwd ?? '',
    plan.model ?? '',
    plan.effort ?? '',
    plan.permissionMode ?? '',
    plan.text,
    plan.images?.map((i) => i.key) ?? [],
    plan.mentions?.map((m) => `${m.sessionId}:${m.mode ?? ''}`) ?? [],
  ]);
}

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
  const { id, agent, agentLabel } = detail.session;
  // Own a fork-scoped requestId so an armed composer fork never collides with
  // a prior failed message's `draft.requestId` (which is bound to kind='message'
  // in the daemon journal and would deterministically 409 request_conflict).
  const activeAttemptRef = useRef<{ signature: string; requestId: string } | null>(null);
  return useMutation({
    mutationFn: async (
      plan: ComposerForkPlan & {
        text: string;
        images?: DraftImage[];
        mentions?: SessionMention[];
        requestId: string;
      },
    ) => {
      const signature = forkAttemptSignature(id, plan);
      if (!activeAttemptRef.current || activeAttemptRef.current.signature !== signature) {
        activeAttemptRef.current = { signature, requestId: newForkRequestId() };
      }
      const forkRequestId = activeAttemptRef.current.requestId;
      const targetAgent = plan.agent ?? agent;
      const isCrossRuntime = targetAgent !== agent;
      const isProxy = plan.provider.id !== nativeProviderId;
      const currentProviderId = detail.provider ?? detail.session.provider ?? nativeProviderId;
      const targetBoundCwd = isCrossRuntime ? plan.boundCwd?.trim() || undefined : undefined;
      const cwdAlignedToBound = Boolean(
        targetBoundCwd && !isPathWithinBoundCwd(detail.session.cwd, targetBoundCwd),
      );
      const effectiveCwd =
        cwdAlignedToBound && targetBoundCwd ? targetBoundCwd : detail.session.cwd;
      const validated = await resolveValidatedForkSettings({
        model: plan.model,
        effort: plan.effort,
        provider: plan.provider,
        allowModelFallback: isCrossRuntime || plan.provider.id !== currentProviderId,
        canListModels: plan.canListModels,
        loadCatalog: () =>
          loadModelCatalog(cache, {
            client,
            deviceId,
            agent: targetAgent,
            providerId: plan.provider.id,
            cwd: effectiveCwd,
            proxy: isProxy,
          }),
      });
      const images = plan.images?.length ? await encodeImages(plan.images) : undefined;
      const receipt = await client.fork(id, forkRequestId, {
        agent: isCrossRuntime ? targetAgent : undefined,
        ...(isCrossRuntime && cwdAlignedToBound && { cwd: effectiveCwd }),
        text: plan.text,
        images,
        mentions: plan.mentions,
        settings: {
          provider: plan.provider.id,
          ...(validated.model && { model: validated.model }),
          ...(validated.effort && { effort: validated.effort }),
          ...(plan.permissionMode && { permissionMode: plan.permissionMode }),
        },
      });
      return { receipt, forkRequestId, validated };
    },
    onSuccess: ({ receipt, forkRequestId, validated }, plan) => {
      activeAttemptRef.current = null;
      record({
        ...presetSelection(
          client,
          deviceId,
          { agent: plan.agent ?? agent, agentLabel: plan.agentLabel ?? agentLabel },
          plan.provider,
          { ...plan, model: validated.model, effort: validated.effort },
        ),
        requestId: forkRequestId,
      });
      const current = loadDraft(id);
      writeComposerDraft(id, { text: '', settings: current.settings });
      if (current.images?.length) void discardImages(current.images);
      complete();
      void cache.invalidateQueries({ queryKey: pierKeys.catalog });
      if (receipt.sessionId) navigate(receipt.sessionId);
    },
    onError: (cause) => {
      if (shouldRotateForkRequestId(cause)) {
        activeAttemptRef.current = null;
      }
      onError(problem(cause));
    },
  });
}
