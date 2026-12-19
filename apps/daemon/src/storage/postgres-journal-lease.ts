import { randomUUID } from 'node:crypto';
import type { SqlExecutor } from './types.ts';

/**
 * Cross-instance lease for an in-flight `pier_sends` row.
 *
 * A replica that claims an operation stamps its own instance id and a lease deadline.
 * While the agent RPC is in flight it renews the deadline on a heartbeat. Another replica
 * may only reclaim a `submitted` row that has no owner or whose lease has expired, so a
 * live peer's operation is never mistaken for an abandoned one.
 */
export const DEFAULT_JOURNAL_LEASE_DURATION_MS = 30_000;

export interface JournalLeaseOptions {
  instanceId?: string;
  leaseDurationMs?: number;
}

export interface LeaseHeartbeat {
  stop(): void;
}

export class JournalLeaseOwner {
  readonly instanceId: string;
  readonly durationMs: number;
  private readonly heartbeatMs: number;

  constructor(options: JournalLeaseOptions = {}) {
    const instanceId = options.instanceId?.trim();
    this.instanceId = instanceId ? instanceId : randomUUID();
    const durationMs = options.leaseDurationMs ?? DEFAULT_JOURNAL_LEASE_DURATION_MS;
    if (!Number.isFinite(durationMs) || durationMs < 100) {
      throw new RangeError('journal lease duration must be at least 100ms');
    }
    this.durationMs = durationMs;
    // Renew well before expiry; floor at 1ms so tests can exercise short leases.
    this.heartbeatMs = Math.max(1, Math.floor(durationMs / 3));
  }

  expiresAt(now: number = Date.now()): number {
    return now + this.durationMs;
  }

  /**
   * Start a self-scheduling heartbeat. Renewals never overlap; a renewal failure stops the
   * heartbeat and reports the error to `onError` instead of swallowing it. The lease then
   * expires naturally and becomes reclaimable, which is the safe fail-closed outcome.
   */
  startHeartbeat(renew: () => Promise<void>, onError?: (error: unknown) => void): LeaseHeartbeat {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const schedule = (delayMs: number) => {
      timer = setTimeout(() => {
        void (async () => {
          try {
            await renew();
          } catch (error) {
            if (stopped) return;
            stopped = true;
            if (timer) clearTimeout(timer);
            onError?.(error);
            return;
          }
          if (!stopped) schedule(this.heartbeatMs);
        })();
      }, delayMs);
      if (typeof timer.unref === 'function') timer.unref();
    };

    schedule(this.heartbeatMs);
    return {
      stop() {
        stopped = true;
        if (timer) clearTimeout(timer);
      },
    };
  }
}

/** Renew only this replica's still-submitted claim; a reclaimed row is never resurrected. */
export async function renewJournalSendLease(
  executor: SqlExecutor,
  sendsTable: string,
  owner: JournalLeaseOwner,
  requestId: string,
): Promise<void> {
  await executor.query(
    `UPDATE ${sendsTable}
        SET lease_expires_at = $1
      WHERE id = $2 AND state = 'submitted' AND owner_instance_id = $3`,
    [owner.expiresAt(), requestId, owner.instanceId],
  );
}

/**
 * Release this replica's lease when `dispatch()` exits cleanly while the row remains
 * `submitted` (for example after `BrokerDetachedError` hands execution off to the detached
 * broker). Clearing ownership lets a restarted replica immediately defer to its local
 * `isActive` probe instead of waiting for a stale lease to expire.
 */
export async function releaseJournalSendLease(
  executor: SqlExecutor,
  sendsTable: string,
  owner: JournalLeaseOwner,
  requestId: string,
): Promise<void> {
  await executor.query(
    `UPDATE ${sendsTable}
        SET owner_instance_id = NULL, lease_expires_at = NULL
      WHERE id = $1 AND state = 'submitted' AND owner_instance_id = $2`,
    [requestId, owner.instanceId],
  );
}
