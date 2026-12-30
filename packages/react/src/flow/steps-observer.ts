type MeasureCallback = () => void;

let sharedObserver: ResizeObserver | null = null;
const callbacks = new WeakMap<Element, MeasureCallback>();
const pendingTargets = new Set<Element>();
let flushRaf = 0;

function flushPendingMeasurements(): void {
  flushRaf = 0;
  if (pendingTargets.size === 0) return;
  const targets = [...pendingTargets];
  pendingTargets.clear();
  for (const target of targets) {
    const cb = callbacks.get(target);
    if (cb) cb();
  }
}

function getSharedResizeObserver(): ResizeObserver | null {
  if (typeof ResizeObserver === 'undefined') return null;
  if (!sharedObserver) {
    sharedObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        pendingTargets.add(entry.target);
      }
      if (!flushRaf && typeof requestAnimationFrame === 'function') {
        flushRaf = requestAnimationFrame(flushPendingMeasurements);
      } else if (typeof requestAnimationFrame !== 'function') {
        flushPendingMeasurements();
      }
    });
  }
  return sharedObserver;
}

/**
 * Registers an element with the single module-wide shared ResizeObserver.
 * All reasoning preview rows share one observer instance and coalesce width
 * measurements into a single per-frame rAF pass.
 */
export function observeElementResize(target: Element, onResize: MeasureCallback): () => void {
  const observer = getSharedResizeObserver();
  if (!observer) return () => {};
  callbacks.set(target, onResize);
  observer.observe(target);
  return () => {
    callbacks.delete(target);
    pendingTargets.delete(target);
    observer.unobserve(target);
  };
}
