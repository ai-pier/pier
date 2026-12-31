import type { RecoveryCandidate } from './run-lease.ts';
import type {
  CronJob,
  CronJobKind,
  CronJobsListQuery,
  CronMisfirePolicy,
  CronRun,
  CronRunPayloadSnapshot,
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
  retry_count?: number | string | null;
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
  scheduled_at?: string | null;
  payload_json?: string | null;
  started_at: string;
  finished_at: string | null;
  duration_ms: number | string | null;
  error: string | null;
};

const runPayloadSymbol = Symbol('cronRunPayload');

export function snapshotJobPayload(
  job: Pick<
    CronJob,
    'targetMode' | 'sessionId' | 'agent' | 'cwd' | 'deviceId' | 'prompt' | 'permissionMode'
  >,
): CronRunPayloadSnapshot {
  return {
    targetMode: job.targetMode,
    sessionId: job.sessionId,
    agent: job.agent,
    cwd: job.cwd,
    deviceId: job.deviceId,
    prompt: job.prompt,
    permissionMode: job.permissionMode,
  };
}

export function parseCronRunPayload(raw: string | null | undefined): CronRunPayloadSnapshot | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const obj = parsed as Record<string, unknown>;
    if (obj.targetMode !== 'existing-session' && obj.targetMode !== 'new-session') return null;
    if (typeof obj.prompt !== 'string') return null;
    const optStr = (v: unknown) => (typeof v === 'string' ? v : null);
    const heldNextRunAt = typeof obj.heldNextRunAt === 'string' ? obj.heldNextRunAt : undefined;
    return {
      targetMode: obj.targetMode,
      sessionId: optStr(obj.sessionId),
      agent: optStr(obj.agent),
      cwd: optStr(obj.cwd),
      deviceId: optStr(obj.deviceId),
      prompt: obj.prompt,
      permissionMode: optStr(obj.permissionMode),
      ...(heldNextRunAt !== undefined ? { heldNextRunAt } : {}),
    };
  } catch {
    return null;
  }
}

export function attachCronRunPayload(
  run: CronRun,
  payload: CronRunPayloadSnapshot | null,
): CronRun {
  if (payload) {
    Object.defineProperty(run, runPayloadSymbol, {
      value: payload,
      enumerable: false,
      configurable: true,
    });
  }
  return run;
}

export function getCronRunPayload(run: CronRun): CronRunPayloadSnapshot | undefined {
  return (run as CronRun & { [runPayloadSymbol]?: CronRunPayloadSnapshot })[runPayloadSymbol];
}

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
    retryCount: Number(row.retry_count ?? 0),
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
  const run: CronRun = {
    id: row.id,
    jobId: row.job_id,
    trigger: row.trigger,
    status: row.status,
    sessionId: row.session_id,
    requestId: row.request_id,
    scheduledAt: row.scheduled_at ?? null,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
    error: row.error,
  };
  return attachCronRunPayload(run, parseCronRunPayload(row.payload_json));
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
  /** Omit (`undefined`) to preserve the database's current `enabled` state atomically. */
  enabled?: boolean;
  kind?: CronJobKind;
  cron?: string | null;
  runAt?: string | null;
  timezone?: string;
  targetMode: CronTargetMode;
  sessionId: string | null;
  agent: string | null;
  cwd: string | null;
  deviceId: string | null;
  prompt: string;
  permissionMode: string | null;
  maxRuns: number | null;
  misfirePolicy: CronMisfirePolicy;
  /** Omit (`undefined`) to preserve the database's current `next_run_at` atomically (including `NULL`). */
  nextRunAt?: string | null;
  retryCount?: number;
  nowIso: string;
}

