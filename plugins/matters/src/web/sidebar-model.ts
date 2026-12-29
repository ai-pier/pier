import { isAttentionSession, type Session } from '@ai-pier/core';
import type { SidebarSessionPill } from '@ai-pier/core/plugin';
import {
  compareMatterTimestamps,
  type DelegationStatus,
  type Matter,
  type MatterDelegation,
  type MatterSessionBinding,
  type MatterWorkspaceSnapshot,
} from '../model.ts';
import { compareMattersFixed } from './matter-order.ts';
export const STANDALONE_SCOPE = '__standalone__';
export const COORDINATORS_SCOPE = '__coordinators__';
const IDLE_ARCHIVE_MS = 24 * 60 * 60 * 1000;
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

const delegationPriority: Record<DelegationStatus, number> = {
  'needs-human': 0,
  'waiting-approval': 1,
  reviewing: 2,
  active: 3,
  'paused-by-human': 4,
  completed: 5,
  cancelled: 6,
};

export function delegationPillTone(status: DelegationStatus): SidebarSessionPill['tone'] {
  if (status === 'active') return 'active';
  if (status === 'reviewing' || status === 'waiting-approval') return 'warning';
  if (status === 'needs-human') return 'danger';
  if (status === 'completed' || status === 'cancelled') return 'muted';
  return 'neutral';
}

export function isLiveRunning(s: Session): boolean {
  return s.activity.state === 'running';
}

export function isSessionBusy(s: Session | undefined): boolean {
  return Boolean(s && (isLiveRunning(s) || (s.activity.waiting?.length ?? 0) > 0));
}

export function isLiveAttention(
  s: Session,
  needsHumanIds: ReadonlySet<string>,
  dismissals?: Readonly<Record<string, string>>,
): boolean {
  return needsHumanIds.has(s.id) || isAttentionSession(s, dismissals);
}

export function isLiveDelegation(del: MatterDelegation | undefined): boolean {
  return !!del && del.status !== 'completed' && del.status !== 'cancelled';
}

export function isFocusVisibleSession(
  s: Session,
  binding: MatterSessionBinding | undefined,
  delegation: MatterDelegation | undefined,
  needsHumanIds: ReadonlySet<string>,
  dismissals?: Readonly<Record<string, string>>,
): boolean {
  // Unarchived coordinators are never auto-relegated to Completed & History,
  // regardless of legacy workState='done', historical completed delegations, or idle status.
  if (binding?.role === 'coordinator' && binding.workState !== 'archived') return true;
  if (isLiveRunning(s) || isLiveAttention(s, needsHumanIds, dismissals)) return true;
  if (isLiveDelegation(delegation)) return true;
  if (binding?.workState === 'done' || binding?.workState === 'archived') {
    return false;
  }
  if (delegation && (delegation.status === 'completed' || delegation.status === 'cancelled')) {
    const delEnd = delegation.completedAt || delegation.updatedAt || '';
    const restoredAfterCompletion =
      binding?.workState === 'active' &&
      Boolean(binding.updatedAt) &&
      Boolean(delEnd) &&
      binding.updatedAt > delEnd;
    if (!restoredAfterCompletion) return false;
  }
  return true;
}

/**
 * Whether a coordinator binding belongs in the primary active Leads view.
 * Every unarchived coordinator (`role === 'coordinator' && workState !== 'archived'`)
 * remains unconditionally visible in the active Leads view; handed-over leads are demoted
 * to `role === 'member'` by handover, and explicitly archived leads have `workState === 'archived'`.
 */
export function isActiveCoordinatorSession(binding: MatterSessionBinding | undefined): boolean {
  return Boolean(binding && binding.role === 'coordinator' && binding.workState !== 'archived');
}

export function isIdleArchivableSession(
  s: Session,
  binding: MatterSessionBinding | undefined,
  delegation: MatterDelegation | undefined,
  needsHumanIds: ReadonlySet<string>,
  dismissals: Readonly<Record<string, string>> | undefined,
  nowMs: number,
): boolean {
  if (!binding || binding.role === 'coordinator') return false;
  if (!isFocusVisibleSession(s, binding, delegation, needsHumanIds, dismissals)) return false;
  if (isLiveRunning(s) || isLiveAttention(s, needsHumanIds, dismissals)) return false;
  if (isLiveDelegation(delegation)) return false;
  if (s.activity.state !== 'idle' && s.activity.state !== 'unknown') return false;
  const updatedMs = Date.parse(s.updatedAt);
  return Number.isNaN(updatedMs) || nowMs - updatedMs >= IDLE_ARCHIVE_MS;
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
  const liveDelegations = (mattersWorkspace?.delegations ?? []).filter(
    (d) => d.status !== 'cancelled',
  );
  const needsHumanSessionIds = new Set<string>();
  const needsHumanByChild = new Map<string, MatterDelegation[]>();
  const needsHumanBySupervisor = new Map<string, MatterDelegation[]>();
  const delegationsBySupervisor = new Map<string, MatterDelegation[]>();
  const delegationByChild = new Map<string, MatterDelegation>();
  for (const d of liveDelegations) {
    if (d.status === 'needs-human') {
      // Attribute a needs-human delegation strictly once to its childSessionId, never double-counting supervisorSessionId.
      needsHumanSessionIds.add(d.childSessionId);
      const childList = needsHumanByChild.get(d.childSessionId) ?? [];
      childList.push(d);
      needsHumanByChild.set(d.childSessionId, childList);
      const supList = needsHumanBySupervisor.get(d.supervisorSessionId) ?? [];
      supList.push(d);
      needsHumanBySupervisor.set(d.supervisorSessionId, supList);
    }
    const list = delegationsBySupervisor.get(d.supervisorSessionId) ?? [];
    list.push(d);
    delegationsBySupervisor.set(d.supervisorSessionId, list);
    const prev = delegationByChild.get(d.childSessionId);
    if (!prev || delegationPriority[d.status] < delegationPriority[prev.status]) {
      delegationByChild.set(d.childSessionId, d);
    }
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
    needsHumanByChild,
    needsHumanBySupervisor,
    delegationsBySupervisor,
    delegationByChild,
    memoryCounts: mattersWorkspace?.memoryCounts ?? {},
  };
}

export type MatterModel = ReturnType<typeof model>;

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
    const del = m.delegationByChild.get(b.sessionId);
    if (isLiveRunning(s)) running += 1;
    if (isLiveAttention(s, m.needsHumanSessionIds, dismissals)) needsHuman += 1;
    if (isLiveDelegation(del)) activeDelegations += 1;
    if (isFocusVisibleSession(s, b, del, m.needsHumanSessionIds, dismissals)) active += 1;
  }
  for (const child of m.childrenByParent.get(matterId) ?? []) {
    const sub = computeSubtreeStats(m, child.id, sessionMap, dismissals, searchNeedle, seen);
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
    const prev = byChild.get(d.childSessionId);
    if (!prev || delegationPriority[d.status] < delegationPriority[prev.status]) {
      byChild.set(d.childSessionId, d);
    }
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
    const needsHumanSupervised = matterModel.needsHumanBySupervisor.get(b.sessionId) ?? [];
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
      isLiveAttention(s, matterModel.needsHumanSessionIds, dismissals) ||
      attentionChildIdSet.size > 0;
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
