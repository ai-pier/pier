import { useCallback, useEffect, useRef } from 'react';
import { isPathWithinBoundCwd } from './bound-cwd.ts';

/**
 * Keep the NewSession directory aligned with a runtime's `boundCwd` when the
 * user switches onto a workspace-bound runtime, and restore the prior directory
 * when switching back to an unrestricted runtime (unless manually edited).
 *
 * Intentionally triggers on `(deviceId, agent, boundCwd)` transitions rather
 * than every keystroke in `cwd`, so manual directory editing is never hijacked.
 */
export function useBoundCwdSync({
  deviceId,
  agent,
  boundCwd,
  cwd,
  setCwd,
}: {
  deviceId: string;
  agent: string;
  boundCwd?: string;
  cwd: string;
  setCwd: (next: string) => void;
}) {
  const cwdRef = useRef(cwd);
  cwdRef.current = cwd;

  const previousCwdRef = useRef<string | undefined>(undefined);
  const autoAppliedCwdRef = useRef<string | undefined>(undefined);
  const lastDeviceIdRef = useRef(deviceId);

  useEffect(() => {
    if (lastDeviceIdRef.current !== deviceId) {
      lastDeviceIdRef.current = deviceId;
      previousCwdRef.current = undefined;
      autoAppliedCwdRef.current = undefined;
    }

    const normalizedBound = boundCwd?.trim() || undefined;
    const currentCwd = cwdRef.current;

    if (normalizedBound) {
      if (!currentCwd.trim() || !isPathWithinBoundCwd(currentCwd, normalizedBound)) {
        if (
          previousCwdRef.current === undefined &&
          currentCwd.trim() &&
          currentCwd !== autoAppliedCwdRef.current
        ) {
          previousCwdRef.current = currentCwd;
        }
        autoAppliedCwdRef.current = normalizedBound;
        setCwd(normalizedBound);
      }
      return;
    }

    if (previousCwdRef.current !== undefined && autoAppliedCwdRef.current !== undefined) {
      const restore = previousCwdRef.current;
      const autoApplied = autoAppliedCwdRef.current;
      previousCwdRef.current = undefined;
      autoAppliedCwdRef.current = undefined;
      if (currentCwd === autoApplied) {
        setCwd(restore);
      }
      return;
    }

    previousCwdRef.current = undefined;
    autoAppliedCwdRef.current = undefined;
  }, [deviceId, agent, boundCwd, setCwd]);

  const clearAutoBoundCwd = useCallback(() => {
    previousCwdRef.current = undefined;
    autoAppliedCwdRef.current = undefined;
  }, []);

  return { clearAutoBoundCwd };
}
