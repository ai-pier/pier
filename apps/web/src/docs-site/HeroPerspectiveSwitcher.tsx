import { useCallback, useEffect, useRef } from 'react';
import type { UiLocale } from '../i18n.tsx';
import { PERSPECTIVE_TABS, type LandingPerspective } from './build-ade-data.ts';

export function readPerspectiveFromUrl(): LandingPerspective {
  if (typeof window === 'undefined') return 'use';
  const raw = new URLSearchParams(window.location.search).get('view')?.trim().toLowerCase();
  return raw === 'build' ? 'build' : 'use';
}

export function syncPerspectiveToUrl(next: LandingPerspective): void {
  if (typeof window === 'undefined') return;
  try {
    const url = new URL(window.location.href);
    url.searchParams.set('view', next);
    window.history.replaceState(null, '', url);
  } catch {
    /* ignore history restrictions */
  }
}

export function HeroPerspectiveSwitcher({
  perspective,
  locale,
  isEn,
  onSelect,
}: {
  perspective: LandingPerspective;
  locale: UiLocale;
  isEn: boolean;
  onSelect: (next: LandingPerspective) => void;
}) {
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    const onPopState = () => onSelect(readPerspectiveFromUrl());
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [onSelect]);

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent, index: number) => {
      let nextIdx: number | null = null;
      if (event.key === 'ArrowRight') nextIdx = (index + 1) % PERSPECTIVE_TABS.length;
      else if (event.key === 'ArrowLeft')
        nextIdx = (index - 1 + PERSPECTIVE_TABS.length) % PERSPECTIVE_TABS.length;
      else if (event.key === 'Home') nextIdx = 0;
      else if (event.key === 'End') nextIdx = PERSPECTIVE_TABS.length - 1;
      if (nextIdx === null) return;
      event.preventDefault();
      const next = PERSPECTIVE_TABS[nextIdx].id;
      onSelect(next);
      syncPerspectiveToUrl(next);
      tabRefs.current[nextIdx]?.focus();
    },
    [onSelect],
  );

  return (
    <div className="hero-perspective-wrap">
      <div
        className="hero-perspective-switch"
        role="tablist"
        aria-label={isEn ? 'Homepage perspective' : '官网首页视角切换'}
        data-testid="hero-perspective-switch"
      >
        {PERSPECTIVE_TABS.map((tab, idx) => {
          const active = tab.id === perspective;
          return (
            <button
              key={tab.id}
              ref={(el) => {
                tabRefs.current[idx] = el;
              }}
              type="button"
              role="tab"
              id={`perspective-tab-${tab.id}`}
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              data-testid={`perspective-tab-${tab.id}`}
              className={'hero-perspective-tab' + (active ? ' is-active' : '')}
              onClick={() => {
                onSelect(tab.id);
                syncPerspectiveToUrl(tab.id);
              }}
              onKeyDown={(e) => handleKeyDown(e, idx)}
            >
              <span className="hero-perspective-tab-full">{tab.label[locale]}</span>
              <span className="hero-perspective-tab-short">{tab.shortLabel[locale]}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
