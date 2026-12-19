import { randomUUID } from 'node:crypto';
import type WebSocket from 'ws';
import { PierError } from '@ai-pier/core';
import { maxDeviceFrame } from './device-chunking.ts';
import type {
  PierDeviceStream,
  PierDeviceStreamCloseInfo,
  PierStreamControlMessage,
  PierStreamData,
} from '@ai-pier/core/plugin';

export const DEFAULT_MAX_BUFFERED_BYTES = 512 * 1024;
export const MIN_MAX_BUFFERED_BYTES = 4 * 1024;
export const MAX_MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
export const MAX_CONTROL_FRAME_BYTES = 64 * 1024;
export const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
export const DEFAULT_MAX_STREAMS_PER_DEVICE = 8;

const FRAME_BINARY = 0x01;
const FRAME_TEXT = 0x02;
const FRAME_CONTROL = 0x03;
const FRAME_FLOW = 0x04;
const FLOW_PAUSE = 0x00;
const FLOW_RESUME = 0x01;

export function normalizeMaxBufferedBytes(value?: number): number {
  if (value === undefined) return DEFAULT_MAX_BUFFERED_BYTES;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < MIN_MAX_BUFFERED_BYTES ||
    value > MAX_MAX_BUFFERED_BYTES
  ) {
    throw new PierError(
      'invalid_request',
      `maxBufferedBytes 须为 ${MIN_MAX_BUFFERED_BYTES} 至 ${MAX_MAX_BUFFERED_BYTES} 之间的整数。`,
      400,
    );
  }
  return value;
}

export function normalizeIdleTimeoutMs(value?: number): number {
  if (value === undefined) return DEFAULT_IDLE_TIMEOUT_MS;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 86_400_000) {
    throw new PierError('invalid_request', 'idleTimeoutMs 须为 0 至 86400000 之间的整数。', 400);
  }
  return value;
}

export function validateStreamParams(
  params?: Record<string, unknown>,
): Readonly<Record<string, unknown>> {
  if (params === undefined) return Object.freeze({});
  const invalid = () =>
    new PierError('invalid_request', 'params 须为不超过 64 KiB 的普通 JSON 对象。', 400);
  if (!params || Object.getPrototypeOf(params) !== Object.prototype) throw invalid();
  let json: string;
  try {
    json = JSON.stringify(params, (_key, value) => {
      if (
        (typeof value === 'number' && !Number.isFinite(value)) ||
        ['function', 'symbol', 'bigint'].includes(typeof value)
      ) {
        throw invalid();
      }
      return value;
    });
  } catch {
    throw invalid();
  }
  if (Buffer.byteLength(json) > 65536) throw invalid();
  return Object.freeze(JSON.parse(json) as Record<string, unknown>);
}

function validateControlMessage(message: PierStreamControlMessage): Buffer {
  if (
    !message ||
    typeof message !== 'object' ||
    typeof message.type !== 'string' ||
    !message.type.trim() ||
    message.type.length > 128
  ) {
    throw new PierError('invalid_request', '控制消息须包含有效的 type 字段。', 400);
  }
  if (
    message.payload !== undefined &&
    (!message.payload || Object.getPrototypeOf(message.payload) !== Object.prototype)
  ) {
    throw new PierError('invalid_request', '控制消息 payload 须为普通 JSON 对象。', 400);
  }
  const encoded = Buffer.from(
    JSON.stringify({
      type: message.type,
      ...(message.payload !== undefined && { payload: message.payload }),
    }),
    'utf8',
  );
  if (encoded.byteLength > MAX_CONTROL_FRAME_BYTES) {
    throw new PierError('invalid_request', '控制消息超过 64 KiB 上限。', 400);
  }
  return encoded;
}

function encodeDataFrame(data: PierStreamData): Buffer {
  if (typeof data !== 'string' && !(data instanceof Uint8Array))
    throw new PierError('invalid_request', '数据帧须为字符串或 Uint8Array。', 400);
  const size = 1 + Buffer.byteLength(data);
  if (size > maxDeviceFrame)
    throw new PierError('payload_too_large', '数据帧超过设备链路上限，请拆分后发送。', 413);
  const frame = Buffer.allocUnsafe(size);
  frame[0] = typeof data === 'string' ? FRAME_TEXT : FRAME_BINARY;
  if (typeof data === 'string') frame.write(data, 1);
  else frame.set(data, 1);
  return frame;
}

