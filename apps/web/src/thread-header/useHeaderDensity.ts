import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { isMobileNavViewport, MOBILE_NAV_QUERY } from '../mobile/useMobileNavStack.ts';

const bands = ['stacked', 'compact', 'medium', 'full'] as const;
const thresholds = [560, 720, 960];
export type HeaderDensity = (typeof bands)[number];

function subscribe(listener: () => void) {
  const query = window.matchMedia(MOBILE_NAV_QUERY);
  query.addEventListener('change', listener);
  return () => query.removeEventListener('change', listener);
}

export function useMobileViewport() {
  return useSyncExternalStore(subscribe, isMobileNavViewport, () => false);
}

export function headerDensity(width: number, previous?: HeaderDensity): HeaderDensity {
  const index = previous ? bands.indexOf(previous) : -1;
  const band = thresholds.findIndex((limit, i) => {
    const margin = index < 0 ? 0 : index > i ? -16 : 16;
    return width < limit + margin;
  });
  return band === -1 ? 'full' : bands[band];
}

export function useHeaderDensity() {
  const header = useRef<HTMLElement>(null);
  const mobile = useMobileViewport();
  const [density, setDensity] = useState<HeaderDensity>('stacked');
  useLayoutEffect(() => {
    const node = header.current;
    if (!node || mobile) return;
    let previous: HeaderDensity | undefined;
    const measure = (width: number) => {
      if (!width) return;
      const next = headerDensity(width, previous);
      if (next === previous) return;
      previous = next;
      setDensity(next);
    };
    measure(node.getBoundingClientRect().width);
    const observer = new ResizeObserver(([entry]) => measure(entry.borderBoxSize[0].inlineSize));
    observer.observe(node, { box: 'border-box' });
    return () => observer.disconnect();
  }, [mobile]);
  return { header, mobile, density: mobile ? ('stacked' as const) : density };
}
