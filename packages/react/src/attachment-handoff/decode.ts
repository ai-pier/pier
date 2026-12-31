/**
 * Wait until a mounted `<img>` displaying the decoded server image has finished
 * loading with positive intrinsic dimensions AND committed at least one paint frame.
 * Prevents premature local-preview teardown or blank/flicker frames during handoff.
 */
export function waitForImageDecodeAndPaint(
  img: HTMLImageElement | null,
  signal: AbortSignal,
): Promise<boolean> {
  if (!img || signal.aborted) return Promise.resolve(false);

  const scheduleFrame = (cb: () => void): (() => void) => {
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      const id = window.requestAnimationFrame(() => cb());
      return () => window.cancelAnimationFrame(id);
    }
    const id = setTimeout(cb, 0);
    return () => clearTimeout(id);
  };

  const confirmAfterPaint = (): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      if (signal.aborted) {
        resolve(false);
        return;
      }
      let cancelFrame: (() => void) | undefined;
      const onAbort = () => {
        cancelFrame?.();
        resolve(false);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      cancelFrame = scheduleFrame(() => {
        signal.removeEventListener('abort', onAbort);
        resolve(!signal.aborted && img.complete && img.naturalWidth > 0);
      });
    });

  if (img.complete && img.naturalWidth > 0) {
    return confirmAfterPaint();
  }

  return new Promise<boolean>((resolve) => {
    const cleanup = () => {
      img.removeEventListener('load', onLoad);
      img.removeEventListener('error', onError);
      signal.removeEventListener('abort', onAbort);
    };
    const onLoad = () => {
      cleanup();
      void confirmAfterPaint().then(resolve);
    };
    const onError = () => {
      cleanup();
      resolve(false);
    };
    const onAbort = () => {
      cleanup();
      resolve(false);
    };
    img.addEventListener('load', onLoad, { once: true });
    img.addEventListener('error', onError, { once: true });
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
