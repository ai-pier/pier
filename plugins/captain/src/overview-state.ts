import {
  PierError,
  compareIsoTimestamps,
  isLiveRunningActivity,
  type Session,
  type SessionList,
} from '@ai-pier/core';
import type {
  PierPluginServerHost,
  PluginSubject,
  SessionTopologyInfo,
} from '@ai-pier/core/plugin';
import type {
  CaptainInstance,
  CaptainRunningMatterActivityKind,
  CaptainRunningMatterSummary,
} from './model.ts';
import { sanitizeProjectionText } from './redaction.ts';
import {
  collectOverviewRawAncestors,
  pickOverviewActiveLead,
  resolveOverviewWaitingCount,
} from './schemas-overview.ts';
import type * as O from './schemas-overview.ts';
import { evaluateCaptainScope, type ScopeDecision } from './scope.ts';
import type { CaptainService } from './service.ts';

export interface OverviewCallerContext {
  captain: CaptainInstance;
  subject: PluginSubject;
  request?: unknown;
}

export interface LoadedOverviewState {
  mattersEnabled: boolean;
  workspaceLoaded: boolean;
  workspace: O.OverviewWorkspaceSnapshot;
  matterById: Map<string, O.OverviewWorkspaceMatter>;
  topology: ReadonlyMap<string, SessionTopologyInfo>;
  sessions: Session[];
  sessionsById: Map<string, Session>;
  captainSessionIds: Set<string>;
  rawAncestorsByMatter: Map<string, string[]>;
  scopeByMatter: Map<string, ScopeDecision>;
  visibleMatterIds: Set<string>;
  leadCandidatesByMatter: Map<string, Set<string>>;
  openInboxCountByMatter: Map<string, number>;
  totalOpenInboxCount: number;
  activeDelegations: O.OverviewWorkspaceDelegation[];
  activeDelegationCountByMatter: Map<string, number>;
  runningDelegationCountByMatter: Map<string, number>;
  runningChildSessionIdsByMatter: Map<string, Set<string>>;
}

const TERMINAL_DELEGATION_STATUSES = new Set(['completed', 'cancelled']);

function addToSetMap(map: Map<string, Set<string>>, key: string, value: string): void {
  const set = map.get(key);
  if (set) set.add(value);
  else map.set(key, new Set([value]));
}

export function warnOverviewFailClosed(scope: string, error: unknown): void {
  console.warn(
    `[pier.captain] Overview ${scope} failed; failing closed:`,
    error instanceof Error ? error.message : String(error),
  );
}

async function fetchVisibleSessions(
  host: PierPluginServerHost,
  ctx: OverviewCallerContext,
): Promise<Session[]> {
  try {
    const list: SessionList =
      ctx.request !== undefined
        ? await host.listSessionsForRequest(ctx.request)
        : await host.requestAs<SessionList>(ctx.subject, {
            origin: 'automation',
            method: 'GET',
            url: '/api/sessions',
          });
    const sessions = Array.isArray(list?.sessions) ? list.sessions : [];
    if (ctx.subject.role === 'admin') return sessions;
    const authorized: Session[] = [];
    for (const s of sessions) {
      const ok =
        ctx.request !== undefined
          ? await Promise.resolve(host.authorizeSession(ctx.request, 'read', s.id)).catch((err) => {
              warnOverviewFailClosed('session ACL check', err);
              return false;
            })
          : await host
              .requestAs(ctx.subject, {
                origin: 'automation',
                method: 'GET',
                url: `/api/sessions/${encodeURIComponent(s.id)}?turns=1`,
              })
              .then(() => true)
              .catch((err) => {
                if (!(err instanceof PierError && (err.status === 403 || err.status === 404))) {
                  warnOverviewFailClosed('mcp session ACL check', err);
                }
                return false;
              });
      if (ok) authorized.push(s);
    }
    return authorized;
  } catch (error) {
    warnOverviewFailClosed('session catalog lookup', error);
    return [];
  }
}

