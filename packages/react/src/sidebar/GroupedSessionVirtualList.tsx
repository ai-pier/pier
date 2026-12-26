import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { Session } from '@ai-pier/core';
import { Icon } from './Icon.tsx';

export interface SidebarSessionGroup {
  key: string;
  title: string;
  items: readonly Session[];
}

export type GroupedVirtualRow =
  | {
      kind: 'group-header';
      key: string;
      groupKey: string;
      title: string;
      count: number;
      collapsed: boolean;
    }
  | {
      kind: 'session';
      key: string;
      groupKey: string;
      groupTitle: string;
      session: Session;
    };

const ESTIMATED_GROUP_HEADER_HEIGHT = 34;
const ESTIMATED_SESSION_ROW_HEIGHT = 64;
const DEFAULT_VIEWPORT_HEIGHT = 900;
const OVERSCAN_ROWS = 10;
const MAX_WINDOW_ROWS = 120;

/**
 * Project grouped sessions and collapsible headers into a single flat visible-row list
 * so grouped sidebars obey one unified virtualization window instead of mounting `G × 100` rows.
 */
export function buildGroupedFlatRows(
  groups: readonly SidebarSessionGroup[],
  collapsedGroups: Readonly<Record<string, boolean>>,
): GroupedVirtualRow[] {
  const rows: GroupedVirtualRow[] = [];
  for (const group of groups) {
    const collapsed = Boolean(collapsedGroups[group.key]);
    rows.push({
      kind: 'group-header',
      key: `group:${group.key}`,
      groupKey: group.key,
      title: group.title,
      count: group.items.length,
      collapsed,
    });
    if (!collapsed) {
      for (const session of group.items) {
        rows.push({
          kind: 'session',
          key: `session:${group.key}:${session.id}`,
          groupKey: group.key,
          groupTitle: group.title,
          session,
        });
      }
    }
  }
  return rows;
}

function buildRowOffsets(rows: readonly GroupedVirtualRow[]): {
  offsets: number[];
  totalHeight: number;
} {
  const offsets = new Array<number>(rows.length);
  let y = 0;
  for (let i = 0; i < rows.length; i += 1) {
    offsets[i] = y;
    y +=
      rows[i]!.kind === 'group-header'
        ? ESTIMATED_GROUP_HEADER_HEIGHT
        : ESTIMATED_SESSION_ROW_HEIGHT;
  }
  return { offsets, totalHeight: y };
}

function findFirstRowAtOffset(offsets: readonly number[], targetY: number): number {
  let lo = 0;
  let hi = offsets.length - 1;
  let ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid]! <= targetY) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

export function computeVirtualWindowRange(
  rows: readonly GroupedVirtualRow[],
  offsets: readonly number[],
  totalHeight: number,
  scrollTop: number,
  viewportHeight: number,
): {
  startIndex: number;
  endIndex: number;
  topSpacerPx: number;
  bottomSpacerPx: number;
} {
  const total = rows.length;
  if (total === 0) {
    return { startIndex: 0, endIndex: 0, topSpacerPx: 0, bottomSpacerPx: 0 };
  }
  const safeScrollTop = Math.max(0, scrollTop);
  const safeViewport = viewportHeight > 0 ? viewportHeight : DEFAULT_VIEWPORT_HEIGHT;
  const firstVisible = findFirstRowAtOffset(offsets, safeScrollTop);
  const lastVisible = findFirstRowAtOffset(offsets, safeScrollTop + safeViewport);

  const startIndex = Math.max(0, firstVisible - OVERSCAN_ROWS);
  const rawEnd = Math.min(total, lastVisible + 1 + OVERSCAN_ROWS);
  const endIndex = Math.min(rawEnd, startIndex + MAX_WINDOW_ROWS);

  const topSpacerPx = offsets[startIndex] ?? 0;
  const endOffset = endIndex < total ? (offsets[endIndex] ?? totalHeight) : totalHeight;
  const bottomSpacerPx = Math.max(0, totalHeight - endOffset);
  return { startIndex, endIndex, topSpacerPx, bottomSpacerPx };
}

