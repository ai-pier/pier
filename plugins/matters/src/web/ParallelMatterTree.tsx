import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { sessionRecencyAt, type Session } from '@ai-pier/core';
import {
  compareMatterTimestamps,
  type Matter,
  type MatterDelegation,
  type MatterSessionBinding,
  type MatterSessionRole,
} from '../model.ts';
import { Icon } from './Icon.tsx';
import { MatterSessionsLoading } from './MatterSessionsLoading.tsx';
import {
  getDelegationForBinding,
  getMatterAncestors,
  isCoordinatorUnread,
  isFocusVisibleSession,
  isLiveDelegation,
  isMatterSessionAttention,
  classifyDelegationStatus,
  isLiveRunning,
  maxTimestamp,
  type MatterModel,
  type SubtreeStats,
} from './sidebar-model.ts';
import { compareMattersFixed, type MatterOrderMode } from './matter-order.ts';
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

const HISTORY_EXPANDED_STORAGE_KEY = 'pier.matters.sidebar.historyExpanded.v1';
const HOT_WINDOW_MS = 24 * 60 * 60 * 1000;
const FALLBACK_HOT_ROOT_COUNT = 3;
const MAX_DEFAULT_EXPANDED_PASSIVE_ROOTS = 8;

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

interface MatterTreeMeta {
  stats: SubtreeStats;
  hasUnread: boolean;
  containsSelected: boolean;
  recencyTs: string;
  directHot: boolean;
  subtreeHot: boolean;
  hasSubtreeBindings: boolean;
}

interface DelegatedChildEntry {
  session: Session;
  binding?: MatterSessionBinding;
  delegation: MatterDelegation;
  muted: boolean;
}

