import { useEffect, useState } from 'react';
import { elapsed } from './duration.ts';

export function LiveClock({ start, className }: { start: number; className?: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <span className={className}>{elapsed(Math.max(0, now - start), true)}</span>;
}