/** Only fixed column names can reach SQL. Omission and explicit NULL are distinct. */
export function jobUpdateColumns(input: UpdateJobRecord) {
  const columns = {
    name: input.name,
    enabled: input.enabled,
    kind: input.kind,
    cron_expr: input.cron,
    run_at: input.runAt,
    timezone: input.timezone,
    target_mode: input.targetMode,
    session_id: input.sessionId,
    agent: input.agent,
    cwd: input.cwd,
    device_id: input.deviceId,
    prompt: input.prompt,
    permission_mode: input.permissionMode,
    max_runs: input.maxRuns,
    misfire_policy: input.misfirePolicy,
    next_run_at: input.nextRunAt,
    retry_count: input.retryCount,
    updated_at: input.nowIso,
  } satisfies Partial<CronJobRow>;
  return Object.entries(columns).filter(
    (entry): entry is [string, string | number | boolean | null] => entry[1] !== undefined,
  );
}

export interface InsertRunRecord {
  id?: string;
  jobId: string;
  trigger: CronRunTrigger;
  status: CronRunStatus;
  sessionId: string | null;
  requestId: string | null;
  scheduledAt?: string | null;
  payload?: CronRunPayloadSnapshot | null;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  error: string | null;
}

export interface CronJobRuntimePatch {
  enabled?: boolean;
  runCount?: number;
  retryCount?: number;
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
  status: 'running' | 'skipped' | 'failed';
  /** Increment `run_count` atomically when claiming a terminal `failed` occurrence (e.g. expired retry window). */
  incrementRunCount?: boolean;
  /** Optional fallback; stores derive authoritative sessionId/payload from the locked job row inside the transaction. */
  sessionId?: string | null;
  /** Pass `null` explicitly only to omit a snapshot (e.g. legacy test fixtures); otherwise derived from the locked job row. */
  payload?: CronRunPayloadSnapshot | null;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  error: string | null;
}

export type ClaimDueOccurrenceResult =
  | { claimed: true; job: CronJob; run: CronRun }
  | { claimed: false };

export interface ClaimManualRunInput {
  /** A local tick may own the slot before its transaction starts. */
  localOverlap?: boolean;
  jobId: string;
  operationId: string;
  startedAt: string;
}

export type ClaimManualRunResult =
  | { claimed: true; job: CronJob; run: CronRun }
  | { claimed: false; reason: 'not_found' }
  | { claimed: false; reason: 'in_flight'; job: CronJob; run: CronRun };

export interface OnceBusyRetrySpec {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  windowMs: number;
  rawError: string;
}

export interface SettleRunningRunInput {
  runId: string;
  status: Exclude<CronRunStatus, 'running'>;
  sessionId?: string | null;
  requestId?: string | null;
  finishedAt: string;
  durationMs: number;
  error: string | null;
  incrementRunCount: boolean;
  /** A receipt confirms delivery even when the target turn failed. */
  delivered: boolean;
  /** Only set for a confirmed pre-delivery busy rejection. */
  onceBusyRetry?: OnceBusyRetrySpec;
}

export type SettleRunningRunResult =
  | { settled: true; run: CronRun; job: CronJob | undefined; retryScheduled?: boolean }
  | { settled: false; run?: CronRun; job?: CronJob; retryScheduled?: false };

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
  claimManualRun(input: ClaimManualRunInput): MaybePromise<ClaimManualRunResult>;
  settleRunningRun(input: SettleRunningRunInput): MaybePromise<SettleRunningRunResult>;
  listRecoveryCandidates(): MaybePromise<readonly RecoveryCandidate[]>;
  claimOrphanRun(runId: string): MaybePromise<CronRun | undefined>;
  renewRunLease(runId: string): MaybePromise<boolean>;
  listRunningRuns(): MaybePromise<CronRun[]>;
  insertRun(input: InsertRunRecord): MaybePromise<CronRun>;
  finishRun(runId: string, patch: CronRunFinishPatch): MaybePromise<CronRun | undefined>;
  getRun(id: string): MaybePromise<CronRun | undefined>;
  listRuns(jobId: string, limit?: number): MaybePromise<CronRun[]>;
  isClosed(): boolean;
  close(): MaybePromise<void>;
}
