import { memo, useState, useMemo, useCallback, useRef, useEffect } from 'react';
import { createPortal } from 'react-dom';
import {
  isSessionAttentionDismissed,
  isDismissibleAttention,
  normalizeSourceIssueSeverity,
  type Session,
} from '@ai-pier/core';
import type { SidebarSessionRowOptions } from '@ai-pier/core/plugin';
import { PierPluginSlot, usePluginRuntime } from '../PierPluginHost.tsx';
import { Icon } from './Icon.tsx';
import { SidebarTools } from './SidebarTools.tsx';
import { SidebarCommandMatches } from './SidebarCommandMatches.tsx';
import { SidebarLoadMoreButton } from './SidebarLoadMoreButton.tsx';
import { SidebarEmptyState } from './SidebarSkeleton.tsx';
import { SidebarSourceNotice } from './SidebarSourceNotice.tsx';
import {
  SessionRow,
  type RowContext,
  type RowMenuApi,
  type SessionRowProps,
} from './SessionRow.tsx';
import { SidebarTree, type SidebarTreeContext } from './SidebarTree.tsx';
import { SessionRenameDialog } from './SessionRenameDialog.tsx';
import { useSidebarData } from './useSidebarData.ts';
import { useSidebarModel } from './useSidebarModel.ts';
import { useSidebarResize } from './useSidebarResize.ts';
import { usePinnedSessions } from './usePinnedSessions.ts';
import { useRowMenu } from './RowMenu.tsx';
import type { CSSProperties } from 'react';
import type { PierSessionSidebarProps } from './types.ts';

const STANDALONE_COLLAPSED_KEY = 'ai-pier.sidebar.standalone-collapsed.v1';

