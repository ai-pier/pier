import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { PierError, type Receipt, type Session } from '@ai-pier/core';
import type { PierPluginServerHost, SessionTopologyInfo } from '@ai-pier/core/plugin';
import { BriefingScheduleError, parseCronExpression, validateTimezone } from './cron-schedule.ts';
import {
  briefingLimits,
  coordinatorToBriefingConfig,
  createDefaultBriefingConfig,
  createDefaultBriefingCoordinator,
  createDefaultDigestState,
  createDefaultQueueSnapshot,
  createEmptyBriefingCounts,
  DEFAULT_BRIEFING_PROMPT,
  deriveAvailableGroups,
  GLOBAL_COORDINATOR_ID,
  normalizeCoordinatorScope,
  parseDirectTargetSessionId,
  type BriefingConfig,
  type BriefingCoordinator,
  type BriefingCoordinatorCreateInput,
  type BriefingCoordinatorPatch,
  type BriefingCoordinatorSessionInfo,
  type BriefingCoordinatorSummary,
  type BriefingCounts,
  type BriefingItem,
  type BriefingOnboardingHint,
  type BriefingOwnerPrefs,
  type BriefingQueueSnapshot,
  type BriefingStatusSnapshot,
} from './model.ts';
import type { BriefingScheduler } from './scheduler.ts';
import { normalizeUuidRequestId } from './service-items.ts';
import type { BriefingStoreLike } from './store-schema.ts';
import type { TriageQueueRunner } from './triage-queue.ts';

export function itemMatchesCoordinator(item: BriefingItem, coord: BriefingCoordinator): boolean {
  return (
    !item.coordinatorId ||
    item.coordinatorId === coord.id ||
    Boolean(parseDirectTargetSessionId(item.coordinatorId))
  );
}

export function countBriefingItems(items: readonly BriefingItem[]): BriefingCounts {
  const counts = createEmptyBriefingCounts();
  for (const item of items) {
    if (item.status === 'resolved' || item.status === 'dismissed') {
      counts.done += 1;
      if (item.bucket === 'auto_handled') counts.autoHandled += 1;
      continue;
    }
    if (item.status === 'snoozed') {
      counts.snoozed += 1;
      continue;
    }
    if (item.triageStatus === 'queued' || item.triageStatus === 'triaging') {
      counts.pendingTriage += 1;
    }
    if (item.bucket === 'action_needed') {
      counts.actionNeeded += 1;
      if (item.priority === 'failed') counts.failed += 1;
      else counts.urgent += 1;
    } else if (item.bucket === 'review') {
      counts.review += 1;
    } else if (item.bucket === 'filtered') {
      counts.filtered += 1;
      counts.digest += 1;
    } else if (item.bucket === 'auto_handled') {
      counts.autoHandled += 1;
    }
  }
  counts.actionable = counts.actionNeeded;
  return counts;
}

