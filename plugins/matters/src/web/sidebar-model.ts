import type { Session } from '@ai-pier/core';
import type { SidebarSessionPill } from '@ai-pier/core/plugin';
import {
  compareMatterTimestamps,
  type DelegationStatus,
  type Matter,
  type MatterDelegation,
  type MatterSessionBinding,
  type MatterWorkspaceSnapshot,
} from '../model.ts';
import { pickPreferredDelegation } from '../delegation-precedence.ts';
import { compareMattersFixed } from './matter-order.ts';
import {
  isActiveCoordinatorSession,
  isFocusVisibleSession,
  isLiveAttention,
  isLiveDelegation,
  isLiveRunning,
  isMatterSessionAttention,
  isSessionBusy,
} from './session-visibility.ts';
export {
  isActiveBlockingAttention,
  isActiveCoordinatorSession,
  isExplicitlySettledMember,
  isFocusVisibleSession,
  isLiveAttention,
  isLiveDelegation,
  isLiveRunning,
  isMatterSessionAttention,
  isSessionBusy,
} from './session-visibility.ts';
export const STANDALONE_SCOPE = '__standalone__';
export const COORDINATORS_SCOPE = '__coordinators__';
export function maxTimestamp(a?: string, b?: string): string {
  if (!a) return b ?? '';
  if (!b) return a;
  return compareMatterTimestamps(a, b) >= 0 ? a : b;
}

export function isCoordinatorUnread(
  binding: MatterSessionBinding,
  readMap: Readonly<Record<string, string>>,
): boolean {
  if (binding.role !== 'coordinator' || !binding.lastReplyAt) return false;
  const cursor = readMap[binding.sessionId];
  if (!cursor) return false;
  return compareMatterTimestamps(binding.lastReplyAt, cursor) > 0;
}

export const delegationShortLabel: Record<DelegationStatus, { zh: string; en: string }> = {
  active: { zh: '托管中', en: 'Active' },
  reviewing: { zh: '待验收', en: 'Review' },
  'waiting-approval': { zh: '待审批', en: 'Approval' },
  'needs-human': { zh: '待拍板', en: 'Decision' },
  'paused-by-human': { zh: '人工接管', en: 'Paused' },
  completed: { zh: '已完成', en: 'Done' },
  cancelled: { zh: '已取消', en: 'Cancelled' },
};

export function delegationPillTone(status: DelegationStatus): SidebarSessionPill['tone'] {
  if (status === 'active') return 'active';
  if (status === 'reviewing' || status === 'waiting-approval') return 'warning';
  if (status === 'needs-human') return 'danger';
  if (status === 'completed' || status === 'cancelled') return 'muted';
  return 'neutral';
}

