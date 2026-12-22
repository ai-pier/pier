import { randomUUID } from 'node:crypto';
import {
  isPierTurnTerminal,
  PierError,
  sanitizeNativeGroupName,
  type Agent,
  type PierEvent,
  type PierMcpAccess,
  type Receipt,
  type ReplySettings,
  type Session,
  type SessionList,
} from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import type { ColdStartLocale } from './cold-start.ts';
import { buildHabitLearningPrompt, type HabitSampleSession } from './habit-learning-prompt.ts';
import { compareMatterTimestamps, matterLimits, type Matter } from './model.ts';
import type { MattersStoreLike } from './store-types.ts';

export { buildHabitLearningPrompt, type HabitSampleSession } from './habit-learning-prompt.ts';

export const DEFAULT_HABIT_HISTORY_SESSIONS = 12;
export const MAX_HABIT_HISTORY_SESSIONS = 25;
export const HABIT_LEARNING_TAG = 'habit-learning';
export const DEFAULT_STALE_STARTING_MS = 5 * 60_000;
export const DEFAULT_UNKNOWN_GRACE_MS = 2 * 60_000;
export const DEFAULT_MISSING_SESSION_GRACE_MS = 5 * 60_000;

export interface LearnMatterHabitsInput {
  agent?: Agent;
  model?: string;
  effort?: string;
  provider?: string;
  permissionMode?: string;
  cwd?: string;
  deviceId?: string;
  maxHistorySessions?: number;
  locale?: ColdStartLocale;
  requestId?: string;
}

export interface LearnMatterHabitsResult {
  matterId: string;
  status: 'started' | 'already_running' | 'no_history';
  coordinatorSessionId?: string;
  existingCoordinatorSessionId?: string;
  sampledSessionCount: number;
  sampledSessionIds: string[];
  receipt?: Receipt;
  message?: string;
}

export function clampHabitHistorySessions(raw?: number): number {
  if (raw === undefined) return DEFAULT_HABIT_HISTORY_SESSIONS;
  if (!Number.isInteger(raw) || raw < 1 || raw > MAX_HABIT_HISTORY_SESSIONS) {
    throw new PierError(
      'invalid_request',
      `历史会话采样上限必须是 1 到 ${MAX_HABIT_HISTORY_SESSIONS} 的整数。`,
      400,
    );
  }
  return raw;
}

function isLiveActiveSession(session: Session | undefined): boolean {
  if (!session) return false;
  const state = session.activity?.state;
  if (state === 'running' || state === 'waiting-approval' || state === 'waiting-input') {
    return true;
  }
  return Boolean(session.activity?.waiting?.length);
}

function terminalStatusOf(session: Session | undefined): 'completed' | 'failed' | undefined {
  if (!session || session.activity?.waiting?.length) return undefined;
  const state = session.activity?.state;
  if (state === 'idle') return 'completed';
  if (state === 'failed' || state === 'interrupted') return 'failed';
  return undefined;
}

function isWithinWindow(timestampIso: string, nowIso: string, windowMs: number): boolean {
  const thenMs = Date.parse(timestampIso);
  const nowMs = Date.parse(nowIso);
  if (Number.isNaN(thenMs) || Number.isNaN(nowMs)) return false;
  return nowMs - thenMs < windowMs;
}

function parseRemoteDeviceId(sessionId: string | undefined): string | undefined {
  if (!sessionId || !sessionId.startsWith('device.')) return undefined;
  const secondDot = sessionId.indexOf('.', 7);
  return secondDot > 7 ? sessionId.slice(7, secondDot) : undefined;
}

function isMissingSessionSafelyReconcilable(params: {
  sessionId?: string;
  updatedAt: string;
  nowIso: string;
  missingSessionGraceMs: number;
  fullCatalog: SessionList;
}): boolean {
  const { sessionId, updatedAt, nowIso, missingSessionGraceMs, fullCatalog } = params;
  if (isWithinWindow(updatedAt, nowIso, missingSessionGraceMs)) return false;
  if (fullCatalog.catalog?.refreshState === 'stale') return false;
  if (fullCatalog.issues.some((issue) => (issue.severity ?? 'error') === 'error')) return false;
  const remoteDeviceId = parseRemoteDeviceId(sessionId);
  if (remoteDeviceId) {
    const deviceOnline = fullCatalog.sessions.some(
      (s) => s.device?.id === remoteDeviceId && s.device.online === true,
    );
    if (!deviceOnline) return false;
  }
  return true;
}

