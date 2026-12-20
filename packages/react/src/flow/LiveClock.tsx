import { useEffect, useState } from 'react';
import { elapsed } from './duration.ts';
import type { WaitLocale } from './waiting-presentation.ts';

export function LiveClock({
  start,
  className,
  locale,
}: {
  start: number;
  className?: string;
  locale?: WaitLocale;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <span className={className}>{elapsed(Math.max(0, now - start), true, locale)}</span>;
}
