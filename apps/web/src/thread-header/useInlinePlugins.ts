import { usePierPluginHost } from '@ai-pier/react';
import { useLayoutEffect, useState, type RefObject } from 'react';
import type { HeaderDensity } from './useHeaderDensity.ts';

const reported = new Set<string>();

// Retire this boundary once legacy header slots have migrated to declarative controls.
export function useInlinePlugins(
  header: RefObject<HTMLElement | null>,
  density: HeaderDensity,
  alert: boolean,
  enabled: boolean,
) {
  const host = usePierPluginHost(true);
  const slots = host?.slots.filter((slot) => slot.name === 'session.header.actions') ?? [];
  const wide = density === 'full' || density === 'medium';
  const group = JSON.stringify([density, alert, ...slots.map((slot) => slot.id)]);
  const [overflow, setOverflow] = useState<string>();
  const inline = enabled && wide && group !== overflow;

  useLayoutEffect(() => {
    if (process.env.NODE_ENV === 'development') {
      for (const slot of slots) {
        if (reported.has(slot.id)) continue;
        reported.add(slot.id);
        console.warn('Legacy session.header.actions slot', slot.id);
      }
    }
    // Re-evaluate only when the budget or registrations change. Moving the group
    // out of the row must not immediately free room and move it back again.
    if (overflow !== undefined && group !== overflow) setOverflow(undefined);
    if (!inline || !slots.length) return;
    const box = header.current?.querySelector<HTMLElement>('.thread-head-plugins');
    if (!box) return;
    const measure = () => {
      if (!box.clientWidth) return;
      const controls = box.querySelectorAll('button, summary, [role=button], a[href]');
      const visible = [...controls].filter(
        (item) =>
          !item.closest('nav, [popover]') && item.checkVisibility({ visibilityProperty: true }),
      );
      // Three native actions and an optional attention action share seven positions.
      if (visible.length > (alert ? 3 : 4) || box.scrollWidth > box.clientWidth + 1) {
        setOverflow(group);
      }
    };
    const resize = new ResizeObserver(measure);
    resize.observe(box);
    const content = new MutationObserver(measure);
    content.observe(box, { childList: true, subtree: true });
    return () => {
      resize.disconnect();
      content.disconnect();
    };
  }, [group, header, inline, overflow]);

  return inline;
}
