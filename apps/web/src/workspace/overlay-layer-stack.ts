import { pushOverlay } from '../mobile/useMobileNavStack.ts';

interface OverlayEntry {
  readonly id: number;
  readonly onDismiss: () => void;
}

const escapeStack: OverlayEntry[] = [];
let nextOverlayId = 1;
let keydownListening = false;

function onKeyDown(event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
  const top = escapeStack[escapeStack.length - 1];
  if (!top) return;
  event.preventDefault();
  event.stopPropagation();
  top.onDismiss();
}

function syncKeydownListener() {
  if (typeof window === 'undefined') return;
  if (escapeStack.length > 0 && !keydownListening) {
    keydownListening = true;
    window.addEventListener('keydown', onKeyDown, true);
  } else if (escapeStack.length === 0 && keydownListening) {
    keydownListening = false;
    window.removeEventListener('keydown', onKeyDown, true);
  }
}

/**
 * Push a dismissible overlay onto both the mobile browser back stack (`useMobileNavStack`)
 * and the desktop Escape stack. Returns an idempotent cleanup function.
 */
export function pushOverlayLayer(onDismiss: () => void): () => void {
  let active = true;
  const id = nextOverlayId++;

  const removeFromEscapeStack = () => {
    const idx = escapeStack.findIndex((entry) => entry.id === id);
    if (idx >= 0) {
      escapeStack.splice(idx, 1);
      syncKeydownListener();
    }
  };

  let releaseMobile: () => void = () => {};

  const dismissOnce = () => {
    if (!active) return;
    active = false;
    removeFromEscapeStack();
    const release = releaseMobile;
    releaseMobile = () => {};
    release();
    onDismiss();
  };

  escapeStack.push({ id, onDismiss: dismissOnce });
  syncKeydownListener();
  releaseMobile = pushOverlay(`plugin-overlay:${id}`, dismissOnce);

  return () => {
    if (!active) return;
    active = false;
    removeFromEscapeStack();
    const release = releaseMobile;
    releaseMobile = () => {};
    release();
  };
}

/**
 * Create a scoped overlay registrar that automatically releases any lingering
 * overlay layers when the owning view unmounts.
 */
export function createScopedOverlayStack() {
  const cleanups = new Set<() => void>();
  return {
    push(onDismiss: () => void): () => void {
      let release: (() => void) | undefined;
      let cleanup: (() => void) | undefined;
      const wrapped = () => {
        if (cleanup) cleanups.delete(cleanup);
        release = undefined;
        onDismiss();
      };
      release = pushOverlayLayer(wrapped);
      cleanup = () => {
        if (cleanup) cleanups.delete(cleanup);
        release?.();
        release = undefined;
      };
      cleanups.add(cleanup);
      return cleanup;
    },
    size(): number {
      return cleanups.size;
    },
    disposeAll() {
      for (const cleanup of [...cleanups]) {
        cleanup();
      }
      cleanups.clear();
    },
  };
}
