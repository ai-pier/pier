import { keepRunLease, RUN_LEASE_MS } from './run-lease.ts';
import { PierError } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import type { CronJob, CronRun, CronRunPayloadSnapshot } from './model.ts';
import {
  DEFAULT_ONCE_BUSY_RETRY_POLICY,
  deliveredTurnResult,
  formatOnceRetryWindowExpiredError,
  isOnceRetryWindowExpired,
  isRetryableBusyErrorCode,
  type OnceBusyRetryPolicy,
} from './retry-policy.ts';
import {
  getCronRunPayload,
  type CronStoreLike,
  type SettleRunningRunInput,
} from './store-types.ts';

export interface RecoverRunningRunsDeps {
  store: CronStoreLike;
  host: PierPluginServerHost;
  now: () => number;
  misfireGraceMs: number;
  onceBusyRetryPolicy?: OnceBusyRetryPolicy;
  isExecuting?: (jobId: string) => boolean;
  onResume?: (execution: ResumableCronRun) => boolean;
}

export interface ResumableCronRun {
  job: CronJob;
  run: CronRun;
  payload: CronRunPayloadSnapshot;
}

export interface RecoverRunningRunsResult {
  reconciledCount: number;
  nextCheckMs: number | null;
  runsToResume: ResumableCronRun[];
}

function durationSince(iso: string, nowMs: number): number {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return 0;
  return Math.max(0, nowMs - ts);
}

/**
 * Reconcile persisted `running` cron runs on daemon startup by consulting the
 * authoritative operation journal before deciding whether a run already settled
 * or crashed prior to dispatch.
 *
 * Guarantees:
 * - Never re-sends when an operation already exists in the journal.
 * - Uses single-transaction CAS settlement (`settleRunningRun`) so concurrent
 *   recovery + normal execution can never double-increment `runCount` or exhaust `maxRuns`.
 * - Evaluates misfire grace strictly from persisted `run.scheduledAt ?? run.startedAt` for
 *   initial triggers, and evaluates the bounded retry window for already-retrying `once` jobs.
 * - Resumes pre-dispatch crashes strictly from the immutable persisted run payload snapshot;
 *   legacy rows without a payload snapshot are marked failed rather than re-reading mutated job fields.
 */
export async function recoverRunningCronRuns(
  deps: RecoverRunningRunsDeps,
): Promise<RecoverRunningRunsResult> {
  const { store, host } = deps;
  const candidates = await store.listRecoveryCandidates();
  let nextCheckMs: number | null = null;
  const defer = (delay: number) => {
    nextCheckMs = Math.min(nextCheckMs ?? RUN_LEASE_MS, delay);
  };
  const runsToResume: ResumableCronRun[] = [];
  let reconciledCount = 0;

  for (const candidate of candidates) {
    const wait = Number(candidate.wait_ms);
    if (wait > 0 || deps.isExecuting?.(candidate.job_id)) {
      defer(wait > 0 ? wait : RUN_LEASE_MS);
      continue;
    }
    // The scan is advisory. Another recovery may already have acquired this row.
    const run = await store.claimOrphanRun(candidate.id);
    if (!run) {
      defer(RUN_LEASE_MS);
      continue;
    }
    const stop = keepRunLease(store, host, run.id);
    try {
      const outcome = await reconcileOrphan(deps, run);
      if (outcome === 'settled') reconciledCount++;
      else if (outcome === 'pending') defer(RUN_LEASE_MS);
      else if (!deps.onResume) runsToResume.push(outcome);
      else if (!deps.onResume(outcome)) defer(RUN_LEASE_MS);
    } finally {
      stop();
    }
  }

  return { reconciledCount, runsToResume, nextCheckMs };
}

async function reconcileOrphan(
  deps: RecoverRunningRunsDeps,
  run: CronRun,
): Promise<'settled' | 'pending' | ResumableCronRun> {
  const { store, host, misfireGraceMs } = deps;
  const retryPolicy = deps.onceBusyRetryPolicy ?? DEFAULT_ONCE_BUSY_RETRY_POLICY;
  const nowMs = deps.now();
  const payload = getCronRunPayload(run);
  const settle = async (
    result: Omit<SettleRunningRunInput, 'runId' | 'finishedAt' | 'durationMs'>,
  ): Promise<'settled' | 'pending'> => {
    const settlement = await store.settleRunningRun({
      runId: run.id,
      finishedAt: new Date(nowMs).toISOString(),
      durationMs: result.status === 'skipped' ? 0 : durationSince(run.startedAt, nowMs),
      ...result,
    });
    return settlement.settled ? 'settled' : 'pending';
  };
  const interrupted = (error = 'Interrupted by daemon restart') =>
    settle({ status: 'failed', error, delivered: false, incrementRunCount: false });

  if (!run.requestId || typeof host.readOperation !== 'function') return interrupted();

  let op: Awaited<ReturnType<PierPluginServerHost['readOperation']>>;
  try {
    op = await host.readOperation(run.requestId);
  } catch (err) {
    const code = err instanceof PierError ? err.code : 'operation_lookup_failed';
    return interrupted(`Interrupted by daemon restart (journal lookup failed: ${code})`);
  }

  if (op?.state === 'completed' && op.receipt) {
    return settle({
      ...deliveredTurnResult(op.receipt.turnStatus === 'failed'),
      sessionId: op.receipt.sessionId ?? run.sessionId,
      requestId: run.requestId,
    });
  }
  if (op?.state === 'failed') {
    const error = op.error?.message || op.error?.code || 'Failed before daemon restart';
    const targetMode = payload?.targetMode ?? (await store.getJob(run.jobId))?.targetMode;
    const busy =
      targetMode === 'existing-session' &&
      isRetryableBusyErrorCode(op.error?.code, op.error?.details);
    return settle({
      status: 'failed',
      error,
      delivered: false,
      incrementRunCount: true,
      ...(busy ? { onceBusyRetry: { ...retryPolicy, rawError: error } } : {}),
    });
  }

  // An operation may outlive its dispatcher. Recheck the journal after this lease.
  if (op?.state === 'submitted') return 'pending';
  if (op !== undefined) {
    return interrupted(`Interrupted by daemon restart (operation state: ${op.state})`);
  }

  // A missing manual journal entry does not establish a busy rejection.
  const job = run.trigger === 'schedule' ? await store.getJob(run.jobId) : undefined;
  if (!job) return interrupted();
  const graceAnchor = run.scheduledAt ?? run.startedAt;
  if (job.kind === 'once' && job.retryCount > 0) {
    if (isOnceRetryWindowExpired(job, nowMs, retryPolicy, graceAnchor)) {
      return settle({
        status: 'failed',
        error: formatOnceRetryWindowExpiredError(job.retryCount),
        delivered: false,
        incrementRunCount: true,
      });
    }
  } else {
    const lagMs = durationSince(graceAnchor, nowMs);
    if (lagMs > misfireGraceMs && job.misfirePolicy === 'skip') {
      return settle({
        status: 'skipped',
        error: `Skipped missed schedule window after restart (delayed by ${Math.round(lagMs / 1000)}s, misfirePolicy=skip)`,
        delivered: false,
        incrementRunCount: false,
      });
    }
  }

  if (!payload) {
    return interrupted('Interrupted by daemon restart (missing immutable run payload snapshot)');
  }
  return { job, run, payload };
}
