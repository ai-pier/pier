import { z } from 'zod';
import { PierError, type Receipt } from '@ai-pier/core';
import type { CaptainInboxItem, CaptainInboxState } from './model.ts';
import { captainIdPattern, captainInboxStateSchema } from './schemas.ts';

export const CAPTAIN_INBOX_BATCH_MAX_ITEMS = 50;
export const DEFAULT_INBOX_LIST_STATES: readonly CaptainInboxState[] = [
  'open',
  'delegated',
  'snoozed',
];
export const RESOLVABLE_INBOX_STATES = new Set<CaptainInboxState>(['open', 'delegated', 'snoozed']);
export const REOPENABLE_INBOX_STATES = new Set<CaptainInboxState>(['delegated', 'snoozed']);

export function assertMutableInboxItem(
  item: CaptainInboxItem,
  expectedVersion: number | undefined,
  allowedStates: ReadonlySet<CaptainInboxState>,
  actionLabel: string,
): number {
  const version = expectedVersion ?? item.version;
  if (expectedVersion !== undefined && expectedVersion !== item.version) {
    throw new PierError('version_conflict', '该收件箱条目版本已变更，请先重新查询。', 409);
  }
  if (!allowedStates.has(item.state)) {
    throw new PierError(
      'invalid_inbox_state',
      `当前状态 ${item.state} 不支持${actionLabel}。`,
      409,
    );
  }
  if (item.replyRequestId) {
    throw new PierError(
      'version_conflict',
      `该条目正在向原主控投递回复，禁止${actionLabel}。`,
      409,
    );
  }
  return version;
}

const iso8601TimestampSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine(
    (value) =>
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
      Number.isFinite(Date.parse(value)),
    { message: 'until 必须是合法的 ISO-8601 时间戳。' },
  );

export const captainInboxListGovernanceInputSchema = z.strictObject({
  itemId: z.string().min(1).max(128).optional(),
  matterId: z.string().min(1).max(128).optional(),
  state: captainInboxStateSchema.optional(),
  states: z.array(captainInboxStateSchema).min(1).max(8).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

export const captainInboxGetInputSchema = z.strictObject({
  itemId: z.string().min(1).max(128),
});

const resolveDismissSchema = z.strictObject({
  action: z.literal('dismiss'),
  itemId: z.string().min(1).max(128),
  expectedVersion: z.number().int().min(1).optional(),
  reason: z.string().trim().min(1).max(500).optional(),
});

const resolveArchiveProgressSchema = z.strictObject({
  action: z.literal('archive_progress'),
  itemId: z.string().min(1).max(128),
  expectedVersion: z.number().int().min(1).optional(),
  reason: z.string().trim().min(1).max(500).optional(),
  learnScope: z.enum(['none', 'matter', 'category']).default('none'),
  note: z.string().trim().min(1).max(500).optional(),
});

const resolveReplySchema = z.strictObject({
  action: z.literal('reply'),
  itemId: z.string().min(1).max(128),
  expectedVersion: z.number().int().min(1).optional(),
  replyText: z.string().trim().min(1).max(16_000),
  authorizationBasis: z.string().trim().min(1).max(500),
  requestId: z.string().uuid().optional(),
});

const resolveReopenSchema = z.strictObject({
  action: z.literal('reopen'),
  itemId: z.string().min(1).max(128),
  expectedVersion: z.number().int().min(1).optional(),
  note: z.string().trim().min(1).max(500).optional(),
  question: z.string().trim().min(1).max(400).optional(),
});

const resolveSnoozeSchema = z.strictObject({
  action: z.literal('snooze'),
  itemId: z.string().min(1).max(128),
  expectedVersion: z.number().int().min(1).optional(),
  durationMinutes: z.number().int().min(1).max(10_080).optional(),
  until: iso8601TimestampSchema.optional(),
  reason: z.string().trim().min(1).max(500).optional(),
});

export const captainInboxResolveGovernanceInputSchema = z
  .discriminatedUnion('action', [
    resolveDismissSchema,
    resolveArchiveProgressSchema,
    resolveReplySchema,
    resolveReopenSchema,
    resolveSnoozeSchema,
  ])
  .superRefine((data, ctx) => {
    if (
      data.action === 'snooze' &&
      data.durationMinutes !== undefined &&
      data.until !== undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'durationMinutes 与 until 不能同时提供。',
        path: ['until'],
      });
    }
  });

