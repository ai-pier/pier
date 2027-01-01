import { PierError, compareIsoTimestamps, type Session, type SessionList } from '@ai-pier/core';
import type {
  PierPluginServerHost,
  PluginSubject,
  SessionTopologyInfo,
} from '@ai-pier/core/plugin';
import type { CaptainInstance } from './model.ts';
import { sanitizeProjectionText } from './redaction.ts';
import {
  CAPTAIN_OVERVIEW_MATTERS_DEFAULT_LIMIT,
  CAPTAIN_OVERVIEW_ROUTES_DEFAULT_LIMIT,
  CAPTAIN_OVERVIEW_RUNTIME_DEFAULT_LIMIT,
  DEFAULT_CAPTAIN_RUNTIME_STATES,
  OVERVIEW_LOCAL_DEVICE_ID,
  collectOverviewRawAncestors,
  compareOverviewDevices,
  compareOverviewMatters,
  compareOverviewRuntimeSessions,
  createEmptyStateCounts,
  indexOverviewPrimaryBindings,
  pickOverviewActiveLead,
  resolveOverviewDeviceId,
  resolveOverviewLiveActivity,
} from './schemas-overview.ts';
import type * as O from './schemas-overview.ts';
import { evaluateCaptainScope, type ScopeDecision } from './scope.ts';
import type { CaptainService } from './service.ts';
import { isActionableOpenDecision } from './triage-pipeline.ts';

export interface OverviewCallerContext {
  captain: CaptainInstance;
  subject: PluginSubject;
  request?: unknown;
}

interface LoadedOverviewState {
  mattersEnabled: boolean;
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
}

const TERMINAL_DELEGATION_STATUSES = new Set(['completed', 'cancelled']);

function addLeadCandidate(map: Map<string, Set<string>>, matterId: string, sessionId: string) {
  const set = map.get(matterId);
  if (set) set.add(sessionId);
  else map.set(matterId, new Set([sessionId]));
}

function warnFailClosed(scope: string, error: unknown): void {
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
              warnFailClosed('session ACL check', err);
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
                  warnFailClosed('mcp session ACL check', err);
                }
                return false;
              });
      if (ok) authorized.push(s);
    }
    return authorized;
  } catch (error) {
    warnFailClosed('session catalog lookup', error);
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
    warnFailClosed('topology lookup', error);
    return new Map();
  }
}

async function fetchMattersWorkspace(
  host: PierPluginServerHost,
  subject: PluginSubject,
  mattersEnabled: boolean,
): Promise<O.OverviewWorkspaceSnapshot> {
  if (!mattersEnabled) return { matters: [], bindings: [], delegations: [] };
  try {
    const raw = await host.requestAs<Partial<O.OverviewWorkspaceSnapshot>>(subject, {
      origin: 'automation',
      method: 'GET',
      url: '/api/matters/workspace?compact=1',
    });
    return {
      matters: Array.isArray(raw?.matters) ? raw.matters : [],
      bindings: Array.isArray(raw?.bindings) ? raw.bindings : [],
      delegations: Array.isArray(raw?.delegations) ? raw.delegations : [],
    };
  } catch (error) {
    warnFailClosed('matters workspace lookup', error);
    return { matters: [], bindings: [], delegations: [] };
  }
}

export class CaptainOverviewService {
  private readonly service: CaptainService;

  constructor(service: CaptainService) {
    this.service = service;
  }

  private async loadState(ctx: OverviewCallerContext): Promise<LoadedOverviewState> {
    if (ctx.captain.scopeCorrupted) {
      throw new PierError('captain_scope_corrupted', '船长作用域配置损坏，无法查询态势概览。', 409);
    }
    const { host, store } = this.service;
    const mattersEnabled = host.workspace().sessionGroupingPluginId === 'matters';
    const [topology, sessions, workspace, openInboxRaw, captainSessionIdList] = await Promise.all([
      fetchSessionTopology(host, ctx),
      fetchVisibleSessions(host, ctx),
      fetchMattersWorkspace(host, ctx.subject, mattersEnabled),
      store.listInboxItems({
        captainId: ctx.captain.id,
        ownerId: ctx.captain.ownerId,
        state: 'open',
        verdict: 'decision',
        limit: 200,
      }),
      store.listAllCaptainSessionIds(),
    ]);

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
      if (info.role === 'lead') addLeadCandidate(leadCandidatesByMatter, info.groupId, sessionId);
    }
    for (const b of workspace.bindings) {
      if (b.role === 'coordinator' && b.focused !== false && b.workState !== 'archived') {
        addLeadCandidate(leadCandidatesByMatter, b.matterId, b.sessionId);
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
    for (const item of openInboxRaw) {
      const d = scopeByMatter.get(item.matterId);
      if (
        !isActionableOpenDecision(item) ||
        !d ||
        d.isolated ||
        d.muted ||
        !visibleMatterIds.has(item.matterId) ||
        !sessionsById.has(item.sessionId)
      ) {
        continue;
      }
      openInboxCountByMatter.set(
        item.matterId,
        (openInboxCountByMatter.get(item.matterId) ?? 0) + 1,
      );
      totalOpenInboxCount += 1;
    }

    const activeDelegations: O.OverviewWorkspaceDelegation[] = [];
    const activeDelegationCountByMatter = new Map<string, number>();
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
    }

    return {
      mattersEnabled,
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
    };
  }