export async function buildCoordinatorSessionInfo(
  sessionId: string | undefined,
  visibleById: ReadonlyMap<string, Session>,
  readSession?: (sessionId: string) => Promise<Session | undefined>,
): Promise<BriefingCoordinatorSessionInfo | undefined> {
  if (!sessionId) return undefined;
  let found = visibleById.get(sessionId);
  if (!found && readSession) {
    found = await readSession(sessionId).catch(() => undefined);
  }
  if (found) {
    return {
      id: found.id,
      title: found.title || found.id,
      agent: found.agent,
      activityState: found.activity.state,
      available: !found.archived,
    };
  }
  return {
    id: sessionId,
    title: sessionId,
    agent: 'unknown',
    activityState: 'unknown',
    available: false,
  };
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

export async function resolveCoordinatorForRequest(input: {
  host: PierPluginServerHost;
  store: BriefingStoreLike;
  request: unknown;
  ownerId: string;
  explicitCoordinatorId?: string;
}): Promise<BriefingCoordinator | undefined> {
  if (input.explicitCoordinatorId) {
    const coord = await input.store.getCoordinator(input.ownerId, input.explicitCoordinatorId);
    if (!coord) {
      throw new PierError('not_found', `总控实例不存在（${input.explicitCoordinatorId}）。`, 404);
    }
    return coord;
  }

  const mcpCallerSession = input.host.getMcpCaller?.(input.request)?.sessionId;
  if (mcpCallerSession) {
    const bound = await input.store.findCoordinatorsBySessionId(mcpCallerSession);
    const owned = bound.find((c) => c.ownerId === input.ownerId);
    if (owned) return owned;
  }

  const prefs = await input.store.getOwnerPrefs(input.ownerId);
  if (prefs.defaultCoordinatorId) {
    const def = await input.store.getCoordinator(input.ownerId, prefs.defaultCoordinatorId);
    if (def) return def;
  }

  const list = await input.store.listCoordinators(input.ownerId);
  return list[0];
}

export async function applyCoordinatorPatch(input: {
  base: BriefingCoordinator;
  patch: BriefingCoordinatorPatch;
  assertSessionAccess: (sessionId: string) => Promise<void>;
}): Promise<BriefingCoordinator> {
  const { base, patch } = input;

  if (patch.coordinatorSessionId && patch.coordinatorSessionId.trim()) {
    await input.assertSessionAccess(patch.coordinatorSessionId.trim());
  }

  let timezone = base.timezone;
  if (patch.timezone !== undefined) {
    try {
      timezone = validateTimezone(patch.timezone);
    } catch (err) {
      throw new PierError(
        'invalid_timezone',
        err instanceof BriefingScheduleError ? err.message : '无效时区。',
        400,
      );
    }
  }

  let customCron = base.customCron;
  if (patch.customCron !== undefined) {
    const cleaned = patch.customCron?.trim() || undefined;
    if (cleaned) {
      try {
        customCron = parseCronExpression(cleaned).normalized;
      } catch (err) {
        throw new PierError(
          'invalid_cron_expression',
          err instanceof BriefingScheduleError ? err.message : '无效的 5 段 Cron 表达式。',
          400,
        );
      }
    } else {
      customCron = undefined;
    }
  }

  const debounceSeconds = patch.debounceSeconds ?? patch.debounceSec ?? base.debounceSeconds;
  const notifyDigestEnabled =
    patch.notifyDigestEnabled ?? patch.notifyEnabled ?? base.notifyDigestEnabled;

  return {
    ...base,
    ...(patch.name !== undefined && { name: patch.name.trim() || base.name }),
    ...(patch.enabled !== undefined && { enabled: patch.enabled }),
    ...(patch.scope !== undefined && { scope: normalizeCoordinatorScope(patch.scope) }),
    ...(patch.coordinatorSessionId !== undefined && {
      coordinatorSessionId: patch.coordinatorSessionId?.trim() || undefined,
    }),
    ...(patch.deterministicOnly !== undefined && { deterministicOnly: patch.deterministicOnly }),
    debounceSeconds,
    ...(patch.maxWaitSeconds !== undefined && { maxWaitSeconds: patch.maxWaitSeconds }),
    ...(patch.maxBatchSize !== undefined && { maxBatchSize: patch.maxBatchSize }),
    ...(patch.allowAutoReply !== undefined && { allowAutoReply: patch.allowAutoReply }),
    ...(patch.morningEnabled !== undefined && { morningEnabled: patch.morningEnabled }),
    ...(patch.morningTime !== undefined && { morningTime: patch.morningTime }),
    ...(patch.eveningEnabled !== undefined && { eveningEnabled: patch.eveningEnabled }),
    ...(patch.eveningTime !== undefined && { eveningTime: patch.eveningTime }),
    customCron,
    timezone,
    notifyDigestEnabled,
    defaultPrompt: patch.resetPrompt
      ? DEFAULT_BRIEFING_PROMPT
      : (patch.defaultPrompt ?? base.defaultPrompt),
    updatedAt: new Date().toISOString(),
  };
}

export async function createCoordinatorRecord(input: {
  store: BriefingStoreLike;
  scheduler: BriefingScheduler;
  triageQueue: TriageQueueRunner;
  host: PierPluginServerHost;
  ownerId: string;
  data: BriefingCoordinatorCreateInput;
  assertSessionAccess: (sessionId: string) => Promise<void>;
}): Promise<BriefingCoordinator> {
  const nowIso = new Date().toISOString();
  const base = createDefaultBriefingCoordinator({
    id: randomUUID(),
    ownerId: input.ownerId,
    name: input.data.name,
    enabled: input.data.enabled ?? true,
    scope: input.data.scope,
    nowIso,
  });
  const merged = await applyCoordinatorPatch({
    base,
    patch: input.data,
    assertSessionAccess: input.assertSessionAccess,
  });
  const saved = await input.store.saveCoordinator(merged);

  const existingList = await input.store.listCoordinators(input.ownerId);
  const prefs = await input.store.getOwnerPrefs(input.ownerId);
  const shouldSetDefault =
    input.data.setAsDefault || !prefs.defaultCoordinatorId || existingList.length === 1;
  if (shouldSetDefault || !prefs.overviewEnabled) {
    await input.store.saveOwnerPrefs({
      ...prefs,
      overviewEnabled: true,
      ...(shouldSetDefault && { defaultCoordinatorId: saved.id }),
      updatedAt: nowIso,
    });
  }

  const rebound = await input.store.rebindUnassignedTriageQueue(input.ownerId, saved.id, nowIso);
  if (rebound > 0 && saved.coordinatorSessionId) {
    await input.triageQueue.scheduleCoordinator(input.ownerId, saved.id);
  }
  await input.scheduler.rescheduleCoordinator(input.ownerId, saved.id);
  input.host.notifyWorkspaceChange();
  return saved;
}

export async function buildCoordinatorSummaries(input: {
  host: PierPluginServerHost;
  store: BriefingStoreLike;
  triageQueue: TriageQueueRunner;
  request: unknown;
  ownerId: string;
  coordinators: readonly BriefingCoordinator[];
  allItems: readonly BriefingItem[];
  visibleById: ReadonlyMap<string, Session>;
}): Promise<BriefingCoordinatorSummary[]> {
  const summaries: BriefingCoordinatorSummary[] = [];
  const readFallback = async (sessionId: string) => {
    const principal = input.host.getRequestPrincipal(input.request);
    if (principal?.role === 'user') {
      const allowed = await input.host.authorizeSession(input.request, 'read', sessionId);
      if (!allowed) return undefined;
    }
    const detail = await input.host.readSession(sessionId, 1);
    return detail.session;
  };
  for (const coord of input.coordinators) {
    const [digest, queue] = await Promise.all([
      input.store.getDigestState(input.ownerId, coord.id),
      input.triageQueue.getSnapshot(input.ownerId, coord),
    ]);
    const scopedItems = input.allItems.filter((item) => itemMatchesCoordinator(item, coord));
    const coordinatorSession = await buildCoordinatorSessionInfo(
      coord.coordinatorSessionId,
      input.visibleById,
      readFallback,
    );
    summaries.push({
      ...coord,
      digest: { ...digest, coordinatorId: coord.id, pendingBufferCount: queue.queuedCount },
      queue,
      counts: countBriefingItems(scopedItems),
      coordinatorSession,
    });
  }
  return summaries;
}

export async function buildBriefingStatusSnapshot(input: {
  host: PierPluginServerHost;
  store: BriefingStoreLike;
  triageQueue: TriageQueueRunner;
  request: unknown;
  ownerId: string;
  coordinatorId?: string;
  topology: ReadonlyMap<string, SessionTopologyInfo>;
  nowMs?: number;
  onboardingBacklogMs?: number;
}): Promise<BriefingStatusSnapshot> {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  await input.store.wakeSnoozedItems(input.ownerId, nowIso);

  const [coordinators, prefs, visible, allItems] = await Promise.all([
    input.store.listCoordinators(input.ownerId),
    input.store.getOwnerPrefs(input.ownerId),
    input.host.listSessionsForRequest(input.request),
    input.store.listItems({ ownerId: input.ownerId, limit: briefingLimits.maxListLimit }),
  ]);

  const principal = input.host.getRequestPrincipal(input.request);
  const visibleById = new Map<string, Session>(visible.sessions.map((s) => [s.id, s]));

  const visibleItems =
    principal?.role === 'user'
      ? allItems.filter((item) => visibleById.has(item.sessionId))
      : allItems;

  const totalCounts = countBriefingItems(visibleItems);
  const summaries = await buildCoordinatorSummaries({
    host: input.host,
    store: input.store,
    triageQueue: input.triageQueue,
    request: input.request,
    ownerId: input.ownerId,
    coordinators,
    allItems: visibleItems,
    visibleById,
  });

  let activeSummary = input.coordinatorId
    ? summaries.find((s) => s.id === input.coordinatorId)
    : undefined;
  if (input.coordinatorId && !activeSummary) {
    throw new PierError('not_found', `总控实例不存在（${input.coordinatorId}）。`, 404);
  }
  if (!activeSummary) {
    const mcpCaller = input.host.getMcpCaller?.(input.request)?.sessionId;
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

  const visibleSessionIds = new Set(visible.sessions.filter((s) => !s.archived).map((s) => s.id));
  const availableGroups = deriveAvailableGroups(
    input.topology,
    principal?.role === 'user' ? visibleSessionIds : undefined,
  );

  const config = activeSummary
    ? coordinatorToBriefingConfig(activeSummary)
    : createDefaultBriefingConfig(input.ownerId, nowIso, { deterministicOnly: false });
  const digest = activeSummary
    ? activeSummary.digest
    : createDefaultDigestState(input.ownerId, nowIso);
  const queue: BriefingQueueSnapshot = activeSummary
    ? activeSummary.queue
    : await input.triageQueue.getSnapshot(input.ownerId, undefined);

  return {
    ownerId: input.ownerId,
    overviewEnabled: prefs.overviewEnabled,
    counts: input.coordinatorId && activeSummary ? activeSummary.counts : totalCounts,
    deterministicCounts: createEmptyBriefingCounts(),
    config,
    digest,
    queue: queue ?? createDefaultQueueSnapshot(),
    ...(activeSummary?.coordinatorSession && {
      coordinatorSession: activeSummary.coordinatorSession,
    }),
    ...(activeSummary && { activeCoordinatorId: activeSummary.id }),
    ...(prefs.defaultCoordinatorId && { defaultCoordinatorId: prefs.defaultCoordinatorId }),
    coordinators: summaries,
    onboardingHint,
    availableGroups,
    hasTopologyProvider: input.topology.size > 0,
    defaultPromptTemplate: DEFAULT_BRIEFING_PROMPT,
  };
}

export async function sendCoordinatorChatMessage(input: {
  host: PierPluginServerHost;
  store: BriefingStoreLike;
  request: unknown;
  ownerId: string;
  text: string;
  requestId?: string;
  coordinatorId?: string;
  assertSessionAccess: (sessionId: string) => Promise<void>;
}): Promise<{ coordinatorId: string; sessionId: string; receipt: Receipt; requestId: string }> {
  const coord = await resolveCoordinatorForRequest({
    host: input.host,
    store: input.store,
    request: input.request,
    ownerId: input.ownerId,
    explicitCoordinatorId: input.coordinatorId,
  });
  if (!coord || !coord.coordinatorSessionId) {
    throw new PierError(
      'coordinator_not_configured',
      '尚未绑定总控会话，请先创建总控并绑定会话。',
      409,
    );
  }
  await input.assertSessionAccess(coord.coordinatorSessionId);
  const stableRequestId = normalizeUuidRequestId(input.requestId);
  const subject = input.host.captureSubject(input.request);
  const receipt = subject
    ? await input.host.requestAs<Receipt>(subject, {
        method: 'POST',
        url: `/api/sessions/${encodeURIComponent(coord.coordinatorSessionId)}/messages`,
        origin: 'human',
        payload: { text: input.text, requestId: stableRequestId },
      })
    : await input.host.sendSystemMessage(coord.coordinatorSessionId, input.text, stableRequestId);
  return {
    coordinatorId: coord.id,
    sessionId: coord.coordinatorSessionId,
    receipt,
    requestId: stableRequestId,
  };
}

export async function createCoordinatorSessionForInstance(input: {
  host: PierPluginServerHost;
  store: BriefingStoreLike;
  scheduler: BriefingScheduler;
  triageQueue: TriageQueueRunner;
  request: unknown;
  ownerId: string;
  coordinatorId?: string;
  agent: string;
  cwd?: string;
  deviceId?: string;
  initialText?: string;
  assertSessionAccess: (sessionId: string) => Promise<void>;
}): Promise<{
  coordinator: BriefingCoordinator;
  config: BriefingConfig;
  receipt: Receipt;
  sessionId: string;
}> {
  let coord = await resolveCoordinatorForRequest({
    host: input.host,
    store: input.store,
    request: input.request,
    ownerId: input.ownerId,
    explicitCoordinatorId: input.coordinatorId,
  });
  if (!coord) {
    coord = await createCoordinatorRecord({
      store: input.store,
      scheduler: input.scheduler,
      triageQueue: input.triageQueue,
      host: input.host,
      ownerId: input.ownerId,
      data: { name: '全局总控', scope: { kind: 'all' }, enabled: true },
      assertSessionAccess: input.assertSessionAccess,
    });
  }
  const resolvedCwd = input.cwd?.trim() || homedir() || process.cwd();
  const introText =
    input.initialText?.trim() ||
    `${coord.defaultPrompt}\n\n你已被绑定为主控收件箱总控「${coord.name}」（id=${coord.id}）。请简短确认就绪，后续收件箱会将事项主控的新回复分批交由你分拣。`;
  const receipt = await input.host.createSession({
    agent: input.agent,
    cwd: resolvedCwd,
    ...(input.deviceId && { deviceId: input.deviceId }),
    text: introText,
    requestId: randomUUID(),
    pierMcp: 'read-write',
    request: input.request,
  });
  const sessionId = receipt.sessionId;
  if (!sessionId) {
    throw new PierError('coordinator_create_failed', '创建总控会话未返回会话 ID。', 502);
  }
  const nowIso = new Date().toISOString();
  const updated = await input.store.saveCoordinator({
    ...coord,
    coordinatorSessionId: sessionId,
    updatedAt: nowIso,
  });
  await input.store.rebindUnassignedTriageQueue(input.ownerId, updated.id, nowIso);
  await input.triageQueue.scheduleCoordinator(input.ownerId, updated.id);
  await input.scheduler.rescheduleCoordinator(input.ownerId, updated.id);
  input.host.notifyWorkspaceChange();
  return {
    coordinator: updated,
    config: coordinatorToBriefingConfig(updated),
    receipt,
    sessionId,
  };
}

export { GLOBAL_COORDINATOR_ID };
