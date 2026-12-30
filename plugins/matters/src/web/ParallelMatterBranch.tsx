import { memo, useMemo } from 'react';
import type { Session } from '@ai-pier/core';
import type { Matter, MatterSessionRole } from '../model.ts';
import { Icon } from './Icon.tsx';
import { MatterSessionsLoading } from './MatterSessionsLoading.tsx';
import { isCoordinatorUnread, type MatterModel } from './sidebar-model.ts';
import type { createSessionRows } from './SidebarSessions.tsx';
import {
  buildDirectSessionLayout,
  formatDelegationSummary,
  type MatterTreeMeta,
  type SortedMatterChildren,
} from './parallel-tree-stats.ts';

export interface ParallelBranchCallbacks {
  togglePin(matterId: string): void;
  toggleMatterExpanded(matterId: string, currentlyExpanded: boolean): void;
  toggleChildrenExpanded(supervisorId: string, currentlyExpanded: boolean): void;
  toggleColdParent(parentId: string): void;
  toggleHistory(matterId: string): void;
  openActionSheet(matterId: string): void;
  openMatter(matterId: string): void;
  createSession(matterId: string, role: MatterSessionRole): void;
  archiveMatter(matterId: string): void;
  markCoordinatorRead(sessionId: string): void;
  renderSessionItem: ReturnType<typeof createSessionRows>['renderSessionItem'];
}

export function ActiveClueBadge({ isEn }: { isEn: boolean }) {
  return (
    <span
      className="matter-pt-active-clue"
      data-testid="matter-pt-active-clue"
      title={isEn ? 'Contains the active session' : '包含当前正在查看的会话'}
    >
      {isEn ? 'Active' : '当前'}
    </span>
  );
}

const MatterSignals = memo(function MatterSignals({
  meta,
  containsSelected,
  collapsed,
  isEn,
}: {
  meta?: MatterTreeMeta;
  containsSelected: boolean;
  collapsed: boolean;
  isEn: boolean;
}) {
  if (!meta) return null;
  const { stats, hasUnread } = meta;
  const showActiveClue = collapsed && containsSelected;
  return (
    <span className="matter-pt-signals">
      {showActiveClue && <ActiveClueBadge isEn={isEn} />}
      {stats.needsHuman > 0 && (
        <span className="matter-alert-pill">
          {isEn ? `Alert ${stats.needsHuman}` : `待介入 ${stats.needsHuman}`}
        </span>
      )}
      {stats.running > 0 && (
        <span className="matter-signal is-live" aria-label={isEn ? 'Running' : '运行中'}>
          <i aria-hidden="true" />
          {stats.running}
        </span>
      )}
      {stats.needsHuman === 0 && stats.running === 0 && hasUnread && (
        <span className="matter-dot-only is-unread" aria-label={isEn ? 'Unread' : '新回复'} />
      )}
    </span>
  );
});

const MatterHoverActions = memo(function MatterHoverActions({
  matter,
  isPinned,
  isArchiving,
  isEn,
  callbacks,
}: {
  matter: Matter;
  isPinned: boolean;
  isArchiving: boolean;
  isEn: boolean;
  callbacks: ParallelBranchCallbacks;
}) {
  return (
    <span className="matter-pt-hover-actions">
      <button
        type="button"
        className={'matter-pt-icon-btn' + (isPinned ? ' is-pinned' : '')}
        data-testid={`matter-pt-pin-${matter.id}`}
        title={isPinned ? (isEn ? 'Unpin' : '取消置顶') : isEn ? 'Pin to top' : '置顶'}
        aria-label={isPinned ? (isEn ? 'Unpin matter' : '取消置顶') : isEn ? 'Pin matter' : '置顶'}
        onClick={(e) => {
          e.stopPropagation();
          callbacks.togglePin(matter.id);
        }}
      >
        <Icon name="pin" size={12} />
      </button>
      <button
        type="button"
        className="matter-pt-icon-btn"
        data-testid={`matter-pt-add-${matter.id}`}
        title={isEn ? 'New coordinator session' : '新建主控会话'}
        aria-label={isEn ? 'New coordinator session' : '新建主控会话'}
        onClick={(e) => {
          e.stopPropagation();
          callbacks.createSession(matter.id, 'coordinator');
        }}
      >
        <Icon name="plus" size={12} />
      </button>
      <button
        type="button"
        className="matter-pt-icon-btn"
        data-testid={`matter-pt-open-${matter.id}`}
        title={isEn ? 'Matter workbench & memory' : '事项详情与共享记忆'}
        aria-label={isEn ? 'Matter workbench & memory' : '事项详情与共享记忆'}
        onClick={(e) => {
          e.stopPropagation();
          callbacks.openMatter(matter.id);
        }}
      >
        <Icon name="sliders" size={12} />
      </button>
      <button
        type="button"
        className="matter-pt-icon-btn"
        data-testid={`matter-pt-archive-${matter.id}`}
        disabled={isArchiving}
        title={isEn ? 'Archive matter' : '归档事项'}
        aria-label={isEn ? 'Archive matter' : '归档事项'}
        onClick={(e) => {
          e.stopPropagation();
          callbacks.archiveMatter(matter.id);
        }}
      >
        <Icon name="archive" size={12} />
      </button>
    </span>
  );
});