/**
 * Lightweight event-driven convergence so a habit-learning run settles immediately
 * when its native session finishes or fails, without waiting for the next trigger.
 */
export async function reconcileHabitLearningOnEvent(
  store: MattersStoreLike,
  event: PierEvent,
  now: () => Date = () => new Date(),
): Promise<boolean> {
  if (!event.sessionId) return false;
  let nextStatus: 'completed' | 'failed' | undefined;
  if (isPierTurnTerminal(event.type)) {
    nextStatus = event.type === 'turn.completed' ? 'completed' : 'failed';
  } else if (event.type === 'session.activity' && event.activity) {
    if (event.activity.waiting?.length) return false;
    if (event.activity.state === 'idle') nextStatus = 'completed';
    else if (event.activity.state === 'failed' || event.activity.state === 'interrupted') {
      nextStatus = 'failed';
    }
  }
  if (!nextStatus) return false;
  const record = await store.findHabitLearningBySessionId(event.sessionId);
  if (!record || record.status !== 'running') return false;
  return store.settleHabitLearning(
    record.matterId,
    record.operationId,
    nextStatus,
    now().toISOString(),
    nextStatus === 'failed' ? `event_${event.type}` : undefined,
    'running',
  );
}

function pickMostFrequentString(values: readonly string[]): string | undefined {
  const counts = new Map<string, number>();
  let best: string | undefined;
  let bestCount = 0;
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed) continue;
    const next = (counts.get(trimmed) ?? 0) + 1;
    counts.set(trimmed, next);
    if (next > bestCount) {
      best = trimmed;
      bestCount = next;
    }
  }
  return best;
}