export function model(mattersWorkspace: MatterWorkspaceSnapshot) {
  const activeMatters = (mattersWorkspace?.matters ?? []).filter((m) => m.status === 'active');
  const matterById = new Map<string, Matter>(activeMatters.map((m) => [m.id, m]));
  const childrenByParent = new Map<string, Matter[]>();
  for (const m of activeMatters) {
    const parentKey = m.parentId && matterById.has(m.parentId) ? m.parentId : '__root__';
    const list = childrenByParent.get(parentKey) ?? [];
    list.push(m);
    childrenByParent.set(parentKey, list);
  }
  for (const siblings of childrenByParent.values()) {
    siblings.sort(compareMattersFixed);
  }
  const pilotEnabled =
    mattersWorkspace?.experimental?.enabled && mattersWorkspace.experimental.autoGroupEnabled;
  const coordinatorIds = new Set(pilotEnabled ? mattersWorkspace.unboundCoordinatorIds : []);
  // The active, focused tree is only a subset of all sessions that belong to matters.
  const nonStandaloneIds = new Set(mattersWorkspace?.pendingSessionIds);
  const bindingBySession = new Map<string, MatterSessionBinding>();
  const bindingsByMatter = new Map<string, MatterSessionBinding[]>();
  for (const b of mattersWorkspace?.bindings ?? []) {
    nonStandaloneIds.add(b.sessionId);
    if (!matterById.has(b.matterId)) continue;
    if (b.focused !== false) {
      bindingBySession.set(b.sessionId, b);
      if (pilotEnabled && b.role === 'coordinator') coordinatorIds.add(b.sessionId);
    }
    const list = bindingsByMatter.get(b.matterId) ?? [];
    list.push(b);
    bindingsByMatter.set(b.matterId, list);
  }
  const allDelegations = mattersWorkspace?.delegations ?? [];
  const needsHumanSessionIds = new Set<string>();
  const needsHumanMatterChildKeys = new Set<string>();
  const needsHumanByChild = new Map<string, MatterDelegation[]>();
  const needsHumanByMatterChild = new Map<string, MatterDelegation[]>();
  const needsHumanBySupervisor = new Map<string, MatterDelegation[]>();
  const delegationsBySupervisor = new Map<string, MatterDelegation[]>();
  const delegationByChild = new Map<string, MatterDelegation>();
  const delegationByMatterChild = new Map<string, MatterDelegation>();
  for (const d of allDelegations) {
    const matterChildKey = `${d.matterId}\0${d.childSessionId}`;
    if (d.status !== 'cancelled') {
      if (d.status === 'needs-human') {
        // Attribute a needs-human delegation strictly once to its childSessionId, never double-counting supervisorSessionId.
        needsHumanSessionIds.add(d.childSessionId);
        needsHumanMatterChildKeys.add(matterChildKey);
        const childList = needsHumanByChild.get(d.childSessionId) ?? [];
        childList.push(d);
        needsHumanByChild.set(d.childSessionId, childList);
        const scopedChildList = needsHumanByMatterChild.get(matterChildKey) ?? [];
        scopedChildList.push(d);
        needsHumanByMatterChild.set(matterChildKey, scopedChildList);
        const supList = needsHumanBySupervisor.get(d.supervisorSessionId) ?? [];
        supList.push(d);
        needsHumanBySupervisor.set(d.supervisorSessionId, supList);
      }
      const list = delegationsBySupervisor.get(d.supervisorSessionId) ?? [];
      list.push(d);
      delegationsBySupervisor.set(d.supervisorSessionId, list);
    }
    delegationByChild.set(
      d.childSessionId,
      pickPreferredDelegation(delegationByChild.get(d.childSessionId), d),
    );
    delegationByMatterChild.set(
      matterChildKey,
      pickPreferredDelegation(delegationByMatterChild.get(matterChildKey), d),
    );
  }
  return {
    activeMatters,
    coordinatorIds,
    matterById,
    childrenByParent,
    bindingBySession,
    nonStandaloneIds,
    bindingsByMatter,
    needsHumanSessionIds,
    needsHumanMatterChildKeys,
    needsHumanByChild,
    needsHumanByMatterChild,
    needsHumanBySupervisor,
    delegationsBySupervisor,
    delegationByChild,
    delegationByMatterChild,
    memoryCounts: mattersWorkspace?.memoryCounts ?? {},
  };
}

export type MatterModel = ReturnType<typeof model>;

/**
 * Resolves `needs-human` delegations for a session strictly scoped to its current matter binding
 * when available, avoiding cross-matter escalation bleed.
 */
export function getNeedsHumanForBinding(
  m: Pick<MatterModel, 'needsHumanByChild'> & {
    needsHumanByMatterChild?: ReadonlyMap<string, MatterDelegation[]>;
  },
  binding: Pick<MatterSessionBinding, 'matterId' | 'sessionId'> | undefined,
  fallbackSessionId?: string,
): readonly MatterDelegation[] {
  if (binding) {
    if (m.needsHumanByMatterChild) {
      return m.needsHumanByMatterChild.get(`${binding.matterId}\0${binding.sessionId}`) ?? [];
    }
    return (m.needsHumanByChild.get(binding.sessionId) ?? []).filter(
      (d) => d.matterId === binding.matterId,
    );
  }
  return fallbackSessionId ? (m.needsHumanByChild.get(fallbackSessionId) ?? []) : [];
}