  async getMattersOverview(
    ctx: OverviewCallerContext,
    input: O.CaptainMattersOverviewInput,
  ): Promise<O.CaptainMattersOverviewResponse> {
    const state = await this.loadState(ctx);
    const eligible: O.OverviewWorkspaceMatter[] = [];
    const eligibleIds = new Set<string>();
    for (const matter of state.workspace.matters) {
      if (!state.visibleMatterIds.has(matter.id)) continue;
      if (input.status !== 'all' && matter.status !== input.status) continue;
      const decision = state.scopeByMatter.get(matter.id);
      if (!decision || (decision.muted && !input.includeMuted)) continue;
      eligible.push(matter);
      eligibleIds.add(matter.id);
    }

    const childCountByMatter = new Map<string, number>();
    for (const m of eligible) {
      if (m.parentId && eligibleIds.has(m.parentId)) {
        childCountByMatter.set(m.parentId, (childCountByMatter.get(m.parentId) ?? 0) + 1);
      }
    }

    const queryLower = input.query?.trim().toLowerCase() ?? '';
    const allItems: O.CaptainMatterOverviewItem[] = [];
    for (const matter of eligible) {
      const safeParentId =
        matter.parentId && state.visibleMatterIds.has(matter.parentId) ? matter.parentId : null;
      if (
        input.parentMatterId !== undefined &&
        (input.parentMatterId === 'root'
          ? safeParentId !== null
          : safeParentId !== input.parentMatterId)
      ) {
        continue;
      }
      const title = sanitizeProjectionText(matter.title, 120, 'Matter');
      if (
        queryLower &&
        !title.toLowerCase().includes(queryLower) &&
        !matter.id.toLowerCase().includes(queryLower)
      ) {
        continue;
      }
      const rawAncestors = state.rawAncestorsByMatter.get(matter.id) ?? [];
      const lead = pickOverviewActiveLead(
        state.leadCandidatesByMatter.get(matter.id),
        state.sessionsById,
      );
      allItems.push({
        matterId: matter.id,
        title,
        parentMatterId: safeParentId,
        ancestorMatterIds: rawAncestors.filter((id) => state.visibleMatterIds.has(id)),
        childCount: childCountByMatter.get(matter.id) ?? 0,
        status: matter.status,
        muted: Boolean(state.scopeByMatter.get(matter.id)?.muted),
        activeLeadSessionId: lead.sessionId,
        leadActivity: lead.activity,
        openInboxCount: state.openInboxCountByMatter.get(matter.id) ?? 0,
        activeDelegationCount: state.activeDelegationCountByMatter.get(matter.id) ?? 0,
        updatedAt: matter.updatedAt,
      });
    }

    allItems.sort(compareOverviewMatters);
    const limit = input.limit ?? CAPTAIN_OVERVIEW_MATTERS_DEFAULT_LIMIT;
    const offset = input.offset ?? 0;
    const items = allItems.slice(offset, offset + limit);
    return {
      items,
      total: allItems.length,
      limit,
      offset,
      hasMore: offset + items.length < allItems.length,
    };
  }

