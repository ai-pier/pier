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
 * Historical `workState === 'done'` coordinators (e.g. completed or handed-over leads)
 * stay out of the active viewport unless currently running, needing attention,
 * supervising an open/needs-human child delegation, or carrying an unread reply.
 */
export function isActiveCoordinatorSession(
  s: Session,
  binding: MatterSessionBinding | undefined,
  delegation: MatterDelegation | undefined,
  needsHumanIds: ReadonlySet<string>,
  dismissals?: Readonly<Record<string, string>>,
  extra?: {
    supervisedDelegations?: readonly MatterDelegation[];
    needsHumanSupervised?: readonly MatterDelegation[];
    unread?: boolean;
  },
): boolean {
  if (!binding || binding.role !== 'coordinator' || binding.workState === 'archived') {
    return false;
  }
  if (extra?.unread) return true;
  if ((extra?.needsHumanSupervised?.length ?? 0) > 0) return true;
  if (extra?.supervisedDelegations?.some(isLiveDelegation)) return true;
  return isFocusVisibleSession(s, binding, delegation, needsHumanIds, dismissals);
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
  const bindingBySession = new Map<string, MatterSessionBinding>();
  const bindingsByMatter = new Map<string, MatterSessionBinding[]>();
  for (const b of mattersWorkspace?.bindings ?? []) {
    if (!matterById.has(b.matterId)) continue;
    bindingBySession.set(b.sessionId, b);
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
    matterById,
    childrenByParent,
    bindingBySession,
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