/**
 * Resolves the canonical delegation for a session strictly scoped to its current matter binding
 * (`(binding.matterId, binding.sessionId)`), preventing delegations from another matter from
 * masking or overriding the current matter's terminal/live state.
 */
export function getDelegationForBinding(
  m: Pick<MatterModel, 'delegationByChild'> & {
    delegationByMatterChild?: ReadonlyMap<string, MatterDelegation>;
  },
  binding: Pick<MatterSessionBinding, 'matterId' | 'sessionId'> | undefined,
  fallbackSessionId?: string,
): MatterDelegation | undefined {
  if (binding) {
    if (m.delegationByMatterChild) {
      return m.delegationByMatterChild.get(`${binding.matterId}\0${binding.sessionId}`);
    }
    const del = m.delegationByChild.get(binding.sessionId);
    return del && del.matterId === binding.matterId ? del : undefined;
  }
  return fallbackSessionId ? m.delegationByChild.get(fallbackSessionId) : undefined;
}

export function findRootMatterId(m: MatterModel, matterId: string): string | undefined {
  if (!m.matterById.has(matterId)) return undefined;
  let cur = matterId;
  const seen = new Set<string>([cur]);
  while (true) {
    const parentId = m.matterById.get(cur)?.parentId;
    if (!parentId || !m.matterById.has(parentId) || seen.has(parentId)) return cur;
    seen.add(parentId);
    cur = parentId;
  }
}

export function getMatterAncestors(m: MatterModel, matterId: string): Matter[] {
  const path: Matter[] = [];
  const seen = new Set<string>();
  let curId: string | null | undefined = matterId;
  while (curId && !seen.has(curId)) {
    seen.add(curId);
    const item = m.matterById.get(curId);
    if (!item) break;
    path.unshift(item);
    curId = item.parentId;
  }
  return path;
}

export function collectActiveSubtreeIds(m: MatterModel, matterId: string): Set<string> {
  const ids = new Set<string>();
  if (!m.matterById.has(matterId)) return ids;
  const queue = [matterId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (ids.has(cur)) continue;
    ids.add(cur);
    for (const child of m.childrenByParent.get(cur) ?? []) {
      queue.push(child.id);
    }
  }
  return ids;
}

export interface SubtreeStats {
  sessions: number;
  active: number;
  running: number;
  needsHuman: number;
  activeDelegations: number;
  matchesSearch: boolean;
}

export function computeSubtreeStats(
  m: MatterModel,
  matterId: string,
  sessionMap: ReadonlyMap<string, Session>,
  dismissals?: Readonly<Record<string, string>>,
  searchNeedle = '',
  seen = new Set<string>(),
  nowMs = Date.now(),
): SubtreeStats {
  if (seen.has(matterId)) {
    return {
      sessions: 0,
      active: 0,
      running: 0,
      needsHuman: 0,
      activeDelegations: 0,
      matchesSearch: false,
    };
  }
  seen.add(matterId);
  const matter = m.matterById.get(matterId);
  let matchesSearch =
    !searchNeedle || (matter?.title.toLowerCase().includes(searchNeedle) ?? false);
  let sessions = 0;
  let active = 0;
  let running = 0;
  let needsHuman = 0;
  let activeDelegations = 0;
  for (const b of m.bindingsByMatter.get(matterId) ?? []) {
    const s = sessionMap.get(b.sessionId);
    if (!s) continue;
    sessions += 1;
    const del = getDelegationForBinding(m, b);
    if (isLiveRunning(s)) running += 1;
    if (isMatterSessionAttention(s, b, del, m.needsHumanMatterChildKeys, dismissals)) {
      needsHuman += 1;
    }
    if (isLiveDelegation(del)) activeDelegations += 1;
    if (isFocusVisibleSession(s, b, del, m.needsHumanMatterChildKeys, dismissals, nowMs)) {
      active += 1;
    }
  }
  for (const child of m.childrenByParent.get(matterId) ?? []) {
    const sub = computeSubtreeStats(m, child.id, sessionMap, dismissals, searchNeedle, seen, nowMs);
    sessions += sub.sessions;
    active += sub.active;
    running += sub.running;
    needsHuman += sub.needsHuman;
    activeDelegations += sub.activeDelegations;
    if (sub.matchesSearch) matchesSearch = true;
  }
  return { sessions, active, running, needsHuman, activeDelegations, matchesSearch };
}

