import { PierError } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import type { FeishuDomain } from '../model.ts';
import { scrubSensitiveTokens, type FeishuCardJson } from './feishu-cards.ts';

import * as lark from '@larksuiteoapi/node-sdk';

export interface FeishuCredentials {
  appId: string;
  appSecret: string;
  domain: FeishuDomain;
  source: 'env' | 'file' | 'options';
}

export interface FeishuCardActionEvent {
  header?: {
    app_id?: string;
    tenant_key?: string;
  };
  app_id?: string;
  tenant_key?: string;
  context?: {
    open_message_id?: string;
    open_chat_id?: string;
  };
  open_message_id?: string;
  open_chat_id?: string;
  operator?: {
    open_id?: string;
    tenant_key?: string;
  };
  action?: {
    value?: Record<string, unknown>;
    form_value?: Record<string, unknown>;
    tag?: string;
  };
}

export interface FeishuInboundMessageEvent {
  app_id?: string;
  tenant_key?: string;
  sender?: {
    sender_type?: string;
    tenant_key?: string;
    sender_id?: {
      open_id?: string;
    };
  };
  message?: {
    message_id?: string;
    root_id?: string;
    parent_id?: string;
    thread_id?: string;
    chat_id?: string;
    chat_type?: string;
    message_type?: string;
    content?: string;
  };
}

export interface FeishuCardCallbackResponse {
  toast?: {
    type: 'info' | 'success' | 'warning' | 'error';
    content: string;
  };
  card?: {
    type: 'raw';
    data: FeishuCardJson;
  };
}

export interface FeishuTransportHandlers {
  onCardAction(event: FeishuCardActionEvent): Promise<FeishuCardCallbackResponse>;
  onInboundMessage(event: FeishuInboundMessageEvent): Promise<void>;
  onReady?(): void;
  onReconnecting?(): void;
  onReconnected?(): void;
  onError?(error: string): void;
}

export interface FeishuSentMessage {
  messageId?: string;
  rootId?: string;
  threadId?: string;
}

export interface FeishuReplyOptions {
  replyInThread?: boolean;
}

export interface FeishuTransport {
  start(handlers: FeishuTransportHandlers): Promise<void>;
  stop(): Promise<void>;
  isConnected(): boolean;
  sendCard(openId: string, card: FeishuCardJson): Promise<FeishuSentMessage>;
  replyCard(
    messageId: string,
    card: FeishuCardJson,
    options?: FeishuReplyOptions,
  ): Promise<FeishuSentMessage>;
  patchCard(messageId: string, card: FeishuCardJson): Promise<void>;
  replyText(
    messageId: string,
    text: string,
    options?: FeishuReplyOptions,
  ): Promise<FeishuSentMessage>;
  sendText(openId: string, text: string): Promise<FeishuSentMessage>;
}

export type FeishuTransportFactory = (credentials: FeishuCredentials) => FeishuTransport;

