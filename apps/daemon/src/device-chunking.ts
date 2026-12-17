import { PierError } from '@ai-pier/core';
import { z } from 'zod';
import { Message, type ResponseMessage } from 'vscode-jsonrpc/node';

const MiB = 1024 * 1024;
export const maxDeviceFrame = 24 * MiB;
export const maxRpcFrame = MiB;
// Keep ordinary on-demand reads usable with v1 hubs that cannot reassemble chunks.
export const maxLegacyResponse = 8 * MiB;
export const maxRpcResponse = 64 * MiB;
export const maxBufferedResponses = 2 * maxRpcResponse;
export const chunkMethod = '$/pier/rpc.chunk';
export const chunkTimeoutMs = 60_000;

// 960 KiB after base64, leaving room for the JSON-RPC envelope. Split UTF-8 bytes,
// not JS strings, and decode only after the last byte has arrived.
const chunkBytes = 720 * 1024;
const chunkSchema = z.strictObject({
  id: z.int().nonnegative(),
  seq: z
    .int()
    .nonnegative()
    .lt(Math.ceil(maxRpcResponse / chunkBytes)),
  bytes: z.int().gt(maxRpcFrame).max(maxRpcResponse),
  data: z
    .string()
    .min(1)
    .max((chunkBytes * 4) / 3),
});
const responseSchema = z.union([
  z.strictObject({ jsonrpc: z.literal('2.0'), id: z.int(), result: z.unknown() }),
  z.strictObject({
    jsonrpc: z.literal('2.0'),
    id: z.int(),
    error: z.strictObject({ code: z.int(), message: z.string(), data: z.unknown().optional() }),
  }),
]);

export function payloadTooLarge() {
  return new PierError(
    'payload_too_large',
    '设备链路载荷超过上限。读取会话时请使用 toolBodies=on-demand 或 turns 参数（SDK 的 recentTurns）分页。',
    413,
  );
}

export function buffersFull() {
  return new PierError('rpc_buffer_limit', '设备链路并发大响应超过缓冲区上限。', 429);
}

export function* responseChunks(id: number, body: Buffer) {
  for (let offset = 0, seq = 0; offset < body.length; offset += chunkBytes, seq++) {
    yield {
      jsonrpc: '2.0',
      method: chunkMethod,
      params: {
        id,
        seq,
        bytes: body.length,
        data: body.toString('base64', offset, offset + chunkBytes),
      },
    };
  }
}

interface PartialResponse {
  body: Buffer;
  next: number;
  timer: NodeJS.Timeout;
}

/** Only ids issued on this connection may allocate space. Every terminal path
 * consumes the id, so late or duplicate frames cannot recreate an assembly. */
export class RpcResponses {
  private readonly pending = new Map<number, PartialResponse | undefined>();
  private reserved = 0;
  private readonly deliver: (response: ResponseMessage) => void;
  private readonly reject: (id: number, error: PierError) => void;

  constructor(
    deliver: (response: ResponseMessage) => void,
    reject: (id: number, error: PierError) => void,
  ) {
    this.deliver = deliver;
    this.reject = reject;
  }

  get bufferedBytes() {
    return this.reserved;
  }

  expect(id: number) {
    this.pending.set(id, undefined);
  }

  forget(id: number) {
    const partial = this.pending.get(id);
    if (partial) {
      clearTimeout(partial.timer);
      this.reserved -= partial.body.length;
    }
    return this.pending.delete(id);
  }

  dispose() {
    for (const id of this.pending.keys()) this.forget(id);
  }

  fail(id: number, error: PierError) {
    if (this.forget(id)) this.reject(id, error);
  }

  private invalid(id: number) {
    this.fail(id, new PierError('invalid_rpc_chunk', '设备响应分片格式或顺序无效。', 502));
  }

  receive(response: ResponseMessage) {
    const { id } = response;
    if (typeof id !== 'number' || !this.pending.has(id)) return;
    if (this.pending.get(id)) return this.invalid(id);
    this.forget(id);
    this.deliver(response);
  }

  chunk(input: unknown) {
    if (!input || typeof input !== 'object' || !('id' in input)) return;
    const { id } = input;
    if (typeof id !== 'number' || !this.pending.has(id)) return;
    if ('bytes' in input && typeof input.bytes === 'number' && input.bytes > maxRpcResponse)
      return this.fail(id, payloadTooLarge());
    const parsed = chunkSchema.safeParse(input);
    if (!parsed.success) return this.invalid(id);
    const { seq, bytes, data } = parsed.data;
    let partial = this.pending.get(id);
    if (seq !== (partial?.next ?? 0) || (partial && partial.body.length !== bytes))
      return this.invalid(id);

    const offset = seq * chunkBytes;
    const length = Math.min(chunkBytes, bytes - offset);
    if (data.length !== 4 * Math.ceil(length / 3)) return this.invalid(id);
    const decoded = Buffer.from(data, 'base64');
    // Buffer's base64 decoder alone accepts invalid characters and missing padding.
    if (decoded.length !== length || decoded.toString('base64') !== data) return this.invalid(id);
    if (!partial) {
      if (this.reserved + bytes > maxBufferedResponses) return this.fail(id, buffersFull());
      const body = Buffer.alloc(bytes);
      const timer = setTimeout(() => {
        this.fail(id, new PierError('rpc_chunk_timeout', '设备响应分片传输超时。', 504));
      }, chunkTimeoutMs);
      timer.unref();
      partial = { body, next: 0, timer };
      this.pending.set(id, partial);
      this.reserved += bytes;
    }
    decoded.copy(partial.body, offset);
    partial.next++;
    if (offset + length !== bytes) return;

    let message: unknown;
    try {
      message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(partial.body));
    } catch {
      return this.invalid(id);
    }
    const response = responseSchema.safeParse(message);
    if (!response.success || response.data.id !== id || !Message.isResponse(response.data))
      return this.invalid(id);
    this.forget(id);
    this.deliver(response.data);
  }
}
