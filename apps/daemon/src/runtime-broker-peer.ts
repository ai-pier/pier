import type { Socket } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { PierError } from '@ai-pier/core';
import {
  deserializePierError,
  serializePierError,
  type BrokerHostRequest,
  type BrokerMessage,
  type BrokerRequest,
  type WireError,
} from './runtime-broker-protocol.ts';

type Frame =
  | (BrokerMessage & { id?: number })
  | { id: number; result?: unknown; error?: WireError };

export class BrokerPeer {
  private nextId = 0;
  private readonly pending = new Map<
    number,
    { resolve(value: unknown): void; reject(error: unknown): void }
  >();
  private closed?: Error;
  readonly socket: Socket;

  get isClosed(): boolean {
    return this.closed !== undefined;
  }

  constructor(socket: Socket, receive: (message: BrokerMessage) => Promise<unknown>) {
    this.socket = socket;
    const decoder = new StringDecoder('utf8');
    let parts: string[] = [];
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
          if (start < text.length) parts.push(start === 0 ? text : text.slice(start));
          return;
        }
        const tail = text.slice(start, nl);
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
    // Frame strictly on LF (ignoring optional CR) so legal Unicode U+2028/U+2029 never split frames.
    socket.on('data', (chunk: Buffer) => {
      pushText(decoder.write(chunk));
    });
    socket.on('end', () => {
      pushText(decoder.end());
      if (parts.length > 0) {
        const raw = parts.join('');
        parts = [];
        emitLine(raw);
      }
    });
  }

  private encodeFrame(frame: Frame): string {
    const json = JSON.stringify(frame);
    if (json.indexOf('\u2028') === -1 && json.indexOf('\u2029') === -1) {
      return json + '\n';
    }
    return json.replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029') + '\n';
  }

  send(frame: Frame) {
    if (!this.closed && this.socket.writable) {
      this.socket.write(this.encodeFrame(frame));
    }
  }

  request<T>(
    request: BrokerRequest | BrokerHostRequest,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T> {
    if (this.closed) return Promise.reject(this.closed);
    if (options?.signal?.aborted) {
      return Promise.reject(
        options.signal.reason ?? new PierError('aborted', '运行时调用已取消。', 499),
      );
    }
    if (!this.socket.writable || this.socket.destroyed) {
      this.disconnect();
      return Promise.reject(this.closed);
    }
    const id = ++this.nextId;
    let payload: string;
    try {
      payload = this.encodeFrame({ ...request, id });
    } catch (error) {
      return Promise.reject(error);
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
      if (!this.closed && this.socket.writable) {
        this.socket.write(payload);
      } else {
        this.pending.delete(id);
        clear();
        this.disconnect();
        reject(this.closed);
      }
    });
  }

  disconnect(
    error: Error = new PierError('delivery_unknown', '运行时托管连接已中断，请核对原会话。', 502),
  ) {
    if (this.closed) return;
    this.closed = error;
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
    this.socket.destroySoon();
  }
}
