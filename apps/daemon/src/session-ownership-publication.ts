import type { DatabaseSync } from 'node:sqlite';
import { PierError } from '@ai-pier/core';

/** Compare the inventory generation inside the same SQLite transaction that publishes it. */
export class SessionOwnershipPublicationGate {
  private checked = false;
  private readonly db: DatabaseSync;
  private readonly expectedGeneration?: () => number | undefined;
  constructor(db: DatabaseSync, expectedGeneration?: () => number | undefined) {
    this.db = db;
    this.expectedGeneration = expectedGeneration;
  }

  reset(): void {
    this.checked = false;
  }

  assert(sessionId?: string): void {
    // Ownership is device-local. Remote source publication has its own replication contract.
    if (sessionId?.startsWith('device.')) return;
    const expected = this.expectedGeneration?.();
    if (expected === undefined || this.checked) return;
    const actual = this.db
      .prepare('SELECT generation FROM session_ownership_generation WHERE id=1')
      .get()?.generation;
    if (actual !== expected)
      throw new PierError(
        'ownership_changed',
        'Session ownership changed before publication. Refresh explicitly before publishing.',
        409,
      );
    this.checked = true;
  }
}
