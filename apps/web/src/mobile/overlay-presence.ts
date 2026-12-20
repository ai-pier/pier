import { useSyncExternalStore } from 'react';

export interface OverlayEntry {
  id: string;
  key: string;
  onClose(): void;
}

/**
 * Single registry of mobile drawers/dialogs that own a history entry. The
 * navigation stack mutates it while reconciling popstate; navigation surfaces
 * subscribe to it reactively so they can yield to an open overlay.
 */
export const overlays: OverlayEntry[] = [];

const listeners = new Set<() => void>();

export function emitOverlayChange(): void {
  for (const listener of listeners) listener();
}

/** Whether any registered mobile overlay currently owns the top history entry. */
export function useMobileOverlayActive(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => overlays.length > 0,
    () => false,
  );
}
