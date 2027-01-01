import { z } from 'zod';
import {
  compareIsoTimestamps,
  isLiveRunningActivity,
  type Activity,
  type Session,
} from '@ai-pier/core';
import type { CaptainRouteAction, CaptainRouteState } from './model.ts';

export const CAPTAIN_OVERVIEW_MATTERS_DEFAULT_LIMIT = 50;
export const CAPTAIN_OVERVIEW_MATTERS_MAX_LIMIT = 100;

export const CAPTAIN_OVERVIEW_RUNTIME_DEFAULT_LIMIT = 50;
export const CAPTAIN_OVERVIEW_RUNTIME_MAX_LIMIT = 100;

export const CAPTAIN_OVERVIEW_ROUTES_DEFAULT_LIMIT = 30;
export const CAPTAIN_OVERVIEW_ROUTES_MAX_LIMIT = 100;

export const CAPTAIN_OVERVIEW_MAX_OFFSET = 10_000;

export const captainOverviewMatterStatusValues = ['active', 'archived', 'all'] as const;
export type CaptainOverviewMatterStatusFilter = (typeof captainOverviewMatterStatusValues)[number];

export const captainRuntimeActivityStateValues = [
  'running',
  'failed',
  'waiting-approval',
  'waiting-input',
  'idle',
] as const;
export type CaptainRuntimeActivityState = (typeof captainRuntimeActivityStateValues)[number];

export const DEFAULT_CAPTAIN_RUNTIME_STATES: readonly CaptainRuntimeActivityState[] = [
  'running',
  'failed',
  'waiting-approval',
  'waiting-input',
];

export const captainOverviewRouteStateValues = [
  'received',
  'waiting_user_confirmation',
  'claimed',
  'dispatching',
  'delivered',
  'failed',
  'uncertain',
] as const satisfies readonly CaptainRouteState[];

export const captainMattersOverviewInputSchema = z.strictObject({
  parentMatterId: z.string().trim().min(1).max(128).optional(),
  status: z.enum(captainOverviewMatterStatusValues).default('active'),
  query: z.string().trim().max(256).optional(),
  includeMuted: z.boolean().default(false),
  limit: z
    .number()
    .int()
    .min(1)
    .max(CAPTAIN_OVERVIEW_MATTERS_MAX_LIMIT)
    .default(CAPTAIN_OVERVIEW_MATTERS_DEFAULT_LIMIT),
  offset: z.number().int().min(0).max(CAPTAIN_OVERVIEW_MAX_OFFSET).default(0),
});

export type CaptainMattersOverviewInput = z.infer<typeof captainMattersOverviewInputSchema>;

export const captainRuntimeOverviewInputSchema = z.strictObject({
  states: z
    .array(z.enum(captainRuntimeActivityStateValues))
    .min(1)
    .max(captainRuntimeActivityStateValues.length)
    .optional(),
  deviceId: z.string().trim().min(1).max(128).optional(),
  matterId: z.string().trim().min(1).max(128).optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(CAPTAIN_OVERVIEW_RUNTIME_MAX_LIMIT)
    .default(CAPTAIN_OVERVIEW_RUNTIME_DEFAULT_LIMIT),
});

export type CaptainRuntimeOverviewInput = z.infer<typeof captainRuntimeOverviewInputSchema>;

export const captainRoutesListInputSchema = z.strictObject({
  state: z.enum(captainOverviewRouteStateValues).optional(),
  matterId: z.string().trim().min(1).max(128).optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(CAPTAIN_OVERVIEW_ROUTES_MAX_LIMIT)
    .default(CAPTAIN_OVERVIEW_ROUTES_DEFAULT_LIMIT),
  offset: z.number().int().min(0).max(CAPTAIN_OVERVIEW_MAX_OFFSET).default(0),
});

export type CaptainRoutesListInput = z.infer<typeof captainRoutesListInputSchema>;

export type CaptainLeadActivityState = Activity['state'] | 'offline';

