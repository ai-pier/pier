import { useState } from 'react';
import type { Session } from '@ai-pier/core';
import type { Matter } from '../model.ts';
import { Icon } from './Icon.tsx';
import { MatterSessionsLoading } from './MatterSessionsLoading.tsx';
import {
  collectActiveSubtreeIds,
  isIdleArchivableSession,
  type MatterModel,
  getMatterAncestors,
  computeSubtreeStats,
} from './sidebar-model.ts';
import { readStorageMap, writeStorageMap } from './sidebar-scope.ts';
import type { SidebarProps } from './SidebarTree.tsx';
import type { createSessionRows } from './SidebarSessions.tsx';
const SUB_EXPANDED_STORAGE_KEY = 'pier.matters.sidebar.subExpanded.v1';
const HISTORY_EXPANDED_STORAGE_KEY = 'pier.matters.sidebar.historyExpanded.v1';

export function useFocusedMatter(
  {
    isEn,
    dismissals,
    open,
    createSession,
    scope: { setScope },
    actions: { bulkSetSessionWorkState },
  }: SidebarProps,
  matterModel: MatterModel,
  filteredById: ReadonlyMap<string, Session>,
  effectiveScope: string,
  buildMatterSessionLists: ReturnType<typeof createSessionRows>['buildMatterSessionLists'],
  catalogLoading = false,
) {
  const [subExpanded, setSubExpanded] = useState<Record<string, boolean>>(() =>
    readStorageMap(SUB_EXPANDED_STORAGE_KEY),
  );
  const [historyExpanded, setHistoryExpanded] = useState<Record<string, boolean>>(() =>
    readStorageMap(HISTORY_EXPANDED_STORAGE_KEY),
  );
  const [archiveToast, setArchiveToast] = useState<{
    matterId: string;
    sessionIds: string[];
  } | null>(null);
  const [archivingIdle, setArchivingIdle] = useState(false);
  function toggleSubMatter(matterId: string, currentlyExpanded: boolean) {
    setSubExpanded((prev) => {
      const next = { ...prev, [matterId]: !currentlyExpanded };
      writeStorageMap(SUB_EXPANDED_STORAGE_KEY, next);
      return next;
    });
  }

  function toggleHistory(matterId: string) {
    setHistoryExpanded((prev) => {
      const next = { ...prev, [matterId]: !prev[matterId] };
      writeStorageMap(HISTORY_EXPANDED_STORAGE_KEY, next);
      return next;
    });
  }

  // Render Focused Matter Workspace (Root or Drilled Sub-Matter)
  function renderFocusedMatter(matter: Matter) {
    const ancestors = getMatterAncestors(matterModel, matter.id);
    const parentAncestors = ancestors.slice(0, -1);
    const direct = buildMatterSessionLists(matter.id);
    const childMatters = matterModel.childrenByParent.get(matter.id) ?? [];
    const hasSubtreeBindings = (rootId: string): boolean => {
      for (const mid of collectActiveSubtreeIds(matterModel, rootId)) {
        if ((matterModel.bindingsByMatter.get(mid)?.length ?? 0) > 0) return true;
      }
      return false;
    };
    const focusedSubtreeHasBindings = catalogLoading && hasSubtreeBindings(matter.id);
    const histOpen = !!historyExpanded[matter.id];
    const memCount = matterModel.memoryCounts[matter.id] ?? 0;
    const nowMs = Date.now();
    const idleArchivableIds = (matterModel.bindingsByMatter.get(matter.id) ?? [])
      .filter((b) => {
        const s = filteredById.get(b.sessionId);
        if (!s) return false;
        const del = matterModel.delegationByChild.get(b.sessionId);
        return isIdleArchivableSession(
          s,
          b,
          del,
          matterModel.needsHumanSessionIds,
          dismissals,
          nowMs,
        );
      })
      .map((b) => b.sessionId);

    async function handleArchiveIdle() {
      if (archivingIdle || !idleArchivableIds.length) return;
      setArchivingIdle(true);
      const ids = [...idleArchivableIds];
      try {
        const ok = await bulkSetSessionWorkState(ids, 'archived');
        if (ok) {
          setArchiveToast({ matterId: matter.id, sessionIds: ids });
        }
      } finally {
        setArchivingIdle(false);
      }
    }

    async function handleUndoArchiveIdle() {
      if (!archiveToast?.sessionIds.length || archivingIdle) return;
      setArchivingIdle(true);
      const ids = [...archiveToast.sessionIds];
      try {
        const ok = await bulkSetSessionWorkState(ids, 'active');
        if (ok) setArchiveToast(null);
      } finally {
        setArchivingIdle(false);
      }
    }

    return (
      <div className="matter-focus-body" data-testid="matter-node" data-matter-id={matter.id}>
        {parentAncestors.length > 0 && (
          <nav
            className="matter-focus-crumbs"
            data-testid="matter-breadcrumb"
            aria-label={isEn ? 'Matter breadcrumb' : '事项层级'}
          >
            {parentAncestors.map((anc) => (
              <span key={anc.id} className="matter-crumb-item">
                <button
                  type="button"
                  className="matter-crumb-btn"
                  onClick={() =>
                    setScope(effectiveScope, anc.id === effectiveScope ? '' : anc.id, {
                      autoSelect: true,
                    })
                  }
                >
                  {anc.title}
                </button>
                <span className="matter-crumb-sep" aria-hidden="true">
                  /
                </span>
              </span>
            ))}
          </nav>
        )}
        <div className="matter-focus-head" data-testid="matter-focus-head">
          <button
            type="button"
            className="matter-focus-title matter-node-title"
            title={matter.summary || matter.title}
            onClick={() => open(matter.id)}
          >
            <Icon name="folder" size={13} />
            <span className="matter-focus-name">{matter.title}</span>
            {memCount > 0 && (
              <span className="matter-focus-mem">
                {isEn ? `· ${memCount} mem` : `· 记忆 ${memCount}`}
              </span>
            )}
          </button>
          <div className="matter-focus-actions">
            {idleArchivableIds.length > 0 && (
              <button
                type="button"
                className="matter-focus-btn matter-archive-idle-btn"
                data-testid="matter-archive-idle-btn"
                disabled={archivingIdle}
                title={
                  isEn
                    ? `Archive ${idleArchivableIds.length} idle sessions (>24h inactive, excluding leads/live)`
                    : `一键归档 ${idleArchivableIds.length} 条闲置旧会话（>24小时未更新，保留主控与活跃会话）`
                }
                aria-label={
                  isEn
                    ? `Archive ${idleArchivableIds.length} idle sessions`
                    : `一键归档 ${idleArchivableIds.length} 条闲置旧会话`
                }
                onClick={() => void handleArchiveIdle()}
              >
                <Icon name="archive" size={12} />
                <span>
                  {isEn ? `Clean ${idleArchivableIds.length}` : `清理 ${idleArchivableIds.length}`}
                </span>
              </button>
            )}
            <button
              type="button"
              className="matter-focus-btn"
              title={isEn ? 'Matter workbench & memory' : '打开事项详情与共享记忆'}
              aria-label={isEn ? 'Open matter workbench' : '打开事项工作台'}
              onClick={() => open(matter.id)}
            >
              <Icon name="sliders" size={12} />
            </button>
            <button
              type="button"
              className="matter-focus-btn matter-node-add"
              data-testid="matter-focus-add"
              title={isEn ? 'New coordinator session in matter' : '在当前事项新建主控会话'}
              aria-label={isEn ? 'New coordinator session' : '在当前事项新建主控会话'}
              onClick={() => createSession(matter.id, 'coordinator')}
            >
              <Icon name="plus" size={12} />
              <span>{isEn ? 'New' : '会话'}</span>
            </button>
          </div>
        </div>

        {archiveToast && archiveToast.matterId === matter.id && (
          <div className="matter-archive-toast" role="status" data-testid="matter-archive-toast">
            <span>
              {isEn
                ? `Archived ${archiveToast.sessionIds.length} idle session${archiveToast.sessionIds.length > 1 ? 's' : ''}. Restore anytime in Completed & History.`
                : `已归档 ${archiveToast.sessionIds.length} 条闲置会话，可随时在「已完成与历史」还原`}
            </span>
            <div className="matter-archive-toast-ops">
              <button
                type="button"
                className="matter-archive-toast-undo"
                data-testid="matter-archive-undo-btn"
                disabled={archivingIdle}
                onClick={() => void handleUndoArchiveIdle()}
              >
                {isEn ? 'Undo' : '撤销'}
              </button>
              <button
                type="button"
                className="matter-archive-toast-close"
                aria-label={isEn ? 'Dismiss notice' : '关闭提示'}
                onClick={() => setArchiveToast(null)}
              >
                <Icon name="close" size={11} />
              </button>
            </div>
          </div>
        )}

        {direct.activeNodes.length > 0 && <ul className="session-list">{direct.activeNodes}</ul>}

        {direct.historyCount > 0 && (
          <div className="matter-history-group">
            <button
              type="button"
              className="matter-history-toggle"
              data-testid="matter-history-toggle"
              aria-expanded={histOpen}
              onClick={() => toggleHistory(matter.id)}
            >
              <Icon name={histOpen ? 'chevronDown' : 'chevronRight'} size={12} />
              <span>{isEn ? 'Completed & History' : '已完成与历史'}</span>
              <span className="matter-node-count">{direct.historyCount}</span>
            </button>
            {histOpen && <ul className="session-list">{direct.historyNodes}</ul>}
          </div>
        )}

        {direct.totalCount === 0 &&
          (catalogLoading
            ? (childMatters.length === 0 || focusedSubtreeHasBindings) && (
                <MatterSessionsLoading isEn={isEn} />
              )
            : childMatters.length === 0 && (
                <p className="matter-node-empty">
                  {isEn
                    ? 'No sessions yet — click title to configure or + to create.'
                    : '暂无会话，点击事项名配置或点右上角新建'}
                </p>
              ))}

        {childMatters.map((sub) => {
          const subStats = computeSubtreeStats(matterModel, sub.id, filteredById, dismissals);
          const isLive =
            subStats.needsHuman > 0 || subStats.running > 0 || subStats.activeDelegations > 0;
          const isExpanded = subExpanded[sub.id] !== undefined ? subExpanded[sub.id] : isLive;
          const subLists = isExpanded ? buildMatterSessionLists(sub.id) : null;
          const subHistOpen = !!historyExpanded[sub.id];
          const grandChildren = matterModel.childrenByParent.get(sub.id) ?? [];

          return (
            <section
              key={sub.id}
              className="matter-sub-section"
              data-testid="matter-node"
              data-matter-id={sub.id}
            >
              <div className="matter-sub-head">
                <button
                  type="button"
                  className={'matter-sub-toggle matter-node-title' + (isLive ? '' : ' is-silent')}
                  aria-expanded={isExpanded}
                  title={sub.summary || sub.title}
                  onClick={() => toggleSubMatter(sub.id, isExpanded)}
                >
                  <Icon name={isExpanded ? 'chevronDown' : 'chevronRight'} size={12} />
                  <Icon name="folder" size={12} />
                  <span className="matter-sub-title">{sub.title}</span>
                  {subStats.needsHuman > 0 && (
                    <span className="matter-alert-pill">
                      {isEn ? `Alert ${subStats.needsHuman}` : `待介入 ${subStats.needsHuman}`}
                    </span>
                  )}
                  {subStats.running > 0 && (
                    <span
                      className="matter-signal is-live"
                      aria-label={isEn ? 'Running' : '运行中'}
                    >
                      <i aria-hidden="true" />
                      {subStats.running}
                    </span>
                  )}
                  {!catalogLoading && (
                    <span className="matter-node-count">{subStats.sessions}</span>
                  )}
                </button>
                <div className="matter-sub-actions">
                  <button
                    type="button"
                    className="matter-node-add"
                    title={
                      isEn ? 'New coordinator session in sub-matter' : '在此子事项中新建主控会话'
                    }
                    aria-label={isEn ? 'New coordinator session' : '在子事项中新建主控会话'}
                    onClick={() => createSession(sub.id, 'coordinator')}
                  >
                    <Icon name="plus" size={12} />
                  </button>
                  <button
                    type="button"
                    className="matter-sub-drill"
                    data-testid="matter-sub-drill"
                    title={isEn ? `Focus into ${sub.title}` : `下钻聚焦「${sub.title}」`}
                    aria-label={isEn ? `Focus ${sub.title}` : `下钻聚焦 ${sub.title}`}
                    onClick={() => setScope(effectiveScope, sub.id, { autoSelect: true })}
                  >
                    <Icon name="arrowRight" size={11} />
                  </button>
                </div>
              </div>

              {isExpanded && subLists && (
                <div className="matter-sub-body">
                  {subLists.activeNodes.length > 0 && (
                    <ul className="session-list">{subLists.activeNodes}</ul>
                  )}
                  {subLists.historyCount > 0 &&
                    (subLists.activeNodes.length === 0 ? (
                      <ul className="session-list">{subLists.historyNodes}</ul>
                    ) : (
                      <div className="matter-history-group">
                        <button
                          type="button"
                          className="matter-history-toggle"
                          data-testid="matter-history-toggle"
                          aria-expanded={subHistOpen}
                          onClick={() => toggleHistory(sub.id)}
                        >
                          <Icon name={subHistOpen ? 'chevronDown' : 'chevronRight'} size={12} />
                          <span>{isEn ? 'Completed & History' : '已完成与历史'}</span>
                          <span className="matter-node-count">{subLists.historyCount}</span>
                        </button>
                        {subHistOpen && <ul className="session-list">{subLists.historyNodes}</ul>}
                      </div>
                    ))}
                  {grandChildren.map((gc) => {
                    const gcStats = computeSubtreeStats(
                      matterModel,
                      gc.id,
                      filteredById,
                      dismissals,
                    );
                    return (
                      <button
                        key={gc.id}
                        type="button"
                        className="matter-grandchild-link"
                        data-testid="matter-sub-drill"
                        data-matter-id={gc.id}
                        onClick={() => setScope(effectiveScope, gc.id, { autoSelect: true })}
                      >
                        <Icon name="folder" size={12} />
                        <span className="matter-sub-title">{gc.title}</span>
                        {gcStats.needsHuman > 0 && (
                          <span className="matter-alert-pill">
                            {isEn ? `Alert ${gcStats.needsHuman}` : `待介入 ${gcStats.needsHuman}`}
                          </span>
                        )}
                        {!catalogLoading && (
                          <span className="matter-node-count">{gcStats.sessions}</span>
                        )}
                        <Icon name="arrowRight" size={11} />
                      </button>
                    );
                  })}
                  {subLists.totalCount === 0 &&
                    (catalogLoading
                      ? (grandChildren.length === 0 || hasSubtreeBindings(sub.id)) && (
                          <MatterSessionsLoading isEn={isEn} compact />
                        )
                      : grandChildren.length === 0 && (
                          <p className="matter-node-empty">
                            {isEn ? 'No sessions in this sub-matter.' : '该子事项暂无会话'}
                          </p>
                        ))}
                </div>
              )}
            </section>
          );
        })}
      </div>
    );
  }

  return renderFocusedMatter;
}
