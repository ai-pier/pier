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
import { validateTargetModelSubmission } from './target-model-settings.ts';
import { useLocale } from './i18n.tsx';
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
  explicitModel?: boolean;
  effort?: string;
  serviceTier?: string;
  permissionMode?: string;
}

export type ComposerForkPayload = ComposerForkPlan & {
  text: string;
  images?: DraftImage[];
  mentions?: SessionMention[];
  requestId: string;
};

function forkAttemptSignature(sessionId: string, plan: ComposerForkPayload): string {
  return JSON.stringify([
    sessionId,
    plan.agent ?? '',
    plan.provider.id,
    plan.boundCwd ?? '',
    plan.model ?? '',
    plan.effort ?? '',
    plan.serviceTier ?? '',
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
  const { isEn } = useLocale();
  const inFlightRef = useRef(false);
  const { id, agent, agentLabel } = detail.session;
  // Own a fork-scoped requestId so an armed composer fork never collides with
  // a prior failed message's `draft.requestId` (which is bound to kind='message'
  // in the daemon journal and would deterministically 409 request_conflict).
  const activeAttemptRef = useRef<{ signature: string; requestId: string } | null>(null);
  const mutation = useMutation({
    mutationFn: async (plan: ComposerForkPayload) => {
      const signature = forkAttemptSignature(id, plan);
      if (!activeAttemptRef.current) {
        activeAttemptRef.current = {
          signature,
          requestId: plan.requestId || newForkRequestId(),
        };
      } else if (activeAttemptRef.current.signature !== signature) {
        const nextId = newForkRequestId();
        activeAttemptRef.current = { signature, requestId: nextId };
        const current = loadDraft(id);
        if (current.forkRequestId !== nextId) {
          writeComposerDraft(id, { ...current, forkRequestId: nextId });
        }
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
      const validated = await validateTargetModelSubmission({
        settings: {
          model: isProxy && !plan.explicitModel ? undefined : plan.model,
          effort: plan.effort,
          serviceTier: plan.serviceTier,
        },
        provider: plan.provider,
        allowModelFallback:
          !plan.explicitModel && (isCrossRuntime || plan.provider.id !== currentProviderId),
        explicit: {
          model: Boolean(plan.explicitModel),
          effort: Boolean(plan.effort),
          serviceTier: Boolean(plan.serviceTier),
        },
        canListModels: plan.canListModels,
        isEn,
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
        ...(plan.explicitModel ? { explicitModel: true } : {}),
        text: plan.text,
        images,
        mentions: plan.mentions,
        settings: {
          provider: plan.provider.id,
          ...(validated.model && { model: validated.model }),
          ...(validated.effort && { effort: validated.effort }),
          ...(validated.serviceTier && { serviceTier: validated.serviceTier }),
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
    onError: (cause, plan) => {
      if (shouldRotateForkRequestId(cause)) {
        const activeId = activeAttemptRef.current?.requestId ?? plan.requestId;
        activeAttemptRef.current = null;
        const current = loadDraft(id);
        if (current.forkRequestId === plan.requestId || current.forkRequestId === activeId) {
          writeComposerDraft(id, { ...current, forkRequestId: undefined });
        }
      }
      onError(problem(cause, isEn ? 'en' : 'zh'));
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
