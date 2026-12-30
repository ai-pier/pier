import { sessionRecencyAt, type Session } from '@ai-pier/core';
import {
  compareMatterTimestamps,
  type Matter,
  type MatterDelegation,
  type MatterSessionBinding,
} from '../model.ts';
import {
  classifyDelegationStatus,
  getDelegationForBinding,
  isCoordinatorUnread,
  isFocusVisibleSession,
  isLiveDelegation,
  isLiveRunning,
  isMatterSessionAttention,
  maxTimestamp,
  type MatterModel,
  type SubtreeStats,
} from './sidebar-model.ts';
import { compareMattersFixed, type MatterOrderMode } from './matter-order.ts';

const HOT_WINDOW_MS = 24 * 60 * 60 * 1000;
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

export interface MatterTreeMeta {
  readonly stats: SubtreeStats;
  readonly hasUnread: boolean;
  readonly recencyTs: string;
  readonly directHot: boolean;
  readonly subtreeHot: boolean;
  readonly hasSubtreeBindings: boolean;
}

export interface DelegatedChildEntry {
  readonly session: Session;
  readonly binding?: MatterSessionBinding;
  readonly delegation: MatterDelegation;
  readonly muted: boolean;
}

export interface DirectSessionCluster {
  readonly binding: MatterSessionBinding;
  readonly session: Session;
  readonly delEntries: readonly DelegatedChildEntry[];
}

export interface DirectSessionLayout {
  readonly topClusters: readonly DirectSessionCluster[];
  readonly nonDelegatedHistory: readonly MatterSessionBinding[];
}

export interface SortedMatterChildren {
  readonly all: readonly Matter[];
  readonly hot: readonly Matter[];
  readonly cold: readonly Matter[];
}

interface CachedNodeEntry {
  readonly matter: Matter | undefined;
  readonly directBindings: readonly MatterSessionBinding[];
  readonly directSessions: readonly (Session | undefined)[];
  readonly directDelegations: readonly (MatterDelegation | undefined)[];
  readonly directUnreadFlags: readonly boolean[];
  readonly directDismissals: readonly (string | undefined)[];
  readonly pinned: boolean;
  readonly catalogLoading: boolean;
  readonly nowBucket: number;
  readonly childMetas: readonly MatterTreeMeta[];
  readonly meta: MatterTreeMeta;
}

export interface MatterTreeMetaCache {
  readonly nodes: Map<string, CachedNodeEntry>;
  recomputeRuns: number;
  lastRecomputedNodeCount: number;
}

export function createMatterTreeMetaCache(): MatterTreeMetaCache {
  return {
    nodes: new Map(),
    recomputeRuns: 0,
    lastRecomputedNodeCount: 0,
  };
}

function isRecentTimestamp(ts: string, nowMs: number): boolean {
  if (!ts) return false;
  const parsed = Date.parse(ts);
  return !Number.isNaN(parsed) && nowMs - parsed <= HOT_WINDOW_MS;
}

function shallowArrayEqual<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

const EMPTY_CYCLE_META: MatterTreeMeta = {
  stats: {
    sessions: 0,
    active: 0,
    running: 0,
    needsHuman: 0,
    activeDelegations: 0,
    matchesSearch: true,
  },
  hasUnread: false,
  recencyTs: '',
  directHot: false,
  subtreeHot: false,
  hasSubtreeBindings: false,
};

export interface IncrementalMetaInput {
  matterModel: MatterModel;
  rootMatters: readonly Matter[];
  allById: ReadonlyMap<string, Session>;
  dismissals?: Readonly<Record<string, string>>;
  coordReadAt: Readonly<Record<string, string>>;
  pinnedOrder: ReadonlyMap<string, number>;
  catalogLoading: boolean;
  nowMs: number;
}

/**
 * Incremental post-order tree statistics computation.
 * Decoupled from `selectedSessionId` so switching sessions never triggers stats recomputation.
 * Nodes whose direct session/delegation inputs and child metas are unchanged reuse their
 * previous `MatterTreeMeta` reference so memoized branches skip re-rendering.
 */
