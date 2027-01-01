import { useCallback, useMemo, useRef, useState } from 'react';
import type { SessionPromptEntry } from '@ai-pier/core';
import { Icon } from '../Icon.tsx';
import { useLocale } from '../i18n.tsx';
import { formatPromptTimestamp } from './formatPromptTime.ts';

export interface PromptJumpTarget {
  id: string;
  turnId?: string;
}

export interface PromptNavigatorListProps {
  prompts: readonly SessionPromptEntry[];
  humanCount: number;
  syntheticCount: number;
  loading?: boolean;
  loadedMessageIds: ReadonlySet<string>;
  activePromptId?: string;
  compact?: boolean;
  onJump(target: PromptJumpTarget): void;
}

const VIRTUALIZE_THRESHOLD = 48;
const ROW_HEIGHT_PX = 76;
const OVERSCAN = 8;

export function PromptNavigatorList({
  prompts,
  humanCount,
  syntheticCount,
  loading = false,
  loadedMessageIds,
  activePromptId,
  compact = false,
  onJump,
}: PromptNavigatorListProps) {
  const { isEn } = useLocale();
  const [query, setQuery] = useState('');
  // Default to human-only whenever the session has at least one human prompt.
  const [humanOnlyPreference, setHumanOnlyPreference] = useState<boolean | null>(null);
  const [imagesOnly, setImagesOnly] = useState(false);
  const [sortOrder, setSortOrder] = useState<'newest' | 'oldest'>('newest');
  const navRef = useRef<HTMLElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(440);

  const effectiveHumanOnly = humanOnlyPreference ?? humanCount > 0;
  const imagePromptCount = useMemo(
    () => prompts.filter((p) => p.imageCount > 0 && (!effectiveHumanOnly || !p.isSynthetic)).length,
    [prompts, effectiveHumanOnly],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const exactSeq = /^#(\d+)$/.exec(q)?.[1];
    const list = prompts.filter((item) => {
      if (effectiveHumanOnly && item.isSynthetic) return false;
      if (imagesOnly && item.imageCount <= 0) return false;
      if (!q) return true;
      if (exactSeq) return String(item.seq) === exactSeq;
      return item.preview.toLowerCase().includes(q) || `#${item.seq}`.includes(q);
    });
    return sortOrder === 'newest' ? [...list].reverse() : list;
  }, [prompts, effectiveHumanOnly, imagesOnly, query, sortOrder]);

  const handleScroll = useCallback(() => {
    const el = navRef.current;
    if (!el) return;
    setScrollTop(el.scrollTop);
    if (el.clientHeight > 0 && el.clientHeight !== viewportHeight) {
      setViewportHeight(el.clientHeight);
    }
  }, [viewportHeight]);

  const virtualized = filtered.length > VIRTUALIZE_THRESHOLD;
  const startIndex = virtualized
    ? Math.max(0, Math.floor(scrollTop / ROW_HEIGHT_PX) - OVERSCAN)
    : 0;
  const visibleCount = virtualized
    ? Math.ceil(viewportHeight / ROW_HEIGHT_PX) + OVERSCAN * 2
    : filtered.length;
  const endIndex = virtualized
    ? Math.min(filtered.length, startIndex + visibleCount)
    : filtered.length;
  const topSpacerPx = virtualized ? startIndex * ROW_HEIGHT_PX : 0;
  const bottomSpacerPx = virtualized ? (filtered.length - endIndex) * ROW_HEIGHT_PX : 0;
  const slice = virtualized ? filtered.slice(startIndex, endIndex) : filtered;

  return (
    <div className="cnav-prompts-panel" data-compact={compact || undefined}>
      <div className="cnav-toolbar">
        <div className="cnav-search-box">
          <Icon name="search" size={14} />
          <input
            type="search"
            className="cnav-search-input"
            data-testid="navigator-prompt-search"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setScrollTop(0);
              if (navRef.current) navRef.current.scrollTop = 0;
            }}
            placeholder={
              isEn
                ? `Search ${prompts.length} prompts...`
                : `搜索本会话历史提问（共 ${effectiveHumanOnly ? humanCount : prompts.length} 条）...`
            }
            aria-label={isEn ? 'Search prompts' : '搜索提问'}
          />
          {query && (
            <button
              type="button"
              className="cnav-search-clear"
              aria-label={isEn ? 'Clear search' : '清空搜索'}
              onClick={() => setQuery('')}
            >
              ×
            </button>
          )}
        </div>
        {compact && syntheticCount > 0 && (
          <button
            type="button"
            className="cnav-filter-toggle"
            data-testid="navigator-human-only-toggle"
            data-active={effectiveHumanOnly || undefined}
            aria-pressed={effectiveHumanOnly}
            onClick={() => setHumanOnlyPreference(!effectiveHumanOnly)}
          >
            {isEn ? 'Mine' : '仅我发的'}
            {effectiveHumanOnly ? ' ✓' : ''}
          </button>
        )}
      </div>

      {!compact ? (
        <div className="cnav-filter-bar">
          <button
            type="button"
            className="cnav-chip"
            data-testid="navigator-filter-human"
            data-active={effectiveHumanOnly && !imagesOnly ? 'true' : undefined}
            onClick={() => {
              setHumanOnlyPreference(true);
              setImagesOnly(false);
            }}
          >
            {isEn ? `Mine (${humanCount})` : `仅我发的 (${humanCount})`}
          </button>
          {syntheticCount > 0 && (
            <button
              type="button"
              className="cnav-chip"
              data-testid="navigator-filter-all"
              data-active={!effectiveHumanOnly && !imagesOnly ? 'true' : undefined}
              onClick={() => {
                setHumanOnlyPreference(false);
                setImagesOnly(false);
              }}
            >
              {isEn ? `All (${prompts.length})` : `含系统注入 (${prompts.length})`}
            </button>
          )}
          {imagePromptCount > 0 && (
            <button
              type="button"
              className="cnav-chip"
              data-testid="navigator-filter-images"
              data-active={imagesOnly ? 'true' : undefined}
              onClick={() => setImagesOnly((prev) => !prev)}
            >
              {isEn ? `Images (${imagePromptCount})` : `含图 (${imagePromptCount})`}
            </button>
          )}
          <button
            type="button"
            className="cnav-sort-btn"
            data-testid="navigator-sort-toggle"
            onClick={() => setSortOrder((s) => (s === 'newest' ? 'oldest' : 'newest'))}
          >
            {sortOrder === 'newest' ? (isEn ? 'Newest ↓' : '最新 ↓') : isEn ? 'Oldest ↑' : '最早 ↑'}
          </button>
        </div>
      ) : (
        <div className="cnav-submeta">
          <span className="cnav-submeta-hint">
            {syntheticCount > 0 && effectiveHumanOnly
              ? isEn
                ? `Filtered ${syntheticCount} system events · Click to jump across pages`
                : `已过滤 ${syntheticCount} 条系统事件 · 点击跨分页精准定位`
              : isEn
                ? 'Click any prompt to jump across pages'
                : '点击任意提问跨分页精准定位'}
          </span>
          <button
            type="button"
            className="cnav-sort-btn"
            data-testid="navigator-sort-toggle"
            onClick={() => setSortOrder((s) => (s === 'newest' ? 'oldest' : 'newest'))}
          >
            {sortOrder === 'newest' ? (isEn ? 'Newest ↓' : '最新 ↓') : isEn ? 'Oldest ↑' : '最早 ↑'}
          </button>
        </div>
      )}

      <nav
        ref={navRef}
        className="thread-outline cnav-prompt-list"
        data-testid="navigator-prompt-list"
        aria-label={isEn ? 'Turn outline' : '对话目录'}
        data-virtualized={virtualized ? 'true' : undefined}
        onScroll={virtualized ? handleScroll : undefined}
      >
        {loading && !prompts.length ? (
          <p className="cnav-empty">{isEn ? 'Loading prompts...' : '正在加载全部提问...'}</p>
        ) : !filtered.length ? (
          <p className="cnav-empty">
            {query.trim()
              ? isEn
                ? 'No matching prompts.'
                : '未找到匹配的提问。'
              : isEn
                ? 'No prompts in this session.'
                : '当前筛选下暂无提问。'}
          </p>
        ) : (
          <>
            {topSpacerPx > 0 && (
              <div aria-hidden="true" style={{ height: topSpacerPx, flex: 'none' }} />
            )}
            {slice.map((prompt) => {
              const isLoaded = loadedMessageIds.has(prompt.id);
              const isActive = activePromptId === prompt.id;
              const timeLabel = formatPromptTimestamp(prompt.at, isEn);
              return (
                <button
                  type="button"
                  key={prompt.id}
                  className="cnav-prompt-card"
                  data-prompt-id={prompt.id}
                  data-prompt-seq={prompt.seq}
                  data-active={isActive || undefined}
                  data-cross-page={!isLoaded || undefined}
                  data-synthetic={prompt.isSynthetic || undefined}
                  onClick={() => onJump({ id: prompt.id, turnId: prompt.turnId })}
                >
                  <div className="cnav-prompt-head">
                    <small className="cnav-prompt-seq">
                      #{prompt.seq}
                      {isActive && (
                        <em className="cnav-prompt-flag cnav-flag-active">
                          {isEn ? ' · Current' : ' · 当前位置'}
                        </em>
                      )}
                      {!isActive && !isLoaded && (
                        <em className="cnav-prompt-flag cnav-flag-history">
                          {isEn ? ' · Earlier page' : ' · 历史分页'}
                        </em>
                      )}
                    </small>
                    {timeLabel && <time className="cnav-prompt-time">{timeLabel}</time>}
                  </div>
                  <span className="cnav-prompt-preview">{prompt.preview}</span>
                  {(prompt.imageCount > 0 || prompt.isSynthetic) && (
                    <div className="cnav-prompt-tags">
                      {prompt.imageCount > 0 && (
                        <b className="cnav-tag cnav-tag-img">
                          {isEn ? `Img×${prompt.imageCount}` : `图×${prompt.imageCount}`}
                        </b>
                      )}
                      {prompt.isSynthetic && (
                        <b className="cnav-tag cnav-tag-sys">{isEn ? 'System' : '系统事件'}</b>
                      )}
                    </div>
                  )}
                </button>
              );
            })}
            {bottomSpacerPx > 0 && (
              <div aria-hidden="true" style={{ height: bottomSpacerPx, flex: 'none' }} />
            )}
          </>
        )}
      </nav>
    </div>
  );
}
