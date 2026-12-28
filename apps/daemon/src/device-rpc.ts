import type { Duplex } from 'node:stream';
import { createWebSocketStream, type WebSocket } from 'ws';
import {
  CancellationStrategy,
  createMessageConnection,
  Message,
  NullLogger,
  ResponseError,
  StreamMessageReader,
  StreamMessageWriter,
  type DataCallback,
  type ResponseMessage,
} from 'vscode-jsonrpc/node';
import { PierError } from '@ai-pier/core';
import {
  buffersFull,
  chunkMethod,
  maxBufferedResponses,
  maxDeviceFrame,
  maxLegacyResponse,
  maxRpcFrame,
  maxRpcResponse,
  payloadTooLarge,
  responseChunks,
  RpcResponses,
} from './device-chunking.ts';

function failure(id: ResponseMessage['id'], error: PierError): ResponseMessage {
  return { jsonrpc: '2.0', id, error: rpcError(error).toJson() };
}

class DeviceReader extends StreamMessageReader {
  chunkedRpc = false;
  private deliver!: DataCallback;
  readonly responses = new RpcResponses(
    (response) => this.deliver(response),
    (id, error) => this.deliver(failure(id, error)),
  );

  override listen(callback: DataCallback) {
    this.deliver = callback;
    return super.listen((message) => {
      if (Message.isNotification(message) && message.method === chunkMethod) {
        if (this.chunkedRpc) this.responses.chunk(message.params);
      } else if (Message.isResponse(message)) {
        this.responses.receive(message);
      } else {
        callback(message);
      }
    });
  }

  override dispose() {
    this.responses.dispose();
    super.dispose();
  }
}

// Keep vscode-jsonrpc's Content-Length framing and serialized writes. Encode once
// before submitting a frame, so even the header is never sent for a rejected body.
class EncodedFrame implements Message {
  readonly jsonrpc = '2.0';
  readonly bytes: Buffer;

  constructor(json: string, limit: number) {
    if (Buffer.byteLength(json) > Math.min(limit, maxDeviceFrame)) throw payloadTooLarge();
    this.bytes = Buffer.from(json);
  }
}

class DeviceWriter extends StreamMessageWriter {
  private readonly reader: DeviceReader;
  private sending = 0;

  constructor(stream: Duplex, reader: DeviceReader) {
    super(stream, {
      contentTypeEncoder: {
        name: 'application/json',
        async encode(frame) {
          if (!(frame instanceof EncodedFrame)) throw new Error('Unchecked device frame');
          return frame.bytes;
        },
      },
    });
    this.reader = reader;
  }

  override async write(message: Message): Promise<void> {
    let json: string;
    try {
      json = JSON.stringify(message);
    } catch (error) {
      return this.reject(
        message,
        error instanceof RangeError
          ? payloadTooLarge()
          : new PierError('rpc_serialization_failed', '设备消息无法序列化。', 502),
      );
    }
    const response = Message.isResponse(message);
    const limit = response
      ? this.reader.chunkedRpc
        ? maxRpcFrame
        : maxLegacyResponse
      : maxDeviceFrame;
    const length = Buffer.byteLength(json);
    if (length <= limit) return super.write(new EncodedFrame(json, limit));
    if (
      !response ||
      !this.reader.chunkedRpc ||
      typeof message.id !== 'number' ||
      length > maxRpcResponse
    )
      return this.reject(message, payloadTooLarge());
    if (this.sending + length > maxBufferedResponses) return this.reject(message, buffersFull());

    this.sending += length;
    try {
      // Queue at most one fragment per active response. Other RPCs can run
      // between fragments without interleaving the header and body of a frame.
      for (const chunk of responseChunks(message.id, Buffer.from(json))) {
        await super.write(new EncodedFrame(JSON.stringify(chunk), maxRpcFrame));
      }
    } finally {
      this.sending -= length;
    }
  }

  private async reject(message: Message, error: PierError) {
    if (Message.isRequest(message) && typeof message.id === 'number') {
      // A rejected writer promise would be flattened to MessageWriteError by
      // vscode-jsonrpc. Settle the matching local request with its typed error.
      this.reader.responses.fail(message.id, error);
    } else if (Message.isResponse(message)) {
      await super.write(new EncodedFrame(JSON.stringify(failure(message.id, error)), maxRpcFrame));
    } else {
      throw error;
    }
  }
}

export function connection(socket: WebSocket) {
  const stream = createWebSocketStream(socket);
  const reader = new DeviceReader(stream);
  // The library's partial-message event is advisory and re-arms even after
  // disposal if the socket closes between header and body. RpcResponses owns
  // the actual transfer deadline and cancels it on all terminal paths.
  reader.partialMessageTimeout = 0;
  const rpc = createMessageConnection(reader, new DeviceWriter(stream, reader), NullLogger, {
    cancellationStrategy: {
      receiver: CancellationStrategy.Message.receiver,
      sender: {
        enableCancellation({ id }) {
          if (typeof id === 'number') reader.responses.expect(id);
        },
        sendCancellation(connection, id) {
          if (typeof id !== 'number') return Promise.resolve();
          // Enqueue the standard $/cancelRequest first so the peer stops its
          // handler. Its write completes asynchronously; local convergence runs
          // immediately below so partial chunk reservations are released without
          // racing the notification flush. The returned promise is observed by
          // the JSON-RPC layer's cancellation wrapper.
          const notification = CancellationStrategy.Message.sender.sendCancellation(connection, id);
          reader.responses.fail(id, new PierError('rpc_cancelled', '设备请求已取消。', 499));
          return notification;
        },
        cleanup(id) {
          if (typeof id === 'number') reader.responses.forget(id);
        },
      },
    },
  });
  // Handlers can finish after the peer closes. Retain the stream error handler
  // even after JSON-RPC has released its readers and requests.
  stream.on('error', () => rpc.dispose());
  socket.once('close', () => {
    rpc.dispose();
    stream.destroy();
  });
  return Object.assign(rpc, {
    enableChunkedRpc() {
      reader.chunkedRpc = true;
    },
  });
}

export function rpcError(
  error: unknown,
): ResponseError<{ code: string; status: number; details?: unknown }> {
  const e =
    error instanceof PierError ? error : new PierError('device_error', '设备处理请求失败。', 502);
  return new ResponseError(-32000, e.message, {
    code: e.code,
    status: e.status,
    ...(e.details !== undefined ? { details: e.details } : {}),
  });
}
export function rpcFailure(error: unknown): PierError | undefined {
  if (error instanceof ResponseError && error.data && typeof error.data === 'object') {
    const d = error.data as { code?: unknown; status?: unknown; details?: unknown };
    if (
      typeof d.code === 'string' &&
      typeof d.status === 'number' &&
      d.status >= 400 &&
      d.status <= 599
    )
      return new PierError(d.code, error.message, d.status, undefined, d.details);
  }
}
export function fromRpc(error: unknown, operationDispatched = false): never {
  const failure = rpcFailure(error);
  if (failure) throw failure;
  if (error instanceof ResponseError && error.code === -32601) {
    throw new PierError('method_not_supported', '目标设备版本不支持此操作。', 501);
  }
  if (operationDispatched)
    throw new PierError('delivery_unknown', '与原设备的连接已断开，等待确认送达状态。', 502);
  throw new PierError('device_offline', '设备连接已中断。', 503);
}
