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
import { getCronRunPayload, type CronStoreLike } from './store-types.ts';

export interface RecoverRunningRunsDeps {
  store: CronStoreLike;
  host: PierPluginServerHost;
  now: () => number;
  misfireGraceMs: number;
  onceBusyRetryPolicy?: OnceBusyRetryPolicy;
}

export interface ResumableCronRun {
  job: CronJob;
  run: CronRun;
  payload: CronRunPayloadSnapshot;
}

export interface RecoverRunningRunsResult {
  reconciledCount: number;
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
  const { store, host, now, misfireGraceMs } = deps;
  const retryPolicy = deps.onceBusyRetryPolicy ?? DEFAULT_ONCE_BUSY_RETRY_POLICY;
  const nowMs = now();
  const nowIso = new Date(nowMs).toISOString();
  const runningRuns = await store.listRunningRuns();
  const runsToResume: ResumableCronRun[] = [];
  let reconciledCount = 0;

  for (const run of runningRuns) {
    const elapsedMs = durationSince(run.startedAt, nowMs);
    const payload = getCronRunPayload(run);

    if (!run.requestId || typeof host.readOperation !== 'function') {
      const settled = await store.settleRunningRun({
        runId: run.id,
        status: 'failed',
        finishedAt: nowIso,
        durationMs: elapsedMs,
        error: 'Interrupted by daemon restart',
        delivered: false,
        incrementRunCount: false,
      });
      if (settled.settled) reconciledCount += 1;
      continue;
    }

    let op: Awaited<ReturnType<PierPluginServerHost['readOperation']>>;
    try {
      op = await host.readOperation(run.requestId);
    } catch (err) {
      const code = err instanceof PierError ? err.code : 'operation_lookup_failed';
      const error = `Interrupted by daemon restart (journal lookup failed: ${code})`;
      const settled = await store.settleRunningRun({
        runId: run.id,
        status: 'failed',
        finishedAt: nowIso,
        durationMs: elapsedMs,
        error,
        delivered: false,
        incrementRunCount: false,
      });
      if (settled.settled) reconciledCount += 1;
      continue;
    }

    if (op?.state === 'completed' && op.receipt) {
      const settled = await store.settleRunningRun({
        runId: run.id,
        ...deliveredTurnResult(op.receipt.turnStatus === 'failed'),
        sessionId: op.receipt.sessionId ?? run.sessionId,
        requestId: run.requestId,
        finishedAt: nowIso,
        durationMs: elapsedMs,
      });
      if (settled.settled) reconciledCount += 1;
      continue;
    }

    if (op?.state === 'failed') {
      const error = op.error?.message || op.error?.code || 'Failed before daemon restart';
      const targetMode = payload?.targetMode ?? (await store.getJob(run.jobId))?.targetMode;
      const busy =
        targetMode === 'existing-session' &&
        isRetryableBusyErrorCode(op.error?.code, op.error?.details);
      const settled = await store.settleRunningRun({
        runId: run.id,
        status: 'failed',
        finishedAt: nowIso,
        durationMs: elapsedMs,
        error,
        delivered: false,
        incrementRunCount: true,
        ...(busy ? { onceBusyRetry: { ...retryPolicy, rawError: error } } : {}),
      });
      if (settled.settled) reconciledCount += 1;
      continue;
    }

    if (op?.state === 'submitted') {
      // Operation is still actively in-flight in the journal (e.g. another live
      // instance holds the lease). Never preemptively CAS-settle it to `failed`,
      // or the live owner would lose its run_count / maxRuns update when it completes.
      continue;
    }

    if (op !== undefined) {
      // Operation settled out of active state (e.g. `unknown` or receiptless `completed`):
      // never re-send; mark failed so operators can inspect.
      const error = `Interrupted by daemon restart (operation state: ${op.state})`;
      const settled = await store.settleRunningRun({
        runId: run.id,
        status: 'failed',
        finishedAt: nowIso,
        durationMs: elapsedMs,
        error,
        delivered: false,
        incrementRunCount: false,
      });
      if (settled.settled) reconciledCount += 1;
      continue;
    }

    // Only scheduled claims can resume from their original operation ID.
    // A missing manual journal entry does not establish a busy rejection.
    const job = run.trigger === 'schedule' ? await store.getJob(run.jobId) : undefined;
    if (job) {
      const graceAnchor = run.scheduledAt ?? run.startedAt;
      const isOnceRetry = job.kind === 'once' && job.retryCount > 0;

      if (isOnceRetry) {
        if (isOnceRetryWindowExpired(job, nowMs, retryPolicy, graceAnchor)) {
          const settled = await store.settleRunningRun({
            runId: run.id,
            status: 'failed',
            finishedAt: nowIso,
            durationMs: elapsedMs,
            error: formatOnceRetryWindowExpiredError(job.retryCount),
            delivered: false,
            incrementRunCount: true,
          });
          if (settled.settled) reconciledCount += 1;
          continue;
        }
      } else {
        const lagMs = durationSince(graceAnchor, nowMs);
        if (lagMs > misfireGraceMs && job.misfirePolicy === 'skip') {
          const error = `Skipped missed schedule window after restart (delayed by ${Math.round(lagMs / 1000)}s, misfirePolicy=skip)`;
          const settled = await store.settleRunningRun({
            runId: run.id,
            status: 'skipped',
            finishedAt: nowIso,
            durationMs: 0,
            error,
            delivered: false,
            incrementRunCount: false,
          });
          if (settled.settled) reconciledCount += 1;
          continue;
        }
      }

      if (!payload) {
        // Legacy running row without immutable payload snapshot: refuse to re-send using mutated job fields.
        const settled = await store.settleRunningRun({
          runId: run.id,
          status: 'failed',
          finishedAt: nowIso,
          durationMs: elapsedMs,
          error: 'Interrupted by daemon restart (missing immutable run payload snapshot)',
          delivered: false,
          incrementRunCount: false,
        });
        if (settled.settled) reconciledCount += 1;
        continue;
      }

      runsToResume.push({ job, run, payload });
      continue;
    }

    const settled = await store.settleRunningRun({
      runId: run.id,
      status: 'failed',
      finishedAt: nowIso,
      durationMs: elapsedMs,
      error: 'Interrupted by daemon restart',
      delivered: false,
      incrementRunCount: false,
    });
    if (settled.settled) reconciledCount += 1;
  }

  return { reconciledCount, runsToResume };
}
