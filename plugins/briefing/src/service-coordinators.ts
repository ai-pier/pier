import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { PierError, type AttentionItem, type Receipt, type Session } from '@ai-pier/core';
import type { PierPluginServerHost, SessionTopologyInfo } from '@ai-pier/core/plugin';
import {
  classifyActionableAttentionItems,
  isAttentionSuppressedByExisting,
} from './attention-sync.ts';
import { BriefingScheduleError, parseCronExpression, validateTimezone } from './cron-schedule.ts';
import {
  briefingLimits,
  coordinatorToBriefingConfig,
  createDefaultBriefingConfig,
  createDefaultBriefingCoordinator,
  createDefaultDigestState,
  createEmptyBriefingCounts,
  DEFAULT_BRIEFING_PROMPT,
  deriveAvailableGroups,
  GLOBAL_COORDINATOR_ID,
  matchesCoordinatorScope,
  normalizeCoordinatorScope,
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
  type BriefingStatusSnapshot,
} from './model.ts';
import type { BriefingScheduler } from './scheduler.ts';
import { normalizeUuidRequestId } from './service-items.ts';
import type { BriefingStoreLike } from './store-schema.ts';

function readStoredAncestors(item: BriefingItem): readonly string[] | undefined {
  const raw = item.metadata?.ancestorGroupIds;
  if (!Array.isArray(raw)) return undefined;
  return raw.filter((v): v is string => typeof v === 'string');
}

export function itemMatchesCoordinator(
  item: BriefingItem,
  coord: BriefingCoordinator,
  topology: ReadonlyMap<string, SessionTopologyInfo>,
): boolean {
  if (item.source === 'coordinator') {
    return item.coordinatorId === coord.id;
  }
  const topo = topology.get(item.sessionId);
  return matchesCoordinatorScope(coord.scope, {
    groupId: topo?.groupId ?? item.groupId,
    ancestorGroupIds: topo?.ancestorGroupIds ?? readStoredAncestors(item),
  });
}

