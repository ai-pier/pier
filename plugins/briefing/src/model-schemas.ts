import { z } from 'zod';
import { briefingCoordinatorScopeSchema } from './coordinator-scope.ts';

export const briefingBuckets = ['action_needed', 'review', 'filtered', 'auto_handled'] as const;
export type BriefingBucket = (typeof briefingBuckets)[number];

export const briefingTriageStatuses = [
  'pending',
  'queued',
  'triaging',
  'triaged',
  'failed',
] as const;
export type BriefingTriageStatus = (typeof briefingTriageStatuses)[number];

export const briefingPriorities = ['urgent', 'review', 'failed', 'digest'] as const;
export type BriefingPriority = (typeof briefingPriorities)[number];

export const briefingSources = ['lead_inbox', 'coordinator', 'deterministic'] as const;
export type BriefingSource = (typeof briefingSources)[number];

export const briefingItemStatuses = ['open', 'snoozed', 'resolved', 'dismissed'] as const;
export type BriefingItemStatus = (typeof briefingItemStatuses)[number];

export const briefingQueueItemStatuses = [
  'queued',
  'processing',
  'done',
  'skipped',
  'failed',
] as const;
export type BriefingQueueItemStatus = (typeof briefingQueueItemStatuses)[number];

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
  rawTextMaxBytes: 8192,
  titleMaxChars: 180,
  summaryMaxChars: 1200,
  triageReasonMaxChars: 400,
  optionMaxChars: 240,
  maxOptions: 6,
  recommendedActionMaxChars: 280,
  promptMaxChars: 8000,
  coordinatorNameMaxChars: 80,
  memoryTitleMaxChars: 120,
  memoryContentMaxChars: 4000,
  maxDebounceSeconds: 86_400,
  defaultDebounceSeconds: 10,
  minMaxWaitSeconds: 5,
  maxMaxWaitSeconds: 600,
  defaultMaxWaitSeconds: 30,
  minBatchSize: 1,
  maxBatchSize: 30,
  defaultMaxBatchSize: 10,
  maxTriageAttempts: 3,
  replyMaxChars: 8000,
  chatMaxChars: 8000,
  maxListLimit: 200,
  defaultMorningTime: '09:30',
  defaultEveningTime: '21:30',
  onboardingMinWaitingCount: 2,
  defaultOnboardingBacklogMs: 30 * 60_000,
} as const;

const coordinatorSharedFields = {
  name: z.string().trim().min(1).max(briefingLimits.coordinatorNameMaxChars).optional(),
  enabled: z.boolean().optional(),
  scope: briefingCoordinatorScopeSchema.optional(),
  coordinatorSessionId: z.string().trim().max(256).nullable().optional(),
  deterministicOnly: z.boolean().optional(),
  debounceSeconds: z.number().int().min(0).max(briefingLimits.maxDebounceSeconds).optional(),
  debounceSec: z.number().int().min(0).max(briefingLimits.maxDebounceSeconds).optional(),
  maxWaitSeconds: z
    .number()
    .int()
    .min(briefingLimits.minMaxWaitSeconds)
    .max(briefingLimits.maxMaxWaitSeconds)
    .optional(),
  maxBatchSize: z
    .number()
    .int()
    .min(briefingLimits.minBatchSize)
    .max(briefingLimits.maxBatchSize)
    .optional(),
  allowAutoReply: z.boolean().optional(),
  morningEnabled: z.boolean().optional(),
  morningTime: z.string().regex(briefingTimePattern, 'Expected HH:MM (24-hour)').optional(),
  eveningEnabled: z.boolean().optional(),
  eveningTime: z.string().regex(briefingTimePattern, 'Expected HH:MM (24-hour)').optional(),
  customCron: z.string().trim().max(120).nullable().optional(),
  timezone: z.string().trim().min(1).max(64).optional(),
  notifyDigestEnabled: z.boolean().optional(),
  notifyEnabled: z.boolean().optional(),
  defaultPrompt: z.string().min(1).max(briefingLimits.promptMaxChars).optional(),
  resetPrompt: z.boolean().optional(),
  setAsDefault: z.boolean().optional(),
};

export const briefingCoordinatorInstanceCreateSchema = z.strictObject(coordinatorSharedFields);
export type BriefingCoordinatorCreateInput = z.infer<
  typeof briefingCoordinatorInstanceCreateSchema
>;

export const briefingCoordinatorInstancePatchSchema = z.strictObject(coordinatorSharedFields);
export type BriefingCoordinatorPatch = z.infer<typeof briefingCoordinatorInstancePatchSchema>;

