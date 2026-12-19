import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPierLifecycle } from '@ai-pier/sdk/lifecycle';
import { maintenanceExpiry, duringMaintenance, type DeviceMaintenance } from '@ai-pier/core';

export type PierConnectionStatus = 'online' | 'offline' | 'reconnecting';

export interface PierConnectionState {
  /**
   * Single source of truth for connectivity:
   * - offline: the browser itself reports no network;
   * - reconnecting: the Hub/SSE link dropped while the browser is online;
   * - online: the event stream is connected (or still making its first attempt).
   */
  status: PierConnectionStatus;
  /** True for every non-online state; callers degrade live UI when this is set. */
  disconnected: boolean;
  browserOffline: boolean;
  reconnecting: boolean;
  maintenance?: DeviceMaintenance;
  /** Re-subscribe the event stream immediately (manual retry). */
  retry: () => void;
}

type ConnectionHook = Pick<ReturnType<typeof createPierLifecycle>, 'watch'>;

function readBrowserOnline(): boolean {
  return typeof navigator === 'undefined' ? true : navigator.onLine;
}

export type SseState = 'connecting' | 'connected' | 'reconnecting' | 'closed';

/** Pure fusion of browser connectivity and SSE lifecycle state. */
export function deriveConnectionStatus(
  browserOnline: boolean,
  sseState: SseState,
): PierConnectionStatus {
  if (!browserOnline) return 'offline';
  return sseState === 'reconnecting' || sseState === 'closed' ? 'reconnecting' : 'online';
}

/** Returning to a visible tab triggers an immediate retry only while the stream is not healthy. */
export function shouldRetryOnVisibility(
  visibilityState: DocumentVisibilityState | string,
  sseState: SseState,
): boolean {
  return visibilityState === 'visible' && sseState !== 'connected';
}

export function usePierEvents(lifecycle: ConnectionHook): PierConnectionState {
  const [sseState, setSseState] = useState<'connecting' | 'connected' | 'reconnecting' | 'closed'>(
    'connecting',
  );
  const [browserOnline, setBrowserOnline] = useState(readBrowserOnline);
  const [maintenance, setMaintenance] = useState<DeviceMaintenance>();
  const [retryNonce, setRetryNonce] = useState(0);
  const sseStateRef = useRef(sseState);
  sseStateRef.current = sseState;
  const retry = useCallback(() => setRetryNonce((nonce) => nonce + 1), []);

  useEffect(
    () =>
      lifecycle.watch({
        onMaintenance: setMaintenance,
        onConnection: ({ state }) => {
          setSseState(state);
          if (state === 'connected') setMaintenance(undefined);
        },
      }),
    [lifecycle, retryNonce],
  );

  useEffect(() => {
    const goOnline = () => {
      setBrowserOnline(true);
      // The browser just regained connectivity; restart the SSE subscription
      // immediately instead of waiting for the backoff timer.
      retry();
    };
    const goOffline = () => setBrowserOnline(false);
    const onVisibilityChange = () => {
      // Returning to a visible tab while the stream is down must probe now.
      if (shouldRetryOnVisibility(document.visibilityState, sseStateRef.current)) {
        retry();
      }
    };
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [retry]);

  useEffect(() => {
    if (!maintenance) return;
    const timer = setTimeout(
      () => setMaintenance(undefined),
      duringMaintenance(maintenance)
        ? Math.max(0, maintenanceExpiry(maintenance) - Date.now())
        : 15000,
    );
    return () => clearTimeout(timer);
  }, [maintenance]);

  return useMemo(() => {
    const status = deriveConnectionStatus(browserOnline, sseState);
    return {
      status,
      disconnected: status !== 'online',
      browserOffline: !browserOnline,
      reconnecting: status === 'reconnecting',
      maintenance,
      retry,
    };
  }, [browserOnline, sseState, maintenance, retry]);
}