  async getRuntimeOverview(
    ctx: OverviewCallerContext,
    input: O.CaptainRuntimeOverviewInput,
  ): Promise<O.CaptainRuntimeOverviewResponse> {
    const state = await this.loadState(ctx);
    const activeStates = new Set<O.CaptainRuntimeActivityState>(
      input.states ?? DEFAULT_CAPTAIN_RUNTIME_STATES,
    );
    const limit = input.limit ?? CAPTAIN_OVERVIEW_RUNTIME_DEFAULT_LIMIT;
    const bindingBySession = indexOverviewPrimaryBindings(state.workspace.bindings);
    const managedChildIds = new Set(state.activeDelegations.map((d) => d.childSessionId));

    const byState = createEmptyStateCounts();
    const deviceMap = new Map<string, O.CaptainRuntimeDeviceSummary>();
    const matchedSessions: O.CaptainRuntimeSessionItem[] = [];
    let totalScopedSessions = 0;

    for (const session of state.sessions) {
      if (state.captainSessionIds.has(session.id) || session.visibility === 'hidden') continue;
      const topo = state.topology.get(session.id);
      const binding = bindingBySession.get(session.id);
      const rawMatterId = binding?.matterId ?? topo?.groupId ?? null;
      if (rawMatterId) {
        if (!state.visibleMatterIds.has(rawMatterId)) continue;
      } else if (ctx.captain.scope.kind === 'groups') {
        continue;
      }
      if (input.matterId && rawMatterId !== input.matterId) continue;
      const deviceId = resolveOverviewDeviceId(session);
      if (input.deviceId && deviceId !== input.deviceId) continue;

      totalScopedSessions += 1;
      const actState = session.activity.state;
      byState[actState] += 1;
      let dev = deviceMap.get(deviceId);
      if (!dev) {
        dev = {
          deviceId,
          deviceName: session.device
            ? sanitizeProjectionText(session.device.name, 64, session.device.id)
            : OVERVIEW_LOCAL_DEVICE_ID,
          online: session.device ? session.device.online : true,
          total: 0,
          running: 0,
          failed: 0,
          waiting: 0,
        };
        deviceMap.set(deviceId, dev);
      }
      dev.total += 1;
      if (actState === 'running') dev.running += 1;
      else if (actState === 'failed') dev.failed += 1;
      else if (actState === 'waiting-approval' || actState === 'waiting-input') dev.waiting += 1;

      if (!activeStates.has(actState as O.CaptainRuntimeActivityState)) continue;
      const matter = rawMatterId ? state.matterById.get(rawMatterId) : undefined;
      const rawMatterTitle = matter?.title ?? topo?.groupTitle;
      const role: O.CaptainRuntimeSessionRole = !rawMatterId
        ? 'unassigned'
        : (topo?.role ??
          (binding?.role === 'coordinator'
            ? 'lead'
            : managedChildIds.has(session.id)
              ? 'managed_child'
              : 'member'));

      matchedSessions.push({
        sessionId: session.id,
        title: sanitizeProjectionText(session.customTitle || session.title, 120, 'Session'),
        agent: session.agent,
        deviceId,
        matterId: rawMatterId,
        matterTitle: rawMatterTitle ? sanitizeProjectionText(rawMatterTitle, 120, 'Matter') : null,
        role,
        activityState: actState,
        activeTool: session.activity.activeTool
          ? sanitizeProjectionText(session.activity.activeTool, 64, '') || null
          : null,
        lastFailureDetail: session.lastFailure?.detail
          ? sanitizeProjectionText(session.lastFailure.detail, 200, 'Execution failed')
          : null,
        updatedAt: session.updatedAt,
      });
    }

    matchedSessions.sort(compareOverviewRuntimeSessions);
    const sessionsOut = matchedSessions.slice(0, limit);
    const delegationsOut: O.CaptainRuntimeDelegationItem[] = [];
    for (const del of state.activeDelegations) {
      if (input.matterId && del.matterId !== input.matterId) continue;
      const child = state.sessionsById.get(del.childSessionId);
      const deviceId = resolveOverviewDeviceId(child, del.deviceId);
      if (input.deviceId && deviceId !== input.deviceId) continue;
      delegationsOut.push({
        delegationId: del.id,
        matterId: del.matterId,
        matterTitle: sanitizeProjectionText(
          state.matterById.get(del.matterId)?.title,
          120,
          'Matter',
        ),
        supervisorSessionId: del.supervisorSessionId,
        childSessionId: del.childSessionId,
        status: del.status,
        dispatchMode: del.dispatchMode ?? null,
        deviceId,
        childActivity: child
          ? resolveOverviewLiveActivity(child)
          : (del.lastChildActivity ?? 'offline'),
        autoRounds: del.autoRounds,
        maxAutoRounds: del.maxAutoRounds,
        pendingCallback: del.pendingCallback,
        updatedAt: del.updatedAt,
      });
    }
    delegationsOut.sort(
      (a, b) =>
        compareIsoTimestamps(b.updatedAt, a.updatedAt) ||
        a.delegationId.localeCompare(b.delegationId),
    );

    return {
      summary: {
        totalScopedSessions,
        returnedSessions: sessionsOut.length,
        hasMore: matchedSessions.length > sessionsOut.length,
        byState,
        byDevice: [...deviceMap.values()].sort(compareOverviewDevices),
        activeDelegationsCount: delegationsOut.length,
        openInboxCount: input.matterId
          ? (state.openInboxCountByMatter.get(input.matterId) ?? 0)
          : state.totalOpenInboxCount,
      },
      sessions: sessionsOut,
      activeDelegations: delegationsOut.slice(0, limit),
    };
  }

