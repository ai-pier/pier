import { keepRunLease, RunLeaseError, verifyRunLease } from './run-lease.ts';
import { PierError } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import type { CronJob, CronRun, CronRunPayloadSnapshot } from './model.ts';
import {
  deliveredTurnResult,
  isRetryableBusyError,
  type OnceBusyRetryPolicy,
} from './retry-policy.ts';
import {
  cronErrorCodeOf,
  cronErrorMessageOf,
  validateCronPermissionMode,
} from './spec-normalizer.ts';
import type { CronStoreLike, SettleRunningRunInput } from './store-types.ts';

export interface CronRunDispatcherDeps {
  readonly store: CronStoreLike;
  readonly onLeaseLost: () => void;
  readonly host: PierPluginServerHost;
  readonly now: () => number;
  readonly allowElevatedPermissionModes: boolean;
  readonly onceBusyRetryPolicy: OnceBusyRetryPolicy;
}

export function emitCronRunEvent(
  host: PierPluginServerHost,
  type: 'job.succeeded' | 'job.failed' | 'job.skipped',
  job: CronJob,
  run: CronRun,
  extra?: { retryScheduled?: boolean },
): void {
  try {
    host.emitPluginEvent({
      type,
      resourceId: job.id,
      ...(run.sessionId ? { sessionId: run.sessionId } : {}),
      ...(job.ownerId ? { ownerId: job.ownerId } : {}),
      payload: {
        jobId: job.id,
        runId: run.id,
        trigger: run.trigger,
        status: run.status,
        ...(run.requestId ? { requestId: run.requestId } : {}),
        ...(run.durationMs !== null ? { durationMs: run.durationMs } : {}),
        ...(extra?.retryScheduled
          ? {
              retryScheduled: true,
              retryCount: job.retryCount,
              ...(job.nextRunAt ? { nextRunAt: job.nextRunAt } : {}),
            }
          : {}),
      },
    });
    if (type !== 'job.skipped' && run.durationMs !== null) {
      const ok = type === 'job.succeeded';
      host.emitPluginEvent({
        type: 'job.triggered',
        resourceId: job.id,
        ...(job.ownerId && { ownerId: job.ownerId }),
        payload: { jobId: job.id, kind: job.kind, ok, durationMs: run.durationMs },
      });
    }
  } catch {
    host.log('warn', 'pier.cron.event_failed', { jobId: job.id, type });
  }
}

/**
 * Execute a claimed/started cron run against `PierPluginServerHost` and settle
 * its terminal state (or bounded busy retry for one-shot jobs) atomically.
 */
export async function dispatchCronRun(
  deps: CronRunDispatcherDeps,
  input: {
    job: CronJob;
    run: CronRun;
    payload: CronRunPayloadSnapshot;
    requestId: string;
    startMs: number;
  },
): Promise<{ job: CronJob; run: CronRun }> {
  const stop = keepRunLease(deps.store, deps.host, input.run.id);
  try {
    return await executeRun(deps, input);
  } finally {
    stop();
  }
}