export type DelegationEffectiveStatus =
  | 'needs-human'
  | 'waiting-approval'
  | 'waiting-input'
  | 'running'
  | 'reviewing'
  | 'managed-idle'
  | 'completed'
  | 'cancelled'
  | 'paused-by-human';

/**
 * Single source of truth for classifying a delegation + its child session into a mutually exclusive
 * effective status. Human-blocking states (`needs-human`, `waiting-approval`, `waiting-input`) always
 * outrank `running`; only a present child session that is live-running or waiting counts as `running`
 * (missing or idle children never produce ghost running indicators).
 */
export function classifyDelegationStatus(
  d: MatterDelegation,
  child: Session | undefined,
): DelegationEffectiveStatus {
  if (d.status === 'completed' || d.status === 'cancelled' || d.status === 'paused-by-human') {
    return d.status;
  }
  if (d.status === 'needs-human') return 'needs-human';
  if (d.status === 'waiting-approval' || child?.activity.state === 'waiting-approval') {
    return 'waiting-approval';
  }
  if (child?.activity.state === 'waiting-input') return 'waiting-input';
  if (child && isSessionBusy(child)) return 'running';
  if (d.status === 'reviewing') return 'reviewing';
  return 'managed-idle';
}

export interface CompactDelegationPresentation {
  /** Relationship-level delegation status label (never implies active runtime execution when idle). */
  label: string;
  /** Unified effective status shared with SidebarSessions and SupervisorActiveBar. */
  effectiveStatus: DelegationEffectiveStatus;
}

/**
 * Single source of truth for the compact delegation bar in `ThreadTopEscalations`.
 * Preserves the orthogonal boundary between an active delegation relationship ("Delegated" / "托管中")
 * and the underlying native runtime activity (`running`, `waiting-input`, `waiting-approval`, `idle`).
 */
export function resolveCompactDelegationPresentation(
  d: MatterDelegation,
  child: Session | undefined,
  isEn: boolean,
): CompactDelegationPresentation {
  const effectiveStatus = classifyDelegationStatus(d, child);
  let label: string;
  if (d.status === 'active') {
    label = isEn ? 'Delegated' : '托管中';
  } else if (d.status === 'reviewing') {
    label = isEn ? 'Awaiting lead review' : '待主控验收';
  } else if (d.status === 'paused-by-human') {
    label = isEn ? 'Taken over (paused)' : '已人工接管';
  } else if (d.status === 'waiting-approval') {
    label = isEn ? 'Waiting approval' : '待原生审批';
  } else {
    label = isEn ? 'Managed worktree' : '托管副本待清理';
  }
  return { label, effectiveStatus };
}

export type SupervisedDelegationCategory =
  | 'running'
  | 'reviewing'
  | 'waiting-approval'
  | 'waiting-input'
  | 'managed-idle';

export interface SupervisedDelegationItem {
  delegation: MatterDelegation;
  session?: Session;
  category: SupervisedDelegationCategory;
}

export interface SupervisedDelegationSummary {
  running: number;
  reviewing: number;
  waitingApproval: number;
  waitingInput: number;
  managedIdle: number;
  needsHuman: number;
  runningItems: readonly SupervisedDelegationItem[];
  reviewingItems: readonly SupervisedDelegationItem[];
  waitingApprovalItems: readonly SupervisedDelegationItem[];
  waitingInputItems: readonly SupervisedDelegationItem[];
  managedIdleItems: readonly SupervisedDelegationItem[];
  nonEscalatedItems: readonly SupervisedDelegationItem[];
}

