import type { Socket } from 'node:net';
import { PierError } from '@ai-pier/core';
import { GRACEFUL_SHUTDOWN_PROBE_TIMEOUT_MS } from './runtime-broker-protocol.ts';

/**
 * U23 replacement state machine for a detached runtime broker whose build or
 * runtime-module fingerprints no longer match the connecting daemon.
 *
 * The broker keeps serving read/list/create/fork traffic for healthy registered
 * runtimes while stale (only explicitly removed runtimes are blocked with
 * `runtime_reload_required`). Replacement is attempted as soon
 * as the client has no tracked active operation: immediately on attach when
 * idle, otherwise when the active set drains. A broker-side `runtime_busy`
 * rejection re-arms a bounded delayed retry so a long native turn does not pin
 * the stale broker forever. Every new attach re-evaluates staleness, so a
 * daemon restart also converges without persisted state.
 */
export interface BrokerReplacementActions {
  /** Whether the client currently tracks in-flight operations. */
  hasActiveOperations(): boolean;
  /** Optional guard returning false while unexpected-disconnect recovery owns the link. */
  canReplace?(): boolean;
  /** Graceful shutdown request; rejects `runtime_busy` while the broker is busy. */
  requestShutdown(timeoutMs: number): Promise<unknown>;
  /** Launch/open a fresh broker socket after the stale one exited. */
  relaunchSocket(): Promise<Socket>;
  /** Swap the client onto the fresh socket and complete the attach handshake. */
  adoptSocket(socket: Socket): Promise<void>;
  /** Invoked synchronously when a real replacement attempt starts. */
  onAttemptStart?: () => void;
  /** Invoked when an attempt settles (replaced, deferred busy, or failed). */
  onAttemptEnd?: () => void;
}

export type BrokerReplacementOutcome = 'replaced' | 'busy' | 'deferred' | 'not-stale' | 'in-flight';

const BUSY_RETRY_DELAY_MS = 2_000;

export class BrokerReplacement {
  /** Staleness detected at the latest attach; cleared after a successful replace. */
  pending = false;
  private running = false;
  private deferredLogged = false;
  private retryTimer: NodeJS.Timeout | undefined;
  private readonly retryDelayMs: number;
  private readonly actions: BrokerReplacementActions;

  constructor(actions: BrokerReplacementActions, retryDelayMs: number = BUSY_RETRY_DELAY_MS) {
    this.actions = actions;
    this.retryDelayMs = retryDelayMs;
  }

  get isRunning(): boolean {
    return this.running;
  }

  cancelPendingRetry(): void {
    this.cancelRetry();
  }

  markStale(): void {
    this.pending = true;
  }

  /** Record once per staleness cycle that replacement was deferred to protect active turns. */
  noteDeferred(reason: 'active_operations' | 'runtime_busy'): void {
    if (!this.pending || this.deferredLogged) return;
    this.deferredLogged = true;
    console.info(
      `[ai-pier] runtime broker reload deferred (${reason}); active turns stay untouched and broker will replace automatically once idle.`,
    );
  }

  /**
   * The broker rejected a graceful shutdown with `runtime_busy` even though the
   * client's own active set looked empty (the broker may still track work it
   * did not replay). Arm the bounded delayed retry instead of pinning the stale
   * broker until the next attach.
   */
  notifyBusy(): void {
    if (!this.pending || this.running) return;
    this.noteDeferred('runtime_busy');
    this.scheduleRetry();
  }

  clear(): void {
    this.pending = false;
    this.deferredLogged = false;
    this.cancelRetry();
  }

  /**
   * Try to replace now. Returns `deferred` when busy and a retry has been
   * scheduled, `busy` when the client active set is still non-empty, and
   * `replaced` after a fresh broker was adopted.
   */
  async tryReplace(): Promise<BrokerReplacementOutcome> {
    if (!this.pending) return 'not-stale';
    if (this.running) return 'in-flight';
    if (this.actions.canReplace && !this.actions.canReplace()) return 'busy';
    if (this.actions.hasActiveOperations()) return 'busy';
    this.running = true;
    this.actions.onAttemptStart?.();
    try {
      try {
        await this.actions.requestShutdown(GRACEFUL_SHUTDOWN_PROBE_TIMEOUT_MS);
      } catch (error) {
        if (error instanceof PierError && error.code === 'runtime_busy') {
          this.noteDeferred('runtime_busy');
          this.scheduleRetry();
          return 'deferred';
        }
        throw error;
      }
      const socket = await this.actions.relaunchSocket();
      await this.actions.adoptSocket(socket);
      this.pending = false;
      this.deferredLogged = false;
      this.cancelRetry();
      return 'replaced';
    } finally {
      this.running = false;
      this.actions.onAttemptEnd?.();
    }
  }

  /** Called when the tracked active set may have drained. */
  onActiveDrained(): void {
    if (
      this.pending &&
      !this.running &&
      (!this.actions.canReplace || this.actions.canReplace()) &&
      !this.actions.hasActiveOperations()
    ) {
      void this.tryReplace().catch(() => {
        // The next drain event or attach retries; a failed replacement must not
        // reject an operation settlement path.
      });
    }
  }

  dispose(): void {
    this.cancelRetry();
    this.pending = false;
  }

  private scheduleRetry(): void {
    this.cancelRetry();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.tryReplace().catch(() => undefined);
    }, this.retryDelayMs);
    this.retryTimer.unref?.();
  }

  private cancelRetry(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
  }
}
