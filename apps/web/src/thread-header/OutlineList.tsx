import { useCallback, useRef, useState } from 'react';
import { useLocale } from '../i18n.tsx';
import type { userPrompts } from '../Thread.tsx';

export type OutlineProps = {
  prompts: ReturnType<typeof userPrompts>;
  onJump(id: string): void;
};

const OUTLINE_VIRTUALIZE_THRESHOLD = 48;
const OUTLINE_ROW_HEIGHT_PX = 34;
const OUTLINE_OVERSCAN = 10;

export function OutlineList({ prompts, onJump }: OutlineProps) {
  const { isEn } = useLocale();
  const navRef = useRef<HTMLElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(420);

  const handleScroll = useCallback(() => {
    const el = navRef.current;
    if (!el) return;
    setScrollTop(el.scrollTop);
    if (el.clientHeight > 0 && el.clientHeight !== viewportHeight) {
      setViewportHeight(el.clientHeight);
    }
  }, [viewportHeight]);

  const virtualized = prompts.length > OUTLINE_VIRTUALIZE_THRESHOLD;
  const startIndex = virtualized
    ? Math.max(0, Math.floor(scrollTop / OUTLINE_ROW_HEIGHT_PX) - OUTLINE_OVERSCAN)
    : 0;
  const visibleCount = virtualized
    ? Math.ceil(viewportHeight / OUTLINE_ROW_HEIGHT_PX) + OUTLINE_OVERSCAN * 2
    : prompts.length;
  const endIndex = virtualized
    ? Math.min(prompts.length, startIndex + visibleCount)
    : prompts.length;
  const topSpacerPx = virtualized ? startIndex * OUTLINE_ROW_HEIGHT_PX : 0;
  const bottomSpacerPx = virtualized ? (prompts.length - endIndex) * OUTLINE_ROW_HEIGHT_PX : 0;
  const slice = virtualized ? prompts.slice(startIndex, endIndex) : prompts;

  return (
    <nav
      ref={navRef}
      className="thread-outline"
      aria-label={isEn ? 'Turn outline' : '对话目录'}
      data-virtualized={virtualized ? 'true' : undefined}
      onScroll={virtualized ? handleScroll : undefined}
    >
      {topSpacerPx > 0 && <div aria-hidden="true" style={{ height: topSpacerPx, flex: 'none' }} />}
      {slice.map((prompt, offset) => {
        const index = startIndex + offset;
        return (
          <button type="button" key={prompt.id} onClick={() => onJump(prompt.id)}>
            <small>{index + 1}</small>
            <span>{prompt.text}</span>
          </button>
        );
      })}
      {bottomSpacerPx > 0 && (
        <div aria-hidden="true" style={{ height: bottomSpacerPx, flex: 'none' }} />
      )}
    </nav>
  );
}