function encodeControlFrame(message: PierStreamControlMessage): Buffer {
  const payload = validateControlMessage(message);
  const frame = Buffer.allocUnsafe(1 + payload.byteLength);
  frame[0] = FRAME_CONTROL;
  payload.copy(frame, 1);
  return frame;
}

function rawDataToBuffer(raw: WebSocket.RawData): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof ArrayBuffer) return Buffer.from(raw);
  if (Array.isArray(raw)) return Buffer.concat(raw);
  return Buffer.from(raw as Uint8Array);
}

type InboundItem =
  | { kind: 'data'; value: PierStreamData; bytes: number }
  | { kind: 'control'; value: PierStreamControlMessage; bytes: number };

export interface WebSocketDeviceStreamOptions {
  streamId: string;
  deviceId: string;
  pluginId: string;
  streamType: string;
  socket: WebSocket;
  maxBufferedBytes?: number;
  idleTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  onCleanup?: () => void;
}

/**
 * Framed duplex stream over an independent WebSocket connection with explicit
 * high-water backpressure, flow-control signaling, heartbeat, and idle reclaim.
 */
export class WebSocketDeviceStream implements PierDeviceStream {
  readonly streamId: string;
  readonly deviceId: string;
  readonly pluginId: string;
  readonly streamType: string;
  readonly maxBufferedBytes: number;

  private readonly socket: WebSocket;
  private readonly lowWaterBytes: number;
  private readonly hardLimitBytes: number;
  private readonly idleTimeoutMs: number;
  private readonly onCleanup?: () => void;

  private readonly outboundQueue: Buffer[] = [];
  private queuedBytes = 0;
  private inFlightBytes = 0;
  private peerPaused = false;
  private localPaused = false;
  private autoPausedInbound = false;
  private isBackpressured = false;
  private _closed = false;
  private closeInfo?: PierDeviceStreamCloseInfo;

  // Data and control frames use independent FIFO queues so an unread control
  // frame cannot head-of-line-block data delivery. The byte budget is the sum of
  // both queues, keeping total inbound memory strictly bounded.
  private readonly pendingData: InboundItem[] = [];
  private readonly pendingControl: InboundItem[] = [];
  private pendingDataBytes = 0;
  private pendingControlBytes = 0;
  private get pendingInboundBytes(): number {
    return this.pendingDataBytes + this.pendingControlBytes;
  }
  private pendingQueue(kind: InboundItem['kind']): InboundItem[] {
    return kind === 'data' ? this.pendingData : this.pendingControl;
  }
  private addPendingBytes(kind: InboundItem['kind'], bytes: number) {
    if (kind === 'data') this.pendingDataBytes += bytes;
    else this.pendingControlBytes += bytes;
  }
  private subtractPendingBytes(kind: InboundItem['kind'], bytes: number) {
    if (kind === 'data') this.pendingDataBytes = Math.max(0, this.pendingDataBytes - bytes);
    else this.pendingControlBytes = Math.max(0, this.pendingControlBytes - bytes);
  }

  private readonly dataListeners = new Set<(data: PierStreamData) => void>();
  private readonly controlListeners = new Set<(message: PierStreamControlMessage) => void>();
  private readonly drainListeners = new Set<() => void>();
  private readonly backpressureListeners = new Set<(paused: boolean) => void>();
  private readonly closeListeners = new Set<(info: PierDeviceStreamCloseInfo) => void>();
  private readonly drainWaiters = new Set<{
    resolve(): void;
    reject(err: Error): void;
    cleanup(): void;
  }>();

  private heartbeatTimer?: NodeJS.Timeout;
  private idleTimer?: NodeJS.Timeout;
  private alive = true;

  constructor(options: WebSocketDeviceStreamOptions) {
    this.streamId = options.streamId;
    this.deviceId = options.deviceId;
    this.pluginId = options.pluginId;
    this.streamType = options.streamType;
    this.socket = options.socket;
    this.maxBufferedBytes = normalizeMaxBufferedBytes(options.maxBufferedBytes);
    this.lowWaterBytes = Math.max(1024, Math.floor(this.maxBufferedBytes / 2));
    this.hardLimitBytes = Math.max(this.maxBufferedBytes * 2, this.maxBufferedBytes + 64 * 1024);
    this.idleTimeoutMs = normalizeIdleTimeoutMs(options.idleTimeoutMs);
    this.onCleanup = options.onCleanup;

    this.socket.on('message', (raw) => this.handleMessage(raw));
    this.socket.on('pong', () => {
      this.alive = true;
    });
    this.socket.on('error', (err) => {
      this.finalizeClose({
        code: 1011,
        reason: err.message || 'stream transport error',
        error: err,
      });
    });
    this.socket.once('close', (code, reasonBuf) => {
      const reason = reasonBuf?.length ? reasonBuf.toString('utf8') : undefined;
      this.finalizeClose({ code, reason });
    });

    const heartbeatMs = options.heartbeatIntervalMs ?? 0;
    if (heartbeatMs > 0) {
      this.heartbeatTimer = setInterval(() => {
        if (this._closed) return;
        if (!this.alive) {
          this.socket.terminate();
          this.finalizeClose({ code: 4002, reason: 'stream heartbeat timeout' });
          return;
        }
        this.alive = false;
        try {
          this.socket.ping();
        } catch {
          this.socket.terminate();
        }
      }, heartbeatMs);
      this.heartbeatTimer.unref();
    }

    this.resetIdleTimer();
  }