async function fetchSessionTopology(
  host: PierPluginServerHost,
  ctx: OverviewCallerContext,
): Promise<ReadonlyMap<string, SessionTopologyInfo>> {
  if (typeof host.readSessionTopology !== 'function') return new Map();
  try {
    return await host.readSessionTopology(
      ctx.request !== undefined
        ? { request: ctx.request }
        : { principal: { id: ctx.subject.id, role: ctx.subject.role } },
    );
  } catch (error) {
    warnOverviewFailClosed('topology lookup', error);
    return new Map();
  }
}

async function fetchMattersWorkspace(
  host: PierPluginServerHost,
  subject: PluginSubject,
  mattersEnabled: boolean,
): Promise<{ loaded: boolean; snapshot: O.OverviewWorkspaceSnapshot }> {
  if (!mattersEnabled) {
    return { loaded: false, snapshot: { matters: [], bindings: [], delegations: [] } };
  }
  try {
    const raw = await host.requestAs<Partial<O.OverviewWorkspaceSnapshot>>(subject, {
      origin: 'automation',
      method: 'GET',
      url: '/api/matters/workspace?compact=1',
    });
    return {
      loaded: true,
      snapshot: {
        matters: Array.isArray(raw?.matters) ? raw.matters : [],
        bindings: Array.isArray(raw?.bindings) ? raw.bindings : [],
        delegations: Array.isArray(raw?.delegations) ? raw.delegations : [],
      },
    };
  } catch (error) {
    warnOverviewFailClosed('matters workspace lookup', error);
    return { loaded: false, snapshot: { matters: [], bindings: [], delegations: [] } };
  }
}

function isLiveRunningVisibleSession(
  session: Session | undefined,
  captainSessionIds: ReadonlySet<string>,
): session is Session {
  if (!session) return false;
  if (captainSessionIds.has(session.id)) return false;
  if (session.visibility === 'hidden' || session.device?.online === false) return false;
  return isLiveRunningActivity(session.activity);
}

/**
 * Single source of truth for loading scoped Matters, visible Sessions, live activity,
 * and active/running Delegations for both Captain overview tools and `/bootstrap`.
 */