/**
 * Single source of truth for aggregating non-terminal delegations supervised by a session.
 * Deduplicates by `childSessionId` (highest priority status wins) and excludes terminal or
 * human-paused delegations (`completed`, `cancelled`, `paused-by-human`).
 * `needs-human` items are counted separately to align with `needsHumanBySupervisor` without
 * double-counting them in `nonEscalatedItems`.
 */
export function summarizeSupervisedDelegations(
  m: MatterModel,
  supervisorSessionId: string,
  sessionMap: ReadonlyMap<string, Session>,
): SupervisedDelegationSummary {
  const raw = m.delegationsBySupervisor.get(supervisorSessionId);
  if (!raw || raw.length === 0) {
    return {
      running: 0,
      reviewing: 0,
      waitingApproval: 0,
      waitingInput: 0,
      managedIdle: 0,
      needsHuman: 0,
      runningItems: [],
      reviewingItems: [],
      waitingApprovalItems: [],
      waitingInputItems: [],
      managedIdleItems: [],
      nonEscalatedItems: [],
    };
  }
  const byChild = new Map<string, MatterDelegation>();
  for (const d of raw) {
    if (d.childSessionId === supervisorSessionId) continue;
    if (d.status === 'completed' || d.status === 'cancelled' || d.status === 'paused-by-human') {
      continue;
    }
    byChild.set(d.childSessionId, pickPreferredDelegation(byChild.get(d.childSessionId), d));
  }
  const runningItems: SupervisedDelegationItem[] = [];
  const reviewingItems: SupervisedDelegationItem[] = [];
  const waitingApprovalItems: SupervisedDelegationItem[] = [];
  const waitingInputItems: SupervisedDelegationItem[] = [];
  const managedIdleItems: SupervisedDelegationItem[] = [];
  let needsHuman = 0;
  for (const d of byChild.values()) {
    const child = sessionMap.get(d.childSessionId);
    const status = classifyDelegationStatus(d, child);
    if (status === 'needs-human') {
      needsHuman += 1;
    } else if (status === 'waiting-approval') {
      waitingApprovalItems.push({ delegation: d, session: child, category: 'waiting-approval' });
    } else if (status === 'waiting-input') {
      waitingInputItems.push({ delegation: d, session: child, category: 'waiting-input' });
    } else if (status === 'running') {
      runningItems.push({ delegation: d, session: child, category: 'running' });
    } else if (status === 'reviewing') {
      reviewingItems.push({ delegation: d, session: child, category: 'reviewing' });
    } else if (status === 'managed-idle' && child) {
      // Only include present idle children as neutral managed items; missing children never emit ghost status.
      managedIdleItems.push({ delegation: d, session: child, category: 'managed-idle' });
    }
  }
  const nonEscalatedItems = [
    ...waitingApprovalItems,
    ...waitingInputItems,
    ...runningItems,
    ...reviewingItems,
    ...managedIdleItems,
  ];
  return {
    running: runningItems.length,
    reviewing: reviewingItems.length,
    waitingApproval: waitingApprovalItems.length,
    waitingInput: waitingInputItems.length,
    managedIdle: managedIdleItems.length,
    needsHuman,
    runningItems,
    reviewingItems,
    waitingApprovalItems,
    waitingInputItems,
    managedIdleItems,
    nonEscalatedItems,
  };
}

export interface ActiveCoordinatorEntry {
  session: Session;
  binding: MatterSessionBinding;
  matter: Matter;
  attention: boolean;
  unread: boolean;
  running: boolean;
  supervisedRunningCount: number;
  supervisedReviewingCount: number;
  supervisedWaitingApprovalCount: number;
  supervisedWaitingInputCount: number;
  supervisedRunningChildIds: readonly string[];
  supervisedAttentionChildIds: readonly string[];
  supervisedRunningTitles: readonly string[];
}

