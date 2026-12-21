import type { Socket } from 'node:net';

/**
 * Single-flight unexpected-disconnect recovery for RuntimeBrokerClient.
 *
 * When the detached broker exits unexpectedly (e.g. external `runtime stop --force`,
 * crash, or OOM), in-flight requests on the old socket reject with `delivery_unknown`
 * and are never retried. This state machine gates subsequent requests behind the
 * client's handoff barrier while launching/attaching a fresh broker with bounded
 * exponential backoff, without interfering with planned `BrokerReplacement` swaps
 * or leaking timers on shutdown.
 */
export interface BrokerReconnectActions {
  /** Whether a planned BrokerReplacement attempt is currently running. */
  isReplacementRunning(): boolean;
  /** Cancel any pending BrokerReplacement retry timer before reconnecting. */
  cancelReplacementRetry?(): void;
  /** Whether the client's current peer socket is closed. */
  isPeerClosed(): boolean;
  /** Launch or open a fresh broker socket. */
  relaunchSocket(): Promise<Socket>;
  /** Swap the client onto the fresh socket and complete the attach handshake. */
  adoptSocket(socket: Socket): Promise<void>;
  /** Acquire the client's handoff gate; returns an idempotent release callback. */
  acquireHandoff(): () => void;
  /** Invoked once the client has cleanly adopted a live broker socket. */
  onReconnected?: () => void;
  /** Invoked when a reconnect attempt fails and exponential backoff is scheduled. */
  onAttemptFailed?: (error: unknown, nextDelayMs: number) => void;
}

export interface BrokerReconnectOptions {
  baseDelayMs?: number;
  maxDelayMs?: number;
}

const DEFAULT_BASE_DELAY_MS = 200;
const DEFAULT_MAX_DELAY_MS = 10_000;

export class BrokerReconnect {
  private disconnected = false;
  private running = false;
  private disposed = false;
  private attempt = 0;
  private retryTimer: NodeJS.Timeout | undefined;
  private inFlight: Promise<boolean> | undefined;
  private activeReleaseHandoff: (() => void) | undefined;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly actions: BrokerReconnectActions;

  constructor(actions: BrokerReconnectActions, options: BrokerReconnectOptions = {}) {
    this.actions = actions;
    this.baseDelayMs = Math.max(1, options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS);
    this.maxDelayMs = Math.max(this.baseDelayMs, options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS);
  }

  get isDisconnected(): boolean {
    return this.disconnected;
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Record that the active broker socket closed unexpectedly and schedule recovery. */
  markDisconnected(options?: { immediate?: boolean }): void {
    if (this.disposed) return;
    this.disconnected = true;
    if (this.actions.isReplacementRunning()) return;
    this.actions.cancelReplacementRetry?.();
    if (options?.immediate === false) {
      if (!this.running && !this.retryTimer) this.scheduleRetry(this.nextBackoffMs());
      return;
    }
    void this.trigger();
  }

  /** Clear disconnected state after an external path (e.g. BrokerReplacement) adopted a live socket. */
  markConnected(): void {
    this.disconnected = false;
    this.attempt = 0;
    this.cancelRetry();
  }

  /**
   * Hand off to reconnect if a planned replacement attempt finished while the
   * current peer is closed (for example, `requestShutdown` closed the old broker
   * or an external kill interrupted shutdown, and `relaunchSocket` subsequently failed).
   */
  onReplacementFinished(peerClosed: boolean): void {
    if (this.disposed || !peerClosed) return;
    this.markDisconnected({ immediate: false });
  }

  /**
   * On-demand recovery hook for incoming requests: joins any in-flight reconnect
   * or cancels a waiting backoff timer to attempt recovery immediately.
   */
  ensureConnected(): Promise<boolean> | undefined {
    if (this.disposed || !this.disconnected) return undefined;
    if (this.actions.isReplacementRunning()) return undefined;
    return this.trigger();
  }

  /** Single-flight reconnect attempt behind the handoff gate. */
  trigger(): Promise<boolean> {
    if (this.disposed || !this.disconnected) return Promise.resolve(false);
    if (this.inFlight) return this.inFlight;
    if (this.actions.isReplacementRunning()) return Promise.resolve(false);

    this.cancelRetry();
    this.running = true;
    const releaseHandoff = this.actions.acquireHandoff();
    this.activeReleaseHandoff = releaseHandoff;
    const release = () => {
      if (this.activeReleaseHandoff === releaseHandoff) this.activeReleaseHandoff = undefined;
      releaseHandoff();
    };

    const run = (async (): Promise<boolean> => {
      let nextSocket: Socket | undefined;
      try {
        nextSocket = await this.actions.relaunchSocket();
        if (this.disposed) {
          nextSocket.destroy();
          return false;
        }
        const adopted = nextSocket;
        nextSocket = undefined;
        await this.actions.adoptSocket(adopted);
        if (this.disposed) return false;
        if (this.actions.isPeerClosed()) {
          throw new Error('重连后的运行时托管连接已中断。');
        }
        this.disconnected = false;
        this.attempt = 0;
        this.cancelRetry();
        this.actions.onReconnected?.();
        return true;
      } catch (error) {
        nextSocket?.destroy();
        if (this.disposed) return false;
        const delayMs = this.nextBackoffMs();
        this.attempt += 1;
        this.actions.onAttemptFailed?.(error, delayMs);
        this.scheduleRetry(delayMs);
        return false;
      } finally {
        this.running = false;
        this.inFlight = undefined;
        release();
      }
    })();

    this.inFlight = run;
    return run;
  }

  dispose(): void {
    this.disposed = true;
    this.disconnected = false;
    this.cancelRetry();
    const release = this.activeReleaseHandoff;
    this.activeReleaseHandoff = undefined;
    release?.();
  }

  private nextBackoffMs(): number {
    const raw = this.baseDelayMs * 2 ** Math.min(this.attempt, 16);
    return Math.min(this.maxDelayMs, raw);
  }

  private scheduleRetry(delayMs: number): void {
    this.cancelRetry();
    if (this.disposed || !this.disconnected) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.trigger();
    }, delayMs);
    this.retryTimer.unref?.();
  }

  private cancelRetry(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
  }
}
