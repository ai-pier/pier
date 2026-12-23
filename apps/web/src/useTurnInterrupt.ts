import { useCallback, useRef } from 'react';
import { useMutation, useMutationState, useQueryClient } from '@tanstack/react-query';
import type { PierClient } from '@ai-pier/sdk';
import { usePierKeys } from './pier-cache.ts';

const interruptRequestIds = new Map<string, string>();
const MAX_INTERRUPT_KEYS = 256;

function interruptKey(sessionId: string, turnId: string): string {
  return `${sessionId}\0${turnId}`;
}

function getOrCreateInterruptRequestId(sessionId: string, turnId: string): string {
  const key = interruptKey(sessionId, turnId);
  const existing = interruptRequestIds.get(key);
  if (existing) return existing;
  const created = crypto.randomUUID();
  if (interruptRequestIds.size >= MAX_INTERRUPT_KEYS) {
    const oldest = interruptRequestIds.keys().next().value;
    if (oldest !== undefined) interruptRequestIds.delete(oldest);
  }
  interruptRequestIds.set(key, created);
  return created;
}

export type TurnInterruptState = 'idle' | 'pending' | 'requested';

/**
 * Shared idempotent turn-interrupt controller.
 * Both `RunningBar` and `SubmissionPreview` read and mutate the same
 * `['interrupt', sessionId, turnId]` mutation key and requestId so they stay
 * synchronized and never fire duplicate interrupt requests.
 */
export function useTurnInterrupt(
  sessionId: string,
  turnId: string | undefined,
  client: PierClient,
) {
  const cache = useQueryClient();
  const keys = usePierKeys();
  const busy = useRef(false);
  const mutationKey = ['interrupt', sessionId, turnId ?? ''] as const;

  const states = useMutationState({
    filters: { mutationKey, exact: true },
    select: (m) => ({
      status: m.state.status,
      error: m.state.error,
    }),
  });
  const latest = states.at(-1);

  const mutation = useMutation({
    mutationKey,
    mutationFn: (requestId: string) => {
      if (!turnId) {
        return Promise.reject(new Error('No interruptible turn'));
      }
      return client.interrupt(sessionId, turnId, requestId);
    },
    onSettled: () => {
      busy.current = false;
      void cache.invalidateQueries({ queryKey: keys.session(sessionId) });
      void cache.invalidateQueries({ queryKey: keys.catalog });
    },
  });

  const isPending = mutation.isPending || latest?.status === 'pending';
  const isSuccess = mutation.isSuccess || latest?.status === 'success';
  const error = mutation.error ?? (latest?.status === 'error' ? latest.error : undefined);
  const state: TurnInterruptState = isSuccess ? 'requested' : isPending ? 'pending' : 'idle';

  const trigger = useCallback(() => {
    if (!turnId || busy.current || isPending || isSuccess) return;
    busy.current = true;
    const requestId = getOrCreateInterruptRequestId(sessionId, turnId);
    mutation.mutate(requestId);
  }, [turnId, isPending, isSuccess, sessionId, mutation]);

  return {
    state,
    isPending,
    isSuccess,
    error,
    trigger,
  };
}
