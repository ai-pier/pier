import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { isAttentionSession, type Session } from '@ai-pier/core';
import type {
  PierWebPluginHost,
  MentionRank,
  PierWebSlotContexts,
  PierWebSlot,
  SidebarSessionAction,
  SidebarSessionMenuItem,
  SidebarSessionPill,
  SidebarSessionRowHandle,
} from '@ai-pier/core/plugin';
import {
  compareMatterTimestamps,
  matterLimits,
  parseMatterEnvelope,
  parseMatterCallbackEnvelope,
  type BootstrapMatterResult,
  type CreateMatterContext,
  type DelegationStatus,
  type Matter,
  type MatterDelegation,
  type MatterSessionBinding,
  type MatterSessionRole,
  type MatterSessionWorkState,
  type MatterWorkspaceSnapshot,
} from '../model.ts';
import { MattersClient } from '../client.ts';
import { MatterDrawer } from './MatterDrawer.tsx';
import { Icon } from './Icon.tsx';

const STANDALONE_SCOPE = '__standalone__';
const COORDINATORS_SCOPE = '__coordinators__';
const SCOPE_STORAGE_KEY = 'pier.matters.sidebar.scope.v1';
const LAST_MATTER_STORAGE_KEY = 'pier.matters.sidebar.lastMatter.v1';
const DRILL_STORAGE_KEY = 'pier.matters.sidebar.drill.v1';
const SUB_EXPANDED_STORAGE_KEY = 'pier.matters.sidebar.subExpanded.v1';
const HISTORY_EXPANDED_STORAGE_KEY = 'pier.matters.sidebar.historyExpanded.v1';
const COORD_READ_STORAGE_KEY = 'pier.matters.coordReadAt.v1';
const LAST_SESSION_BY_SCOPE_KEY = 'pier.matters.lastSessionByScope.v1';
const PENDING_RESOLVE_STORAGE_KEY = 'pier.matters.pendingEscalationResolves.v1';
const PENDING_RESOLVE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const IDLE_ARCHIVE_MS = 24 * 60 * 60 * 1000;

interface PendingEscalationResolveEntry {
  delegationId: string;
  escalationRevision: number;
  target: 'child' | 'supervisor';
  optionIndex: number;
  requestId: string;
  updatedAt: number;
}

function pendingResolveKey(
  delegationId: string,
  escalationRevision: number,
  target: 'child' | 'supervisor',
  optionIndex: number,
): string {
  return `${delegationId}:${escalationRevision}:${target}:${optionIndex}`;
}

