import { memo, useState, useMemo, useCallback, useRef, useEffect } from 'react';
import { createPortal } from 'react-dom';
import {
  agentName,
  isSessionAttentionDismissed,
  isDismissibleAttention,
  type Session,
} from '@ai-pier/core';
import type { SidebarSessionRowOptions, PierWebSlotContexts } from '@ai-pier/core/plugin';
import { PierPluginSlot, usePluginRuntime } from '../PierPluginHost.tsx';
import { Icon } from './Icon.tsx';
import { SidebarTools } from './SidebarTools.tsx';
import { SessionRow, type RowContext, type RowMenuApi } from './SessionRow.tsx';
import { SessionRenameDialog } from './SessionRenameDialog.tsx';
import { useSidebarData } from './useSidebarData.ts';
import { useSidebarModel } from './useSidebarModel.ts';
import { useRowMenu } from './RowMenu.tsx';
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

type TreeContext = Omit<PierWebSlotContexts['sidebar.top'], 'mountSessionRow'>;

const ROW_PAGE_SIZE = 100;

// Stable per-row options identity: the catalog refetch preserves unchanged
// session references via react-query structural sharing, so a memoized host
// row only re-renders when its own session or muted flag actually changes.
const HostSessionRow = memo(function HostSessionRow({
  session,
  muted,
  context,
}: {
  session: Session;
  muted?: boolean;
  context: RowContext;
}) {
  const options = useMemo<SidebarSessionRowOptions>(
    () => ({ session, ...(muted ? { muted: true } : {}) }),
    [session, muted],
  );
  return <SessionRow options={options} context={context} />;
});

// A row update must not feed a new context back to the plugin that sent it.
function SidebarTree({ context, rows }: { context: TreeContext; rows: RowContext }) {
  const [pluginRows, setPluginRows] = useState<
    Array<{ key: number; container: HTMLElement; options: SidebarSessionRowOptions }>
  >([]);
  const nextPluginRowKey = useRef(1);
  const mountSessionRow = useCallback(
    (container: HTMLElement, initial: SidebarSessionRowOptions) => {
      const key = nextPluginRowKey.current++;
      setPluginRows((prev) => [...prev, { key, container, options: initial }]);
      return {
        update(next: SidebarSessionRowOptions) {
          setPluginRows((prev) =>
            prev.map((row) => (row.key === key ? { ...row, options: next } : row)),
          );
        },
        dispose() {
          setPluginRows((prev) => prev.filter((row) => row.key !== key));
        },
      };
    },
    [],
  );

  const slot = useMemo(
    () => (
      <PierPluginSlot
        host={rows.host}
        name="sidebar.top"
        context={{ ...context, mountSessionRow }}
      />
    ),
    [rows.host, context, mountSessionRow],
  );
  return (
    <>
      {slot}
      {pluginRows.map((row) => (
        <SessionRow key={row.key} container={row.container} options={row.options} context={rows} />
      ))}
    </>
  );
}

