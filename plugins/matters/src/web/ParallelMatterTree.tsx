import { useEffect, useMemo, useRef, useState } from 'react';
import type { Session } from '@ai-pier/core';
import type { Matter, MatterSessionRole } from '../model.ts';
import { Icon } from './Icon.tsx';
import { getMatterAncestors, type MatterModel } from './sidebar-model.ts';
import type { MatterOrderMode } from './matter-order.ts';
import {
  PINNED_MATTERS_STORAGE_KEY,
  TREE_CHILDREN_EXPANDED_STORAGE_KEY,
  TREE_COLD_EXPANDED_STORAGE_KEY,
  TREE_EXPANDED_STORAGE_KEY,
  TREE_STANDALONE_HOT_EXPANDED_STORAGE_KEY,
  readStorageMap,
  readStorageString,
  readStorageStringList,
  subscribeStorageKey,
  writeStorageMap,
  writeStorageString,
  writeStorageStringList,
} from './sidebar-storage.ts';
import { selectHotStandaloneSessions } from './standalone-hot.ts';
import type { createSessionRows } from './SidebarSessions.tsx';
import {
  buildSortedChildrenMap,
  compareTreeMatters,
  computeIncrementalTreeMeta,
  computeSelectedMatterPath,
  createMatterTreeMetaCache,
  type MatterTreeMetaCache,
} from './parallel-tree-stats.ts';
import {
  ActiveClueBadge,
  ParallelMatterBranch,
  type ParallelBranchCallbacks,
} from './ParallelMatterBranch.tsx';

const HISTORY_EXPANDED_STORAGE_KEY = 'pier.matters.sidebar.historyExpanded.v1';
const FALLBACK_HOT_ROOT_COUNT = 3;
const MAX_DEFAULT_EXPANDED_PASSIVE_ROOTS = 8;
const EMPTY_COORD_READ_AT: Readonly<Record<string, string>> = {};

export interface ParallelMatterTreeProps {
  matterModel: MatterModel;
  rootMatters: readonly Matter[];
  orderMode?: MatterOrderMode;
  allById: ReadonlyMap<string, Session>;
  filteredById: ReadonlyMap<string, Session>;
  standaloneSessions: readonly Session[];
  pinnedSessionIds?: readonly string[];
  selectedSessionId?: string;
  dismissals?: Readonly<Record<string, string>>;
  coordReadAt: Readonly<Record<string, string>>;
  isEn: boolean;
  catalogLoading?: boolean;
  nowMs?: number;
  revealRequest: { matterId: string; nonce: number } | null;
  onRevealConsumed?(): void;
  open(matterId: string): void;
  createSession(matterId: string, role: MatterSessionRole): void;
  archiveMatter(matterId: string): Promise<boolean>;
  markCoordinatorRead(sessionId: string): void;
  onOpenStandalone(): void;
  renderSessionItem: ReturnType<typeof createSessionRows>['renderSessionItem'];
}

