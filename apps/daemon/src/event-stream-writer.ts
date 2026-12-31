import type { FastifyBaseLogger, FastifyReply } from 'fastify';

export const DEFAULT_SSE_SLOW_CONSUMER_TIMEOUT_MS = 15_000;
/** Tight 256 KiB socket write-buffer cap so slow SSE consumers disconnect instead of stalling the shared event loop. */
export const DEFAULT_SSE_MAX_WRITABLE_BYTES = 256 * 1024;
export const DEFAULT_SSE_DURABLE_SLICE_MS = 50;

export type SseDisconnectReason =
  | 'client_closed'
  | 'server_shutdown'
  | 'unauthorized'
  | 'slow_consumer_timeout'
  | 'slow_consumer_backpressure'
  | 'heartbeat_write_timeout'
  | 'send_error';

export interface SseFrame {
  id?: string;
  event?: string;
  data: unknown;
}

export interface SseWriterOptions {
  reply: FastifyReply;
  signal: AbortSignal;
  log: FastifyBaseLogger;
  heartbeatMs: number;
  slowConsumerTimeoutMs?: number;
  maxWritableBytes?: number;
  onDisconnect: (reason: SseDisconnectReason) => void;
}

/**
 * Coordinates SSE writes with slow-consumer backpressure protection and heartbeat priority.
 *
 * - Rejects/closes connections whose underlying socket write buffer exceeds `maxWritableBytes`
 *   or whose single `reply.sse.send()` stalls beyond `slowConsumerTimeoutMs`.
 * - Tracks `lastHeartbeatAt` so long durable replay loops can interleave heartbeat frames
 *   before the 15s liveness window is missed.
 */
export class SseConnectionWriter {
  private readonly reply: FastifyReply;
  private readonly signal: AbortSignal;
  private readonly log: FastifyBaseLogger;
  private readonly heartbeatMs: number;
  private readonly slowConsumerTimeoutMs: number;
  private readonly maxWritableBytes: number;
  private readonly onDisconnect: (reason: SseDisconnectReason) => void;
  private lastHeartbeatAt = Date.now();
  private disconnectReason?: SseDisconnectReason;

  constructor(opts: SseWriterOptions) {
    this.reply = opts.reply;
    this.signal = opts.signal;
    this.log = opts.log;
    this.heartbeatMs = opts.heartbeatMs;
    this.slowConsumerTimeoutMs = Math.max(
      100,
      Math.trunc(opts.slowConsumerTimeoutMs ?? DEFAULT_SSE_SLOW_CONSUMER_TIMEOUT_MS),
    );
    this.maxWritableBytes = Math.max(
      16 * 1024,
      Math.trunc(opts.maxWritableBytes ?? DEFAULT_SSE_MAX_WRITABLE_BYTES),
    );
    this.onDisconnect = opts.onDisconnect;
  }

  get reason(): SseDisconnectReason | undefined {
    return this.disconnectReason;
  }

  msUntilNextHeartbeat(now = Date.now()): number {
    return Math.max(25, this.heartbeatMs - (now - this.lastHeartbeatAt));
  }

  isHeartbeatDue(now = Date.now()): boolean {
    return now - this.lastHeartbeatAt >= this.heartbeatMs;
  }

  async sendHeartbeatIfDue(now = Date.now()): Promise<boolean> {
    if (!this.isHeartbeatDue(now)) return true;
    const ok = await this.send({ event: 'heartbeat', data: {} }, true);
    if (ok) this.lastHeartbeatAt = Date.now();
    return ok;
  }

  async send(frame: SseFrame, isHeartbeat = false): Promise<boolean> {
    if (this.signal.aborted || !this.reply.sse.isConnected) return false;
    const writableLength = this.reply.raw.writableLength ?? 0;
    if (writableLength > this.maxWritableBytes) {
      this.tripDisconnect('slow_consumer_backpressure', {
        writableLength,
        maxWritableBytes: this.maxWritableBytes,
        event: frame.event,
      });
      return false;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutReason: SseDisconnectReason = isHeartbeat
      ? 'heartbeat_write_timeout'
      : 'slow_consumer_timeout';

    try {
      const result = await new Promise<'sent' | 'timeout'>((resolve, reject) => {
        let settled = false;
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          resolve('timeout');
        }, this.slowConsumerTimeoutMs);
        timer.unref?.();

        void this.reply.sse.send(frame).then(
          () => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            resolve('sent');
          },
          (err) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            reject(err);
          },
        );
      });
      if (result === 'timeout') {
        this.tripDisconnect(timeoutReason, {
          timeoutMs: this.slowConsumerTimeoutMs,
          writableLength: this.reply.raw.writableLength ?? 0,
          event: frame.event,
        });
        return false;
      }
      return true;
    } catch (error) {
      if (!this.signal.aborted) {
        this.tripDisconnect('send_error', {
          event: frame.event,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private tripDisconnect(reason: SseDisconnectReason, detail: Record<string, unknown>): void {
    if (this.disconnectReason) return;
    this.disconnectReason = reason;
    this.log.warn({ reason, ...detail }, 'pier.sse.disconnect');
    this.onDisconnect(reason);
    try {
      this.reply.raw.destroy();
    } catch (err) {
      this.log.debug?.({ err, reason }, 'pier.sse.destroy_ignored');
    }
  }
}
