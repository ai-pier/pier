import { useCallback, useEffect, useRef, useState } from 'react';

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

/** One request per revision. Cancellation prevents old session results from replacing new facts. */
export function useQuotaSnapshot<T>(
  load: (signal: AbortSignal) => Promise<T>,
  revision: string,
  owner?: object,
) {
  const [state, setState] = useState<{
    data?: T;
    error?: string;
    loading: boolean;
    revision: string;
    owner?: object;
  }>({ loading: true, revision, owner });
  const active = useRef({ revision, owner });
  active.current = { revision, owner };
  const loader = useRef(load);
  loader.current = load;
  const [refreshKey, setRefreshKey] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setState((old) => ({
      ...old,
      data: old.revision === revision && old.owner === owner ? old.data : undefined,
      error: undefined,
      loading: true,
      revision,
      owner,
    }));
    const read = acquire(owner, revision, loader.current);
    void read.promise
      .then((data) => {
        if (!controller.signal.aborted) setState({ data, loading: false, revision, owner });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setState((old) => ({
            ...old,
            error: error instanceof Error ? error.message : 'Quota request failed',
            loading: false,
            revision,
            owner,
          }));
      });
    return () => {
      controller.abort();
      read.release();
    };
  }, [revision, refreshKey, owner]);
  const reload = useCallback(() => setRefreshKey((value) => value + 1), []);
  const replace = useCallback(
    (value: T | ((previous: T | undefined) => T)) => {
      if (active.current.revision === revision && active.current.owner === owner)
        setState((previous) => ({
          data:
            typeof value === 'function'
              ? (value as (previous: T | undefined) => T)(previous.data)
              : value,
          loading: false,
          revision,
          owner,
        }));
    },
    [revision, owner],
  );
  // Never render the previous session even in the render before the cleanup effect runs.
  const sameRevision = state.revision === revision && state.owner === owner;
  return {
    ...state,
    data: sameRevision ? state.data : undefined,
    error: sameRevision ? state.error : undefined,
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