export async function triggerMatterHabitLearning(params: {
  host: PierPluginServerHost;
  store: MattersStoreLike;
  resolvePierMcp: (
    mode: PierMcpAccess | undefined,
    agent: Agent,
    deviceId?: string,
  ) => Promise<PierMcpAccess | undefined>;
  req: unknown;
  matter: Matter;
  input?: LearnMatterHabitsInput;
  visibleSessions?: readonly Session[];
  staleStartingMs?: number;
  unknownGraceMs?: number;
  missingSessionGraceMs?: number;
  now?: () => Date;
}): Promise<LearnMatterHabitsResult> {
  const {
    host,
    store,
    req,
    matter,
    input = {},
    staleStartingMs = DEFAULT_STALE_STARTING_MS,
    unknownGraceMs = DEFAULT_UNKNOWN_GRACE_MS,
    missingSessionGraceMs = DEFAULT_MISSING_SESSION_GRACE_MS,
    now = () => new Date(),
  } = params;
  const maxSessions = clampHabitHistorySessions(input.maxHistorySessions);
  const nowIso = now().toISOString();

  const [visibleCatalogSessions, fullCatalog, matterBindings, persistedState] = await Promise.all([
    params.visibleSessions
      ? Promise.resolve(params.visibleSessions)
      : host.listSessionsForRequest(req).then((c) => c.sessions),
    host.listSessions(),
    store.listBindings(matter.id),
    store.getHabitLearningState(matter.id),
  ]);

  const visibleById = new Map(visibleCatalogSessions.map((s) => [s.id, s]));
  const liveById = new Map(fullCatalog.sessions.map((s) => [s.id, s]));

  // 1a. Reconcile any stale 'starting' record before attempting takeover.
  if (
    persistedState?.status === 'starting' &&
    !isWithinWindow(persistedState.startedAt, nowIso, staleStartingMs)
  ) {
    const op = await host.readOperation(persistedState.operationId);
    // If the original creation operation is STILL in flight ('submitted'), NEVER take over or re-create.
    if (op?.state === 'submitted') {
      return {
        matterId: matter.id,
        status: 'already_running',
        ...(op.sessionId && { existingCoordinatorSessionId: op.sessionId }),
        sampledSessionCount: 0,
        sampledSessionIds: [],
        message:
          input.locale === 'en'
            ? 'A previous habit-learning coordinator creation is still in flight.'
            : '先前的历史习惯学习主控仍在创建中，已阻止重复触发。',
      };
    }

    const recoveredSessionId =
      op?.state === 'completed' && op.receipt?.sessionId ? op.receipt.sessionId : undefined;
    const recentBinding = recoveredSessionId
      ? undefined
      : matterBindings.find(
          (b) =>
            b.role === 'coordinator' &&
            b.workState === 'active' &&
            b.tags?.includes(HABIT_LEARNING_TAG) &&
            compareMatterTimestamps(b.joinedAt, persistedState.startedAt) >= 0,
        );
    const recoveredId = recoveredSessionId ?? recentBinding?.sessionId;
    if (recoveredId) {
      const promoted = await store.markHabitLearningRunning(
        matter.id,
        persistedState.operationId,
        recoveredId,
        nowIso,
      );
      if (!promoted) {
        const latest = await store.getHabitLearningState(matter.id);
        if (latest && (latest.status === 'starting' || latest.status === 'running')) {
          return {
            matterId: matter.id,
            status: 'already_running',
            ...(latest.sessionId && { existingCoordinatorSessionId: latest.sessionId }),
            sampledSessionCount: 0,
            sampledSessionIds: [],
            message:
              input.locale === 'en'
                ? 'A habit-learning coordinator is already starting or running for this matter.'
                : '该事项已存在启动或运行中的习惯学习主控，已跳过重复创建。',
          };
        }
      } else {
        const liveRecovered = liveById.get(recoveredId);
        if (!liveRecovered || isLiveActiveSession(liveRecovered)) {
          return {
            matterId: matter.id,
            status: 'already_running',
            existingCoordinatorSessionId: recoveredId,
            sampledSessionCount: 0,
            sampledSessionIds: [],
            message:
              input.locale === 'en'
                ? 'A previously started habit-learning coordinator was recovered and is still active.'
                : '已恢复先前发起的历史习惯学习主控会话，当前仍处于活跃状态。',
          };
        }
        const settledStatus = liveRecovered.activity?.state === 'idle' ? 'completed' : 'failed';
        await store.settleHabitLearning(
          matter.id,
          persistedState.operationId,
          settledStatus,
          nowIso,
          undefined,
          'running',
        );
      }
    }
  }

  // 1b. Reconcile any persisted 'running' habit-learning record against live session activity.
  if (persistedState?.status === 'running') {
    const live = persistedState.sessionId ? liveById.get(persistedState.sessionId) : undefined;
    if (live) {
      const stillActive =
        isLiveActiveSession(live) ||
        (live.activity?.state === 'unknown' &&
          isWithinWindow(persistedState.updatedAt, nowIso, unknownGraceMs));
      if (stillActive) {
        return {
          matterId: matter.id,
          status: 'already_running',
          ...(persistedState.sessionId && {
            existingCoordinatorSessionId: persistedState.sessionId,
          }),
          sampledSessionCount: 0,
          sampledSessionIds: [],
          message:
            input.locale === 'en'
              ? 'A habit-learning coordinator is already running for this matter.'
              : '该事项已存在正在运行的历史习惯学习主控会话，已跳过重复创建。',
        };
      }
      const settledStatus = live.activity?.state === 'idle' ? 'completed' : 'failed';
      await store.settleHabitLearning(
        matter.id,
        persistedState.operationId,
        settledStatus,
        nowIso,
        settledStatus === 'failed' ? `session_${live.activity?.state ?? 'unknown'}` : undefined,
        'running',
      );
    } else {
      const canSettleMissing = isMissingSessionSafelyReconcilable({
        sessionId: persistedState.sessionId,
        updatedAt: persistedState.updatedAt,
        nowIso,
        missingSessionGraceMs,
        fullCatalog,
      });
      if (!canSettleMissing) {
        return {
          matterId: matter.id,
          status: 'already_running',
          ...(persistedState.sessionId && {
            existingCoordinatorSessionId: persistedState.sessionId,
          }),
          sampledSessionCount: 0,
          sampledSessionIds: [],
          message:
            input.locale === 'en'
              ? 'A habit-learning coordinator is already recorded and awaiting live session visibility.'
              : '该事项已记录习惯学习主控会话，正在等待目录或远端设备同步，已跳过重复创建。',
        };
      }
      await store.settleHabitLearning(
        matter.id,
        persistedState.operationId,
        'failed',
        nowIso,
        'session_missing',
        'running',
      );
    }
  }

  // 2. Also avoid stacking on top of any other currently running coordinator in this matter.
  const liveCoordinator = matterBindings.find((binding) => {
    if (binding.role !== 'coordinator' || binding.workState === 'archived') return false;
    if (binding.handedOverTo) return false;
    return isLiveActiveSession(liveById.get(binding.sessionId));
  });
  if (liveCoordinator) {
    return {
      matterId: matter.id,
      status: 'already_running',
      existingCoordinatorSessionId: liveCoordinator.sessionId,
      sampledSessionCount: 0,
      sampledSessionIds: [],
      message:
        input.locale === 'en'
          ? 'This matter already has an active running coordinator session.'
          : '该事项已存在正在运行的主控会话，已跳过重复创建。',
    };
  }

  // 3. Collect bounded historical member sessions before claiming the lock.
  const samples: HabitSampleSession[] = matterBindings
    .filter((b) => b.role === 'member' && b.workState !== 'archived')
    .map((b) => {
      const live = visibleById.get(b.sessionId);
      if (!live) return undefined;
      return {
        sessionId: live.id,
        title: sanitizeNativeGroupName(live.customTitle || live.title || live.id, 160) || live.id,
        cwd: live.cwd,
        updatedAt: live.updatedAt,
        agent: live.agent,
        ...(live.device?.id && { deviceId: live.device.id }),
      };
    })
    .filter((item): item is HabitSampleSession => item !== undefined)
    .sort(
      (a, b) =>
        compareMatterTimestamps(b.updatedAt, a.updatedAt) || a.sessionId.localeCompare(b.sessionId),
    )
    .slice(0, maxSessions);

  if (samples.length === 0) {
    return {
      matterId: matter.id,
      status: 'no_history',
      sampledSessionCount: 0,
      sampledSessionIds: [],
      message:
        input.locale === 'en'
          ? 'No visible historical member sessions were found in this matter.'
          : '该事项下暂无可供学习的可见历史成员会话。',
    };
  }

  const cwd = input.cwd?.trim() || pickMostFrequentString(samples.map((s) => s.cwd));
  if (!cwd) {
    throw new PierError('invalid_request', '无法确定习惯学习主控的工作目录，请显式传入 cwd。', 400);
  }

  let targetAgent = input.agent?.trim();
  if (!targetAgent) {
    targetAgent =
      pickMostFrequentString(samples.map((s) => s.agent)) ?? host.listRuntimeRoots()[0]?.agent;
  }
  if (!targetAgent) {
    throw new PierError('invalid_request', '无法推断习惯学习主控的运行时，请显式传入 agent。', 400);
  }

  const uniqueSampleDevices = new Set(samples.map((s) => s.deviceId ?? ''));
  const inferredDeviceId =
    !input.deviceId &&
    uniqueSampleDevices.size === 1 &&
    samples[0]?.deviceId &&
    samples[0].agent === targetAgent
      ? samples[0].deviceId
      : undefined;
  const deviceId = input.deviceId?.trim() || inferredDeviceId;

  // Never implicitly inherit `xhigh`; only pass settings explicitly requested by caller.
  const settings: ReplySettings = {
    ...(input.provider?.trim() && { provider: input.provider.trim() }),
    ...(input.model?.trim() && { model: input.model.trim() }),
    ...(input.effort?.trim() && { effort: input.effort.trim() }),
    ...(input.permissionMode?.trim() && { permissionMode: input.permissionMode.trim() }),
  };

  // Execution-layer security boundary (P1-4): require read-only Pier MCP (`'read'`).
  // Fail closed when target runtime lacks Pier MCP so downstream `createRemoteSession`
  // can NEVER fall back to `'read-write'`, and a habit learner is never launched without `session_read`.
  const capabilities = await host.creationCapabilities(targetAgent, deviceId);
  if (!capabilities.pierMcp) {
    throw new PierError(
      'pier_mcp_unavailable',
      '目标运行时不支持只读 Pier MCP，无法启动历史习惯学习主控。',
      409,
    );
  }

  // 4. Atomic persistent claim prevents concurrent duplicate launches across requests/pods.
  const operationId = input.requestId ?? randomUUID();
  const claim = await store.claimHabitLearning(matter.id, {
    operationId,
    nowIso,
    staleStartingMs,
  });
  if (!claim.acquired) {
    return {
      matterId: matter.id,
      status: 'already_running',
      ...(claim.existing.sessionId && { existingCoordinatorSessionId: claim.existing.sessionId }),
      sampledSessionCount: 0,
      sampledSessionIds: [],
      message:
        input.locale === 'en'
          ? 'A habit-learning coordinator is already starting or running for this matter.'
          : '该事项正在启动或运行历史习惯学习主控，已阻止并发重复创建。',
    };
  }

  let markedRunning = false;
  let claimLost = false;
  try {
    const prompt = buildHabitLearningPrompt({ matter, samples, locale: input.locale });

    const receipt = await host.createSession({
      agent: targetAgent,
      cwd,
      ...(deviceId && { deviceId }),
      text: prompt,
      requestId: operationId,
      request: req,
      pierMcp: 'read',
      ...(Object.keys(settings).length > 0 && { settings }),
      pluginData: {
        matters: {
          matterId: matter.id,
          role: 'coordinator',
          contextMode: 'collaborate',
        },
      },
    });

    const createdSessionId = receipt.sessionId;
    const settledNow = now().toISOString();
    if (!createdSessionId) {
      await store.settleHabitLearning(
        matter.id,
        operationId,
        'failed',
        settledNow,
        'missing_session_id',
        'starting',
      );
      throw new PierError('delivery_unknown', '主控会话创建回执缺少 sessionId。', 502);
    }

    const marked = await store.markHabitLearningRunning(
      matter.id,
      operationId,
      createdSessionId,
      settledNow,
    );
    if (!marked) {
      // Ownership claim was taken over or already promoted/settled concurrently:
      // NEVER overwrite bindings, NEVER touch the persisted record in catch, and NEVER fake success.
      claimLost = true;
      throw new PierError(
        'habit_learning_claim_lost',
        '习惯学习主控占位已被其他请求接管或状态已变更，请核对最新运行状态。',
        409,
      );
    }
    markedRunning = true;

    const existingBinding = await store.getBinding(createdSessionId);
    if (!existingBinding) {
      await store.assignSession(matter.id, {
        sessionId: createdSessionId,
        role: 'coordinator',
        contextMode: 'collaborate',
      });
    }
    const summaryText =
      input.locale === 'en'
        ? `Habit learning coordinator (${samples.length} sessions, read-only)`
        : `历史习惯学习主控（只读采样 ${samples.length} 条会话）`;
    await store.updateSessionIndex(createdSessionId, {
      summary: summaryText.slice(0, matterLimits.sessionSummaryChars),
      tags: [HABIT_LEARNING_TAG],
      workState: 'active',
      indexedBy: 'habit-learning',
      indexedSessionUpdatedAt: settledNow,
    });

    // Close the race window where a fast terminal event arrived before `markHabitLearningRunning` committed.
    const postCatalog = await host.listSessions();
    const postLive = postCatalog.sessions.find((s) => s.id === createdSessionId);
    const earlyTerminal = terminalStatusOf(postLive);
    if (earlyTerminal) {
      await store.settleHabitLearning(
        matter.id,
        operationId,
        earlyTerminal,
        now().toISOString(),
        earlyTerminal === 'failed' ? `session_${postLive?.activity?.state ?? 'failed'}` : undefined,
        'running',
      );
    }

    return {
      matterId: matter.id,
      status: 'started',
      coordinatorSessionId: createdSessionId,
      sampledSessionCount: samples.length,
      sampledSessionIds: samples.map((s) => s.sessionId),
      receipt,
    };
  } catch (error) {
    if (!claimLost && !markedRunning) {
      const message = error instanceof Error ? error.message : String(error);
      await store.settleHabitLearning(
        matter.id,
        operationId,
        'failed',
        now().toISOString(),
        message,
        'starting',
      );
    }
    throw error;
  }
}