export async function loadCaptainOverviewState(
  service: CaptainService,
  ctx: OverviewCallerContext,
  options?: { includeOpenInboxCounts?: boolean },
): Promise<LoadedOverviewState> {
  if (ctx.captain.scopeCorrupted) {
    throw new PierError('captain_scope_corrupted', '船长作用域配置损坏，无法查询态势概览。', 409);
  }
  const { host, store } = service;
  const mattersEnabled = host.workspace().sessionGroupingPluginId === 'matters';
  const includeInbox = options?.includeOpenInboxCounts !== false;

  const [topology, sessions, workspaceRes, openInboxCounts, captainSessionIdList] =
    await Promise.all([
      fetchSessionTopology(host, ctx),
      fetchVisibleSessions(host, ctx),
      fetchMattersWorkspace(host, ctx.subject, mattersEnabled),
      includeInbox
        ? store.countOpenActionableInboxBySession({
            captainId: ctx.captain.id,
            ownerId: ctx.captain.ownerId,
          })
        : Promise.resolve([]),
      store.listAllCaptainSessionIds(),
    ]);

  const workspace = workspaceRes.snapshot;
  const sessionsById = new Map(sessions.map((s) => [s.id, s]));
  const captainSessionIds = new Set(captainSessionIdList);
  if (ctx.captain.sessionId) captainSessionIds.add(ctx.captain.sessionId);

  const matterById = new Map(workspace.matters.map((m) => [m.id, m]));
  const topologyAncestors = new Map<string, readonly string[]>();
  const leadCandidatesByMatter = new Map<string, Set<string>>();

  for (const [sessionId, info] of topology.entries()) {
    if (!info.groupId) continue;
    if (info.ancestorGroupIds?.length && !topologyAncestors.has(info.groupId)) {
      topologyAncestors.set(info.groupId, info.ancestorGroupIds);
    }
    if (info.role === 'lead') addToSetMap(leadCandidatesByMatter, info.groupId, sessionId);
  }
  for (const b of workspace.bindings) {
    if (b.role === 'coordinator' && b.focused !== false && b.workState !== 'archived') {
      addToSetMap(leadCandidatesByMatter, b.matterId, b.sessionId);
    }
  }

  const rawAncestorsByMatter = new Map<string, string[]>();
  const scopeByMatter = new Map<string, ScopeDecision>();
  const visibleMatterIds = new Set<string>();
  for (const m of workspace.matters) {
    const ancestors = collectOverviewRawAncestors(m.id, matterById, topologyAncestors);
    rawAncestorsByMatter.set(m.id, ancestors);
    const decision = evaluateCaptainScope(
      ctx.captain.scope,
      m.id,
      ancestors,
      ctx.captain.scopeCorrupted,
    );
    scopeByMatter.set(m.id, decision);
    if (decision.visibleDownstream && !decision.isolated && decision.inScope) {
      visibleMatterIds.add(m.id);
    }
  }

  const openInboxCountByMatter = new Map<string, number>();
  let totalOpenInboxCount = 0;
  for (const row of openInboxCounts) {
    const d = scopeByMatter.get(row.matterId);
    if (
      row.count <= 0 ||
      !d ||
      d.isolated ||
      d.muted ||
      !visibleMatterIds.has(row.matterId) ||
      !sessionsById.has(row.sessionId)
    ) {
      continue;
    }
    openInboxCountByMatter.set(
      row.matterId,
      (openInboxCountByMatter.get(row.matterId) ?? 0) + row.count,
    );
    totalOpenInboxCount += row.count;
  }

  const activeDelegations: O.OverviewWorkspaceDelegation[] = [];
  const activeDelegationCountByMatter = new Map<string, number>();
  const runningDelegationCountByMatter = new Map<string, number>();
  const runningChildSessionIdsByMatter = new Map<string, Set<string>>();

  for (const del of workspace.delegations) {
    if (TERMINAL_DELEGATION_STATUSES.has(del.status) || !visibleMatterIds.has(del.matterId)) {
      continue;
    }
    if (ctx.subject.role !== 'admin' && !sessionsById.has(del.childSessionId)) continue;
    activeDelegations.push(del);
    activeDelegationCountByMatter.set(
      del.matterId,
      (activeDelegationCountByMatter.get(del.matterId) ?? 0) + 1,
    );
    const childSession = sessionsById.get(del.childSessionId);
    if (isLiveRunningVisibleSession(childSession, captainSessionIds)) {
      runningDelegationCountByMatter.set(
        del.matterId,
        (runningDelegationCountByMatter.get(del.matterId) ?? 0) + 1,
      );
      addToSetMap(runningChildSessionIdsByMatter, del.matterId, childSession.id);
    }
  }

  for (const b of workspace.bindings) {
    if (
      b.role === 'coordinator' ||
      b.focused === false ||
      b.workState === 'archived' ||
      !visibleMatterIds.has(b.matterId)
    ) {
      continue;
    }
    const memberSession = sessionsById.get(b.sessionId);
    if (isLiveRunningVisibleSession(memberSession, captainSessionIds)) {
      addToSetMap(runningChildSessionIdsByMatter, b.matterId, memberSession.id);
    }
  }

  return {
    mattersEnabled,
    workspaceLoaded: workspaceRes.loaded,
    workspace,
    matterById,
    topology,
    sessions,
    sessionsById,
    captainSessionIds,
    rawAncestorsByMatter,
    scopeByMatter,
    visibleMatterIds,
    leadCandidatesByMatter,
    openInboxCountByMatter,
    totalOpenInboxCount,
    activeDelegations,
    activeDelegationCountByMatter,
    runningDelegationCountByMatter,
    runningChildSessionIdsByMatter,
  };
}