  get bufferedBytes(): number {
    return this.queuedBytes + Math.max(this.inFlightBytes, this.socket.bufferedAmount);
  }

  get backpressured(): boolean {
    return this.isBackpressured;
  }

  get closed(): boolean {
    return this._closed;
  }

  send(data: PierStreamData): boolean {
    if (this._closed) throw new PierError('stream_closed', '数据流已关闭。', 410);
    return this.enqueueOutbound(encodeDataFrame(data));
  }

  sendControl(message: PierStreamControlMessage): boolean {
    if (this._closed) throw new PierError('stream_closed', '数据流已关闭。', 410);
    return this.enqueueOutbound(encodeControlFrame(message));
  }

  waitForDrain(signal?: AbortSignal): Promise<void> {
    if (this._closed) {
      return Promise.reject(new PierError('stream_closed', '数据流已关闭。', 410));
    }
    if (!this.isBackpressured && !this.peerPaused && this.bufferedBytes < this.maxBufferedBytes) {
      return Promise.resolve();
    }
    if (signal?.aborted) {
      return Promise.reject(new PierError('stream_aborted', '等待数据流排空已取消。', 499));
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        this.drainWaiters.delete(waiter);
        reject(new PierError('stream_aborted', '等待数据流排空已取消。', 499));
      };
      const waiter = {
        resolve: () => {
          waiter.cleanup();
          resolve();
        },
        reject: (err: Error) => {
          waiter.cleanup();
          reject(err);
        },
        cleanup: () => {
          signal?.removeEventListener('abort', onAbort);
        },
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.drainWaiters.add(waiter);
    });
  }

  onData(listener: (data: PierStreamData) => void): () => void {
    this.dataListeners.add(listener);
    if (!this._closed && !this.localPaused && this.pendingData.length > 0) {
      queueMicrotask(() => this.drainInbound());
    }
    return () => {
      this.dataListeners.delete(listener);
    };
  }

  onControl(listener: (message: PierStreamControlMessage) => void): () => void {
    this.controlListeners.add(listener);
    if (!this._closed && !this.localPaused && this.pendingControl.length > 0) {
      queueMicrotask(() => this.drainInbound());
    }
    return () => {
      this.controlListeners.delete(listener);
    };
  }

  onDrain(listener: () => void): () => void {
    this.drainListeners.add(listener);
    return () => {
      this.drainListeners.delete(listener);
    };
  }

  onBackpressure(listener: (paused: boolean) => void): () => void {
    this.backpressureListeners.add(listener);
    return () => {
      this.backpressureListeners.delete(listener);
    };
  }

  onClose(listener: (info: PierDeviceStreamCloseInfo) => void): () => void {
    if (this._closed) {
      listener(this.closeInfo ?? {});
      return () => {};
    }
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  pause(): void {
    if (this._closed || this.localPaused) return;
    this.localPaused = true;
    this.sendFlowSignal(true);
  }

  resume(): void {
    if (this._closed || !this.localPaused) return;
    this.localPaused = false;
    this.drainInbound();
    if (!this.autoPausedInbound) {
      this.resumeUnderlyingSocket();
      this.sendFlowSignal(false);
    }
  }

  close(code = 1000, reason?: string): void {
    if (this._closed) return;
    const validCode = code >= 1000 && code <= 4999 ? code : 1000;
    try {
      if (this.socket.readyState === this.socket.OPEN) {
        this.socket.close(validCode, reason?.slice(0, 120));
      } else if (this.socket.readyState === this.socket.CONNECTING) {
        this.socket.terminate();
      }
    } catch {
      try {
        this.socket.terminate();
      } catch {
        /* ignore */
      }
    }
    this.finalizeClose({ code: validCode, reason });
  }

  /** Forcefully terminate underlying transport immediately (used on device disconnect / hub shutdown). */
  terminate(code = 4001, reason = 'device offline'): void {
    if (this._closed) return;
    try {
      this.socket.terminate();
    } catch {
      /* ignore */
    }
    this.finalizeClose({ code, reason });
  }

  private enqueueOutbound(frame: Buffer): boolean {
    const projected = this.bufferedBytes + frame.byteLength;
    if (projected > this.hardLimitBytes) {
      throw new PierError('stream_backpressure_exceeded', '数据流发送队列已超过背压上限。', 429);
    }
    this.resetIdleTimer();
    if (
      !this.peerPaused &&
      this.outboundQueue.length === 0 &&
      Math.max(this.inFlightBytes, this.socket.bufferedAmount) < this.maxBufferedBytes
    ) {
      this.writeSocket(frame);
    } else {
      this.outboundQueue.push(frame);
      this.queuedBytes += frame.byteLength;
    }
    const pressured = this.peerPaused || this.bufferedBytes >= this.maxBufferedBytes;
    this.setBackpressured(pressured);
    return !pressured;
  }

  private writeSocket(frame: Buffer) {
    if (this._closed || this.socket.readyState !== this.socket.OPEN) return;
    this.inFlightBytes += frame.byteLength;
    try {
      this.socket.send(frame, { binary: true }, (err) => {
        this.inFlightBytes = Math.max(0, this.inFlightBytes - frame.byteLength);
        if (err) {
          this.finalizeClose({
            code: 1011,
            reason: err.message || 'stream write failed',
            error: err,
          });
          return;
        }
        this.flushOutbound();
      });
    } catch (err) {
      this.inFlightBytes = Math.max(0, this.inFlightBytes - frame.byteLength);
      this.finalizeClose({
        code: 1011,
        reason: err instanceof Error ? err.message : 'stream write failed',
        error: err instanceof Error ? err : undefined,
      });
    }
  }

  private flushOutbound() {
    if (this._closed || this.socket.readyState !== this.socket.OPEN) return;
    while (
      !this._closed &&
      !this.peerPaused &&
      this.outboundQueue.length > 0 &&
      Math.max(this.inFlightBytes, this.socket.bufferedAmount) < this.maxBufferedBytes
    ) {
      const next = this.outboundQueue.shift()!;
      this.queuedBytes -= next.byteLength;
      this.writeSocket(next);
    }
    if (
      !this._closed &&
      this.isBackpressured &&
      !this.peerPaused &&
      this.bufferedBytes <= this.lowWaterBytes
    ) {
      this.setBackpressured(false);
      this.emitDrain();
    }
  }

  private sendFlowSignal(paused: boolean) {
    if (this._closed || this.socket.readyState !== this.socket.OPEN) return;
    const frame = Buffer.from([FRAME_FLOW, paused ? FLOW_PAUSE : FLOW_RESUME]);
    try {
      this.socket.send(frame, { binary: true }, () => {});
    } catch {
      /* ignore flow signal errors on closing socket */
    }
  }

  private pauseUnderlyingSocket() {
    const raw = (this.socket as unknown as { _socket?: { pause?(): void } })._socket;
    raw?.pause?.();
  }

  private resumeUnderlyingSocket() {
    const raw = (this.socket as unknown as { _socket?: { resume?(): void } })._socket;
    raw?.resume?.();
  }

  private handleMessage(raw: WebSocket.RawData) {
    if (this._closed) return;
    this.resetIdleTimer();
    const buf = rawDataToBuffer(raw);
    if (buf.byteLength === 0) return;
    const tag = buf[0];
    if (tag === FRAME_FLOW) {
      if (buf.byteLength < 2) return;
      const paused = buf[1] === FLOW_PAUSE;
      this.peerPaused = paused;
      if (paused) {
        if (this.bufferedBytes >= this.maxBufferedBytes || this.outboundQueue.length > 0) {
          this.setBackpressured(true);
        }
      } else {
        this.flushOutbound();
      }
      return;
    }
    if (tag === FRAME_BINARY) {
      const payload = new Uint8Array(buf.subarray(1));
      this.enqueueOrDeliverInbound({ kind: 'data', value: payload, bytes: payload.byteLength });
      return;
    }
    if (tag === FRAME_TEXT) {
      const text = buf.subarray(1).toString('utf8');
      this.enqueueOrDeliverInbound({ kind: 'data', value: text, bytes: buf.byteLength - 1 });
      return;
    }
    if (tag === FRAME_CONTROL) {
      if (buf.byteLength - 1 > MAX_CONTROL_FRAME_BYTES) {
        this.close(1009, 'control frame too large');
        return;
      }
      try {
        const parsed = JSON.parse(buf.subarray(1).toString('utf8')) as PierStreamControlMessage;
        if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') return;
        this.enqueueOrDeliverInbound({ kind: 'control', value: parsed, bytes: buf.byteLength - 1 });
      } catch {
        this.close(1008, 'invalid control frame');
      }
    }
  }

  private enqueueOrDeliverInbound(item: InboundItem) {
    const hasListener =
      item.kind === 'data' ? this.dataListeners.size > 0 : this.controlListeners.size > 0;
    const queue = this.pendingQueue(item.kind);
    if (!this.localPaused && queue.length === 0 && hasListener) {
      this.deliverInbound(item);
      return;
    }
    queue.push(item);
    this.addPendingBytes(item.kind, item.bytes);
    if (this.pendingInboundBytes >= this.maxBufferedBytes && !this.autoPausedInbound) {
      this.autoPausedInbound = true;
      this.sendFlowSignal(true);
      this.pauseUnderlyingSocket();
    }
    if (this.pendingInboundBytes > this.hardLimitBytes * 2) {
      this.close(1008, 'inbound backpressure exceeded');
    }
  }

  private drainInbound() {
    this.drainPendingQueue('data');
    this.drainPendingQueue('control');
    if (
      !this._closed &&
      this.autoPausedInbound &&
      !this.localPaused &&
      this.pendingInboundBytes <= this.lowWaterBytes
    ) {
      this.autoPausedInbound = false;
      this.resumeUnderlyingSocket();
      this.sendFlowSignal(false);
    }
  }

  private drainPendingQueue(kind: InboundItem['kind']) {
    const queue = this.pendingQueue(kind);
    const listeners = kind === 'data' ? this.dataListeners : this.controlListeners;
    while (!this._closed && !this.localPaused && queue.length > 0 && listeners.size > 0) {
      const head = queue.shift()!;
      this.subtractPendingBytes(kind, head.bytes);
      this.deliverInbound(head);
    }
  }

  private deliverInbound(item: InboundItem) {
    if (item.kind === 'data') {
      for (const listener of [...this.dataListeners]) {
        try {
          listener(item.value);
        } catch {
          /* isolate listener errors */
        }
      }
    } else {
      for (const listener of [...this.controlListeners]) {
        try {
          listener(item.value);
        } catch {
          /* isolate listener errors */
        }
      }
    }
  }

  private setBackpressured(next: boolean) {
    if (this.isBackpressured === next) return;
    this.isBackpressured = next;
    for (const listener of [...this.backpressureListeners]) {
      try {
        listener(next);
      } catch {
        /* isolate listener errors */
      }
    }
  }

  private emitDrain() {
    for (const waiter of [...this.drainWaiters]) {
      this.drainWaiters.delete(waiter);
      waiter.resolve();
    }
    for (const listener of [...this.drainListeners]) {
      try {
        listener();
      } catch {
        /* isolate listener errors */
      }
    }
  }

  private resetIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    if (this._closed || this.idleTimeoutMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.close(4000, 'stream idle timeout');
    }, this.idleTimeoutMs);
    this.idleTimer.unref();
  }

  private finalizeClose(info: PierDeviceStreamCloseInfo) {
    if (this._closed) return;
    this._closed = true;
    this.closeInfo = info;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    this.outboundQueue.length = 0;
    this.queuedBytes = 0;
    this.inFlightBytes = 0;
    this.pendingData.length = 0;
    this.pendingControl.length = 0;
    this.pendingDataBytes = 0;
    this.pendingControlBytes = 0;
    const closedErr = new PierError('stream_closed', info.reason || '数据流已关闭。', 410);
    for (const waiter of [...this.drainWaiters]) {
      this.drainWaiters.delete(waiter);
      waiter.reject(closedErr);
    }
    const listeners = [...this.closeListeners];
    this.dataListeners.clear();
    this.controlListeners.clear();
    this.drainListeners.clear();
    this.backpressureListeners.clear();
    this.closeListeners.clear();
    try {
      this.onCleanup?.();
    } catch {
      /* ignore cleanup errors */
    }
    for (const listener of listeners) {
      try {
        listener(info);
      } catch {
        /* isolate listener errors */
      }
    }
  }
}

