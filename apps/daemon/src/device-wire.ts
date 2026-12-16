import { createWebSocketStream, type WebSocket } from 'ws';
import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
  ResponseError,
  type MessageConnection,
} from 'vscode-jsonrpc/node';
import {
  agentIdPattern,
  localSessionIdPattern,
  sourceIdPattern,
  pierMcpAccessModes,
  PierError,
  historyLimits,
  nativeIdPattern,
} from '@ai-pier/core';
import {
  pluginIdPattern,
  pluginMethodNamePattern,
  pluginStreamTypePattern,
} from '@ai-pier/core/plugin';
import { z } from 'zod';

export const maxDeviceFrame = 24 * 1024 * 1024;
export const uuid = z.string().uuid();
export const localSessionId = z.string().regex(localSessionIdPattern).max(146);
export const requestId = uuid;
export const pierCreationSource = z.strictObject({
  agent: z.string().regex(agentIdPattern),
  source: z.string().regex(sourceIdPattern),
  label: z.string().min(1).max(80).optional(),
});
export const devicePluginDescriptorSchema = z
  .object({
    id: z.string().regex(pluginIdPattern),
    version: z.string().min(1).max(64),
    methods: z.array(z.string().regex(pluginMethodNamePattern)).max(128).optional(),
    streams: z.array(z.string().regex(pluginStreamTypePattern)).max(64).optional(),
  })
  .strict();
export const deviceCapabilitiesSchema = z
  .object({
    pluginCall: z.boolean().optional(),
    deviceStream: z.boolean().optional(),
  })
  .passthrough();
export const pluginCallSchema = z
  .object({
    pluginId: z.string().regex(pluginIdPattern),
    callerPluginId: z.string().regex(pluginIdPattern),
    method: z.string().regex(pluginMethodNamePattern),
    params: z.unknown().optional(),
  })
  .strict();
export const pluginOpenStreamSchema = z
  .object({
    streamId: uuid,
    ticket: z.string().min(16).max(256),
    pluginId: z.string().regex(pluginIdPattern),
    callerPluginId: z.string().regex(pluginIdPattern),
    streamType: z.string().regex(pluginStreamTypePattern),
    params: z.record(z.string(), z.unknown()).optional(),
    maxBufferedBytes: z
      .number()
      .int()
      .min(4096)
      .max(8 * 1024 * 1024)
      .optional(),
    idleTimeoutMs: z.number().int().min(0).max(86_400_000).optional(),
  })
  .strict();
export const toolBodies = z.literal('on-demand');
export const toolBodyRef = z.object({
  turnId: z.string().min(1).max(256),
  itemId: z.string().min(1).max(256),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
});
export const toolBodySchema = z.object({
  command: z.object({ text: z.string(), title: z.string().optional() }).optional(),
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  changes: z
    .array(
      z.object({
        path: z.string(),
        kind: z.string().optional(),
        movePath: z.string().optional(),
        diff: z.string().optional(),
        before: z.string().optional(),
        after: z.string().optional(),
      }),
    )
    .optional(),
});
export const historyTurns = z.number().int().min(1).max(historyLimits.maxTurns);
export const historyCursor = z.string().min(1).max(historyLimits.cursorLength);
export const historyMetadata = z.object({ before: historyCursor.optional() });
export const historyPageSchema = z.object({
  sessionId: localSessionId,
  messages: z.array(z.unknown()).max(200000),
  turns: z.array(z.unknown()).max(historyLimits.maxTurns).optional(),
  history: historyMetadata.optional(),
});
export const settingsSchema = z
  .object({
    model: z.string().min(1).max(128).optional(),
    effort: z.string().min(1).max(32).optional(),
    permissionMode: z.string().min(1).max(64).optional(),
    provider: z.string().min(1).max(64).optional(),
  })
  .strict();
export const imagesSchema = z
  .array(
    z
      .object({
        mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
        data: z.string().max(6_000_000),
      })
      .strict(),
  )
  .max(4)
  .optional();
export const sessionSchema = z
  .object({
    id: localSessionId,
    nativeId: z.string().regex(nativeIdPattern),
    agent: z.string().regex(agentIdPattern),
    pierMcp: z.enum(pierMcpAccessModes).optional(),
    agentLabel: z.string().min(1).max(80).optional(),
    title: z.string().max(10000),
    cwd: z.string().max(4096),
    updatedAt: z.string().max(100),
    activity: z
      .object({
        state: z.enum([
          'running',
          'waiting-approval',
          'waiting-input',
          'idle',
          'failed',
          'interrupted',
          'unknown',
        ]),
        since: z.string().optional(),
      })
      .passthrough(),
  })
  .passthrough();
export const listSchema = z
  .object({
    sessions: z.array(sessionSchema).max(50000),
    issues: z
      .array(
        z.object({
          agent: z.string().regex(agentIdPattern),
          code: z.string(),
          message: z.string(),
        }),
      )
      .max(100),
  })
  .passthrough();
export const eventBaselineSchema = z
  .object({
    epoch: uuid,
    cursor: z.number().int().positive().safe(),
  })
  .strict();