export function countActiveChildSessionsForMatter(
  state: LoadedOverviewState,
  matterId: string,
  activeLeadSessionId: string | null,
): number {
  const runningChildren = state.runningChildSessionIdsByMatter.get(matterId);
  if (!runningChildren?.size) return 0;
  if (!activeLeadSessionId || !runningChildren.has(activeLeadSessionId)) {
    return runningChildren.size;
  }
  return runningChildren.size - 1;
}

const ACTIVITY_KIND_RANK: Readonly<Record<CaptainRunningMatterActivityKind, number>> = {
  lead_running: 0,
  lead_waiting_subtasks: 1,
  children_running: 2,
};

/**
 * Projects truly live-running active Matters from the shared SSOT overview state.
 * Never mixes idle matters into `runningMatters` and never caps scans to the first 20 matters.
 */
export function buildCaptainRunningMattersSummary(state: LoadedOverviewState): {
  managedMatterCount: number;
  runningMatters: CaptainRunningMatterSummary[];
} {
  let managedMatterCount = 0;
  const runningMatters: CaptainRunningMatterSummary[] = [];

  for (const matter of state.workspace.matters) {
    if (matter.status !== 'active' || !state.visibleMatterIds.has(matter.id)) continue;
    managedMatterCount += 1;

    const lead = pickOverviewActiveLead(
      state.leadCandidatesByMatter.get(matter.id),
      state.sessionsById,
    );
    const leadSession = lead.sessionId ? state.sessionsById.get(lead.sessionId) : undefined;
    const leadIsRunning = lead.activity === 'running';
    const waitingCount = resolveOverviewWaitingCount(leadSession);
    const runningDelegationCount = state.runningDelegationCountByMatter.get(matter.id) ?? 0;
    const activeChildCount = countActiveChildSessionsForMatter(state, matter.id, lead.sessionId);

    if (!leadIsRunning && activeChildCount === 0) continue;

    let activityKind: CaptainRunningMatterActivityKind;
    if (leadIsRunning && leadSession?.activity.state !== 'running' && waitingCount > 0) {
      activityKind = 'lead_waiting_subtasks';
    } else if (leadIsRunning) {
      activityKind = 'lead_running';
    } else {
      activityKind = 'children_running';
    }

    let latestUpdatedAt = matter.updatedAt;
    if (leadSession && compareIsoTimestamps(leadSession.updatedAt, latestUpdatedAt) > 0) {
      latestUpdatedAt = leadSession.updatedAt;
    }
    const childIds = state.runningChildSessionIdsByMatter.get(matter.id);
    if (childIds) {
      for (const childId of childIds) {
        const child = state.sessionsById.get(childId);
        if (child && compareIsoTimestamps(child.updatedAt, latestUpdatedAt) > 0) {
          latestUpdatedAt = child.updatedAt;
        }
      }
    }

    const summary = sanitizeProjectionText(matter.summary, 160, '');
    runningMatters.push({
      matterId: matter.id,
      title: sanitizeProjectionText(matter.title, 80, matter.id),
      ...(lead.sessionId && { coordinatorSessionId: lead.sessionId }),
      state: 'running',
      activityKind,
      ...(waitingCount > 0 && { waitingCount }),
      ...(runningDelegationCount > 0 && { runningDelegationCount }),
      ...(activeChildCount > 0 && { activeChildCount }),
      ...(summary && { summary }),
      updatedAt: latestUpdatedAt,
    });
  }

  runningMatters.sort((a, b) => {
    const rankDiff =
      ACTIVITY_KIND_RANK[a.activityKind ?? 'lead_running'] -
      ACTIVITY_KIND_RANK[b.activityKind ?? 'lead_running'];
    if (rankDiff !== 0) return rankDiff;
    const tsDiff = compareIsoTimestamps(b.updatedAt, a.updatedAt);
    return tsDiff !== 0 ? tsDiff : a.matterId.localeCompare(b.matterId);
  });

  return { managedMatterCount, runningMatters };
}
