import { z } from 'zod';
import type {
  SessionHealthSnapshot,
  SessionSuccessionDistillStatus,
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

export const successionProfileModes = ['auto', 'remind_only', 'disabled'] as const;
export type SuccessionProfileMode = (typeof successionProfileModes)[number];

export const successionCalibrationStatuses = ['verified', 'experimental'] as const;
export type SuccessionCalibrationStatus = (typeof successionCalibrationStatuses)[number];

export const successionGroupPresets = [
  'coding',
  'lightweight_daily',
  'remind_only',
  'disabled',
] as const;
export type SuccessionGroupPreset = (typeof successionGroupPresets)[number];

export interface SuccessionCoordinatorSummary {
  sessionId: string;
  agent?: string;
  model?: string;
  calibrationStatus?: SuccessionCalibrationStatus;
  effectiveMode?: SuccessionProfileMode;
}

export interface SuccessionGroupSummary extends Partial<SuccessionCoordinatorSummary> {
  groupId: string;
  groupTitle: string;
  active: boolean;
  /** Multiple authorized coordinators. Single coordinators use the top-level fields. */
  coordinators?: SuccessionCoordinatorSummary[];
  effectivePreset?: SuccessionGroupPreset;
}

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
  /** Runtime-agnostic conversation volume (characters) */
  totalCharsNotice?: number;
  totalCharsRetire?: number;
  /** Cross-topic / multi-scope breadth */
  distinctScopesNotice?: number;
  distinctScopesRetire?: number;
}

export interface SuccessionGroupOverride {
  preset: SuccessionGroupPreset;
  /** Local-timezone logical day boundary hour (0..23, default 4). */
  dailyRolloverHour?: number;
  /** Minimum idle quiet window (minutes, 1..720, default 30) before auto daily rollover. */
  dailyIdleMinutes?: number;
  /** Minimum human turns to qualify for daily rollover (default 15). */
  dailyMinTurns?: number;
  /** Minimum distinct scopes/topics to qualify for daily rollover (default 5). */
  dailyMinDistinctScopes?: number;
  /** Minimum total conversation chars to qualify for daily rollover (default 150_000). */
  dailyMinTotalChars?: number;
  /** Maximum session age in days paired with dailyMinTurnsForMaxAge (default 3). */
  dailyMaxAgeDays?: number;
  /** Minimum human turns required when dailyMaxAgeDays is reached (default 5). */
  dailyMinTurnsForMaxAge?: number;
  thresholds?: Partial<SuccessionThresholds>;
}

export interface SuccessionStrategyProfile {
  id: string;
  label: string;
  agent?: string;
  modelPattern?: string;
  mode: SuccessionProfileMode;
  calibrationStatus: SuccessionCalibrationStatus;
  thresholds?: Partial<SuccessionThresholds>;
  graceMinutes?: number;
  quietWindowMinutes?: number;
  distillBeforeCutover?: boolean;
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
  profiles: SuccessionStrategyProfile[];
  groupOverrides: Record<string, SuccessionGroupOverride>;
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

export const DEFAULT_LIGHTWEIGHT_DAILY_CONFIG = {
  dailyRolloverHour: 4,
  dailyIdleMinutes: 30,
  dailyMinTurns: 15,
  dailyMinDistinctScopes: 5,
  dailyMinTotalChars: 150_000,
  dailyMaxAgeDays: 3,
  dailyMinTurnsForMaxAge: 5,
} as const;

export const DEFAULT_LIGHTWEIGHT_DAILY_THRESHOLDS: Readonly<Partial<SuccessionThresholds>> = {
  humanTurnsNotice: 35,
  humanTurnsRetire: 60,
  totalCharsNotice: 250_000,
  totalCharsRetire: 450_000,
  distinctScopesNotice: 6,
  distinctScopesRetire: 10,
};

export const DEFAULT_SUCCESSION_PROFILES: readonly SuccessionStrategyProfile[] = [
  {
    id: 'agy-neon',
    label: 'Agy CLI × Neon',
    agent: 'agy',
    modelPattern: '*neon*',
    mode: 'auto',
    calibrationStatus: 'verified',
    graceMinutes: 30,
    quietWindowMinutes: 5,
    distillBeforeCutover: true,
  },
  {
    id: 'agy-app-neon',
    label: 'Agy App × Neon',
    agent: 'agy-app',
    modelPattern: '*neon*',
    mode: 'auto',
    calibrationStatus: 'verified',
    graceMinutes: 30,
    quietWindowMinutes: 5,
    distillBeforeCutover: true,
  },
  {
    id: 'codex-default',
    label: 'Codex（参考阈值）',
    agent: 'codex',
    mode: 'remind_only',
    calibrationStatus: 'experimental',
  },
  {
    id: 'claude-default',
    label: 'Claude Code（参考阈值）',
    agent: 'claude',
    mode: 'remind_only',
    calibrationStatus: 'experimental',
  },
  {
    id: 'relay-default',
    label: 'Relay（参考阈值）',
    agent: 'relay',
    mode: 'remind_only',
    calibrationStatus: 'experimental',
  },
  {
    id: 'default',
    label: '默认兜底（未实测运行时/模型）',
    mode: 'remind_only',
    calibrationStatus: 'experimental',
  },
];

export function cloneDefaultProfiles(): SuccessionStrategyProfile[] {
  return DEFAULT_SUCCESSION_PROFILES.map((p) => ({
    ...p,
    ...(p.thresholds && { thresholds: { ...p.thresholds } }),
  }));
}

const FORBIDDEN_GROUP_OVERRIDE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export const MAX_GROUP_OVERRIDES = 500;

export function isGroupOverrideKey(id: string): boolean {
  return Boolean(id) && !FORBIDDEN_GROUP_OVERRIDE_KEYS.has(id);
}

export function cloneGroupOverrides(
  overrides?: Readonly<Record<string, SuccessionGroupOverride>>,
): Record<string, SuccessionGroupOverride> {
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) return {};
  const result: Record<string, SuccessionGroupOverride> = {};
  for (const [rawKey, value] of Object.entries(overrides)) {
    const key = rawKey.trim();
    if (!isGroupOverrideKey(key) || !value || typeof value !== 'object') {
      continue;
    }
    if (!successionGroupPresets.includes(value.preset)) continue;
    result[key] = {
      ...value,
      ...(value.thresholds && { thresholds: { ...value.thresholds } }),
    };
  }
  return result;
}