export function PierSessionSidebar(props: PierSessionSidebarProps) {
  const {
    locale = 'zh',
    theme,
    selectedSessionId: selected,
    footerExtra,
    allowRename = true,
    allowArchive = true,
    showPluginOverlays = true,
  } = props;
  const isEn = locale === 'en';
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
  const model = useSidebarModel(props, data, host);
  const {
    triage,
    search,
    hasActiveFilter,
    groupMode,
    filtered,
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
  const dismissRef = useRef(onDismissAttention);
  dismissRef.current = onDismissAttention;
  const handleDismissAttention = useCallback(
    (items: readonly Session[]) => dismissRef.current?.(items),
    [],
  );
  const archiveRef = useRef(onArchiveSession);
  archiveRef.current = onArchiveSession;
  const handleArchiveSession = useCallback(
    (s: Session, archived: boolean) => void archiveRef.current?.(s.id, archived),
    [],
  );
  const handleRenameSession = useCallback((s: Session) => setRenameId(s.id), []);

  const rowMenuApi = useMemo<RowMenuApi>(
    () => ({
      openRowMenu: menu.openRowMenu,
      setOpenRowMenu: menu.setOpenRowMenu,
      openSessionMenuAt: menu.openSessionMenuAt,
    }),
    [menu.openRowMenu, menu.setOpenRowMenu, menu.openSessionMenuAt],
  );

  // SessionRow consumes only these props fields. The spread keeps the full
  // props shape; explicit field deps avoid rebuilding on unrelated prop churn.
  const rowProps = useMemo<PierSessionSidebarProps>(
    () => ({
      ...props,
      locale,
      providerLabels,
      selectedSessionId: selected,
      onSelectSession: handleSelectSession,
      renderSessionExtra,
      sessionMenuItems,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [locale, providerLabels, selected, handleSelectSession, renderSessionExtra, sessionMenuItems],
  );

  const hostSnapshot = host?.getSnapshot();
  const rowHost = hostSnapshot?.pluginIds.length ? host : undefined;
  const hostVersion = hostSnapshot?.version;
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
      archivingIds,
    }),
    // hostVersion tracks explicit plugin host.invalidate() calls (plugin load,
    // Matters workspace refresh) without changing on SSE session activity patches.
    [
      rowProps,
      rowHost,
      hostVersion,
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
      archivingIds,
    ],
  );
  function renderSessionItem(s: Session, muted = false) {
    return <HostSessionRow key={s.id} session={s} muted={muted} context={rows} />;
  }
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [standaloneCollapsed, setStandaloneCollapsed] = useState(readStandaloneCollapsed);
  const [standaloneFilterCollapsed, setStandaloneFilterCollapsed] = useState<boolean>();
  useEffect(() => {
    if (!hasActiveFilter) setStandaloneFilterCollapsed(undefined);
  }, [hasActiveFilter]);
  const standaloneCollapsedEffective = hasActiveFilter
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
  const hasSearchQuery = Boolean(search.trim());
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

  return (
    <aside
      aria-label={isEn ? 'Session list' : '会话列表'}
      data-pier-ui=""
      data-pier-primitive="session-sidebar"
      data-pier-sidebar=""
      data-pier-theme={theme}
      className={['pier-session-sidebar', props.className].filter(Boolean).join(' ')}
    >
      <SidebarTools props={props} model={model} data={data} />
      <div className="side-scroll">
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
        {issues.length === 1 && (
          <p className="problem" key={`${issues[0].agent}:${issues[0].code}`}>
            {agentName(issues[0].agent)} · {issues[0].message}
          </p>
        )}
        {issues.length > 1 && (
          <details className="problem problem-group" data-testid="sidebar-issues-group">
            <summary className="problem-group-summary">
              <span>
                {isEn
                  ? `${issues.length} source issues (${[...new Set(issues.map((item) => agentName(item.agent)))].join(' · ')})`
                  : `${issues.length} 个来源异常（${[...new Set(issues.map((item) => agentName(item.agent)))].join(' · ')}）`}
              </span>
            </summary>
            <ul className="problem-group-list">
              {issues.map((issue, idx) => (
                <li key={`${issue.agent}:${issue.code}:${idx}`}>
                  <strong>{agentName(issue.agent)}</strong> · {issue.message}
                </li>
              ))}
            </ul>
          </details>
        )}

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

        {!filtered.length && (!partitioned || hasActiveFilter) && (
          <p role="status" className="empty">
            {loading
              ? isEn
                ? 'Loading sessions…'
                : '正在读取会话…'
              : sessions.length
                ? triage === 'attention'
                  ? isEn
                    ? 'No sessions need attention.'
                    : '暂无待介入会话。'
                  : triage === 'running'
                    ? isEn
                      ? 'No running sessions.'
                      : '暂无运行中会话。'
                    : isEn
                      ? 'No matching sessions.'
                      : '没有匹配的会话。'
                : failure || issues.length
                  ? isEn
                    ? 'No sessions available.'
                    : '当前没有可展示的会话。'
                  : isEn
                    ? 'No native sessions discovered yet.'
                    : '尚未发现原生会话。'}
          </p>
        )}

        {host?.slots.some((slot) => slot.name === 'sidebar.top') && (
          <SidebarTree
            rows={rows}
            context={{
              sessions: filtered,
              selectedSessionId: selected,
              search,
              triage,
              hasActiveFilter,
              isEn,
              grouped: groupMode !== 'none',
              dismissals,
              dismissible: new Set(
                filtered
                  .filter(
                    (s) =>
                      onDismissAttention &&
                      isDismissibleAttention(s) &&
                      !isSessionAttentionDismissed(s, dismissals),
                  )
                  .map((s) => s.id),
              ),
              dismiss: (s) => onDismissAttention?.([s]),
            }}
          />
        )}
        {partitioned ? (
          <>
            {!partition.suppressStandalone && standaloneActive.length > 0 && (
              <section
                className="standalone-zone"
                aria-label={isEn ? 'Standalone sessions' : '独立会话'}
              >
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

        {hasMore && (
          <button type="button" className="more" onClick={() => setShown(shown + 100)}>
            {isEn ? 'Show more sessions' : '显示更多会话'}
          </button>
        )}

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
                {archivedItems.length > archivedShown && (
                  <button
                    type="button"
                    className="more"
                    data-testid="archived-show-more"
                    onClick={() => setArchivedShown((n) => n + ROW_PAGE_SIZE)}
                  >
                    {isEn ? 'Show more archived sessions' : '显示更多归档会话'}
                  </button>
                )}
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