async function executeRun(
  deps: CronRunDispatcherDeps,
  input: Parameters<typeof dispatchCronRun>[1],
) {
  const { store, host, now, allowElevatedPermissionModes, onceBusyRetryPolicy } = deps;
  const { job, run, payload, requestId, startMs } = input;
  const trigger = run.trigger;

  let resolvedSessionId = run.sessionId;
  let sendingToExisting = false;
  let result: Pick<
    SettleRunningRunInput,
    'status' | 'error' | 'delivered' | 'incrementRunCount' | 'onceBusyRetry'
  >;
  let errorCode = 'runtime_turn_failed';
  try {
    if (payload.targetMode === 'existing-session') {
      if (!payload.sessionId) {
        throw new PierError('invalid_request', 'Job is missing target sessionId.', 400);
      }
      // Check catalog device online state for crisp offline diagnostics; live run/steer
      // eligibility is resolved authoritatively by sendSystemMessage({ steerIfBusy: true }).
      const catalog = await host.listSessions();
      const live = catalog.sessions.find((s) => s.id === payload.sessionId);
      if (live?.device && !live.device.online) {
        throw new PierError(
          'device_offline',
          `Target device "${live.device.name}" is currently offline.`,
          503,
        );
      }

      // Catalog/permission checks may outlive a lease. Fence the side effect itself.
      await verifyRunLease(store, run.id);
      sendingToExisting = true;
      const receipt = await host.sendSystemMessage(payload.sessionId, payload.prompt, requestId, {
        steerIfBusy: true,
        sender: { kind: 'cron', label: job.name },
      });
      resolvedSessionId = receipt.sessionId ?? payload.sessionId;
      result = deliveredTurnResult(receipt.turnStatus === 'failed');
    } else {
      if (!payload.agent || !payload.cwd) {
        throw new PierError(
          'invalid_request',
          'Job with targetMode "new-session" requires agent and cwd.',
          400,
        );
      }
      const safePermissionMode = await validateCronPermissionMode(
        host,
        allowElevatedPermissionModes,
        payload.agent,
        payload.deviceId,
        payload.permissionMode,
      );
      await verifyRunLease(store, run.id);
      const receipt = await host.createSession({
        ...(payload.deviceId ? { deviceId: payload.deviceId } : {}),
        agent: payload.agent,
        cwd: payload.cwd,
        text: payload.prompt,
        requestId,
        ...(safePermissionMode ? { settings: { permissionMode: safePermissionMode } } : {}),
      });
      resolvedSessionId = receipt.sessionId ?? null;
      result = deliveredTurnResult(receipt.turnStatus === 'failed');
    }
  } catch (err) {
    if (err instanceof RunLeaseError) {
      deps.onLeaseLost();
      throw err;
    }
    errorCode = cronErrorCodeOf(err);
    const error = cronErrorMessageOf(err);
    const busy = sendingToExisting && job.kind === 'once' && isRetryableBusyError(err);
    result = {
      status: 'failed',
      error,
      delivered: false,
      incrementRunCount: true,
      ...(busy ? { onceBusyRetry: { ...onceBusyRetryPolicy, rawError: error } } : {}),
    };
  }

  // A storage or notification error after a receipt must never be reclassified
  // as a pre-delivery rejection or lead to a second settlement attempt.
  const finishMs = now();
  const timing = {
    finishedAt: new Date(finishMs).toISOString(),
    durationMs: Math.max(0, finishMs - startMs),
  };
  const failure = { jobId: job.id, runId: run.id, trigger, code: errorCode };
  if (store.isClosed()) {
    if (result.status === 'failed') host.log('warn', 'pier.cron.run_failed', failure);
    return {
      job,
      run: {
        ...run,
        ...timing,
        status: result.status,
        sessionId: resolvedSessionId,
        requestId,
        error: result.error,
      },
    };
  }

  const settlement = await store.settleRunningRun({
    runId: run.id,
    sessionId: resolvedSessionId,
    requestId,
    ...timing,
    ...result,
  });
  const finishedRun = settlement.run ?? run;
  const updatedJob = settlement.job ?? job;
  if (settlement.retryScheduled) {
    host.log('info', 'pier.cron.once_busy_retry_scheduled', {
      ...failure,
      retryCount: updatedJob.retryCount,
      nextRunAt: updatedJob.nextRunAt,
    });
  } else if (result.status === 'failed') {
    host.log('warn', 'pier.cron.run_failed', failure);
  }
  if (settlement.settled) {
    emitCronRunEvent(
      host,
      result.status === 'failed' ? 'job.failed' : 'job.succeeded',
      updatedJob,
      finishedRun,
      {
        retryScheduled: settlement.retryScheduled,
      },
    );
    host.notifyWorkspaceChange();
  } else if (settlement.run?.status === 'running') {
    deps.onLeaseLost();
  }
  return { job: updatedJob, run: finishedRun };
}