export function defaultSuccessionPolicy(nowIso = new Date().toISOString()): SuccessionPolicy {
  return {
    autoEnabled: true,
    graceMinutes: 30,
    quietWindowMinutes: 5,
    distillBeforeCutover: true,
    distillTimeoutMs: 300_000,
    snoozeDefaultMinutes: 240,
    exemptGroupIds: [],
    thresholds: { ...DEFAULT_SUCCESSION_THRESHOLDS },
    profiles: cloneDefaultProfiles(),
    groupOverrides: {},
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
  profileId?: string;
  profileMode?: SuccessionProfileMode;
  calibrationStatus?: SuccessionCalibrationStatus;
  triggeredReasons: string[];
  healthSnapshot?: SessionHealthSnapshot;
  remindedAt: string;
  /** Null when the matched profile is `remind_only` (never auto-executes unattended). */
  autoExecuteAt: string | null;
  snoozedUntil?: string;
  executionRequestId: string;
  toSessionId?: string;
  distilled?: boolean;
  distillStatus?: SessionSuccessionDistillStatus;
  degradedReason?: string;
  fallbackSummaryUsed?: boolean;
  transferredWorkCount?: number;
  reboundDirectoryCount?: number;
  verificationReceipt?: SessionSuccessionVerificationReceipt;
  errorCode?: string;
  errorMessage?: string;
  failureCount?: number;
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
  totalCharsNotice: z.number().int().min(10_000).max(50_000_000).optional(),
  totalCharsRetire: z.number().int().min(20_000).max(50_000_000).optional(),
  distinctScopesNotice: z.number().int().min(2).max(500).optional(),
  distinctScopesRetire: z.number().int().min(2).max(500).optional(),
});

export const groupOverrideSchema = z.strictObject({
  preset: z.enum(successionGroupPresets),
  dailyRolloverHour: z.number().int().min(0).max(23).optional(),
  dailyIdleMinutes: z.number().int().min(1).max(720).optional(),
  dailyMinTurns: z.number().int().min(1).max(1_000).optional(),
  dailyMinDistinctScopes: z.number().int().min(1).max(500).optional(),
  dailyMinTotalChars: z.number().int().min(1_000).max(50_000_000).optional(),
  dailyMaxAgeDays: z.number().int().min(1).max(90).optional(),
  dailyMinTurnsForMaxAge: z.number().int().min(1).max(500).optional(),
  thresholds: thresholdsPatchSchema.optional(),
});

export const strategyProfileSchema = z.strictObject({
  id: z.string().trim().min(1).max(80),
  label: z.string().trim().min(1).max(120),
  agent: z.string().trim().min(1).max(64).optional(),
  modelPattern: z.string().trim().min(1).max(120).optional(),
  mode: z.enum(successionProfileModes),
  calibrationStatus: z.enum(successionCalibrationStatuses),
  thresholds: thresholdsPatchSchema.optional(),
  graceMinutes: z.number().int().min(1).max(1440).optional(),
  quietWindowMinutes: z.number().int().min(0).max(120).optional(),
  distillBeforeCutover: z.boolean().optional(),
});

export const policyPatchSchema = z.strictObject({
  autoEnabled: z.boolean().optional(),
  graceMinutes: z.number().int().min(1).max(1440).optional(),
  quietWindowMinutes: z.number().int().min(0).max(120).optional(),
  distillBeforeCutover: z.boolean().optional(),
  distillTimeoutMs: z.number().int().min(5_000).max(300_000).optional(),
  snoozeDefaultMinutes: z.number().int().min(5).max(10_080).optional(),
  exemptGroupIds: z.array(z.string().trim().min(1).max(200)).max(500).optional(),
  thresholds: thresholdsPatchSchema.optional(),
  profiles: z.array(strategyProfileSchema).min(1).max(64).optional(),
  groupOverrides: z
    .record(z.string().trim().min(1).max(200), groupOverrideSchema)
    .refine(
      (v) => Object.keys(v).length <= MAX_GROUP_OVERRIDES,
      `groupOverrides count must be <= ${MAX_GROUP_OVERRIDES}`,
    )
    .optional(),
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