export function buildActiveCoordinatorEntries(
  matterModel: MatterModel,
  allById: ReadonlyMap<string, Session>,
  coordReadAt: Readonly<Record<string, string>>,
  dismissals?: Readonly<Record<string, string>>,
): ActiveCoordinatorEntry[] {
  const active: ActiveCoordinatorEntry[] = [];
  for (const b of matterModel.bindingBySession.values()) {
    if (!isActiveCoordinatorSession(b)) continue;
    const matter = matterModel.matterById.get(b.matterId);
    const s = allById.get(b.sessionId);
    if (!matter || !s) continue;
    const needsHumanSupervised = (matterModel.needsHumanBySupervisor.get(b.sessionId) ?? []).filter(
      (d) => d.matterId === b.matterId,
    );
    const summary = summarizeSupervisedDelegations(matterModel, b.sessionId, allById);
    const attentionChildIdSet = new Set<string>();
    for (const d of needsHumanSupervised) attentionChildIdSet.add(d.childSessionId);
    for (const item of summary.waitingApprovalItems) {
      attentionChildIdSet.add(item.delegation.childSessionId);
    }
    for (const item of summary.waitingInputItems) {
      attentionChildIdSet.add(item.delegation.childSessionId);
    }
    const unread = isCoordinatorUnread(b, coordReadAt);
    const attention =
      isMatterSessionAttention(
        s,
        b,
        getDelegationForBinding(matterModel, b),
        matterModel.needsHumanMatterChildKeys,
        dismissals,
      ) || attentionChildIdSet.size > 0;
    const running = isSessionBusy(s) || summary.running > 0;
    const supervisedRunningChildIds = summary.runningItems.map(
      (item) => item.delegation.childSessionId,
    );
    const supervisedRunningTitles = summary.runningItems.map(
      (item) => item.session?.title || item.delegation.goal || item.delegation.childSessionId,
    );
    active.push({
      session: s,
      binding: b,
      matter,
      attention,
      unread,
      running,
      supervisedRunningCount: summary.running,
      supervisedReviewingCount: summary.reviewing,
      supervisedWaitingApprovalCount: summary.waitingApproval,
      supervisedWaitingInputCount: summary.waitingInput,
      supervisedRunningChildIds,
      supervisedAttentionChildIds: [...attentionChildIdSet],
      supervisedRunningTitles,
    });
  }
  active.sort((a, b) => {
    const tier = (entry: ActiveCoordinatorEntry) =>
      entry.attention ? 0 : entry.unread ? 1 : entry.running ? 2 : 3;
    const tierDiff = tier(a) - tier(b);
    if (tierDiff !== 0) return tierDiff;
    const timeA = maxTimestamp(a.binding.lastReplyAt, a.session.updatedAt);
    const timeB = maxTimestamp(b.binding.lastReplyAt, b.session.updatedAt);
    return compareMatterTimestamps(timeB, timeA) || a.session.id.localeCompare(b.session.id);
  });
  return active;
}

export function filterVisibleCoordinatorEntries(
  entries: readonly ActiveCoordinatorEntry[],
  filteredById: ReadonlyMap<string, Session>,
  triage: string,
  baseFilteredById?: ReadonlyMap<string, Session>,
): ActiveCoordinatorEntry[] {
  const scopeById = baseFilteredById ?? filteredById;
  return entries.filter((entry) => {
    if (filteredById.has(entry.session.id)) return true;
    if (triage === 'running' && entry.running) {
      return (
        scopeById.has(entry.session.id) ||
        entry.supervisedRunningChildIds.some((id) => scopeById.has(id))
      );
    }
    if (triage === 'attention' && entry.attention) {
      return (
        scopeById.has(entry.session.id) ||
        entry.supervisedAttentionChildIds.some((id) => scopeById.has(id))
      );
    }
    return false;
  });
}
