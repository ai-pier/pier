import { z } from 'zod';
import type {
  SessionHealthSnapshot,
  SessionSuccessionReason,
  SessionSuccessionTargetOverride,
  SessionSuccessionVerificationReceipt,
} from '@ai-pier/core/plugin';

export const successionProposalStatuses = [
  'reminded',
  'snoozed',
  'skipped',
  'executing',
  'completed',
  'failed',
  'cancelled',
] as const;

export type SuccessionProposalStatus = (typeof successionProposalStatuses)[number];

export interface SuccessionThresholds {
  /** 200k-class context window (<= 250k) */
  context200kNoticeTokens: number;
  context200kRetireTokens: number;
  /** Medium-class context window (250k - 450k, e.g. Codex 272k-400k) */
  contextMediumNoticeTokens: number;
  contextMediumRetireTokens: number;
  /** Large-class context window (>= 450k, e.g. 512k-1M) */
  contextLargeNoticeTokens: number;
  contextLargeRetireTokens: number;
  /** Compaction counts & post-compaction floor */
  compaction200kNoticeCount: number;
  compaction200kRetireCount: number;
  compactionLargeNoticeCount: number;
  compactionLargeRetireCount: number;
  postCompactFloorNoticeTokens: number;
  postCompactFloorRetireTokens: number;
  /** Native transcript disk size in bytes */
  diskJsonlNoticeBytes: number;
  diskJsonlRetireBytes: number;
  diskSqliteNoticeBytes: number;
  diskSqliteRetireBytes: number;
  /** Lifecycle depth */
  humanTurnsNotice: number;
  humanTurnsRetire: number;
  callCountNotice: number;
  callCountRetire: number;
}

export interface SuccessionPolicy {
  autoEnabled: boolean;
  graceMinutes: number;
  quietWindowMinutes: number;
  distillBeforeCutover: boolean;
  distillTimeoutMs: number;
  snoozeDefaultMinutes: number;
  exemptGroupIds: string[];
  thresholds: SuccessionThresholds;
  updatedAt: string;
}

export const DEFAULT_SUCCESSION_THRESHOLDS: Readonly<SuccessionThresholds> = {
  context200kNoticeTokens: 90_000,
  context200kRetireTokens: 140_000,
  contextMediumNoticeTokens: 130_000,
  contextMediumRetireTokens: 190_000,
  contextLargeNoticeTokens: 200_000,
  contextLargeRetireTokens: 320_000,
  compaction200kNoticeCount: 2,
  compaction200kRetireCount: 3,
  compactionLargeNoticeCount: 2,
  compactionLargeRetireCount: 4,
  postCompactFloorNoticeTokens: 40_000,
  postCompactFloorRetireTokens: 55_000,
  diskJsonlNoticeBytes: 15 * 1024 * 1024,
  diskJsonlRetireBytes: 50 * 1024 * 1024,
  diskSqliteNoticeBytes: 30 * 1024 * 1024,
  diskSqliteRetireBytes: 80 * 1024 * 1024,
  humanTurnsNotice: 50,
  humanTurnsRetire: 100,
  callCountNotice: 250,
  callCountRetire: 600,
};

export function defaultSuccessionPolicy(nowIso = new Date().toISOString()): SuccessionPolicy {
  return {
    autoEnabled: true,
    graceMinutes: 30,
    quietWindowMinutes: 5,
    distillBeforeCutover: true,
    distillTimeoutMs: 60_000,
    snoozeDefaultMinutes: 240,
    exemptGroupIds: [],
    thresholds: { ...DEFAULT_SUCCESSION_THRESHOLDS },
    updatedAt: nowIso,
  };
}

