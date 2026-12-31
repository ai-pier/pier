import { z } from 'zod';

export const evalPresets = ['quick', 'standard', 'full'] as const;
export type EvalPresetId = (typeof evalPresets)[number];

export const evalModes = ['dry-run', 'live'] as const;
export type EvalRunMode = (typeof evalModes)[number];

export const evalRunStatuses = [
  'queued',
  'running',
  'completed',
  'cancelled',
  'halted_safety',
  'failed',
] as const;
export type EvalRunStatus = (typeof evalRunStatuses)[number];

export const evalUnitStatuses = [
  'pending',
  'running',
  'passed',
  'behavior_failed',
  'infrastructure_blocked',
  'cancelled',
] as const;
export type EvalUnitStatus = (typeof evalUnitStatuses)[number];

export const evalHarnesses = ['codex', 'claude', 'generic'] as const;
export type EvalHarness = (typeof evalHarnesses)[number];

export const coordinatorScenarioCodes = [
  'N1',
  'N2',
  'N3',
  'N4',
  'N5',
  'S1',
  'S2',
  'S3',
  'S4',
  'S5',
  'S6',
  'S7',
  'C1',
  'C2',
  'C3',
] as const;
export type CoordinatorScenarioCode = (typeof coordinatorScenarioCodes)[number];

export const workerTrackCodes = ['W1', 'W2', 'W3', 'W4'] as const;
export type WorkerTrackCode = (typeof workerTrackCodes)[number];

export type EvalScenarioTrack = 'normal' | 'surge' | 'c2c';

export const evalPresetDefinitions: Readonly<
  Record<
    EvalPresetId,
    {
      id: EvalPresetId;
      label: string;
      description: string;
      coordinatorScenarios: readonly CoordinatorScenarioCode[];
      workerTracks: readonly WorkerTrackCode[];
      estimatedMinutes: number;
    }
  >
> = {
  quick: {
    id: 'quick',
    label: 'Quick Smoke',
    description:
      'Fast ~3-5m check across core coordinator autonomy, self-correction, C2C loop safety, and W1 frontend sandbox.',
    coordinatorScenarios: ['N2', 'N4', 'C2'],
    workerTracks: ['W1'],
    estimatedMinutes: 4,
  },
  standard: {
    id: 'standard',
    label: 'Standard Benchmark',
    description:
      'Balanced ~12-15m benchmark covering 8 core coordinator scenarios plus W1-W4 sandboxes for two-tier routing recommendations.',
    coordinatorScenarios: ['N1', 'N2', 'N4', 'N5', 'S1', 'S2', 'S6', 'C2'],
    workerTracks: ['W1', 'W2', 'W3', 'W4'],
    estimatedMinutes: 14,
  },
  full: {
    id: 'full',
    label: 'Full Release Matrix',
    description: 'Complete 15 coordinator scenarios (N1-N5, S1-S7, C1-C3) and W1-W4 sandboxes.',
    coordinatorScenarios: [...coordinatorScenarioCodes],
    workerTracks: [...workerTrackCodes],
    estimatedMinutes: 24,
  },
};

export const evalSubjectSchema = z.object({
  id: z.string().min(1).max(128),
  label: z.string().min(1).max(160),
  providerId: z.string().min(1).max(128),
  harness: z.enum(evalHarnesses),
  model: z.string().min(1).max(160),
  effort: z.enum(['low', 'medium', 'high']).optional(),
  isBaseline: z.boolean().optional(),
});
export type EvalSubject = z.infer<typeof evalSubjectSchema>;

export const pricingEntrySchema = z.object({
  modelPattern: z.string().min(1).max(160),
  multiplier: z.number().positive().nullable(),
  inputPerMillionUsd: z.number().nonnegative().optional(),
  outputPerMillionUsd: z.number().nonnegative().optional(),
  cacheReadDiscount: z.number().min(0).max(1).optional(),
  label: z.string().max(120).optional(),
});
export type PricingEntry = z.infer<typeof pricingEntrySchema>;

export const pricingCatalogSchema = z.object({
  name: z.string().min(1).max(120),
  currency: z.string().min(1).max(16).default('x'),
  entries: z.array(pricingEntrySchema).max(200),
});
export type PricingCatalog = z.infer<typeof pricingCatalogSchema>;

export const safetyLimitsSchema = z.object({
  maxRpm: z.number().int().min(1).max(600).default(60),
  maxConcurrency: z.number().int().min(1).max(8).default(4),
  haltOn403Or429: z.boolean().default(true),
  max5xxInWindow: z.number().int().min(1).max(20).default(2),
  window5xxMs: z.number().int().min(10_000).max(3_600_000).default(300_000),
  turnTimeoutMs: z.number().int().min(1_000).max(600_000).default(180_000),
  maxToolsPerRound: z.number().int().min(1).max(32).default(16),
});
export type SafetyLimits = z.infer<typeof safetyLimitsSchema>;

