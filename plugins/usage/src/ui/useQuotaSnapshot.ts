import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

interface SharedRead {
  promise: Promise<unknown>;
  controller: AbortController;
  consumers: number;
}
const reads = new WeakMap<object, Map<string, SharedRead>>();
function acquire<T>(
  owner: object | undefined,
  revision: string,
  load: (signal: AbortSignal) => Promise<T>,
) {
  const controller = new AbortController();
  if (!owner) return { promise: load(controller.signal), release: () => controller.abort() };
  let pending = reads.get(owner);
  if (!pending) {
    pending = new Map();
    reads.set(owner, pending);
  }
  let entry = pending.get(revision);
  if (!entry) {
    entry = { promise: load(controller.signal), controller, consumers: 0 };
    pending.set(revision, entry);
  }
  entry.consumers++;
  const shared = entry;
  void shared.promise.then(
    () => {
      if (pending.get(revision) === shared) pending.delete(revision);
    },
    () => {
      if (pending.get(revision) === shared) pending.delete(revision);
    },
  );
  return {
    promise: shared.promise as Promise<T>,
    release: () => {
      shared.consumers--;
      if (shared.consumers === 0) {
        shared.controller.abort();
        if (pending.get(revision) === shared) pending.delete(revision);
      }
    },
  };
}

/** The API owner scopes credentials. A refresh invalidates a read, not the resource identity. */
export function useQuotaSnapshot<T>(
  load: (signal: AbortSignal) => Promise<T>,
  resource: string,
  owner?: object,
  refreshKey?: string | number,
) {
  // A catalog tick can schedule a read but cannot report a channel change or clear a failure.
  // Only a settled request for this session and authenticated client owns that verdict.
  const [reloadCount, setReloadCount] = useState(0);
  const scope = useMemo(() => ({ resource, owner }), [resource, owner]);
  const request = useMemo(
    () => ({ scope, key: JSON.stringify([scope.resource, refreshKey, reloadCount]) }),
    [scope, refreshKey, reloadCount],
  );
  const [result, setResult] = useState<{
    data?: T;
    error?: string;
    request: typeof request;
  }>();
  const active = useRef(request);
  active.current = request;
  const loader = useRef(load);
  loader.current = load;
  useEffect(() => {
    const controller = new AbortController();
    const read = acquire(request.scope.owner, request.key, loader.current);
    void read.promise
      .then((data) => {
        if (!controller.signal.aborted) setResult({ data, request });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setResult({
            error: error instanceof Error ? error.message : 'Quota request failed',
            request,
          });
      });
    return () => {
      controller.abort();
      read.release();
    };
  }, [request]);
  const reload = useCallback(() => setReloadCount((value) => value + 1), []);
  const replace = useCallback(
    (value: T | ((previous: T | undefined) => T)) => {
      if (active.current === request)
        setResult((previous) => ({
          data:
            typeof value === 'function'
              ? (value as (previous: T | undefined) => T)(
                  previous?.request.scope === request.scope ? previous.data : undefined,
                )
              : value,
          request,
        }));
    },
    [request],
  );
  // Never render the previous session even in the render before the cleanup effect runs.
  const current = result?.request.scope === scope ? result : undefined;
  return {
    data: current?.data,
    error: current?.error,
    loading: current?.request !== request,
    reload,
    replace,
  };
}

/** Countdown only; never polls the vendor. Hidden pages have no active interval. */
export function useQuotaClock(enabled = true): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    function updateVisibility() {
      if (timer) clearInterval(timer);
      timer = undefined;
      if (document.visibilityState !== 'hidden') {
        setNow(Date.now());
        timer = setInterval(() => setNow(Date.now()), 1000);
      }
    }
    updateVisibility();
    document.addEventListener('visibilitychange', updateVisibility);
    return () => {
      if (timer) clearInterval(timer);
      document.removeEventListener('visibilitychange', updateVisibility);
    };
  }, [enabled]);
  return now;
}
