import { compareIsoTimestamps } from '@ai-pier/core';
import {
  countActiveChildSessionsForMatter,
  loadCaptainOverviewState,
  warnOverviewFailClosed,
  type OverviewCallerContext,
} from './overview-state.ts';
import { sanitizeProjectionText } from './redaction.ts';
import {
  CAPTAIN_OVERVIEW_MATTERS_DEFAULT_LIMIT,
  CAPTAIN_OVERVIEW_ROUTES_DEFAULT_LIMIT,
  CAPTAIN_OVERVIEW_RUNTIME_DEFAULT_LIMIT,
  DEFAULT_CAPTAIN_RUNTIME_STATES,
  OVERVIEW_LOCAL_DEVICE_ID,
  compareOverviewDevices,
  compareOverviewMatters,
  compareOverviewRuntimeSessions,
  createEmptyStateCounts,
  indexOverviewPrimaryBindings,
  pickOverviewActiveLead,
  resolveEffectiveActivityState,
  resolveOverviewDeviceId,
  resolveOverviewLiveActivity,
  resolveOverviewWaitingCount,
} from './schemas-overview.ts';
import type * as O from './schemas-overview.ts';
import { evaluateCaptainScope } from './scope.ts';
import type { CaptainService } from './service.ts';

export type { OverviewCallerContext } from './overview-state.ts';

export class CaptainOverviewService {
  private readonly service: CaptainService;

  constructor(service: CaptainService) {
    this.service = service;
  }

  async getMattersOverview(
    ctx: OverviewCallerContext,
    input: O.CaptainMattersOverviewInput,
  ): Promise<O.CaptainMattersOverviewResponse> {
    const state = await loadCaptainOverviewState(this.service, ctx);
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
      const leadSession = lead.sessionId ? state.sessionsById.get(lead.sessionId) : undefined;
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
        leadWaitingCount: resolveOverviewWaitingCount(leadSession),
        openInboxCount: state.openInboxCountByMatter.get(matter.id) ?? 0,
        activeDelegationCount: state.activeDelegationCountByMatter.get(matter.id) ?? 0,
        runningDelegationCount: state.runningDelegationCountByMatter.get(matter.id) ?? 0,
        activeChildCount: countActiveChildSessionsForMatter(state, matter.id, lead.sessionId),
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
    const state = await loadCaptainOverviewState(this.service, ctx);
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
      const rawActState = session.activity.state;
      const actState = resolveEffectiveActivityState(session.activity);
      const waitingCount = resolveOverviewWaitingCount(session);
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
        ...(rawActState !== actState && { rawActivityState: rawActState }),
        waitingCount,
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
      loadCaptainOverviewState(this.service, ctx),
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
        warnOverviewFailClosed('route session ACL check', err);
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
