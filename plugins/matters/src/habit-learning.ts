import { randomUUID } from 'node:crypto';
import {
  PierError,
  type Agent,
  type PierMcpAccess,
  type Receipt,
  type ReplySettings,
  type Session,
} from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import type { ColdStartLocale } from './cold-start.ts';
import { compareMatterTimestamps, matterLimits, type Matter } from './model.ts';
import type { MattersStoreLike } from './store-types.ts';

export const DEFAULT_HABIT_HISTORY_SESSIONS = 12;
export const MAX_HABIT_HISTORY_SESSIONS = 25;
export const HABIT_LEARNING_TAG = 'habit-learning';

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

export interface HabitSampleSession {
  sessionId: string;
  title: string;
  cwd: string;
  updatedAt: string;
  agent: Agent;
  deviceId?: string;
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

function isLiveActiveState(state?: string): boolean {
  return state === 'running' || state === 'waiting-approval' || state === 'waiting-input';
}

export function buildHabitLearningPrompt(params: {
  matter: Pick<Matter, 'id' | 'title' | 'summary'>;
  samples: readonly HabitSampleSession[];
  locale?: ColdStartLocale;
}): string {
  const { matter, samples, locale = 'zh' } = params;
  const rows = samples.map(
    (s, idx) =>
      `${idx + 1}. sessionId=\`${s.sessionId}\` | title=${s.title.replace(/\s+/g, ' ').slice(0, 120)} | cwd=\`${s.cwd}\` | updatedAt=${s.updatedAt}`,
  );

  if (locale === 'en') {
    return [
      `You are the habit-learning coordinator for matter "${matter.title}" (id: ${matter.id}).`,
      matter.summary ? `Matter summary: ${matter.summary}` : undefined,
      '',
      `Recent member sessions in this matter (${samples.length} sampled, newest first):`,
      ...rows,
      '',
      'Please execute the following workflow carefully without modifying repository files:',
      "1. Use read-only `session_read` to inspect the sampled sessions one by one (skim/truncate large logs; never dump verbose raw transcripts). Extract the user's coding/writing style, frequently used directories and command conventions, review/communication preferences, and recurring constraints.",
      '2. Persist structured shared memories into this matter via `matter_memory_upsert` using concise keys such as `user_habits`, `workspace_conventions`, and `active_context`. Every distilled item MUST cite concrete `sessionId` evidence.',
      '3. Finish by outputting a clear, concise "Learned Habits Checklist" grouped by category so the user can quickly confirm, refine, or correct any item.',
    ]
      .filter((line): line is string => line !== undefined)
      .join('\n');
  }

  return [
    `你是事项「${matter.title}」（id: ${matter.id}）的历史习惯学习主控会话。`,
    matter.summary ? `事项说明：${matter.summary}` : undefined,
    '',
    `以下为该事项下最近有界采样的 ${samples.length} 条历史成员会话（按最近活跃倒序）：`,
    ...rows,
    '',
    '请严格按以下步骤执行（仅做只读学习与记忆沉淀，不改动业务仓库代码）：',
    '1. 使用只读 `session_read` 逐条浏览上述历史会话（按需截断浏览，切勿倾倒大段日志），提炼用户的代码/写作风格、常用目录与命令习惯、评审/沟通偏好以及高频硬约束。',
    '2. 通过 `matter_memory_upsert` 将提炼结果沉淀为结构化共享记忆（建议使用 `user_habits`、`workspace_conventions`、`active_context` 等键），每条结论务必注明对应的来源 `sessionId` 证据。',
    '3. 最后输出一份精炼可读的「已学到的习惯清单」，按类别列出要点，方便用户快速确认或纠正。',
  ]
    .filter((line): line is string => line !== undefined)
    .join('\n');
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
}): Promise<LearnMatterHabitsResult> {
  const { host, store, resolvePierMcp, req, matter, input = {} } = params;
  const maxSessions = clampHabitHistorySessions(input.maxHistorySessions);
  const catalogSessions =
    params.visibleSessions ?? (await host.listSessionsForRequest(req)).sessions;
  const sessionsById = new Map(catalogSessions.map((s) => [s.id, s]));

  const matterBindings = await store.listBindings(matter.id);

  // Re-entrancy guard: avoid stacking duplicate coordinators / habit learners.
  const activeCoordinator = matterBindings.find((binding) => {
    if (binding.role !== 'coordinator' || binding.workState === 'archived') return false;
    if (binding.handedOverTo) return false;
    const live = sessionsById.get(binding.sessionId);
    if (live && isLiveActiveState(live.activity?.state)) return true;
    if (binding.tags?.includes(HABIT_LEARNING_TAG) && binding.workState === 'active') return true;
    return false;
  });
  if (activeCoordinator) {
    return {
      matterId: matter.id,
      status: 'already_running',
      existingCoordinatorSessionId: activeCoordinator.sessionId,
      sampledSessionCount: 0,
      sampledSessionIds: [],
      message:
        input.locale === 'en'
          ? 'This matter already has an active coordinator or habit-learning session.'
          : '该事项已存在运行中的主控或习惯学习会话，已跳过重复创建。',
    };
  }

  const samples: HabitSampleSession[] = matterBindings
    .filter((b) => b.role === 'member' && b.workState !== 'archived')
    .map((b) => {
      const live = sessionsById.get(b.sessionId);
      if (!live) return undefined;
      return {
        sessionId: live.id,
        title: (live.customTitle || live.title || live.id).slice(0, 160),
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

  const effectivePierMcp = await resolvePierMcp(undefined, targetAgent, deviceId);
  const prompt = buildHabitLearningPrompt({ matter, samples, locale: input.locale });
  const requestId = input.requestId ?? randomUUID();

  const receipt = await host.createSession({
    agent: targetAgent,
    cwd,
    ...(deviceId && { deviceId }),
    text: prompt,
    requestId,
    request: req,
    ...(effectivePierMcp && { pierMcp: effectivePierMcp }),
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
  if (createdSessionId) {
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
        ? `Habit learning coordinator (${samples.length} sessions)`
        : `历史习惯学习主控（采样 ${samples.length} 条会话）`;
    await store.updateSessionIndex(createdSessionId, {
      summary: summaryText.slice(0, matterLimits.sessionSummaryChars),
      tags: [HABIT_LEARNING_TAG],
      workState: 'active',
      indexedBy: 'habit-learning',
      indexedSessionUpdatedAt: new Date().toISOString(),
    });
  }

  return {
    matterId: matter.id,
    status: 'started',
    ...(createdSessionId && { coordinatorSessionId: createdSessionId }),
    sampledSessionCount: samples.length,
    sampledSessionIds: samples.map((s) => s.sessionId),
    receipt,
  };
}
