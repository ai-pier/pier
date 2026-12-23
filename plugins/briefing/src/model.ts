import { z } from 'zod';
import { getDefaultTimezone } from './cron-schedule.ts';

export const briefingPriorities = ['urgent', 'review', 'failed', 'digest'] as const;
export type BriefingPriority = (typeof briefingPriorities)[number];

export const briefingSources = ['deterministic', 'coordinator'] as const;
export type BriefingSource = (typeof briefingSources)[number];

export const briefingItemStatuses = ['open', 'snoozed', 'resolved', 'dismissed'] as const;
export type BriefingItemStatus = (typeof briefingItemStatuses)[number];

export const briefingDigestTriggers = [
  'debounce',
  'morning',
  'evening',
  'custom_cron',
  'manual',
] as const;
export type BriefingDigestTrigger = (typeof briefingDigestTriggers)[number];

export const briefingDigestStatuses = ['idle', 'running', 'ok', 'error'] as const;
export type BriefingDigestStatus = (typeof briefingDigestStatuses)[number];

export const briefingMemoryKeyPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const briefingTimePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export const briefingLimits = {
  excerptMaxBytes: 2048,
  titleMaxChars: 180,
  summaryMaxChars: 1200,
  optionMaxChars: 240,
  maxOptions: 6,
  recommendedActionMaxChars: 280,
  promptMaxChars: 8000,
  memoryTitleMaxChars: 120,
  memoryContentMaxChars: 4000,
  maxDebounceSeconds: 86_400,
  replyMaxChars: 8000,
  chatMaxChars: 8000,
  maxListLimit: 200,
  defaultDebounceSeconds: 300,
  defaultMorningTime: '09:30',
  defaultEveningTime: '21:30',
} as const;

export const DEFAULT_BRIEFING_PROMPT = [
  '你是用户的全局总控助理（Global Coordinator），负责整理多机与多主控会话的增量进展，最小化用户的认知与决策负担。',
  '工作原则（默认保守、绝不越权）：',
  '1. 先严格遵守「总控策略记忆」中的用户习惯与边界；未明确授权自动推进的事项，严禁擅自替用户执行高风险或破坏性操作。',
  '2. 将待处理事件与新增结论分类汇总为 4 档：',
  '   - urgent（待你拍板/缺输入/待审批）：用一句话交代背景，并提炼 2-3 个可直接点选的建议选项（如方案 A / 方案 B）。',
  '   - review（已完成待验收/下一步确认）：精炼列出交付摘要与下一步建议。',
  '   - failed（失败/疑似卡死）：提炼报错摘要与可行的恢复动作。',
  '   - digest（进展简报）：纯进度同步、无需用户动作，归入折叠简报区，不占用红点。',
  '3. 若策略记忆明确授权某类低风险例行事项可自动推进，执行后务必记录到「总控已代办审计」中并说明原因与目标会话。',
  '4. 整理完成后，请在回复末尾附上一个 ```json 代码块（键为 items 与 autoHandled），或直接调用 briefing_* MCP 工具落库。',
].join('\n');