function loadPendingResolveMap(): Record<string, PendingEscalationResolveEntry> {
  try {
    const raw = localStorage.getItem(PENDING_RESOLVE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, PendingEscalationResolveEntry>;
    if (!parsed || typeof parsed !== 'object') return {};
    const cutoff = Date.now() - PENDING_RESOLVE_MAX_AGE_MS;
    const out: Record<string, PendingEscalationResolveEntry> = {};
    for (const [k, entry] of Object.entries(parsed)) {
      if (
        entry &&
        typeof entry.requestId === 'string' &&
        typeof entry.delegationId === 'string' &&
        typeof entry.escalationRevision === 'number' &&
        (entry.target === 'child' || entry.target === 'supervisor') &&
        typeof entry.optionIndex === 'number' &&
        typeof entry.updatedAt === 'number' &&
        entry.updatedAt >= cutoff
      ) {
        out[k] = entry;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function persistPendingResolveMap(map: Record<string, PendingEscalationResolveEntry>) {
  try {
    if (Object.keys(map).length === 0) {
      localStorage.removeItem(PENDING_RESOLVE_STORAGE_KEY);
    } else {
      localStorage.setItem(PENDING_RESOLVE_STORAGE_KEY, JSON.stringify(map));
    }
  } catch {
    /* ignore storage quota / privacy mode errors */
  }
}
const ACTION_ERROR_AUTO_DISMISS_MS = 8_000;
const TOAST_EXIT_MS = 220;
const QUERY_RETRY_BASE_MS = 2_000;
const QUERY_RETRY_MAX_MS = 15_000;
const ERROR_REASON_MAX_CHARS = 120;

type MatterErrorSource = 'query' | 'action';

interface MatterErrorTitle {
  zh: string;
  en: string;
}

interface MatterErrorState {
  id: number;
  source: MatterErrorSource;
  title: MatterErrorTitle;
  message: string;
  rawError?: unknown;
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  if ('status' in err && typeof (err as { status?: unknown }).status === 'number') {
    return false;
  }
  const name = 'name' in err ? String((err as { name?: unknown }).name ?? '') : '';
  if (name === 'AbortError' || name === 'CancelledError') return true;
  const code = 'code' in err ? String((err as { code?: unknown }).code ?? '') : '';
  if (code === 'ABORT_ERR' || code === 'ERR_CANCELED') return true;
  if (
    err instanceof Error &&
    /\b(signal is aborted|user aborted a request|request aborted)\b/i.test(err.message)
  ) {
    return true;
  }
  return false;
}

function sanitizeErrorReason(err: unknown, isEn: boolean): string {
  let raw = '';
  let status: number | undefined;
  if (err && typeof err === 'object' && 'status' in err) {
    const s = (err as { status?: unknown }).status;
    if (typeof s === 'number' && Number.isFinite(s) && s > 0) status = s;
  }
  if (err instanceof Error) {
    raw = err.message ?? '';
  } else if (typeof err === 'string') {
    raw = err;
  } else if (err && typeof err === 'object' && 'message' in err) {
    raw = String((err as { message?: unknown }).message ?? '');
  }

  const trimmedRaw = raw.trim();
  if (
    !status &&
    /^(failed to fetch|load failed|networkerror\b|the network connection was lost)/i.test(
      trimmedRaw,
    )
  ) {
    return isEn ? 'Network connection interrupted' : '网络连接中断，请检查服务状态';
  }

  const cleaned = trimmedRaw
    .split(/\r?\n/)[0]
    .replace(/<[^>]*>/g, ' ')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/([?&](?:token|access_token|secret|password|key)=)[^&\s]+/gi, '$1[redacted]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const text = cleaned || (status ? `HTTP ${status}` : '');
  if (!text) return '';
  if (text.length <= ERROR_REASON_MAX_CHARS) return text;
  return `${text.slice(0, ERROR_REASON_MAX_CHARS - 1).trimEnd()}…`;
}

function readStorageString(key: string): string {
  try {
    return window.localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function writeStorageString(key: string, value: string) {
  try {
    if (value) window.localStorage.setItem(key, value);
    else window.localStorage.removeItem(key);
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

function readStorageMap(key: string): Record<string, boolean> {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

function writeStorageMap(key: string, value: Record<string, boolean>) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

function readStorageStringMap(key: string): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function writeStorageStringMap(key: string, value: Record<string, string>) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

function maxTimestamp(a?: string, b?: string): string {
  if (!a) return b ?? '';
  if (!b) return a;
  return compareMatterTimestamps(a, b) >= 0 ? a : b;
}

function isCoordinatorUnread(
  binding: MatterSessionBinding,
  readMap: Readonly<Record<string, string>>,
): boolean {
  if (binding.role !== 'coordinator' || !binding.lastReplyAt) return false;
  const cursor = readMap[binding.sessionId];
  if (!cursor) return false;
  return compareMatterTimestamps(binding.lastReplyAt, cursor) > 0;
}

const delegationShortLabel: Record<DelegationStatus, { zh: string; en: string }> = {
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

function delegationPillTone(status: DelegationStatus): SidebarSessionPill['tone'] {
  if (status === 'active') return 'active';
  if (status === 'reviewing' || status === 'waiting-approval') return 'warning';
  if (status === 'needs-human') return 'danger';
  if (status === 'completed' || status === 'cancelled') return 'muted';
  return 'neutral';
}

function isLiveRunning(s: Session): boolean {
  return s.activity.state === 'running';
}

function isLiveAttention(
  s: Session,
  needsHumanIds: ReadonlySet<string>,
  dismissals?: Readonly<Record<string, string>>,
): boolean {
  return needsHumanIds.has(s.id) || isAttentionSession(s, dismissals);
}

function isLiveDelegation(del: MatterDelegation | undefined): boolean {
  return !!del && del.status !== 'completed' && del.status !== 'cancelled';
}

function isFocusVisibleSession(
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

function isIdleArchivableSession(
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

function serializeMenuItems(items?: readonly SidebarSessionMenuItem[]): string {
  if (!items?.length) return '';
  return items
    .map(
      (item) =>
        `${item.id}:${item.label}:${item.indent ?? 0}:${item.disabled ? 1 : 0}:${item.tone ?? ''}:(${serializeMenuItems(item.children)})`,
    )
    .join('|');
}

function HostSessionRow({
  session,
  pills,
  indent,
  muted,
  unread,
  onRowClick,
  subtitle,
  subtitleTitle,
  action,
  quickAction,
  menuItems,
  mountSessionRow,
}: {
  session: Session;
  pills?: readonly SidebarSessionPill[];
  indent?: number;
  muted?: boolean;
  unread?: boolean;
  onRowClick?: () => void;
  subtitle?: string;
  subtitleTitle?: string;
  action?: SidebarSessionAction;
  quickAction?: SidebarSessionAction;
  menuItems?: readonly SidebarSessionMenuItem[];
  mountSessionRow: PierWebSlotContexts['sidebar.top']['mountSessionRow'];
}) {
  const ref = useRef<HTMLLIElement>(null);
  const handleRef = useRef<SidebarSessionRowHandle | undefined>(undefined);
  const actionRef = useRef<SidebarSessionAction | undefined>(action);
  actionRef.current = action;
  const quickActionRef = useRef<SidebarSessionAction | undefined>(quickAction);
  quickActionRef.current = quickAction;
  const stableAction = useMemo<SidebarSessionAction | undefined>(
    () =>
      action
        ? {
            label: action.label,
            title: action.title,
            icon: action.icon,
            testId: action.testId,
            onClick: () => actionRef.current?.onClick(),
          }
        : undefined,
    [action?.label, action?.title, action?.icon, action?.testId, Boolean(action)],
  );
  const stableQuickAction = useMemo<SidebarSessionAction | undefined>(
    () =>
      quickAction
        ? {
            label: quickAction.label,
            title: quickAction.title,
            icon: quickAction.icon,
            testId: quickAction.testId,
            onClick: () => quickActionRef.current?.onClick(),
          }
        : undefined,
    [
      quickAction?.label,
      quickAction?.title,
      quickAction?.icon,
      quickAction?.testId,
      Boolean(quickAction),
    ],
  );
  const pillSig = pills?.map((p) => `${p.label}:${p.tone ?? ''}:${p.title ?? ''}`).join('|') ?? '';
  const actionSig = stableAction
    ? `${stableAction.label}:${stableAction.title ?? ''}:${stableAction.icon ?? ''}:${stableAction.testId ?? ''}`
    : '';
  const quickSig = stableQuickAction
    ? `${stableQuickAction.label}:${stableQuickAction.title ?? ''}:${stableQuickAction.icon ?? ''}:${stableQuickAction.testId ?? ''}`
    : '';
  const menuSig = serializeMenuItems(menuItems);
  const sig = `${indent ?? 0}#${muted ? 1 : 0}#${pillSig}#${subtitle ?? ''}#${subtitleTitle ?? ''}#${actionSig}#${quickSig}#${menuSig}`;
  const lastSigRef = useRef<string>('');
  const lastSessionRef = useRef<Session | undefined>(undefined);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const handle = mountSessionRow(el, {
      session,
      pills,
      indent,
      muted,
      subtitle,
      subtitleTitle,
      action: stableAction,
      quickAction: stableQuickAction,
      menuItems,
    });
    handleRef.current = handle;
    lastSessionRef.current = session;
    lastSigRef.current = sig;
    return () => {
      handle.dispose();
      handleRef.current = undefined;
    };
  }, [mountSessionRow]);
  useLayoutEffect(() => {
    if (lastSessionRef.current === session && lastSigRef.current === sig) return;
    lastSessionRef.current = session;
    lastSigRef.current = sig;
    handleRef.current?.update({
      session,
      pills,
      indent,
      muted,
      subtitle,
      subtitleTitle,
      action: stableAction,
      quickAction: stableQuickAction,
      menuItems,
    });
  }, [
    session,
    sig,
    pills,
    indent,
    muted,
    subtitle,
    subtitleTitle,
    stableAction,
    stableQuickAction,
    menuItems,
  ]);
  return (
    <li
      ref={ref}
      className="session-item"
      data-coord-unread={unread ? 'true' : undefined}
      onClick={
        onRowClick
          ? (event) => {
              if ((event.target as HTMLElement | null)?.closest('.session-row')) {
                onRowClick();
              }
            }
          : undefined
      }
    />
  );
}

function model(mattersWorkspace: MatterWorkspaceSnapshot) {
  const activeMatters = (mattersWorkspace?.matters ?? []).filter((m) => m.status === 'active');
  const matterById = new Map<string, Matter>(activeMatters.map((m) => [m.id, m]));
  const childrenByParent = new Map<string, Matter[]>();
  for (const m of activeMatters) {
    const parentKey = m.parentId && matterById.has(m.parentId) ? m.parentId : '__root__';
    const list = childrenByParent.get(parentKey) ?? [];
    list.push(m);
    childrenByParent.set(parentKey, list);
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

type MatterModel = ReturnType<typeof model>;

function findRootMatterId(m: MatterModel, matterId: string): string | undefined {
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

function getMatterAncestors(m: MatterModel, matterId: string): Matter[] {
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

function collectActiveSubtreeIds(m: MatterModel, matterId: string): Set<string> {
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

interface SubtreeStats {
  sessions: number;
  active: number;
  running: number;
  needsHuman: number;
  activeDelegations: number;
  matchesSearch: boolean;
}

function computeSubtreeStats(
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

function resolveMatterScope(
  workspace: MatterWorkspaceSnapshot | undefined,
  currentMatterId: string | undefined,
  excludeSessionId: string | undefined,
) {
  const matterById = new Map((workspace?.matters ?? []).map((m) => [m.id, m]));
  const bindingBySession = new Map((workspace?.bindings ?? []).map((b) => [b.sessionId, b]));
  const anchorMatterId =
    currentMatterId ||
    (excludeSessionId ? bindingBySession.get(excludeSessionId)?.matterId : undefined);
  const treeMatterIds = new Set<string>();
  if (anchorMatterId && matterById.has(anchorMatterId)) {
    let rootId = anchorMatterId;
    const seen = new Set<string>([rootId]);
    while (true) {
      const parentId = matterById.get(rootId)?.parentId;
      if (!parentId || !matterById.has(parentId) || seen.has(parentId)) break;
      seen.add(parentId);
      rootId = parentId;
    }
    const childrenByParent = new Map<string, string[]>();
    for (const m of matterById.values()) {
      if (!m.parentId) continue;
      const list = childrenByParent.get(m.parentId) ?? [];
      list.push(m.id);
      childrenByParent.set(m.parentId, list);
    }
    const queue = [rootId];
    while (queue.length) {
      const cur = queue.shift()!;
      if (treeMatterIds.has(cur)) continue;
      treeMatterIds.add(cur);
      for (const child of childrenByParent.get(cur) ?? []) queue.push(child);
    }
  }
  return { matterById, bindingBySession, anchorMatterId, treeMatterIds };
}

export function register(host: PierWebPluginHost) {
  const client = new MattersClient({ requestJson: host.request });
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const workspaceQuery = new QueryObserver(cache, {
    queryKey: ['matters-workspace'],
    queryFn: ({ signal }) => client.mattersWorkspace({ signal }),
  });
  let workspace: MatterWorkspaceSnapshot | undefined;
  let active = '';
  let parent: string | null = null;
  let promoteTarget: Session | null = null;
  let error: MatterErrorState | null = null;
  let errorClosing = false;
  let errorSeq = 0;
  let errorAutoDismissTimer: ReturnType<typeof setTimeout> | undefined;
  let errorExitTimer: ReturnType<typeof setTimeout> | undefined;
  let queryRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let consecutiveQueryFailures = 0;
  let lastHandledErrorUpdateCount = 0;
  let queryErrorDismissed = false;
  let pendingHiddenQueryRefresh = false;
  let lastSlotIsEn: boolean | undefined;
  let disposed = false;
  let revision = host.getState().catalogRevision;

  function resolveIsEn(): boolean {
    if (typeof document !== 'undefined') {
      const lang = document.documentElement?.lang?.trim() ?? '';
      if (/^en\b/i.test(lang)) return true;
      if (/^zh\b/i.test(lang)) return lastSlotIsEn ?? false;
    }
    return lastSlotIsEn ?? false;
  }

  function clearErrorTimers() {
    if (errorAutoDismissTimer !== undefined) {
      clearTimeout(errorAutoDismissTimer);
      errorAutoDismissTimer = undefined;
    }
    if (errorExitTimer !== undefined) {
      clearTimeout(errorExitTimer);
      errorExitTimer = undefined;
    }
  }

  function clearQueryRetryTimer() {
    if (queryRetryTimer !== undefined) {
      clearTimeout(queryRetryTimer);
      queryRetryTimer = undefined;
    }
  }

  function clearErrorState() {
    clearErrorTimers();
    if (!error && !errorClosing) return;
    error = null;
    errorClosing = false;
    host.invalidate();
  }

  function dismissError() {
    if (error?.source === 'query') {
      queryErrorDismissed = true;
    }
    clearErrorState();
  }

  function clearActionError() {
    if (error?.source === 'action') {
      clearErrorState();
    }
  }

  function showActionError(err: unknown, title: MatterErrorTitle) {
    if (disposed) return;
    clearErrorTimers();
    const id = ++errorSeq;
    error = {
      id,
      source: 'action',
      title,
      message: sanitizeErrorReason(err, resolveIsEn()),
      rawError: err,
    };
    errorClosing = false;
    host.invalidate();
    errorAutoDismissTimer = setTimeout(() => {
      errorAutoDismissTimer = undefined;
      if (disposed || error?.id !== id) return;
      errorClosing = true;
      host.invalidate();
      errorExitTimer = setTimeout(() => {
        errorExitTimer = undefined;
        if (disposed || error?.id !== id) return;
        error = null;
        errorClosing = false;
        host.invalidate();
      }, TOAST_EXIT_MS);
    }, ACTION_ERROR_AUTO_DISMISS_MS);
  }

  function showQueryError(err: unknown) {
    if (disposed || queryErrorDismissed || error?.source === 'action') return;
    clearErrorTimers();
    const nextId = error?.source === 'query' ? error.id : ++errorSeq;
    error = {
      id: nextId,
      source: 'query',
      title: {
        zh: '同步事项列表失败，正在重试',
        en: 'Failed to sync matters — retrying…',
      },
      message: sanitizeErrorReason(err, resolveIsEn()),
      rawError: err,
    };
    errorClosing = false;
    host.invalidate();
  }

  function scheduleQueryRetry() {
    if (disposed || queryRetryTimer !== undefined) return;
    const exponent = Math.min(3, Math.max(0, consecutiveQueryFailures - 1));
    const delay = Math.min(QUERY_RETRY_MAX_MS, QUERY_RETRY_BASE_MS * 2 ** exponent);
    queryRetryTimer = setTimeout(() => {
      queryRetryTimer = undefined;
      if (disposed) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        pendingHiddenQueryRefresh = true;
        return;
      }
      void cache.refetchQueries({ queryKey: ['matters-workspace'] });
    }, delay);
  }

  // Persistent sidebar scope, coordinator read cursors, and per-scope last-opened session memory
  let focusedScope = readStorageString(SCOPE_STORAGE_KEY);
  let lastMatterScope = readStorageString(LAST_MATTER_STORAGE_KEY);
  let drillMatterId = readStorageString(DRILL_STORAGE_KEY);
  const coordReadAt: Record<string, string> = readStorageStringMap(COORD_READ_STORAGE_KEY);
  let coordReadVersion = 0;
  const lastSessionByScope: Record<string, string> =
    readStorageStringMap(LAST_SESSION_BY_SCOPE_KEY);
  let selectionInitialized = false;
  let lastSyncedSessionId = host.getState().selectedSessionId ?? '';

  function syncCoordReadCursors(explicitReadSessionId?: string): boolean {
    if (!workspace) return false;
    const m = model(workspace);
    const state = host.getState();
    const sessionById = new Map(state.sessions.map((s) => [s.id, s]));
    const visibleNow = typeof document === 'undefined' || document.visibilityState === 'visible';
    const activeSelected = visibleNow ? (state.selectedSessionId ?? '') : '';
    let changed = false;
    for (const b of m.bindingBySession.values()) {
      if (b.role !== 'coordinator') continue;
      const session = sessionById.get(b.sessionId);
      const existing = coordReadAt[b.sessionId];
      // Initialize baseline on first sight so pre-existing coordinators do not flash blue dots on upgrade.
      if (!existing) {
        const baseline = b.lastReplyAt || session?.updatedAt || b.updatedAt;
        if (baseline) {
          coordReadAt[b.sessionId] = baseline;
          changed = true;
        }
        continue;
      }
      if (
        (b.sessionId === activeSelected || b.sessionId === explicitReadSessionId) &&
        b.lastReplyAt &&
        compareMatterTimestamps(b.lastReplyAt, existing) > 0
      ) {
        coordReadAt[b.sessionId] = b.lastReplyAt;
        changed = true;
      }
    }
    if (changed) {
      coordReadVersion += 1;
      writeStorageStringMap(COORD_READ_STORAGE_KEY, coordReadAt);
    }
    return changed;
  }

  function markCoordinatorRead(sessionId: string) {
    if (syncCoordReadCursors(sessionId)) {
      host.invalidate();
    }
  }

  function recordSessionForScope(sessionId: string) {
    if (!sessionId || !workspace) return;
    const m = model(workspace);
    const binding = m.bindingBySession.get(sessionId);
    let changed = false;
    if (binding) {
      for (const anc of getMatterAncestors(m, binding.matterId)) {
        if (lastSessionByScope[anc.id] !== sessionId) {
          lastSessionByScope[anc.id] = sessionId;
          changed = true;
        }
      }
    } else if (host.getState().sessions.some((s) => s.id === sessionId)) {
      if (lastSessionByScope[STANDALONE_SCOPE] !== sessionId) {
        lastSessionByScope[STANDALONE_SCOPE] = sessionId;
        changed = true;
      }
    }
    if (changed) {
      writeStorageStringMap(LAST_SESSION_BY_SCOPE_KEY, lastSessionByScope);
    }
  }

  function resolveAutoSessionForTarget(
    m: MatterModel,
    targetScope: string,
    sessions: readonly Session[],
  ): string | undefined {
    const sessionById = new Map(sessions.map((s) => [s.id, s]));
    if (targetScope === STANDALONE_SCOPE) {
      const rememberedId = lastSessionByScope[STANDALONE_SCOPE];
      if (rememberedId && sessionById.has(rememberedId) && !m.bindingBySession.has(rememberedId)) {
        return rememberedId;
      }
      const standalones = sessions
        .filter((s) => !m.bindingBySession.has(s.id))
        .sort(
          (a, b) =>
            compareMatterTimestamps(b.updatedAt ?? '', a.updatedAt ?? '') ||
            a.id.localeCompare(b.id),
        );
      return standalones[0]?.id;
    }
    if (!m.matterById.has(targetScope)) return undefined;
    const subtree = collectActiveSubtreeIds(m, targetScope);
    // 1. Restore last opened session if still in this matter's active subtree and not archived.
    const rememberedId = lastSessionByScope[targetScope];
    if (rememberedId) {
      const rememberedBinding = m.bindingBySession.get(rememberedId);
      if (
        rememberedBinding &&
        subtree.has(rememberedBinding.matterId) &&
        rememberedBinding.workState !== 'archived' &&
        sessionById.has(rememberedId)
      ) {
        return rememberedId;
      }
    }
    const candidates: Array<{ binding: MatterSessionBinding; session: Session }> = [];
    for (const mid of subtree) {
      for (const b of m.bindingsByMatter.get(mid) ?? []) {
        if (b.workState === 'archived') continue;
        const s = sessionById.get(b.sessionId);
        if (s) candidates.push({ binding: b, session: s });
      }
    }
    if (candidates.length === 0) return undefined;
    // 2. Fallback to the most recently active unarchived coordinator (lastReplyAt || updatedAt desc).
    const coordinators = candidates
      .filter((c) => c.binding.role === 'coordinator')
      .sort(
        (a, b) =>
          compareMatterTimestamps(
            b.binding.lastReplyAt || b.session.updatedAt || '',
            a.binding.lastReplyAt || a.session.updatedAt || '',
          ) || a.session.id.localeCompare(b.session.id),
      );
    if (coordinators.length > 0) return coordinators[0].session.id;
    // 3. Fallback to the most recently active unarchived member session.
    const members = [...candidates].sort((a, b) => {
      const aActive = a.binding.workState === 'active' ? 1 : 0;
      const bActive = b.binding.workState === 'active' ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      return (
        compareMatterTimestamps(b.session.updatedAt ?? '', a.session.updatedAt ?? '') ||
        a.session.id.localeCompare(b.session.id)
      );
    });
    return members[0]?.session.id;
  }

  function setScope(nextScope: string, nextDrill = '', options?: { autoSelect?: boolean }) {
    focusedScope = nextScope;
    drillMatterId = nextDrill;
    if (nextScope && nextScope !== STANDALONE_SCOPE && nextScope !== COORDINATORS_SCOPE) {
      lastMatterScope = nextScope;
      writeStorageString(LAST_MATTER_STORAGE_KEY, nextScope);
    }
    writeStorageString(SCOPE_STORAGE_KEY, nextScope);
    writeStorageString(DRILL_STORAGE_KEY, nextDrill);
    if (options?.autoSelect && workspace && nextScope !== COORDINATORS_SCOPE) {
      const isSplitPane = typeof window === 'undefined' || window.innerWidth > 760;
      if (isSplitPane) {
        const targetKey = nextDrill || nextScope;
        const m = model(workspace);
        const state = host.getState();
        const pickedId = resolveAutoSessionForTarget(m, targetKey, state.sessions);
        if (pickedId) {
          selectionInitialized = true;
          lastSyncedSessionId = pickedId;
          recordSessionForScope(pickedId);
          syncCoordReadCursors(pickedId);
          if (pickedId !== state.selectedSessionId) {
            host.selectSession(pickedId);
          }
        }
      }
    }
    host.invalidate();
  }

  function resolveEffectiveScope(
    m: MatterModel,
    allSessions: readonly Session[],
    selectedSessionId?: string,
    dismissals?: Readonly<Record<string, string>>,
  ): string {
    const roots = m.childrenByParent.get('__root__') ?? [];
    if (roots.length === 0) return STANDALONE_SCOPE;
    if (focusedScope === STANDALONE_SCOPE) return STANDALONE_SCOPE;
    if (focusedScope === COORDINATORS_SCOPE) return COORDINATORS_SCOPE;
    if (focusedScope && m.matterById.has(focusedScope)) {
      return findRootMatterId(m, focusedScope) ?? roots[0].id;
    }
    const sessionMap = new Map(allSessions.map((s) => [s.id, s]));
    const attentionRoot = roots.find(
      (r) => computeSubtreeStats(m, r.id, sessionMap, dismissals).needsHuman > 0,
    );
    if (attentionRoot) return attentionRoot.id;
    if (selectedSessionId) {
      const b = m.bindingBySession.get(selectedSessionId);
      if (b) {
        const rootId = findRootMatterId(m, b.matterId);
        if (rootId) return rootId;
      }
    }
    return roots[0].id;
  }

  function open(id: string) {
    active = id;
    if (id) promoteTarget = null;
    host.invalidate();
  }
  function create(parentId: string | null = null) {
    parent = parentId;
    open('__create__');
  }
  function openPromoteModal(session: Session) {
    active = '';
    promoteTarget = session;
    host.invalidate();
  }
  function closePromoteModal() {
    if (!promoteTarget) return;
    promoteTarget = null;
    host.invalidate();
  }
  async function focusBootstrappedMatter(result: BootstrapMatterResult) {
    active = '';
    promoteTarget = null;
    await refreshWorkspaceNow();
    const latestWorkspace = workspace;
    let rootId = result.matter.id;
    let drill = '';
    if (latestWorkspace) {
      const m = model(latestWorkspace);
      const resolvedRoot = findRootMatterId(m, result.matter.id);
      if (resolvedRoot) {
        rootId = resolvedRoot;
        drill = result.matter.id === resolvedRoot ? '' : result.matter.id;
      }
    }
    setScope(rootId, drill);
    if (result.coordinatorSessionId) {
      selectionInitialized = true;
      lastSyncedSessionId = result.coordinatorSessionId;
      recordSessionForScope(result.coordinatorSessionId);
      syncCoordReadCursors(result.coordinatorSessionId);
      host.selectSession(result.coordinatorSessionId);
    }
    host.invalidate();
  }
  function createSession(matterId: string, role: MatterSessionRole) {
    open('');
    host.openNewSession({
      enableMcp: true,
      pluginData: { matters: { matterId, role, contextMode: 'collaborate' } },
    });
  }
  function refresh() {
    void cache.invalidateQueries({ queryKey: ['matters-workspace'] });
    void cache.invalidateQueries({ queryKey: ['matter-detail'] });
  }
  async function refreshWorkspaceNow() {
    await cache.refetchQueries({ queryKey: ['matters-workspace'] });
    void cache.invalidateQueries({ queryKey: ['matter-detail'] });
    host.refreshCatalog();
  }
  async function resolveNeedsHumanInSidebar(session: Session, dismissCore?: (s: Session) => void) {
    const targets = (workspace?.delegations ?? []).filter(
      (d) => d.status === 'needs-human' && d.childSessionId === session.id,
    );
    const now = new Date().toISOString();
    try {
      if (targets.length > 0) {
        await Promise.all(
          targets.map((d) =>
            client.updateDelegation(d.id, {
              status: 'paused-by-human',
              lastSummary: '用户已在侧边栏一键解除待拍板告警。',
              ...(d.escalation && {
                escalation: {
                  ...d.escalation,
                  resolvedAt: d.escalation.resolvedAt ?? now,
                  resolution: d.escalation.resolution ?? '侧边栏一键解除待拍板',
                },
              }),
            }),
          ),
        );
      }
      dismissCore?.(session);
      clearActionError();
      await refreshWorkspaceNow();
    } catch (err) {
      showActionError(err, {
        zh: '解除待拍板告警失败',
        en: 'Failed to clear decision alert',
      });
    }
  }
  async function assign(sessionId: string, matterId: string | null) {
    try {
      if (matterId)
        await client.assignSessionMatter(matterId, {
          sessionId,
          role: 'member',
          contextMode: 'organize',
        });
      else await client.unassignSessionMatter(sessionId);
      clearActionError();
      await refreshWorkspaceNow();
    } catch (err) {
      showActionError(
        err,
        matterId
          ? { zh: '归入事项失败', en: 'Failed to assign to matter' }
          : { zh: '移出事项失败', en: 'Failed to remove from matter' },
      );
    }
  }
  async function setSessionWorkState(sessionId: string, workState: MatterSessionWorkState) {
    try {
      await client.updateMatterSessionIndex(sessionId, { workState });
      clearActionError();
      await refreshWorkspaceNow();
    } catch (err) {
      showActionError(err, {
        zh: '更新会话状态失败',
        en: 'Failed to update session state',
      });
    }
  }
  async function settleAndSetWorkState(
    sessionId: string,
    workState: MatterSessionWorkState,
    delegationAction: 'complete' | 'cancel',
  ) {
    try {
      const openForChild = (workspace?.delegations ?? []).filter(
        (d) =>
          d.childSessionId === sessionId && d.status !== 'completed' && d.status !== 'cancelled',
      );
      if (openForChild.length > 0) {
        const now = new Date().toISOString();
        const targetStatus: DelegationStatus =
          delegationAction === 'complete' ? 'completed' : 'cancelled';
        await Promise.all(
          openForChild.map((d) =>
            client.updateDelegation(d.id, {
              status: targetStatus,
              ...(d.status === 'needs-human' &&
                d.escalation && {
                  escalation: {
                    ...d.escalation,
                    resolvedAt: d.escalation.resolvedAt ?? now,
                    resolution:
                      d.escalation.resolution ??
                      (delegationAction === 'complete'
                        ? '用户已验收通过并收口'
                        : '用户已取消托管并归档'),
                  },
                }),
            }),
          ),
        );
      }
      await client.updateMatterSessionIndex(sessionId, { workState });
      clearActionError();
      await refreshWorkspaceNow();
    } catch (err) {
      showActionError(err, {
        zh: '收口托管状态失败',
        en: 'Failed to settle delegation',
      });
    }
  }
  async function setSessionRole(matterId: string, sessionId: string, role: MatterSessionRole) {
    try {
      await client.assignSessionMatter(matterId, {
        sessionId,
        role,
        contextMode: role === 'coordinator' ? 'collaborate' : 'organize',
      });
      clearActionError();
      await refreshWorkspaceNow();
    } catch (err) {
      showActionError(err, {
        zh: '更新事项角色失败',
        en: 'Failed to update matter role',
      });
    }
  }
  async function bulkSetSessionWorkState(
    sessionIds: readonly string[],
    workState: MatterSessionWorkState,
  ) {
    if (!sessionIds.length) return false;
    try {
      await Promise.all(sessionIds.map((id) => client.updateMatterSessionIndex(id, { workState })));
      clearActionError();
      await refreshWorkspaceNow();
      return true;
    } catch (err) {
      showActionError(err, {
        zh: '批量更新会话失败',
        en: 'Failed to update sessions',
      });
      return false;
    }
  }

  function buildMatterTargetMenuItems(
    m: MatterModel,
    excludeMatterId: string | undefined,
    onPickMatter: (matterId: string) => void,
  ): SidebarSessionMenuItem[] {
    const out: SidebarSessionMenuItem[] = [];
    const walk = (parentId: string, depth: number) => {
      for (const item of m.childrenByParent.get(parentId) ?? []) {
        if (item.id !== excludeMatterId) {
          out.push({
            id: `matter-${item.id}`,
            label: item.title,
            icon: 'folder',
            ...(depth > 0 && { indent: depth }),
            onSelect: () => onPickMatter(item.id),
          });
        }
        walk(item.id, depth + 1);
      }
    };
    walk('__root__', 0);
    return out;
  }

  function buildSessionMenuItems(
    m: MatterModel,
    s: Session,
    opts: { isEn: boolean; isMuted?: boolean },
  ): SidebarSessionMenuItem[] {
    const { isEn, isMuted = false } = opts;
    const binding = m.bindingBySession.get(s.id);
    if (!binding) {
      const items: SidebarSessionMenuItem[] = [
        {
          id: 'start-matter-coordinator',
          label: isEn ? 'Start Matter as Coordinator' : '以此会话为主控新建事项',
          icon: 'star',
          onSelect: () => openPromoteModal(s),
        },
      ];
      if (m.activeMatters.length > 0) {
        const targets = buildMatterTargetMenuItems(m, undefined, (targetId) => {
          void assign(s.id, targetId);
        });
        if (targets.length > 0) {
          items.push({
            id: 'assign-matter',
            label: isEn ? 'Assign to Matter…' : '归入事项…',
            icon: 'folder',
            dividerBefore: true,
            children: targets,
          });
        }
      }
      return items;
    }

    const del = m.delegationByChild.get(s.id);
    const isReviewing = del?.status === 'reviewing';
    const isActiveOrApproval = del?.status === 'active' || del?.status === 'waiting-approval';
    const isNeedsHuman = del?.status === 'needs-human';
    const isPaused = del?.status === 'paused-by-human';
    const moveTargets = buildMatterTargetMenuItems(m, binding.matterId, (targetId) => {
      void assign(s.id, targetId);
    });
    const items: SidebarSessionMenuItem[] = [];
    if (isMuted) {
      items.push({
        id: 'restore',
        label: isEn ? 'Restore to Active' : '恢复活跃',
        icon: 'restore',
        onSelect: () => void setSessionWorkState(s.id, 'active'),
      });
    } else {
      if (isReviewing) {
        items.push(
          {
            id: 'archive',
            label: isEn ? 'Accept & Archive' : '验收通过并归档',
            icon: 'archive',
            onSelect: () => void setSessionWorkState(s.id, 'archived'),
          },
          {
            id: 'mark-done',
            label: isEn ? 'Accept & Mark Done' : '验收通过并标为已完成',
            icon: 'check',
            onSelect: () => void setSessionWorkState(s.id, 'done'),
          },
        );
      } else if (isActiveOrApproval || isNeedsHuman) {
        items.push({
          id: 'archive',
          label: isEn ? 'Cancel Delegation & Archive' : '取消托管并归档',
          icon: 'archive',
          onSelect: () => void settleAndSetWorkState(s.id, 'archived', 'cancel'),
        });
        if (del?.status !== 'waiting-approval') {
          items.push({
            id: 'mark-done',
            label: isEn ? 'Accept & Mark Done' : '验收通过并标为已完成',
            icon: 'check',
            onSelect: () => void settleAndSetWorkState(s.id, 'done', 'complete'),
          });
        }
      } else if (isPaused) {
        items.push(
          {
            id: 'archive',
            label: isEn ? 'Archive' : '归档',
            icon: 'archive',
            onSelect: () => void settleAndSetWorkState(s.id, 'archived', 'cancel'),
          },
          {
            id: 'mark-done',
            label: isEn ? 'Mark as Done' : '标为已完成',
            icon: 'check',
            onSelect: () => void settleAndSetWorkState(s.id, 'done', 'complete'),
          },
        );
      } else {
        items.push(
          {
            id: 'archive',
            label: isEn ? 'Archive' : '归档',
            icon: 'archive',
            onSelect: () => void setSessionWorkState(s.id, 'archived'),
          },
          {
            id: 'mark-done',
            label: isEn ? 'Mark as Done' : '标为已完成',
            icon: 'check',
            onSelect: () => void setSessionWorkState(s.id, 'done'),
          },
        );
      }
      items.push({
        id: 'toggle-role',
        label:
          binding.role === 'coordinator'
            ? isEn
              ? 'Demote from Lead'
              : '取消主控'
            : isEn
              ? 'Set as Lead'
              : '设为主控',
        icon: 'star',
        dividerBefore: true,
        onSelect: () =>
          void setSessionRole(
            binding.matterId,
            s.id,
            binding.role === 'coordinator' ? 'member' : 'coordinator',
          ),
      });
    }
    if (moveTargets.length > 0) {
      items.push({
        id: 'move-matter',
        label: isEn ? 'Move to Matter…' : '移动到其他事项…',
        icon: 'folder',
        dividerBefore: isMuted,
        children: moveTargets,
      });
    }
    items.push({
      id: 'unassign',
      label: isEn ? 'Remove from Matter' : '移出事项（回到独立）',
      icon: 'logout',
      tone: 'danger',
      dividerBefore: true,
      onSelect: () => void assign(s.id, null),
    });
    return items;
  }

  host.subscribe(() => {
    const state = host.getState();
    if (state.catalogRevision !== revision) {
      revision = state.catalogRevision;
      refresh();
    }
    const nextSelected = state.selectedSessionId ?? '';
    if (!nextSelected) {
      lastSyncedSessionId = '';
      if (workspace && syncCoordReadCursors()) {
        host.invalidate();
      }
      return;
    }
    if (!selectionInitialized) {
      selectionInitialized = true;
      lastSyncedSessionId = nextSelected;
      if (workspace) {
        recordSessionForScope(nextSelected);
        if (syncCoordReadCursors()) host.invalidate();
      }
      return;
    }
    if (nextSelected !== lastSyncedSessionId && workspace) {
      lastSyncedSessionId = nextSelected;
      recordSessionForScope(nextSelected);
      const cursorChanged = syncCoordReadCursors(nextSelected);
      const m = model(workspace);
      if ((m.childrenByParent.get('__root__')?.length ?? 0) === 0) {
        if (cursorChanged) host.invalidate();
        return;
      }
      const binding = m.bindingBySession.get(nextSelected);
      if (binding) {
        if (
          focusedScope === COORDINATORS_SCOPE &&
          binding.role === 'coordinator' &&
          binding.workState !== 'archived'
        ) {
          if (cursorChanged) host.invalidate();
          return;
        }
        const rootId = findRootMatterId(m, binding.matterId);
        const insideDrillSubtree =
          !!drillMatterId && collectActiveSubtreeIds(m, drillMatterId).has(binding.matterId);
        if (rootId && (focusedScope !== rootId || (drillMatterId && !insideDrillSubtree))) {
          setScope(rootId, '');
          return;
        }
      } else if (state.sessions.some((s) => s.id === nextSelected)) {
        if (focusedScope !== STANDALONE_SCOPE) {
          setScope(STANDALONE_SCOPE, '');
          return;
        }
      }
      if (cursorChanged) host.invalidate();
      return;
    }
    if (workspace) {
      recordSessionForScope(nextSelected);
      if (syncCoordReadCursors()) host.invalidate();
    }
  });

  host.registerBubbleTransformer((text) => {
    const callback = parseMatterCallbackEnvelope(text);
    if (callback.isCallback)
      return {
        text: '',
        pills: [
          { label: '事项自动回调 · ' + callback.items.length + ' 条下级进展' },
          ...callback.items.map((item) => ({
            label:
              (item.childTitle || item.childSessionId) +
              ' · ' +
              item.status +
              (item.rounds ? ' (' + item.rounds + ')' : ''),
            title: item.matterTitle,
            sessionId: item.childSessionId,
          })),
        ],
      };
    const parsed = parseMatterEnvelope(text);
    const m = parsed.matter;
    return {
      text: parsed.text,
      pills: m
        ? [
            {
              label: '事项 · ' + m.matterTitle + (m.role === 'coordinator' ? ' · 主控' : ''),
              title: m.path ?? m.matterTitle,
            },
          ]
        : [],
    };
  });

  host.registerMentionRanker(({ pluginData, excludeSessionId, isEn }) => {
    const scope = resolveMatterScope(
      workspace,
      (pluginData?.matters as CreateMatterContext | undefined)?.matterId,
      excludeSessionId,
    );
    const ranks = new Map<string, MentionRank>();
    for (const [id, binding] of scope.bindingBySession) {
      const title = scope.matterById.get(binding.matterId)?.title;
      if (!title) continue;
      const same = binding.matterId === scope.anchorMatterId;
      ranks.set(id, {
        score: same ? 120 : scope.treeMatterIds.has(binding.matterId) ? 75 : 0,
        highlight: same,
        search: title,
        label:
          (same ? (isEn ? 'Same Matter' : '同事项') : title) +
          (binding.role === 'coordinator' ? (isEn ? ' · Lead' : ' · 主控') : ''),
      });
    }
    return ranks;
  });

  host.registerSidebarPartitioner((allSessions, filterCtx) => {
    if (!workspace) return { hiddenSessionIds: [] };
    const m = model(workspace);
    const hasRoots = (m.childrenByParent.get('__root__')?.length ?? 0) > 0;
    const hostState = host.getState();
    const effective = resolveEffectiveScope(
      m,
      allSessions,
      hostState.selectedSessionId,
      hostState.dismissals,
    );
    const suppressStandalone =
      hasRoots &&
      !filterCtx?.hasActiveFilter &&
      effective !== STANDALONE_SCOPE &&
      (effective === COORDINATORS_SCOPE || m.matterById.has(effective));
    return {
      hiddenSessionIds: m.bindingBySession.keys(),
      attentionSessionIds: m.needsHumanSessionIds,
      hasGroups: m.activeMatters.length > 0,
      suppressStandalone,
      searchLabels: new Map(
        [...m.bindingBySession].map(([id, b]) => [id, m.matterById.get(b.matterId)!.title]),
      ),
    };
  });

  host.registerSidebarSessionMenuProvider((session, { isEn }) => {
    if (!workspace) return [];
    const m = model(workspace);
    const binding = m.bindingBySession.get(session.id);
    const del = m.delegationByChild.get(session.id);
    const isMuted =
      !!binding &&
      !isFocusVisibleSession(
        session,
        binding,
        del,
        m.needsHumanSessionIds,
        host.getState().dismissals,
      );
    return buildSessionMenuItems(m, session, { isEn, isMuted });
  });

  function mount<K extends PierWebSlot>(
    name: K,
    render: (context: PierWebSlotContexts[K]) => ReactNode,
  ) {
    host.registerSlot(name, (container, context) => {
      const root = createRoot(container, {
        onUncaughtError: () => console.error('Plugin render failed', name),
      });
      function update(next: PierWebSlotContexts[K]) {
        root.render(<QueryClientProvider client={cache}>{render(next)}</QueryClientProvider>);
      }
      update(context);
      return {
        update,
        dispose() {
          queueMicrotask(() => root.unmount());
        },
      };
    });
  }

  mount('sidebar.top', (ctx) => {
    lastSlotIsEn = ctx.isEn;
    return workspace ? <Tree {...ctx} /> : null;
  });
  mount('session.header.actions', (ctx) => {
    lastSlotIsEn = ctx.isEn;
    return workspace ? <Header {...ctx} /> : null;
  });
  mount('thread.top', (ctx) => {
    lastSlotIsEn = ctx.isEn;
    return workspace ? <ThreadTopEscalations {...ctx} /> : null;
  });
  mount('new-session.fields', (ctx) => (workspace ? <Fields {...ctx} /> : null));
  mount('overlay', () => {
    const isEn = resolveIsEn();
    const errorTitle = error ? (isEn ? error.title.en : error.title.zh) : '';
    const resolvedDetail = error
      ? error.rawError !== undefined
        ? sanitizeErrorReason(error.rawError, isEn)
        : error.message
      : '';
    const errorDetail =
      error && resolvedDetail && resolvedDetail !== errorTitle
        ? resolvedDetail
        : error?.source === 'action' && !resolvedDetail
          ? isEn
            ? 'Please try again.'
            : '请稍后重试'
          : '';
    return (
      <>
        {error && (
          <div
            key={error.id}
            className={
              'matter-error-toast' +
              (error.source === 'query' ? ' is-query' : ' is-action') +
              (errorClosing ? ' is-closing' : '')
            }
            role="alert"
            aria-live="assertive"
            data-testid="matter-error-toast"
            data-error-source={error.source}
          >
            <span className="matter-error-toast-icon" aria-hidden="true">
              <Icon name="alert" size={14} />
            </span>
            <div className="matter-error-toast-body">
              <p className="matter-error-toast-title" data-testid="matter-error-toast-title">
                {errorTitle}
              </p>
              {errorDetail && (
                <p className="matter-error-toast-detail" data-testid="matter-error-toast-detail">
                  {errorDetail}
                </p>
              )}
            </div>
            <button
              type="button"
              className="matter-error-toast-close"
              data-testid="matter-error-toast-close"
              aria-label={isEn ? 'Dismiss' : '关闭'}
              title={isEn ? 'Dismiss' : '关闭'}
              onClick={dismissError}
            >
              <Icon name="close" size={13} />
            </button>
          </div>
        )}
        {active && workspace && (
          <MatterDrawer
            key={active}
            client={client}
            workspace={workspace}
            sessions={host.getState().sessions}
            selectedSessionId={host.getState().selectedSessionId}
            runtimes={host.getState().runtimes}
            isEn={isEn}
            matterId={active}
            createParentId={parent}
            onClose={() => open('')}
            onSelectMatter={open}
            onPickSession={(id) => {
              open('');
              host.selectSession(id);
            }}
            onCreateSessionInMatter={createSession}
            onBootstrapped={focusBootstrappedMatter}
          />
        )}
        {promoteTarget && workspace && (
          <PromoteSessionModal
            key={promoteTarget.id}
            session={promoteTarget}
            workspace={workspace}
            isEn={isEn}
            onClose={closePromoteModal}
            onBootstrapped={focusBootstrappedMatter}
          />
        )}
      </>
    );
  });

  const onVisibilityChange = () => {
    if (disposed || typeof document === 'undefined' || document.visibilityState !== 'visible') {
      return;
    }
    if (syncCoordReadCursors()) {
      host.invalidate();
    }
    if (pendingHiddenQueryRefresh || consecutiveQueryFailures > 0 || error?.source === 'query') {
      pendingHiddenQueryRefresh = false;
      clearQueryRetryTimer();
      void cache.refetchQueries({ queryKey: ['matters-workspace'] });
    }
  };
  const onOnline = () => {
    if (disposed) return;
    if (consecutiveQueryFailures > 0 || error?.source === 'query') {
      clearQueryRetryTimer();
      void cache.refetchQueries({ queryKey: ['matters-workspace'] });
    }
  };
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('online', onOnline);
  }

  const unsubscribe = workspaceQuery.subscribe((result) => {
    if (result.data !== undefined) {
      workspace = result.data;
      const currentSelected = host.getState().selectedSessionId;
      if (currentSelected) {
        recordSessionForScope(currentSelected);
      }
      syncCoordReadCursors();
    }
    if (result.isSuccess) {
      consecutiveQueryFailures = 0;
      queryErrorDismissed = false;
      pendingHiddenQueryRefresh = false;
      clearQueryRetryTimer();
      if (error?.source === 'query') {
        clearErrorTimers();
        error = null;
        errorClosing = false;
      }
      host.invalidate();
      return;
    }
    if (result.isError && result.errorUpdateCount > lastHandledErrorUpdateCount) {
      lastHandledErrorUpdateCount = result.errorUpdateCount;
      const pageHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
      if (pageHidden || isAbortError(result.error)) {
        if (pageHidden) {
          pendingHiddenQueryRefresh = true;
        } else {
          scheduleQueryRetry();
        }
        host.invalidate();
        return;
      }
      consecutiveQueryFailures += 1;
      if (!workspace || consecutiveQueryFailures >= 2) {
        showQueryError(result.error);
      }
      scheduleQueryRetry();
      return;
    }
    host.invalidate();
  });

  return () => {
    disposed = true;
    clearErrorTimers();
    clearQueryRetryTimer();
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', onOnline);
    }
    unsubscribe();
    cache.clear();
  };

  function Tree({
    sessions: filtered,
    selectedSessionId,
    triage,
    isEn,
    hasActiveFilter,
    search,
    grouped,
    dismissals,
    dismissible,
    dismiss,
    mountSessionRow,
  }: PierWebSlotContexts['sidebar.top']) {
    const matterModel = model(workspace!);
    const allSessions = host.getState().sessions;
    const allById = useMemo(() => new Map(allSessions.map((s) => [s.id, s])), [allSessions]);
    const filteredById = useMemo(() => new Map(filtered.map((s) => [s.id, s])), [filtered]);

    const [subExpanded, setSubExpanded] = useState<Record<string, boolean>>(() =>
      readStorageMap(SUB_EXPANDED_STORAGE_KEY),
    );
    const [historyExpanded, setHistoryExpanded] = useState<Record<string, boolean>>(() =>
      readStorageMap(HISTORY_EXPANDED_STORAGE_KEY),
    );
    const [pickerOpen, setPickerOpen] = useState(false);
    const [pickerSearch, setPickerSearch] = useState('');
    const [pickerActiveIndex, setPickerActiveIndex] = useState(0);
    const [pickerAnchor, setPickerAnchor] = useState<{ top: number; left: number; width: number }>({
      top: 140,
      left: 72,
      width: 300,
    });
    const [archiveToast, setArchiveToast] = useState<{
      matterId: string;
      sessionIds: string[];
    } | null>(null);
    const [archivingIdle, setArchivingIdle] = useState(false);
    const scopeBarRef = useRef<HTMLDivElement>(null);
    const pickerInputRef = useRef<HTMLInputElement>(null);
    const pickerListRef = useRef<HTMLDivElement>(null);

    const rootMatters = matterModel.childrenByParent.get('__root__') ?? [];
    const effectiveScope = resolveEffectiveScope(
      matterModel,
      allSessions,
      selectedSessionId,
      dismissals,
    );
    const effectiveDrill =
      effectiveScope !== STANDALONE_SCOPE &&
      effectiveScope !== COORDINATORS_SCOPE &&
      drillMatterId &&
      matterModel.matterById.has(drillMatterId) &&
      findRootMatterId(matterModel, drillMatterId) === effectiveScope
        ? drillMatterId
        : '';

    const rootStatsMap = useMemo(() => {
      const map = new Map<string, SubtreeStats>();
      for (const r of rootMatters) {
        map.set(r.id, computeSubtreeStats(matterModel, r.id, allById, dismissals));
      }
      return map;
    }, [rootMatters, matterModel, allById, dismissals]);

    // Prioritize matters needing attention or actively running so live telemetry surfaces first in picker.
    const orderedRoots = useMemo(() => {
      return [...rootMatters].sort((a, b) => {
        const sa = rootStatsMap.get(a.id);
        const sb = rootStatsMap.get(b.id);
        const aAlert = (sa?.needsHuman ?? 0) > 0 ? 1 : 0;
        const bAlert = (sb?.needsHuman ?? 0) > 0 ? 1 : 0;
        if (aAlert !== bAlert) return bAlert - aAlert;
        const aRun = (sa?.running ?? 0) > 0 ? 1 : 0;
        const bRun = (sb?.running ?? 0) > 0 ? 1 : 0;
        if (aRun !== bRun) return bRun - aRun;
        return 0;
      });
    }, [rootMatters, rootStatsMap]);

    const standaloneAll = useMemo(
      () => allSessions.filter((s) => !matterModel.bindingBySession.has(s.id)),
      [allSessions, matterModel],
    );
    const standaloneAllCount = standaloneAll.length;
    const standaloneAttentionCount = useMemo(
      () =>
        standaloneAll.filter((s) =>
          isLiveAttention(s, matterModel.needsHumanSessionIds, dismissals),
        ).length,
      [standaloneAll, matterModel, dismissals],
    );
    const standaloneRunningCount = useMemo(
      () => standaloneAll.filter(isLiveRunning).length,
      [standaloneAll],
    );
    const standaloneFilteredCount = useMemo(
      () => filtered.filter((s) => !matterModel.bindingBySession.has(s.id)).length,
      [filtered, matterModel],
    );

    const activeCoordinatorEntries = useMemo(() => {
      const entries: Array<{
        session: Session;
        binding: MatterSessionBinding;
        matter: Matter;
        attention: boolean;
        unread: boolean;
        running: boolean;
      }> = [];
      for (const b of matterModel.bindingBySession.values()) {
        if (b.role !== 'coordinator' || b.workState === 'archived') continue;
        const matter = matterModel.matterById.get(b.matterId);
        const s = allById.get(b.sessionId);
        if (!matter || !s) continue;
        entries.push({
          session: s,
          binding: b,
          matter,
          attention: isLiveAttention(s, matterModel.needsHumanSessionIds, dismissals),
          unread: isCoordinatorUnread(b, coordReadAt),
          running: isLiveRunning(s),
        });
      }
      entries.sort((a, b) => {
        const tier = (entry: (typeof entries)[number]) =>
          entry.attention ? 0 : entry.unread ? 1 : entry.running ? 2 : 3;
        const tierDiff = tier(a) - tier(b);
        if (tierDiff !== 0) return tierDiff;
        const timeA = maxTimestamp(a.binding.lastReplyAt, a.session.updatedAt);
        const timeB = maxTimestamp(b.binding.lastReplyAt, b.session.updatedAt);
        return compareMatterTimestamps(timeB, timeA) || a.session.id.localeCompare(b.session.id);
      });
      return entries;
    }, [matterModel, allById, dismissals, workspace, selectedSessionId, coordReadVersion]);

    const coordinatorsAttentionCount = useMemo(
      () => activeCoordinatorEntries.filter((e) => e.attention).length,
      [activeCoordinatorEntries],
    );
    const coordinatorsUnreadCount = useMemo(
      () => activeCoordinatorEntries.filter((e) => e.unread).length,
      [activeCoordinatorEntries],
    );
    const coordinatorsRunningCount = useMemo(
      () => activeCoordinatorEntries.filter((e) => e.running).length,
      [activeCoordinatorEntries],
    );
    const visibleCoordinatorEntries = useMemo(
      () => activeCoordinatorEntries.filter((e) => filteredById.has(e.session.id)),
      [activeCoordinatorEntries, filteredById],
    );

    interface FlatPickerOption {
      key: string;
      kind: 'matter' | 'standalone';
      matter?: Matter;
      depth: number;
      rootId: string;
      drillId: string;
      stats?: SubtreeStats;
      isSelected: boolean;
    }

    const pickerOptions = useMemo<FlatPickerOption[]>(() => {
      const q = pickerSearch.trim().toLowerCase();
      const out: FlatPickerOption[] = [];
      const collectBranch = (m: Matter, depth: number): FlatPickerOption[] => {
        const children = matterModel.childrenByParent.get(m.id) ?? [];
        const childRows = children.flatMap((child) => collectBranch(child, depth + 1));
        const selfMatches = !q || m.title.toLowerCase().includes(q);
        if (!selfMatches && childRows.length === 0) return [];
        const st = computeSubtreeStats(matterModel, m.id, allById, dismissals);
        const rootId = findRootMatterId(matterModel, m.id) ?? m.id;
        const isSelected =
          !hasActiveFilter &&
          ((depth === 0 && effectiveScope === m.id && !effectiveDrill) ||
            (depth > 0 && effectiveDrill === m.id));
        return [
          {
            key: m.id,
            kind: 'matter',
            matter: m,
            depth,
            rootId,
            drillId: m.id === rootId ? '' : m.id,
            stats: st,
            isSelected,
          },
          ...childRows,
        ];
      };
      for (const root of orderedRoots) {
        out.push(...collectBranch(root, 0));
      }
      if (!q || '独立会话 standalone'.includes(q)) {
        out.push({
          key: STANDALONE_SCOPE,
          kind: 'standalone',
          depth: 0,
          rootId: STANDALONE_SCOPE,
          drillId: '',
          isSelected: !hasActiveFilter && effectiveScope === STANDALONE_SCOPE,
        });
      }
      return out;
    }, [
      pickerSearch,
      orderedRoots,
      matterModel,
      allById,
      dismissals,
      hasActiveFilter,
      effectiveScope,
      effectiveDrill,
    ]);

    function openPicker() {
      const rect = scopeBarRef.current?.getBoundingClientRect();
      if (rect) {
        const vw = window.innerWidth;
        const width = Math.min(316, Math.max(264, rect.width));
        const left = Math.max(8, Math.min(rect.left, vw - width - 8));
        setPickerAnchor({ top: Math.min(rect.bottom + 4, window.innerHeight - 160), left, width });
      }
      setPickerSearch('');
      setPickerOpen((prev) => {
        if (!prev) {
          const curIdx = pickerOptions.findIndex((o) => o.kind === 'matter' && o.isSelected);
          setPickerActiveIndex(curIdx >= 0 ? curIdx : 0);
        }
        return !prev;
      });
    }

    function selectPickerOption(opt: FlatPickerOption) {
      setScope(opt.rootId, opt.drillId, { autoSelect: true });
      setPickerOpen(false);
    }

    // Global ⌘J / Ctrl+J shortcut to toggle the quick matter switcher safely (never hijacking active inputs).
    useEffect(() => {
      if (grouped || rootMatters.length === 0) return;
      const onGlobalKey = (event: KeyboardEvent) => {
        if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'j') return;
        const target = event.target as HTMLElement | null;
        const isPickerInput = target === pickerInputRef.current;
        const isEditable =
          !!target &&
          !isPickerInput &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable);
        if (isEditable) return;
        event.preventDefault();
        openPicker();
      };
      window.addEventListener('keydown', onGlobalKey);
      return () => window.removeEventListener('keydown', onGlobalKey);
    }, [grouped, rootMatters.length, pickerOptions]);

    // Keyboard navigation inside the open picker (↑ / ↓ / Enter / Escape).
    useEffect(() => {
      if (!pickerOpen) return;
      pickerInputRef.current?.focus();
      const onKey = (event: KeyboardEvent) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          setPickerOpen(false);
        } else if (event.key === 'ArrowDown') {
          event.preventDefault();
          setPickerActiveIndex((prev) =>
            pickerOptions.length ? (prev + 1) % pickerOptions.length : 0,
          );
        } else if (event.key === 'ArrowUp') {
          event.preventDefault();
          setPickerActiveIndex((prev) =>
            pickerOptions.length ? (prev - 1 + pickerOptions.length) % pickerOptions.length : 0,
          );
        } else if (event.key === 'Enter') {
          const picked = pickerOptions[pickerActiveIndex];
          if (picked) {
            event.preventDefault();
            selectPickerOption(picked);
          }
        }
      };
      window.addEventListener('keydown', onKey);
      return () => window.removeEventListener('keydown', onKey);
    }, [pickerOpen, pickerOptions, pickerActiveIndex]);

    useEffect(() => {
      if (!pickerOpen) return;
      if (pickerActiveIndex === 0 && pickerListRef.current) {
        pickerListRef.current.scrollTop = 0;
        return;
      }
      const el = pickerListRef.current?.querySelector<HTMLElement>(
        `[data-picker-index="${pickerActiveIndex}"]`,
      );
      el?.scrollIntoView({ block: 'nearest' });
    }, [pickerOpen, pickerActiveIndex]);

    if (grouped) return null;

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

    function renderSessionItem(
      s: Session,
      extra?: {
        role?: MatterSessionRole;
        delegation?: MatterDelegation;
        indent?: number;
        muted?: boolean;
        matterTag?: string;
        replyPreview?: string;
        unread?: boolean;
        onRowClick?: () => void;
      },
    ) {
      const del = extra?.delegation ?? matterModel.delegationByChild.get(s.id);
      const delLabel = del ? delegationShortLabel[del.status][isEn ? 'en' : 'zh'] : undefined;
      const escalatedList = matterModel.needsHumanByChild.get(s.id) ?? [];
      const primaryEsc = escalatedList[0];
      const escReason =
        primaryEsc?.escalation?.reason || primaryEsc?.lastSummary || primaryEsc?.goal;
      const pills: SidebarSessionPill[] = [];
      if (extra?.matterTag) {
        pills.push({ label: extra.matterTag, tone: 'muted' });
      }
      if (extra?.role === 'coordinator') {
        pills.push({ label: isEn ? 'Lead' : '主控', tone: 'neutral' });
      }
      // Deduplicate: when already displaying live green "执行中", omit redundant green "托管中".
      const redundantActivePill = del?.status === 'active' && isLiveRunning(s);
      if (
        del &&
        del.status !== 'completed' &&
        del.status !== 'cancelled' &&
        delLabel &&
        !redundantActivePill
      ) {
        const pillTitle =
          del.status === 'needs-human'
            ? isEn
              ? `Decision needed: ${escReason || del.goal}`
              : `待拍板：${escReason || del.goal}`
            : undefined;
        pills.push({
          label: delLabel,
          tone: delegationPillTone(del.status),
          ...(pillTitle && { title: pillTitle }),
        });
      }
      const subtitle = primaryEsc ? escReason : extra?.replyPreview || undefined;
      const subtitleTitle = primaryEsc
        ? isEn
          ? `Decision needed: ${escReason}`
          : `待人工拍板：${escReason}`
        : extra?.replyPreview || undefined;
      const action: SidebarSessionAction | undefined = primaryEsc
        ? {
            label: isEn ? 'Clear decision alert' : '解除待拍板告警',
            title: isEn
              ? 'Acknowledge and clear from Attention (pauses delegation)'
              : '一键解除待拍板告警（转为人工接管并移出待介入）',
            icon: 'close',
            onClick: () => {
              void resolveNeedsHumanInSidebar(s, dismissible.has(s.id) ? dismiss : undefined);
            },
          }
        : undefined;
      const isMuted = Boolean(extra?.muted);
      const isBlockingDelegation = del?.status === 'active' || del?.status === 'waiting-approval';
      const quickAction: SidebarSessionAction | undefined =
        !action && (isMuted || !isBlockingDelegation)
          ? isMuted
            ? {
                label: isEn ? 'Restore to active' : '恢复活跃',
                title: isEn ? 'Restore back to active list' : '一键恢复到活跃列表',
                icon: 'restore',
                testId: 'session-quick-restore-btn',
                onClick: () => void setSessionWorkState(s.id, 'active'),
              }
            : del?.status === 'reviewing'
              ? {
                  label: isEn ? 'Accept & Archive' : '验收通过并归档',
                  title: isEn
                    ? 'Complete review and archive to Completed & History'
                    : '验收通过并归档到「已完成与历史」',
                  icon: 'archive',
                  testId: 'session-quick-archive-btn',
                  onClick: () => void setSessionWorkState(s.id, 'archived'),
                }
              : del?.status === 'paused-by-human'
                ? {
                    label: isEn ? 'Archive' : '归档',
                    title: isEn ? 'Archive to Completed & History' : '一键归档到「已完成与历史」',
                    icon: 'archive',
                    testId: 'session-quick-archive-btn',
                    onClick: () => void settleAndSetWorkState(s.id, 'archived', 'cancel'),
                  }
                : {
                    label: isEn ? 'Archive' : '归档',
                    title: isEn ? 'Archive to Completed & History' : '一键归档到「已完成与历史」',
                    icon: 'archive',
                    testId: 'session-quick-archive-btn',
                    onClick: () => void setSessionWorkState(s.id, 'archived'),
                  }
          : undefined;
      const menuItems = buildSessionMenuItems(matterModel, s, { isEn, isMuted });
      return (
        <HostSessionRow
          key={s.id}
          session={s}
          pills={pills.length ? pills : undefined}
          indent={extra?.indent}
          muted={extra?.muted}
          unread={extra?.unread}
          onRowClick={extra?.onRowClick}
          subtitle={subtitle}
          subtitleTitle={subtitleTitle}
          action={action}
          quickAction={quickAction}
          menuItems={menuItems}
          mountSessionRow={mountSessionRow}
        />
      );
    }

    function buildMatterSessionLists(matterId: string) {
      const bindings = matterModel.bindingsByMatter.get(matterId) ?? [];
      const visibleBindings = bindings.filter((b) => filteredById.has(b.sessionId));
      const visibleIds = new Set(visibleBindings.map((b) => b.sessionId));
      const bindingMap = new Map(visibleBindings.map((b) => [b.sessionId, b]));

      const activeBindings: MatterSessionBinding[] = [];
      const historyBindings: MatterSessionBinding[] = [];
      for (const b of visibleBindings) {
        const s = filteredById.get(b.sessionId);
        if (!s) continue;
        const del = matterModel.delegationByChild.get(b.sessionId);
        if (isFocusVisibleSession(s, b, del, matterModel.needsHumanSessionIds, dismissals)) {
          activeBindings.push(b);
        } else {
          historyBindings.push(b);
        }
      }

      const renderOrderedGroup = (group: MatterSessionBinding[], muted: boolean): ReactNode[] => {
        const groupIds = new Set(group.map((b) => b.sessionId));
        const delegatedChildInGroup = new Set<string>();
        const childrenBySup = new Map<
          string,
          Array<{ session: Session; delegation: MatterDelegation }>
        >();
        for (const b of group) {
          const children = matterModel.delegationsBySupervisor.get(b.sessionId) ?? [];
          for (const d of children) {
            if (groupIds.has(d.childSessionId) && d.childSessionId !== b.sessionId) {
              delegatedChildInGroup.add(d.childSessionId);
              const list = childrenBySup.get(b.sessionId) ?? [];
              const childSession = filteredById.get(d.childSessionId);
              if (childSession && !list.some((x) => x.session.id === childSession.id)) {
                list.push({ session: childSession, delegation: d });
                childrenBySup.set(b.sessionId, list);
              }
            }
          }
        }

        const topBindings = group
          .filter((b) => !delegatedChildInGroup.has(b.sessionId))
          .sort((a, b) => {
            if (a.role !== b.role) return a.role === 'coordinator' ? -1 : 1;
            const sa = filteredById.get(a.sessionId);
            const sb = filteredById.get(b.sessionId);
            return (sb?.updatedAt ?? '').localeCompare(sa?.updatedAt ?? '');
          });

        const rendered = new Set<string>();
        const renderBranch = (
          sessionId: string,
          indent: number,
          delegation?: MatterDelegation,
        ): ReactNode[] => {
          if (rendered.has(sessionId)) return [];
          const s = filteredById.get(sessionId);
          if (!s) return [];
          rendered.add(sessionId);
          const b = bindingMap.get(sessionId);
          const out: ReactNode[] = [
            renderSessionItem(s, { role: b?.role, delegation, indent, muted }),
          ];
          for (const child of childrenBySup.get(sessionId) ?? []) {
            out.push(...renderBranch(child.session.id, indent + 1, child.delegation));
          }
          return out;
        };

        const nodes: ReactNode[] = [];
        for (const b of topBindings) {
          nodes.push(...renderBranch(b.sessionId, 0));
        }
        for (const b of group) {
          if (!rendered.has(b.sessionId)) {
            nodes.push(...renderBranch(b.sessionId, 0));
          }
        }
        return nodes;
      };

      // Also check if history items were delegated under a visible active supervisor (for clean indent)
      return {
        totalCount: visibleIds.size,
        activeNodes: renderOrderedGroup(activeBindings, false),
        historyNodes: renderOrderedGroup(historyBindings, true),
        historyCount: historyBindings.length,
      };
    }

    // Zero active matters: render minimal quiet header bar without any switcher bloat.
    if (rootMatters.length === 0) {
      return (
        <div className="matter-section-bar">
          <span className="matter-section-label">
            <span>{isEn ? 'Matters' : '事项'}</span>
          </span>
          <button
            type="button"
            className="matter-create-btn"
            data-testid="create-matter-btn"
            onClick={() => create(null)}
            aria-label={isEn ? 'New Matter' : '新建事项'}
            title={isEn ? 'New Matter (recursive group)' : '新建事项分组（支持多级嵌套与主控托管）'}
          >
            <Icon name="plus" size={12} />
            <span>{isEn ? 'New Matter' : '新建事项'}</span>
          </button>
        </div>
      );
    }

    // Render Focused Matter Workspace (Root or Drilled Sub-Matter)
    function renderFocusedMatter(matter: Matter) {
      const ancestors = getMatterAncestors(matterModel, matter.id);
      const parentAncestors = ancestors.slice(0, -1);
      const direct = buildMatterSessionLists(matter.id);
      const childMatters = matterModel.childrenByParent.get(matter.id) ?? [];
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
                    {isEn
                      ? `Clean ${idleArchivableIds.length}`
                      : `清理 ${idleArchivableIds.length}`}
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

          {direct.totalCount === 0 && childMatters.length === 0 && (
            <p className="matter-node-empty">
              {isEn
                ? 'No sessions yet — click title to configure or + to create.'
                : '暂无会话，点击事项名配置或点右上角新建'}
            </p>
          )}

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
                    <span className="matter-node-count">{subStats.sessions}</span>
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
                              {isEn
                                ? `Alert ${gcStats.needsHuman}`
                                : `待介入 ${gcStats.needsHuman}`}
                            </span>
                          )}
                          <span className="matter-node-count">{gcStats.sessions}</span>
                          <Icon name="arrowRight" size={11} />
                        </button>
                      );
                    })}
                    {subLists.totalCount === 0 && grandChildren.length === 0 && (
                      <p className="matter-node-empty">
                        {isEn ? 'No sessions in this sub-matter.' : '该子事项暂无会话'}
                      </p>
                    )}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      );
    }

    // Render Cross-Matter Global Search / Triage Breakout View
    function renderGlobalFilteredResults() {
      const needle = search.trim().toLowerCase();
      const matchedMatters =
        needle && triage === 'all'
          ? matterModel.activeMatters.filter((m) => m.title.toLowerCase().includes(needle))
          : [];
      const boundMatches = filtered
        .filter((s) => matterModel.bindingBySession.has(s.id))
        .sort((a, b) => {
          const aAlert = isLiveAttention(a, matterModel.needsHumanSessionIds, dismissals) ? 1 : 0;
          const bAlert = isLiveAttention(b, matterModel.needsHumanSessionIds, dismissals) ? 1 : 0;
          if (aAlert !== bAlert) return bAlert - aAlert;
          const aRun = isLiveRunning(a) ? 1 : 0;
          const bRun = isLiveRunning(b) ? 1 : 0;
          if (aRun !== bRun) return bRun - aRun;
          return (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '');
        });

      if (matchedMatters.length === 0 && boundMatches.length === 0) return null;

      return (
        <div className="matter-global-results" data-testid="matter-global-results">
          <div className="matter-global-banner">
            <span>
              {isEn
                ? `Across all matters · ${boundMatches.length} matched`
                : `跨全部事项 · 命中 ${boundMatches.length} 条`}
            </span>
          </div>
          {matchedMatters.length > 0 && (
            <div className="matter-quick-jump-list">
              {matchedMatters.slice(0, 4).map((m) => {
                const rootId = findRootMatterId(matterModel, m.id) ?? m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    className="matter-quick-jump-row"
                    onClick={() =>
                      setScope(rootId, m.id === rootId ? '' : m.id, { autoSelect: true })
                    }
                  >
                    <Icon name="folder" size={12} />
                    <span>{m.title}</span>
                    <Icon name="arrowRight" size={11} />
                  </button>
                );
              })}
            </div>
          )}
          {boundMatches.length > 0 && (
            <ul className="session-list">
              {boundMatches.map((s) => {
                const b = matterModel.bindingBySession.get(s.id);
                const m = b ? matterModel.matterById.get(b.matterId) : undefined;
                return renderSessionItem(s, {
                  role: b?.role,
                  matterTag: m?.title,
                });
              })}
            </ul>
          )}
        </div>
      );
    }

    // Render All-Matters Searchable Quick Picker Popover / Mobile Bottom Sheet
    function renderPickerOverlay() {
      if (!pickerOpen) return null;
      const matterOpts = pickerOptions.filter((o) => o.kind === 'matter');
      const standaloneOptIndex = pickerOptions.findIndex((o) => o.kind === 'standalone');
      const standaloneOpt = standaloneOptIndex >= 0 ? pickerOptions[standaloneOptIndex] : undefined;

      return createPortal(
        <div
          className="matter-picker-backdrop"
          role="presentation"
          onClick={(e) => {
            if (e.target === e.currentTarget) setPickerOpen(false);
          }}
        >
          <div
            className="matter-picker-popover"
            data-testid="matter-picker-popover"
            role="dialog"
            aria-label={isEn ? 'Switch matter' : '快速切换事项'}
            style={
              window.innerWidth > 760
                ? {
                    top: pickerAnchor.top,
                    left: pickerAnchor.left,
                    width: pickerAnchor.width,
                  }
                : undefined
            }
          >
            <div className="matter-picker-handle" aria-hidden="true" />
            <div className="matter-picker-head">
              <span className="matter-picker-search-icon" aria-hidden="true">
                <Icon name="search" size={13} />
              </span>
              <input
                ref={pickerInputRef}
                type="search"
                data-testid="matter-picker-search"
                placeholder={isEn ? 'Filter matters or sub-matters…' : '搜索事项或子事项名称…'}
                aria-label={isEn ? 'Search matters' : '搜索事项'}
                value={pickerSearch}
                onChange={(e) => {
                  setPickerSearch(e.target.value);
                  setPickerActiveIndex(0);
                }}
              />
              <span className="matter-picker-kbd" aria-hidden="true">
                ⌘J
              </span>
              <button
                type="button"
                className="matter-picker-close"
                aria-label={isEn ? 'Close' : '关闭'}
                onClick={() => setPickerOpen(false)}
              >
                <Icon name="close" size={13} />
              </button>
            </div>
            <div ref={pickerListRef} className="matter-picker-list">
              {matterOpts.length > 0 ? (
                matterOpts.map((opt, idx) => {
                  const m = opt.matter!;
                  const st = opt.stats!;
                  const isHighlighted = idx === pickerActiveIndex;
                  return (
                    <button
                      key={opt.key}
                      type="button"
                      className={
                        'matter-picker-item' +
                        (opt.depth > 0 ? ' is-sub' : '') +
                        (opt.isSelected ? ' is-selected' : '') +
                        (isHighlighted ? ' is-highlighted' : '')
                      }
                      style={
                        opt.depth > 0
                          ? { paddingLeft: 10 + Math.min(opt.depth, 4) * 14 }
                          : undefined
                      }
                      data-testid="matter-picker-item"
                      data-matter-id={m.id}
                      data-picker-index={idx}
                      onMouseEnter={() => setPickerActiveIndex(idx)}
                      onClick={() => selectPickerOption(opt)}
                    >
                      <Icon name="folder" size={13} />
                      <span className="matter-picker-item-title">{m.title}</span>
                      <span className="matter-picker-item-tail">
                        {st.needsHuman > 0 && (
                          <span className="matter-alert-pill">
                            {isEn ? `Alert ${st.needsHuman}` : `待介入 ${st.needsHuman}`}
                          </span>
                        )}
                        {st.running > 0 && (
                          <span className="matter-signal is-live">
                            <i aria-hidden="true" />
                            {st.running}
                          </span>
                        )}
                        <span className="matter-picker-ratio">
                          {st.active}/{st.sessions}
                        </span>
                        <span className="matter-picker-check" aria-hidden="true">
                          {opt.isSelected && <Icon name="check" size={12} />}
                        </span>
                      </span>
                    </button>
                  );
                })
              ) : (
                <p className="matter-picker-empty">
                  {isEn ? 'No matching matters.' : '没有匹配的事项'}
                </p>
              )}
            </div>
            {standaloneOpt && (
              <div className="matter-picker-pinned">
                <button
                  type="button"
                  className={
                    'matter-picker-item' +
                    (standaloneOpt.isSelected ? ' is-selected' : '') +
                    (standaloneOptIndex === pickerActiveIndex ? ' is-highlighted' : '')
                  }
                  data-testid="matter-picker-standalone"
                  data-picker-index={standaloneOptIndex}
                  onMouseEnter={() => setPickerActiveIndex(standaloneOptIndex)}
                  onClick={() => selectPickerOption(standaloneOpt)}
                >
                  <span className="matter-picker-item-title">
                    {isEn ? 'Standalone Sessions' : '独立会话（未归属事项）'}
                  </span>
                  <span className="matter-picker-item-tail">
                    <span className="matter-picker-ratio">{standaloneAllCount}</span>
                    <span className="matter-picker-check" aria-hidden="true">
                      {standaloneOpt.isSelected && <Icon name="check" size={12} />}
                    </span>
                  </span>
                </button>
              </div>
            )}
            <div className="matter-picker-foot">
              <button
                type="button"
                className="matter-picker-create"
                onClick={() => {
                  setPickerOpen(false);
                  create(null);
                }}
              >
                <Icon name="plus" size={12} />
                <span>{isEn ? 'New Matter' : '新建事项分组'}</span>
              </button>
            </div>
          </div>
        </div>,
        document.body,
      );
    }

    function renderCoordinatorsView() {
      if (visibleCoordinatorEntries.length === 0) {
        return (
          <p className="matter-node-empty" data-testid="matter-coordinators-empty">
            {isEn ? 'No active coordinator sessions yet.' : '当前各活跃事项暂无主控会话'}
          </p>
        );
      }
      return (
        <div className="matter-coordinators-list" data-testid="matter-coordinators-list">
          <div className="session-section-divider">
            <span>{isEn ? 'Coordinators' : '主控会话'}</span>
            <small>{visibleCoordinatorEntries.length}</small>
          </div>
          <ul className="session-list">
            {visibleCoordinatorEntries.map(({ session, binding, matter, unread }) =>
              renderSessionItem(session, {
                matterTag: matter.title,
                replyPreview: binding.lastReplyPreview,
                unread,
                onRowClick: () => markCoordinatorRead(session.id),
              }),
            )}
          </ul>
        </div>
      );
    }

    const activeMatterTarget =
      effectiveScope !== STANDALONE_SCOPE && effectiveScope !== COORDINATORS_SCOPE
        ? matterModel.matterById.get(effectiveDrill || effectiveScope)
        : undefined;
    const isStandaloneActive = !hasActiveFilter && effectiveScope === STANDALONE_SCOPE;
    const isCoordinatorsActive = !hasActiveFilter && effectiveScope === COORDINATORS_SCOPE;
    const isMatterActive =
      !hasActiveFilter &&
      effectiveScope !== STANDALONE_SCOPE &&
      effectiveScope !== COORDINATORS_SCOPE &&
      !!activeMatterTarget;
    const lastMatter =
      lastMatterScope && matterModel.matterById.has(lastMatterScope)
        ? matterModel.matterById.get(lastMatterScope)
        : undefined;

    let otherAttention = 0;
    let otherRunning = 0;
    let totalMatterAttention = 0;
    let totalMatterRunning = 0;
    for (const r of rootMatters) {
      const st = rootStatsMap.get(r.id);
      if (!st) continue;
      totalMatterAttention += st.needsHuman;
      totalMatterRunning += st.running;
      if (r.id !== effectiveScope) {
        otherAttention += st.needsHuman;
        otherRunning += st.running;
      }
    }
    const badgeAttention = isMatterActive ? otherAttention : totalMatterAttention;
    const badgeRunning = isMatterActive ? otherRunning : totalMatterRunning;
    const dropdownLabel = activeMatterTarget
      ? activeMatterTarget.title
      : lastMatter
        ? lastMatter.title
        : isEn
          ? `Matters (${rootMatters.length})`
          : `事项 (${rootMatters.length})`;

    const coordDotTone =
      coordinatorsAttentionCount > 0
        ? 'alert'
        : coordinatorsUnreadCount > 0
          ? 'unread'
          : coordinatorsRunningCount > 0
            ? 'live'
            : null;
    const coordBtnTitle =
      coordinatorsAttentionCount > 0
        ? isEn
          ? `Coordinator sessions across matters (${coordinatorsAttentionCount} needing attention)`
          : `跨事项主控会话（${coordinatorsAttentionCount} 条待介入）`
        : coordinatorsUnreadCount > 0
          ? isEn
            ? `Coordinator sessions across matters (${coordinatorsUnreadCount} new repl${coordinatorsUnreadCount > 1 ? 'ies' : 'y'})`
            : `跨事项主控会话（${coordinatorsUnreadCount} 条新回复）`
          : coordinatorsRunningCount > 0
            ? isEn
              ? `Coordinator sessions across matters (${coordinatorsRunningCount} running)`
              : `跨事项主控会话（${coordinatorsRunningCount} 个运行中）`
            : isEn
              ? 'Coordinator sessions across active matters'
              : '跨全部活跃事项的主控会话';

    return (
      <div className="matter-tree" data-testid="matter-tree">
        <div
          ref={scopeBarRef}
          className={'matter-scope-bar' + (hasActiveFilter ? ' is-global-filter' : '')}
          data-testid="matter-scope-bar"
        >
          <button
            type="button"
            className={'matter-scope-standalone-btn' + (isStandaloneActive ? ' is-active' : '')}
            aria-pressed={isStandaloneActive}
            data-testid="matter-scope-standalone"
            title={isEn ? 'Standalone sessions' : '未归属任何事项的独立会话'}
            onClick={() => setScope(STANDALONE_SCOPE, '', { autoSelect: true })}
          >
            <span>{isEn ? 'Standalone' : '独立'}</span>
            {!isStandaloneActive && standaloneAttentionCount > 0 ? (
              <span className="matter-dot-only is-alert" aria-hidden="true" />
            ) : !isStandaloneActive && standaloneRunningCount > 0 ? (
              <span className="matter-dot-only is-live" aria-hidden="true" />
            ) : null}
          </button>

          <button
            type="button"
            className={'matter-scope-coordinators-btn' + (isCoordinatorsActive ? ' is-active' : '')}
            aria-pressed={isCoordinatorsActive}
            data-testid="matter-scope-coordinators"
            title={coordBtnTitle}
            onClick={() => setScope(COORDINATORS_SCOPE, '')}
          >
            <span>{isEn ? 'Leads' : '主控'}</span>
            {coordDotTone && (
              <span
                className={'matter-dot-only is-' + coordDotTone}
                data-testid="matter-coordinators-dot"
                data-tone={coordDotTone}
                aria-hidden="true"
              />
            )}
          </button>

          <button
            type="button"
            className={
              'matter-scope-dropdown' +
              (isMatterActive ? ' is-active' : '') +
              (pickerOpen ? ' is-open' : '')
            }
            data-testid="matter-picker-btn"
            data-active-matter-id={activeMatterTarget?.id ?? ''}
            aria-expanded={pickerOpen}
            aria-haspopup="dialog"
            title={
              activeMatterTarget
                ? `${activeMatterTarget.title} · ${isEn ? 'Switch matter (⌘J)' : '点击切换事项（⌘J）'}`
                : isEn
                  ? 'Switch or search all matters (⌘J)'
                  : '切换或搜索全部事项（⌘J）'
            }
            onClick={openPicker}
          >
            <Icon name="folder" size={13} />
            <span className="matter-scope-dropdown-label">{dropdownLabel}</span>
            {badgeAttention > 0 ? (
              <span
                className="matter-signal is-alert"
                data-testid="matter-other-signal"
                title={
                  isMatterActive
                    ? isEn
                      ? `${badgeAttention} alert${badgeAttention > 1 ? 's' : ''} in other matters`
                      : `其他事项有 ${badgeAttention} 条待介入`
                    : isEn
                      ? `${badgeAttention} alert${badgeAttention > 1 ? 's' : ''} in matters`
                      : `事项中共有 ${badgeAttention} 条待介入`
                }
              >
                <i aria-hidden="true" />
                {badgeAttention}
              </span>
            ) : badgeRunning > 0 ? (
              <span
                className="matter-signal is-live"
                data-testid="matter-other-signal"
                title={
                  isMatterActive
                    ? isEn
                      ? `${badgeRunning} running in other matters`
                      : `其他事项有 ${badgeRunning} 条运行中`
                    : isEn
                      ? `${badgeRunning} running in matters`
                      : `事项中共有 ${badgeRunning} 条运行中`
                }
              >
                <i aria-hidden="true" />
                {badgeRunning}
              </span>
            ) : null}
            <span className="matter-scope-dropdown-chevron" aria-hidden="true">
              <Icon name="chevronDown" size={12} />
            </span>
          </button>

          <button
            type="button"
            className="matter-scope-action-btn matter-create-compact"
            data-testid="create-matter-btn"
            aria-label={isEn ? 'New Matter' : '新建事项'}
            title={isEn ? 'New Matter' : '新建事项分组'}
            onClick={() => create(null)}
          >
            <Icon name="plus" size={12} />
          </button>
        </div>

        {hasActiveFilter ? (
          renderGlobalFilteredResults()
        ) : effectiveScope === STANDALONE_SCOPE ? (
          standaloneFilteredCount === 0 ? (
            <p className="matter-node-empty">
              {isEn ? 'No standalone sessions.' : '当前没有未归属事项的独立会话'}
            </p>
          ) : null
        ) : effectiveScope === COORDINATORS_SCOPE ? (
          renderCoordinatorsView()
        ) : activeMatterTarget ? (
          renderFocusedMatter(activeMatterTarget)
        ) : null}

        {renderPickerOverlay()}
      </div>
    );
  }

  function Header({ session, isEn }: PierWebSlotContexts['session.header.actions']) {
    const mattersWorkspace = workspace;
    const onOpenMatter = open;
    const onCreateMatter = create;
    const onAssignMatter = assign;
    const matterMenu = useRef<HTMLDetailsElement>(null);
    const activeMatters = (mattersWorkspace?.matters ?? []).filter((m) => m.status === 'active');
    const sessionBinding = session
      ? mattersWorkspace?.bindings.find((b) => b.sessionId === session.id)
      : undefined;
    const sessionMatter = sessionBinding
      ? activeMatters.find((m) => m.id === sessionBinding.matterId)
      : undefined;
    return (
      <>
        {sessionMatter && (
          <button
            type="button"
            className="matter-thread-pill"
            data-testid="thread-matter-badge"
            title={
              isEn ? `Open matter ${sessionMatter.title}` : `打开事项「${sessionMatter.title}」`
            }
            onClick={() => onOpenMatter?.(sessionMatter.id)}
          >
            <Icon name="folder" size={11} />
            <span>{sessionMatter.title}</span>
            {sessionBinding?.role === 'coordinator' && <em>{isEn ? 'Lead' : '主控'}</em>}
          </button>
        )}
        {mattersWorkspace && onAssignMatter && (
          <details className="head-menu" ref={matterMenu}>
            <summary
              className="icon-button"
              aria-label={isEn ? 'Assign to matter' : '归入事项'}
              title={isEn ? 'Assign to matter' : '归入事项 / 事项管理'}
              data-testid="thread-matter-menu"
            >
              <Icon name="folder" size={15} />
            </summary>
            <nav aria-label={isEn ? 'Matter actions' : '事项归属'}>
              {!sessionMatter && (
                <button
                  type="button"
                  data-testid="thread-start-matter-coordinator"
                  onClick={() => {
                    matterMenu.current!.open = false;
                    openPromoteModal(session);
                  }}
                >
                  <small>{isEn ? 'Lead' : '升格'}</small>
                  <span>{isEn ? 'Start Matter as Coordinator' : '以此会话为主控新建事项'}</span>
                </button>
              )}
              {sessionMatter && onOpenMatter && (
                <button
                  type="button"
                  onClick={() => {
                    matterMenu.current!.open = false;
                    onOpenMatter(sessionMatter.id);
                  }}
                >
                  <small>工作台</small>
                  <span>打开「{sessionMatter.title}」</span>
                </button>
              )}
              {activeMatters.map((m) => (
                <button
                  type="button"
                  key={m.id}
                  disabled={sessionMatter?.id === m.id}
                  onClick={() => {
                    matterMenu.current!.open = false;
                    onAssignMatter(session.id, m.id);
                  }}
                >
                  <small>{sessionMatter?.id === m.id ? '当前' : '归入'}</small>
                  <span>{m.title}</span>
                </button>
              ))}
              {sessionMatter && (
                <button
                  type="button"
                  onClick={() => {
                    matterMenu.current!.open = false;
                    onAssignMatter(session.id, null);
                  }}
                >
                  <small>移出</small>
                  <span>恢复为普通独立会话</span>
                </button>
              )}
              {onCreateMatter && (
                <button
                  type="button"
                  onClick={() => {
                    matterMenu.current!.open = false;
                    onCreateMatter();
                  }}
                >
                  <small>+</small>
                  <span>新建事项分组…</span>
                </button>
              )}
            </nav>
          </details>
        )}
      </>
    );
  }

  function Fields({
    busy,
    pluginData,
    setPluginData,
    enableMcp,
  }: PierWebSlotContexts['new-session.fields']) {
    const context = pluginData.matters as CreateMatterContext | undefined;
    const matterId = context?.matterId ?? '';
    const matterRole = context?.role ?? 'coordinator';
    const setMatterId = (id: string) =>
      setPluginData(
        id ? { matterId: id, role: matterRole, contextMode: 'collaborate' } : undefined,
      );
    const setMatterRole = (role: MatterSessionRole) => setPluginData({ ...context, role });
    const activeMatters = workspace!.matters.filter((m) => m.status === 'active');
    const selectedMatter = activeMatters.find((m) => m.id === matterId);
    return (
      <>
        {activeMatters.length > 0 && (
          <div className="launch-matter-row" data-testid="new-session-matter-row">
            <Icon name="folder" size={13} />
            <select
              aria-label="所属事项"
              value={matterId}
              disabled={busy}
              onChange={(event) => {
                const next = event.target.value;
                setMatterId(next);
                if (next) enableMcp();
              }}
            >
              <option value="">独立会话（零事项注入）</option>
              {activeMatters.map((m) => (
                <option key={m.id} value={m.id}>
                  事项：{m.title}
                </option>
              ))}
            </select>
            {selectedMatter && (
              <select
                aria-label="事项角色"
                value={matterRole}
                disabled={busy}
                onChange={(event) => {
                  setMatterRole(event.target.value as MatterSessionRole);
                }}
              >
                <option value="coordinator">主控会话</option>
                <option value="member">协作子会话</option>
              </select>
            )}
            {selectedMatter && (
              <small className="launch-matter-hint">仅此事项会话可按需拉取共享记忆</small>
            )}
          </div>
        )}
      </>
    );
  }

  function ThreadTopEscalations({ session, isEn, canReply }: PierWebSlotContexts['thread.top']) {
    const matterModel = model(workspace!);
    const serverResolveSupported = workspace?.capabilities?.serverEscalationResolve !== false;
    const allSessions = host.getState().sessions;
    const sessionsById = useMemo(() => new Map(allSessions.map((s) => [s.id, s])), [allSessions]);
    const [busyId, setBusyId] = useState('');
    const [busyOptionKey, setBusyOptionKey] = useState('');
    const [actionError, setActionError] = useState('');
    const [expandedReasons, setExpandedReasons] = useState<Record<string, boolean>>({});
    const [collapsedCards, setCollapsedCards] = useState<Record<string, boolean>>({});
    const [pendingResolves, setPendingResolves] = useState<
      Record<string, PendingEscalationResolveEntry>
    >(() => loadPendingResolveMap());

    useEffect(() => {
      setActionError('');
      setPendingResolves(loadPendingResolveMap());
    }, [session.id]);

    function updatePendingResolves(
      mutate: (
        current: Record<string, PendingEscalationResolveEntry>,
      ) => Record<string, PendingEscalationResolveEntry>,
    ) {
      // Read latest localStorage snapshot before mutating so side-by-side panes never clobber each other.
      const next = mutate(loadPendingResolveMap());
      persistPendingResolveMap(next);
      setPendingResolves(next);
    }

    function clearPendingForDelegation(delegationId: string) {
      updatePendingResolves((prev) => {
        const next: Record<string, PendingEscalationResolveEntry> = {};
        for (const [k, entry] of Object.entries(prev)) {
          if (entry.delegationId !== delegationId) next[k] = entry;
        }
        return next;
      });
    }

    const entries = useMemo(() => {
      const childItems = (matterModel.needsHumanByChild.get(session.id) ?? []).map((d) => ({
        delegation: d,
        viewRole: 'child' as const,
      }));
      const supItems = (matterModel.needsHumanBySupervisor.get(session.id) ?? [])
        .filter((d) => d.childSessionId !== session.id)
        .map((d) => ({
          delegation: d,
          viewRole: 'supervisor' as const,
        }));
      return [...childItems, ...supItems];
    }, [matterModel, session.id]);

    if (entries.length === 0) return null;

    const optionLetters = ['A', 'B', 'C', 'D', 'E', 'F'];
    const isLongReason = (text: string) =>
      text.length > 140 || (text.match(/\r?\n/g)?.length ?? 0) >= 2;

    async function handleStatusAction(
      d: MatterDelegation,
      nextStatus: 'completed' | 'active' | 'cancelled',
    ) {
      if (busyId) return;
      setBusyId(d.id);
      setActionError('');
      const resolutionLabel =
        nextStatus === 'completed'
          ? isEn
            ? 'Marked completed by human'
            : '人工标为已完成'
          : nextStatus === 'active'
            ? isEn
              ? 'Resumed delegation by human'
              : '人工恢复托管'
            : isEn
              ? 'Cancelled delegation by human'
              : '人工取消托管';
      try {
        await client.updateDelegation(d.id, {
          status: nextStatus,
          ...(nextStatus === 'active' && { resetAutoRounds: true }),
          lastSummary: resolutionLabel,
          ...(d.escalation && {
            escalation: {
              ...d.escalation,
              resolvedAt: new Date().toISOString(),
              resolution: resolutionLabel,
            },
          }),
        });
        clearPendingForDelegation(d.id);
        await refreshWorkspaceNow();
      } catch (err) {
        setActionError(
          err instanceof Error
            ? err.message
            : isEn
              ? 'Failed to update delegation status.'
              : '更新托管状态失败，请重试。',
        );
      } finally {
        setBusyId('');
      }
    }

    async function handleOptionDecision(
      d: MatterDelegation,
      target: 'child' | 'supervisor',
      optionIndex: number,
      optionKey?: string,
      explicitRequestId?: string,
    ) {
      if (busyId || !canReply) return;
      if (!serverResolveSupported) {
        setActionError(
          isEn
            ? 'This Pier host version does not support server-side escalation resolution. Please upgrade Pier or use the status buttons below.'
            : '当前 Pier 宿主版本不支持服务端拍板，请升级 Pier 宿主后重试，或直接使用下方状态按钮。',
        );
        return;
      }
      const escalationRevision = d.escalationRevision ?? d.escalation?.escalationRevision ?? 1;
      const key = pendingResolveKey(d.id, escalationRevision, target, optionIndex);
      const serverClaim =
        d.pendingEscalationClaim &&
        d.pendingEscalationClaim.escalationRevision === escalationRevision
          ? d.pendingEscalationClaim
          : undefined;
      const matchedServerClaim =
        serverClaim && serverClaim.target === target && serverClaim.optionIndex === optionIndex
          ? serverClaim
          : undefined;
      const savedEntry = loadPendingResolveMap()[key];
      const requestId =
        explicitRequestId ||
        matchedServerClaim?.requestId ||
        savedEntry?.requestId ||
        crypto.randomUUID();
      setBusyId(d.id);
      setBusyOptionKey(optionKey ?? '');
      setActionError('');
      try {
        await client.resolveDelegationEscalation(d.id, {
          requestId,
          escalationRevision,
          optionIndex,
          target,
        });
        clearPendingForDelegation(d.id);
        await refreshWorkspaceNow();
        host.refreshCatalog();
      } catch (err) {
        const errCode =
          err && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
            ? err.code
            : '';
        const errRequestId =
          err && typeof err === 'object' && 'requestId' in err && typeof err.requestId === 'string'
            ? err.requestId
            : '';
        if (errCode === 'delivery_unknown') {
          const trackedRequestId = errRequestId || requestId;
          // Only persist local (target, optionIndex) binding when THIS request owns trackedRequestId.
          // When another view/client started the claim (errRequestId !== requestId), rely on server-authoritative
          // `d.pendingEscalationClaim` refreshed below instead of mis-pairing requestId with this click's params.
          if (!errRequestId || errRequestId === requestId) {
            updatePendingResolves((prev) => ({
              ...prev,
              [key]: {
                delegationId: d.id,
                escalationRevision,
                target,
                optionIndex,
                requestId: trackedRequestId,
                updatedAt: Date.now(),
              },
            }));
          }
          await refreshWorkspaceNow().catch(() => {});
          setActionError(
            isEn
              ? `Delivery unconfirmed — awaiting reconciliation for operation ${trackedRequestId.slice(0, 8)}…. Check the target session first, then click "Verify Receipt" to check the original operation without resending.`
              : `待核对原操作（${trackedRequestId.slice(0, 8)}…）：上次拍板投递结果尚未确认，请先查看目标会话，再点击“核对原操作”确认结果，系统不会自动重发。`,
          );
        } else if (errCode === 'host_upgrade_required') {
          setActionError(
            isEn
              ? 'This Pier host version does not support server-side escalation resolution. Please upgrade Pier or use the status buttons below.'
              : '当前 Pier 宿主版本不支持服务端拍板，请升级 Pier 宿主后重试，或直接使用下方状态按钮。',
          );
        } else if (
          errCode === 'escalation_already_resolved' ||
          errCode === 'escalation_revision_mismatch'
        ) {
          clearPendingForDelegation(d.id);
          await refreshWorkspaceNow().catch(() => {});
          setActionError(
            err instanceof Error
              ? err.message
              : isEn
                ? 'Escalation state changed; refreshed.'
                : '升级状态已变更，已自动刷新。',
          );
        } else {
          if (errCode !== 'escalation_resolve_in_progress') {
            clearPendingForDelegation(d.id);
            await refreshWorkspaceNow().catch(() => {});
          }
          setActionError(
            err instanceof Error
              ? err.message
              : isEn
                ? 'Failed to send decision.'
                : '发送拍板意见失败，请重试或直接点击下方状态按钮。',
          );
        }
      } finally {
        setBusyId('');
        setBusyOptionKey('');
      }
    }

    return (
      <section
        className="matter-escalation-strip"
        data-testid="thread-escalation-strip"
        aria-label={isEn ? 'Escalations awaiting your decision' : '待人工拍板事项'}
      >
        <div className="matter-escalation-stack">
          {actionError && (
            <div className="matter-esc-error" role="alert">
              <span>{actionError}</span>
              <button
                type="button"
                className="matter-esc-error-close"
                aria-label={isEn ? 'Dismiss error' : '关闭提示'}
                onClick={() => setActionError('')}
              >
                <Icon name="close" size={12} />
              </button>
            </div>
          )}
          {entries.map(({ delegation: d, viewRole }) => {
            const isBusy = busyId === d.id;
            const matter = matterModel.matterById.get(d.matterId);
            const childSession = sessionsById.get(d.childSessionId);
            const childTitle = childSession?.title || d.childSessionId.slice(-12);
            const reason =
              d.escalation?.reason ||
              d.lastSummary ||
              (isEn
                ? 'This delegated task needs your decision to continue.'
                : '该托管子任务已触发人工升级，请拍板决定下一步。');
            const options = d.escalation?.options ?? [];
            const hasOptions = options.length > 0;
            const longReason = isLongReason(reason);
            const reasonExpanded = !!expandedReasons[d.id];
            const isCollapsed = !!collapsedCards[d.id];
            const revision = d.escalationRevision ?? d.escalation?.escalationRevision ?? 1;
            const serverPendingClaim =
              d.pendingEscalationClaim && d.pendingEscalationClaim.escalationRevision === revision
                ? d.pendingEscalationClaim
                : undefined;
            const pendingCardEntry =
              serverPendingClaim ??
              Object.values(pendingResolves).find(
                (entry) => entry.delegationId === d.id && entry.escalationRevision === revision,
              );

            if (isCollapsed) {
              return (
                <article
                  key={d.id}
                  className="matter-escalation-card is-collapsed"
                  data-testid="thread-escalation-card"
                  data-delegation-id={d.id}
                  data-view-role={viewRole}
                  data-collapsed="true"
                >
                  <div className="matter-esc-collapsed-row">
                    <span className="matter-esc-badge">
                      <Icon name="alert" size={12} />
                      <span>
                        {viewRole === 'supervisor'
                          ? isEn
                            ? 'Child Needs Decision'
                            : '子任务待拍板'
                          : isEn
                            ? 'Needs Decision'
                            : '待人工拍板'}
                      </span>
                    </span>
                    <span className="matter-esc-collapsed-sep" aria-hidden="true">
                      ·
                    </span>
                    <span
                      className="matter-esc-collapsed-summary"
                      title={viewRole === 'supervisor' ? childTitle : d.goal}
                    >
                      {viewRole === 'supervisor' ? childTitle : d.goal}
                    </span>
                    {hasOptions && (
                      <>
                        <span className="matter-esc-collapsed-sep" aria-hidden="true">
                          ·
                        </span>
                        <span className="matter-esc-collapsed-count">
                          {isEn
                            ? `${options.length} option${options.length > 1 ? 's' : ''} to choose`
                            : `${options.length} 个方案待选`}
                        </span>
                      </>
                    )}
                    <button
                      type="button"
                      className="matter-esc-collapse-btn"
                      data-testid="escalation-collapse-btn"
                      aria-expanded="false"
                      onClick={() => setCollapsedCards((prev) => ({ ...prev, [d.id]: false }))}
                    >
                      <span>{isEn ? 'Expand' : '展开'}</span>
                      <Icon name="chevronDown" size={12} />
                    </button>
                  </div>
                </article>
              );
            }
            return (
              <article
                key={d.id}
                className="matter-escalation-card"
                data-testid="thread-escalation-card"
                data-delegation-id={d.id}
                data-view-role={viewRole}
                data-collapsed="false"
              >
                <div className="matter-esc-head">
                  <span className="matter-esc-badge">
                    <Icon name="alert" size={12} />
                    <span>
                      {viewRole === 'supervisor'
                        ? isEn
                          ? 'Child Needs Decision'
                          : '子任务待拍板'
                        : isEn
                          ? 'Needs Decision'
                          : '待人工拍板'}
                    </span>
                  </span>
                  {viewRole === 'supervisor' && (
                    <button
                      type="button"
                      className="matter-esc-child-link"
                      data-testid="escalation-child-link"
                      title={
                        isEn ? `Open child session: ${childTitle}` : `切换到子会话：${childTitle}`
                      }
                      onClick={() => host.selectSession(d.childSessionId)}
                    >
                      <span>{childTitle}</span>
                      <Icon name="arrowRight" size={11} />
                    </button>
                  )}
                  {matter && (
                    <button
                      type="button"
                      className="matter-esc-matter-link"
                      title={isEn ? `Open matter: ${matter.title}` : `打开事项：${matter.title}`}
                      onClick={() => open(matter.id)}
                    >
                      <Icon name="folder" size={11} />
                      <span>{matter.title}</span>
                    </button>
                  )}
                  <span className="matter-esc-head-tail">
                    <span className="matter-esc-rounds">
                      {isEn
                        ? `${d.autoRounds}/${d.maxAutoRounds} rounds`
                        : `自动 ${d.autoRounds}/${d.maxAutoRounds} 轮`}
                    </span>
                    <button
                      type="button"
                      className="matter-esc-collapse-btn"
                      data-testid="escalation-collapse-btn"
                      aria-expanded="true"
                      title={
                        isEn
                          ? 'Collapse to 1-line bar to inspect messages below'
                          : '收起为单行提醒条，方便查看下方对话'
                      }
                      onClick={() => setCollapsedCards((prev) => ({ ...prev, [d.id]: true }))}
                    >
                      <span>{isEn ? 'Collapse' : '收起'}</span>
                    </button>
                  </span>
                </div>

                <p className="matter-esc-goal" title={d.goal}>
                  <strong>{isEn ? 'Goal' : '任务目标'}</strong>
                  <span>{d.goal}</span>
                </p>

                <div className="matter-esc-reason-wrap">
                  <p
                    className={
                      'matter-esc-reason' + (longReason && !reasonExpanded ? ' is-clamped' : '')
                    }
                    data-testid="escalation-reason"
                  >
                    {reason}
                  </p>
                  {longReason && (
                    <button
                      type="button"
                      className="matter-esc-reason-toggle"
                      data-testid="escalation-reason-toggle"
                      aria-expanded={reasonExpanded}
                      onClick={() =>
                        setExpandedReasons((prev) => ({ ...prev, [d.id]: !prev[d.id] }))
                      }
                    >
                      {reasonExpanded
                        ? isEn
                          ? 'Show less'
                          : '收起'
                        : isEn
                          ? 'Expand full details'
                          : '展开完整说明'}
                    </button>
                  )}
                </div>

                {pendingCardEntry && (
                  <div
                    className="matter-esc-pending-notice"
                    role="status"
                    data-testid="escalation-pending-verify"
                  >
                    <span>
                      {isEn
                        ? `Pending verification for operation ${pendingCardEntry.requestId.slice(0, 8)}… — click to check receipt without resending.`
                        : `待核对原操作（${pendingCardEntry.requestId.slice(0, 8)}…）：上次投递结果未确认，点击可核对回执（不会自动重发）。`}
                    </span>
                    <button
                      type="button"
                      className="matter-esc-btn"
                      data-testid="escalation-verify-btn"
                      disabled={isBusy || !canReply || !serverResolveSupported}
                      onClick={() =>
                        void handleOptionDecision(
                          d,
                          pendingCardEntry.target,
                          pendingCardEntry.optionIndex,
                          `${d.id}:${pendingCardEntry.optionIndex}`,
                          pendingCardEntry.requestId,
                        )
                      }
                    >
                      {isEn ? 'Verify Receipt' : '核对原操作'}
                    </button>
                  </div>
                )}

                {!serverResolveSupported && hasOptions && (
                  <div
                    className="matter-esc-pending-notice"
                    role="status"
                    data-testid="escalation-host-upgrade-hint"
                  >
                    <span>
                      {isEn
                        ? 'Current Pier host version does not support server-side decision actions. Upgrade Pier host or use the status buttons below.'
                        : '当前 Pier 宿主版本不支持快捷拍板，请升级 Pier 宿主或使用下方状态按钮。'}
                    </span>
                  </div>
                )}

                {hasOptions && (
                  <div
                    className="matter-esc-decision-box"
                    data-testid="escalation-decision-box"
                    role="group"
                    aria-label={isEn ? 'Choose a decision' : '请选择处理方案'}
                  >
                    <div className="matter-esc-decision-head">
                      <strong className="matter-esc-decision-title">
                        {isEn ? 'Choose a decision' : '请选择处理方案'}
                      </strong>
                      <span className="matter-esc-decision-sub">
                        {canReply
                          ? isEn
                            ? 'Click an option to reply & resume'
                            : '点击选项直接拍板并恢复托管'
                          : isEn
                            ? 'Session cannot accept replies right now; use actions below'
                            : '当前会话暂不可回复，请使用下方操作'}
                      </span>
                    </div>
                    <div className="matter-esc-options-list">
                      {options.map((opt, idx) => {
                        const optKey = `${d.id}:${idx}`;
                        const isSendingThis = busyOptionKey === optKey;
                        const badge = optionLetters[idx] ?? String(idx + 1);
                        return (
                          <button
                            key={idx}
                            type="button"
                            className={
                              'matter-esc-option-btn' + (isSendingThis ? ' is-sending' : '')
                            }
                            data-testid="escalation-option-btn"
                            disabled={isBusy || !canReply || !serverResolveSupported}
                            title={
                              !serverResolveSupported
                                ? isEn
                                  ? 'Upgrade Pier host to enable server-side decision actions, or use status actions below'
                                  : '请升级 Pier 宿主以启用快捷拍板，或使用下方状态按钮'
                                : canReply
                                  ? isEn
                                    ? `Send "${opt}" and resume delegation`
                                    : `发送拍板意见「${opt}」并恢复托管`
                                  : isEn
                                    ? 'Session cannot accept replies right now; use status actions below'
                                    : '当前会话暂不可回复，可直接通过下方按钮更新托管状态'
                            }
                            onClick={() => void handleOptionDecision(d, viewRole, idx, optKey)}
                          >
                            <span className="matter-esc-option-key" aria-hidden="true">
                              {badge}
                            </span>
                            <span className="matter-esc-option-text">{opt}</span>
                            <span className="matter-esc-option-cta" aria-hidden="true">
                              {isSendingThis
                                ? isEn
                                  ? 'Sending…'
                                  : '发送中…'
                                : isEn
                                  ? 'Choose →'
                                  : '选择 →'}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className={'matter-esc-actions' + (hasOptions ? ' is-secondary-bar' : '')}>
                  {hasOptions && (
                    <span className="matter-esc-actions-label">
                      {isEn ? 'Other actions' : '其他操作'}
                    </span>
                  )}
                  <button
                    type="button"
                    className={'matter-esc-btn' + (hasOptions ? ' is-secondary' : ' is-primary')}
                    data-testid="escalation-complete-btn"
                    disabled={isBusy}
                    onClick={() => void handleStatusAction(d, 'completed')}
                  >
                    <Icon name="check" size={12} />
                    <span>{isEn ? 'Mark Completed' : '标为已完成'}</span>
                  </button>
                  <button
                    type="button"
                    className={'matter-esc-btn' + (hasOptions ? ' is-secondary' : '')}
                    data-testid="escalation-resume-btn"
                    disabled={isBusy}
                    onClick={() => void handleStatusAction(d, 'active')}
                  >
                    <span>{isEn ? 'Resume Delegation' : '恢复托管'}</span>
                  </button>
                  <button
                    type="button"
                    className="matter-esc-btn is-danger"
                    data-testid="escalation-cancel-btn"
                    disabled={isBusy}
                    onClick={() => void handleStatusAction(d, 'cancelled')}
                  >
                    <span>{isEn ? 'Cancel Delegation' : '取消托管'}</span>
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      </section>
    );
  }

  function PromoteSessionModal({
    session,
    workspace: ws,
    isEn,
    onClose,
    onBootstrapped,
  }: {
    session: Session;
    workspace: MatterWorkspaceSnapshot;
    isEn: boolean;
    onClose(): void;
    onBootstrapped(result: BootstrapMatterResult): Promise<void>;
  }) {
    const initialTitle = (session.title || (isEn ? 'New Matter' : '新事项'))
      .trim()
      .slice(0, matterLimits.titleChars);
    const [title, setTitle] = useState(initialTitle);
    const [parentId, setParentId] = useState('');
    const [submitting, setSubmitting] = useState(false);
    const [modalError, setModalError] = useState('');
    const inputRef = useRef<HTMLInputElement>(null);

    const activeMatters = useMemo(
      () => ws.matters.filter((m) => m.status === 'active'),
      [ws.matters],
    );
    const matterTitlePath = (m: Matter) => {
      const byId = new Map(ws.matters.map((x) => [x.id, x]));
      const parts = [m.title];
      let cur = m.parentId ? byId.get(m.parentId) : undefined;
      const seen = new Set([m.id]);
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        parts.unshift(cur.title);
        cur = cur.parentId ? byId.get(cur.parentId) : undefined;
      }
      return parts.join(' / ');
    };

    useEffect(() => {
      const input = inputRef.current;
      if (input) {
        input.focus();
        input.select();
      }
      const onKey = (event: KeyboardEvent) => {
        if (event.key === 'Escape' && !submitting) {
          event.preventDefault();
          onClose();
        }
      };
      window.addEventListener('keydown', onKey);
      return () => window.removeEventListener('keydown', onKey);
    }, [onClose, submitting]);

    async function handleSubmit(event: React.FormEvent) {
      event.preventDefault();
      const trimmed = title.trim();
      if (!trimmed || submitting) return;
      setSubmitting(true);
      setModalError('');
      try {
        const result = await client.bootstrapMatter({
          title: trimmed,
          ...(parentId && { parentId }),
          coordinatorSessionId: session.id,
        });
        clearActionError();
        await onBootstrapped(result);
      } catch (err) {
        setModalError(sanitizeErrorReason(err, isEn) || (isEn ? 'Operation failed' : '操作失败'));
        setSubmitting(false);
      }
    }

    return (
      <div
        className="matter-promote-backdrop"
        role="presentation"
        onClick={(e) => {
          if (e.target === e.currentTarget && !submitting) onClose();
        }}
      >
        <div
          className="matter-promote-dialog"
          role="dialog"
          aria-modal="true"
          aria-label={isEn ? 'Start Matter as Coordinator' : '以此会话为主控新建事项'}
          data-testid="matter-promote-modal"
        >
          <header className="matter-promote-head">
            <span className="matter-promote-heading">
              <Icon name="layers" size={15} />
              <strong>{isEn ? 'Start Matter as Coordinator' : '以此会话为主控新建事项'}</strong>
            </span>
            <button
              type="button"
              className="matter-promote-close"
              aria-label={isEn ? 'Close' : '关闭'}
              disabled={submitting}
              onClick={onClose}
            >
              <Icon name="close" size={14} />
            </button>
          </header>

          <form className="matter-promote-form" onSubmit={(e) => void handleSubmit(e)}>
            <div className="matter-promote-session-chip">
              <span className="matter-promote-session-name" title={session.title || session.id}>
                {session.title || (isEn ? 'Untitled Session' : '未命名会话')}
              </span>
              <span className="matter-bootstrap-badge">
                {isEn ? 'Lead · Collaborate' : '主控 · 协作'}
              </span>
            </div>

            {modalError && (
              <p role="alert" className="matter-promote-error">
                {modalError}
              </p>
            )}

            <label className="matter-promote-field">
              <span>{isEn ? 'Matter Name' : '事项名称'}</span>
              <input
                ref={inputRef}
                type="text"
                required
                maxLength={matterLimits.titleChars}
                data-testid="matter-promote-title"
                placeholder={isEn ? 'Enter Matter name…' : '输入新事项名称…'}
                value={title}
                disabled={submitting}
                onChange={(e) => setTitle(e.target.value)}
              />
            </label>

            {activeMatters.length > 0 && (
              <label className="matter-promote-field">
                <span>{isEn ? 'Parent Matter (Optional)' : '上级事项（可选）'}</span>
                <select
                  data-testid="matter-promote-parent"
                  value={parentId}
                  disabled={submitting}
                  onChange={(e) => setParentId(e.target.value)}
                >
                  <option value="">{isEn ? 'Root Matter' : '根级事项'}</option>
                  {activeMatters.map((m) => (
                    <option key={m.id} value={m.id}>
                      {matterTitlePath(m)}
                    </option>
                  ))}
                </select>
              </label>
            )}

            <p className="matter-promote-hint">
              {isEn
                ? 'Press Enter to create the Matter, promote this session in place, and switch into it.'
                : '按回车 1 秒创建事项，原地升格为主控并切入该事项。'}
            </p>

            <div className="matter-promote-actions">
              <button type="button" className="btn" disabled={submitting} onClick={onClose}>
                {isEn ? 'Cancel' : '取消'}
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                data-testid="matter-promote-submit"
                disabled={!title.trim() || submitting}
              >
                {submitting
                  ? isEn
                    ? 'Creating…'
                    : '创建中…'
                  : isEn
                    ? 'Create & Set as Lead'
                    : '创建并升格为主控'}
              </button>
            </div>
          </form>
        </div>
      </div>
    );
  }
}