class LocalMemoryStreamEndpoint implements PierDeviceStream {
  readonly streamId: string;
  readonly deviceId: string;
  readonly pluginId: string;
  readonly streamType: string;
  readonly maxBufferedBytes: number;

  private readonly lowWaterBytes: number;
  private readonly hardLimitBytes: number;
  private readonly idleTimeoutMs: number;
  private readonly onCleanup?: () => void;

  private peer!: LocalMemoryStreamEndpoint;
  private readonly outboundQueue: InboundItem[] = [];
  private queuedBytes = 0;
  private flushScheduled = false;
  private localPaused = false;
  private isBackpressured = false;
  private _closed = false;
  private closeInfo?: PierDeviceStreamCloseInfo;

  // Data and control frames use independent FIFO queues so an unread control
  // frame cannot head-of-line-block data delivery. The byte budget is the sum of
  // both queues, keeping total inbound memory strictly bounded.
  private readonly pendingData: InboundItem[] = [];
  private readonly pendingControl: InboundItem[] = [];
  private pendingDataBytes = 0;
  private pendingControlBytes = 0;
  private get pendingInboundBytes(): number {
    return this.pendingDataBytes + this.pendingControlBytes;
  }
  private pendingQueue(kind: InboundItem['kind']): InboundItem[] {
    return kind === 'data' ? this.pendingData : this.pendingControl;
  }
  private addPendingBytes(kind: InboundItem['kind'], bytes: number) {
    if (kind === 'data') this.pendingDataBytes += bytes;
    else this.pendingControlBytes += bytes;
  }
  private subtractPendingBytes(kind: InboundItem['kind'], bytes: number) {
    if (kind === 'data') this.pendingDataBytes = Math.max(0, this.pendingDataBytes - bytes);
    else this.pendingControlBytes = Math.max(0, this.pendingControlBytes - bytes);
  }