export function ParallelMatterTree({
  matterModel,
  rootMatters,
  orderMode = 'fixed',
  allById,
  filteredById,
  standaloneSessions,
  pinnedSessionIds,
  selectedSessionId,
  dismissals,
  coordReadAt,
  isEn,
  catalogLoading = false,
  nowMs,
  revealRequest,
  onRevealConsumed,
  open,
  createSession,
  archiveMatter,
  markCoordinatorRead,
  onOpenStandalone,
  renderSessionItem,
}: ParallelMatterTreeProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const fallbackNowRef = useRef<number>(Math.floor(Date.now() / 60_000) * 60_000);
  const effectiveNowMs = nowMs ?? fallbackNowRef.current;
  const stableCoordReadAt = useMemo(
    () => (Object.keys(coordReadAt).length === 0 ? EMPTY_COORD_READ_AT : coordReadAt),
    [coordReadAt],
  );

  const [pinnedIds, setPinnedIds] = useState<string[]>(() =>
    readStorageStringList(PINNED_MATTERS_STORAGE_KEY),
  );
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>(() =>
    readStorageMap(TREE_EXPANDED_STORAGE_KEY),
  );
  const [childrenExpanded, setChildrenExpanded] = useState<Record<string, boolean>>(() =>
    readStorageMap(TREE_CHILDREN_EXPANDED_STORAGE_KEY),
  );
  const [coldExpandedByParent, setColdExpandedByParent] = useState<Record<string, boolean>>(() =>
    readStorageMap(TREE_COLD_EXPANDED_STORAGE_KEY),
  );
  const [coldRootsExpanded, setColdRootsExpanded] = useState(false);
  const [standaloneHotExpanded, setStandaloneHotExpanded] = useState(
    () => readStorageString(TREE_STANDALONE_HOT_EXPANDED_STORAGE_KEY) !== '0',
  );
  const [historyExpanded, setHistoryExpanded] = useState<Record<string, boolean>>(() =>
    readStorageMap(HISTORY_EXPANDED_STORAGE_KEY),
  );
  const [actionSheetMatterId, setActionSheetMatterId] = useState<string | null>(null);
  const [archivingMatterId, setArchivingMatterId] = useState('');

  // Keep pinned order & standalone hot disclosure synchronized across browser tabs.
  useEffect(() => {
    const offPinned = subscribeStorageKey(PINNED_MATTERS_STORAGE_KEY, () =>
      setPinnedIds(readStorageStringList(PINNED_MATTERS_STORAGE_KEY)),
    );
    const offStandalone = subscribeStorageKey(TREE_STANDALONE_HOT_EXPANDED_STORAGE_KEY, () =>
      setStandaloneHotExpanded(readStorageString(TREE_STANDALONE_HOT_EXPANDED_STORAGE_KEY) !== '0'),
    );
    return () => {
      offPinned();
      offStandalone();
    };
  }, []);

  // Drop archived/deleted matter IDs from pinned state when workspace updates.
  useEffect(() => {
    if (matterModel.activeMatters.length === 0) return;
    setPinnedIds((prev) => {
      const filtered = prev.filter((id) => matterModel.matterById.has(id));
      if (filtered.length === prev.length) return prev;
      writeStorageStringList(PINNED_MATTERS_STORAGE_KEY, filtered);
      return filtered;
    });
  }, [matterModel]);

  const pinnedOrder = useMemo(() => {
    const map = new Map<string, number>();
    pinnedIds.forEach((id, idx) => map.set(id, idx));
    return map;
  }, [pinnedIds]);

  const standaloneHot = useMemo(
    () =>
      selectHotStandaloneSessions({
        standaloneSessions,
        pinnedIds: pinnedSessionIds,
        needsHumanSessionIds: matterModel.needsHumanSessionIds,
        dismissals,
        selectedSessionId,
        nowMs: effectiveNowMs,
      }),
    [
      standaloneSessions,
      pinnedSessionIds,
      matterModel.needsHumanSessionIds,
      dismissals,
      selectedSessionId,
      effectiveNowMs,
    ],
  );

  // Incremental post-order stats completely decoupled from `selectedSessionId`.
  const metaCacheRef = useRef<MatterTreeMetaCache | null>(null);
  metaCacheRef.current ??= createMatterTreeMetaCache();
  const metaById = useMemo(
    () =>
      computeIncrementalTreeMeta(metaCacheRef.current!, {
        matterModel,
        rootMatters,
        allById,
        dismissals,
        coordReadAt: stableCoordReadAt,
        pinnedOrder,
        catalogLoading,
        nowMs: effectiveNowMs,
      }),
    [
      matterModel,
      rootMatters,
      allById,
      dismissals,
      stableCoordReadAt,
      pinnedOrder,
      catalogLoading,
      effectiveNowMs,
    ],
  );

  // O(depth) selected path lookup: switching sessions only toggles `containsSelected`
  // on the previous and next ancestor chains, leaving all unrelated branches at 0 commits.
  const selectedMatterPath = useMemo(
    () => computeSelectedMatterPath(matterModel, selectedSessionId),
    [matterModel, selectedSessionId],
  );

  const sortedChildrenByParent = useMemo(
    () => buildSortedChildrenMap(matterModel, metaById, pinnedOrder, orderMode),
    [matterModel, metaById, pinnedOrder, orderMode],
  );

  const { hotRoots, coldRoots } = useMemo(() => {
    const sorted = [...rootMatters].sort((a, b) =>
      compareTreeMatters(a, b, metaById, pinnedOrder, orderMode),
    );
    const hot = sorted.filter((r) => metaById.get(r.id)?.subtreeHot);
    if (hot.length > 0 || sorted.length === 0) {
      const hotSet = new Set(hot.map((r) => r.id));
      return { hotRoots: hot, coldRoots: sorted.filter((r) => !hotSet.has(r.id)) };
    }
    return {
      hotRoots: sorted.slice(0, FALLBACK_HOT_ROOT_COUNT),
      coldRoots: sorted.slice(FALLBACK_HOT_ROOT_COUNT),
    };
  }, [rootMatters, metaById, pinnedOrder, orderMode]);

  // Bound default auto-expanded passive roots (selection is applied per-card via selectedMatterPath).
  const baseDefaultExpandedRootIds = useMemo(() => {
    const set = new Set<string>();
    let passiveCount = 0;
    for (const r of hotRoots) {
      const m = metaById.get(r.id);
      const isUrgentOrPinned =
        pinnedOrder.has(r.id) ||
        Boolean(m?.hasUnread) ||
        (m?.stats.needsHuman ?? 0) > 0 ||
        (m?.stats.running ?? 0) > 0 ||
        (m?.stats.activeDelegations ?? 0) > 0;
      if (isUrgentOrPinned) {
        set.add(r.id);
      } else if (passiveCount < MAX_DEFAULT_EXPANDED_PASSIVE_ROOTS) {
        set.add(r.id);
        passiveCount += 1;
      }
    }
    return set;
  }, [hotRoots, metaById, pinnedOrder]);

  // One-shot reveal & expand when a matter is picked via ⌘J / search jump.
  useEffect(() => {
    if (!revealRequest) return;
    const targetId = revealRequest.matterId;
    if (!matterModel.matterById.has(targetId)) {
      onRevealConsumed?.();
      return;
    }
    const ancestors = getMatterAncestors(matterModel, targetId);
    setExpandedOverrides((prev) => {
      const next = { ...prev };
      for (const anc of ancestors) next[anc.id] = true;
      writeStorageMap(TREE_EXPANDED_STORAGE_KEY, next);
      return next;
    });
    const rootId = ancestors[0]?.id;
    if (rootId && coldRoots.some((r) => r.id === rootId)) {
      setColdRootsExpanded(true);
    }
    const coldParentsToOpen: string[] = [];
    for (let i = 1; i < ancestors.length; i++) {
      const parent = ancestors[i - 1];
      const child = ancestors[i];
      if (!metaById.get(child.id)?.subtreeHot) {
        coldParentsToOpen.push(parent.id);
      }
    }
    if (coldParentsToOpen.length > 0) {
      setColdExpandedByParent((prev) => {
        const next = { ...prev };
        for (const pid of coldParentsToOpen) next[pid] = true;
        writeStorageMap(TREE_COLD_EXPANDED_STORAGE_KEY, next);
        return next;
      });
    }
    onRevealConsumed?.();
    const raf = window.requestAnimationFrame(() => {
      const node = rootRef.current?.querySelector<HTMLElement>(
        `[data-parallel-matter-id="${CSS.escape(targetId)}"]`,
      );
      node?.scrollIntoView({ block: 'nearest' });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [revealRequest]);

  // Close mobile action sheet on Escape.
  useEffect(() => {
    if (!actionSheetMatterId) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setActionSheetMatterId(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [actionSheetMatterId]);

  function toggleStandaloneHot() {
    setStandaloneHotExpanded((prev) => {
      const next = !prev;
      writeStorageString(TREE_STANDALONE_HOT_EXPANDED_STORAGE_KEY, next ? '' : '0');
      return next;
    });
  }

  function handleOpenAllStandalone() {
    rootRef.current?.closest('.side-scroll')?.scrollTo({ top: 0 });
    onOpenStandalone();
  }

  function togglePin(matterId: string) {
    const latest = readStorageStringList(PINNED_MATTERS_STORAGE_KEY);
    const exists = latest.includes(matterId);
    const next = exists ? latest.filter((id) => id !== matterId) : [matterId, ...latest];
    writeStorageStringList(PINNED_MATTERS_STORAGE_KEY, next);
    setPinnedIds(next);
  }

  function toggleMatterExpanded(matterId: string, currentlyExpanded: boolean) {
    setExpandedOverrides((prev) => {
      const next = { ...prev, [matterId]: !currentlyExpanded };
      writeStorageMap(TREE_EXPANDED_STORAGE_KEY, next);
      return next;
    });
  }

  function toggleChildrenExpanded(supervisorId: string, currentlyExpanded: boolean) {
    setChildrenExpanded((prev) => {
      const next = { ...prev, [supervisorId]: !currentlyExpanded };
      writeStorageMap(TREE_CHILDREN_EXPANDED_STORAGE_KEY, next);
      return next;
    });
  }

  function toggleColdParent(parentId: string) {
    setColdExpandedByParent((prev) => {
      const next = { ...prev, [parentId]: !prev[parentId] };
      writeStorageMap(TREE_COLD_EXPANDED_STORAGE_KEY, next);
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

  async function handleArchiveMatter(matterId: string) {
    if (archivingMatterId) return;
    setArchivingMatterId(matterId);
    try {
      const ok = await archiveMatter(matterId);
      if (ok) {
        setActionSheetMatterId((prev) => (prev === matterId ? null : prev));
        const latest = readStorageStringList(PINNED_MATTERS_STORAGE_KEY);
        if (latest.includes(matterId)) {
          const next = latest.filter((id) => id !== matterId);
          writeStorageStringList(PINNED_MATTERS_STORAGE_KEY, next);
          setPinnedIds(next);
        }
      }
    } finally {
      setArchivingMatterId('');
    }
  }

  // Stable callback bridge so parent re-renders (e.g. session switching) never bust branch memoization.
  const latestActionsRef = useRef({
    togglePin,
    toggleMatterExpanded,
    toggleChildrenExpanded,
    toggleColdParent,
    toggleHistory,
    open,
    createSession,
    handleArchiveMatter,
    markCoordinatorRead,
    renderSessionItem,
  });
  latestActionsRef.current = {
    togglePin,
    toggleMatterExpanded,
    toggleChildrenExpanded,
    toggleColdParent,
    toggleHistory,
    open,
    createSession,
    handleArchiveMatter,
    markCoordinatorRead,
    renderSessionItem,
  };

  const branchCallbacks = useMemo<ParallelBranchCallbacks>(
    () => ({
      togglePin: (id) => latestActionsRef.current.togglePin(id),
      toggleMatterExpanded: (id, cur) => latestActionsRef.current.toggleMatterExpanded(id, cur),
      toggleChildrenExpanded: (id, cur) => latestActionsRef.current.toggleChildrenExpanded(id, cur),
      toggleColdParent: (id) => latestActionsRef.current.toggleColdParent(id),
      toggleHistory: (id) => latestActionsRef.current.toggleHistory(id),
      openActionSheet: (id) => setActionSheetMatterId(id),
      openMatter: (id) => latestActionsRef.current.open(id),
      createSession: (id, role) => latestActionsRef.current.createSession(id, role),
      archiveMatter: (id) => void latestActionsRef.current.handleArchiveMatter(id),
      markCoordinatorRead: (id) => latestActionsRef.current.markCoordinatorRead(id),
      renderSessionItem: (session, opts) =>
        latestActionsRef.current.renderSessionItem(session, opts),
    }),
    [],
  );

  const renderRootBranch = (matter: Matter, baseDefaultExpanded: boolean) => {
    const containsSelected = selectedMatterPath.has(matter.id);
    return (
      <ParallelMatterBranch
        key={matter.id}
        matter={matter}
        isRoot={true}
        defaultExpanded={baseDefaultExpanded || containsSelected}
        meta={metaById.get(matter.id)}
        containsSelected={containsSelected}
        selectedSessionIdForSubtree={containsSelected ? selectedSessionId : undefined}
        selectedMatterPath={containsSelected ? selectedMatterPath : undefined}
        matterModel={matterModel}
        metaById={metaById}
        sortedChildrenByParent={sortedChildrenByParent}
        filteredById={filteredById}
        pinnedOrder={pinnedOrder}
        dismissals={dismissals}
        coordReadAt={stableCoordReadAt}
        expandedOverrides={expandedOverrides}
        childrenExpanded={childrenExpanded}
        coldExpandedByParent={coldExpandedByParent}
        historyExpanded={historyExpanded}
        archivingMatterId={archivingMatterId}
        isEn={isEn}
        catalogLoading={catalogLoading}
        nowMs={effectiveNowMs}
        callbacks={branchCallbacks}
      />
    );
  };

  const sheetMatter = actionSheetMatterId ? matterModel.matterById.get(actionSheetMatterId) : null;
  const sheetParent = sheetMatter?.parentId
    ? matterModel.matterById.get(sheetMatter.parentId)
    : undefined;
  const sheetPinned = sheetMatter ? pinnedOrder.has(sheetMatter.id) : false;

  return (
    <div ref={rootRef} className="matter-pt-root" data-testid="matter-parallel-tree">
      <div className="matter-pt-list">
        {hotRoots.map((r) => renderRootBranch(r, baseDefaultExpandedRootIds.has(r.id)))}
      </div>

      {standaloneHot.hotSessions.length > 0 ? (
        <section
          className={
            'matter-pt-card matter-pt-standalone-card' +
            (standaloneHotExpanded ? ' is-expanded' : '')
          }
          data-testid="matter-pt-standalone-hot"
          aria-label={isEn ? 'Standalone sessions' : '独立会话'}
        >
          <div className="matter-pt-root-head matter-pt-standalone-head">
            <button
              type="button"
              className="matter-pt-chevron"
              data-testid="matter-pt-standalone-toggle"
              aria-expanded={standaloneHotExpanded}
              aria-label={
                standaloneHotExpanded ? (isEn ? 'Collapse' : '收起') : isEn ? 'Expand' : '展开'
              }
              onClick={toggleStandaloneHot}
            >
              <Icon name={standaloneHotExpanded ? 'chevronDown' : 'chevronRight'} size={12} />
            </button>
            <button type="button" className="matter-pt-title-btn" onClick={toggleStandaloneHot}>
              <span className="matter-pt-folder-icon" aria-hidden="true">
                <Icon name="messageSquare" size={13} />
              </span>
              <span className="matter-pt-title-text">{isEn ? 'Standalone' : '独立会话'}</span>
            </button>
            <span className="matter-pt-signals">
              {!standaloneHotExpanded && standaloneHot.containsSelected && (
                <ActiveClueBadge isEn={isEn} />
              )}
              {standaloneHot.attentionCount > 0 && (
                <span className="matter-alert-pill">
                  {isEn
                    ? `Alert ${standaloneHot.attentionCount}`
                    : `待介入 ${standaloneHot.attentionCount}`}
                </span>
              )}
              {standaloneHot.runningCount > 0 && (
                <span className="matter-signal is-live" aria-label={isEn ? 'Running' : '运行中'}>
                  <i aria-hidden="true" />
                  {standaloneHot.runningCount}
                </span>
              )}
              <span className="matter-pt-standalone-count">{standaloneHot.totalActiveCount}</span>
            </span>
          </div>

          {standaloneHotExpanded && (
            <div className="matter-pt-standalone-body">
              <ul className="session-list">
                {standaloneHot.hotSessions.map((s) => renderSessionItem(s))}
              </ul>
              {standaloneHot.totalActiveCount > standaloneHot.hotSessions.length && (
                <button
                  type="button"
                  className="matter-pt-standalone-more"
                  data-testid="matter-pt-standalone-view-all"
                  onClick={handleOpenAllStandalone}
                >
                  <span>
                    {isEn
                      ? `View all ${standaloneHot.totalActiveCount} standalone`
                      : `查看全部 ${standaloneHot.totalActiveCount} 条独立会话`}
                  </span>
                  <Icon name="arrowRight" size={12} />
                </button>
              )}
            </div>
          )}
        </section>
      ) : (
        standaloneHot.totalActiveCount > 0 && (
          <button
            type="button"
            className="matter-pt-section-toggle matter-pt-standalone-quiet"
            data-testid="matter-pt-standalone-view-all"
            onClick={handleOpenAllStandalone}
          >
            <Icon name="messageSquare" size={12} />
            <span>{isEn ? 'Standalone sessions' : '独立会话'}</span>
            <span className="matter-node-count">{standaloneHot.totalActiveCount}</span>
            <Icon name="chevronRight" size={12} />
          </button>
        )
      )}

      {coldRoots.length > 0 && (
        <div className="matter-pt-cold-roots">
          <button
            type="button"
            className="matter-pt-section-toggle"
            data-testid="matter-pt-cold-roots-toggle"
            aria-expanded={coldRootsExpanded}
            onClick={() => setColdRootsExpanded((v) => !v)}
          >
            <Icon name={coldRootsExpanded ? 'chevronDown' : 'chevronRight'} size={12} />
            <span>{isEn ? 'Quiet matters' : '其他静默事项'}</span>
            <span className="matter-node-count">{coldRoots.length}</span>
          </button>
          {coldRootsExpanded && (
            <div className="matter-pt-list">{coldRoots.map((r) => renderRootBranch(r, false))}</div>
          )}
        </div>
      )}

      {sheetMatter && (
        <div
          className="matter-pt-sheet-backdrop"
          role="presentation"
          onClick={(e) => {
            if (e.target === e.currentTarget) setActionSheetMatterId(null);
          }}
        >
          <div
            className="matter-pt-sheet"
            role="dialog"
            aria-modal="true"
            aria-label={sheetMatter.title}
            data-testid="matter-pt-action-sheet"
          >
            <div className="matter-pt-sheet-handle" aria-hidden="true" />
            <div className="matter-pt-sheet-head">
              <strong>{sheetMatter.title}</strong>
              <small>
                {sheetParent ? sheetParent.title : isEn ? 'Top-level matter' : '顶级事项'}
              </small>
            </div>
            <button
              type="button"
              className="matter-pt-sheet-btn"
              data-testid="matter-pt-sheet-pin"
              onClick={() => {
                togglePin(sheetMatter.id);
                setActionSheetMatterId(null);
              }}
            >
              <Icon name="pin" size={14} />
              <span>
                {sheetPinned ? (isEn ? 'Unpin' : '取消置顶') : isEn ? 'Pin to top' : '置顶'}
              </span>
            </button>
            <button
              type="button"
              className="matter-pt-sheet-btn"
              data-testid="matter-pt-sheet-add"
              onClick={() => {
                const id = sheetMatter.id;
                setActionSheetMatterId(null);
                createSession(id, 'coordinator');
              }}
            >
              <Icon name="plus" size={14} />
              <span>{isEn ? 'New coordinator session' : '新建主控会话'}</span>
            </button>
            <button
              type="button"
              className="matter-pt-sheet-btn"
              data-testid="matter-pt-sheet-open"
              onClick={() => {
                const id = sheetMatter.id;
                setActionSheetMatterId(null);
                open(id);
              }}
            >
              <Icon name="sliders" size={14} />
              <span>{isEn ? 'Matter workbench & memory' : '事项详情与共享记忆'}</span>
            </button>
            <button
              type="button"
              className="matter-pt-sheet-btn"
              data-testid="matter-pt-sheet-archive"
              disabled={archivingMatterId === sheetMatter.id}
              onClick={() => void handleArchiveMatter(sheetMatter.id)}
            >
              <Icon name="archive" size={14} />
              <span>{isEn ? 'Archive matter' : '归档事项'}</span>
            </button>
            <button
              type="button"
              className="matter-pt-sheet-btn is-cancel"
              onClick={() => setActionSheetMatterId(null)}
            >
              {isEn ? 'Cancel' : '取消'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
