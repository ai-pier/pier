import { randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import type { PierPluginServerHost, SessionTopologyInfo } from '@ai-pier/core/plugin';
import {
  coordinatorToBriefingConfig,
  createDefaultBriefingConfig,
  createDefaultBriefingCoordinator,
  createDefaultDigestState,
  DEFAULT_BRIEFING_PROMPT,
  DEFAULT_RULE_COORDINATOR_ID,
  evaluateInboxRules,
  GLOBAL_COORDINATOR_ID,
  makeDirectTargetRouteId,
  parseDirectTargetSessionId,
  type BriefingConfig,
  type BriefingConfigPatch,
  type BriefingCoordinator,
  type BriefingCoordinatorPatch,
  type InboxFilterRule,
  type InboxFilterRuleCreateInput,
  type InboxFilterRulePatch,
  type InboxRuleEvaluation,
  type InboxRuleExplainRequest,
  type TriageBatchPayload,
} from './model.ts';
import type { BriefingCollector } from './collector.ts';
import type { CoordinatorMutex } from './coordinator-mutex.ts';
import type { BriefingDigestRunner, DigestRunResult } from './digest-runner.ts';
import type { BriefingScheduler } from './scheduler.ts';
import {
  applyCoordinatorPatch,
  createCoordinatorRecord,
  resolveCoordinatorForRequest,
} from './service-coordinators.ts';
import type { BriefingStoreLike } from './store-schema.ts';
import type { StaleDispatchReconcileResult, TriageQueueRunner } from './triage-queue.ts';

export interface RulesServiceDeps {
  host: PierPluginServerHost;
  store: BriefingStoreLike;
  collector: BriefingCollector;
  digestRunner: BriefingDigestRunner;
  triageQueue: TriageQueueRunner;
  scheduler: BriefingScheduler;
  coordinatorMutex: CoordinatorMutex;
  now: () => number;
  readTopologyOverviewSafe: () => Promise<{
    hasProvider: boolean;
    items: ReadonlyMap<string, SessionTopologyInfo>;
  }>;
  assertSessionAccess: (
    request: unknown,
    action: 'read' | 'reply',
    sessionId: string,
  ) => Promise<void>;
}

async function assertTargetCoordinatorExists(
  store: BriefingStoreLike,
  ownerId: string,
  coordinatorId: string | undefined,
): Promise<void> {
  const target = coordinatorId?.trim();
  if (!target || target === DEFAULT_RULE_COORDINATOR_ID) return;
  const found = await store.getCoordinator(ownerId, target);
  if (!found) {
    throw new PierError('invalid_request', `规则指向的目标总控实例不存在（${target}）。`, 400);
  }
}

export async function reconcileStaleTriageDispatch(
  host: PierPluginServerHost,
  store: BriefingStoreLike,
  info: {
    ownerId: string;
    coordinatorId: string;
    batchId: string;
    dispatchRequestId: string;
    entries: readonly { itemId: string }[];
  },
): Promise<StaleDispatchReconcileResult> {
  // Fail-closed: if the host cannot read prior operation state, never blindly re-dispatch.
  if (!host.readOperation) {
    return 'reconciliation_unavailable';
  }
  const op = await host.readOperation(info.dispatchRequestId);
  if (!op || op.state === 'failed') return 'not_sent';

  let allResolvedOrTriaged = info.entries.length > 0;
  for (const entry of info.entries) {
    const item = await store.getItem(info.ownerId, entry.itemId);
    if (item && item.status === 'open' && item.triageStatus !== 'triaged') {
      allResolvedOrTriaged = false;
      break;
    }
  }
  return allResolvedOrTriaged ? 'already_applied' : 'already_sent_uncertain';
}

export async function createScopedInboxRule(
  deps: RulesServiceDeps,
  request: unknown,
  ownerId: string,
  input: InboxFilterRuleCreateInput,
): Promise<InboxFilterRule> {
  if (input.targetSessionId?.trim()) {
    await deps.assertSessionAccess(request, 'reply', input.targetSessionId.trim());
  }
  await assertTargetCoordinatorExists(deps.store, ownerId, input.coordinatorId);
  await deps.collector.ensureDefaultRules(ownerId);
  const nowIso = new Date(deps.now()).toISOString();
  const rule: InboxFilterRule = {
    id: input.id ?? `rule-${randomUUID().slice(0, 8)}`,
    ownerId,
    name: input.name,
    enabled: input.enabled ?? true,
    priority: input.priority ?? 50,
    ...(input.sourceRoles?.length && { sourceRoles: input.sourceRoles }),
    sourceMode: input.sourceMode ?? 'leads',
    ...(input.agents?.length && { agents: input.agents }),
    ...(input.deviceIds?.length && { deviceIds: input.deviceIds }),
    ...(input.cwdPrefixes?.length && { cwdPrefixes: input.cwdPrefixes }),
    ...(input.includeSessionIds?.length && { includeSessionIds: input.includeSessionIds }),
    ...(input.groupIds?.length && { groupIds: input.groupIds }),
    includeSubgroups: input.includeSubgroups ?? true,
    ...(input.excludeGroupIds?.length && { excludeGroupIds: input.excludeGroupIds }),
    ...(input.excludeSessionIds?.length && { excludeSessionIds: input.excludeSessionIds }),
    ...(input.extraSessionIds?.length && { extraSessionIds: input.extraSessionIds }),
    ...(input.matchKeywords?.length && { matchKeywords: input.matchKeywords }),
    ...(input.ignoreKeywords?.length && { ignoreKeywords: input.ignoreKeywords }),
    includeTurnFailed: input.includeTurnFailed ?? true,
    includeStandaloneWhenNoTopology: input.includeStandaloneWhenNoTopology ?? true,
    action: input.action ?? 'triage',
    coordinatorId: input.coordinatorId ?? DEFAULT_RULE_COORDINATOR_ID,
    ...(input.targetSessionId?.trim() && { targetSessionId: input.targetSessionId.trim() }),
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  const saved = await deps.store.saveInboxRule(rule);
  deps.collector.invalidateRulesCache(ownerId);
  deps.host.notifyWorkspaceChange();
  return saved;
}

export async function updateScopedInboxRule(
  deps: RulesServiceDeps,
  request: unknown,
  ownerId: string,
  id: string,
  patch: InboxFilterRulePatch,
): Promise<InboxFilterRule> {
  if (patch.targetSessionId && patch.targetSessionId.trim()) {
    await deps.assertSessionAccess(request, 'reply', patch.targetSessionId.trim());
  }
  if (patch.coordinatorId !== undefined) {
    await assertTargetCoordinatorExists(deps.store, ownerId, patch.coordinatorId);
  }
  await deps.collector.ensureDefaultRules(ownerId);
  const prev = await deps.store.getInboxRule(ownerId, id);
  if (!prev) throw new PierError('not_found', `过滤规则不存在（${id}）。`, 404);
  const next: InboxFilterRule = {
    ...prev,
    ...(patch.name !== undefined && { name: patch.name }),
    ...(patch.enabled !== undefined && { enabled: patch.enabled }),
    ...(patch.priority !== undefined && { priority: patch.priority }),
    ...(patch.sourceRoles !== undefined && { sourceRoles: patch.sourceRoles ?? undefined }),
    ...(patch.sourceMode !== undefined && { sourceMode: patch.sourceMode }),
    ...(patch.agents !== undefined && { agents: patch.agents ?? undefined }),
    ...(patch.deviceIds !== undefined && { deviceIds: patch.deviceIds ?? undefined }),
    ...(patch.cwdPrefixes !== undefined && { cwdPrefixes: patch.cwdPrefixes ?? undefined }),
    ...(patch.includeSessionIds !== undefined && {
      includeSessionIds: patch.includeSessionIds ?? undefined,
    }),
    ...(patch.groupIds !== undefined && { groupIds: patch.groupIds ?? undefined }),
    ...(patch.includeSubgroups !== undefined && { includeSubgroups: patch.includeSubgroups }),
    ...(patch.excludeGroupIds !== undefined && {
      excludeGroupIds: patch.excludeGroupIds ?? undefined,
    }),
    ...(patch.excludeSessionIds !== undefined && {
      excludeSessionIds: patch.excludeSessionIds ?? undefined,
    }),
    ...(patch.extraSessionIds !== undefined && {
      extraSessionIds: patch.extraSessionIds ?? undefined,
    }),
    ...(patch.matchKeywords !== undefined && { matchKeywords: patch.matchKeywords ?? undefined }),
    ...(patch.ignoreKeywords !== undefined && {
      ignoreKeywords: patch.ignoreKeywords ?? undefined,
    }),
    ...(patch.includeTurnFailed !== undefined && { includeTurnFailed: patch.includeTurnFailed }),
    ...(patch.includeStandaloneWhenNoTopology !== undefined && {
      includeStandaloneWhenNoTopology: patch.includeStandaloneWhenNoTopology,
    }),
    ...(patch.action !== undefined && { action: patch.action }),
    ...(patch.coordinatorId !== undefined && { coordinatorId: patch.coordinatorId }),
    ...(patch.targetSessionId !== undefined && {
      targetSessionId: patch.targetSessionId?.trim() || undefined,
    }),
    updatedAt: new Date(deps.now()).toISOString(),
  };
  const saved = await deps.store.saveInboxRule(next);
  deps.collector.invalidateRulesCache(ownerId);
  deps.host.notifyWorkspaceChange();
  return saved;
}

export async function explainScopedInboxRule(
  deps: RulesServiceDeps,
  ownerId: string,
  input: InboxRuleExplainRequest,
): Promise<InboxRuleEvaluation> {
  const [rules, allRules, bound, topoOverview, sessionList] = await Promise.all([
    deps.collector.ensureDefaultRules(ownerId),
    deps.store.listAllInboxRules(),
    deps.store.findCoordinatorsBySessionId(input.sessionId),
    deps.readTopologyOverviewSafe(),
    deps.host.listSessions().catch((err) => {
      deps.host.log('warn', 'pier.briefing.explain_list_sessions_failed', {
        sessionId: input.sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return { sessions: [] };
    }),
  ]);
  const topology = topoOverview.items;
  const session = sessionList.sessions.find((s) => s.id === input.sessionId);
  const isRuleTarget = allRules.some(
    (r) => r.enabled && !r.corrupted && r.targetSessionId === input.sessionId,
  );
  const topo =
    input.role || input.groupId || input.isManagedChild !== undefined
      ? {
          groupId: input.groupId,
          ancestorGroupIds: input.ancestorGroupIds,
          role: input.role,
          isManagedChild: input.isManagedChild,
        }
      : topology.get(input.sessionId);
  return evaluateInboxRules(rules, {
    sessionId: input.sessionId,
    sessionTitle: input.sessionTitle ?? session?.title ?? input.sessionId,
    eventType: input.eventType,
    text: input.text,
    agent: input.agent ?? session?.agent,
    deviceId: input.deviceId ?? session?.device?.id ?? 'local',
    cwd: input.cwd ?? session?.cwd,
    archived: input.archived ?? session?.archived,
    isCoordinatorSession: bound.length > 0 || isRuleTarget,
    topology: topo,
    hasTopologyProvider: Boolean(topo) || topoOverview.hasProvider,
  });
}

export async function flushScopedTriageQueue(
  deps: RulesServiceDeps,
  request: unknown,
  ownerId: string,
  coordinatorId?: string,
): Promise<{ started: boolean; ok: boolean; coordinatorId?: string; error?: string }> {
  if (coordinatorId && parseDirectTargetSessionId(coordinatorId)) {
    const res = await deps.triageQueue.flushNow(ownerId, coordinatorId);
    deps.host.notifyWorkspaceChange();
    return { ...res, coordinatorId };
  }
  const coord = await resolveCoordinatorForRequest({
    host: deps.host,
    store: deps.store,
    request,
    ownerId,
    explicitCoordinatorId: coordinatorId,
  });
  // Also flush any direct rule target routes queued for this owner
  const queuedRoutes = (await deps.store.listDistinctQueuedCoordinators()).filter(
    (r) => r.ownerId === ownerId && Boolean(parseDirectTargetSessionId(r.coordinatorId)),
  );
  if (!coord && queuedRoutes.length === 0) {
    return { started: false, ok: false, error: '尚未配置目标分拣会话。' };
  }
  let started = false;
  let ok = true;
  let lastError: string | undefined;
  if (coord) {
    const res = await deps.triageQueue.flushNow(ownerId, coord.id);
    if (res.started) started = true;
    if (!res.ok) {
      ok = false;
      lastError = res.error;
    }
  }
  for (const r of queuedRoutes) {
    const res = await deps.triageQueue.flushNow(ownerId, r.coordinatorId);
    if (res.started) started = true;
    if (!res.ok) {
      ok = false;
      lastError = res.error;
    }
  }
  deps.host.notifyWorkspaceChange();
  return {
    started,
    ok,
    ...(coord && { coordinatorId: coord.id }),
    ...(lastError && { error: lastError }),
  };
}

export async function applyScopedTriageDecisions(
  deps: RulesServiceDeps,
  request: unknown,
  ownerId: string,
  payload: TriageBatchPayload,
): Promise<{ appliedCount: number; autoHandledCount: number; skippedIds: string[] }> {
  const trusted = deps.host.getTrustedCallerSession?.(request);
  const mcpCaller = deps.host.getMcpCaller?.(request);
  const isAgentCaller = Boolean(trusted || mcpCaller);
  const callerSessionId = trusted?.sessionId ?? mcpCaller?.sessionId;

  let coord: BriefingCoordinator | undefined;
  if (payload.coordinatorId && parseDirectTargetSessionId(payload.coordinatorId)) {
    coord = await deps.triageQueue.resolveExecutionCoordinator(ownerId, payload.coordinatorId);
  } else if (payload.coordinatorId) {
    coord = await resolveCoordinatorForRequest({
      host: deps.host,
      store: deps.store,
      request,
      ownerId,
      explicitCoordinatorId: payload.coordinatorId,
    });
  } else if (isAgentCaller && callerSessionId) {
    const bound = await deps.store.findCoordinatorsBySessionId(callerSessionId);
    coord = bound.find((c) => c.ownerId === ownerId);
    if (!coord) {
      const directRouteId = makeDirectTargetRouteId(callerSessionId);
      const rules = await deps.store.listInboxRules(ownerId);
      const isDirectRuleTarget = rules.some(
        (r) => r.enabled && !r.corrupted && r.targetSessionId === callerSessionId,
      );
      if (isDirectRuleTarget) {
        coord = await deps.triageQueue.resolveExecutionCoordinator(ownerId, directRouteId);
      } else {
        throw new PierError('forbidden', '当前会话未绑定任何分拣总控或定向路由。', 403);
      }
    }
  } else {
    coord = await resolveCoordinatorForRequest({
      host: deps.host,
      store: deps.store,
      request,
      ownerId,
    });
  }

  if (!coord) {
    coord = createDefaultBriefingCoordinator({
      id: GLOBAL_COORDINATOR_ID,
      ownerId,
      name: '定向处理会话',
      nowIso: new Date(deps.now()).toISOString(),
    });
  }

  return deps.digestRunner.applyTriagePayload(ownerId, coord, payload, {
    strictBatchCheck: true,
    rejectNotFound: true,
    isAgentCaller,
    callerSessionId,
  });
}

export async function retryScopedTriageItem(
  deps: RulesServiceDeps,
  request: unknown,
  ownerId: string,
  itemId: string,
): Promise<{ ok: boolean }> {
  const item = await deps.store.getItem(ownerId, itemId);
  if (!item) throw new PierError('not_found', '收件箱消息不存在。', 404);

  let coord: BriefingCoordinator | undefined;
  if (item.coordinatorId && parseDirectTargetSessionId(item.coordinatorId)) {
    coord = await deps.triageQueue.resolveExecutionCoordinator(ownerId, item.coordinatorId);
  } else {
    coord = await resolveCoordinatorForRequest({
      host: deps.host,
      store: deps.store,
      request,
      ownerId,
      explicitCoordinatorId: item.coordinatorId || undefined,
    });
  }
  const coordId = coord?.id ?? GLOBAL_COORDINATOR_ID;
  const nowIso = new Date(deps.now()).toISOString();
  const retried = await deps.store.retryTriageItem(ownerId, item.id, coordId, nowIso);
  if (!retried) {
    await deps.store.enqueueTriageItem({
      ownerId,
      coordinatorId: coordId,
      itemId: item.id,
      sessionId: item.sessionId,
      turnId: item.turnId ?? item.dedupeKey,
      availableAt: nowIso,
      enqueuedAt: nowIso,
    });
  }
  await deps.store.updateItemTriage(ownerId, item.id, {
    triageStatus: 'queued',
    triageError: null,
  });
  if (coord?.coordinatorSessionId) {
    await deps.triageQueue.flushNow(ownerId, coord.id);
  }
  deps.host.notifyWorkspaceChange();
  return { ok: true };
}

export async function updateScopedCoordinator(
  deps: RulesServiceDeps,
  request: unknown,
  ownerId: string,
  id: string,
  patch: BriefingCoordinatorPatch,
): Promise<BriefingCoordinator> {
  return deps.coordinatorMutex.runExclusive(`${ownerId}::${id}`, async () => {
    const prev = await deps.store.getCoordinator(ownerId, id);
    if (!prev) throw new PierError('not_found', `总控实例不存在（${id}）。`, 404);
    const next = await applyCoordinatorPatch({
      base: prev,
      patch,
      assertSessionAccess: (sessionId) => deps.assertSessionAccess(request, 'reply', sessionId),
    });
    const saved = await deps.store.saveCoordinator(next);
    const nowIso = new Date(deps.now()).toISOString();
    const prefs = await deps.store.getOwnerPrefs(ownerId);
    if (patch.setAsDefault || (saved.enabled && !prefs.overviewEnabled)) {
      await deps.store.saveOwnerPrefs({
        ...prefs,
        ...(saved.enabled && { overviewEnabled: true }),
        ...(patch.setAsDefault && { defaultCoordinatorId: saved.id }),
        updatedAt: nowIso,
      });
    }
    if (!saved.enabled || saved.scopeCorrupted || saved.deterministicOnly) {
      deps.scheduler.cancelDebounce(saved.id);
      deps.triageQueue.cancelCoordinator(ownerId, saved.id);
    } else if (saved.coordinatorSessionId) {
      await deps.store.rebindUnassignedTriageQueue(ownerId, saved.id, nowIso, saved.scope);
      await deps.triageQueue.scheduleCoordinator(ownerId, saved.id);
    }
    await deps.scheduler.rescheduleCoordinator(ownerId, saved.id);
    deps.host.notifyWorkspaceChange();
    return saved;
  });
}

export async function deleteScopedCoordinator(
  deps: RulesServiceDeps,
  ownerId: string,
  id: string,
): Promise<{ deleted: boolean }> {
  return deps.coordinatorMutex.runExclusive(`${ownerId}::${id}`, async () => {
    const deleted = await deps.store.deleteCoordinator(ownerId, id);
    if (!deleted) throw new PierError('not_found', `总控实例不存在（${id}）。`, 404);
    deps.scheduler.removeCoordinator(id);
    deps.triageQueue.cancelCoordinator(ownerId, id);
    const remaining = await deps.store.listCoordinators(ownerId);
    const prefs = await deps.store.getOwnerPrefs(ownerId);
    if (!prefs.defaultCoordinatorId && remaining[0]) {
      await deps.store.saveOwnerPrefs({
        ...prefs,
        defaultCoordinatorId: remaining[0].id,
        updatedAt: new Date(deps.now()).toISOString(),
      });
    }
    deps.host.notifyWorkspaceChange();
    return { deleted: true };
  });
}

export async function triggerScopedDigest(
  deps: RulesServiceDeps,
  request: unknown,
  ownerId: string,
  coordinatorId?: string,
): Promise<DigestRunResult> {
  const coord = await resolveCoordinatorForRequest({
    host: deps.host,
    store: deps.store,
    request,
    ownerId,
    explicitCoordinatorId: coordinatorId,
  });
  const nowIso = new Date(deps.now()).toISOString();
  if (!coord) {
    return {
      ok: true,
      skipped: true,
      trigger: 'manual',
      deterministicOnly: false,
      consumedBufferCount: 0,
      persistedItemsCount: 0,
      autoHandledCount: 0,
      state: createDefaultDigestState(ownerId, nowIso),
    };
  }
  const res = await deps.triageQueue.flushNow(ownerId, coord.id);
  const state = await deps.store.getDigestState(ownerId, coord.id);
  return {
    ok: res.ok,
    skipped: !res.started,
    coordinatorId: coord.id,
    trigger: 'manual',
    deterministicOnly: coord.deterministicOnly,
    consumedBufferCount: 0,
    persistedItemsCount: 0,
    autoHandledCount: 0,
    state,
    ...(res.error && { error: res.error }),
  };
}

export async function getScopedConfig(
  deps: RulesServiceDeps,
  request: unknown,
  ownerId: string,
  coordinatorId?: string,
): Promise<{ config: BriefingConfig; defaultPromptTemplate: string }> {
  const coord = await resolveCoordinatorForRequest({
    host: deps.host,
    store: deps.store,
    request,
    ownerId,
    explicitCoordinatorId: coordinatorId,
  });
  const config = coord
    ? coordinatorToBriefingConfig(coord)
    : createDefaultBriefingConfig(ownerId, new Date(deps.now()).toISOString());
  return { config, defaultPromptTemplate: DEFAULT_BRIEFING_PROMPT };
}

export async function updateScopedConfig(
  deps: RulesServiceDeps,
  request: unknown,
  ownerId: string,
  patch: BriefingConfigPatch,
): Promise<BriefingConfig> {
  const coord = await resolveCoordinatorForRequest({
    host: deps.host,
    store: deps.store,
    request,
    ownerId,
    explicitCoordinatorId: patch.coordinatorId,
  });
  const { coordinatorId: _ignored, ...rest } = patch;
  if (!coord) {
    const created = await createCoordinatorRecord({
      store: deps.store,
      scheduler: deps.scheduler,
      triageQueue: deps.triageQueue,
      host: deps.host,
      ownerId,
      data: { name: '全局总控', scope: { kind: 'all' }, enabled: true, ...rest },
      assertSessionAccess: (sessionId) => deps.assertSessionAccess(request, 'reply', sessionId),
    });
    return coordinatorToBriefingConfig(created);
  }
  const saved = await updateScopedCoordinator(deps, request, ownerId, coord.id, rest);
  return coordinatorToBriefingConfig(saved);
}