  private readonly dataListeners = new Set<(data: PierStreamData) => void>();
  private readonly controlListeners = new Set<(message: PierStreamControlMessage) => void>();
  private readonly drainListeners = new Set<() => void>();
  private readonly backpressureListeners = new Set<(paused: boolean) => void>();
  private readonly closeListeners = new Set<(info: PierDeviceStreamCloseInfo) => void>();
  private readonly drainWaiters = new Set<{
    resolve(): void;
    reject(err: Error): void;
    cleanup(): void;
  }>();
  private idleTimer?: NodeJS.Timeout;

  constructor(options: {
    streamId: string;
    deviceId: string;
    pluginId: string;
    streamType: string;
    maxBufferedBytes: number;
    idleTimeoutMs: number;
    onCleanup?: () => void;
  }) {
    this.streamId = options.streamId;
    this.deviceId = options.deviceId;
    this.pluginId = options.pluginId;
    this.streamType = options.streamType;
    this.maxBufferedBytes = options.maxBufferedBytes;
    this.lowWaterBytes = Math.max(1024, Math.floor(this.maxBufferedBytes / 2));
    this.hardLimitBytes = Math.max(this.maxBufferedBytes * 2, this.maxBufferedBytes + 64 * 1024);
    this.idleTimeoutMs = options.idleTimeoutMs;
    this.onCleanup = options.onCleanup;
    this.resetIdleTimer();
  }

