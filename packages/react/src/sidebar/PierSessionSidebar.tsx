import { useState, useMemo, useCallback, useRef } from 'react';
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
import { SessionRow, type RowContext } from './SessionRow.tsx';
import { SessionRenameDialog } from './SessionRenameDialog.tsx';
import { useSidebarData } from './useSidebarData.ts';
import { useSidebarModel } from './useSidebarModel.ts';
import { useRowMenu } from './RowMenu.tsx';
import type { PierSessionSidebarProps } from './types.ts';

type TreeContext = Omit<PierWebSlotContexts['sidebar.top'], 'mountSessionRow'>;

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
    showPluginOverlays = true,
  } = props;
  const isEn = locale === 'en';
  const host = usePluginRuntime(props.host);
  const data = useSidebarData(props, host);
  const {
    sessions,
    issues,
    loading,
    failure,
    attentionError,
    dismissals,
    dismiss: onDismissAttention,
    restore: onRestoreAttention,
  } = data;
  const model = useSidebarModel(props, data, host);
  const {
    triage,
    search,
    hasActiveFilter,
    groupMode,
    filtered,
    partition,
    partitioned,
    standaloneFiltered,
    groups,
    shown,
    setShown,
    hasMore,
    dismissedCount,
    dismissibleInAttention,
  } = model;
  const [renameId, setRenameId] = useState<string>();
  const target = renameId ? sessions.find((s) => s.id === renameId) : undefined;
  const menu = useRowMenu(isEn, theme);
  const rows: RowContext = {
    props,
    host: host?.getSnapshot().pluginIds.length ? host : undefined,
    menu,
    attention: partition.attention,
    attentionMode: triage === 'attention',
    dismissals,
    onDismissAttention,
    onRenameSession: allowRename ? (s) => setRenameId(s.id) : undefined,
  };
  function renderSessionItem(s: Session) {
    return <SessionRow key={s.id} options={{ session: s }} context={rows} />;
  }
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});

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
        {issues.map((issue) => (
          <p className="problem" key={issue.agent + ':' + issue.code}>
            {agentName(issue.agent)} · {issue.message}
          </p>
        ))}

        {attentionError && (
          <p role="alert" className="problem" data-testid="attention-error">
            {attentionError}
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
            {!partition.suppressStandalone && standaloneFiltered.length > 0 && (
              <section
                className="standalone-zone"
                aria-label={isEn ? 'Standalone sessions' : '独立会话'}
              >
                <div className="session-section-divider">
                  <span>{isEn ? 'Standalone Sessions' : '独立会话'}</span>
                  <small>{standaloneFiltered.length}</small>
                </div>
                <ul className="session-list">
                  {standaloneFiltered.slice(0, shown).map((s) => renderSessionItem(s))}
                </ul>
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
