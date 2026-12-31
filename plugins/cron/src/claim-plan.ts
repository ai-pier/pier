import { randomUUID } from 'node:crypto';
import type { CronJob } from './model.ts';
import {
  snapshotJobPayload,
  type ClaimDueOccurrenceInput,
  type ClaimDueOccurrenceResult,
  type ClaimManualRunInput,
  type ClaimManualRunResult,
} from './store-types.ts';

export type ClaimInput = ClaimDueOccurrenceInput | ClaimManualRunInput;

/** Both backends call this only after locking the job and checking its active runs. */
export function planRunClaim(job: CronJob, input: ClaimInput, running: boolean, owner: string) {
  const due = 'scheduledAt' in input ? input : undefined;
  if (due && (!job.enabled || job.nextRunAt !== due.scheduledAt)) return;
  const overlap = running || ('localOverlap' in input && input.localOverlap);
  if (due && overlap && job.kind === 'once' && job.retryCount > 0) return;

  const status = overlap ? 'skipped' : (due?.status ?? 'running');
  const error = overlap ? 'Skipped: previous run is still in progress' : (due?.error ?? null);
  const hold = !due && !overlap && job.kind === 'once' && job.enabled && job.nextRunAt !== null;
  const payload =
    status === 'running' && due?.payload !== null
      ? { ...snapshotJobPayload(job), ...(hold ? { heldNextRunAt: job.nextRunAt } : {}) }
      : null;
  const skipOnce = due && overlap && job.kind === 'once';
  return {
    enabled: skipOnce ? false : (due?.nextEnabled ?? job.enabled),
    nextRunAt: hold || skipOnce ? null : due ? due.nextRunAt : job.nextRunAt,
    increment: !overlap && due?.incrementRunCount ? 1 : 0,
    status,
    error,
    runValues: [
      randomUUID(),
      job.id,
      due ? 'schedule' : 'manual',
      status,
      status !== 'running' || job.targetMode === 'existing-session' ? job.sessionId : null,
      overlap ? null : input.operationId,
      due?.scheduledAt ?? null,
      payload ? JSON.stringify(payload) : null,
      input.startedAt,
      overlap ? input.startedAt : (due?.finishedAt ?? null),
      overlap ? 0 : (due?.durationMs ?? null),
      error,
      status === 'running' ? owner : null,
    ],
  };
}

export function manualClaimResult(result: ClaimDueOccurrenceResult): ClaimManualRunResult {
  if (!result.claimed) return { claimed: false, reason: 'not_found' };
  if (result.run.status === 'skipped') {
    return { claimed: false, reason: 'in_flight', job: result.job, run: result.run };
  }
  return result;
}