export interface CaptainMatterOverviewItem {
  matterId: string;
  title: string;
  parentMatterId: string | null;
  ancestorMatterIds: string[];
  childCount: number;
  status: 'active' | 'archived';
  muted: boolean;
  activeLeadSessionId: string | null;
  leadActivity: CaptainLeadActivityState;
  leadWaitingCount: number;
  openInboxCount: number;
  activeDelegationCount: number;
  runningDelegationCount: number;
  activeChildCount: number;
  updatedAt: string;
}

export interface CaptainMattersOverviewResponse {
  items: CaptainMatterOverviewItem[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

export type CaptainRuntimeSessionRole = 'lead' | 'managed_child' | 'member' | 'unassigned';

export interface CaptainRuntimeDeviceSummary {
  deviceId: string;
  deviceName: string;
  online: boolean;
  total: number;
  running: number;
  failed: number;
  waiting: number;
}

export interface CaptainRuntimeStateCounts {
  running: number;
  failed: number;
  'waiting-approval': number;
  'waiting-input': number;
  idle: number;
  interrupted: number;
  unknown: number;
}

export interface CaptainRuntimeSummary {
  totalScopedSessions: number;
  returnedSessions: number;
  hasMore: boolean;
  byState: CaptainRuntimeStateCounts;
  byDevice: CaptainRuntimeDeviceSummary[];
  activeDelegationsCount: number;
  openInboxCount: number;
}

export interface CaptainRuntimeSessionItem {
  sessionId: string;
  title: string;
  agent: string;
  deviceId: string;
  matterId: string | null;
  matterTitle: string | null;
  role: CaptainRuntimeSessionRole;
  activityState: Activity['state'];
  rawActivityState?: Activity['state'];
  waitingCount: number;
  activeTool: string | null;
  lastFailureDetail: string | null;
  updatedAt: string;
}

export interface CaptainRuntimeDelegationItem {
  delegationId: string;
  matterId: string;
  matterTitle: string;
  supervisorSessionId: string;
  childSessionId: string;
  status: string;
  dispatchMode: string | null;
  deviceId: string;
  childActivity: CaptainLeadActivityState;
  autoRounds: number;
  maxAutoRounds: number;
  pendingCallback: boolean;
  updatedAt: string;
}

export interface CaptainRuntimeOverviewResponse {
  summary: CaptainRuntimeSummary;
  sessions: CaptainRuntimeSessionItem[];
  activeDelegations: CaptainRuntimeDelegationItem[];
}

export type CaptainRouteTargetMatterStatus = 'active' | 'archived' | 'missing';

export interface CaptainRouteOverviewItem {
  routeId: string;
  captainId: string;
  action: CaptainRouteAction;
  state: CaptainRouteState;
  itemKey: string;
  targetMatterId: string | null;
  targetMatterTitle: string | null;
  targetMatterStatus: CaptainRouteTargetMatterStatus | null;
  targetSessionId: string | null;
  targetLeadSessionId: string | null;
  targetLeadActivity: CaptainLeadActivityState | null;
  errorCode: string | null;
  worktreeManaged: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CaptainRoutesOverviewResponse {
  items: CaptainRouteOverviewItem[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

export function createEmptyStateCounts(): CaptainRuntimeStateCounts {
  return {
    running: 0,
    failed: 0,
    'waiting-approval': 0,
    'waiting-input': 0,
    idle: 0,
    interrupted: 0,
    unknown: 0,
  };
}

export function createEmptyMattersOverview(
  limit = CAPTAIN_OVERVIEW_MATTERS_DEFAULT_LIMIT,
  offset = 0,
): CaptainMattersOverviewResponse {
  return { items: [], total: 0, limit, offset, hasMore: false };
}

export function createEmptyRuntimeOverview(): CaptainRuntimeOverviewResponse {
  return {
    summary: {
      totalScopedSessions: 0,
      returnedSessions: 0,
      hasMore: false,
      byState: createEmptyStateCounts(),
      byDevice: [],
      activeDelegationsCount: 0,
      openInboxCount: 0,
    },
    sessions: [],
    activeDelegations: [],
  };
}

export function createEmptyRoutesOverview(
  limit = CAPTAIN_OVERVIEW_ROUTES_DEFAULT_LIMIT,
  offset = 0,
): CaptainRoutesOverviewResponse {
  return { items: [], total: 0, limit, offset, hasMore: false };
}

export interface OverviewWorkspaceMatter {
  id: string;
  parentId: string | null;
  title: string;
  summary?: string;
  status: 'active' | 'archived';
  updatedAt: string;
}

export interface OverviewWorkspaceBinding {
  sessionId: string;
  matterId: string;
  role: 'member' | 'coordinator';
  focused?: false;
  workState?: 'active' | 'done' | 'archived';
  updatedAt?: string;
}

export interface OverviewWorkspaceDelegation {
  id: string;
  matterId: string;
  supervisorSessionId: string;
  childSessionId: string;
  status: string;
  dispatchMode?: string;
  deviceId?: string;
  lastChildActivity?: Activity['state'];
  autoRounds: number;
  maxAutoRounds: number;
  pendingCallback: boolean;
  updatedAt: string;
}

export interface OverviewWorkspaceSnapshot {
  matters: OverviewWorkspaceMatter[];
  bindings: OverviewWorkspaceBinding[];
  delegations: OverviewWorkspaceDelegation[];
}

export const OVERVIEW_ACTIVITY_URGENCY: Readonly<Record<CaptainLeadActivityState, number>> = {
  failed: 6,
  'waiting-approval': 5,
  'waiting-input': 4,
  running: 3,
  interrupted: 2,
  idle: 1,
  unknown: 0,
  offline: 0,
};

export function computeMatterActivityScore(item: CaptainMatterOverviewItem): number {
  if (
    item.openInboxCount > 0 ||
    item.leadActivity === 'failed' ||
    item.leadActivity === 'waiting-approval' ||
    item.leadActivity === 'waiting-input'
  ) {
    return 3;
  }
  if (
    item.leadActivity === 'running' ||
    item.runningDelegationCount > 0 ||
    item.activeChildCount > 0 ||
    item.activeDelegationCount > 0
  ) {
    return 2;
  }
  return item.activeLeadSessionId !== null ? 1 : 0;
}

export const OVERVIEW_LOCAL_DEVICE_ID = 'local';
const MAX_ANCESTOR_HOPS = 32;

export function resolveOverviewDeviceId(session: Session | undefined, fallback?: string): string {
  return session?.device?.id ?? fallback ?? OVERVIEW_LOCAL_DEVICE_ID;
}

export function countActivityWaits(activity: Activity | undefined): number {
  if (!isLiveRunningActivity(activity) || !activity?.waiting?.length) return 0;
  let total = 0;
  for (const item of activity.waiting) {
    const count = item.count === undefined ? 1 : Math.floor(item.count);
    if (Number.isFinite(count) && count > 0) total += count;
  }
  return total;
}

export function resolveEffectiveActivityState(activity: Activity | undefined): Activity['state'] {
  if (!activity) return 'unknown';
  if (isLiveRunningActivity(activity)) return 'running';
  return activity.state;
}

export function resolveOverviewLiveActivity(
  session: Session | undefined,
): CaptainLeadActivityState {
  if (!session || session.device?.online === false) return 'offline';
  return resolveEffectiveActivityState(session.activity);
}

export function resolveOverviewWaitingCount(session: Session | undefined): number {
  if (!session || session.device?.online === false) return 0;
  return countActivityWaits(session.activity);
}

export function collectOverviewRawAncestors(
  matterId: string,
  matterById: ReadonlyMap<string, OverviewWorkspaceMatter>,
  topologyAncestors: ReadonlyMap<string, readonly string[]>,
): string[] {
  const result: string[] = [];
  const visited = new Set<string>([matterId]);
  let cursor = matterById.get(matterId)?.parentId ?? null;
  for (let hops = 0; cursor && !visited.has(cursor) && hops < MAX_ANCESTOR_HOPS; hops += 1) {
    visited.add(cursor);
    result.push(cursor);
    cursor = matterById.get(cursor)?.parentId ?? null;
  }
  for (const id of topologyAncestors.get(matterId) ?? []) {
    if (!visited.has(id)) {
      visited.add(id);
      result.push(id);
    }
  }
  return result;
}

export function pickOverviewActiveLead(
  candidateIds: ReadonlySet<string> | undefined,
  sessionsById: ReadonlyMap<string, Session>,
): { sessionId: string | null; activity: CaptainLeadActivityState } {
  if (!candidateIds?.size) return { sessionId: null, activity: 'offline' };
  const visible: Session[] = [];
  for (const id of candidateIds) {
    const s = sessionsById.get(id);
    if (s && s.visibility !== 'hidden') visible.push(s);
  }
  if (!visible.length) return { sessionId: null, activity: 'offline' };
  visible.sort((a, b) => {
    const onlineDiff = (b.device?.online === false ? 0 : 1) - (a.device?.online === false ? 0 : 1);
    if (onlineDiff !== 0) return onlineDiff;
    const scoreDiff =
      OVERVIEW_ACTIVITY_URGENCY[resolveOverviewLiveActivity(b)] -
      OVERVIEW_ACTIVITY_URGENCY[resolveOverviewLiveActivity(a)];
    if (scoreDiff !== 0) return scoreDiff;
    const tsCmp = compareIsoTimestamps(b.updatedAt, a.updatedAt);
    return tsCmp !== 0 ? tsCmp : a.id.localeCompare(b.id);
  });
  const winner = visible[0]!;
  return { sessionId: winner.id, activity: resolveOverviewLiveActivity(winner) };
}

export function indexOverviewPrimaryBindings(
  bindings: readonly OverviewWorkspaceBinding[],
): Map<string, OverviewWorkspaceBinding> {
  const bySession = new Map<string, OverviewWorkspaceBinding>();
  for (const b of bindings) {
    if (b.focused === false) continue;
    const prev = bySession.get(b.sessionId);
    if (
      !prev ||
      (b.role === 'coordinator' && prev.role !== 'coordinator') ||
      compareIsoTimestamps(b.updatedAt, prev.updatedAt) > 0
    ) {
      bySession.set(b.sessionId, b);
    }
  }
  return bySession;
}

export function compareOverviewMatters(
  a: CaptainMatterOverviewItem,
  b: CaptainMatterOverviewItem,
): number {
  const depthDiff = a.ancestorMatterIds.length - b.ancestorMatterIds.length;
  if (depthDiff !== 0) return depthDiff;
  const scoreDiff = computeMatterActivityScore(b) - computeMatterActivityScore(a);
  if (scoreDiff !== 0) return scoreDiff;
  const tsDiff = compareIsoTimestamps(b.updatedAt, a.updatedAt);
  return tsDiff !== 0 ? tsDiff : a.matterId.localeCompare(b.matterId);
}

export function compareOverviewRuntimeSessions(
  a: CaptainRuntimeSessionItem,
  b: CaptainRuntimeSessionItem,
): number {
  const scoreDiff =
    OVERVIEW_ACTIVITY_URGENCY[b.activityState] - OVERVIEW_ACTIVITY_URGENCY[a.activityState];
  if (scoreDiff !== 0) return scoreDiff;
  const tsDiff = compareIsoTimestamps(b.updatedAt, a.updatedAt);
  return tsDiff !== 0 ? tsDiff : a.sessionId.localeCompare(b.sessionId);
}

export function compareOverviewDevices(
  a: CaptainRuntimeDeviceSummary,
  b: CaptainRuntimeDeviceSummary,
): number {
  if (a.deviceId === OVERVIEW_LOCAL_DEVICE_ID && b.deviceId !== OVERVIEW_LOCAL_DEVICE_ID) return -1;
  if (b.deviceId === OVERVIEW_LOCAL_DEVICE_ID && a.deviceId !== OVERVIEW_LOCAL_DEVICE_ID) return 1;
  return b.total !== a.total ? b.total - a.total : a.deviceId.localeCompare(b.deviceId);
}