  attachPeer(peer: LocalMemoryStreamEndpoint) {
    this.peer = peer;
  }

  get bufferedBytes(): number {
    return this.queuedBytes;
  }

  get backpressured(): boolean {
    return this.isBackpressured;
  }

  get closed(): boolean {
    return this._closed;
  }

  send(data: PierStreamData): boolean {
    if (this._closed) throw new PierError('stream_closed', '数据流已关闭。', 410);
    let item: InboundItem;
    if (typeof data === 'string') {
      item = { kind: 'data', value: data, bytes: Buffer.byteLength(data, 'utf8') };
    } else if (data instanceof Uint8Array) {
      const copy = new Uint8Array(data);
      item = { kind: 'data', value: copy, bytes: copy.byteLength };
    } else {
      throw new PierError('invalid_request', '数据帧须为字符串或 Uint8Array。', 400);
    }
    return this.enqueueOutbound(item);
  }

  sendControl(message: PierStreamControlMessage): boolean {
    if (this._closed) throw new PierError('stream_closed', '数据流已关闭。', 410);
    const encoded = validateControlMessage(message);
    const cloned = JSON.parse(encoded.toString('utf8')) as PierStreamControlMessage;
    return this.enqueueOutbound({ kind: 'control', value: cloned, bytes: encoded.byteLength });
  }

