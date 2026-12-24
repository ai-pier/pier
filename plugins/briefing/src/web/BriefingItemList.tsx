import { useMemo, useState } from 'react';
import { BriefingCard } from './BriefingCard.tsx';
import {
  pick,
  priorityMeta,
  type BriefingItem,
  type BriefingPriority,
  type ViewGroupMode,
} from './types.ts';

export interface BriefingItemListProps {
  items: readonly BriefingItem[];
  loading: boolean;
  loadError: string | null;
  snoozedCount: number;
  isEn: boolean;
  isMobile: boolean;
  busyItemId: string | null;
  onRefresh(): void;
  onReply(item: BriefingItem, text: string): Promise<void>;
  onOpenMobileReply(item: BriefingItem): void;
  onSnooze(item: BriefingItem, minutes: number): Promise<void>;
  onDismiss(item: BriefingItem): Promise<void>;
  onSelectSession(sessionId: string): void;
  onPreviewSession(sessionId: string): void;
}

const ACTIONABLE_PRIORITIES: readonly BriefingPriority[] = ['urgent', 'failed', 'review'];

export function BriefingItemList({
  items,
  loading,
  loadError,
  snoozedCount,
  isEn,
  isMobile,
  busyItemId,
  onReply,
  onOpenMobileReply,
  onSnooze,
  onDismiss,
  onSelectSession,
  onPreviewSession,
}: BriefingItemListProps) {
  const [viewMode, setViewMode] = useState<ViewGroupMode>('priority');
  const [showSnoozed, setShowSnoozed] = useState(false);
  const [digestExpanded, setDigestExpanded] = useState(false);

  const visibleItems = useMemo(
    () => items.filter((item) => (showSnoozed ? true : item.status === 'open')),
    [items, showSnoozed],
  );
  const actionableItems = useMemo(
    () => visibleItems.filter((item) => item.priority !== 'digest'),
    [visibleItems],
  );
  const digestItems = useMemo(
    () => visibleItems.filter((item) => item.priority === 'digest'),
    [visibleItems],
  );

  const groupedByGroup = useMemo(() => {
    const map = new Map<string, { label: string; items: BriefingItem[] }>();
    for (const item of actionableItems) {
      const key = item.groupId || '__standalone__';
      const label = item.groupTitle || pick(isEn, '独立会话', 'Standalone Sessions');
      const bucket = map.get(key) ?? { label, items: [] };
      bucket.items.push(item);
      map.set(key, bucket);
    }
    return [...map.entries()];
  }, [actionableItems, isEn]);

  const showToolbar = !loading && (actionableItems.length > 0 || snoozedCount > 0);

  const renderCard = (item: BriefingItem) => (
    <BriefingCard
      key={item.id}
      item={item}
      isEn={isEn}
      isMobile={isMobile}
      busy={busyItemId === item.id}
      onReply={onReply}
      onOpenMobileReply={onOpenMobileReply}
      onSnooze={onSnooze}
      onDismiss={onDismiss}
      onSelectSession={onSelectSession}
      onPreviewSession={onPreviewSession}
    />
  );

  return (
    <>
      {showToolbar && (
        <div className="pier-briefing-toolbar">
          <div
            className="pier-briefing-segmented"
            role="tablist"
            aria-label={pick(isEn, '分组视角', 'Group view')}
          >
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'priority'}
              className={`pier-briefing-seg-btn${viewMode === 'priority' ? ' is-active' : ''}`}
              data-testid="briefing-view-priority"
              onClick={() => setViewMode('priority')}
            >
              {pick(isEn, '按优先级', 'Priority')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'group'}
              className={`pier-briefing-seg-btn${viewMode === 'group' ? ' is-active' : ''}`}
              data-testid="briefing-view-group"
              onClick={() => setViewMode('group')}
            >
              {pick(isEn, '按事项', 'By Matter')}
            </button>
          </div>

          {snoozedCount > 0 && (
            <button
              type="button"
              className={`pier-briefing-btn is-sm${showSnoozed ? ' is-active-mode' : ' is-ghost'}`}
              data-testid="briefing-snoozed-toggle"
              aria-pressed={showSnoozed}
              onClick={() => setShowSnoozed((v) => !v)}
            >
              {pick(isEn, `已暂缓 (${snoozedCount})`, `Snoozed (${snoozedCount})`)}
            </button>
          )}
        </div>
      )}

      {loadError && (
        <div className="pier-briefing-error-banner" role="alert">
          <p>{loadError}</p>
        </div>
      )}

      {loading ? (
        <div className="pier-briefing-empty is-loading">
          <span>{pick(isEn, '正在加载待处理事项…', 'Loading pending items…')}</span>
        </div>
      ) : actionableItems.length === 0 ? (
        <div className="pier-briefing-empty" data-testid="briefing-empty-state">
          <div className="pier-briefing-empty-icon" aria-hidden="true">
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <circle cx="12" cy="12" r="9" />
              <path d="M8.5 12.5l2.3 2.3L15.8 9.8" />
            </svg>
          </div>
          <h2>{pick(isEn, '当前没有待处理事项', 'All caught up')}</h2>
          <p>
            {pick(
              isEn,
              '任意会话等待审批、需要回复或执行失败时，都会自动汇集到这里。',
              'Sessions waiting for approval, input, or recovery will appear here automatically.',
            )}
          </p>
        </div>
      ) : viewMode === 'priority' ? (
        <div className="pier-briefing-sections">
          {ACTIONABLE_PRIORITIES.map((priority) => {
            const bucket = actionableItems.filter((item) => item.priority === priority);
            if (bucket.length === 0) return null;
            const meta = priorityMeta(priority, isEn);
            return (
              <section
                key={priority}
                className="pier-briefing-section"
                data-testid={`briefing-section-${priority}`}
              >
                <header className="pier-briefing-section-head">
                  <span
                    className={`pier-briefing-section-dot is-${meta.tone}`}
                    aria-hidden="true"
                  />
                  <h2>{meta.label}</h2>
                  <span className="pier-briefing-section-count">{bucket.length}</span>
                </header>
                <div className="pier-briefing-card-list">{bucket.map(renderCard)}</div>
              </section>
            );
          })}
        </div>
      ) : (
        <div className="pier-briefing-sections">
          {groupedByGroup.map(([groupKey, bucket]) => (
            <section
              key={groupKey}
              className="pier-briefing-section"
              data-testid={`briefing-group-${groupKey}`}
            >
              <header className="pier-briefing-section-head">
                <h2>{bucket.label}</h2>
                <span className="pier-briefing-section-count">{bucket.items.length}</span>
              </header>
              <div className="pier-briefing-card-list">{bucket.items.map(renderCard)}</div>
            </section>
          ))}
        </div>
      )}

      {digestItems.length > 0 && (
        <section className="pier-briefing-digest-fold" data-testid="briefing-digest-fold">
          <button
            type="button"
            className="pier-briefing-fold-trigger"
            aria-expanded={digestExpanded}
            onClick={() => setDigestExpanded((v) => !v)}
          >
            <span>
              {pick(isEn, '进展简报', 'Progress Digest')} · {digestItems.length}
            </span>
            <span>{digestExpanded ? '▾' : '▸'}</span>
          </button>
          {digestExpanded && (
            <div className="pier-briefing-card-list">{digestItems.map(renderCard)}</div>
          )}
        </section>
      )}
    </>
  );
}
