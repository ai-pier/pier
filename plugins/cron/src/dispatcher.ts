import { PierError } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import type { CronJob, CronRun, CronRunPayloadSnapshot } from './model.ts';
import { isRetryableBusyError, type OnceBusyRetryPolicy } from './retry-policy.ts';
import {
  cronErrorCodeOf,
  cronErrorMessageOf,
  validateCronPermissionMode,
} from './spec-normalizer.ts';
import type { CronStoreLike } from './store-types.ts';

export interface CronRunDispatcherDeps {
  readonly store: CronStoreLike;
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
  const { store, host, now, allowElevatedPermissionModes, onceBusyRetryPolicy } = deps;
  const { job, run, payload, requestId, startMs } = input;
  const trigger = run.trigger;

  try {
    let resolvedSessionId: string | null = null;
    const resolvedRequestId: string = requestId;
    let turnFailed = false;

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

      const receipt = await host.sendSystemMessage(payload.sessionId, payload.prompt, requestId, {
        steerIfBusy: true,
        sender: { kind: 'cron', label: job.name },
      });
      resolvedSessionId = receipt.sessionId ?? payload.sessionId;
      turnFailed = receipt.turnStatus === 'failed';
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
      const receipt = await host.createSession({
        ...(payload.deviceId ? { deviceId: payload.deviceId } : {}),
        agent: payload.agent,
        cwd: payload.cwd,
        text: payload.prompt,
        requestId,
        ...(safePermissionMode ? { settings: { permissionMode: safePermissionMode } } : {}),
      });
      resolvedSessionId = receipt.sessionId ?? null;
      turnFailed = receipt.turnStatus === 'failed';
    }

    if (turnFailed) {
      throw new PierError(
        'runtime_turn_failed',
        'Prompt delivered, but target runtime reported a failed turn.',
        502,
      );
    }

    const finishMs = now();
    const finishIso = new Date(finishMs).toISOString();
    const durationMs = Math.max(0, finishMs - startMs);

    if (store.isClosed()) {
      return {
        job,
        run: {
          ...run,
          status: 'succeeded',
          sessionId: resolvedSessionId,
          requestId: resolvedRequestId,
          finishedAt: finishIso,
          durationMs,
        },
      };
    }

    const settlement = await store.settleRunningRun({
      runId: run.id,
      status: 'succeeded',
      sessionId: resolvedSessionId,
      requestId: resolvedRequestId,
      finishedAt: finishIso,
      durationMs,
      error: null,
      incrementRunCount: true,
      ...(trigger === 'schedule' && job.kind === 'once'
        ? { onceLifecycle: 'finalize' as const }
        : {}),
      resetRetryCount: true,
    });
    const finishedRun = settlement.run ?? run;
    const updatedJob = settlement.job ?? job;
    if (settlement.settled) {
      emitCronRunEvent(host, 'job.succeeded', updatedJob, finishedRun);
      host.notifyWorkspaceChange();
    }
    return { job: updatedJob, run: finishedRun };
  } catch (err) {
    const finishMs = now();
    const finishIso = new Date(finishMs).toISOString();
    const durationMs = Math.max(0, finishMs - startMs);
    const errorMsg = cronErrorMessageOf(err);
    const errorCode = cronErrorCodeOf(err);

    const retryableBusy =
      job.kind === 'once' && payload.targetMode === 'existing-session' && isRetryableBusyError(err);
    const canRetryOnceBusy = trigger === 'schedule' && retryableBusy;
    const preserveRetryingManualBusy = trigger === 'manual' && retryableBusy && job.retryCount > 0;

    if (store.isClosed()) {
      host.log('warn', 'pier.cron.run_failed', {
        jobId: job.id,
        runId: run.id,
        trigger,
        code: errorCode,
      });
      return {
        job,
        run: {
          ...run,
          status: 'failed',
          finishedAt: finishIso,
          durationMs,
          error: errorMsg,
        },
      };
    }

    const settlement = await store.settleRunningRun({
      runId: run.id,
      status: 'failed',
      finishedAt: finishIso,
      durationMs,
      error: errorMsg,
      incrementRunCount: !preserveRetryingManualBusy,
      ...(canRetryOnceBusy
        ? {
            onceLifecycle: 'retry_or_abort' as const,
            onceBusyRetry: {
              ...onceBusyRetryPolicy,
              rawError: errorMsg,
            },
          }
        : trigger === 'schedule' && job.kind === 'once'
          ? { onceLifecycle: 'finalize' as const }
          : {}),
    });
    const failedRun = settlement.run ?? run;
    const updatedJob = settlement.job ?? job;
    if (settlement.retryScheduled) {
      host.log('info', 'pier.cron.once_busy_retry_scheduled', {
        jobId: job.id,
        runId: run.id,
        code: errorCode,
        retryCount: updatedJob.retryCount,
        nextRunAt: updatedJob.nextRunAt,
      });
    } else {
      host.log('warn', 'pier.cron.run_failed', {
        jobId: job.id,
        runId: run.id,
        trigger,
        code: errorCode,
      });
    }
    if (settlement.settled) {
      emitCronRunEvent(host, 'job.failed', updatedJob, failedRun, {
        retryScheduled: settlement.retryScheduled,
      });
      host.notifyWorkspaceChange();
    }
    return { job: updatedJob, run: failedRun };
  }
}