export function computeIncrementalTreeMeta(
  cache: MatterTreeMetaCache,
  input: IncrementalMetaInput,
): Map<string, MatterTreeMeta> {
  const {
    matterModel,
    rootMatters,
    allById,
    dismissals,
    coordReadAt,
    pinnedOrder,
    catalogLoading,
    nowMs,
  } = input;
  // Quantize nowMs to 1-minute buckets for hot-window stability across renders.
  const nowBucket = Math.floor(nowMs / 60_000);
  const result = new Map<string, MatterTreeMeta>();
  const nextCacheNodes = new Map<string, CachedNodeEntry>();
  let recomputedNodes = 0;

  const visit = (matterId: string, stack: Set<string>): MatterTreeMeta => {
    const existing = result.get(matterId);
    if (existing) return existing;
    if (stack.has(matterId)) return EMPTY_CYCLE_META;
    stack.add(matterId);

    const matter = matterModel.matterById.get(matterId);
    const directBindings = matterModel.bindingsByMatter.get(matterId) ?? [];
    const children = matterModel.childrenByParent.get(matterId) ?? [];
    const childMetas: MatterTreeMeta[] = [];
    for (const child of children) {
      childMetas.push(visit(child.id, stack));
    }

    const directSessions: (Session | undefined)[] = new Array(directBindings.length);
    const directDelegations: (MatterDelegation | undefined)[] = new Array(directBindings.length);
    const directUnreadFlags: boolean[] = new Array(directBindings.length);
    const directDismissals: (string | undefined)[] = new Array(directBindings.length);

    for (let i = 0; i < directBindings.length; i += 1) {
      const b = directBindings[i];
      directSessions[i] = allById.get(b.sessionId);
      directDelegations[i] = getDelegationForBinding(matterModel, b);
      directUnreadFlags[i] =
        b.role === 'coordinator' &&
        b.workState !== 'archived' &&
        isCoordinatorUnread(b, coordReadAt);
      directDismissals[i] = dismissals?.[b.sessionId];
    }

    const pinned = pinnedOrder.has(matterId);
    const prev = cache.nodes.get(matterId);
    if (
      prev &&
      prev.matter === matter &&
      prev.pinned === pinned &&
      prev.catalogLoading === catalogLoading &&
      prev.nowBucket === nowBucket &&
      shallowArrayEqual(prev.directBindings, directBindings) &&
      shallowArrayEqual(prev.directSessions, directSessions) &&
      shallowArrayEqual(prev.directDelegations, directDelegations) &&
      shallowArrayEqual(prev.directUnreadFlags, directUnreadFlags) &&
      shallowArrayEqual(prev.directDismissals, directDismissals) &&
      shallowArrayEqual(prev.childMetas, childMetas)
    ) {
      nextCacheNodes.set(matterId, prev);
      result.set(matterId, prev.meta);
      stack.delete(matterId);
      return prev.meta;
    }

    recomputedNodes += 1;
    let sessions = 0;
    let active = 0;
    let running = 0;
    let needsHuman = 0;
    let activeDelegations = 0;
    let directUnread = false;
    let directSessionRecencyTs = '';
    let directLive = false;
    let hasUnarchivedCoordinator = false;

    for (let i = 0; i < directBindings.length; i += 1) {
      const b = directBindings[i];
      const s = directSessions[i];
      if (!s) {
        if (catalogLoading && b.role === 'coordinator' && b.workState !== 'archived') {
          hasUnarchivedCoordinator = true;
        }
        continue;
      }
      sessions += 1;
      const del = directDelegations[i];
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
      if (b.role === 'coordinator' && b.workState !== 'archived') {
        hasUnarchivedCoordinator = true;
        if (directUnreadFlags[i]) directUnread = true;
      }
      directSessionRecencyTs = maxTimestamp(directSessionRecencyTs, sessionRecencyAt(s));
      if (sRunning || sAttention || sLiveDel) {
        directLive = true;
      }
    }

    const directRecencyTs = directSessionRecencyTs || (matter?.createdAt ?? '');
    let hasUnread = directUnread;
    let recencyTs = directRecencyTs;
    let childHot = false;
    let hasSubtreeBindings = directBindings.length > 0;

    for (const cm of childMetas) {
      sessions += cm.stats.sessions;
      active += cm.stats.active;
      running += cm.stats.running;
      needsHuman += cm.stats.needsHuman;
      activeDelegations += cm.stats.activeDelegations;
      if (cm.hasUnread) hasUnread = true;
      recencyTs = maxTimestamp(recencyTs, cm.recencyTs);
      if (cm.subtreeHot) childHot = true;
      if (cm.hasSubtreeBindings) hasSubtreeBindings = true;
    }

    const directHot =
      pinned ||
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
      recencyTs,
      directHot,
      subtreeHot: directHot || childHot || needsHuman > 0 || running > 0,
      hasSubtreeBindings,
    };

    nextCacheNodes.set(matterId, {
      matter,
      directBindings,
      directSessions,
      directDelegations,
      directUnreadFlags,
      directDismissals,
      pinned,
      catalogLoading,
      nowBucket,
      childMetas,
      meta,
    });
    result.set(matterId, meta);
    stack.delete(matterId);
    return meta;
  };

  for (const r of rootMatters) {
    visit(r.id, new Set<string>());
  }

  cache.nodes.clear();
  for (const [id, entry] of nextCacheNodes) {
    cache.nodes.set(id, entry);
  }
  cache.recomputeRuns += 1;
  cache.lastRecomputedNodeCount = recomputedNodes;
  return result;
}

