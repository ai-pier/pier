/** Browser lifecycle signals are hints to verify health, not proof that a stream has failed. */
export function listenForStreamWake(wake: () => void): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {};
  const targetWindow = window;
  const targetDocument = document;
  let pending = false;
  let disposed = false;
  const requestWake = () => {
    if (pending || disposed || targetDocument.visibilityState !== 'visible') return;
    pending = true;
    // Mobile browsers can deliver pageshow, visibilitychange and online in the same turn.
    queueMicrotask(() => {
      pending = false;
      if (!disposed && targetDocument.visibilityState === 'visible') wake();
    });
  };
  const pageshow = (event: PageTransitionEvent) => {
    if (event.persisted) requestWake();
  };
  targetDocument.addEventListener('visibilitychange', requestWake);
  targetWindow.addEventListener('pageshow', pageshow);
  targetWindow.addEventListener('online', requestWake);
  return () => {
    disposed = true;
    targetDocument.removeEventListener('visibilitychange', requestWake);
    targetWindow.removeEventListener('pageshow', pageshow);
    targetWindow.removeEventListener('online', requestWake);
  };
}
