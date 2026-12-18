import { useCallback, useEffect, useMemo, useState } from 'react';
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

export function usePierEvents(lifecycle: ConnectionHook): PierConnectionState {
  const [sseState, setSseState] = useState<'connecting' | 'connected' | 'reconnecting' | 'closed'>(
    'connecting',
  );
  const [browserOnline, setBrowserOnline] = useState(readBrowserOnline);
  const [maintenance, setMaintenance] = useState<DeviceMaintenance>();
  const [retryNonce, setRetryNonce] = useState(0);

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
    const goOnline = () => setBrowserOnline(true);
    const goOffline = () => setBrowserOnline(false);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
    };
  }, []);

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

  const retry = useCallback(() => setRetryNonce((nonce) => nonce + 1), []);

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