/**
 * O(depth) computation of the set of matter IDs containing `selectedSessionId`
 * (the owning matter(s) and all of their ancestors).
 */
export function computeSelectedMatterPath(
  matterModel: MatterModel,
  selectedSessionId?: string,
): ReadonlySet<string> {
  if (!selectedSessionId) return EMPTY_STRING_SET;
  const directBinding = matterModel.bindingBySession.get(selectedSessionId);
  const path = new Set<string>();

  const addWithAncestors = (matterId: string) => {
    let cur: string | undefined = matterId;
    while (cur && !path.has(cur)) {
      path.add(cur);
      const matter = matterModel.matterById.get(cur);
      cur =
        matter?.parentId && matterModel.matterById.has(matter.parentId)
          ? matter.parentId
          : undefined;
    }
  };

  if (directBinding && matterModel.matterById.has(directBinding.matterId)) {
    addWithAncestors(directBinding.matterId);
  } else {
    // Fallback for unfocused/historical bindings not indexed in `bindingBySession`.
    for (const [matterId, bindings] of matterModel.bindingsByMatter) {
      if (bindings.some((b) => b.sessionId === selectedSessionId)) {
        addWithAncestors(matterId);
      }
    }
  }

  return path.size > 0 ? path : EMPTY_STRING_SET;
}

export function compareTreeMatters(
  a: Matter,
  b: Matter,
  metaById: ReadonlyMap<string, MatterTreeMeta>,
  pinnedOrder: ReadonlyMap<string, number>,
  orderMode: MatterOrderMode,
): number {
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
}

export function buildSortedChildrenMap(
  matterModel: MatterModel,
  metaById: ReadonlyMap<string, MatterTreeMeta>,
  pinnedOrder: ReadonlyMap<string, number>,
  orderMode: MatterOrderMode,
): Map<string, SortedMatterChildren> {
  const out = new Map<string, SortedMatterChildren>();
  for (const [parentId, children] of matterModel.childrenByParent) {
    if (parentId === '__root__' || children.length === 0) continue;
    const sorted = [...children].sort((a, b) =>
      compareTreeMatters(a, b, metaById, pinnedOrder, orderMode),
    );
    const hot: Matter[] = [];
    const cold: Matter[] = [];
    for (const c of sorted) {
      if (metaById.get(c.id)?.subtreeHot) hot.push(c);
      else cold.push(c);
    }
    out.set(parentId, { all: sorted, hot, cold });
  }
  return out;
}

export function buildDirectSessionLayout(
  matterId: string,
  matterModel: MatterModel,
  filteredById: ReadonlyMap<string, Session>,
  dismissals: Readonly<Record<string, string>> | undefined,
  nowMs: number,
): DirectSessionLayout | null {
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

  const parentEdgeByChild = new Map<string, MatterDelegation>();
  const candidateEdges: MatterDelegation[] = [];
  for (const b of bindings) {
    const del = getDelegationForBinding(matterModel, b);
    if (!del || del.status === 'cancelled') continue;
    if (del.supervisorSessionId === b.sessionId) continue;
    if (!bindingById.has(del.supervisorSessionId)) continue;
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

  const topClusters: DirectSessionCluster[] = [];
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

  return { topClusters, nonDelegatedHistory };
}

export function formatDelegationSummary(
  entries: readonly DelegatedChildEntry[],
  isEn: boolean,
): string {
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