function readStandaloneCollapsed(): boolean {
  try {
    return window.localStorage.getItem(STANDALONE_COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
}

function writeStandaloneCollapsed(collapsed: boolean) {
  try {
    if (collapsed) window.localStorage.setItem(STANDALONE_COLLAPSED_KEY, '1');
    else window.localStorage.removeItem(STANDALONE_COLLAPSED_KEY);
  } catch {
    /* Ignore restricted storage environments. */
  }
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

const ROW_PAGE_SIZE = 100;

// Stable per-row options identity: the catalog refetch preserves unchanged
// session references via react-query structural sharing, so a memoized host
// row only re-renders when its own session, muted, selection, or menu state changes.
const HostSessionRow = memo(function HostSessionRow({
  session,
  muted,
  selected,
  menuOpen,
  context,
}: {
  session: Session;
  muted?: boolean;
  selected: boolean;
  menuOpen: boolean;
  context: RowContext;
}) {
  const options = useMemo<SidebarSessionRowOptions>(
    () => ({ session, ...(muted ? { muted: true } : {}) }),
    [session, muted],
  );
  return <SessionRow options={options} context={context} selected={selected} menuOpen={menuOpen} />;
});

export function PierSessionSidebar(props: PierSessionSidebarProps) {
  const {
    locale = 'zh',
    theme,
    selectedSessionId: selected,
    beforeScroll,
    footerExtra,
    scrollContainerRef,
    allowRename = true,
    allowArchive = true,
    showPluginOverlays = true,
    resizable = false,
    widthStorageKey,
    defaultWidth,
    minWidth,
    maxWidth,
    minSiblingWidth,
  } = props;
  const isEn = locale === 'en';
  const resize = useSidebarResize({
    enabled: resizable,
    storageKey: widthStorageKey,
    defaultWidth,
    minWidth,
    maxWidth,
    minSiblingWidth,
  });
  const host = usePluginRuntime(props.host);
  const { providerLabels, renderSessionExtra, sessionMenuItems } = props;
  const data = useSidebarData(props, host);
  const {
    sessions,
    issues,
    loading,
    failure,
    notice,
    attentionError,
    archiveError,
    archivingIds,
    dismissals,
    dismiss: onDismissAttention,
    restore: onRestoreAttention,
    archive: onArchiveSession,
  } = data;
  const hasBlockingIssues = issues.some(
    (issue) => normalizeSourceIssueSeverity(issue.code, issue.severity) === 'error',
  );
  const { pinnedIds, pinnedSet, togglePin } = usePinnedSessions();
  const model = useSidebarModel(props, data, host, pinnedIds);
  const {
    triage,
    deferredSearch,
    setSearch,
    clearFilters,
    hasActiveFilter,
    groupMode,
    filtered,
    matchedCommands,
    partition,
    attentionSet,
    partitioned,
    standaloneActive,
    archivedItems,
    groups,
    shown,
    setShown,
    dismissedCount,
    dismissibleInAttention,
  } = model;
  const [renameId, setRenameId] = useState<string>();
  const target = renameId ? sessions.find((s) => s.id === renameId) : undefined;
  const menu = useRowMenu(isEn, theme);

  // Data-layer callbacks and web prop callbacks are recreated on parent
  // renders. Ref-backed dispatchers keep the latest target while preserving a
  // stable identity so memoized rows can skip unchanged sessions.
  const selectRef = useRef(props.onSelectSession);
  selectRef.current = props.onSelectSession;
  const handleSelectSession = useCallback((id: string) => selectRef.current(id), []);
  const prewarmRef = useRef(props.onPrewarmSession);
  prewarmRef.current = props.onPrewarmSession;
  const handlePrewarmSession = useCallback((id: string) => prewarmRef.current?.(id), []);
  const dismissRef = useRef(onDismissAttention);
  dismissRef.current = onDismissAttention;
  const handleDismissAttention = useCallback(
    (items: readonly Session[]) => dismissRef.current?.(items),
    [],
  );
  const handleDismissSingle = useCallback((s: Session) => dismissRef.current?.([s]), []);
  const archiveRef = useRef(onArchiveSession);
  archiveRef.current = onArchiveSession;
  const handleArchiveSession = useCallback(
    (s: Session, archived: boolean) => void archiveRef.current?.(s.id, archived),
    [],
  );
  const handleRenameSession = useCallback((s: Session) => setRenameId(s.id), []);
  const handleTogglePinSession = useCallback((s: Session) => togglePin(s.id), [togglePin]);

  const rowMenuApi = useMemo<RowMenuApi>(
    () => ({
      setOpenRowMenu: menu.setOpenRowMenu,
      openSessionMenuAt: menu.openSessionMenuAt,
    }),
    [menu.setOpenRowMenu, menu.openSessionMenuAt],
  );

  // SessionRow consumes only these props fields. High-frequency `selectedSessionId`
  // is passed per row as a boolean prop so selection switches only re-render 2 rows.
  const rowProps = useMemo<SessionRowProps>(() => {
    const { selectedSessionId: _selectedSessionId, ...rest } = props;
    return {
      ...rest,
      locale,
      providerLabels,
      onSelectSession: handleSelectSession,
      onPrewarmSession: props.onPrewarmSession ? handlePrewarmSession : undefined,
      renderSessionExtra,
      sessionMenuItems,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    locale,
    providerLabels,
    handleSelectSession,
    handlePrewarmSession,
    Boolean(props.onPrewarmSession),
    renderSessionExtra,
    sessionMenuItems,
  ]);

  const hostSnapshot = host?.getSnapshot();
  const rowHost = hostSnapshot?.pluginIds.length ? host : undefined;
  const rowHostVersion = rowHost
    ? (hostSnapshot?.pluginVersion ?? hostSnapshot?.version)
    : undefined;
  const canDismissAttention = Boolean(onDismissAttention);
  const canArchive = allowArchive && Boolean(onArchiveSession);
  const rows: RowContext = useMemo<RowContext>(
    () => ({
      props: rowProps,
      host: rowHost,
      menu: rowMenuApi,
      attention: attentionSet,
      attentionMode: triage === 'attention',
      dismissals,
      onDismissAttention: canDismissAttention ? handleDismissAttention : undefined,
      onRenameSession: allowRename ? handleRenameSession : undefined,
      onArchiveSession: canArchive ? handleArchiveSession : undefined,
      pinnedSessionIds: pinnedSet,
      onTogglePinSession: handleTogglePinSession,
      archivingIds,
    }),
    // rowHostVersion tracks explicit plugin invalidations/loads without changing on
    // selection-only host state publishes or SSE session activity patches.
    [
      rowProps,
      rowHost,
      rowHostVersion,
      rowMenuApi,
      attentionSet,
      triage,
      dismissals,
      canDismissAttention,
      canArchive,
      allowRename,
      handleDismissAttention,
      handleRenameSession,
      handleArchiveSession,
      pinnedSet,
      handleTogglePinSession,
      archivingIds,
    ],
  );
  const openMenuSessionId = menu.openRowMenu?.sessionId;
  function renderSessionItem(s: Session, muted = false) {
    return (
      <HostSessionRow
        key={s.id}
        session={s}
        muted={muted}
        selected={s.id === selected}
        menuOpen={openMenuSessionId === s.id}
        context={rows}
      />
    );
  }
  const hasSidebarBannerSlot = Boolean(host?.slots.some((slot) => slot.name === 'sidebar.banner'));
  const hasSidebarTopSlot = Boolean(host?.slots.some((slot) => slot.name === 'sidebar.top'));
  const bannerContext = useMemo(
    () => ({ isEn, locale, hasActiveFilter }),
    [isEn, locale, hasActiveFilter],
  );
  const dismissible = useMemo<ReadonlySet<string>>(() => {
    if (!hasSidebarTopSlot || !canDismissAttention) return EMPTY_STRING_SET;
    const set = new Set<string>();
    for (const s of filtered) {
      if (isDismissibleAttention(s) && !isSessionAttentionDismissed(s, dismissals)) {
        set.add(s.id);
      }
    }
    return set;
  }, [hasSidebarTopSlot, canDismissAttention, filtered, dismissals]);
  const grouped = groupMode !== 'none';
  const treeContext = useMemo<SidebarTreeContext>(
    () => ({
      sessions: filtered,
      selectedSessionId: selected,
      search: deferredSearch,
      triage,
      hasActiveFilter,
      clearFilters,
      isEn,
      grouped,
      dismissals,
      dismissible,
      dismiss: handleDismissSingle,
      pinnedSessionIds: pinnedIds,
    }),
    [
      filtered,
      selected,
      deferredSearch,
      triage,
      hasActiveFilter,
      clearFilters,
      isEn,
      grouped,
      dismissals,
      dismissible,
      handleDismissSingle,
      pinnedIds,
    ],
  );
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [standaloneCollapsed, setStandaloneCollapsed] = useState(readStandaloneCollapsed);
  const [standaloneFilterCollapsed, setStandaloneFilterCollapsed] = useState<boolean>();
  useEffect(() => {
    if (!hasActiveFilter) setStandaloneFilterCollapsed(undefined);
  }, [hasActiveFilter]);
  const standaloneFocused = partitioned && partition.standaloneFocused;
  const standaloneCollapsedEffective = standaloneFocused
    ? false
    : hasActiveFilter
      ? (standaloneFilterCollapsed ?? false)
      : standaloneCollapsed;
  function toggleStandalone() {
    if (hasActiveFilter) {
      setStandaloneFilterCollapsed((prev) => !(prev ?? false));
      return;
    }
    setStandaloneCollapsed((prev) => {
      const next = !prev;
      writeStandaloneCollapsed(next);
      return next;
    });
  }
  const hasSearchQuery = Boolean(deferredSearch.trim());
  const [archivedExpanded, setArchivedExpanded] = useState(false);
  const [archivedSearchExpanded, setArchivedSearchExpanded] = useState<boolean>();
  const [archivedShown, setArchivedShown] = useState(ROW_PAGE_SIZE);
  useEffect(() => {
    if (!hasSearchQuery) setArchivedSearchExpanded(undefined);
  }, [hasSearchQuery]);
  const archivedExpandedEffective = hasSearchQuery
    ? (archivedSearchExpanded ?? true)
    : archivedExpanded;
  function toggleArchived() {
    if (hasSearchQuery) {
      setArchivedSearchExpanded((prev) => !(prev ?? true));
      return;
    }
    setArchivedExpanded((prev) => !prev);
  }
  const hasMore = partitioned
    ? !partition.suppressStandalone &&
      !standaloneCollapsedEffective &&
      standaloneActive.length > shown
    : groupMode === 'none'
      ? Boolean(groups[0] && groups[0].items.length > shown)
      : groups.some((g) => !collapsedGroups[g.key] && g.items.length > shown);

  const scrollRef = useRef<HTMLDivElement>(null);
  const setScrollNode = useCallback(
    (node: HTMLDivElement | null) => {
      scrollRef.current = node;
      if (typeof scrollContainerRef === 'function') scrollContainerRef(node);
      else if (scrollContainerRef) scrollContainerRef.current = node;
    },
    [scrollContainerRef],
  );

  const sidebarStyle: CSSProperties | undefined =
    resize.shouldApplyWidth && resize.effectiveWidth !== undefined
      ? ({ '--pier-sidebar-width': `${resize.effectiveWidth}px` } as CSSProperties)
      : undefined;

  return (
    <aside
      ref={resize.asideRef}
      aria-label={isEn ? 'Session list' : '会话列表'}
      data-pier-ui=""
      data-pier-primitive="session-sidebar"
      data-pier-sidebar=""
      data-pier-theme={theme}
      data-resizing={resize.resizing ? 'true' : undefined}
      style={sidebarStyle}
      className={['pier-session-sidebar', resize.resizing && 'is-resizing', props.className]
        .filter(Boolean)
        .join(' ')}
    >
      {resize.active && (
        <div
          className="pier-sidebar-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label={
            isEn
              ? 'Resize session sidebar (double-click to reset)'
              : '拖拽调整会话栏宽度（双击复位）'
          }
          aria-valuemin={resize.minWidth}
          aria-valuemax={resize.maxWidth}
          aria-valuenow={resize.effectiveWidth}
          tabIndex={0}
          data-testid="sidebar-resizer"
          title={isEn ? 'Drag to resize · Double-click to reset' : '拖拽调整宽度 · 双击复位默认'}
          onPointerDown={resize.handlePointerDown}
          onPointerMove={resize.handlePointerMove}
          onPointerUp={resize.finishResize}
          onPointerCancel={resize.finishResize}
          onLostPointerCapture={resize.finishResize}
          onDoubleClick={resize.resetWidth}
          onKeyDown={resize.handleKeyDown}
        />
      )}
      <SidebarTools props={props} model={model} data={data} />
      {beforeScroll}
      <div className="side-scroll" ref={setScrollNode}>
        {failure && (
          <p role="alert" className="problem">
            {failure}
          </p>
        )}
        {notice && !failure && (
          <p role="status" className="sidebar-notice" data-testid="sidebar-notice">
            {notice}
          </p>
        )}
        <SidebarSourceNotice
          issues={issues}
          locale={locale}
          onOpenGuidance={props.onOpenSourceGuidance}
        />

        {attentionError && (
          <p role="alert" className="problem" data-testid="attention-error">
            {attentionError}
          </p>
        )}
        {archiveError && (
          <p role="alert" className="problem" data-testid="archive-error">
            {archiveError}
          </p>
        )}
        {triage === 'attention' && dismissibleInAttention.length > 0 && onDismissAttention && (
          <div className="triage-clear-bar" data-testid="attention-clear-bar">
            <span>
              {isEn
                ? `${dismissibleInAttention.length} recent failed`
                : `${dismissibleInAttention.length} 条近期失败记录`}
            </span>
            <button
              type="button"
              className="triage-clear-btn"
              data-testid="attention-clear-all"
              onClick={() => onDismissAttention(dismissibleInAttention)}
            >
              {isEn ? 'Clear all' : '全部清理'}
            </button>
          </div>
        )}

        {matchedCommands.length > 0 && (
          <SidebarCommandMatches
            commands={matchedCommands}
            locale={locale}
            onRun={(cmd) => {
              setSearch('');
              setShown(ROW_PAGE_SIZE);
              void cmd.run();
            }}
          />
        )}

        {hasSidebarBannerSlot && host && (
          <PierPluginSlot name="sidebar.banner" host={host} context={bannerContext} />
        )}

        {hasSidebarTopSlot && (
          <SidebarTree
            rows={rows}
            context={treeContext}
            selectedSessionId={selected}
            openMenuSessionId={openMenuSessionId}
          />
        )}

        {!filtered.length &&
          matchedCommands.length === 0 &&
          (!partitioned || (hasActiveFilter && !partition.suppressEmptyState)) && (
            <SidebarEmptyState
              locale={locale}
              loading={loading}
              hasSessions={sessions.length > 0}
              triage={triage}
              hasFailure={Boolean(failure || hasBlockingIssues)}
            />
          )}
        {partitioned ? (
          <>
            {!partition.suppressStandalone && standaloneActive.length > 0 && (
              <section
                className={'standalone-zone' + (standaloneFocused ? ' is-standalone-focused' : '')}
                data-standalone-focused={standaloneFocused ? 'true' : undefined}
                aria-label={isEn ? 'Standalone sessions' : '独立会话'}
              >
                {standaloneFocused ? (
                  !hasActiveFilter && (
                    <div className="session-section-divider">
                      <span>{isEn ? 'Standalone Sessions' : '独立会话'}</span>
                      <small>{standaloneActive.length}</small>
                    </div>
                  )
                ) : (
                  <button
                    type="button"
                    className="session-section-toggle"
                    data-testid="standalone-section-toggle"
                    aria-expanded={!standaloneCollapsedEffective}
                    onClick={toggleStandalone}
                  >
                    <span className="session-section-toggle-label">
                      <span>{isEn ? 'Standalone Sessions' : '独立会话'}</span>
                      <small className="session-group-count">{standaloneActive.length}</small>
                    </span>
                    <Icon
                      name={standaloneCollapsedEffective ? 'chevronRight' : 'chevronDown'}
                      size={12}
                    />
                  </button>
                )}
                {!standaloneCollapsedEffective && (
                  <ul className="session-list">
                    {standaloneActive.slice(0, shown).map((s) => renderSessionItem(s))}
                  </ul>
                )}
              </section>
            )}
          </>
        ) : groupMode === 'none' ? (
          groups[0] && (
            <ul className="session-list">
              {groups[0].items.slice(0, shown).map((s) => renderSessionItem(s))}
            </ul>
          )
        ) : (
          groups.map((group) => {
            const collapsed = !!collapsedGroups[group.key];
            return (
              <section className="session-group" key={group.key} aria-label={group.title}>
                <div className="session-group-head">
                  <h2 className="session-group-title" title={group.title}>
                    <span>{group.title}</span>
                    <span className="session-group-count">{group.items.length}</span>
                  </h2>
                  <button
                    type="button"
                    className="session-group-toggle"
                    aria-label={group.title}
                    aria-expanded={!collapsed}
                    onClick={() =>
                      setCollapsedGroups((prev) => ({
                        ...prev,
                        [group.key]: !prev[group.key],
                      }))
                    }
                  >
                    <Icon name={collapsed ? 'chevronRight' : 'chevronDown'} size={12} />
                  </button>
                </div>
                {!collapsed && (
                  <ul className="session-list">
                    {group.items.slice(0, shown).map((s) => renderSessionItem(s))}
                  </ul>
                )}
              </section>
            );
          })
        )}

        <SidebarLoadMoreButton
          scrollRootRef={scrollRef}
          hasMore={hasMore}
          loadedCount={shown}
          onLoadMore={() => setShown((n) => n + ROW_PAGE_SIZE)}
          label={isEn ? 'Show more sessions' : '显示更多会话'}
          testId="sidebar-show-more"
        />

        {archivedItems.length > 0 && (
          <section
            className="archived-zone"
            data-testid="archived-zone"
            aria-label={isEn ? 'Archived sessions' : '已归档'}
          >
            <button
              type="button"
              className="session-section-toggle archived-section-toggle"
              data-testid="archived-section-toggle"
              aria-expanded={archivedExpandedEffective}
              onClick={toggleArchived}
            >
              <span className="session-section-toggle-label">
                <Icon name="archive" size={12} />
                <span>{isEn ? 'Archived' : '已归档'}</span>
                <small className="session-group-count">{archivedItems.length}</small>
              </span>
              <Icon name={archivedExpandedEffective ? 'chevronDown' : 'chevronRight'} size={12} />
            </button>
            {archivedExpandedEffective && (
              <>
                <ul className="session-list">
                  {archivedItems.slice(0, archivedShown).map((s) => renderSessionItem(s, true))}
                </ul>
                <SidebarLoadMoreButton
                  scrollRootRef={scrollRef}
                  hasMore={archivedItems.length > archivedShown}
                  loadedCount={archivedShown}
                  onLoadMore={() => setArchivedShown((n) => n + ROW_PAGE_SIZE)}
                  label={isEn ? 'Show more archived sessions' : '显示更多归档会话'}
                  testId="archived-show-more"
                />
              </>
            )}
          </section>
        )}

        {triage === 'attention' && dismissedCount > 0 && onRestoreAttention && (
          <div className="triage-restored-foot" data-testid="attention-dismissed-foot">
            <span>
              {isEn
                ? `${dismissedCount} dismissed failed alert${dismissedCount > 1 ? 's' : ''}`
                : `已清理 ${dismissedCount} 条历史失败状态`}
            </span>
            <button
              type="button"
              className="pier-link-btn"
              data-testid="attention-restore-all"
              onClick={() => onRestoreAttention()}
            >
              {isEn ? 'Restore' : '恢复查看'}
            </button>
          </div>
        )}
      </div>

      {footerExtra && <div className="side-footer">{footerExtra}</div>}
      {menu.menu}
      {target &&
        createPortal(
          <SessionRenameDialog
            key={target.id}
            session={target}
            locale={locale}
            theme={theme}
            rename={data.rename}
            close={() => setRenameId(undefined)}
          />,
          document.body,
        )}
      {showPluginOverlays &&
        host?.slots.some((slot) => slot.name === 'overlay') &&
        createPortal(
          <div
            data-pier-ui=""
            data-pier-theme={theme}
            data-pier-sidebar=""
            style={{ display: 'contents' }}
          >
            <PierPluginSlot name="overlay" host={host} context={{}} />
          </div>,
          document.body,
        )}
    </aside>
  );
}
