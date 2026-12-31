import { useLayoutEffect, useRef } from 'react';

/**
 * Mounts a plugin-owned `HTMLElement` inside a host layout slot (e.g., directly above
 * the native Composer input card or inside ThreadHeader) while preserving the exact DOM
 * node identity and restoring any prior parent on cleanup.
 */
export function ExternalElementSlot({
  element,
  className,
  testId,
}: {
  element?: HTMLElement | null;
  className?: string;
  testId?: string;
}) {
  const hostRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host || !element) return;
    const originalParent = element.parentNode;
    const originalNextSibling = element.nextSibling;
    if (originalParent !== host) {
      host.appendChild(element);
    }
    return () => {
      if (element.parentNode !== host) return;
      host.removeChild(element);
      if (originalParent && originalParent !== host && originalParent.isConnected) {
        if (originalNextSibling && originalNextSibling.parentNode === originalParent) {
          originalParent.insertBefore(element, originalNextSibling);
        } else {
          originalParent.appendChild(element);
        }
      }
    };
  }, [element]);

  if (!element) return null;
  return <div ref={hostRef} className={className} data-testid={testId} />;
}
