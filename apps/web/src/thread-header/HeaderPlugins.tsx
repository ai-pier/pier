import type { Session } from '@ai-pier/core';
import { useEffect, useRef } from 'react';
import { useLocale } from '../i18n.tsx';
import { PluginSlot } from '../plugin-host.ts';

// Keep legacy slot behavior here until extensions migrate to declarative actions.
export function HeaderPlugins({
  session,
  density,
  onSelect,
}: {
  session: Session;
  density: 'inline' | 'menu' | 'sheet';
  onSelect?(): void;
}) {
  const { isEn } = useLocale();
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = box.current!;
    function dismiss(event: Event) {
      if (event instanceof KeyboardEvent && event.key !== 'Escape') return;
      for (const item of root.querySelectorAll<HTMLDetailsElement>('details[open]')) {
        if (event instanceof KeyboardEvent) {
          event.preventDefault();
          event.stopPropagation();
          item.querySelector('summary')?.focus();
        } else if (event.target instanceof Node && item.contains(event.target)) continue;
        item.open = false;
      }
    }
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', dismiss, true);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', dismiss, true);
    };
  }, []);
  return (
    <div
      ref={box}
      className="thread-head-plugins"
      data-pier-header-density={density}
      onClick={(event) => {
        const target = event.target;
        if (!(target instanceof Element) || event.defaultPrevented) return;
        // Nested disclosures and native popovers stay inside the surface.
        if (target.closest('[popover], [popovertarget], [aria-expanded], summary')) return;
        if (target.closest('button, a[href]')) onSelect?.();
      }}
    >
      <PluginSlot name="session.header.actions" context={{ session, isEn }} />
    </div>
  );
}
