import { useCallback, useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Activity } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { getDraftStorageNamespace, loadDraft, problem } from './environment.ts';
import { writeComposerDraft } from './composer-draft.ts';
import { usePierKeys } from './pier-cache.ts';

/**
 * Per-session monotonic epoch guarding live permission switch callbacks across
 * panes/instances. Any newer permission edit or live switch increments this
 * epoch so a late callback from an earlier request cannot clear newer edits
 * or overwrite error state.
 */
const permissionSwitchEpochBySession = new Map<string, number>();

export function getPermissionSwitchEpoch(sessionId: string): number {
  return permissionSwitchEpochBySession.get(sessionId) ?? 0;
}

export function bumpPermissionSwitchEpoch(sessionId: string): number {
  const next = getPermissionSwitchEpoch(sessionId) + 1;
  permissionSwitchEpochBySession.set(sessionId, next);
  return next;
}

export interface ClearDraftPermissionOptions {
  /** Only clear when the draft's staged permissionMode still matches this mode. */
  expectedMode?: string;
  /** Guard against account/workspace namespace switches while the request was in flight. */
  expectedNamespace?: string;
}

/**
 * Remove only the draft `permissionMode` override once a live switch has landed
 * on the server so `draft.settings.permissionMode` cannot shadow `replySelection`.
 *
 * Invariant I-C2: NEVER touches `requestId` or any send-request envelope fields
 * so a late permission callback cannot corrupt an in-flight message send.
 */
export function clearDraftPermissionMode(
  sessionId: string,
  options?: ClearDraftPermissionOptions,
): boolean {
  if (
    options?.expectedNamespace !== undefined &&
    getDraftStorageNamespace() !== options.expectedNamespace
  ) {
    return false;
  }
  const current = loadDraft(sessionId);
  const currentMode = current.settings?.permissionMode;
  if (!currentMode) return false;
  if (options?.expectedMode !== undefined && currentMode !== options.expectedMode) {
    return false;
  }
  const { permissionMode: _cleared, ...other } = current.settings!;
  writeComposerDraft(sessionId, {
    ...current,
    settings: Object.keys(other).length ? other : undefined,
  });
  return true;
}

interface LivePermissionMutationVars {
  mode: string;
  targetSessionId: string;
  epoch: number;
  expectedNamespace: string;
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
  const activeSessionRef = useRef(sessionId);
  activeSessionRef.current = sessionId;
  const inFlightTargetRef = useRef<{ sessionId: string; epoch: number; mode: string } | null>(null);

  useEffect(() => {
    setError('');
  }, [sessionId]);

  const canHotSwitch =
    enabled && (activityState === 'running' || activityState === 'waiting-approval');

  const mutation = useMutation({
    mutationFn: ({ mode, targetSessionId }: LivePermissionMutationVars) =>
      client.setSessionPermissionMode(targetSessionId, mode),
    onSuccess: (_data, vars) => {
      const sameNamespace = getDraftStorageNamespace() === vars.expectedNamespace;
      const isCurrentEpoch = getPermissionSwitchEpoch(vars.targetSessionId) === vars.epoch;
      if (sameNamespace && isCurrentEpoch) {
        clearDraftPermissionMode(vars.targetSessionId, {
          expectedMode: vars.mode,
          expectedNamespace: vars.expectedNamespace,
        });
        if (activeSessionRef.current === vars.targetSessionId) {
          setError('');
        }
      }
      if (sameNamespace) {
        void cache.invalidateQueries({ queryKey: keys.session(vars.targetSessionId) });
        void cache.invalidateQueries({ queryKey: keys.catalog });
      }
    },
    onError: (cause, vars) => {
      if (
        getDraftStorageNamespace() === vars.expectedNamespace &&
        activeSessionRef.current === vars.targetSessionId &&
        getPermissionSwitchEpoch(vars.targetSessionId) === vars.epoch
      ) {
        setError(problem(cause));
      }
    },
    onSettled: (_data, _error, vars) => {
      if (
        inFlightTargetRef.current?.sessionId === vars.targetSessionId &&
        inFlightTargetRef.current.epoch === vars.epoch
      ) {
        inFlightTargetRef.current = null;
      }
    },
  });

  const { mutate, isPending } = mutation;
  const clearError = useCallback(() => setError(''), []);
  const applyLive = useCallback(
    (mode: string): boolean => {
      if (!canHotSwitch || !mode) return false;
      const inFlight = inFlightTargetRef.current;
      const hasCurrentInFlight =
        inFlight !== null &&
        inFlight.sessionId === sessionId &&
        inFlight.epoch === getPermissionSwitchEpoch(sessionId);
      if (hasCurrentInFlight ? inFlight.mode === mode : mode === currentMode) {
        return false;
      }
      setError('');
      const epoch = bumpPermissionSwitchEpoch(sessionId);
      inFlightTargetRef.current = { sessionId, epoch, mode };
      mutate({
        mode,
        targetSessionId: sessionId,
        epoch,
        expectedNamespace: getDraftStorageNamespace(),
      });
      return true;
    },
    [canHotSwitch, currentMode, mutate, sessionId],
  );

  return {
    canHotSwitch,
    isPending: isPending && inFlightTargetRef.current?.sessionId === sessionId,
    error,
    clearError,
    applyLive,
  };
}
