import { useCallback, useEffect, useState } from 'react';
import {
  pendingAccessGate,
  resolveWorkspaceAccess,
  refreshWorkspaceAccess,
  type WorkspaceAccessGate,
} from './access-gate-cache.ts';

export type { WorkspaceAccessGate } from './access-gate-cache.ts';

export type WorkspaceAccessHookResult = WorkspaceAccessGate & {
  /** Force a fresh role probe (e.g. after the operator retries or credentials change). */
  retry: () => void;
};

/**
 * Resolve the workspace role gate for `client`. The probe is shared and its
 * deterministic results are cached per client; transient failures stay
 * fail-closed but do not pin the gate, and the hook re-probes when the page
 * becomes visible again or the network reconnects.
 */
export function useWorkspaceAccess(client: unknown): WorkspaceAccessHookResult {
  const [gate, setGate] = useState<WorkspaceAccessGate>(pendingAccessGate);

  const probe = useCallback(
    (force: boolean) => {
      let cancelled = false;
      const pending = force ? refreshWorkspaceAccess(client) : resolveWorkspaceAccess(client);
      void pending.then((next) => {
        if (!cancelled) setGate(next);
      });
      return () => {
        cancelled = true;
      };
    },
    [client],
  );

  useEffect(() => {
    const cancel = probe(false);
    const handleOnline = () => probe(false);
    const handleVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        probe(false);
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('online', handleOnline);
      document.addEventListener('visibilitychange', handleVisibility);
    }
    return () => {
      cancel();
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleOnline);
        document.removeEventListener('visibilitychange', handleVisibility);
      }
    };
  }, [probe]);

  const retry = useCallback(() => {
    probe(true);
  }, [probe]);

  return { ...gate, retry };
}
