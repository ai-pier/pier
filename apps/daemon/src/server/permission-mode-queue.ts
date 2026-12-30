export interface PermissionModeQueueContext {
  /** Monotonic arrival sequence assigned synchronously when entering the session queue. */
  readonly sequence: number;
  /** Latest arrival sequence queued for this session. */
  getLatestSequence(): number;
}

/**
 * Per-session FIFO serial execution queue for live permission-mode switches.
 * Guarantees that concurrent switches on the same session execute their runtime
 * update and durable journal persistence strictly in arrival order without
 * blocking independent sessions or leaking idle map entries.
 */
export class SessionPermissionModeQueue {
  private readonly queues = new Map<string, Promise<void>>();
  private readonly latestSequences = new Map<string, number>();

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
      return await task({
        sequence,
        getLatestSequence: () => this.latestSequences.get(key) ?? sequence,
      });
    } finally {
      release();
      if (this.queues.get(key) === tail) {
        this.queues.delete(key);
        this.latestSequences.delete(key);
      }
    }
  }
}
