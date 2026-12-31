import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import type { CronStoreLike } from './store-types.ts';

// All contenders use the database clock, independent of scheduler time and host clock skew.
export const RUN_LEASE_MS = 30_000;
export const SQLITE_NOW_MS = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
export const POSTGRES_NOW_MS = 'floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint';

export type RecoveryCandidate = {
  id: string;
  job_id: string;
  wait_ms: number | string | null;
};

export class RunLeaseError extends Error {}

export async function verifyRunLease(store: CronStoreLike, runId: string) {
  let renewed: boolean;
  try {
    renewed = await store.renewRunLease(runId);
  } catch (cause) {
    throw new RunLeaseError('Could not verify cron run lease', { cause });
  }
  if (!renewed) throw new RunLeaseError('Cron run lease lost before dispatch');
}

/** Renew only while execution is active. Never overlap heartbeats on a slow connection. */
export function keepRunLease(store: CronStoreLike, host: PierPluginServerHost, runId: string) {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  async function heartbeat() {
    try {
      if (store.isClosed() || !(await store.renewRunLease(runId))) return;
      if (!stopped) schedule();
    } catch {
      host.log('warn', 'pier.cron.lease_renewal_failed', { runId });
    }
  }
  function schedule() {
    timer = setTimeout(heartbeat, RUN_LEASE_MS / 3);
    timer.unref();
  }
  schedule();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