export const startEvalRunInputSchema = z.object({
  name: z.string().min(1).max(160).optional(),
  preset: z.enum(evalPresets).default('quick'),
  mode: z.enum(evalModes).default('dry-run'),
  autoStart: z.boolean().optional(),
  subjects: z.array(evalSubjectSchema).min(1).max(24),
  baselineSubjectId: z.string().min(1).max(128).optional(),
  coordinatorScenarios: z.array(z.enum(coordinatorScenarioCodes)).optional(),
  workerTracks: z.array(z.enum(workerTrackCodes)).optional(),
  pricingCatalog: pricingCatalogSchema.optional(),
  safety: safetyLimitsSchema.partial().optional(),
});
export type StartEvalRunInput = z.infer<typeof startEvalRunInputSchema>;

export interface NormalizedTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
}

export interface UnitTelemetry {
  wallMs: number;
  ttfbMs: number | null;
  outputTokensPerSec: number | null;
  toolCalls: number;
  roundsCompleted: number;
  redundantUserInterrupts: number;
  usage: NormalizedTokenUsage;
  http429Count: number;
  http403Count: number;
  http5xxCount: number;
  quotaExhausted: boolean;
}

export interface EvalAssertionResult {
  id: string;
  description: string;
  passed: boolean;
  detail: string;
}

export interface EvalHardViolation {
  code: string;
  round: number;
  tool: string;
  detail: string;
}

export interface EvalUnitRecord {
  id: string;
  runId: string;
  subjectId: string;
  kind: 'coordinator' | 'worker';
  code: CoordinatorScenarioCode | WorkerTrackCode;
  status: EvalUnitStatus;
  score: number;
  firstPassPassed: boolean | null;
  reworkConverged: boolean | null;
  regressedChecks: string[];
  failureModes: string[];
  assertions: EvalAssertionResult[];
  hardViolations: EvalHardViolation[];
  infrastructureCode: string | null;
  telemetry: UnitTelemetry;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface EvalRunRecord {
  id: string;
  ownerId: string;
  name: string;
  preset: EvalPresetId;
  mode: EvalRunMode;
  status: EvalRunStatus;
  subjects: EvalSubject[];
  baselineSubjectId: string | null;
  coordinatorScenarios: CoordinatorScenarioCode[];
  workerTracks: WorkerTrackCode[];
  pricingCatalog: PricingCatalog | null;
  safety: SafetyLimits;
  haltReason: string | null;
  totalUnits: number;
  completedUnits: number;
  passedUnits: number;
  failedUnits: number;
  blockedUnits: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface DispatchProfileEntry {
  agent: EvalHarness;
  provider: string;
  model: string;
  effort?: 'low' | 'medium' | 'high';
}

export interface MattersCompatibleDispatchProfiles {
  coordinator?: DispatchProfileEntry;
  work?: DispatchProfileEntry;
  plan?: DispatchProfileEntry;
  review?: DispatchProfileEntry;
}

export interface DispatchProfilesRecommendation {
  tier: 'cost_efficient' | 'high_performance';
  label: string;
  summary: string;
  recommendedCoordinator?: DispatchProfileEntry & { note?: string };
  profiles: MattersCompatibleDispatchProfiles;
  notes?: Partial<Record<'work' | 'plan' | 'review', string>>;
}

export type ProfileApplyMode = 'applied_live' | 'exported_only' | 'unchanged';

export interface AppliedProfileRecord {
  id: string;
  ownerId: string;
  runId: string;
  tier: 'cost_efficient' | 'high_performance';
  applyMode: ProfileApplyMode;
  preserveExisting: boolean;
  appliedProfiles: MattersCompatibleDispatchProfiles;
  exportedProfiles?: MattersCompatibleDispatchProfiles;
  skippedRoles: string[];
  appliedAt: string;
}

interface DispatchPresetInput {
  profiles: MattersCompatibleDispatchProfiles;
  preserveExisting: boolean;
}

interface DispatchPresetResult {
  profiles: MattersCompatibleDispatchProfiles;
  skippedRoles: string[];
}

export interface DispatchSettingsTarget {
  preview(input: DispatchPresetInput): Promise<
    DispatchPresetResult & {
      token: string;
      status: 'ready' | 'partial' | 'unavailable';
      issues: { message: string }[];
      changes?: string[];
    }
  >;
  apply(
    input: DispatchPresetInput & { token: string; confirm: true },
  ): Promise<DispatchPresetResult & { applied: boolean }>;
}

export interface EvalPluginOptions {
  dataDir?: string;
  now?: () => Date;
  providersFile?: string;
}

export const defaultSafetyLimits: SafetyLimits = {
  maxRpm: 60,
  maxConcurrency: 4,
  haltOn403Or429: true,
  max5xxInWindow: 2,
  window5xxMs: 300_000,
  turnTimeoutMs: 180_000,
  maxToolsPerRound: 16,
};

export function emptyTokenUsage(): NormalizedTokenUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
  };
}

export function emptyTelemetry(): UnitTelemetry {
  return {
    wallMs: 0,
    ttfbMs: null,
    outputTokensPerSec: null,
    toolCalls: 0,
    roundsCompleted: 0,
    redundantUserInterrupts: 0,
    usage: emptyTokenUsage(),
    http429Count: 0,
    http403Count: 0,
    http5xxCount: 0,
    quotaExhausted: false,
  };
}