const ParallelDirectSessions = memo(function ParallelDirectSessions({
  matterId,
  matterModel,
  filteredById,
  dismissals,
  coordReadAt,
  selectedSessionId,
  childrenExpanded,
  historyOpen,
  isEn,
  nowMs,
  callbacks,
}: {
  matterId: string;
  matterModel: MatterModel;
  filteredById: ReadonlyMap<string, Session>;
  dismissals?: Readonly<Record<string, string>>;
  coordReadAt: Readonly<Record<string, string>>;
  selectedSessionId?: string;
  childrenExpanded: Readonly<Record<string, boolean>>;
  historyOpen: boolean;
  isEn: boolean;
  nowMs: number;
  callbacks: ParallelBranchCallbacks;
}) {
  const layout = useMemo(
    () => buildDirectSessionLayout(matterId, matterModel, filteredById, dismissals, nowMs),
    [matterId, matterModel, filteredById, dismissals, nowMs],
  );
  if (!layout) return null;
  const { topClusters, nonDelegatedHistory } = layout;

  return (
    <>
      {topClusters.map(({ binding: b, session: s, delEntries }) => {
        const isCoord = b.role === 'coordinator';
        const unread = isCoord && isCoordinatorUnread(b, coordReadAt);
        const hasSelectedChild =
          selectedSessionId !== undefined &&
          delEntries.some((entry) => entry.session.id === selectedSessionId);
        const hasUrgentOrSelectedChild =
          hasSelectedChild || delEntries.some((entry) => entry.delegation.status === 'needs-human');
        const delOpen =
          childrenExpanded[s.id] !== undefined ? childrenExpanded[s.id] : hasUrgentOrSelectedChild;
        const hiddenSelectedChild = !delOpen && hasSelectedChild;

        return (
          <div key={s.id} className="matter-pt-session-cluster">
            <ul className="session-list">
              {callbacks.renderSessionItem(s, {
                binding: b,
                role: b.role,
                replyPreview: isCoord ? b.lastReplyPreview : undefined,
                unread,
                onRowClick: isCoord ? () => callbacks.markCoordinatorRead(s.id) : undefined,
              })}
            </ul>
            {delEntries.length > 0 && (
              <div className="matter-pt-branch is-delegation">
                <button
                  type="button"
                  className={
                    'matter-pt-child-strip' + (hiddenSelectedChild ? ' has-hidden-selected' : '')
                  }
                  data-testid={`matter-pt-children-toggle-${s.id}`}
                  aria-expanded={delOpen}
                  onClick={() => callbacks.toggleChildrenExpanded(s.id, delOpen)}
                >
                  <Icon name="gitBranch" size={11} />
                  <span className="matter-pt-child-strip-text">
                    {formatDelegationSummary(delEntries, isEn)}
                  </span>
                  {hiddenSelectedChild && <ActiveClueBadge isEn={isEn} />}
                  <span className="matter-pt-child-strip-chev" aria-hidden="true">
                    <Icon name={delOpen ? 'chevronDown' : 'chevronRight'} size={11} />
                  </span>
                </button>
                {delOpen && (
                  <ul className="session-list">
                    {delEntries.map(({ session: child, binding: cb, delegation, muted }) =>
                      callbacks.renderSessionItem(child, {
                        binding: cb,
                        role: cb?.role,
                        delegation,
                        muted,
                      }),
                    )}
                  </ul>
                )}
              </div>
            )}
          </div>
        );
      })}

      {nonDelegatedHistory.length > 0 &&
        (() => {
          const hiddenSelectedHistory =
            !historyOpen &&
            selectedSessionId !== undefined &&
            nonDelegatedHistory.some((b) => b.sessionId === selectedSessionId);
          return (
            <div className="matter-history-group">
              <button
                type="button"
                className={
                  'matter-history-toggle' + (hiddenSelectedHistory ? ' has-hidden-selected' : '')
                }
                data-testid="matter-history-toggle"
                aria-expanded={historyOpen}
                onClick={() => callbacks.toggleHistory(matterId)}
              >
                <Icon name={historyOpen ? 'chevronDown' : 'chevronRight'} size={12} />
                <span>{isEn ? 'Completed & History' : '已完成与历史'}</span>
                {hiddenSelectedHistory && <ActiveClueBadge isEn={isEn} />}
                <span className="matter-node-count">{nonDelegatedHistory.length}</span>
              </button>
              {historyOpen && (
                <ul className="session-list">
                  {nonDelegatedHistory.map((b) => {
                    const s = filteredById.get(b.sessionId);
                    if (!s) return null;
                    return callbacks.renderSessionItem(s, {
                      binding: b,
                      role: b.role,
                      muted: true,
                    });
                  })}
                </ul>
              )}
            </div>
          );
        })()}
    </>
  );
});