export function GroupedSessionVirtualList({
  groups,
  collapsedGroups,
  onToggleGroup,
  scrollRef,
  selectedSessionId,
  renderSessionItem,
}: {
  groups: readonly SidebarSessionGroup[];
  collapsedGroups: Readonly<Record<string, boolean>>;
  onToggleGroup(groupKey: string): void;
  scrollRef: RefObject<HTMLDivElement | null>;
  selectedSessionId?: string;
  renderSessionItem(session: Session): ReactNode;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const flatRows = useMemo(
    () => buildGroupedFlatRows(groups, collapsedGroups),
    [groups, collapsedGroups],
  );
  const { offsets, totalHeight } = useMemo(() => buildRowOffsets(flatRows), [flatRows]);

  const [viewport, setViewport] = useState<{ scrollTop: number; height: number }>({
    scrollTop: 0,
    height: DEFAULT_VIEWPORT_HEIGHT,
  });

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    let rafId = 0;

    const measure = () => {
      rafId = 0;
      const containerTop = containerRef.current ? containerRef.current.offsetTop : 0;
      const nextScrollTop = Math.max(0, scroller.scrollTop - containerTop);
      const nextHeight = scroller.clientHeight || DEFAULT_VIEWPORT_HEIGHT;
      setViewport((prev) =>
        Math.abs(prev.scrollTop - nextScrollTop) < 8 && prev.height === nextHeight
          ? prev
          : { scrollTop: nextScrollTop, height: nextHeight },
      );
    };

    const scheduleMeasure = () => {
      if (rafId !== 0) return;
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        rafId = window.requestAnimationFrame(measure);
      } else {
        measure();
      }
    };

    measure();
    scroller.addEventListener('scroll', scheduleMeasure, { passive: true });
    const resizeObserver =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleMeasure) : undefined;
    resizeObserver?.observe(scroller);

    return () => {
      scroller.removeEventListener('scroll', scheduleMeasure);
      resizeObserver?.disconnect();
      if (rafId !== 0 && typeof window !== 'undefined') {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [scrollRef]);

  // Keep selected session discoverable on initial mount and whenever selection changes
  // or re-enters the visible row set (e.g. expanding a group or clearing a filter) (P2-4).
  const lastScrolledSelectionRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!selectedSessionId) {
      lastScrolledSelectionRef.current = undefined;
      return;
    }
    if (lastScrolledSelectionRef.current === selectedSessionId) return;
    const scroller = scrollRef.current;
    if (!scroller) return;
    const rowIndex = flatRows.findIndex(
      (row) => row.kind === 'session' && row.session.id === selectedSessionId,
    );
    if (rowIndex < 0) return;
    lastScrolledSelectionRef.current = selectedSessionId;
    const containerTop = containerRef.current ? containerRef.current.offsetTop : 0;
    const rowTop = containerTop + (offsets[rowIndex] ?? 0);
    const rowBottom = rowTop + ESTIMATED_SESSION_ROW_HEIGHT;
    const viewTop = scroller.scrollTop;
    const viewHeight = scroller.clientHeight || DEFAULT_VIEWPORT_HEIGHT;
    const viewBottom = viewTop + viewHeight;
    if (rowTop < viewTop || rowBottom > viewBottom) {
      const targetScrollTop = Math.max(0, rowTop - Math.floor(viewHeight / 3));
      scroller.scrollTop = targetScrollTop;
      const nextRelativeTop = Math.max(0, targetScrollTop - containerTop);
      setViewport((prev) =>
        Math.abs(prev.scrollTop - nextRelativeTop) < 8 && prev.height === viewHeight
          ? prev
          : { scrollTop: nextRelativeTop, height: viewHeight },
      );
    }
  }, [selectedSessionId, flatRows, offsets, scrollRef]);

  const { startIndex, endIndex, topSpacerPx, bottomSpacerPx } = useMemo(
    () =>
      computeVirtualWindowRange(
        flatRows,
        offsets,
        totalHeight,
        viewport.scrollTop,
        viewport.height,
      ),
    [flatRows, offsets, totalHeight, viewport.scrollTop, viewport.height],
  );

  // Segment the visible slice into per-group `<section className="session-group" aria-label=...>`
  // landmarks so ARIA region semantics, `.session-group` layout, and `<ul className="session-list">`
  // structure all stay intact while still mounting only the bounded visible slice.
  type VisibleGroupSegment = {
    groupKey: string;
    groupTitle: string;
    header?: Extract<GroupedVirtualRow, { kind: 'group-header' }>;
    sessions: Session[];
  };
  const visibleSegments: VisibleGroupSegment[] = [];

  for (let i = startIndex; i < endIndex; i += 1) {
    const row = flatRows[i]!;
    const lastSegment = visibleSegments[visibleSegments.length - 1];
    if (row.kind === 'group-header') {
      if (lastSegment && lastSegment.groupKey === row.groupKey) {
        lastSegment.header = row;
      } else {
        visibleSegments.push({
          groupKey: row.groupKey,
          groupTitle: row.title,
          header: row,
          sessions: [],
        });
      }
    } else if (lastSegment && lastSegment.groupKey === row.groupKey) {
      lastSegment.sessions.push(row.session);
    } else {
      visibleSegments.push({
        groupKey: row.groupKey,
        groupTitle: row.groupTitle,
        sessions: [row.session],
      });
    }
  }

  return (
    <div
      ref={containerRef}
      className="session-group-virtual-list"
      data-testid="grouped-virtual-list"
      data-total-rows={flatRows.length}
      data-mounted-rows={endIndex - startIndex}
      style={{ paddingTop: topSpacerPx, paddingBottom: bottomSpacerPx }}
    >
      {visibleSegments.map((segment) => (
        <section
          className="session-group"
          key={`group-section:${segment.groupKey}`}
          aria-label={segment.groupTitle}
          data-group-key={segment.groupKey}
        >
          {segment.header && (
            <div
              className="session-group-head"
              data-testid="session-group-head"
              data-group-key={segment.header.groupKey}
            >
              <h2 className="session-group-title" title={segment.header.title}>
                <span>{segment.header.title}</span>
                <span className="session-group-count">{segment.header.count}</span>
              </h2>
              <button
                type="button"
                className="session-group-toggle"
                aria-label={segment.header.title}
                aria-expanded={!segment.header.collapsed}
                onClick={() => onToggleGroup(segment.header!.groupKey)}
              >
                <Icon name={segment.header.collapsed ? 'chevronRight' : 'chevronDown'} size={12} />
              </button>
            </div>
          )}
          {segment.sessions.length > 0 && (
            <ul className="session-list" data-group-key={segment.groupKey}>
              {segment.sessions.map((session) => renderSessionItem(session))}
            </ul>
          )}
        </section>
      ))}
    </div>
  );
}