  waitForDrain(signal?: AbortSignal): Promise<void> {
    if (this._closed) {
      return Promise.reject(new PierError('stream_closed', '数据流已关闭。', 410));
    }
    if (!this.isBackpressured && this.bufferedBytes < this.maxBufferedBytes) {
      return Promise.resolve();
    }
    if (signal?.aborted) {
      return Promise.reject(new PierError('stream_aborted', '等待数据流排空已取消。', 499));
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        this.drainWaiters.delete(waiter);
        reject(new PierError('stream_aborted', '等待数据流排空已取消。', 499));
      };
      const waiter = {
        resolve: () => {
          waiter.cleanup();
          resolve();
        },
        reject: (err: Error) => {
          waiter.cleanup();
          reject(err);
        },
        cleanup: () => {
          signal?.removeEventListener('abort', onAbort);
        },
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.drainWaiters.add(waiter);
    });
  }

  onData(listener: (data: PierStreamData) => void): () => void {
    this.dataListeners.add(listener);
    if (!this._closed && !this.localPaused && this.pendingData.length > 0) {
      queueMicrotask(() => this.drainInbound());
    }
    return () => {
      this.dataListeners.delete(listener);
    };
  }

  onControl(listener: (message: PierStreamControlMessage) => void): () => void {
    this.controlListeners.add(listener);
    if (!this._closed && !this.localPaused && this.pendingControl.length > 0) {
      queueMicrotask(() => this.drainInbound());
    }
    return () => {
      this.controlListeners.delete(listener);
    };
  }

  onDrain(listener: () => void): () => void {
    this.drainListeners.add(listener);
    return () => {
      this.drainListeners.delete(listener);
    };
  }

  onBackpressure(listener: (paused: boolean) => void): () => void {
    this.backpressureListeners.add(listener);
    return () => {
      this.backpressureListeners.delete(listener);
    };
  }

  onClose(listener: (info: PierDeviceStreamCloseInfo) => void): () => void {
    if (this._closed) {
      listener(this.closeInfo ?? {});
      return () => {};
    }
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  pause(): void {
    if (this._closed || this.localPaused) return;
    this.localPaused = true;
  }

  resume(): void {
    if (this._closed || !this.localPaused) return;
    this.localPaused = false;
    this.drainInbound();
    this.peer.scheduleFlush();
  }

  close(code = 1000, reason?: string): void {
    if (this._closed) return;
    this.finalizeClose({ code, reason });
    this.peer.finalizeClose({ code, reason });
  }

  private enqueueOutbound(item: InboundItem): boolean {
    const projected = this.queuedBytes + item.bytes;
    if (projected > this.hardLimitBytes) {
      throw new PierError('stream_backpressure_exceeded', '数据流发送队列已超过背压上限。', 429);
    }
    this.resetIdleTimer();
    this.outboundQueue.push(item);
    this.queuedBytes += item.bytes;
    const pressured = this.peer.localPaused || this.queuedBytes >= this.maxBufferedBytes;
    this.setBackpressured(pressured);
    this.scheduleFlush();
    return !pressured;
  }

  scheduleFlush() {
    if (this._closed || this.flushScheduled || this.outboundQueue.length === 0) return;
    if (this.peer.localPaused || this.peer.pendingInboundBytes >= this.peer.maxBufferedBytes) {
      return;
    }
    this.flushScheduled = true;
    setImmediate(() => {
      this.flushScheduled = false;
      this.flushOutbound();
    });
  }

  private flushOutbound() {
    if (this._closed || this.peer._closed) return;
    while (
      !this._closed &&
      !this.peer._closed &&
      !this.peer.localPaused &&
      this.outboundQueue.length > 0 &&
      this.peer.pendingInboundBytes < this.peer.maxBufferedBytes
    ) {
      const next = this.outboundQueue.shift()!;
      this.queuedBytes = Math.max(0, this.queuedBytes - next.bytes);
      this.peer.receiveFromPeer(next);
    }
    if (
      !this._closed &&
      this.isBackpressured &&
      !this.peer.localPaused &&
      this.queuedBytes <= this.lowWaterBytes
    ) {
      this.setBackpressured(false);
      this.emitDrain();
    }
  }

  private receiveFromPeer(item: InboundItem) {
    if (this._closed) return;
    this.resetIdleTimer();
    const hasListener =
      item.kind === 'data' ? this.dataListeners.size > 0 : this.controlListeners.size > 0;
    const queue = this.pendingQueue(item.kind);
    if (!this.localPaused && queue.length === 0 && hasListener) {
      this.deliverInbound(item);
      return;
    }
    queue.push(item);
    this.addPendingBytes(item.kind, item.bytes);
  }

  private drainInbound() {
    this.drainPendingQueue('data');
    this.drainPendingQueue('control');
    if (!this._closed && !this.localPaused && this.pendingInboundBytes <= this.lowWaterBytes) {
      this.peer.scheduleFlush();
    }
  }

  private drainPendingQueue(kind: InboundItem['kind']) {
    const queue = this.pendingQueue(kind);
    const listeners = kind === 'data' ? this.dataListeners : this.controlListeners;
    while (!this._closed && !this.localPaused && queue.length > 0 && listeners.size > 0) {
      const head = queue.shift()!;
      this.subtractPendingBytes(kind, head.bytes);
      this.deliverInbound(head);
    }
  }

  private deliverInbound(item: InboundItem) {
    if (item.kind === 'data') {
      for (const listener of [...this.dataListeners]) {
        try {
          listener(item.value);
        } catch {
          /* isolate listener errors */
        }
      }
    } else {
      for (const listener of [...this.controlListeners]) {
        try {
          listener(item.value);
        } catch {
          /* isolate listener errors */
        }
      }
    }
  }

  private setBackpressured(next: boolean) {
    if (this.isBackpressured === next) return;
    this.isBackpressured = next;
    for (const listener of [...this.backpressureListeners]) {
      try {
        listener(next);
      } catch {
        /* isolate listener errors */
      }
    }
  }

  private emitDrain() {
    for (const waiter of [...this.drainWaiters]) {
      this.drainWaiters.delete(waiter);
      waiter.resolve();
    }
    for (const listener of [...this.drainListeners]) {
      try {
        listener();
      } catch {
        /* isolate listener errors */
      }
    }
  }

  private resetIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    if (this._closed || this.idleTimeoutMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.close(4000, 'stream idle timeout');
    }, this.idleTimeoutMs);
    this.idleTimer.unref();
  }

  private finalizeClose(info: PierDeviceStreamCloseInfo) {
    if (this._closed) return;
    this._closed = true;
    this.closeInfo = info;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    this.outboundQueue.length = 0;
    this.queuedBytes = 0;
    this.pendingData.length = 0;
    this.pendingControl.length = 0;
    this.pendingDataBytes = 0;
    this.pendingControlBytes = 0;
    const closedErr = new PierError('stream_closed', info.reason || '数据流已关闭。', 410);
    for (const waiter of [...this.drainWaiters]) {
      this.drainWaiters.delete(waiter);
      waiter.reject(closedErr);
    }
    const listeners = [...this.closeListeners];
    this.dataListeners.clear();
    this.controlListeners.clear();
    this.drainListeners.clear();
    this.backpressureListeners.clear();
    this.closeListeners.clear();
    try {
      this.onCleanup?.();
    } catch {
      /* ignore */
    }
    for (const listener of listeners) {
      try {
        listener(info);
      } catch {
        /* isolate listener errors */
      }
    }
  }
}