function isRecentTimestamp(ts: string, nowMs: number): boolean {
  if (!ts) return false;
  const parsed = Date.parse(ts);
  return !Number.isNaN(parsed) && nowMs - parsed <= HOT_WINDOW_MS;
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
  nowMs = Date.now(),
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
        nowMs,
      }),
    [
      standaloneSessions,
      pinnedSessionIds,
      matterModel.needsHumanSessionIds,
      dismissals,
      selectedSessionId,
      nowMs,
    ],
  );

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

  // Single post-order O(N) pass computing subtree stats, telemetry, recency, and hot/cold flags.
  const metaById = useMemo(() => {
    const map = new Map<string, MatterTreeMeta>();
    const visit = (matterId: string, stack = new Set<string>()): MatterTreeMeta => {
      const existing = map.get(matterId);
      if (existing) return existing;
      if (stack.has(matterId)) {
        return {
          stats: {
            sessions: 0,
            active: 0,
            running: 0,
            needsHuman: 0,
            activeDelegations: 0,
            matchesSearch: true,
          },
          hasUnread: false,
          containsSelected: false,
          recencyTs: '',
          directHot: false,
          subtreeHot: false,
          hasSubtreeBindings: false,
        };
      }
      stack.add(matterId);
      const matter = matterModel.matterById.get(matterId);
      const directBindings = matterModel.bindingsByMatter.get(matterId) ?? [];

      let sessions = 0;
      let active = 0;
      let running = 0;
      let needsHuman = 0;
      let activeDelegations = 0;
      let directUnread = false;
      let directSelected = false;
      let directSessionRecencyTs = '';
      let directLive = false;
      let hasUnarchivedCoordinator = false;

      for (const b of directBindings) {
        const s = allById.get(b.sessionId);
        if (!s) {
          if (catalogLoading && b.role === 'coordinator' && b.workState !== 'archived') {
            hasUnarchivedCoordinator = true;
          }
          continue;
        }
        sessions += 1;
        const del = getDelegationForBinding(matterModel, b);
        const sRunning = isLiveRunning(s);
        const sAttention = isMatterSessionAttention(
          s,
          b,
          del,
          matterModel.needsHumanMatterChildKeys,
          dismissals,
        );
        const sLiveDel = isLiveDelegation(del);
        if (sRunning) running += 1;
        if (sAttention) needsHuman += 1;
        if (sLiveDel) activeDelegations += 1;
        if (
          isFocusVisibleSession(s, b, del, matterModel.needsHumanMatterChildKeys, dismissals, nowMs)
        ) {
          active += 1;
        }
        if (s.id === selectedSessionId) directSelected = true;
        if (b.role === 'coordinator' && b.workState !== 'archived') {
          hasUnarchivedCoordinator = true;
          if (isCoordinatorUnread(b, coordReadAt)) directUnread = true;
        }
        directSessionRecencyTs = maxTimestamp(directSessionRecencyTs, sessionRecencyAt(s));
        if (sRunning || sAttention || sLiveDel) {
          directLive = true;
        }
      }

      // Anchor order on stable turn-start recency (`recencyAt`, falling back to `updatedAt`),
      // and fall back to immutable `matter.createdAt` for newly created empty matters.
      const directRecencyTs = directSessionRecencyTs || (matter?.createdAt ?? '');

      let hasUnread = directUnread;
      let containsSelected = directSelected;
      let recencyTs = directRecencyTs;
      let childHot = false;
      let hasSubtreeBindings = directBindings.length > 0;
      for (const child of matterModel.childrenByParent.get(matterId) ?? []) {
        const cm = visit(child.id, stack);
        sessions += cm.stats.sessions;
        active += cm.stats.active;
        running += cm.stats.running;
        needsHuman += cm.stats.needsHuman;
        activeDelegations += cm.stats.activeDelegations;
        if (cm.hasUnread) hasUnread = true;
        if (cm.containsSelected) containsSelected = true;
        recencyTs = maxTimestamp(recencyTs, cm.recencyTs);
        if (cm.subtreeHot) childHot = true;
        if (cm.hasSubtreeBindings) hasSubtreeBindings = true;
      }

      // Omit `directSelected` so opening a cold matter inside a collapsed fold highlights it in-place
      // instead of teleporting the card in and out of the main list.
      const directHot =
        pinnedOrder.has(matterId) ||
        hasUnarchivedCoordinator ||
        directLive ||
        directUnread ||
        isRecentTimestamp(directRecencyTs, nowMs);
      const meta: MatterTreeMeta = {
        stats: {
          sessions,
          active,
          running,
          needsHuman,
          activeDelegations,
          matchesSearch: true,
        },
        hasUnread,
        containsSelected,
        recencyTs,
        directHot,
        subtreeHot: directHot || childHot || needsHuman > 0 || running > 0,
        hasSubtreeBindings,
      };
      map.set(matterId, meta);
      stack.delete(matterId);
      return meta;
    };

    for (const r of rootMatters) visit(r.id);
    return map;
  }, [
    matterModel,
    rootMatters,
    allById,
    dismissals,
    selectedSessionId,
    coordReadAt,
    pinnedOrder,
    catalogLoading,
    nowMs,
  ]);

  // Stable navigation order: pinned first (explicit order), then latest turn-start recency DESC.
  // Live state (attention/unread/running) is surfaced via badges and triage tabs, never by jumping cards.
  const compareMatters = (a: Matter, b: Matter): number => {
    const aPin = pinnedOrder.get(a.id);
    const bPin = pinnedOrder.get(b.id);
    if (aPin !== undefined || bPin !== undefined) {
      if (aPin === undefined) return 1;
      if (bPin === undefined) return -1;
      return aPin - bPin;
    }
    if (orderMode === 'fixed') {
      return compareMattersFixed(a, b);
    }
    const ma = metaById.get(a.id);
    const mb = metaById.get(b.id);
    return (
      compareMatterTimestamps(mb?.recencyTs ?? b.createdAt, ma?.recencyTs ?? a.createdAt) ||
      compareMatterTimestamps(b.createdAt, a.createdAt) ||
      a.title.localeCompare(b.title)
    );
  };

  const { hotRoots, coldRoots } = useMemo(() => {
    const sorted = [...rootMatters].sort(compareMatters);
    const hot = sorted.filter((r) => metaById.get(r.id)?.subtreeHot);
    if (hot.length > 0 || sorted.length === 0) {
      const hotSet = new Set(hot.map((r) => r.id));
      return { hotRoots: hot, coldRoots: sorted.filter((r) => !hotSet.has(r.id)) };
    }
    // Graceful fallback when every matter is older than 24h: keep the latest 3 visible.
    return {
      hotRoots: sorted.slice(0, FALLBACK_HOT_ROOT_COUNT),
      coldRoots: sorted.slice(FALLBACK_HOT_ROOT_COUNT),
    };
  }, [rootMatters, metaById, pinnedOrder, orderMode]);

  // Bound default auto-expanded passive roots on large workspaces so DOM/menu work stays O(active).
  const defaultExpandedRootIds = useMemo(() => {
    const set = new Set<string>();
    let passiveCount = 0;
    for (const r of hotRoots) {
      const m = metaById.get(r.id);
      const isUrgentOrPinned =
        pinnedOrder.has(r.id) ||
        Boolean(m?.containsSelected) ||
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

  function togglePin(matterId: string) {
    const latest = readStorageStringList(PINNED_MATTERS_STORAGE_KEY);
    const exists = latest.includes(matterId);
    const next = exists ? latest.filter((id) => id !== matterId) : [matterId, ...latest];
    writeStorageStringList(PINNED_MATTERS_STORAGE_KEY, next);
    setPinnedIds(next);
  }

  function isMatterExpanded(matterId: string, defaultExpanded: boolean): boolean {
    return expandedOverrides[matterId] !== undefined
      ? expandedOverrides[matterId]
      : defaultExpanded;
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

  function formatDelegationSummary(entries: readonly DelegatedChildEntry[]): string {
    let needsHuman = 0;
    let waitingApproval = 0;
    let waitingInput = 0;
    let reviewing = 0;
    let running = 0;
    let activeIdle = 0;
    let completed = 0;
    for (const { session, delegation } of entries) {
      const status = classifyDelegationStatus(delegation, session);
      if (status === 'needs-human') needsHuman += 1;
      else if (status === 'waiting-approval') waitingApproval += 1;
      else if (status === 'waiting-input') waitingInput += 1;
      else if (status === 'running') running += 1;
      else if (status === 'reviewing') reviewing += 1;
      else if (status === 'managed-idle') activeIdle += 1;
      else if (status === 'completed') completed += 1;
    }
    const parts: string[] = [];
    if (needsHuman > 0) parts.push(isEn ? `${needsHuman} decision` : `${needsHuman} 待拍板`);
    if (waitingApproval > 0) {
      parts.push(isEn ? `${waitingApproval} approval` : `${waitingApproval} 待审批`);
    }
    if (waitingInput > 0) {
      parts.push(isEn ? `${waitingInput} input` : `${waitingInput} 待输入`);
    }
    if (running > 0) parts.push(isEn ? `${running} running` : `${running} 运行中`);
    if (reviewing > 0) parts.push(isEn ? `${reviewing} review` : `${reviewing} 待验收`);
    if (activeIdle > 0) parts.push(isEn ? `${activeIdle} active` : `${activeIdle} 托管中`);
    if (completed > 0) parts.push(isEn ? `${completed} done` : `${completed} 已完成`);
    const head = isEn
      ? `${entries.length} child task${entries.length > 1 ? 's' : ''}`
      : `${entries.length} 个子任务`;
    return parts.length > 0 ? `${head} · ${parts.join(' · ')}` : head;
  }

  function renderDirectSessions(matterId: string): ReactNode {
    const bindings = (matterModel.bindingsByMatter.get(matterId) ?? []).filter((b) =>
      filteredById.has(b.sessionId),
    );
    if (bindings.length === 0) return null;

    const bindingById = new Map(bindings.map((b) => [b.sessionId, b]));
    const activeBindings: MatterSessionBinding[] = [];
    const historyBindings: MatterSessionBinding[] = [];
    const focusVisibleIds = new Set<string>();
    for (const b of bindings) {
      const s = filteredById.get(b.sessionId);
      if (!s) continue;
      const del = getDelegationForBinding(matterModel, b);
      if (
        isFocusVisibleSession(s, b, del, matterModel.needsHumanMatterChildKeys, dismissals, nowMs)
      ) {
        activeBindings.push(b);
        focusVisibleIds.add(b.sessionId);
      } else {
        historyBindings.push(b);
      }
    }

    // Resolve at most ONE canonical parent delegation per child session within this matter:
    // `delegationByMatterChild` already prioritizes live delegations over historical terminal ones.
    // Apply live edges first, then historical completed edges only if they never introduce a cycle.
    const parentEdgeByChild = new Map<string, MatterDelegation>();
    const candidateEdges: MatterDelegation[] = [];
    for (const b of bindings) {
      const del = getDelegationForBinding(matterModel, b);
      if (!del || del.status === 'cancelled') continue;
      if (del.supervisorSessionId === b.sessionId) continue;
      if (!bindingById.has(del.supervisorSessionId)) continue;
      // Only attach under an active supervisor so archived/history supervisors never swallow live work.
      if (!focusVisibleIds.has(del.supervisorSessionId)) continue;
      candidateEdges.push(del);
    }
    candidateEdges.sort((a, b) => Number(isLiveDelegation(b)) - Number(isLiveDelegation(a)));

    const createsCycle = (childId: string, supervisorId: string): boolean => {
      let cur: string | undefined = supervisorId;
      const seen = new Set<string>();
      while (cur && !seen.has(cur)) {
        if (cur === childId) return true;
        seen.add(cur);
        cur = parentEdgeByChild.get(cur)?.supervisorSessionId;
      }
      return false;
    };

    for (const edge of candidateEdges) {
      if (parentEdgeByChild.has(edge.childSessionId)) continue;
      if (createsCycle(edge.childSessionId, edge.supervisorSessionId)) continue;
      parentEdgeByChild.set(edge.childSessionId, edge);
    }

    // Build flat child lists per top-level active supervisor; every child belongs to at most one supervisor.
    const directChildrenBySup = new Map<string, MatterDelegation[]>();
    for (const edge of parentEdgeByChild.values()) {
      const list = directChildrenBySup.get(edge.supervisorSessionId) ?? [];
      list.push(edge);
      directChildrenBySup.set(edge.supervisorSessionId, list);
    }

    const topActive = activeBindings
      .filter((b) => !parentEdgeByChild.has(b.sessionId))
      .sort((a, b) => {
        if (a.role !== b.role) return a.role === 'coordinator' ? -1 : 1;
        const sa = filteredById.get(a.sessionId);
        const sb = filteredById.get(b.sessionId);
        return (
          compareMatterTimestamps(sb ? sessionRecencyAt(sb) : '', sa ? sessionRecencyAt(sa) : '') ||
          a.sessionId.localeCompare(b.sessionId)
        );
      });

    const renderedIds = new Set<string>();
    const collectSubtreeEntries = (supId: string): DelegatedChildEntry[] => {
      const out: DelegatedChildEntry[] = [];
      const queue = [...(directChildrenBySup.get(supId) ?? [])];
      while (queue.length > 0) {
        const del = queue.shift()!;
        const cid = del.childSessionId;
        if (renderedIds.has(cid)) continue;
        const childSession = filteredById.get(cid);
        if (!childSession) continue;
        renderedIds.add(cid);
        out.push({
          session: childSession,
          binding: bindingById.get(cid),
          delegation: del,
          muted: !focusVisibleIds.has(cid),
        });
        const nested = directChildrenBySup.get(cid);
        if (nested) queue.push(...nested);
      }
      return out;
    };

    const topClusters: Array<{
      binding: MatterSessionBinding;
      session: Session;
      delEntries: DelegatedChildEntry[];
    }> = [];
    for (const b of topActive) {
      if (renderedIds.has(b.sessionId)) continue;
      const s = filteredById.get(b.sessionId);
      if (!s) continue;
      renderedIds.add(b.sessionId);
      topClusters.push({
        binding: b,
        session: s,
        delEntries: collectSubtreeEntries(b.sessionId),
      });
    }

    const nonDelegatedHistory = historyBindings
      .filter((b) => !renderedIds.has(b.sessionId))
      .sort((a, b) => {
        const sa = filteredById.get(a.sessionId);
        const sb = filteredById.get(b.sessionId);
        return (
          compareMatterTimestamps(sb ? sessionRecencyAt(sb) : '', sa ? sessionRecencyAt(sa) : '') ||
          a.sessionId.localeCompare(b.sessionId)
        );
      });

    const histOpen = !!historyExpanded[matterId];

    return (
      <>
        {topClusters.map(({ binding: b, session: s, delEntries }) => {
          const isCoord = b.role === 'coordinator';
          const unread = isCoord && isCoordinatorUnread(b, coordReadAt);
          const hasSelectedChild = delEntries.some(
            (entry) => entry.session.id === selectedSessionId,
          );
          const hasUrgentOrSelectedChild =
            hasSelectedChild ||
            delEntries.some((entry) => entry.delegation.status === 'needs-human');
          const delOpen =
            childrenExpanded[s.id] !== undefined
              ? childrenExpanded[s.id]
              : hasUrgentOrSelectedChild;
          const hiddenSelectedChild = !delOpen && hasSelectedChild;

          return (
            <div key={s.id} className="matter-pt-session-cluster">
              <ul className="session-list">
                {renderSessionItem(s, {
                  binding: b,
                  role: b.role,
                  replyPreview: isCoord ? b.lastReplyPreview : undefined,
                  unread,
                  onRowClick: isCoord ? () => markCoordinatorRead(s.id) : undefined,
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
                    onClick={() => toggleChildrenExpanded(s.id, delOpen)}
                  >
                    <Icon name="gitBranch" size={11} />
                    <span className="matter-pt-child-strip-text">
                      {formatDelegationSummary(delEntries)}
                    </span>
                    {hiddenSelectedChild && renderActiveClue()}
                    <span className="matter-pt-child-strip-chev" aria-hidden="true">
                      <Icon name={delOpen ? 'chevronDown' : 'chevronRight'} size={11} />
                    </span>
                  </button>
                  {delOpen && (
                    <ul className="session-list">
                      {delEntries.map(({ session: child, binding: cb, delegation, muted }) =>
                        renderSessionItem(child, {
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
              !histOpen && nonDelegatedHistory.some((b) => b.sessionId === selectedSessionId);
            return (
              <div className="matter-history-group">
                <button
                  type="button"
                  className={
                    'matter-history-toggle' + (hiddenSelectedHistory ? ' has-hidden-selected' : '')
                  }
                  data-testid="matter-history-toggle"
                  aria-expanded={histOpen}
                  onClick={() => toggleHistory(matterId)}
                >
                  <Icon name={histOpen ? 'chevronDown' : 'chevronRight'} size={12} />
                  <span>{isEn ? 'Completed & History' : '已完成与历史'}</span>
                  {hiddenSelectedHistory && renderActiveClue()}
                  <span className="matter-node-count">{nonDelegatedHistory.length}</span>
                </button>
                {histOpen && (
                  <ul className="session-list">
                    {nonDelegatedHistory.map((b) => {
                      const s = filteredById.get(b.sessionId);
                      if (!s) return null;
                      return renderSessionItem(s, { binding: b, role: b.role, muted: true });
                    })}
                  </ul>
                )}
              </div>
            );
          })()}
      </>
    );
  }

  function renderActiveClue() {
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

  function renderSignals(meta?: MatterTreeMeta, collapsed = false) {
    if (!meta) return null;
    const { stats, hasUnread, containsSelected } = meta;
    const showActiveClue = collapsed && containsSelected;
    return (
      <span className="matter-pt-signals">
        {showActiveClue && renderActiveClue()}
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
  }

  function renderHoverActions(matter: Matter) {
    const isPinned = pinnedOrder.has(matter.id);
    const isArchiving = archivingMatterId === matter.id;
    return (
      <span className="matter-pt-hover-actions">
        <button
          type="button"
          className={'matter-pt-icon-btn' + (isPinned ? ' is-pinned' : '')}
          data-testid={`matter-pt-pin-${matter.id}`}
          title={isPinned ? (isEn ? 'Unpin' : '取消置顶') : isEn ? 'Pin to top' : '置顶'}
          aria-label={
            isPinned ? (isEn ? 'Unpin matter' : '取消置顶') : isEn ? 'Pin matter' : '置顶'
          }
          onClick={(e) => {
            e.stopPropagation();
            togglePin(matter.id);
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
            createSession(matter.id, 'coordinator');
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
            open(matter.id);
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
            void handleArchiveMatter(matter.id);
          }}
        >
          <Icon name="archive" size={12} />
        </button>
      </span>
    );
  }

  function renderSubMatterNode(sub: Matter, depth: number): ReactNode {
    const meta = metaById.get(sub.id);
    const defaultOpen = Boolean(meta?.directHot || meta?.containsSelected);
    const expanded = isMatterExpanded(sub.id, defaultOpen);
    const isPinned = pinnedOrder.has(sub.id);
    const childMatters = [...(matterModel.childrenByParent.get(sub.id) ?? [])].sort(compareMatters);
    const hotChildren = childMatters.filter((c) => metaById.get(c.id)?.subtreeHot);
    const coldChildren = childMatters.filter((c) => !metaById.get(c.id)?.subtreeHot);
    const coldOpen = !!coldExpandedByParent[sub.id];
    const directSessions = expanded ? renderDirectSessions(sub.id) : null;

    return (
      <div
        key={sub.id}
        className="matter-pt-sub"
        data-testid="matter-node"
        data-matter-id={sub.id}
        data-parallel-matter-id={sub.id}
      >
        <div className="matter-pt-sub-head">
          <button
            type="button"
            className="matter-pt-chevron"
            aria-expanded={expanded}
            aria-label={expanded ? (isEn ? 'Collapse' : '收起') : isEn ? 'Expand' : '展开'}
            onClick={() => toggleMatterExpanded(sub.id, expanded)}
          >
            <Icon name={expanded ? 'chevronDown' : 'chevronRight'} size={12} />
          </button>
          <button
            type="button"
            className="matter-pt-title-btn"
            title={sub.summary || sub.title}
            onClick={() => toggleMatterExpanded(sub.id, expanded)}
          >
            <span className="matter-pt-folder-icon" aria-hidden="true">
              <Icon name={isPinned ? 'pin' : expanded ? 'folderOpen' : 'folder'} size={12} />
            </span>
            <span className="matter-pt-title-text">{sub.title}</span>
          </button>
          {renderSignals(meta, !expanded)}
          {renderHoverActions(sub)}
          <button
            type="button"
            className="matter-pt-more-btn"
            data-testid={`matter-pt-more-${sub.id}`}
            aria-label={isEn ? `Actions for ${sub.title}` : `「${sub.title}」更多操作`}
            onClick={(e) => {
              e.stopPropagation();
              setActionSheetMatterId(sub.id);
            }}
          >
            <Icon name="moreHorizontal" size={14} />
          </button>
        </div>

        {expanded && (
          <div className="matter-pt-branch">
            {directSessions}
            {hotChildren.map((c) => renderSubMatterNode(c, depth + 1))}
            {coldChildren.length > 0 && (
              <>
                <button
                  type="button"
                  className="matter-pt-cold-inline"
                  data-testid={`matter-pt-cold-toggle-${sub.id}`}
                  aria-expanded={coldOpen}
                  onClick={() => toggleColdParent(sub.id)}
                >
                  <Icon name={coldOpen ? 'chevronDown' : 'chevronRight'} size={11} />
                  <span>
                    {isEn
                      ? `${coldChildren.length} quiet sub-matter${coldChildren.length > 1 ? 's' : ''}`
                      : `${coldChildren.length} 个近期未动子事项`}
                  </span>
                </button>
                {coldOpen && coldChildren.map((c) => renderSubMatterNode(c, depth + 1))}
              </>
            )}
            {!directSessions &&
              (catalogLoading
                ? (childMatters.length === 0 || Boolean(meta?.hasSubtreeBindings)) && (
                    <MatterSessionsLoading isEn={isEn} compact />
                  )
                : childMatters.length === 0 && (
                    <p className="matter-pt-empty-inline">
                      {isEn ? 'No sessions yet' : '暂无会话'}
                    </p>
                  ))}
          </div>
        )}
      </div>
    );
  }

  function renderRootMatterCard(matter: Matter, defaultExpanded: boolean): ReactNode {
    const meta = metaById.get(matter.id);
    const expanded = isMatterExpanded(matter.id, defaultExpanded);
    const isPinned = pinnedOrder.has(matter.id);
    const childMatters = [...(matterModel.childrenByParent.get(matter.id) ?? [])].sort(
      compareMatters,
    );
    const hotSub = childMatters.filter((c) => metaById.get(c.id)?.subtreeHot);
    const coldSub = childMatters.filter((c) => !metaById.get(c.id)?.subtreeHot);
    const coldOpen = !!coldExpandedByParent[matter.id];
    const directSessions = expanded ? renderDirectSessions(matter.id) : null;

    return (
      <section
        key={matter.id}
        className={'matter-pt-card' + (expanded ? ' is-expanded' : '')}
        data-testid="matter-node"
        data-matter-id={matter.id}
        data-parallel-matter-id={matter.id}
      >
        <div className="matter-pt-root-head">
          <button
            type="button"
            className="matter-pt-chevron"
            aria-expanded={expanded}
            aria-label={expanded ? (isEn ? 'Collapse' : '收起') : isEn ? 'Expand' : '展开'}
            onClick={() => toggleMatterExpanded(matter.id, expanded)}
          >
            <Icon name={expanded ? 'chevronDown' : 'chevronRight'} size={12} />
          </button>
          <button
            type="button"
            className="matter-pt-title-btn"
            title={matter.summary || matter.title}
            onClick={() => toggleMatterExpanded(matter.id, expanded)}
          >
            <span className="matter-pt-folder-icon" aria-hidden="true">
              <Icon name={isPinned ? 'pin' : expanded ? 'folderOpen' : 'folder'} size={13} />
            </span>
            <span className="matter-pt-title-text">{matter.title}</span>
          </button>
          {renderSignals(meta, !expanded)}
          {renderHoverActions(matter)}
          <button
            type="button"
            className="matter-pt-more-btn"
            data-testid={`matter-pt-more-${matter.id}`}
            aria-label={isEn ? `Actions for ${matter.title}` : `「${matter.title}」更多操作`}
            onClick={(e) => {
              e.stopPropagation();
              setActionSheetMatterId(matter.id);
            }}
          >
            <Icon name="moreHorizontal" size={14} />
          </button>
        </div>

        {expanded && (
          <div className="matter-pt-card-body">
            <div className="matter-pt-branch">
              {directSessions}
              {hotSub.map((sub) => renderSubMatterNode(sub, 1))}
              {coldSub.length > 0 && (
                <>
                  <button
                    type="button"
                    className="matter-pt-cold-inline"
                    data-testid={`matter-pt-cold-toggle-${matter.id}`}
                    aria-expanded={coldOpen}
                    onClick={() => toggleColdParent(matter.id)}
                  >
                    <Icon name={coldOpen ? 'chevronDown' : 'chevronRight'} size={11} />
                    <span>
                      {isEn
                        ? `${coldSub.length} quiet sub-matter${coldSub.length > 1 ? 's' : ''}`
                        : `${coldSub.length} 个近期未动子事项`}
                    </span>
                  </button>
                  {coldOpen && coldSub.map((sub) => renderSubMatterNode(sub, 1))}
                </>
              )}
              {!directSessions &&
                (catalogLoading
                  ? (childMatters.length === 0 || Boolean(meta?.hasSubtreeBindings)) && (
                      <MatterSessionsLoading isEn={isEn} compact />
                    )
                  : childMatters.length === 0 && (
                      <p className="matter-pt-empty-inline">
                        {isEn ? 'No sessions yet' : '暂无会话'}
                      </p>
                    ))}
            </div>
          </div>
        )}
      </section>
    );
  }

  const sheetMatter = actionSheetMatterId ? matterModel.matterById.get(actionSheetMatterId) : null;
  const sheetParent = sheetMatter?.parentId
    ? matterModel.matterById.get(sheetMatter.parentId)
    : undefined;
  const sheetPinned = sheetMatter ? pinnedOrder.has(sheetMatter.id) : false;

  return (
    <div ref={rootRef} className="matter-pt-root" data-testid="matter-parallel-tree">
      <div className="matter-pt-list">
        {hotRoots.map((r) => renderRootMatterCard(r, defaultExpandedRootIds.has(r.id)))}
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
              {!standaloneHotExpanded && standaloneHot.containsSelected && renderActiveClue()}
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
            <div className="matter-pt-list">
              {coldRoots.map((r) => renderRootMatterCard(r, false))}
            </div>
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
