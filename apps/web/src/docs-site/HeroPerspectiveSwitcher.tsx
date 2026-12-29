import { useCallback, useEffect, useRef, useState } from 'react';
import type { UiLocale } from '../i18n.tsx';
import { PERSPECTIVE_TABS, type LandingPerspective } from './build-ade-data.ts';
import { syncUrlSearchParam } from './docs-browser-utils.ts';

export function readPerspectiveFromUrl(): LandingPerspective {
  if (typeof window === 'undefined') return 'use';
  const raw = new URLSearchParams(window.location.search).get('view')?.trim().toLowerCase();
  return raw === 'build' ? 'build' : 'use';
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
  const [urlSyncError, setUrlSyncError] = useState<string | null>(null);

  useEffect(() => {
    const onPopState = () => {
      setUrlSyncError(null);
      onSelect(readPerspectiveFromUrl());
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [onSelect]);

  const commitSelection = useCallback(
    (next: LandingPerspective) => {
      onSelect(next);
      const syncResult = syncUrlSearchParam('view', next);
      setUrlSyncError(syncResult.ok ? null : syncResult.reason);
    },
    [onSelect],
  );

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
      commitSelection(next);
      tabRefs.current[nextIdx]?.focus();
    },
    [commitSelection],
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
              onClick={() => commitSelection(tab.id)}
              onKeyDown={(e) => handleKeyDown(e, idx)}
            >
              <span className="hero-perspective-tab-full">{tab.label[locale]}</span>
              <span className="hero-perspective-tab-short">{tab.shortLabel[locale]}</span>
            </button>
          );
        })}
      </div>
      {urlSyncError && (
        <p
          className="hero-perspective-sync-note"
          role="status"
          data-testid="perspective-url-sync-warning"
        >
          {isEn
            ? 'URL sync unavailable in this restricted context; switched in-page.'
            : '当前受限环境无法写入地址栏参数，已在页内完成视角切换。'}
        </p>
      )}
    </div>
  );
}
