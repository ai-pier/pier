import { PierError } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import type { CronJob, CronRun } from './model.ts';
import type { CronStoreLike } from './store-types.ts';

export interface RecoverRunningRunsDeps {
  store: CronStoreLike;
  host: PierPluginServerHost;
  now: () => number;
  misfireGraceMs: number;
}

export interface RecoverRunningRunsResult {
  reconciledCount: number;
  runsToResume: Array<{ job: CronJob; run: CronRun }>;
}

function durationSince(startedAt: string, nowMs: number): number {
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return 0;
  return Math.max(0, nowMs - startMs);
}

/**
 * Reconcile persisted `running` cron runs on daemon startup by consulting the
 * authoritative operation journal before deciding whether a run already settled
 * or crashed prior to dispatch. Never blindly re-sends when an operation exists.
 */
export async function recoverRunningCronRuns(
  deps: RecoverRunningRunsDeps,
): Promise<RecoverRunningRunsResult> {
  const { store, host, now, misfireGraceMs } = deps;
  const nowMs = now();
  const nowIso = new Date(nowMs).toISOString();
  const runningRuns = await store.listRunningRuns();
  const runsToResume: Array<{ job: CronJob; run: CronRun }> = [];
  let reconciledCount = 0;

  for (const run of runningRuns) {
    const job = await store.getJob(run.jobId);
    const elapsedMs = durationSince(run.startedAt, nowMs);

    if (!run.requestId || typeof host.readOperation !== 'function') {
      await store.finishRun(run.id, {
        status: 'failed',
        finishedAt: nowIso,
        durationMs: elapsedMs,
        error: 'Interrupted by daemon restart',
      });
      if (job) {
        await store.updateJobRuntimeState(job.id, {
          lastStatus: 'failed',
          lastError: 'Interrupted by daemon restart',
          updatedAt: nowIso,
        });
      }
      reconciledCount += 1;
      continue;
    }

    let op: Awaited<ReturnType<PierPluginServerHost['readOperation']>>;
    try {
      op = await host.readOperation(run.requestId);
    } catch (err) {
      const code = err instanceof PierError ? err.code : 'operation_lookup_failed';
      const error = `Interrupted by daemon restart (journal lookup failed: ${code})`;
      await store.finishRun(run.id, {
        status: 'failed',
        finishedAt: nowIso,
        durationMs: elapsedMs,
        error,
      });
      if (job) {
        await store.updateJobRuntimeState(job.id, {
          lastStatus: 'failed',
          lastError: error,
          updatedAt: nowIso,
        });
      }
      reconciledCount += 1;
      continue;
    }

    if (op?.state === 'completed' && op.receipt) {
      const turnFailed = op.receipt.turnStatus === 'failed';
      const status = turnFailed ? 'failed' : 'succeeded';
      const error = turnFailed
        ? 'Prompt delivered, but target runtime reported a failed turn.'
        : null;
      await store.finishRun(run.id, {
        status,
        sessionId: op.receipt.sessionId ?? run.sessionId,
        requestId: run.requestId,
        finishedAt: nowIso,
        durationMs: elapsedMs,
        error,
      });
      if (job) {
        const nextRunCount = job.runCount + 1;
        const reachedMax = job.maxRuns !== null && nextRunCount >= job.maxRuns;
        await store.updateJobRuntimeState(job.id, {
          runCount: nextRunCount,
          lastStatus: status,
          lastError: error,
          ...(reachedMax ? { enabled: false, nextRunAt: null } : {}),
          updatedAt: nowIso,
        });
      }
      reconciledCount += 1;
      continue;
    }

    if (op?.state === 'failed') {
      const error = op.error?.message || op.error?.code || 'Failed before daemon restart';
      await store.finishRun(run.id, {
        status: 'failed',
        finishedAt: nowIso,
        durationMs: elapsedMs,
        error,
      });
      if (job) {
        const nextRunCount = job.runCount + 1;
        const reachedMax = job.maxRuns !== null && nextRunCount >= job.maxRuns;
        await store.updateJobRuntimeState(job.id, {
          runCount: nextRunCount,
          lastStatus: 'failed',
          lastError: error,
          ...(reachedMax ? { enabled: false, nextRunAt: null } : {}),
          updatedAt: nowIso,
        });
      }
      reconciledCount += 1;
      continue;
    }

    if (op !== undefined) {
      // Operation exists in journal (pending/running/unknown): never re-send.
      const error = `Interrupted by daemon restart (operation state: ${op.state})`;
      await store.finishRun(run.id, {
        status: 'failed',
        finishedAt: nowIso,
        durationMs: elapsedMs,
        error,
      });
      if (job) {
        await store.updateJobRuntimeState(job.id, {
          lastStatus: 'failed',
          lastError: error,
          updatedAt: nowIso,
        });
      }
      reconciledCount += 1;
      continue;
    }

    // op === undefined: the daemon crashed AFTER atomic claimDueOccurrence and
    // BEFORE the dispatch reached the operation journal. Safe to resume scheduled
    // occurrences with the exact same stable requestId unless misfirePolicy skips it.
    if (job && run.trigger === 'schedule') {
      const lagMs = durationSince(run.startedAt, nowMs);
      if (lagMs > misfireGraceMs && job.misfirePolicy === 'skip') {
        const error = `Skipped missed schedule window after restart (delayed by ${Math.round(lagMs / 1000)}s, misfirePolicy=skip)`;
        await store.finishRun(run.id, {
          status: 'skipped',
          finishedAt: nowIso,
          durationMs: 0,
          error,
        });
        await store.updateJobRuntimeState(job.id, {
          lastStatus: 'skipped',
          lastError: error,
          updatedAt: nowIso,
        });
        reconciledCount += 1;
      } else {
        runsToResume.push({ job, run });
      }
      continue;
    }

    await store.finishRun(run.id, {
      status: 'failed',
      finishedAt: nowIso,
      durationMs: elapsedMs,
      error: 'Interrupted by daemon restart',
    });
    if (job) {
      await store.updateJobRuntimeState(job.id, {
        lastStatus: 'failed',
        lastError: 'Interrupted by daemon restart',
        updatedAt: nowIso,
      });
    }
    reconciledCount += 1;
  }

  return { reconciledCount, runsToResume };
}
