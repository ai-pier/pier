import { useLayoutEffect, useRef, useState } from 'react';
import type { SidePaneFrameProps } from './PierSidePane.tsx';
import { SidePaneIcon } from './SidePaneIcon.tsx';

type SidePaneTabsProps = Pick<SidePaneFrameProps, 'tabs' | 'onSelectTab' | 'onCloseTab'> & {
  activeTabId: string;
  isEn: boolean;
};

export function SidePaneTabs({
  tabs,
  activeTabId,
  onSelectTab,
  onCloseTab,
  isEn,
}: SidePaneTabsProps) {
  const viewport = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const active = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });

  useLayoutEffect(() => {
    const strip = viewport.current!;
    const measure = () => {
      const left = strip.scrollLeft > 1;
      const right = strip.scrollWidth - strip.clientWidth - strip.scrollLeft > 1;
      setEdges((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
    };
    const reveal = () => {
      active.current?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
      measure();
    };
    reveal();
    // Resize either the pane or the labels without snapping back on manual scroll.
    const observer = new ResizeObserver(reveal);
    observer.observe(strip);
    observer.observe(track.current!);
    strip.addEventListener('scroll', measure);
    return () => {
      observer.disconnect();
      strip.removeEventListener('scroll', measure);
    };
  }, [activeTabId]);

  function scrollButton(direction: 'left' | 'right') {
    if (!edges[direction]) return null;
    const left = direction === 'left';
    const label = left
      ? isEn
        ? 'Scroll tabs left'
        : '向左滚动标签页'
      : isEn
        ? 'Scroll tabs right'
        : '向右滚动标签页';
    return (
      <button
        type="button"
        className="pier-sp-tab-scroll"
        data-testid={`side-pane-scroll-${direction}`}
        data-direction={direction}
        aria-label={label}
        title={label}
        onClick={() => {
          const strip = viewport.current!;
          strip.scrollBy({
            left: (left ? -1 : 1) * strip.clientWidth * 0.7,
            behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches
              ? 'instant'
              : 'smooth',
          });
        }}
      >
        <svg
          aria-hidden="true"
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d={left ? 'M15 18l-6-6 6-6' : 'M9 18l6-6-6-6'} />
        </svg>
      </button>
    );
  }

  return (
    <div className="pier-sp-tab-strip">
      {scrollButton('left')}
      <div
        ref={viewport}
        className="pier-sp-tabs"
        role="tablist"
        aria-label={isEn ? 'Workbench tabs' : '工作台标签页'}
      >
        <div ref={track} className="pier-sp-tab-track">
          {tabs.map((tab) => {
            const isActive = tab.id === activeTabId;
            const closable = tab.closable !== false && !!onCloseTab;
            return (
              <div
                key={tab.id}
                ref={isActive ? active : undefined}
                className={'pier-sp-tab' + (isActive ? ' is-active' : '')}
                data-testid="side-pane-tab"
                data-tab-id={tab.id}
                data-active={isActive ? 'true' : undefined}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  className="pier-sp-tab-trigger"
                  title={tab.subtitle ?? tab.title}
                  onClick={() => onSelectTab?.(tab.id)}
                >
                  <SidePaneIcon icon={tab.icon} />
                  <span className="pier-sp-tab-title">{tab.title}</span>
                </button>
                {closable && (
                  <button
                    type="button"
                    className="pier-sp-tab-close"
                    aria-label={isEn ? `Close ${tab.title}` : `关闭 ${tab.title}`}
                    title={isEn ? `Close ${tab.title}` : `关闭 ${tab.title}`}
                    data-testid="side-pane-tab-close"
                    onClick={(event) => {
                      event.stopPropagation();
                      onCloseTab(tab.id);
                    }}
                  >
                    <svg
                      aria-hidden="true"
                      width="12"
                      height="12"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M18 6 6 18M6 6l12 12" />
                    </svg>
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>
      {scrollButton('right')}
    </div>
  );
}