export function countBriefingItems(items: readonly BriefingItem[]): BriefingCounts {
  const counts = createEmptyBriefingCounts();
  for (const item of items) {
    if (item.status === 'snoozed') counts.snoozed += 1;
    else if (item.status !== 'open') continue;
    else if (item.priority === 'urgent') counts.urgent += 1;
    else if (item.priority === 'review') counts.review += 1;
    else if (item.priority === 'failed') counts.failed += 1;
    else if (item.priority === 'digest') counts.digest += 1;
  }
  counts.actionable = counts.urgent + counts.review + counts.failed;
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

export function computeOnboardingHint(input: {
  coordinators: readonly BriefingCoordinator[];
  prefs: BriefingOwnerPrefs;
  topology: ReadonlyMap<string, SessionTopologyInfo>;
  attentionItems: readonly AttentionItem[];
  existingDeterministicByKey?: ReadonlyMap<string, BriefingItem>;
  nowMs: number;
  thresholdMs: number;
}): BriefingOnboardingHint {
  const coordSessionIds = new Set(
    input.coordinators.map((c) => c.coordinatorSessionId).filter((id): id is string => Boolean(id)),
  );
  const classified = classifyActionableAttentionItems({
    attentionItems: input.attentionItems,
    coordSessionIds,
    topology: input.topology,
  });
  const trackIds = new Set<string>();
  const sessionIds = new Set<string>();
  let oldestWaitingMs = 0;

  for (const entry of classified) {
    const existing = input.existingDeterministicByKey?.get(entry.dedupeKey);
    if (isAttentionSuppressedByExisting(existing, entry.attentionAt)) continue;
    sessionIds.add(entry.sessionId);
    trackIds.add(entry.trackKey);
    if (entry.atMs !== undefined) {
      const ageMs = Math.max(0, input.nowMs - entry.atMs);
      if (ageMs > oldestWaitingMs) oldestWaitingMs = ageMs;
    }
  }

  const waitingCount = trackIds.size;
  const waitingSessionCount = sessionIds.size;
  const dismissed = Boolean(input.prefs.hintDismissedAt);
  const hitOverdueBacklog =
    waitingCount >= briefingLimits.onboardingMinWaitingCount &&
    oldestWaitingMs >= input.thresholdMs;
  // Proactive Overview onboarding banners are intentionally disabled to avoid
  // interrupting users; Overview remains opt-in via Settings or CLI.
  const shouldShow = false;

  return {
    shouldShow,
    dismissed,
    ...(input.prefs.hintDismissedAt && { dismissedAt: input.prefs.hintDismissedAt }),
    waitingCount,
    waitingSessionCount,
    oldestWaitingMs,
    thresholdMs: input.thresholdMs,
    ...(hitOverdueBacklog ? { reason: 'attention_backlog_overdue' as const } : {}),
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

  await input.scheduler.rescheduleCoordinator(input.ownerId, saved.id);
  input.host.notifyWorkspaceChange();
  return saved;
}

export async function buildCoordinatorSummaries(input: {
  host: PierPluginServerHost;
  store: BriefingStoreLike;
  request: unknown;
  ownerId: string;
  coordinators: readonly BriefingCoordinator[];
  allOpenAndSnoozedItems: readonly BriefingItem[];
  topology: ReadonlyMap<string, SessionTopologyInfo>;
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
    const [digest, pendingBufferCount] = await Promise.all([
      input.store.getDigestState(input.ownerId, coord.id),
      input.store.countUnconsumedBuffer(input.ownerId, coord.id),
    ]);
    const scopedItems = input.allOpenAndSnoozedItems.filter((item) =>
      itemMatchesCoordinator(item, coord, input.topology),
    );
    const coordinatorSession = await buildCoordinatorSessionInfo(
      coord.coordinatorSessionId,
      input.visibleById,
      readFallback,
    );
    summaries.push({
      ...coord,
      digest: { ...digest, coordinatorId: coord.id, pendingBufferCount },
      counts: countBriefingItems(scopedItems),
      coordinatorSession,
    });
  }
  return summaries;
}

export async function buildBriefingStatusSnapshot(input: {
  host: PierPluginServerHost;
  store: BriefingStoreLike;
  request: unknown;
  ownerId: string;
  coordinatorId?: string;
  topology: ReadonlyMap<string, SessionTopologyInfo>;
  nowMs?: number;
  onboardingBacklogMs?: number;
  reconcileAttention?: (args: {
    attentionItems: readonly AttentionItem[];
    topology: ReadonlyMap<string, SessionTopologyInfo>;
    sessionsById: ReadonlyMap<string, Session>;
    nowIso: string;
  }) => Promise<number>;
}): Promise<BriefingStatusSnapshot> {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  await input.store.wakeSnoozedItems(input.ownerId, nowIso);

  const [coordinators, prefs, visible, attentionResult] = await Promise.all([
    input.store.listCoordinators(input.ownerId),
    input.store.getOwnerPrefs(input.ownerId),
    input.host.listSessionsForRequest(input.request),
    input.host.listAttention
      ? input.host
          .listAttention({ request: input.request })
          .then((items) => ({ ok: true as const, items }))
          .catch((err) => {
            input.host.log('warn', 'pier.briefing.status_attention_read_failed', {
              ownerId: input.ownerId,
              error: err instanceof Error ? err.message : String(err),
            });
            return { ok: false as const, items: [] as AttentionItem[] };
          })
      : Promise.resolve({ ok: false as const, items: [] as AttentionItem[] }),
  ]);
  const attentionItems = attentionResult.items;

  const principal = input.host.getRequestPrincipal(input.request);
  const visibleById = new Map<string, Session>(visible.sessions.map((s) => [s.id, s]));

  // Only reconcile when listAttention succeeded; never treat a read failure as an empty snapshot.
  if (prefs.overviewEnabled && attentionResult.ok && input.reconcileAttention) {
    await input.reconcileAttention({
      attentionItems,
      topology: input.topology,
      sessionsById: visibleById,
      nowIso,
    });
  }

  const [allOpenAndSnoozed, closedDeterministic] = await Promise.all([
    input.store.listItems({ ownerId: input.ownerId, statuses: ['open', 'snoozed'], limit: 200 }),
    prefs.overviewEnabled
      ? Promise.resolve([] as BriefingItem[])
      : input.store.listItems({
          ownerId: input.ownerId,
          source: 'deterministic',
          statuses: ['resolved', 'dismissed'],
          limit: 200,
        }),
  ]);

  const visibleItems =
    principal?.role === 'user'
      ? allOpenAndSnoozed.filter((item) => visibleById.has(item.sessionId))
      : allOpenAndSnoozed;

  const deterministicItems = visibleItems.filter((item) => item.source === 'deterministic');
  const deterministicCounts = countBriefingItems(deterministicItems);
  const totalCounts = countBriefingItems(visibleItems);

  const summaries = await buildCoordinatorSummaries({
    host: input.host,
    store: input.store,
    request: input.request,
    ownerId: input.ownerId,
    coordinators,
    allOpenAndSnoozedItems: visibleItems,
    topology: input.topology,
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

  const existingDeterministicByKey = new Map<string, BriefingItem>();
  for (const item of closedDeterministic) existingDeterministicByKey.set(item.dedupeKey, item);

  const onboardingHint = computeOnboardingHint({
    coordinators,
    prefs,
    topology: input.topology,
    attentionItems,
    existingDeterministicByKey,
    nowMs,
    thresholdMs: input.onboardingBacklogMs ?? briefingLimits.defaultOnboardingBacklogMs,
  });

  const visibleSessionIds = new Set(visible.sessions.filter((s) => !s.archived).map((s) => s.id));
  const availableGroups = deriveAvailableGroups(
    input.topology,
    principal?.role === 'user' ? visibleSessionIds : undefined,
  );

  const config = activeSummary
    ? coordinatorToBriefingConfig(activeSummary)
    : createDefaultBriefingConfig(input.ownerId, nowIso, { deterministicOnly: true });
  const digest = activeSummary
    ? activeSummary.digest
    : createDefaultDigestState(input.ownerId, nowIso);

  return {
    ownerId: input.ownerId,
    overviewEnabled: prefs.overviewEnabled,
    counts: input.coordinatorId && activeSummary ? activeSummary.counts : totalCounts,
    deterministicCounts,
    config,
    digest,
    ...(activeSummary?.coordinatorSession && {
      coordinatorSession: activeSummary.coordinatorSession,
    }),
    ...(activeSummary && { activeCoordinatorId: activeSummary.id }),
    ...(prefs.defaultCoordinatorId && { defaultCoordinatorId: prefs.defaultCoordinatorId }),
    coordinators: summaries,
    onboardingHint,
    availableGroups,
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
      host: input.host,
      ownerId: input.ownerId,
      data: { name: '全局总控', scope: { kind: 'all' }, enabled: true },
      assertSessionAccess: input.assertSessionAccess,
    });
  }
  const resolvedCwd = input.cwd?.trim() || homedir() || process.cwd();
  const introText =
    input.initialText?.trim() ||
    `${coord.defaultPrompt}\n\n你已被绑定为总控「${coord.name}」（id=${coord.id}）。请先简短确认就绪，后续我会通过增量整理或快捷批示向你下发任务。`;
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
  const updated = await input.store.saveCoordinator({
    ...coord,
    coordinatorSessionId: sessionId,
    updatedAt: new Date().toISOString(),
  });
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
