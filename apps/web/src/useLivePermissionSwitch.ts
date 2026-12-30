import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { Activity } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { getDraftStorageNamespace, loadDraft, problem } from './environment.ts';
import { writeComposerDraft } from './composer-draft.ts';
import { usePierKeys } from './pier-cache.ts';

interface LivePermissionTask {
  mode: string;
  epoch: number;
  expectedNamespace: string;
  client: PierClient;
  invalidate: () => void;
  onSuccess: () => void;
  onError: (cause: unknown) => void;
}

interface SessionPermissionSwitchState {
  epoch: number;
  inFlight: LivePermissionTask | null;
  queued: LivePermissionTask | null;
  lastConfirmed: { mode: string; expectedNamespace: string } | null;
  listeners: Set<() => void>;
}

/**
 * Single source of truth for per-session live permission switch intent across
 * panes/instances:
 * - Tracks monotonic epoch, active `inFlight` request, and coalesced `queued` target.
 * - Never drops a switch back to the stale server mode (e.g. A -> B -> A while B is in flight).
 * - Dispatches at most one request at a time per session so earlier requests never overtake
 *   later user choices on the wire.
 */
const permissionSwitchStateBySession = new Map<string, SessionPermissionSwitchState>();

function getOrCreateSessionState(sessionId: string): SessionPermissionSwitchState {
  let state = permissionSwitchStateBySession.get(sessionId);
  if (!state) {
    state = { epoch: 0, inFlight: null, queued: null, lastConfirmed: null, listeners: new Set() };
    permissionSwitchStateBySession.set(sessionId, state);
  }
  return state;
}

function notifySessionState(state: SessionPermissionSwitchState): void {
  for (const listener of state.listeners) listener();
}

export function getPermissionSwitchEpoch(sessionId: string): number {
  return permissionSwitchStateBySession.get(sessionId)?.epoch ?? 0;
}

export function bumpPermissionSwitchEpoch(sessionId: string): number {
  const state = getOrCreateSessionState(sessionId);
  state.epoch += 1;
  state.queued = null;
  notifySessionState(state);
  return state.epoch;
}

function isSessionPermissionPending(sessionId: string): boolean {
  const state = permissionSwitchStateBySession.get(sessionId);
  return Boolean(state && (state.inFlight !== null || state.queued !== null));
}

function subscribeSessionPermissionPending(sessionId: string, listener: () => void): () => void {
  const state = getOrCreateSessionState(sessionId);
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}

