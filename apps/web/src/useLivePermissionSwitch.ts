import { useCallback, useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Activity } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { loadDraft, problem } from './environment.ts';
import { writeComposerDraft } from './composer-draft.ts';
import { EMPTY_REQUEST_ENVELOPE } from './draft-schema.ts';
import { usePierKeys } from './pier-cache.ts';

/**
 * Remove only the draft permissionMode override once a live switch has landed
 * on the server so `draft.settings.permissionMode` cannot shadow `replySelection`.
 */
export function clearDraftPermissionMode(sessionId: string) {
  const current = loadDraft(sessionId);
  if (!current.settings?.permissionMode) return;
  const { permissionMode: _cleared, ...other } = current.settings;
  writeComposerDraft(sessionId, {
    ...current,
    settings: Object.keys(other).length ? other : undefined,
    ...EMPTY_REQUEST_ENVELOPE,
  });
}

export function useLivePermissionSwitch({
  client,
  sessionId,
  activityState,
  currentMode,
  enabled,
}: {
  client: PierClient;
  sessionId: string;
  activityState: Activity['state'];
  currentMode?: string;
  enabled: boolean;
}) {
  const cache = useQueryClient();
  const keys = usePierKeys();
  const [error, setError] = useState('');

  useEffect(() => {
    setError('');
  }, [sessionId]);

  const canHotSwitch =
    enabled && (activityState === 'running' || activityState === 'waiting-approval');

  const mutation = useMutation({
    mutationFn: (mode: string) => client.setSessionPermissionMode(sessionId, mode),
    onSuccess: () => {
      setError('');
      clearDraftPermissionMode(sessionId);
      void cache.invalidateQueries({ queryKey: keys.session(sessionId) });
      void cache.invalidateQueries({ queryKey: keys.catalog });
    },
    onError: (cause) => setError(problem(cause)),
  });

  const { mutate, isPending } = mutation;
  const clearError = useCallback(() => setError(''), []);
  const applyLive = useCallback(
    (mode: string): boolean => {
      if (!canHotSwitch || !mode || mode === currentMode || isPending) return false;
      setError('');
      mutate(mode);
      return true;
    },
    [canHotSwitch, currentMode, isPending, mutate],
  );

  return {
    canHotSwitch,
    isPending,
    error,
    clearError,
    applyLive,
  };
}