export function resolveUnsupportedEnvProxy(
  targetUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): { scheme: string } | undefined {
  const target = URL.parse(targetUrl);
  if (!target || (target.protocol !== 'http:' && target.protocol !== 'https:')) return;
  const read = (key: string) => env[key] || env[key.toUpperCase()] || '';
  const port = Number(target.port) || (target.protocol === 'https:' ? 443 : 80);
  for (const entry of read('no_proxy')
    .toLowerCase()
    .split(/[,\s]+/)) {
    const match = entry.match(/^(.+):(\d+)$/);
    if (match && Number(match[2]) !== port) continue;
    const host = match?.[1] ?? entry;
    if (host.startsWith('*') || host.startsWith('.')) {
      if (target.hostname.endsWith(host.replace(/^\*/, ''))) return;
    } else if (target.hostname === host) return;
  }
  const proxy = read(target.protocol.slice(0, -1) + '_proxy') || read('all_proxy');
  const scheme = proxy.match(/^\s*([a-z][a-z0-9+.-]*):\/\//i)?.[1]?.toLowerCase();
  if (scheme && scheme !== 'http' && scheme !== 'https') return { scheme };
}

const defaultHttpInstance = lark.defaultHttpInstance as lark.HttpInstance;

export function createFeishuHttpInstance(
  baseInstance: lark.HttpInstance = defaultHttpInstance,
  options: {
    env?: NodeJS.ProcessEnv;
    log?: PierPluginServerHost['log'];
    baseDomainUrl?: string;
  } = {},
): lark.HttpInstance {
  let warned = false;
  function protect<Data>(
    url: string | undefined,
    opts?: lark.HttpRequestOptions<Data> & { baseURL?: string; proxy?: unknown },
  ) {
    if (!url || opts?.proxy !== undefined) return opts;
    const target = /^https?:\/\//i.test(url)
      ? url
      : URL.parse(url, opts?.baseURL ?? options.baseDomainUrl)?.href;
    if (!target) return opts;
    const unsupported = resolveUnsupportedEnvProxy(target, options.env);
    if (!unsupported) return opts;
    if (!warned) {
      warned = true;
      options.log?.('warn', 'pier.notify.feishu.proxy_bypassed', {
        scheme: unsupported.scheme,
        reason: 'unsupported_axios_proxy_scheme',
      });
    }
    return { ...opts, proxy: false };
  }
  return {
    request: (opts) => baseInstance.request(protect(opts.url, opts)!),
    get: (url, opts) => baseInstance.get(url, protect(url, opts)),
    delete: (url, opts) => baseInstance.delete(url, protect(url, opts)),
    head: (url, opts) => baseInstance.head(url, protect(url, opts)),
    options: (url, opts) => baseInstance.options(url, protect(url, opts)),
    post: (url, data, opts) => baseInstance.post(url, data, protect(url, opts)),
    put: (url, data, opts) => baseInstance.put(url, data, protect(url, opts)),
    patch: (url, data, opts) => baseInstance.patch(url, data, protect(url, opts)),
  };
}

export interface LarkApiResponseLike {
  code?: unknown;
  msg?: unknown;
  data?: {
    message_id?: unknown;
    root_id?: unknown;
    thread_id?: unknown;
  };
}

export const FEISHU_STALE_ANCHOR_ERROR_CODES = new Set([230011, 230019, 230050]);

export function extractFeishuErrorCode(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const error = err as {
    response?: { data?: { code?: unknown } };
    feishuCode?: unknown;
    code?: unknown;
  };
  const apiCode = error.response?.data?.code;
  if (typeof apiCode === 'number') return apiCode;
  if (typeof error.feishuCode === 'number') return error.feishuCode;
  return typeof error.code === 'number' ? error.code : undefined;
}

/**
 * Validate Lark OpenAPI response envelopes (`code === 0`, and `data.message_id` when required).
 * Prevents HTTP 200 business-error responses from being silently treated as successful deliveries.
 */
export function assertLarkApiSuccess(
  operation: string,
  res: LarkApiResponseLike | undefined,
  requireMessageId = false,
): FeishuSentMessage {
  const code = res?.code;
  if (typeof code === 'number' && code !== 0) {
    throw Object.assign(
      new PierError('feishu_api_error', `飞书接口 ${operation} 返回错误（code=${code}）`, 502),
      { feishuCode: code },
    );
  }
  if (code !== undefined && code !== 0) {
    throw new PierError('feishu_api_error', `飞书接口 ${operation} 返回异常状态码`, 502);
  }
  const readId = (value: unknown) => (typeof value === 'string' && value.trim()) || undefined;
  const messageId = readId(res?.data?.message_id);
  if (requireMessageId && !messageId) {
    throw new PierError('feishu_api_error', `飞书接口 ${operation} 未返回有效消息 ID`, 502);
  }
  const rootId = readId(res?.data?.root_id);
  const threadId = readId(res?.data?.thread_id);
  return { messageId, ...(rootId && { rootId }), ...(threadId && { threadId }) };
}

export function redactKnownSecrets(text: string, secrets: readonly string[]): string {
  let out = scrubSensitiveTokens(text);
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out;
}

function extractSafeOperation(obj: {
  config?: { method?: unknown; url?: unknown };
  request?: { method?: unknown; path?: unknown };
}): string | undefined {
  const method =
    typeof obj.config?.method === 'string'
      ? obj.config.method.toUpperCase()
      : typeof obj.request?.method === 'string'
        ? obj.request.method.toUpperCase()
        : '';
  const rawUrl =
    typeof obj.config?.url === 'string'
      ? obj.config.url
      : typeof obj.request?.path === 'string'
        ? obj.request.path
        : '';
  if (!rawUrl) return undefined;
  let pathname = rawUrl.split('?', 1)[0] ?? '';
  if (/^https?:\/\//i.test(pathname)) {
    try {
      pathname = new URL(pathname).pathname;
    } catch {
      pathname = '';
    }
  }
  pathname = pathname.trim();
  if (!pathname) return undefined;
  return method ? `${method} ${pathname.slice(0, 120)}` : pathname.slice(0, 120);
}

/**
 * Build a sanitized logger for `@larksuiteoapi/node-sdk` (Client, WSClient, EventDispatcher).
 * Handles nested array envelopes passed by SDK's `LoggerProxy` & `formatErrors`, extracting only
 * operation path, HTTP status, business error code, and scrubbed WS connection summaries.
 * Never serializes raw AxiosError configs, request bodies (`app_secret`), headers, or message text.
 */
export function createSanitizedLarkLogger(
  log: PierPluginServerHost['log'],
  secrets: readonly string[] = [],
  onErrorSummary?: (summary: string) => void,
): {
  error(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  info(...args: unknown[]): void;
  debug(...args: unknown[]): void;
  trace(...args: unknown[]): void;
} {
  const emit = (level: 'debug' | 'info' | 'warn' | 'error', args: unknown[]) => {
    const parts: string[] = [];
    let httpStatus: number | undefined;
    let errorCode: string | number | undefined;
    let operation: string | undefined;

    const visit = (item: unknown, depth: number) => {
      if (depth > 4 || item === null || item === undefined) return;
      if (Array.isArray(item)) {
        for (const el of item) visit(el, depth + 1);
        return;
      }
      if (typeof item === 'string') {
        const cleaned = redactKnownSecrets(item, secrets).trim();
        if (cleaned) parts.push(cleaned.slice(0, 160));
        return;
      }
      if (typeof item === 'object') {
        const obj = item as {
          code?: unknown;
          status?: unknown;
          message?: unknown;
          msg?: unknown;
          config?: { method?: unknown; url?: unknown };
          request?: { method?: unknown; path?: unknown };
          response?: { status?: unknown; data?: { code?: unknown; msg?: unknown } };
        };
        if (httpStatus === undefined) {
          if (typeof obj.response?.status === 'number') httpStatus = obj.response.status;
          else if (typeof obj.status === 'number') httpStatus = obj.status;
        }
        if (errorCode === undefined) {
          if (typeof obj.response?.data?.code === 'number') errorCode = obj.response.data.code;
          else if (typeof obj.code === 'string' || typeof obj.code === 'number')
            errorCode = obj.code;
        }
        if (operation === undefined) {
          operation = extractSafeOperation(obj);
        }
        if (typeof obj.message === 'string') {
          const cleaned = redactKnownSecrets(obj.message, secrets).trim();
          if (cleaned) parts.push(cleaned.slice(0, 160));
        } else if (typeof obj.msg === 'string') {
          const cleaned = redactKnownSecrets(obj.msg, secrets).trim();
          if (cleaned) parts.push(cleaned.slice(0, 160));
        }
      }
    };

    visit(args, 0);
    // API error messages can quote the rejected card, including the answer.
    const summary = parts[0]?.startsWith('[ws]')
      ? [...new Set(parts)].join(' | ').slice(0, 240)
      : 'sdk_event';
    log(level, 'pier.notify.feishu.sdk', {
      summary,
      ...(operation !== undefined && { operation }),
      ...(httpStatus !== undefined && { httpStatus }),
      ...(errorCode !== undefined && { errorCode }),
    });
    if (level === 'error') onErrorSummary?.(summary);
  };
  return {
    error: (...args) => emit('error', args),
    warn: (...args) => emit('warn', args),
    info: (...args) => emit('info', args),
    debug: (...args) => emit('debug', args),
    trace: (...args) => emit('debug', args),
  };
}

export function createLarkSdkTransport(
  credentials: FeishuCredentials,
  log: PierPluginServerHost['log'],
): FeishuTransport {
  const baseDomainUrl =
    credentials.domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
  // Axios always resolves proxy settings from live `process.env`, so the bypass check must read
  // `process.env` as well (even when credentials come from an injected `FeishuChannelOptions.env`).
  const httpInstance = createFeishuHttpInstance(defaultHttpInstance, { log, baseDomainUrl });
  const sdkOptions = {
    appId: credentials.appId,
    appSecret: credentials.appSecret,
    domain: baseDomainUrl,
    httpInstance,
    loggerLevel: lark.LoggerLevel.warn,
  };
  const logger = createSanitizedLarkLogger(log, [credentials.appSecret]);
  const client = new lark.Client({ ...sdkOptions, logger });
  let closed = false;
  let wsClient: lark.WSClient | undefined;
  const isConnected = () => !closed && wsClient?.getConnectionStatus().state === 'connected';

  async function reply(
    messageId: string,
    msgType: 'interactive' | 'text',
    content: FeishuCardJson | { text: string },
    options?: FeishuReplyOptions,
  ) {
    const res = await client.im.v1.message.reply({
      path: { message_id: messageId },
      data: {
        msg_type: msgType,
        content: JSON.stringify(content),
        ...(options?.replyInThread ? { reply_in_thread: true } : {}),
      },
    });
    return assertLarkApiSuccess('im.v1.message.reply', res, true);
  }

  return {
    async start(handlers) {
      const wsLogger = createSanitizedLarkLogger(
        (...args) => {
          if (!closed) log(...args);
        },
        [credentials.appSecret],
        (summary) => {
          if (closed || isConnected() || !summary.startsWith('[ws]')) return;
          if (summary !== '[ws] | connect failed') handlers.onError?.(summary);
        },
      );
      wsClient = new lark.WSClient({
        ...sdkOptions,
        logger: wsLogger,
        handshakeTimeoutMs: 15_000,
        onReady: () => {
          if (!closed) handlers.onReady?.();
        },
        onReconnecting: () => {
          if (!closed) handlers.onReconnecting?.();
        },
        onReconnected: () => {
          if (!closed) handlers.onReconnected?.();
        },
        onError: (error) => {
          if (!closed) handlers.onError?.(error.message);
        },
      });
      const dispatcher = new lark.EventDispatcher({
        logger,
        loggerLevel: lark.LoggerLevel.warn,
      }).register({
        'im.message.receive_v1': async (data: unknown) => {
          if (!closed) await handlers.onInboundMessage(data as FeishuInboundMessageEvent);
        },
        'card.action.trigger': async (data: unknown) => {
          if (!closed) return handlers.onCardAction(data as FeishuCardActionEvent);
        },
      });
      await wsClient.start({ eventDispatcher: dispatcher });
    },
    async stop() {
      closed = true;
      wsClient?.close({ force: true });
    },
    isConnected,
    async sendCard(openId, card) {
      const res = await client.im.v1.message.create({
        params: { receive_id_type: 'open_id' },
        data: {
          receive_id: openId,
          msg_type: 'interactive',
          content: JSON.stringify(card),
        },
      });
      return assertLarkApiSuccess('im.v1.message.create', res, true);
    },
    replyCard: (messageId, card, options) => reply(messageId, 'interactive', card, options),
    async patchCard(messageId, card) {
      const res = await client.im.v1.message.patch({
        path: { message_id: messageId },
        data: { content: JSON.stringify(card) },
      });
      assertLarkApiSuccess('im.v1.message.patch', res, false);
    },
    replyText: (messageId, text, options) => reply(messageId, 'text', { text }, options),
    async sendText(openId, text) {
      const res = await client.im.v1.message.create({
        params: { receive_id_type: 'open_id' },
        data: {
          receive_id: openId,
          msg_type: 'text',
          content: JSON.stringify({ text }),
        },
      });
      return assertLarkApiSuccess('im.v1.message.create', res, true);
    },
  };
}