async function dispatchLivePermissionTask(
  sessionId: string,
  state: SessionPermissionSwitchState,
  task: LivePermissionTask,
): Promise<void> {
  state.inFlight = task;
  notifySessionState(state);
  try {
    const result = await task.client.setSessionPermissionMode(sessionId, task.mode);
    const confirmedMode = result.permissionMode || task.mode;
    const sameNamespace = getDraftStorageNamespace() === task.expectedNamespace;
    if (sameNamespace) {
      state.lastConfirmed = { mode: confirmedMode, expectedNamespace: task.expectedNamespace };
    }
    if (sameNamespace && state.epoch === task.epoch) {
      clearDraftPermissionMode(sessionId, {
        expectedMode: task.mode,
        expectedNamespace: task.expectedNamespace,
      });
      task.onSuccess();
    }
    if (sameNamespace) {
      task.invalidate();
    }
  } catch (cause) {
    if (getDraftStorageNamespace() === task.expectedNamespace && state.epoch === task.epoch) {
      task.onError(cause);
    }
  } finally {
    if (state.inFlight === task) {
      state.inFlight = null;
    }
    const next = state.queued;
    state.queued = null;
    if (
      next &&
      getDraftStorageNamespace() === next.expectedNamespace &&
      state.epoch === next.epoch
    ) {
      void dispatchLivePermissionTask(sessionId, state, next);
    } else {
      notifySessionState(state);
    }
  }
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
  const observedCurrentModeRef = useRef<{ sessionId: string; mode?: string }>({
    sessionId,
    mode: currentMode,
  });

  useEffect(() => {
    setError('');
  }, [sessionId]);

  useEffect(() => {
    const prev = observedCurrentModeRef.current;
    observedCurrentModeRef.current = { sessionId, mode: currentMode };
    if (prev.sessionId === sessionId && prev.mode !== currentMode) {
      const state = permissionSwitchStateBySession.get(sessionId);
      if (state && state.inFlight === null && state.queued === null) {
        state.lastConfirmed = null;
      }
    }
  }, [sessionId, currentMode]);

  const subscribePending = useCallback(
    (listener: () => void) => subscribeSessionPermissionPending(sessionId, listener),
    [sessionId],
  );
  const getPendingSnapshot = useCallback(() => isSessionPermissionPending(sessionId), [sessionId]);
  const isPending = useSyncExternalStore(subscribePending, getPendingSnapshot, getPendingSnapshot);

  const canHotSwitch =
    enabled && (activityState === 'running' || activityState === 'waiting-approval');

  const clearError = useCallback(() => setError(''), []);
  const applyLive = useCallback(
    (mode: string): boolean => {
      if (!canHotSwitch || !mode) return false;
      const state = getOrCreateSessionState(sessionId);
      const expectedNamespace = getDraftStorageNamespace();
      const targetSessionId = sessionId;

      if (state.inFlight === null) {
        const knownServerMode =
          state.lastConfirmed && state.lastConfirmed.expectedNamespace === expectedNamespace
            ? state.lastConfirmed.mode
            : currentMode;
        if (mode === knownServerMode) {
          bumpPermissionSwitchEpoch(targetSessionId);
          clearDraftPermissionMode(targetSessionId, { expectedNamespace });
          return false;
        }
        setError('');
        const epoch = bumpPermissionSwitchEpoch(targetSessionId);
        const task: LivePermissionTask = {
          mode,
          epoch,
          expectedNamespace,
          client,
          invalidate: () => {
            void cache.invalidateQueries({ queryKey: keys.session(targetSessionId) });
            void cache.invalidateQueries({ queryKey: keys.catalog });
          },
          onSuccess: () => {
            if (activeSessionRef.current === targetSessionId) setError('');
          },
          onError: (cause) => {
            if (activeSessionRef.current === targetSessionId) setError(problem(cause));
          },
        };
        void dispatchLivePermissionTask(targetSessionId, state, task);
        return true;
      }

      const latestIntentMode = state.queued?.mode ?? state.inFlight.mode;
      if (latestIntentMode === mode) {
        return false;
      }

      setError('');
      // If the user switched back to the exact mode currently in flight (e.g. B -> C -> B
      // before B returns), cancel the queued target and promote the in-flight request to current epoch.
      if (state.inFlight.mode === mode && state.inFlight.expectedNamespace === expectedNamespace) {
        const epoch = bumpPermissionSwitchEpoch(targetSessionId);
        state.inFlight.epoch = epoch;
        return true;
      }

      // Queue & coalesce to the user's latest desired mode (including A -> B -> A while B is in flight).
      const epoch = bumpPermissionSwitchEpoch(targetSessionId);
      state.queued = {
        mode,
        epoch,
        expectedNamespace,
        client,
        invalidate: () => {
          void cache.invalidateQueries({ queryKey: keys.session(targetSessionId) });
          void cache.invalidateQueries({ queryKey: keys.catalog });
        },
        onSuccess: () => {
          if (activeSessionRef.current === targetSessionId) setError('');
        },
        onError: (cause) => {
          if (activeSessionRef.current === targetSessionId) setError(problem(cause));
        },
      };
      notifySessionState(state);
      return true;
    },
    [cache, canHotSwitch, client, currentMode, keys, sessionId],
  );

  return {
    canHotSwitch,
    isPending,
    error,
    clearError,
    applyLive,
  };
}
