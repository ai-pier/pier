export const cronKinds = ['cron', 'once'] as const;
export type CronJobKind = (typeof cronKinds)[number];

export const cronTargetModes = ['existing-session', 'new-session'] as const;
export type CronTargetMode = (typeof cronTargetModes)[number];

export const cronRunTriggers = ['schedule', 'manual'] as const;
export type CronRunTrigger = (typeof cronRunTriggers)[number];

export const cronRunStatuses = ['running', 'succeeded', 'failed', 'skipped'] as const;
export type CronRunStatus = (typeof cronRunStatuses)[number];

export const cronMisfirePolicies = ['skip', 'run-once'] as const;
export type CronMisfirePolicy = (typeof cronMisfirePolicies)[number];

export const cronLimits = {
  maxNameChars: 120,
  maxPromptChars: 32_000,
  maxCronExprChars: 128,
  maxTimezoneChars: 64,
  maxSessionIdChars: 200,
  maxCwdChars: 4096,
  maxDeviceIdChars: 128,
  maxPermissionModeChars: 64,
  maxRunsValue: 1_000_000,
  maxRunsRetainedPerJob: 50,
  defaultHistoryLimit: 20,
  maxJobs: 500,
  maxErrorChars: 1000,
} as const;

export interface CronJob {
  id: string;
  name: string;
  enabled: boolean;
  kind: CronJobKind;
  cron: string | null;
  runAt: string | null;
  timezone: string;
  targetMode: CronTargetMode;
  sessionId: string | null;
  agent: string | null;
  cwd: string | null;
  deviceId: string | null;
  prompt: string;
  permissionMode: string | null;
  maxRuns: number | null;
  runCount: number;
  retryCount: number;
  misfirePolicy: CronMisfirePolicy;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStatus: CronRunStatus | null;
  lastError: string | null;
  ownerId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CronRunPayloadSnapshot {
  targetMode: CronTargetMode;
  sessionId: string | null;
  agent: string | null;
  cwd: string | null;
  deviceId: string | null;
  prompt: string;
  permissionMode: string | null;
  /**
   * Original pending/retrying `nextRunAt` atomically held by a manual one-shot claim
   * so confirmed pre-delivery busy rejections can restore the pending schedule safely.
   */
  heldNextRunAt?: string | null;
}

export interface CronRun {
  id: string;
  jobId: string;
  trigger: CronRunTrigger;
  status: CronRunStatus;
  sessionId: string | null;
  requestId: string | null;
  scheduledAt?: string | null;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  error: string | null;
}

export interface CreateCronJobInput {
  name: string;
  enabled?: boolean;
  kind: CronJobKind;
  cron?: string | null;
  runAt?: string | null;
  timezone?: string;
  targetMode: CronTargetMode;
  sessionId?: string | null;
  agent?: string | null;
  cwd?: string | null;
  deviceId?: string | null;
  prompt: string;
  permissionMode?: string | null;
  maxRuns?: number | null;
  misfirePolicy?: CronMisfirePolicy;
}

export interface UpdateCronJobInput {
  name?: string;
  enabled?: boolean;
  kind?: CronJobKind;
  cron?: string | null;
  runAt?: string | null;
  timezone?: string;
  targetMode?: CronTargetMode;
  sessionId?: string | null;
  agent?: string | null;
  cwd?: string | null;
  deviceId?: string | null;
  prompt?: string;
  permissionMode?: string | null;
  maxRuns?: number | null;
  misfirePolicy?: CronMisfirePolicy;
}

export interface CronJobsListQuery {
  enabled?: boolean;
  sessionId?: string;
  kind?: CronJobKind;
}

export interface CronJobsListResponse {
  jobs: CronJob[];
  serverTime: string;
  defaultTimezone: string;
}

export interface CronJobResponse {
  job: CronJob;
}

export interface CronRunResponse {
  job: CronJob;
  run: CronRun;
}

export interface CronHistoryResponse {
  jobId: string;
  runs: CronRun[];
}

export interface CronDeleteResponse {
  deleted: boolean;
  id: string;
}

export interface CronPluginOptions {
  /** Override SQLite data directory (defaults to `<stateDir>/plugin-data/cron`). */
  dataDir?: string;
  /** Default misfire policy when a schedule window is missed after sleep/restart (`'skip'` | `'run-once'`). */
  defaultMisfirePolicy?: CronMisfirePolicy;
  /** Grace window in ms before a delayed due job is classified as a misfire (default 60_000). */
  misfireGraceMs?: number;
  /** Upper bound for a single timer slice in ms (default 3_600_000; avoids 32-bit timeout overflow). */
  maxTimerSliceMs?: number;
  /** Optional clock override for deterministic scheduling tests. */
  now?: () => number;
  /** Explicitly opt in to permitting confirmation-gated full-access permission modes for unattended jobs (default false). */
  allowElevatedPermissionModes?: boolean;
  /** Maximum bounded busy-retry attempts for one-shot (`once`) jobs (default 16; 0 disables retries). */
  onceBusyRetryMaxAttempts?: number;
  /** Initial backoff delay in ms before the first busy retry for `once` jobs (default 15_000). */
  onceBusyRetryBaseDelayMs?: number;
  /** Maximum backoff delay in ms between busy retries for `once` jobs (default 120_000). */
  onceBusyRetryMaxDelayMs?: number;
  /** Maximum retry window in ms from original `runAt` for `once` jobs (default 1_800_000 = 30m). */
  onceBusyRetryWindowMs?: number;
}