export interface SuccessionProposal {
  id: string;
  sessionId: string;
  groupId: string;
  groupTitle: string;
  ownerId?: string;
  status: SuccessionProposalStatus;
  reason: SessionSuccessionReason;
  triggeredReasons: string[];
  healthSnapshot?: SessionHealthSnapshot;
  remindedAt: string;
  autoExecuteAt: string;
  snoozedUntil?: string;
  executionRequestId: string;
  toSessionId?: string;
  distilled?: boolean;
  transferredWorkCount?: number;
  reboundDirectoryCount?: number;
  verificationReceipt?: SessionSuccessionVerificationReceipt;
  errorCode?: string;
  errorMessage?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export const thresholdsPatchSchema = z.strictObject({
  context200kNoticeTokens: z.number().int().min(10_000).max(500_000).optional(),
  context200kRetireTokens: z.number().int().min(20_000).max(500_000).optional(),
  contextMediumNoticeTokens: z.number().int().min(10_000).max(1_000_000).optional(),
  contextMediumRetireTokens: z.number().int().min(20_000).max(1_000_000).optional(),
  contextLargeNoticeTokens: z.number().int().min(20_000).max(2_000_000).optional(),
  contextLargeRetireTokens: z.number().int().min(40_000).max(2_000_000).optional(),
  compaction200kNoticeCount: z.number().int().min(1).max(20).optional(),
  compaction200kRetireCount: z.number().int().min(1).max(30).optional(),
  compactionLargeNoticeCount: z.number().int().min(1).max(20).optional(),
  compactionLargeRetireCount: z.number().int().min(1).max(30).optional(),
  postCompactFloorNoticeTokens: z.number().int().min(5_000).max(500_000).optional(),
  postCompactFloorRetireTokens: z.number().int().min(10_000).max(500_000).optional(),
  diskJsonlNoticeBytes: z
    .number()
    .int()
    .min(1024 * 1024)
    .max(2 * 1024 * 1024 * 1024)
    .optional(),
  diskJsonlRetireBytes: z
    .number()
    .int()
    .min(1024 * 1024)
    .max(2 * 1024 * 1024 * 1024)
    .optional(),
  diskSqliteNoticeBytes: z
    .number()
    .int()
    .min(1024 * 1024)
    .max(2 * 1024 * 1024 * 1024)
    .optional(),
  diskSqliteRetireBytes: z
    .number()
    .int()
    .min(1024 * 1024)
    .max(2 * 1024 * 1024 * 1024)
    .optional(),
  humanTurnsNotice: z.number().int().min(5).max(10_000).optional(),
  humanTurnsRetire: z.number().int().min(10).max(10_000).optional(),
  callCountNotice: z.number().int().min(10).max(50_000).optional(),
  callCountRetire: z.number().int().min(20).max(50_000).optional(),
});

export const policyPatchSchema = z.strictObject({
  autoEnabled: z.boolean().optional(),
  graceMinutes: z.number().int().min(1).max(1440).optional(),
  quietWindowMinutes: z.number().int().min(0).max(120).optional(),
  distillBeforeCutover: z.boolean().optional(),
  distillTimeoutMs: z.number().int().min(5_000).max(60_000).optional(),
  snoozeDefaultMinutes: z.number().int().min(5).max(10_080).optional(),
  exemptGroupIds: z.array(z.string().trim().min(1).max(200)).max(500).optional(),
  thresholds: thresholdsPatchSchema.optional(),
});

export type SuccessionPolicyPatch = z.infer<typeof policyPatchSchema>;

export const snoozeRequestSchema = z.strictObject({
  minutes: z.number().int().min(5).max(10_080).optional(),
});

export const triggerSuccessionSchema = z.strictObject({
  groupId: z.string().trim().min(1).max(200).optional(),
  note: z.string().max(2000).optional(),
  distillBeforeCutover: z.boolean().optional(),
  targetOverride: z
    .strictObject({
      agent: z.string().trim().min(1).max(64).optional(),
      cwd: z.string().trim().min(1).max(1024).optional(),
      deviceId: z.string().trim().min(1).max(200).optional(),
      provider: z.string().trim().min(1).max(128).optional(),
      model: z.string().trim().min(1).max(200).optional(),
      effort: z.string().trim().min(1).max(64).optional(),
      permissionMode: z.string().trim().min(1).max(64).optional(),
    })
    .optional(),
});

export interface TriggerSuccessionInput {
  groupId?: string;
  note?: string;
  distillBeforeCutover?: boolean;
  targetOverride?: SessionSuccessionTargetOverride;
}

export interface SuccessionPluginOptions {
  /** Optional periodic evaluation interval in ms (default 60_000; 0 disables periodic sweep). */
  sweepIntervalMs?: number;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
}