export interface ParallelBranchProps {
  matter: Matter;
  isRoot: boolean;
  defaultExpanded: boolean;
  meta: MatterTreeMeta | undefined;
  containsSelected: boolean;
  /** Passed ONLY when `containsSelected` is true; undefined on unrelated branches for 0 commits. */
  selectedSessionIdForSubtree?: string;
  selectedMatterPath: ReadonlySet<string> | undefined;
  matterModel: MatterModel;
  metaById: ReadonlyMap<string, MatterTreeMeta>;
  sortedChildrenByParent: ReadonlyMap<string, SortedMatterChildren>;
  filteredById: ReadonlyMap<string, Session>;
  pinnedOrder: ReadonlyMap<string, number>;
  dismissals?: Readonly<Record<string, string>>;
  coordReadAt: Readonly<Record<string, string>>;
  expandedOverrides: Readonly<Record<string, boolean>>;
  childrenExpanded: Readonly<Record<string, boolean>>;
  coldExpandedByParent: Readonly<Record<string, boolean>>;
  historyExpanded: Readonly<Record<string, boolean>>;
  archivingMatterId: string;
  isEn: boolean;
  catalogLoading: boolean;
  nowMs: number;
  callbacks: ParallelBranchCallbacks;
}

export const ParallelMatterBranch = memo(function ParallelMatterBranch({
  matter,
  isRoot,
  defaultExpanded,
  meta,
  containsSelected,
  selectedSessionIdForSubtree,
  selectedMatterPath,
  matterModel,
  metaById,
  sortedChildrenByParent,
  filteredById,
  pinnedOrder,
  dismissals,
  coordReadAt,
  expandedOverrides,
  childrenExpanded,
  coldExpandedByParent,
  historyExpanded,
  archivingMatterId,
  isEn,
  catalogLoading,
  nowMs,
  callbacks,
}: ParallelBranchProps) {
  const expanded =
    expandedOverrides[matter.id] !== undefined ? expandedOverrides[matter.id] : defaultExpanded;
  const isPinned = pinnedOrder.has(matter.id);
  const childrenGroup = sortedChildrenByParent.get(matter.id);
  const childMatters = childrenGroup?.all ?? [];
  const hotChildren = childrenGroup?.hot ?? [];
  const coldChildren = childrenGroup?.cold ?? [];
  const coldOpen = !!coldExpandedByParent[matter.id];
  const hasDirectSessions = useMemo(
    () =>
      (matterModel.bindingsByMatter.get(matter.id) ?? []).some((b) =>
        filteredById.has(b.sessionId),
      ),
    [matter.id, matterModel, filteredById],
  );

  const renderChild = (child: Matter) => {
    const childMeta = metaById.get(child.id);
    const childSelected = Boolean(selectedMatterPath?.has(child.id));
    return (
      <ParallelMatterBranch
        key={child.id}
        matter={child}
        isRoot={false}
        defaultExpanded={Boolean(childMeta?.directHot || childSelected)}
        meta={childMeta}
        containsSelected={childSelected}
        selectedSessionIdForSubtree={childSelected ? selectedSessionIdForSubtree : undefined}
        selectedMatterPath={childSelected ? selectedMatterPath : undefined}
        matterModel={matterModel}
        metaById={metaById}
        sortedChildrenByParent={sortedChildrenByParent}
        filteredById={filteredById}
        pinnedOrder={pinnedOrder}
        dismissals={dismissals}
        coordReadAt={coordReadAt}
        expandedOverrides={expandedOverrides}
        childrenExpanded={childrenExpanded}
        coldExpandedByParent={coldExpandedByParent}
        historyExpanded={historyExpanded}
        archivingMatterId={archivingMatterId}
        isEn={isEn}
        catalogLoading={catalogLoading}
        nowMs={nowMs}
        callbacks={callbacks}
      />
    );
  };

  const branchBody = expanded ? (
    <div className="matter-pt-branch">
      {hasDirectSessions && (
        <ParallelDirectSessions
          matterId={matter.id}
          matterModel={matterModel}
          filteredById={filteredById}
          dismissals={dismissals}
          coordReadAt={coordReadAt}
          selectedSessionId={selectedSessionIdForSubtree}
          childrenExpanded={childrenExpanded}
          historyOpen={!!historyExpanded[matter.id]}
          isEn={isEn}
          nowMs={nowMs}
          callbacks={callbacks}
        />
      )}
      {hotChildren.map(renderChild)}
      {coldChildren.length > 0 && (
        <>
          <button
            type="button"
            className="matter-pt-cold-inline"
            data-testid={`matter-pt-cold-toggle-${matter.id}`}
            aria-expanded={coldOpen}
            onClick={() => callbacks.toggleColdParent(matter.id)}
          >
            <Icon name={coldOpen ? 'chevronDown' : 'chevronRight'} size={11} />
            <span>
              {isEn
                ? `${coldChildren.length} quiet sub-matter${coldChildren.length > 1 ? 's' : ''}`
                : `${coldChildren.length} 个近期未动子事项`}
            </span>
          </button>
          {coldOpen && coldChildren.map(renderChild)}
        </>
      )}
      {!hasDirectSessions &&
        (catalogLoading
          ? (childMatters.length === 0 || Boolean(meta?.hasSubtreeBindings)) && (
              <MatterSessionsLoading isEn={isEn} compact />
            )
          : childMatters.length === 0 && (
              <p className="matter-pt-empty-inline">{isEn ? 'No sessions yet' : '暂无会话'}</p>
            ))}
    </div>
  ) : null;

  const head = (
    <div className={isRoot ? 'matter-pt-root-head' : 'matter-pt-sub-head'}>
      <button
        type="button"
        className="matter-pt-chevron"
        aria-expanded={expanded}
        aria-label={expanded ? (isEn ? 'Collapse' : '收起') : isEn ? 'Expand' : '展开'}
        onClick={() => callbacks.toggleMatterExpanded(matter.id, expanded)}
      >
        <Icon name={expanded ? 'chevronDown' : 'chevronRight'} size={12} />
      </button>
      <button
        type="button"
        className="matter-pt-title-btn"
        title={matter.summary || matter.title}
        onClick={() => callbacks.toggleMatterExpanded(matter.id, expanded)}
      >
        <span className="matter-pt-folder-icon" aria-hidden="true">
          <Icon
            name={isPinned ? 'pin' : expanded ? 'folderOpen' : 'folder'}
            size={isRoot ? 13 : 12}
          />
        </span>
        <span className="matter-pt-title-text">{matter.title}</span>
      </button>
      <MatterSignals
        meta={meta}
        containsSelected={containsSelected}
        collapsed={!expanded}
        isEn={isEn}
      />
      <MatterHoverActions
        matter={matter}
        isPinned={isPinned}
        isArchiving={archivingMatterId === matter.id}
        isEn={isEn}
        callbacks={callbacks}
      />
      <button
        type="button"
        className="matter-pt-more-btn"
        data-testid={`matter-pt-more-${matter.id}`}
        aria-label={isEn ? `Actions for ${matter.title}` : `「${matter.title}」更多操作`}
        onClick={(e) => {
          e.stopPropagation();
          callbacks.openActionSheet(matter.id);
        }}
      >
        <Icon name="moreHorizontal" size={14} />
      </button>
    </div>
  );

  if (isRoot) {
    return (
      <section
        className={'matter-pt-card' + (expanded ? ' is-expanded' : '')}
        data-testid="matter-node"
        data-matter-id={matter.id}
        data-parallel-matter-id={matter.id}
      >
        {head}
        {expanded && <div className="matter-pt-card-body">{branchBody}</div>}
      </section>
    );
  }

  return (
    <div
      className="matter-pt-sub"
      data-testid="matter-node"
      data-matter-id={matter.id}
      data-parallel-matter-id={matter.id}
    >
      {head}
      {branchBody}
    </div>
  );
});