  async listRoutesOverview(
    ctx: OverviewCallerContext,
    input: O.CaptainRoutesListInput,
  ): Promise<O.CaptainRoutesOverviewResponse> {
    const [state, rawRoutes] = await Promise.all([
      this.loadState(ctx),
      this.service.store.listRoutes({
        captainId: ctx.captain.id,
        ...(input.state && { states: [input.state] }),
        limit: 200,
      }),
    ]);

    const aclCache = new Map<string, Promise<boolean>>();
    const canReadRouteSession = (sessionId: string): Promise<boolean> => {
      if (state.sessionsById.has(sessionId)) return Promise.resolve(true);
      if (ctx.request === undefined) return Promise.resolve(ctx.subject.role === 'admin');
      const cached = aclCache.get(sessionId);
      if (cached) return cached;
      const pending = Promise.resolve(
        this.service.host.authorizeSession(ctx.request, 'read', sessionId),
      ).catch((err) => {
        warnFailClosed('route session ACL check', err);
        return false;
      });
      aclCache.set(sessionId, pending);
      return pending;
    };

    const filtered: O.CaptainRouteOverviewItem[] = [];
    for (const route of rawRoutes) {
      if (input.matterId && route.targetMatterId !== input.matterId) continue;
      if (route.targetMatterId) {
        const decision = evaluateCaptainScope(
          ctx.captain.scope,
          route.targetMatterId,
          state.rawAncestorsByMatter.get(route.targetMatterId) ?? [],
          ctx.captain.scopeCorrupted,
        );
        if (!decision.visibleDownstream || decision.isolated || !decision.inScope) continue;
        if (state.mattersEnabled && !state.visibleMatterIds.has(route.targetMatterId)) continue;
      }
      if (route.targetSessionId && !(await canReadRouteSession(route.targetSessionId))) continue;

      const matter = route.targetMatterId ? state.matterById.get(route.targetMatterId) : undefined;
      const targetMatterStatus: O.CaptainRouteTargetMatterStatus | null = route.targetMatterId
        ? matter
          ? matter.status
          : 'missing'
        : null;
      const lead = route.targetMatterId
        ? pickOverviewActiveLead(
            state.leadCandidatesByMatter.get(route.targetMatterId),
            state.sessionsById,
          )
        : { sessionId: null, activity: 'offline' as O.CaptainLeadActivityState };
      const targetSession = route.targetSessionId
        ? state.sessionsById.get(route.targetSessionId)
        : undefined;
      const rawTitle = matter?.title ?? route.receipt?.label;

      filtered.push({
        routeId: route.id,
        captainId: route.captainId,
        action: route.action,
        state: route.state,
        itemKey: route.itemKey,
        targetMatterId: route.targetMatterId ?? null,
        targetMatterTitle: rawTitle ? sanitizeProjectionText(rawTitle, 120, 'Matter') : null,
        targetMatterStatus,
        targetSessionId: route.targetSessionId ?? null,
        targetLeadSessionId: lead.sessionId ?? (targetSession ? targetSession.id : null),
        targetLeadActivity:
          route.targetMatterId || route.targetSessionId
            ? lead.sessionId
              ? lead.activity
              : resolveOverviewLiveActivity(targetSession)
            : null,
        errorCode: route.errorCode ?? null,
        worktreeManaged: route.receipt?.worktreeManaged === true,
        createdAt: route.createdAt,
        updatedAt: route.updatedAt,
      });
    }

    const limit = input.limit ?? CAPTAIN_OVERVIEW_ROUTES_DEFAULT_LIMIT;
    const offset = input.offset ?? 0;
    const items = filtered.slice(offset, offset + limit);
    return {
      items,
      total: filtered.length,
      limit,
      offset,
      hasMore: offset + items.length < filtered.length,
    };
  }
}
