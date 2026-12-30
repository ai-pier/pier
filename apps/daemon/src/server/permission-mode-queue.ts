import type { SessionPermissionLockContext } from '../storage/types.ts';

export interface PermissionModeQueueContext {
  /** Monotonic arrival sequence assigned synchronously when entering the session queue. */
  readonly sequence: number;
  /** Latest arrival sequence queued for this session. */
  getLatestSequence(): number;
  /** Verify any backing cross-instance lock transaction is still active before mutating runtime. */
  assertLockHeld(): Promise<void>;
}

export type SessionPermissionLockRunner = <T>(
  sessionId: string,
  task: (ctx?: SessionPermissionLockContext) => Promise<T>,
) => Promise<T>;

/**
 * Per-session FIFO serial execution queue for live permission-mode switches.
 * Guarantees that concurrent switches on the same session execute their runtime
 * update and durable journal persistence strictly in arrival order within a Hub
 * instance, and composes with a shared cross-instance lock (e.g. PostgreSQL
 * `pg_advisory_xact_lock` transaction) when multiple Hub replicas share the same store.
 */
export class SessionPermissionModeQueue {
  private readonly queues = new Map<string, Promise<void>>();
  private readonly latestSequences = new Map<string, number>();
  private readonly crossInstanceLock?: SessionPermissionLockRunner;

  constructor(crossInstanceLock?: SessionPermissionLockRunner) {
    this.crossInstanceLock = crossInstanceLock;
  }

  async run<T>(
    sessionId: string,
    task: (ctx: PermissionModeQueueContext) => Promise<T>,
  ): Promise<T> {
    const key = sessionId.trim();
    const sequence = (this.latestSequences.get(key) ?? 0) + 1;
    this.latestSequences.set(key, sequence);

    const previous = this.queues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.queues.set(key, tail);

    await previous;
    try {
      const makeCtx = (lockCtx?: SessionPermissionLockContext): PermissionModeQueueContext => ({
        sequence,
        getLatestSequence: () => this.latestSequences.get(key) ?? sequence,
        assertLockHeld: () => lockCtx?.assertLockHeld() ?? Promise.resolve(),
      });
      if (this.crossInstanceLock) {
        return await this.crossInstanceLock(key, (lockCtx) => task(makeCtx(lockCtx)));
      }
      return await task(makeCtx());
    } finally {
      release();
      if (this.queues.get(key) === tail) {
        this.queues.delete(key);
        this.latestSequences.delete(key);
      }
    }
  }
}