export const briefingConfigPatchSchema = z.strictObject({
  coordinatorId: z.string().trim().min(1).max(128).optional(),
  coordinatorSessionId: z.string().trim().max(256).nullable().optional(),
  deterministicOnly: z.boolean().optional(),
  debounceSeconds: z.number().int().min(0).max(briefingLimits.maxDebounceSeconds).optional(),
  maxWaitSeconds: z
    .number()
    .int()
    .min(briefingLimits.minMaxWaitSeconds)
    .max(briefingLimits.maxMaxWaitSeconds)
    .optional(),
  maxBatchSize: z
    .number()
    .int()
    .min(briefingLimits.minBatchSize)
    .max(briefingLimits.maxBatchSize)
    .optional(),
  allowAutoReply: z.boolean().optional(),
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

export const briefingVisibilitySchema = z.strictObject({ enabled: z.boolean() });
export const briefingReplySchema = z.strictObject({
  text: z.string().trim().min(1).max(briefingLimits.replyMaxChars),
  requestId: z.string().trim().min(1).max(128).optional(),
});
export const briefingResolveSchema = z.strictObject({
  note: z.string().trim().max(500).optional(),
});
export const briefingBucketPatchSchema = z.strictObject({
  bucket: z.enum(briefingBuckets),
  reason: z.string().trim().max(briefingLimits.triageReasonMaxChars).optional(),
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
  coordinatorId: z.string().trim().min(1).max(128).optional(),
  force: z.boolean().optional(),
});
export const briefingChatSchema = z.strictObject({
  coordinatorId: z.string().trim().min(1).max(128).optional(),
  text: z.string().trim().min(1).max(briefingLimits.chatMaxChars),
  requestId: z.string().trim().min(1).max(128).optional(),
});
export const briefingCoordinatorCreateSchema = z.strictObject({
  coordinatorId: z.string().trim().min(1).max(128).optional(),
  agent: z.string().trim().min(1).max(64),
  cwd: z.string().trim().min(1).max(1024).optional(),
  deviceId: z.string().trim().min(1).max(128).optional(),
  initialText: z.string().trim().max(2000).optional(),
});
export const briefingMemoryUpsertSchema = z.strictObject({
  coordinatorId: z.string().trim().min(1).max(128).optional(),
  title: z.string().trim().min(1).max(briefingLimits.memoryTitleMaxChars),
  content: z.string().trim().min(1).max(briefingLimits.memoryContentMaxChars),
  updatedBy: z.string().trim().min(1).max(64).optional(),
  createOnly: z.boolean().optional(),
});
export const briefingMemoryCreateSchema = z.strictObject({
  coordinatorId: z.string().trim().min(1).max(128).optional(),
  key: z.string().trim().min(1).max(64).optional(),
  title: z.string().trim().min(1).max(briefingLimits.memoryTitleMaxChars),
  content: z.string().trim().min(1).max(briefingLimits.memoryContentMaxChars),
  updatedBy: z.string().trim().min(1).max(64).optional(),
  createOnly: z.boolean().optional(),
});
export const briefingUpsertItemSchema = z.strictObject({
  coordinatorId: z.string().trim().min(1).max(128).optional(),
  dedupeKey: z.string().trim().min(1).max(256),
  sessionId: z.string().trim().min(1).max(256),
  sessionTitle: z.string().trim().max(briefingLimits.titleMaxChars).optional(),
  groupId: z.string().trim().max(256).optional(),
  groupTitle: z.string().trim().max(briefingLimits.titleMaxChars).optional(),
  bucket: z.enum(briefingBuckets).optional(),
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
  coordinatorId: z.string().trim().min(1).max(128).optional(),
  sessionId: z.string().trim().max(256).optional(),
  sessionTitle: z.string().trim().max(briefingLimits.titleMaxChars).optional(),
  action: z.string().trim().min(1).max(120),
  summary: z.string().trim().max(briefingLimits.summaryMaxChars),
  requestId: z.string().trim().max(128).optional(),
});

export const triageDecisionSchema = z.strictObject({
  messageId: z.string().trim().min(1).max(128),
  bucket: z.enum(briefingBuckets),
  title: z.string().trim().min(1).max(briefingLimits.titleMaxChars).optional(),
  summary: z.string().trim().min(1).max(briefingLimits.summaryMaxChars).optional(),
  reason: z.string().trim().max(briefingLimits.triageReasonMaxChars).optional(),
  suggestedOptions: z
    .array(z.string().trim().min(1).max(briefingLimits.optionMaxChars))
    .max(briefingLimits.maxOptions)
    .optional(),
});
export type TriageDecision = z.infer<typeof triageDecisionSchema>;

export const triageBatchPayloadSchema = z.strictObject({
  coordinatorId: z.string().trim().min(1).max(128).optional(),
  batchId: z.string().trim().min(1).max(128).optional(),
  decisions: z.array(triageDecisionSchema).min(1).max(50),
  autoHandled: z
    .array(
      z.strictObject({
        messageId: z.string().trim().max(128).optional(),
        sessionId: z.string().trim().max(256).optional(),
        action: z.string().trim().min(1).max(120),
        summary: z.string().trim().min(1).max(briefingLimits.summaryMaxChars),
        requestId: z.string().trim().max(128).optional(),
      }),
    )
    .optional(),
});
export type TriageBatchPayload = z.infer<typeof triageBatchPayloadSchema>;

export const triageFlushRequestSchema = z.strictObject({
  coordinatorId: z.string().trim().min(1).max(256).optional(),
});

export const markReviewDoneRequestSchema = z.strictObject({
  coordinatorId: z.string().trim().min(1).max(256).optional(),
});
