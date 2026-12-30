import { PierError, type Session } from '@ai-pier/core';
import type { PierPluginServerHost, SessionTopologyInfo } from '@ai-pier/core/plugin';
import {
  briefingLimits,
  coordinatorToBriefingConfig,
  createDefaultBriefingConfig,
  createDefaultDigestState,
  createDefaultQueueSnapshot,
  createEmptyBriefingCounts,
  DEFAULT_BRIEFING_PROMPT,
  deriveAvailableGroups,
  GLOBAL_COORDINATOR_ID,
  makeDirectTargetRouteId,
  parseDirectTargetSessionId,
  type BriefingCoordinator,
  type BriefingCoordinatorSummary,
  type BriefingOnboardingHint,
  type BriefingOwnerPrefs,
  type BriefingQueueSnapshot,
  type BriefingStatusSnapshot,
} from './model.ts';
import { buildCoordinatorSessionInfo } from './service-coordinators.ts';
import type { BriefingStoreLike } from './store-schema.ts';
import type { TriageQueueRunner } from './triage-queue.ts';

export async function readTopologyOverviewSafe(host: PierPluginServerHost): Promise<{
  hasProvider: boolean;
  items: ReadonlyMap<string, SessionTopologyInfo>;
}> {
  if (host.readSessionTopologyOverview) {
    try {
      const overview = await host.readSessionTopologyOverview();
      return { hasProvider: overview.hasProvider, items: overview.items };
    } catch (err) {
      host.log('warn', 'pier.briefing.topology_overview_failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      return { hasProvider: false, items: new Map() };
    }
  }
  if (!host.readSessionTopology) return { hasProvider: false, items: new Map() };
  try {
    const items = await host.readSessionTopology();
    return { hasProvider: items.size > 0, items };
  } catch (err) {
    host.log('warn', 'pier.briefing.topology_read_failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return { hasProvider: false, items: new Map() };
  }
}

function buildSilentOnboardingHint(
  prefs: BriefingOwnerPrefs,
  thresholdMs: number,
): BriefingOnboardingHint {
  return {
    shouldShow: false,
    dismissed: Boolean(prefs.hintDismissedAt),
    ...(prefs.hintDismissedAt && { dismissedAt: prefs.hintDismissedAt }),
    waitingCount: 0,
    waitingSessionCount: 0,
    oldestWaitingMs: 0,
    thresholdMs,
  };
}

export async function buildCoordinatorSummaries(input: {
  host: PierPluginServerHost;
  store: BriefingStoreLike;
  triageQueue: TriageQueueRunner;
  request: unknown;
  ownerId: string;
  coordinators: readonly BriefingCoordinator[];
  visibleSessionIds?: readonly string[];
  visibleById: ReadonlyMap<string, Session>;
}): Promise<BriefingCoordinatorSummary[]> {
  const summaries: BriefingCoordinatorSummary[] = [];
  const principal = input.host.getRequestPrincipal(input.request);
  const fallbackCache = new Map<string, Promise<Session | undefined>>();
  const readFallback = (sessionId: string): Promise<Session | undefined> => {
    const cached = fallbackCache.get(sessionId);
    if (cached) return cached;
    const task = (async () => {
      if (principal?.role === 'user') {
        const allowed = await input.host.authorizeSession(input.request, 'read', sessionId);
        if (!allowed) return undefined;
      }
      const detail = await input.host.readSession(sessionId, 1);
      return detail.session;
    })();
    fallbackCache.set(sessionId, task);
    return task;
  };
  for (const coord of input.coordinators) {
    const [digest, queue, counts] = await Promise.all([
      input.store.getDigestState(input.ownerId, coord.id),
      input.triageQueue.getSnapshot(input.ownerId, coord),
      input.store.countItemsScoped({
        ownerId: input.ownerId,
        coordinatorIds: [GLOBAL_COORDINATOR_ID, coord.id],
        ...(input.visibleSessionIds && { visibleSessionIds: input.visibleSessionIds }),
      }),
    ]);
    const coordinatorSession = await buildCoordinatorSessionInfo(
      coord.coordinatorSessionId,
      input.visibleById,
      readFallback,
    );
    summaries.push({
      ...coord,
      digest: { ...digest, coordinatorId: coord.id, pendingBufferCount: queue.queuedCount },
      queue,
      counts,
      coordinatorSession,
    });
  }
  return summaries;
}

function mergeQueueSnapshots(
  base: BriefingQueueSnapshot,
  extras: readonly BriefingQueueSnapshot[],
): BriefingQueueSnapshot {
  if (extras.length === 0) return base;
  let queuedCount = base.queuedCount;
  let processingCount = base.processingCount;
  let failedCount = base.failedCount;
  let nextFlushAt = base.nextFlushAt;
  let lastBatchId = base.lastBatchId;
  let lastError = base.lastError;
  let hasBound = base.state !== 'unbound';

  for (const snap of extras) {
    queuedCount += snap.queuedCount;
    processingCount += snap.processingCount;
    failedCount += snap.failedCount;
    if (snap.state !== 'unbound') hasBound = true;
    if (snap.nextFlushAt && (!nextFlushAt || snap.nextFlushAt < nextFlushAt)) {
      nextFlushAt = snap.nextFlushAt;
    }
    if (!lastBatchId && snap.lastBatchId) lastBatchId = snap.lastBatchId;
    if (!lastError && snap.lastError) lastError = snap.lastError;
  }

  let state: BriefingQueueSnapshot['state'] = 'idle';
  if (!hasBound) state = 'unbound';
  else if (processingCount > 0) state = 'triaging';
  else if (queuedCount > 0) state = 'debouncing';
  else if (failedCount > 0 || base.state === 'error') state = 'error';

  return {
    ...base,
    state,
    queuedCount,
    processingCount,
    failedCount,
    ...(nextFlushAt && { nextFlushAt }),
    ...(lastBatchId && { lastBatchId }),
    ...(lastError && { lastError }),
  };
}

export async function mutateOwnerPrefs(input: {
  host: PierPluginServerHost;
  store: BriefingStoreLike;
  ownerId: string;
  nowIso: string;
  mutate: (
    prefs: BriefingOwnerPrefs,
    nowIso: string,
  ) => { overviewEnabled?: boolean; hintDismissedAt?: string | undefined };
}): Promise<void> {
  const prefs = await input.store.getOwnerPrefs(input.ownerId);
  await input.store.saveOwnerPrefs({
    ...prefs,
    ...input.mutate(prefs, input.nowIso),
    updatedAt: input.nowIso,
  });
  input.host.notifyWorkspaceChange();
}

export async function buildBriefingStatusSnapshot(input: {
  host: PierPluginServerHost;
  store: BriefingStoreLike;
  triageQueue: TriageQueueRunner;
  request: unknown;
  ownerId: string;
  coordinatorId?: string;
  topology: ReadonlyMap<string, SessionTopologyInfo>;
  hasTopologyProvider: boolean;
  nowMs?: number;
  onboardingBacklogMs?: number;
}): Promise<BriefingStatusSnapshot> {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  await input.store.wakeSnoozedItems(input.ownerId, nowIso);

  const principal = input.host.getRequestPrincipal(input.request);
  const isUserPrincipal = principal?.role === 'user';
  const directSessionId = input.coordinatorId
    ? parseDirectTargetSessionId(input.coordinatorId)
    : undefined;

  const [coordinators, prefs, rules, queuedRoutes, userVisible] = await Promise.all([
    input.store.listCoordinators(input.ownerId),
    input.store.getOwnerPrefs(input.ownerId),
    input.store.listInboxRules(input.ownerId),
    input.store.listDistinctQueuedCoordinators(),
    isUserPrincipal ? input.host.listSessionsForRequest(input.request) : Promise.resolve(undefined),
  ]);

  const needsAdminSessionLookup =
    !isUserPrincipal &&
    (Boolean(directSessionId) || coordinators.some((c) => Boolean(c.coordinatorSessionId)));
  const visible = isUserPrincipal
    ? userVisible
    : needsAdminSessionLookup
      ? await input.host.listSessionsForRequest(input.request)
      : undefined;

  const visibleById = new Map<string, Session>((visible?.sessions ?? []).map((s) => [s.id, s]));
  const visibleSessionIds = isUserPrincipal
    ? (visible?.sessions ?? []).map((s) => s.id)
    : undefined;

  const [totalCounts, summaries] = await Promise.all([
    input.store.countItemsScoped({
      ownerId: input.ownerId,
      ...(visibleSessionIds && { visibleSessionIds }),
    }),
    buildCoordinatorSummaries({
      host: input.host,
      store: input.store,
      triageQueue: input.triageQueue,
      request: input.request,
      ownerId: input.ownerId,
      coordinators,
      visibleSessionIds,
      visibleById,
    }),
  ]);

  let activeSummary =
    input.coordinatorId && !directSessionId
      ? summaries.find((s) => s.id === input.coordinatorId)
      : undefined;
  if (input.coordinatorId && !directSessionId && !activeSummary) {
    throw new PierError('not_found', `总控实例不存在（${input.coordinatorId}）。`, 404);
  }
  if (!activeSummary && !directSessionId) {
    const mcpCaller =
      input.host.getTrustedCallerSession?.(input.request)?.sessionId ??
      input.host.getMcpCaller?.(input.request)?.sessionId;
    if (mcpCaller) activeSummary = summaries.find((s) => s.coordinatorSessionId === mcpCaller);
    if (!activeSummary && prefs.defaultCoordinatorId) {
      activeSummary = summaries.find((s) => s.id === prefs.defaultCoordinatorId);
    }
    if (!activeSummary && summaries.length > 0) activeSummary = summaries[0];
  }

  const onboardingHint = buildSilentOnboardingHint(
    prefs,
    input.onboardingBacklogMs ?? briefingLimits.defaultOnboardingBacklogMs,
  );

  const visibleUnarchivedIds = isUserPrincipal
    ? new Set((visible?.sessions ?? []).filter((s) => !s.archived).map((s) => s.id))
    : undefined;
  const availableGroups = deriveAvailableGroups(input.topology, visibleUnarchivedIds);

  const directRouteIds = new Set<string>();
  for (const r of queuedRoutes) {
    if (r.ownerId === input.ownerId && parseDirectTargetSessionId(r.coordinatorId)) {
      directRouteIds.add(r.coordinatorId);
    }
  }
  for (const rule of rules) {
    if (rule.enabled && !rule.corrupted && rule.targetSessionId) {
      directRouteIds.add(makeDirectTargetRouteId(rule.targetSessionId));
    }
  }

  let counts = input.coordinatorId && activeSummary ? activeSummary.counts : totalCounts;
  let coordinatorSession = activeSummary?.coordinatorSession;
  let queue: BriefingQueueSnapshot;
  let digest = activeSummary
    ? activeSummary.digest
    : createDefaultDigestState(input.ownerId, nowIso);

  if (directSessionId && input.coordinatorId) {
    const directExec = await input.triageQueue.resolveExecutionCoordinator(
      input.ownerId,
      input.coordinatorId,
    );
    const [directQueue, directCounts, directDigest] = await Promise.all([
      input.triageQueue.getSnapshot(input.ownerId, directExec),
      input.store.countItemsScoped({
        ownerId: input.ownerId,
        coordinatorIds: [input.coordinatorId],
        ...(visibleSessionIds && { visibleSessionIds }),
      }),
      input.store.getDigestState(input.ownerId, input.coordinatorId),
    ]);
    queue = directQueue;
    counts = directCounts;
    digest = {
      ...directDigest,
      coordinatorId: input.coordinatorId,
      pendingBufferCount: directQueue.queuedCount,
    };
    coordinatorSession = await buildCoordinatorSessionInfo(directSessionId, visibleById);
  } else {
    const baseQueue = activeSummary
      ? activeSummary.queue
      : await input.triageQueue.getSnapshot(input.ownerId, undefined);
    const directSnapshots: BriefingQueueSnapshot[] = [];
    for (const routeId of directRouteIds) {
      const exec = await input.triageQueue.resolveExecutionCoordinator(input.ownerId, routeId);
      directSnapshots.push(await input.triageQueue.getSnapshot(input.ownerId, exec));
    }
    queue = input.coordinatorId ? baseQueue : mergeQueueSnapshots(baseQueue, directSnapshots);
  }

  const config = activeSummary
    ? coordinatorToBriefingConfig(activeSummary)
    : createDefaultBriefingConfig(input.ownerId, nowIso, { deterministicOnly: false });

  return {
    ownerId: input.ownerId,
    overviewEnabled: prefs.overviewEnabled,
    counts,
    deterministicCounts: createEmptyBriefingCounts(),
    config,
    digest,
    queue: queue ?? createDefaultQueueSnapshot(),
    ...(coordinatorSession && { coordinatorSession }),
    ...(activeSummary
      ? { activeCoordinatorId: activeSummary.id }
      : directSessionId && input.coordinatorId
        ? { activeCoordinatorId: input.coordinatorId }
        : {}),
    ...(prefs.defaultCoordinatorId && { defaultCoordinatorId: prefs.defaultCoordinatorId }),
    coordinators: summaries,
    onboardingHint,
    availableGroups,
    hasTopologyProvider: input.hasTopologyProvider,
    defaultPromptTemplate: DEFAULT_BRIEFING_PROMPT,
  };
}
