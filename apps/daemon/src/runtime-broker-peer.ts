import type { Socket } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { PierError } from '@ai-pier/core';
import {
  BrokerPreDeliveryDetachedError,
  deserializePierError,
  serializePierError,
  writeMethods,
  type BrokerHostRequest,
  type BrokerMessage,
  type BrokerRequest,
  type WireError,
} from './runtime-broker-protocol.ts';

export const DEFAULT_MAX_IPC_FRAME_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_IPC_QUEUED_BYTES = 32 * 1024 * 1024;
export const DEFAULT_MAX_IPC_INBOUND_LINE_BYTES = 32 * 1024 * 1024;

const WIRE_RESPONSE_ID_PLACEHOLDER = 999_999_999;

export function escapeBrokerWireJson(json: string): string {
  return json.indexOf('\u2028') === -1 && json.indexOf('\u2029') === -1
    ? json
    : json.replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

/** Measure exact UTF-8 wire bytes of an already-serialized JSON value matching `BrokerPeer` escaping. */
export function measureBrokerWireJsonBytes(json: string): number {
  return Buffer.byteLength(escapeBrokerWireJson(json), 'utf8');
}

/**
 * Single-source-of-truth wire frame encoder matching `BrokerPeer`'s NDJSON framing
 * (including `\u2028`/`\u2029` escaping and trailing LF) so server-side replay/attach
 * budgeting measures the exact UTF-8 bytes sent over the socket.
 */
export function encodeBrokerWireFrame(frame: unknown): { payload: string; bytes: number } {
  const payload = escapeBrokerWireJson(JSON.stringify(frame)) + '\n';
  return { payload, bytes: Buffer.byteLength(payload, 'utf8') };
}

/** Measure exact UTF-8 wire bytes of a correlated `{ id, result }` broker response frame. */
export function measureBrokerResponseFrameBytes(result: unknown): number {
  return encodeBrokerWireFrame({ id: WIRE_RESPONSE_ID_PLACEHOLDER, result }).bytes;
}

export interface BrokerPeerOptions {
  /** Maximum UTF-8 byte length of a single outbound frame (default 16 MiB). */
  maxFrameBytes?: number;
  /** Maximum total UTF-8 bytes buffered in the outbound write queue before tripping backpressure (default 32 MiB). */
  maxQueuedBytes?: number;
  /** Maximum buffered bytes for a single inbound NDJSON line before disconnecting (default 32 MiB). */
  maxInboundLineBytes?: number;
}

export interface BrokerPeerBackpressureStats {
  queuedFrames: number;
  queuedBytes: number;
  waitingDrain: boolean;
  backpressureEvents: number;
  rejectedOversizedFrames: number;
  rejectedBackpressureFrames: number;
  maxFrameBytesObserved: number;
}

type Frame =
  | (BrokerMessage & { id?: number })
  | { id: number; result?: unknown; error?: WireError };

interface QueuedFrame {
  payload: string;
  bytes: number;
}

export class BrokerPeer {
  private nextId = 0;
  private readonly pending = new Map<
    number,
    { resolve(value: unknown): void; reject(error: unknown): void; isWrite: boolean }
  >();
  private readonly maxFrameBytes: number;
  private readonly maxQueuedBytes: number;
  private readonly maxInboundLineBytes: number;
  private readonly writeQueue: QueuedFrame[] = [];
  private queuedBytes = 0;
  private waitingDrain = false;
  private backpressureEvents = 0;
  private rejectedOversizedFrames = 0;
  private rejectedBackpressureFrames = 0;
  private maxFrameBytesObserved = 0;
  private closed?: Error;
  private closedRead?: Error;
  readonly socket: Socket;

  get isClosed(): boolean {
    return this.closed !== undefined;
  }

  getBackpressureStats(): BrokerPeerBackpressureStats {
    return {
      queuedFrames: this.writeQueue.length,
      queuedBytes: this.queuedBytes,
      waitingDrain: this.waitingDrain,
      backpressureEvents: this.backpressureEvents,
      rejectedOversizedFrames: this.rejectedOversizedFrames,
      rejectedBackpressureFrames: this.rejectedBackpressureFrames,
      maxFrameBytesObserved: this.maxFrameBytesObserved,
    };
  }

  constructor(
    socket: Socket,
    receive: (message: BrokerMessage) => Promise<unknown>,
    options: BrokerPeerOptions = {},
  ) {
    this.socket = socket;
    this.maxFrameBytes = Math.max(
      1024,
      Math.trunc(options.maxFrameBytes ?? DEFAULT_MAX_IPC_FRAME_BYTES),
    );
    this.maxQueuedBytes = Math.max(
      this.maxFrameBytes,
      Math.trunc(options.maxQueuedBytes ?? DEFAULT_MAX_IPC_QUEUED_BYTES),
    );
    this.maxInboundLineBytes = Math.max(
      1024,
      Math.trunc(options.maxInboundLineBytes ?? DEFAULT_MAX_IPC_INBOUND_LINE_BYTES),
    );

    const decoder = new StringDecoder('utf8');
    let parts: string[] = [];
    let inboundBytes = 0;
    const handleLine = (line: string) => {
      if (!line) return;
      let frame: Frame;
      try {
        frame = JSON.parse(line);
        if (!frame || typeof frame !== 'object') throw new Error('Invalid frame');
      } catch {
        socket.destroy();
        return;
      }
      if ('method' in frame) {
        const { id } = frame;
        void receive(frame).then(
          (result) => {
            if (id !== undefined) this.send({ id, result });
          },
          (error) => {
            if (id === undefined) socket.destroy();
            else this.send({ id, error: serializePierError(error) });
          },
        );
      } else {
        const waiter = this.pending.get(frame.id);
        this.pending.delete(frame.id);
        if (frame.error) waiter?.reject(deserializePierError(frame.error));
        else waiter?.resolve(frame.result);
      }
    };
    const emitLine = (raw: string) => {
      handleLine(raw.endsWith('\r') ? raw.slice(0, -1) : raw);
    };
    // Scan only each newly decoded chunk in O(N) so multi-megabyte JSON lines never flatten O(N^2).
    const pushText = (text: string) => {
      if (!text) return;
      let start = 0;
      for (;;) {
        const nl = text.indexOf('\n', start);
        if (nl < 0) {
          if (start < text.length) {
            const tail = start === 0 ? text : text.slice(start);
            inboundBytes += Buffer.byteLength(tail, 'utf8');
            if (inboundBytes > this.maxInboundLineBytes) {
              this.disconnect(
                new PierError('ipc_frame_too_large', '运行时 IPC 单帧超过安全上限。', 413),
                { immediate: true },
              );
              return;
            }
            parts.push(tail);
          }
          return;
        }
        const tail = text.slice(start, nl);
        const lineBytes = inboundBytes + Buffer.byteLength(tail, 'utf8');
        if (lineBytes > this.maxInboundLineBytes) {
          this.disconnect(
            new PierError('ipc_frame_too_large', '运行时 IPC 单帧超过安全上限。', 413),
            { immediate: true },
          );
          return;
        }
        inboundBytes = 0;
        if (parts.length > 0) {
          parts.push(tail);
          const raw = parts.join('');
          parts = [];
          emitLine(raw);
        } else {
          emitLine(tail);
        }
        start = nl + 1;
      }
    };
    socket.on('error', () => socket.destroy());
    socket.on('close', () => this.disconnect());
    socket.on('drain', () => this.flushWriteQueue());
    // Frame strictly on LF (ignoring optional CR) so legal Unicode U+2028/U+2029 never split frames.
    socket.on('data', (chunk: Buffer) => {
      pushText(decoder.write(chunk));
    });
    socket.on('end', () => {
      pushText(decoder.end());
      if (parts.length > 0) {
        const raw = parts.join('');
        parts = [];
        inboundBytes = 0;
        emitLine(raw);
      }
    });
  }

  private encodeFrame(frame: Frame): { payload: string; bytes: number } {
    const encoded = encodeBrokerWireFrame(frame);
    if (encoded.bytes > this.maxFrameBytesObserved) this.maxFrameBytesObserved = encoded.bytes;
    return encoded;
  }

  private flushWriteQueue(): void {
    this.waitingDrain = false;
    while (this.writeQueue.length > 0 && !this.closed && this.socket.writable) {
      const next = this.writeQueue.shift()!;
      this.queuedBytes -= next.bytes;
      const ok = this.socket.write(next.payload);
      if (!ok) {
        this.waitingDrain = true;
        this.backpressureEvents += 1;
        return;
      }
    }
  }

  private enqueueWrite(payload: string, bytes: number): boolean {
    if (this.closed || !this.socket.writable) return false;
    if (this.waitingDrain || this.writeQueue.length > 0) {
      if (this.queuedBytes + bytes > this.maxQueuedBytes) {
        this.rejectedBackpressureFrames += 1;
        return false;
      }
      this.writeQueue.push({ payload, bytes });
      this.queuedBytes += bytes;
      return true;
    }
    const ok = this.socket.write(payload);
    if (!ok) {
      this.waitingDrain = true;
      this.backpressureEvents += 1;
    }
    return true;
  }

  private sendBoundedTerminalError(
    id: number,
    code: string,
    message: string,
    status: number,
  ): void {
    const errFrame = this.encodeFrame({
      id,
      error: { code, message, status },
    });
    if (
      errFrame.bytes > this.maxFrameBytes ||
      !this.enqueueWrite(errFrame.payload, errFrame.bytes)
    ) {
      // Cannot deliver even a bounded terminal error frame (e.g. write queue saturated);
      // tear down the socket immediately so no correlated in-flight request can hang forever.
      this.disconnect(
        new PierError('ipc_backpressure', '运行时 IPC 无法发送终态错误响应，已断开连接。', 503),
        { immediate: true },
      );
    }
  }

  send(frame: Frame) {
    if (this.closed || !this.socket.writable) return;
    const responseId = !('method' in frame) && 'id' in frame ? frame.id : undefined;
    let encoded: { payload: string; bytes: number };
    try {
      encoded = this.encodeFrame(frame);
    } catch (error) {
      if (responseId !== undefined) {
        this.sendBoundedTerminalError(
          responseId,
          'runtime_unavailable',
          '运行时响应载荷无法序列化。',
          502,
        );
      } else {
        this.disconnect(
          error instanceof Error
            ? error
            : new PierError('runtime_unavailable', '运行时通知载荷无法序列化。', 502),
          { immediate: true },
        );
      }
      return;
    }
    if (encoded.bytes > this.maxFrameBytes) {
      this.rejectedOversizedFrames += 1;
      if (responseId !== undefined) {
        // Uniformly replace ANY oversized correlated response (normal result OR error frame)
        // with a bounded 413 frame so callers never hang on an unacknowledged request ID.
        this.sendBoundedTerminalError(
          responseId,
          'ipc_frame_too_large',
          '运行时响应载荷超过 IPC 单帧上限。',
          413,
        );
      }
      return;
    }
    if (!this.enqueueWrite(encoded.payload, encoded.bytes)) {
      this.disconnect(
        new PierError('ipc_backpressure', '运行时 IPC 发送队列背压超限，已断开慢对端。', 503),
        { immediate: true },
      );
    }
  }

  request<T>(
    request: BrokerRequest | BrokerHostRequest,
    options?: { timeoutMs?: number; signal?: AbortSignal; isWrite?: boolean },
  ): Promise<T> {
    if (this.closed) return Promise.reject(this.closedRead ?? this.closed);
    if (options?.signal?.aborted) {
      return Promise.reject(
        options.signal.reason ?? new PierError('aborted', '运行时调用已取消。', 499),
      );
    }
    if (!this.socket.writable || this.socket.destroyed) {
      this.disconnect();
      return Promise.reject(this.closedRead ?? this.closed);
    }
    const isWrite =
      options?.isWrite ??
      (request.method === 'broker.call' && writeMethods.has(request.call.method));
    const id = ++this.nextId;
    let encoded: { payload: string; bytes: number };
    try {
      encoded = this.encodeFrame({ ...request, id });
    } catch (error) {
      return Promise.reject(error);
    }
    if (encoded.bytes > this.maxFrameBytes) {
      this.rejectedOversizedFrames += 1;
      return Promise.reject(
        new PierError('ipc_frame_too_large', '运行时请求载荷超过 IPC 单帧上限。', 413),
      );
    }
    if (this.waitingDrain && this.queuedBytes + encoded.bytes > this.maxQueuedBytes) {
      this.rejectedBackpressureFrames += 1;
      return Promise.reject(
        new PierError('ipc_backpressure', '运行时 IPC 发送队列背压超限，请稍后重试。', 503),
      );
    }
    const timeoutMs = options?.timeoutMs;
    const signal = options?.signal;
    return new Promise<T>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      let onAbort: (() => void) | undefined;
      const clear = () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
          onAbort = undefined;
        }
      };
      this.pending.set(id, {
        isWrite,
        resolve: (value) => {
          clear();
          resolve(value as T);
        },
        reject: (error) => {
          clear();
          reject(error);
        },
      });
      if (signal) {
        onAbort = () => {
          if (!this.pending.delete(id)) return;
          clear();
          reject(signal.reason ?? new PierError('aborted', '运行时调用已取消。', 499));
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (timeoutMs && timeoutMs > 0) {
        timer = setTimeout(() => {
          timer = undefined;
          if (!this.pending.delete(id)) return;
          clear();
          reject(new PierError('runtime_timeout', '运行时托管请求超时。', 504));
        }, timeoutMs);
        timer.unref();
      }
      if (!this.enqueueWrite(encoded.payload, encoded.bytes)) {
        this.pending.delete(id);
        clear();
        if (this.closed) {
          reject(this.closedRead ?? this.closed);
        } else {
          reject(
            new PierError('ipc_backpressure', '运行时 IPC 发送队列背压超限，请稍后重试。', 503),
          );
        }
      }
    });
  }

  disconnect(
    writeError?: Error,
    readErrorOrOptions?: Error | { immediate?: boolean },
    maybeOptions?: { immediate?: boolean },
  ) {
    if (this.closed) return;
    const hasExplicitWriteError = writeError !== undefined;
    const effectiveWriteError =
      writeError ?? new PierError('delivery_unknown', '运行时托管连接已中断，请核对原会话。', 502);
    const hasExplicitReadError = readErrorOrOptions instanceof Error;
    const effectiveReadError = hasExplicitReadError
      ? readErrorOrOptions
      : hasExplicitWriteError
        ? effectiveWriteError
        : new BrokerPreDeliveryDetachedError('运行时托管连接已中断，请稍后重试。');
    const options = hasExplicitReadError ? maybeOptions : readErrorOrOptions;
    this.closed = effectiveWriteError;
    this.closedRead = effectiveReadError;
    this.writeQueue.length = 0;
    this.queuedBytes = 0;
    this.waitingDrain = false;
    for (const waiter of this.pending.values()) {
      waiter.reject(waiter.isWrite ? effectiveWriteError : effectiveReadError);
    }
    this.pending.clear();
    if (options?.immediate) this.socket.destroy();
    else this.socket.destroySoon();
  }
}