export const catalogUpdateSchema = listSchema.extend({
  eventBaseline: eventBaselineSchema.optional(),
});
export const liveSchema = z.object({
  sessionId: localSessionId,
  version: z.object({ epoch: uuid, sequence: z.number().int().nonnegative().safe() }),
  messages: z
    .array(
      z.object({
        id: z.string().min(1).max(512),
        turnId: z.string().min(1).max(256),
        anchor: z.enum(['turn', 'submission']),
        sourceMessageId: z.string().max(256).optional(),
        text: z.string().max(4_000_000),
        at: z.string().max(100),
        phase: z.enum(['commentary', 'final_answer']).optional(),
        provisionalFrom: z.literal('mid-message').optional(),
      }),
    )
    .max(4096),
});
const activityState = z.enum([
  'running',
  'waiting-approval',
  'waiting-input',
  'idle',
  'failed',
  'interrupted',
  'unknown',
]);
const eventType = z.enum([
  'turn.started',
  'turn.completed',
  'turn.failed',
  'turn.interrupted',
  'item.started',
  'item.completed',
  'turn.preparing',
  'turn.waiting',
  'session.discovered',
  'session.updated',
  'session.capabilities',
  'session.activity',
  'session.removed',
  'transcript.changed',
  'message.added',
  'message.started',
  'message.delta',
  'message.progress',
  'message.completed',
  'message.failed',
  'message.updated',
  'message.removed',
  'approval.requested',
  'approval.updated',
  'approval.resolved',
  'tool.started',
  'tool.completed',
  'tool.failed',
  'tool.interrupted',
  'tool.updated',
]);
export const eventBatchSchema = z
  .object({
    epoch: uuid,
    rows: z
      .array(
        z.object({
          cwd: z.string().max(4096),
          event: z.object({
            cursor: z.number().int().nonnegative().safe(),
            sessionId: localSessionId,
            agent: z.string().regex(agentIdPattern),
            observedAt: z.string().max(100),
            type: eventType,
            source: z.enum(['snapshot', 'native']),
            eventId: z.string().max(256).optional(),
            turnId: z.string().max(256).optional(),
            itemId: z.string().max(256).optional(),
            messageId: z.string().max(256).optional(),
            sourceMessageId: z.string().max(256).optional(),
            nativeType: z.string().max(128).optional(),
            activity: z
              .object({ state: activityState, since: z.string().max(100).optional() })
              .optional(),
            previousState: activityState.optional(),
            tool: z
              .object({
                name: z.string().max(512),
                callId: z.string().max(512).optional(),
                status: z.enum(['running', 'completed', 'failed', 'interrupted', 'unknown']),
              })
              .optional(),
          }),
        }),
      )
      .max(128),
  })
  .strict();
export function hubOrigin(value: string) {
  const raw = value.trim();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new PierError('invalid_hub', '请输入有效的工作区地址。', 400);
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new PierError('invalid_hub', '工作区地址须使用 HTTPS；本机环回地址可使用 HTTP。', 400);
  }
  const schemeEnd = raw.indexOf('://');
  if (schemeEnd < 0) {
    throw new PierError('invalid_hub', '请输入有效的工作区地址。', 400);
  }
  const pathStart = raw.indexOf('/', schemeEnd + 3);
  const rawPath = pathStart >= 0 ? raw.slice(pathStart) : '';
  if (
    rawPath &&
    (rawPath.includes('\\') ||
      rawPath.includes('//') ||
      /(?:^|\/)\.\.?(?:\/|$)/.test(rawPath) ||
      /%2e/i.test(rawPath) ||
      /%2f/i.test(rawPath) ||
      /%5c/i.test(rawPath) ||
      /[\s\u0000-\u001f\u007f]/.test(rawPath))
  ) {
    throw new PierError('invalid_hub', '工作区地址路径前缀无效。', 400);
  }
  if (url.pathname.includes('//')) {
    throw new PierError('invalid_hub', '工作区地址路径前缀无效。', 400);
  }
  const cleanPath = url.pathname === '/' ? '' : url.pathname.replace(/\/$/, '');
  if (cleanPath.endsWith('/') || /(?:^|\/)\.\.?(?:\/|$)/.test(cleanPath)) {
    throw new PierError('invalid_hub', '工作区地址路径前缀无效。', 400);
  }
  return `${url.origin}${cleanPath}`;
}
export function hubUrl(origin: string, path: string): URL {
  const base = hubOrigin(origin);
  const suffix = path.startsWith('/') ? path : '/' + path;
  return new URL(base + suffix);
}
export function hubWsUrl(origin: string, path: string): URL {
  const url = hubUrl(origin, path);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url;
}
export function connection(socket: WebSocket): MessageConnection {
  const stream = createWebSocketStream(socket);
  const rpc = createMessageConnection(
    new StreamMessageReader(stream),
    new StreamMessageWriter(stream),
    {
      error() {},
      warn() {},
      info() {},
      log() {},
    },
  );
  // A handler can finish after the peer closes. Keep the transport responsible for
  // late write errors even after JSON-RPC has released its readers and requests.
  stream.on('error', () => rpc.dispose());
  socket.once('close', () => stream.destroy());
  return rpc;
}
export function rpcError(error: unknown): ResponseError<{ code: string; status: number }> {
  const e =
    error instanceof PierError ? error : new PierError('device_error', '设备处理请求失败。', 502);
  return new ResponseError(-32000, e.message, { code: e.code, status: e.status });
}
export function fromRpc(error: unknown, operationDispatched = false): never {
  if (error instanceof ResponseError && error.data && typeof error.data === 'object') {
    const d = error.data as { code?: unknown; status?: unknown };
    if (
      typeof d.code === 'string' &&
      typeof d.status === 'number' &&
      d.status >= 400 &&
      d.status <= 599
    )
      throw new PierError(d.code, error.message, d.status);
  }
  if (error instanceof ResponseError && error.code === -32601) {
    throw new PierError('method_not_supported', '目标设备版本不支持此操作。', 501);
  }
  if (operationDispatched)
    throw new PierError('delivery_unknown', '与原设备的连接已断开，等待确认送达状态。', 502);
  throw new PierError('device_offline', '设备连接已中断。', 503);
}