export function createLocalMemoryStreamPair(options: {
  streamId?: string;
  deviceId: string;
  pluginId: string;
  streamType: string;
  maxBufferedBytes?: number;
  idleTimeoutMs?: number;
  onCleanup?: () => void;
}): { hubStream: PierDeviceStream; nodeStream: PierDeviceStream } {
  const streamId = options.streamId ?? randomUUID();
  const maxBufferedBytes = normalizeMaxBufferedBytes(options.maxBufferedBytes);
  const idleTimeoutMs = normalizeIdleTimeoutMs(options.idleTimeoutMs);
  let cleaned = false;
  const cleanupOnce = () => {
    if (cleaned) return;
    cleaned = true;
    options.onCleanup?.();
  };
  const hubStream = new LocalMemoryStreamEndpoint({
    streamId,
    deviceId: options.deviceId,
    pluginId: options.pluginId,
    streamType: options.streamType,
    maxBufferedBytes,
    idleTimeoutMs,
    onCleanup: cleanupOnce,
  });
  const nodeStream = new LocalMemoryStreamEndpoint({
    streamId,
    deviceId: options.deviceId,
    pluginId: options.pluginId,
    streamType: options.streamType,
    maxBufferedBytes,
    idleTimeoutMs,
    onCleanup: cleanupOnce,
  });
  hubStream.attachPeer(nodeStream);
  nodeStream.attachPeer(hubStream);
  return { hubStream, nodeStream };
}
