import { useEffect, type RefObject } from 'react';
import { pushOverlay } from '../mobile/useMobileNavStack.ts';

/** Mirror the native `.pier-sp-tools-sheet` dialog open lifetime in mobile overlay history. */
export function useToolsDialogOverlay(header: RefObject<HTMLElement | null>, mobile: boolean) {
  useEffect(() => {
    const root = header.current;
    if (!mobile || !root) return;
    let release: (() => void) | undefined;
    function toolsChanged(event: Event) {
      const dialog = event.target;
      if (!(dialog instanceof HTMLDialogElement) || !dialog.matches('.pier-sp-tools-sheet')) return;
      if (dialog.open) release = pushOverlay('tools', () => dialog.close());
      else {
        release?.();
        release = undefined;
      }
    }
    root.addEventListener('toggle', toolsChanged, true);
    return () => {
      root.removeEventListener('toggle', toolsChanged, true);
      release?.();
    };
  }, [mobile, header]);
}
