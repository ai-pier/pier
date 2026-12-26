import type {
  CronJob,
  CronJobKind,
  CronJobsListQuery,
  CronMisfirePolicy,
  CronRun,
  CronRunStatus,
  CronRunTrigger,
  CronTargetMode,
} from './model.ts';

export type MaybePromise<T> = T | Promise<T>;

export type CronJobRow = {
  id: string;
  name: string;
  enabled: number | boolean;
  kind: CronJobKind;
  cron_expr: string | null;
  run_at: string | null;
  timezone: string;
  target_mode: CronTargetMode;
  session_id: string | null;
  agent: string | null;
  cwd: string | null;
  device_id: string | null;
  prompt: string;
  permission_mode: string | null;
  max_runs: number | string | null;
  run_count: number | string;
  misfire_policy: CronMisfirePolicy;
  next_run_at: string | null;
  last_run_at: string | null;
  last_status: CronRunStatus | null;
  last_error: string | null;
  owner_id: string | null;
  created_at: string;
  updated_at: string;
};

export type CronRunRow = {
  id: string;
  job_id: string;
  trigger: CronRunTrigger;
  status: CronRunStatus;
  session_id: string | null;
  request_id: string | null;
  started_at: string;
  finished_at: string | null;
  duration_ms: number | string | null;
  error: string | null;
};

export function rowToCronJob(row: CronJobRow): CronJob {
  return {
    id: row.id,
    name: row.name,
    enabled: typeof row.enabled === 'boolean' ? row.enabled : row.enabled !== 0,
    kind: row.kind,
    cron: row.cron_expr,
    runAt: row.run_at,
    timezone: row.timezone,
    targetMode: row.target_mode,
    sessionId: row.session_id,
    agent: row.agent,
    cwd: row.cwd,
    deviceId: row.device_id,
    prompt: row.prompt,
    permissionMode: row.permission_mode,
    maxRuns: row.max_runs === null ? null : Number(row.max_runs),
    runCount: Number(row.run_count),
    misfirePolicy: row.misfire_policy,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    lastStatus: row.last_status,
    lastError: row.last_error,
    ownerId: row.owner_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function rowToCronRun(row: CronRunRow): CronRun {
  return {
    id: row.id,
    jobId: row.job_id,
    trigger: row.trigger,
    status: row.status,
    sessionId: row.session_id,
    requestId: row.request_id,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
    error: row.error,
  };
}

export interface InsertJobRecord {
  id?: string;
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
  misfirePolicy: CronMisfirePolicy;
  nextRunAt: string | null;
  ownerId: string | null;
  nowIso: string;
}

export interface UpdateJobRecord {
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
  misfirePolicy: CronMisfirePolicy;
  nextRunAt: string | null;
  nowIso: string;
}

export interface InsertRunRecord {
  id?: string;
  jobId: string;
  trigger: CronRunTrigger;
  status: CronRunStatus;
  sessionId: string | null;
  requestId: string | null;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  error: string | null;
}

export interface CronJobRuntimePatch {
  enabled?: boolean;
  runCount?: number;
  nextRunAt?: string | null;
  lastRunAt?: string | null;
  lastStatus?: CronRunStatus | null;
  lastError?: string | null;
  updatedAt: string;
}

export interface CronRunFinishPatch {
  status: Exclude<CronRunStatus, 'running'>;
  sessionId?: string | null;
  requestId?: string | null;
  finishedAt: string;
  durationMs: number;
  error: string | null;
}

export interface ClaimDueOccurrenceInput {
  jobId: string;
  scheduledAt: string;
  nextRunAt: string | null;
  nextEnabled: boolean;
  operationId: string | null;
  status: 'running' | 'skipped';
  sessionId: string | null;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  error: string | null;
}

export type ClaimDueOccurrenceResult =
  | { claimed: true; job: CronJob; run: CronRun }
  | { claimed: false };

export interface RebindSessionJobsInput {
  fromSessionIds: readonly string[];
  toSessionId: string;
  ownerId: string | null;
  nowIso: string;
}

export interface ReboundCronJob {
  jobId: string;
  fromSessionId: string;
  toSessionId: string;
}

/** Sync-or-async persistence contract implemented by SQLite `CronStore` and `PostgresCronStore`. */
export interface CronStoreLike {
  init?(): MaybePromise<void>;
  recoverStaleRuns(nowIso: string): MaybePromise<number>;
  countJobs(): MaybePromise<number>;
  listJobs(query?: CronJobsListQuery): MaybePromise<CronJob[]>;
  getJob(id: string): MaybePromise<CronJob | undefined>;
  requireJob(id: string): MaybePromise<CronJob>;
  getEarliestScheduledJob(): MaybePromise<CronJob | undefined>;
  listDueJobs(nowIso: string): MaybePromise<CronJob[]>;
  insertJob(input: InsertJobRecord): MaybePromise<CronJob>;
  updateJob(id: string, input: UpdateJobRecord): MaybePromise<CronJob>;
  updateJobRuntimeState(id: string, patch: CronJobRuntimePatch): MaybePromise<CronJob | undefined>;
  rebindEnabledJobsForSessions(input: RebindSessionJobsInput): MaybePromise<ReboundCronJob[]>;
  deleteJob(id: string): MaybePromise<boolean>;
  claimDueOccurrence(input: ClaimDueOccurrenceInput): MaybePromise<ClaimDueOccurrenceResult>;
  listRunningRuns(): MaybePromise<CronRun[]>;
  insertRun(input: InsertRunRecord): MaybePromise<CronRun>;
  finishRun(runId: string, patch: CronRunFinishPatch): MaybePromise<CronRun | undefined>;
  getRun(id: string): MaybePromise<CronRun | undefined>;
  listRuns(jobId: string, limit?: number): MaybePromise<CronRun[]>;
  isClosed(): boolean;
  close(): MaybePromise<void>;
}