const batchBaseShape = {
  action: z.enum(['dismiss', 'archive_progress']),
  itemIds: z.array(z.string().min(1).max(128)).min(1).max(CAPTAIN_INBOX_BATCH_MAX_ITEMS).optional(),
  matterId: z.string().min(1).max(128).optional(),
  states: z.array(captainInboxStateSchema).min(1).max(8).optional(),
  reason: z.string().trim().min(1).max(500).optional(),
  learnScope: z.enum(['none', 'matter', 'category']).default('none'),
  note: z.string().trim().min(1).max(500).optional(),
};

export const captainInboxBatchMcpInputSchema = z
  .strictObject(batchBaseShape)
  .refine((data) => Boolean(data.itemIds?.length || data.matterId), {
    message: '必须提供 itemIds 或 matterId 至少其一。',
  });

export const captainInboxBatchHttpBodySchema = z
  .strictObject({
    ...batchBaseShape,
    captainId: z.string().regex(captainIdPattern).optional(),
  })
  .refine((data) => Boolean(data.itemIds?.length || data.matterId), {
    message: '必须提供 itemIds 或 matterId 至少其一。',
  });

const handoffBodyBaseSchema = z.strictObject({
  target: z.enum(['parent', 'matter']),
  targetMatterId: z.string().min(1).max(128).optional(),
  expectedVersion: z.number().int().min(1).optional(),
  note: z.string().trim().min(1).max(2000).optional(),
  requestId: z.string().uuid().optional(),
});

function validateHandoffTarget(
  data: { target: 'parent' | 'matter'; targetMatterId?: string },
  ctx: z.RefinementCtx,
): void {
  if (data.target === 'matter' && !data.targetMatterId?.trim()) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'target 为 matter 时必须提供 targetMatterId。',
      path: ['targetMatterId'],
    });
  }
  if (data.target === 'parent' && data.targetMatterId !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'target 为 parent 时不应提供 targetMatterId。',
      path: ['targetMatterId'],
    });
  }
}

export const captainInboxHandoffHttpBodySchema =
  handoffBodyBaseSchema.superRefine(validateHandoffTarget);

export const captainInboxHandoffMcpInputSchema = handoffBodyBaseSchema
  .extend({
    itemId: z.string().min(1).max(128),
  })
  .superRefine(validateHandoffTarget);

export const reopenInboxBodySchema = z.strictObject({
  expectedVersion: z.number().int().min(1).optional(),
  note: z.string().trim().min(1).max(500).optional(),
  question: z.string().trim().min(1).max(400).optional(),
});

export type CaptainInboxListGovernanceInput = z.infer<typeof captainInboxListGovernanceInputSchema>;
export type CaptainInboxGetInput = z.infer<typeof captainInboxGetInputSchema>;
export type CaptainInboxResolveGovernanceInput = z.infer<
  typeof captainInboxResolveGovernanceInputSchema
>;
export type CaptainInboxBatchMcpInput = z.infer<typeof captainInboxBatchMcpInputSchema>;
export type CaptainInboxBatchHttpBody = z.infer<typeof captainInboxBatchHttpBodySchema>;
export type CaptainInboxHandoffHttpBody = z.infer<typeof captainInboxHandoffHttpBodySchema>;
export type CaptainInboxHandoffMcpInput = z.infer<typeof captainInboxHandoffMcpInputSchema>;
export type ReopenInboxBody = z.infer<typeof reopenInboxBodySchema>;

export interface CaptainInboxBatchProcessedEntry {
  itemId: string;
  matterId: string;
  version: number;
  state: CaptainInboxState;
  closeReason?: string;
  policyId?: string;
}

export interface CaptainInboxBatchSkippedEntry {
  itemId: string;
  matterId?: string;
  state?: CaptainInboxState;
  reason: 'reply_in_progress' | 'invalid_inbox_state' | 'matter_mismatch';
}

export interface CaptainInboxBatchFailedEntry {
  itemId: string;
  matterId?: string;
  code: string;
  message: string;
}

export interface CaptainInboxBatchResult {
  ok: boolean;
  action: 'dismiss' | 'archive_progress';
  processed: CaptainInboxBatchProcessedEntry[];
  skipped: CaptainInboxBatchSkippedEntry[];
  failed: CaptainInboxBatchFailedEntry[];
}

export interface CaptainInboxHandoffResult {
  ok: true;
  action: 'handoff';
  item: CaptainInboxItem;
  targetMatterId: string;
  targetMatterTitle: string;
  targetSessionId: string;
  receipt: Receipt;
  requestId: string;
}
