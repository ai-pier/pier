import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { PierError, type Receipt, type Session } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import { BriefingScheduleError, parseCronExpression, validateTimezone } from './cron-schedule.ts';
import {
  coordinatorToBriefingConfig,
  createDefaultBriefingCoordinator,
  DEFAULT_BRIEFING_PROMPT,
  GLOBAL_COORDINATOR_ID,
  normalizeCoordinatorScope,
  type BriefingConfig,
  type BriefingCoordinator,
  type BriefingCoordinatorCreateInput,
  type BriefingCoordinatorPatch,
  type BriefingCoordinatorSessionInfo,
} from './model.ts';
import type { BriefingScheduler } from './scheduler.ts';
import { normalizeUuidRequestId } from './service-items.ts';
import type { BriefingStoreLike } from './store-schema.ts';
import type { TriageQueueRunner } from './triage-queue.ts';

export async function buildCoordinatorSessionInfo(
  sessionId: string | undefined,
  visibleById: ReadonlyMap<string, Session>,
  readSession?: (sessionId: string) => Promise<Session | undefined>,
): Promise<BriefingCoordinatorSessionInfo | undefined> {
  if (!sessionId) return undefined;
  let found = visibleById.get(sessionId);
  if (!found && readSession) {
    found = await readSession(sessionId).catch((err) => {
      console.warn(
        `[pier.briefing] Coordinator session lookup failed for session=${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return undefined;
    });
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
    ...(patch.scope !== undefined && {
      scope: normalizeCoordinatorScope(patch.scope),
      scopeCorrupted: undefined,
    }),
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

  const rebound = saved.scopeCorrupted
    ? 0
    : await input.store.rebindUnassignedTriageQueue(input.ownerId, saved.id, nowIso, saved.scope);
  if (rebound > 0 && saved.coordinatorSessionId) {
    await input.triageQueue.scheduleCoordinator(input.ownerId, saved.id);
  }
  await input.scheduler.rescheduleCoordinator(input.ownerId, saved.id);
  input.host.notifyWorkspaceChange();
  return saved;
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
  if (!updated.scopeCorrupted) {
    await input.store.rebindUnassignedTriageQueue(input.ownerId, updated.id, nowIso, updated.scope);
    await input.triageQueue.scheduleCoordinator(input.ownerId, updated.id);
  }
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