export interface BriefingItem {
  id: string;
  ownerId: string;
  dedupeKey: string;
  sessionId: string;
  sessionTitle: string;
  groupId?: string;
  groupTitle?: string;
  source: BriefingSource;
  priority: BriefingPriority;
  reason: string;
  title: string;
  summary: string;
  suggestedOptions: string[];
  recommendedAction?: string;
  status: BriefingItemStatus;
  snoozedUntil?: string;
  resolvedAt?: string;
  resolvedBy?: string;
  lastRequestId?: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface BriefingWatermark {
  ownerId: string;
  sessionId: string;
  lastProcessedTurnId: string;
  lastEventAt: string;
  updatedAt: string;
}

export interface BriefingBufferEntry {
  id: string;
  ownerId: string;
  sessionId: string;
  sessionTitle: string;
  groupId?: string;
  groupTitle?: string;
  turnId: string;
  excerpt: string;
  eventAt: string;
  consumedAt?: string;
  createdAt: string;
}

export interface BriefingMemoryEntry {
  id: string;
  ownerId: string;
  key: string;
  title: string;
  content: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface BriefingAuditRecord {
  id: string;
  ownerId: string;
  sessionId?: string;
  sessionTitle?: string;
  action: string;
  summary: string;
  requestId?: string;
  createdAt: string;
}

export interface BriefingConfig {
  ownerId: string;
  coordinatorSessionId?: string;
  deterministicOnly: boolean;
  debounceSeconds: number;
  morningEnabled: boolean;
  morningTime: string;
  eveningEnabled: boolean;
  eveningTime: string;
  customCron?: string;
  timezone: string;
  notifyDigestEnabled: boolean;
  defaultPrompt: string;
  updatedAt: string;
}

export interface BriefingDigestState {
  ownerId: string;
  status: BriefingDigestStatus;
  lastRunAt?: string;
  lastSuccessAt?: string;
  lastTrigger?: BriefingDigestTrigger;
  lastError?: string;
  lastErrorCode?: string;
  consecutiveFailures: number;
  pendingBufferCount: number;
  nextScheduledAt?: string;
  updatedAt: string;
}

export interface BriefingCounts {
  urgent: number;
  review: number;
  failed: number;
  digest: number;
  snoozed: number;
  actionable: number;
}

export interface BriefingStatusSnapshot {
  ownerId: string;
  counts: BriefingCounts;
  config: BriefingConfig;
  digest: BriefingDigestState;
  coordinatorSession?: {
    id: string;
    title: string;
    agent: string;
    activityState: string;
    available: boolean;
  };
  defaultPromptTemplate: string;
}

export function createDefaultBriefingConfig(ownerId: string, nowIso: string): BriefingConfig {
  return {
    ownerId,
    deterministicOnly: false,
    debounceSeconds: briefingLimits.defaultDebounceSeconds,
    morningEnabled: false,
    morningTime: briefingLimits.defaultMorningTime,
    eveningEnabled: false,
    eveningTime: briefingLimits.defaultEveningTime,
    timezone: getDefaultTimezone(),
    notifyDigestEnabled: false,
    defaultPrompt: DEFAULT_BRIEFING_PROMPT,
    updatedAt: nowIso,
  };
}

export function createDefaultDigestState(ownerId: string, nowIso: string): BriefingDigestState {
  return {
    ownerId,
    status: 'idle',
    consecutiveFailures: 0,
    pendingBufferCount: 0,
    updatedAt: nowIso,
  };
}

export function isActionablePriority(priority: BriefingPriority): boolean {
  return priority === 'urgent' || priority === 'review' || priority === 'failed';
}

export function truncateUtf8(input: string, maxBytes: number): string {
  const normalized = input.replace(/\r\n/g, '\n').trim();
  if (!normalized) return '';
  const buf = Buffer.from(normalized, 'utf8');
  if (buf.byteLength <= maxBytes) return normalized;
  let end = maxBytes;
  // Walk back past UTF-8 continuation bytes (10xxxxxx) to avoid splitting a code point.
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString('utf8').trimEnd() + '…';
}

export const briefingConfigPatchSchema = z.strictObject({
  coordinatorSessionId: z.string().trim().max(256).nullable().optional(),
  deterministicOnly: z.boolean().optional(),
  debounceSeconds: z.number().int().min(0).max(briefingLimits.maxDebounceSeconds).optional(),
  morningEnabled: z.boolean().optional(),
  morningTime: z.string().regex(briefingTimePattern, 'Expected HH:MM (24-hour)').optional(),
  eveningEnabled: z.boolean().optional(),
  eveningTime: z.string().regex(briefingTimePattern, 'Expected HH:MM (24-hour)').optional(),
  customCron: z.string().trim().max(120).nullable().optional(),
  timezone: z.string().trim().min(1).max(64).optional(),
  notifyDigestEnabled: z.boolean().optional(),
  defaultPrompt: z.string().min(1).max(briefingLimits.promptMaxChars).optional(),
  resetPrompt: z.boolean().optional(),
});
export type BriefingConfigPatch = z.infer<typeof briefingConfigPatchSchema>;

export const briefingReplySchema = z.strictObject({
  text: z.string().trim().min(1).max(briefingLimits.replyMaxChars),
  requestId: z.string().trim().min(1).max(128).optional(),
});

export const briefingResolveSchema = z.strictObject({
  note: z.string().trim().max(500).optional(),
});

export const briefingSnoozeSchema = z
  .strictObject({
    minutes: z.number().int().min(1).max(43_200).optional(),
    until: z.string().datetime().optional(),
  })
  .refine((v) => v.minutes !== undefined || v.until !== undefined, {
    message: 'Either minutes or until must be provided',
  });

export const briefingDigestTriggerSchema = z.strictObject({
  force: z.boolean().optional(),
});

export const briefingChatSchema = z.strictObject({
  text: z.string().trim().min(1).max(briefingLimits.chatMaxChars),
  requestId: z.string().trim().min(1).max(128).optional(),
});

export const briefingCoordinatorCreateSchema = z.strictObject({
  agent: z.string().trim().min(1).max(64),
  cwd: z.string().trim().min(1).max(1024),
  deviceId: z.string().trim().min(1).max(128).optional(),
  initialText: z.string().trim().max(2000).optional(),
});

export const briefingMemoryUpsertSchema = z.strictObject({
  title: z.string().trim().min(1).max(briefingLimits.memoryTitleMaxChars),
  content: z.string().trim().min(1).max(briefingLimits.memoryContentMaxChars),
  updatedBy: z.string().trim().min(1).max(64).optional(),
});

export const briefingUpsertItemSchema = z.strictObject({
  dedupeKey: z.string().trim().min(1).max(256),
  sessionId: z.string().trim().min(1).max(256),
  sessionTitle: z.string().trim().max(briefingLimits.titleMaxChars).optional(),
  groupId: z.string().trim().max(256).optional(),
  groupTitle: z.string().trim().max(briefingLimits.titleMaxChars).optional(),
  priority: z.enum(briefingPriorities),
  reason: z.string().trim().min(1).max(80).default('coordinator_digest'),
  title: z.string().trim().min(1).max(briefingLimits.titleMaxChars),
  summary: z.string().trim().min(1).max(briefingLimits.summaryMaxChars),
  suggestedOptions: z
    .array(z.string().trim().min(1).max(briefingLimits.optionMaxChars))
    .max(briefingLimits.maxOptions)
    .optional(),
  recommendedAction: z.string().trim().max(briefingLimits.recommendedActionMaxChars).optional(),
});

export const briefingAuditCreateSchema = z.strictObject({
  sessionId: z.string().trim().max(256).optional(),
  sessionTitle: z.string().trim().max(briefingLimits.titleMaxChars).optional(),
  action: z.string().trim().min(1).max(120),
  summary: z.string().trim().min(1).max(briefingLimits.summaryMaxChars),
  requestId: z.string().trim().max(128).optional(),
});

export const coordinatorDigestPayloadSchema = z.object({
  items: z
    .array(
      z.object({
        dedupeKey: z.string().trim().min(1).max(256).optional(),
        sessionId: z.string().trim().min(1).max(256),
        priority: z.enum(briefingPriorities),
        reason: z.string().trim().max(80).optional(),
        title: z.string().trim().min(1).max(briefingLimits.titleMaxChars),
        summary: z.string().trim().min(1).max(briefingLimits.summaryMaxChars),
        suggestedOptions: z
          .array(z.string().trim().min(1).max(briefingLimits.optionMaxChars))
          .max(briefingLimits.maxOptions)
          .optional(),
        recommendedAction: z
          .string()
          .trim()
          .max(briefingLimits.recommendedActionMaxChars)
          .optional(),
      }),
    )
    .optional(),
  autoHandled: z
    .array(
      z.object({
        sessionId: z.string().trim().max(256).optional(),
        action: z.string().trim().min(1).max(120),
        summary: z.string().trim().min(1).max(briefingLimits.summaryMaxChars),
        requestId: z.string().trim().max(128).optional(),
      }),
    )
    .optional(),
});
export type CoordinatorDigestPayload = z.infer<typeof coordinatorDigestPayloadSchema>;
