import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  createSharedEventStream,
  type PierClient,
  type SharedEventStream,
  type SharedEventStreamState,
} from '@ai-pier/sdk';
import type { createPierLifecycle } from '@ai-pier/sdk/lifecycle';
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
  repeatedFailure: boolean;
  authorizationFailed: boolean;
  /** Shared workspace SSE multiplexer reused by plugins without opening extra EventSource connections. */
  eventStream: SharedEventStream;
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

export function streamConnectionState(state: SharedEventStreamState): SseState {
  if (state === 'idle') return 'connecting';
  return state === 'open' ? 'connected' : state;
}

export function usePierEvents(
  lifecycle: ConnectionHook,
  api: PierClient,
  options?: { onReconnect?: () => void },
): PierConnectionState {
  const [sseState, setSseState] = useState<SseState>('connecting');
  const [browserOnline, setBrowserOnline] = useState(readBrowserOnline);
  const [maintenance, setMaintenance] = useState<DeviceMaintenance>();
  const [failures, setFailures] = useState(0);
  const eventStream = useMemo(() => createSharedEventStream(api), [api]);
  const streamRef = useRef<SharedEventStream | null>(eventStream);
  streamRef.current = eventStream;
  const onReconnectRef = useRef(options?.onReconnect);
  onReconnectRef.current = options?.onReconnect;
  const retry = useCallback(() => streamRef.current?.reconnect(), []);

  useEffect(() => {
    setFailures(0);
    setMaintenance(undefined);
    let wasDisconnected = false;
    const stop = lifecycle.watch({
      onMaintenance: setMaintenance,
      subscribe: (listener, subOptions) =>
        eventStream.subscribe(listener, {
          ...subOptions,
          onStateChange(state) {
            setSseState(streamConnectionState(state));
            if (state === 'reconnecting' || state === 'closed') {
              wasDisconnected = true;
            } else if (state === 'open') {
              setFailures(0);
              setMaintenance(undefined);
              if (wasDisconnected) {
                wasDisconnected = false;
                onReconnectRef.current?.();
              }
            }
          },
          onError(message, closed, status) {
            // Only consecutive transport failures while online count toward certificate help.
            setFailures((count) => (!status && readBrowserOnline() ? Math.min(2, count + 1) : 0));
            subOptions.onError?.(message, closed, status);
          },
        }),
    });
    return () => {
      stop();
      eventStream.close();
    };
  }, [eventStream, lifecycle]);

  useEffect(() => {
    const goOnline = () => setBrowserOnline(true);
    const goOffline = () => {
      setBrowserOnline(false);
      setFailures(0);
    };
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

  return useMemo(() => {
    const status = deriveConnectionStatus(browserOnline, sseState);
    return {
      status,
      disconnected: status !== 'online',
      browserOffline: !browserOnline,
      reconnecting: status === 'reconnecting',
      maintenance,
      repeatedFailure: failures >= 2,
      authorizationFailed: sseState === 'closed',
      eventStream,
      retry,
    };
  }, [browserOnline, sseState, maintenance, failures, eventStream, retry]);
}
