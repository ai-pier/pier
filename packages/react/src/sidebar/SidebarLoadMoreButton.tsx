import { useEffect, useRef, useState, type RefObject } from 'react';

const MOBILE_QUERY = '(max-width: 760px)';
const AUTO_LOAD_COOLDOWN_MS = 280;

export interface SidebarLoadMoreButtonProps {
  scrollRootRef: RefObject<HTMLElement | null>;
  hasMore: boolean;
  loadedCount: number;
  onLoadMore(): void;
  label: string;
  testId?: string;
}

function readIsMobile(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.(MOBILE_QUERY).matches === true;
}

/**
 * Accessible "Show more" control that gently auto-loads the next page when the
 * user scrolls near the bottom on mobile viewports, while keeping the button as
 * an accessible fallback and preventing runaway cascading loads.
 */
export function SidebarLoadMoreButton({
  scrollRootRef,
  hasMore,
  loadedCount,
  onLoadMore,
  label,
  testId,
}: SidebarLoadMoreButtonProps) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const onLoadMoreRef = useRef(onLoadMore);
  onLoadMoreRef.current = onLoadMore;
  const lastTriggerAtRef = useRef(0);
  const [isMobile, setIsMobile] = useState(readIsMobile);

  useEffect(() => {
    const query = window.matchMedia?.(MOBILE_QUERY);
    if (!query) return;
    const sync = () => setIsMobile(query.matches);
    sync();
    query.addEventListener('change', sync);
    return () => query.removeEventListener('change', sync);
  }, []);

  useEffect(() => {
    if (!hasMore || !isMobile || typeof IntersectionObserver === 'undefined') return;
    const target = buttonRef.current;
    const root = scrollRootRef.current;
    if (!target || !root) return;

    let fired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const triggerOnce = () => {
      if (fired || root.clientHeight <= 0 || root.scrollTop <= 0) return;
      const now = Date.now();
      const wait = AUTO_LOAD_COOLDOWN_MS - (now - lastTriggerAtRef.current);
      if (wait > 0) {
        if (timer === undefined) {
          timer = setTimeout(() => {
            timer = undefined;
            if (fired || root.clientHeight <= 0 || root.scrollTop <= 0) return;
            const rect = target.getBoundingClientRect();
            const rootRect = root.getBoundingClientRect();
            if (rect.top <= rootRect.bottom + 120) {
              fired = true;
              lastTriggerAtRef.current = Date.now();
              onLoadMoreRef.current();
            }
          }, wait);
        }
        return;
      }
      fired = true;
      lastTriggerAtRef.current = now;
      onLoadMoreRef.current();
    };

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          triggerOnce();
        }
      },
      { root, rootMargin: '0px 0px 120px 0px', threshold: 0 },
    );
    observer.observe(target);
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      observer.disconnect();
    };
  }, [hasMore, isMobile, loadedCount, scrollRootRef]);

  if (!hasMore) return null;

  return (
    <button
      ref={buttonRef}
      type="button"
      className="more"
      data-testid={testId}
      onClick={onLoadMore}
    >
      {label}
    </button>
  );
}
