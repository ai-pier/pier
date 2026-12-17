import { randomUUID } from 'node:crypto';
import * as lark from '@larksuiteoapi/node-sdk';
import {
  PierError,
  validateQuestionResponse,
  type Decision,
  type PendingQuestion,
  type QuestionResponse,
  type Receipt,
} from '@ai-pier/core';
import type { PierPluginServerHost, PluginSubject } from '@ai-pier/core/plugin';
import {
  normalizeBackgroundSubject,
  type FeishuAppConfigPublic,
  type FeishuBindingPublic,
  type FeishuDomain,
  type NotifyApprovalDetail,
  type NotifyEscalationDetail,
  type NotifyEventPayload,
} from '../model.ts';
import type { NotifyStore, StoredFeishuAction, StoredFeishuBinding } from '../store.ts';
import {
  buildActionStatusCard,
  buildApprovalCard,
  buildEscalationCard,
  buildQuestionCard,
  buildTurnTerminalCard,
  evaluateApprovalCardSafety,
  isSimpleSingleSelectQuestion,
  scrubSensitiveTokens,
  type FeishuCardJson,
} from './feishu-cards.ts';
import type { ChannelDeliveryResult, NotifyChannel } from './types.ts';

const FEISHU_SECRET_FILE = 'feishu-secret.json';
const PAIR_CODE_PATTERN = /^(?:\/pair\s+)?(PIER-[A-Z0-9]{4}-[A-Z0-9]{4})$/i;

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

export interface FeishuTransport {
  start(handlers: FeishuTransportHandlers): Promise<void>;
  stop(): Promise<void>;
  isConnected(): boolean;
  sendCard(openId: string, card: FeishuCardJson): Promise<{ messageId?: string }>;
  patchCard(messageId: string, card: FeishuCardJson): Promise<void>;
  replyText(messageId: string, text: string): Promise<{ messageId?: string }>;
  sendText(openId: string, text: string): Promise<{ messageId?: string }>;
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
  };
}

/**
 * Validate Lark OpenAPI response envelopes (`code === 0`, and `data.message_id` when required).
 * Prevents HTTP 200 business-error responses from being silently treated as successful deliveries.
 */
export function assertLarkApiSuccess(
  operation: string,
  res: LarkApiResponseLike | undefined,
  requireMessageId = false,
): { messageId?: string } {
  const code = res?.code;
  if (typeof code === 'number' && code !== 0) {
    throw new PierError('feishu_api_error', `飞书接口 ${operation} 返回错误（code=${code}）`, 502);
  }
  if (code !== undefined && code !== 0) {
    throw new PierError('feishu_api_error', `飞书接口 ${operation} 返回异常状态码`, 502);
  }
  const rawMessageId = res?.data?.message_id;
  const messageId =
    typeof rawMessageId === 'string' && rawMessageId.trim().length > 0
      ? rawMessageId.trim()
      : undefined;
  if (requireMessageId && !messageId) {
    throw new PierError('feishu_api_error', `飞书接口 ${operation} 未返回有效消息 ID`, 502);
  }
  return { messageId };
}

function redactKnownSecrets(text: string, secrets: readonly string[]): string {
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

function createLarkSdkTransport(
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
    async patchCard(messageId, card) {
      const res = await client.im.v1.message.patch({
        path: { message_id: messageId },
        data: { content: JSON.stringify(card) },
      });
      assertLarkApiSuccess('im.v1.message.patch', res, false);
    },
    async replyText(messageId, text) {
      const res = await client.im.v1.message.reply({
        path: { message_id: messageId },
        data: {
          msg_type: 'text',
          content: JSON.stringify({ text }),
        },
      });
      return assertLarkApiSuccess('im.v1.message.reply', res, true);
    },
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

function actionCardTitle(kind: StoredFeishuAction['kind']): string {
  switch (kind) {
    case 'approval':
      return 'AI Pier · 审批';
    case 'question':
      return 'AI Pier · 问答';
    case 'escalation':
      return 'AI Pier · 事项拍板';
  }
}

function parseInboundText(content: string | undefined): string {
  if (!content) return '';
  try {
    const parsed = JSON.parse(content) as { text?: unknown };
    const raw = typeof parsed.text === 'string' ? parsed.text : '';
    // Strip Feishu mention placeholders like "@_user_1 " when present.
    return raw.replace(/@_user_\d+\s*/g, '').trim();
  } catch {
    return '';
  }
}

function buildQuestionResponseFromCallback(
  pending: PendingQuestion,
  optionIndex: number | undefined,
  formValue: Record<string, unknown> | undefined,
): { response: QuestionResponse; summary: string } {
  if (optionIndex === -1) {
    const response: QuestionResponse = { key: pending.key, action: 'skip' };
    validateQuestionResponse(pending, response);
    return { response, summary: '跳过此问题' };
  }

  if (isSimpleSingleSelectQuestion(pending) && !formValue) {
    const q = pending.questions[0]!;
    const opt =
      typeof optionIndex === 'number' && Number.isInteger(optionIndex)
        ? q.options?.[optionIndex]
        : undefined;
    if (!opt) {
      throw new PierError('invalid_request', '所选回答选项无效。', 400);
    }
    const response: QuestionResponse = {
      key: pending.key,
      action: 'submit',
      answers: { [q.id]: [opt.value] },
    };
    validateQuestionResponse(pending, response);
    return { response, summary: scrubSensitiveTokens(opt.label) };
  }

  const resolveOptionToken = (
    q: PendingQuestion['questions'][number],
    raw: string,
  ): { value: string; label: string } => {
    const match = /^opt:(\d+)$/.exec(raw);
    if (!match) {
      throw new PierError('invalid_request', '所选回答选项无效。', 400);
    }
    const idx = Number(match[1]);
    const opt = Number.isInteger(idx) ? q.options?.[idx] : undefined;
    if (!opt) {
      throw new PierError('invalid_request', '所选回答选项无效。', 400);
    }
    return { value: opt.value, label: scrubSensitiveTokens(opt.label) };
  };

  const answers: Record<string, string[]> = {};
  const summaries: string[] = [];
  for (let i = 0; i < pending.questions.length; i++) {
    const q = pending.questions[i]!;
    const rawSelected = formValue?.[`q_${i}`];
    const rawCustom = formValue?.[`q_${i}_custom`];
    const selectedValues: string[] = [];
    const selectedLabels: string[] = [];
    if (Array.isArray(rawSelected)) {
      for (const item of rawSelected) {
        if (typeof item === 'string' && item.trim()) {
          const resolved = resolveOptionToken(q, item.trim());
          selectedValues.push(resolved.value);
          selectedLabels.push(resolved.label);
        }
      }
    } else if (typeof rawSelected === 'string' && rawSelected.trim()) {
      const resolved = resolveOptionToken(q, rawSelected.trim());
      selectedValues.push(resolved.value);
      selectedLabels.push(resolved.label);
    }
    const customText = typeof rawCustom === 'string' ? rawCustom.trim() : '';
    if (customText) {
      if (q.customId) {
        answers[q.customId] = [customText];
      } else {
        selectedValues.push(customText);
      }
      summaries.push(scrubSensitiveTokens(customText));
    }
    if (selectedValues.length > 0) {
      answers[q.id] = selectedValues;
      if (selectedLabels.length > 0) {
        summaries.push(selectedLabels.join(', '));
      }
    }
  }
  const response: QuestionResponse = {
    key: pending.key,
    action: 'submit',
    answers,
  };
  validateQuestionResponse(pending, response);
  return { response, summary: summaries.join(' / ') || '已提交回答' };
}

export interface FeishuChannelOptions {
  appId?: string;
  appSecret?: string;
  domain?: FeishuDomain;
  transportFactory?: FeishuTransportFactory;
  env?: NodeJS.ProcessEnv;
  initialConnectWaitMs?: number;
}

export class FeishuChannel implements NotifyChannel {
  readonly id = 'feishu';
  private readonly host: PierPluginServerHost;
  private readonly store: NotifyStore;
  private readonly options: FeishuChannelOptions;
  private readonly transportFactory: FeishuTransportFactory;
  private readonly pendingBackground = new Set<Promise<void>>();
  private transport?: FeishuTransport;
  private finishInitialConnect?: () => void;
  private activeCredentials?: FeishuCredentials;
  private hubActive = false;
  private lastError?: string;

  constructor(host: PierPluginServerHost, store: NotifyStore, options: FeishuChannelOptions = {}) {
    this.host = host;
    this.store = store;
    this.options = options;
    this.transportFactory =
      options.transportFactory ??
      ((credentials) => createLarkSdkTransport(credentials, host.log.bind(host)));
  }

  resolveCredentials(): FeishuCredentials | undefined {
    const env = this.options.env ?? process.env;
    if (this.options.appId?.trim() && this.options.appSecret?.trim()) {
      return {
        appId: this.options.appId.trim(),
        appSecret: this.options.appSecret.trim(),
        domain: this.options.domain ?? 'feishu',
        source: 'options',
      };
    }
    const envAppId = env.PIER_NOTIFY_FEISHU_APP_ID?.trim();
    const envSecret = env.PIER_NOTIFY_FEISHU_APP_SECRET?.trim();
    const envDomain = env.PIER_NOTIFY_FEISHU_DOMAIN?.trim() === 'lark' ? 'lark' : 'feishu';
    if (envAppId && envSecret) {
      return {
        appId: envAppId,
        appSecret: envSecret,
        domain: envDomain,
        source: 'env',
      };
    }
    const stored = this.store.readSecretFile<{
      appId?: string;
      appSecret?: string;
      domain?: FeishuDomain;
    }>(FEISHU_SECRET_FILE);
    if (stored?.appId?.trim() && stored?.appSecret?.trim()) {
      return {
        appId: stored.appId.trim(),
        appSecret: stored.appSecret.trim(),
        domain: stored.domain === 'lark' ? 'lark' : 'feishu',
        source: 'file',
      };
    }
    return undefined;
  }

  getAppConfigPublic(): FeishuAppConfigPublic {
    const creds = this.resolveCredentials();
    const stored = this.store.readSecretFile<{
      appId?: string;
      appSecret?: string;
      domain?: FeishuDomain;
    }>(FEISHU_SECRET_FILE);
    return {
      configured: Boolean(creds),
      ...(creds?.appId ? { appId: creds.appId } : stored?.appId ? { appId: stored.appId } : {}),
      hasSecret: Boolean(creds?.appSecret),
      secretSource: creds?.source ?? 'none',
      domain: creds?.domain ?? (stored?.domain === 'lark' ? 'lark' : 'feishu'),
      connected: Boolean(this.hubActive && this.transport?.isConnected()),
      ...(this.hubActive && this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  async updateAppConfig(patch: {
    appId?: string;
    appSecret?: string;
    domain?: FeishuDomain;
  }): Promise<FeishuAppConfigPublic> {
    const existing = this.store.readSecretFile<{
      appId?: string;
      appSecret?: string;
      domain?: FeishuDomain;
    }>(FEISHU_SECRET_FILE);
    const next = {
      appId: patch.appId?.trim() ?? existing?.appId ?? '',
      appSecret: patch.appSecret?.trim() ?? existing?.appSecret ?? '',
      domain: patch.domain ?? existing?.domain ?? 'feishu',
    };
    this.store.writeSecretFile(FEISHU_SECRET_FILE, next);
    if (this.hubActive) {
      await this.restartTransport(this.options.initialConnectWaitMs ?? 3_000);
    }
    return this.getAppConfigPublic();
  }

  private async restartTransport(waitMs = 0): Promise<void> {
    await this.stopTransport();
    if (this.hubActive && !this.transport) await this.startTransportIfConfigured(waitMs);
  }

  private async stopTransport(): Promise<void> {
    const prev = this.transport;
    const creds = this.activeCredentials;
    this.transport = undefined;
    this.activeCredentials = undefined;
    this.lastError = undefined;
    this.finishInitialConnect?.();
    if (!prev) return;
    try {
      await prev.stop();
    } catch (err) {
      this.host.log('warn', 'pier.notify.feishu.stop_failed', {
        error: redactKnownSecrets(err instanceof Error ? err.message : String(err), [
          creds?.appSecret ?? '',
        ]),
      });
    }
  }

  private async startTransportIfConfigured(waitMs: number): Promise<void> {
    const creds = this.resolveCredentials();
    if (!creds) {
      this.lastError = undefined;
      return;
    }
    const transport = this.transportFactory(creds);
    this.transport = transport;
    this.activeCredentials = creds;
    this.lastError = undefined;
    const active = () => this.getActiveTransport() === transport;
    const fields = { appId: creds.appId, domain: creds.domain };
    let reported = false;
    let settled = false;
    let finishWait: (() => void) | undefined;
    const notifySettled = () => {
      settled = true;
      finishWait?.();
    };
    const connected = (event: 'connected' | 'reconnected') => {
      if (!active()) return;
      reported = true;
      this.lastError = undefined;
      this.host.log('info', `pier.notify.feishu.${event}`, fields);
      notifySettled();
    };
    const onError = (error: string) => {
      if (!active()) return;
      reported = true;
      this.lastError = redactKnownSecrets(error, [creds.appSecret]).slice(0, 240);
      this.host.log('warn', 'pier.notify.feishu.connect_failed', {
        appId: creds.appId,
        error: this.lastError,
      });
      notifySettled();
    };
    try {
      await transport.start({
        onCardAction: async (event) => (active() ? this.handleCardAction(event) : {}),
        onInboundMessage: async (event) => {
          if (active()) await this.handleInboundMessage(event);
        },
        onReady: () => connected('connected'),
        onReconnecting: () => {
          if (active()) this.host.log('info', 'pier.notify.feishu.reconnecting', fields);
        },
        onReconnected: () => connected('reconnected'),
        onError,
      });
      if (active() && !reported) {
        if (transport.isConnected()) connected('connected');
        else this.host.log('info', 'pier.notify.feishu.connecting', fields);
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
    if (waitMs <= 0 || settled || !active()) return;
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        if (this.finishInitialConnect === finish) {
          this.finishInitialConnect = undefined;
        }
        finishWait = undefined;
        resolve();
      };
      finishWait = finish;
      this.finishInitialConnect = finish;
      const timer = setTimeout(finish, waitMs);
      timer.unref?.();
    });
  }

  async start(): Promise<void> {
    this.hubActive = true;
    await this.restartTransport();
  }

  async stop(): Promise<void> {
    this.hubActive = false;
    await this.stopTransport();
    await this.flushPendingActions();
  }

  async flushPendingActions(): Promise<void> {
    if (!this.pendingBackground.size) return;
    await Promise.allSettled([...this.pendingBackground]);
  }

  private trackBackground(task: Promise<void>): void {
    const settled = task
      .catch((err) => {
        this.host.log('warn', 'pier.notify.feishu.background_failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .then(() => {
        this.pendingBackground.delete(settled);
      });
    this.pendingBackground.add(settled);
  }

  getBindingPublic(principalId: string): FeishuBindingPublic {
    const activeAppId = this.resolveCredentials()?.appId;
    return this.store.getFeishuBindingPublic(principalId, activeAppId);
  }

  isConfiguredFor(principalId: string): boolean {
    const creds = this.resolveCredentials();
    if (!creds) return false;
    const binding = this.store.getFeishuBinding(principalId);
    return Boolean(binding && binding.appId === creds.appId);
  }

  private getActiveTransport(): FeishuTransport | undefined {
    if (!this.hubActive) return undefined;
    return this.transport;
  }

  private async safeReplyText(
    transport: FeishuTransport,
    messageId: string,
    text: string,
  ): Promise<{ messageId?: string } | undefined> {
    try {
      return await transport.replyText(messageId, text);
    } catch (err) {
      this.host.log('warn', 'pier.notify.feishu.reply_failed', {
        messageId,
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  async send(notification: NotifyEventPayload): Promise<ChannelDeliveryResult> {
    // Strictly never send or recreate transport once Hub mode is deactivated (Node switch / shutdown).
    const transport = this.getActiveTransport();
    if (!transport) return { delivered: false, skipped: true };
    const creds = this.resolveCredentials();
    if (!creds) return { delivered: false, skipped: true };
    const binding = this.store.getFeishuBinding(notification.principalId);
    if (!binding || binding.appId !== creds.appId) return { delivered: false, skipped: true };

    let card: FeishuCardJson;
    if (notification.category === 'approval' && notification.approval) {
      const safety = evaluateApprovalCardSafety(notification.approval);
      const action = this.store.createFeishuAction({
        principalId: notification.principalId,
        appId: binding.appId,
        tenantKey: binding.tenantKey,
        openId: binding.openId,
        kind: 'approval',
        sessionId: notification.sessionId,
        payload: {
          approval: notification.approval,
          allowedChoices: safety.allowedChoices,
        },
      });
      card = buildApprovalCard({
        actionId: action.actionId,
        sessionTitle: notification.title,
        approval: notification.approval,
      }).card;
    } else if (notification.category === 'question' && notification.question) {
      const action = this.store.createFeishuAction({
        principalId: notification.principalId,
        appId: binding.appId,
        tenantKey: binding.tenantKey,
        openId: binding.openId,
        kind: 'question',
        sessionId: notification.sessionId,
        payload: { pending: notification.question.pending },
      });
      card = buildQuestionCard({
        actionId: action.actionId,
        sessionTitle: notification.title,
        question: notification.question,
      });
    } else if (notification.category === 'escalation' && notification.escalation) {
      const { escalation } = notification;
      if (escalation.source === 'matters-next') {
        card = buildEscalationCard({ escalation });
      } else {
        const action = this.store.createFeishuAction({
          principalId: notification.principalId,
          appId: binding.appId,
          tenantKey: binding.tenantKey,
          openId: binding.openId,
          kind: 'escalation',
          sessionId: notification.sessionId,
          payload: { escalation },
        });
        card = buildEscalationCard({ actionId: action.actionId, escalation });
      }
    } else if (notification.category === 'turn_terminal' && notification.turnTerminal) {
      card = buildTurnTerminalCard({
        sessionTitle: notification.title,
        deviceName: notification.deviceName,
        turnTerminal: notification.turnTerminal,
      });
    } else {
      return { delivered: false, skipped: true };
    }

    try {
      const sent = await transport.sendCard(binding.openId, card);
      if (!sent.messageId) {
        return { delivered: false, error: '飞书发送卡片未返回消息 ID。' };
      }
      this.store.recordFeishuThread({
        messageId: sent.messageId,
        rootId: sent.messageId,
        principalId: notification.principalId,
        sessionId: notification.escalation?.childSessionId ?? notification.sessionId,
        category: notification.category,
      });
      return { delivered: true, externalMessageId: sent.messageId };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { delivered: false, error: msg };
    }
  }

  async sendTest(
    principalId: string,
    _subject: PluginSubject,
    sessionId?: string,
  ): Promise<ChannelDeliveryResult> {
    if (!this.hubActive) {
      return { delivered: false, error: '当前主机为已配对 Node，飞书通道仅在 Hub 节点运行。' };
    }
    const transport = this.getActiveTransport();
    if (!transport) {
      return { delivered: false, error: '尚未配置或启动飞书长连接。' };
    }
    const creds = this.resolveCredentials();
    const binding = this.store.getFeishuBinding(principalId);
    if (!binding) {
      return { delivered: false, error: '尚未绑定飞书账号。' };
    }
    if (creds && binding.appId !== creds.appId) {
      return {
        delivered: false,
        error: '当前飞书应用已更换，原绑定已失效，请重新生成配对码完成绑定。',
      };
    }
    try {
      const card: FeishuCardJson = {
        config: { wide_screen_mode: true },
        header: {
          template: 'blue',
          title: { tag: 'plain_text', content: 'AI Pier · 飞书通道测试' },
        },
        elements: [
          {
            tag: 'div',
            text: {
              tag: 'lark_md',
              content:
                '飞书长连接与交互卡片通道已连通。后续审批、多选题、事项升级与主控/独立会话最终回复将直达此处。',
            },
          },
          ...(sessionId
            ? [
                {
                  tag: 'note',
                  elements: [
                    {
                      tag: 'plain_text',
                      content: `会话 ID：${sessionId} · 直接回复此卡片话题可向该会话发消息`,
                    },
                  ],
                },
              ]
            : []),
        ],
      };
      const sent = await transport.sendCard(binding.openId, card);
      if (!sent.messageId) {
        return { delivered: false, error: '飞书发送测试卡片未返回消息 ID。' };
      }
      if (sessionId) {
        this.store.recordFeishuThread({
          messageId: sent.messageId,
          rootId: sent.messageId,
          principalId,
          sessionId,
          category: 'test',
        });
      }
      return { delivered: true, externalMessageId: sent.messageId };
    } catch (err) {
      return { delivered: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Handle `card.action.trigger` within Feishu's strict 3-second response budget:
   * 1) Synchronously verify caller identity, expiry, and option validity;
   * 2) Atomically claim the action in SQLite;
   * 3) Immediately return a processing card update;
   * 4) Dispatch the native Pier action asynchronously via `host.requestAs(subject, { origin: 'human', ... })`
   *    and patch the card with the final outcome.
   */
  async handleCardAction(event: FeishuCardActionEvent): Promise<FeishuCardCallbackResponse> {
    const value = event.action?.value;
    const actionId = typeof value?.actionId === 'string' ? value.actionId.trim() : '';
    const optionIndex =
      typeof value?.optionIndex === 'number' && Number.isInteger(value.optionIndex)
        ? value.optionIndex
        : undefined;
    const openId = event.operator?.open_id?.trim() ?? '';
    const tenantKey =
      event.header?.tenant_key?.trim() ||
      event.tenant_key?.trim() ||
      event.operator?.tenant_key?.trim() ||
      '';
    const appId =
      event.header?.app_id?.trim() ||
      event.app_id?.trim() ||
      this.activeCredentials?.appId ||
      this.resolveCredentials()?.appId ||
      '';
    const messageId = event.context?.open_message_id?.trim() || event.open_message_id?.trim() || '';

    if (!actionId) {
      return { toast: { type: 'error', content: '无效的卡片操作标识。' } };
    }
    const existing = this.store.getFeishuAction(actionId);
    if (!existing) {
      return { toast: { type: 'error', content: '未找到对应的通知卡片操作记录。' } };
    }
    if (
      !openId ||
      openId !== existing.openId ||
      (appId && appId !== existing.appId) ||
      (tenantKey && tenantKey !== existing.tenantKey)
    ) {
      return { toast: { type: 'error', content: '无权操作此通知卡片（非绑定本人）。' } };
    }
    const binding = this.store.getFeishuBindingByIdentity(
      existing.appId,
      existing.tenantKey,
      existing.openId,
    );
    if (!binding || binding.principalId !== existing.principalId) {
      return { toast: { type: 'error', content: '飞书绑定关系已失效，请重新绑定。' } };
    }

    // Validate option/form input BEFORE claiming so malformed input doesn't consume the action.
    let prepared:
      | {
          kind: 'approval';
          decision: Decision;
          key: string;
          summary: string;
        }
      | {
          kind: 'question';
          response: QuestionResponse;
          summary: string;
        }
      | {
          kind: 'escalation';
          escalation: NotifyEscalationDetail;
          optionIndex: number;
          optionText: string;
          summary: string;
        };

    try {
      if (existing.kind === 'approval') {
        const approval = existing.payload.approval as NotifyApprovalDetail;
        const safety = evaluateApprovalCardSafety(approval);
        const allowedChoices = (existing.payload.allowedChoices as Decision[] | undefined) ?? [];
        const decision = optionIndex !== undefined ? allowedChoices[optionIndex] : undefined;
        if (decision !== 'accept' && decision !== 'decline') {
          return { toast: { type: 'error', content: '无效的审批选项。' } };
        }
        if (decision === 'accept' && (!safety.hasDescription || safety.descriptionTruncated)) {
          return {
            toast: {
              type: 'error',
              content: '审批依据不完整或已截断，禁止一键批准，请在 Pier Web 核实后操作。',
            },
          };
        }
        prepared = {
          kind: 'approval',
          decision,
          key: approval.key,
          summary: decision === 'accept' ? '批准' : '拒绝',
        };
      } else if (existing.kind === 'question') {
        const pending = existing.payload.pending as PendingQuestion;
        const built = buildQuestionResponseFromCallback(
          pending,
          optionIndex,
          event.action?.form_value,
        );
        prepared = {
          kind: 'question',
          response: built.response,
          summary: built.summary,
        };
      } else {
        const escalation = existing.payload.escalation as NotifyEscalationDetail;
        const optText = optionIndex !== undefined ? escalation.options?.[optionIndex] : undefined;
        if (optionIndex === undefined || typeof optText !== 'string') {
          return { toast: { type: 'error', content: '无效的拍板选项索引。' } };
        }
        prepared = {
          kind: 'escalation',
          escalation,
          optionIndex,
          optionText: scrubSensitiveTokens(optText),
          summary: scrubSensitiveTokens(optText),
        };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '操作参数无效。';
      return { toast: { type: 'error', content: msg } };
    }

    const requestId = randomUUID();
    const claim = this.store.claimFeishuAction(actionId, {
      requestId,
      selectedIndex: optionIndex,
      selectedValue: prepared.summary,
    });
    if (!claim.claimed) {
      if (claim.reason === 'expired') {
        return { toast: { type: 'warning', content: '该通知卡片已过期，请在 Pier Web 中处理。' } };
      }
      return { toast: { type: 'info', content: '该操作已提交或已被处理，请勿重复点击。' } };
    }

    const title = actionCardTitle(existing.kind);
    this.trackBackground(
      this.executeClaimedAction({
        action: claim.action,
        binding,
        requestId,
        messageId,
        title,
        prepared,
      }),
    );

    return {
      toast: { type: 'info', content: '已提交，正在处理…' },
      card: {
        type: 'raw',
        data: buildActionStatusCard({
          title,
          sessionId: existing.sessionId,
          status: 'processing',
          detail: `已提交选择：**${prepared.summary}**\n正在同步到原会话…`,
        }),
      },
    };
  }

  private async executeClaimedAction(input: {
    action: StoredFeishuAction;
    binding: StoredFeishuBinding;
    requestId: string;
    messageId: string;
    title: string;
    prepared:
      | { kind: 'approval'; decision: Decision; key: string; summary: string }
      | { kind: 'question'; response: QuestionResponse; summary: string }
      | {
          kind: 'escalation';
          escalation: NotifyEscalationDetail;
          optionIndex: number;
          optionText: string;
          summary: string;
        };
  }): Promise<void> {
    const { action, binding, requestId, messageId, title, prepared } = input;
    const subject = normalizeBackgroundSubject(
      this.store.getPrincipalSubject(binding.principalId) ?? binding.subject,
    );
    let status: 'succeeded' | 'failed' = 'succeeded';
    let detail = '';

    try {
      if (prepared.kind === 'approval') {
        await this.host.requestAs(subject, {
          origin: 'human',
          method: 'POST',
          url: '/api/sessions/' + encodeURIComponent(action.sessionId) + '/approvals/decision',
          payload: {
            key: prepared.key,
            decision: prepared.decision,
            requestId,
          },
        });
        detail = `已完成审批：**${prepared.summary}**`;
      } else if (prepared.kind === 'question') {
        await this.host.requestAs(subject, {
          origin: 'human',
          method: 'POST',
          url: '/api/sessions/' + encodeURIComponent(action.sessionId) + '/questions/answer',
          payload: {
            ...prepared.response,
            requestId,
          },
        });
        detail = `已提交回答：**${prepared.summary}**`;
      } else {
        const res = await this.host.requestAs<{
          delegation?: {
            escalation?: {
              resolution?: string;
              resolvedTarget?: 'child' | 'supervisor';
              resolvedOptionIndex?: number;
              resolvedRequestId?: string;
            };
          };
          duplicate?: boolean;
        }>(subject, {
          origin: 'human',
          method: 'POST',
          url:
            '/api/matters/delegations/' +
            encodeURIComponent(prepared.escalation.delegationId) +
            '/resolve',
          payload: {
            requestId,
            escalationRevision: prepared.escalation.escalationRevision,
            optionIndex: prepared.optionIndex,
            target: 'child',
          },
        });
        const settled = res?.delegation?.escalation;
        const settledByOther = Boolean(
          (settled?.resolvedRequestId && settled.resolvedRequestId !== requestId) ||
          (settled?.resolvedTarget && settled.resolvedTarget !== 'child') ||
          (typeof settled?.resolvedOptionIndex === 'number' &&
            settled.resolvedOptionIndex !== prepared.optionIndex) ||
          (res?.duplicate && settled?.resolution && settled.resolution !== prepared.optionText),
        );
        if (settledByOther) {
          const targetLabel = settled?.resolvedTarget === 'supervisor' ? '主控会话' : '子会话';
          const actualOption =
            settled?.resolution?.trim() ||
            (typeof settled?.resolvedOptionIndex === 'number'
              ? prepared.escalation.options[settled.resolvedOptionIndex]
              : undefined);
          detail = actualOption
            ? `该事项已由其他操作拍板并通知${targetLabel}：**${actualOption}**（本次点击未重复发送）`
            : `该事项已由其他操作拍板并通知${targetLabel}（本次点击未重复发送）`;
        } else {
          detail = `已拍板并通知子会话：**${prepared.optionText}**`;
        }
      }
    } catch (err) {
      status = 'failed';
      const msg = err instanceof Error ? err.message : String(err);
      detail = `执行失败（未自动重试）：${msg}`;
      this.host.log('warn', 'pier.notify.feishu.action_failed', {
        actionId: action.actionId,
        kind: action.kind,
        requestId,
        error: msg,
      });
    }

    this.store.settleFeishuAction(action.actionId, status, detail);
    if (messageId && this.transport) {
      try {
        await this.transport.patchCard(
          messageId,
          buildActionStatusCard({
            title,
            sessionId: action.sessionId,
            status,
            detail,
          }),
        );
      } catch (err) {
        this.host.log('warn', 'pier.notify.feishu.patch_card_failed', {
          actionId: action.actionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /**
   * Handle `im.message.receive_v1`:
   * - One-time pair code redemption (`PIER-XXXX-XXXX`);
   * - Thread reply continuation (`root_id` / `parent_id` -> mapped session with `origin: 'human'`;
   *   missing mapping explicitly errors and NEVER silently creates a new session);
   * - Direct message text dispatch to user's bound default session target or default matter.
   */
  async handleInboundMessage(event: FeishuInboundMessageEvent): Promise<void> {
    const senderType = event.sender?.sender_type;
    if (senderType && senderType !== 'user') return;
    const message = event.message;
    if (message?.chat_type && message.chat_type !== 'p2p') return;
    const messageId = message?.message_id?.trim() ?? '';
    const openId = event.sender?.sender_id?.open_id?.trim() ?? '';
    if (!messageId || !openId) return;
    if (!this.store.tryClaimInboundMessage(messageId)) return;

    const appId =
      event.app_id?.trim() ||
      this.activeCredentials?.appId ||
      this.resolveCredentials()?.appId ||
      '';
    const tenantKey = event.tenant_key?.trim() || event.sender?.tenant_key?.trim() || 'default';
    const transport = this.getActiveTransport();
    if (!transport) return;

    if (message?.message_type !== 'text') {
      await this.safeReplyText(
        transport,
        messageId,
        '当前版本仅支持文字消息（手机端可直接使用飞书键盘语音转文字）。',
      );
      return;
    }
    const text = parseInboundText(message.content);
    if (!text) return;

    // 1. Check one-time pair code binding first.
    const pairMatch = PAIR_CODE_PATTERN.exec(text);
    if (pairMatch) {
      const code = pairMatch[1]!;
      const redeemed = this.store.redeemFeishuPairCode(code, {
        appId,
        tenantKey,
        openId,
      });
      if (redeemed.ok) {
        await this.safeReplyText(
          transport,
          messageId,
          '绑定成功！你的飞书账号已与 AI Pier 关联，后续通知卡片与话题追问均可直达原会话。',
        );
      } else {
        const reasonText =
          redeemed.reason === 'expired'
            ? '配对码已过期，请在 AI Pier 设置页重新生成。'
            : redeemed.reason === 'used'
              ? '该配对码已被使用，请重新生成。'
              : '配对码无效，请核对后重试。';
        await this.safeReplyText(transport, messageId, reasonText);
      }
      return;
    }

    // 2. Require active binding.
    const binding = this.store.getFeishuBindingByIdentity(appId, tenantKey, openId);
    if (!binding) {
      await this.safeReplyText(
        transport,
        messageId,
        '当前飞书账号尚未绑定 AI Pier。请先在 Pier 设置 → Notify 中生成配对码，并直接发送给我完成绑定。',
      );
      return;
    }
    const subject = normalizeBackgroundSubject(
      this.store.getPrincipalSubject(binding.principalId) ?? binding.subject,
    );

    // 3. Thread reply -> strictly continue original session; never silently create a new session.
    const rootId = message.root_id?.trim();
    const parentId = message.parent_id?.trim();
    if (rootId || parentId) {
      const thread = this.store.resolveFeishuThread({ rootId, parentId });
      if (!thread) {
        await this.safeReplyText(
          transport,
          messageId,
          '未找到该话题对应的 Pier 会话映射，无法续聊（系统不会自动新建会话）。',
        );
        return;
      }
      if (thread.principalId !== binding.principalId) {
        await this.safeReplyText(transport, messageId, '无权向该话题对应的会话发送消息。');
        return;
      }
      try {
        await this.host.requestAs<Receipt>(subject, {
          origin: 'human',
          method: 'POST',
          url: '/api/sessions/' + encodeURIComponent(thread.sessionId) + '/messages',
          payload: { text, requestId: randomUUID() },
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.safeReplyText(transport, messageId, `发送至原会话失败：${msg}`);
        return;
      }
      // Decoupled from native send: persist thread mapping and attempt ack without falsely reporting failure.
      this.store.recordFeishuThread({
        messageId,
        rootId: rootId || thread.rootId || thread.messageId,
        principalId: binding.principalId,
        sessionId: thread.sessionId,
        category: 'reply',
      });
      const ack = await this.safeReplyText(
        transport,
        messageId,
        `已发送至原会话（${thread.sessionId}）。`,
      );
      if (ack?.messageId) {
        this.store.recordFeishuThread({
          messageId: ack.messageId,
          rootId: rootId || thread.rootId || thread.messageId,
          principalId: binding.principalId,
          sessionId: thread.sessionId,
          category: 'reply',
        });
      }
      return;
    }

    // 4. Direct message text dispatch to configured default target.
    const target = binding.defaultTarget;
    if (!target) {
      await this.safeReplyText(
        transport,
        messageId,
        '尚未配置默认派单目标。请在 AI Pier 设置 → Notify 中配置默认设备/引擎/目录或默认事项后再私聊派单。',
      );
      return;
    }

    let createdSessionId = '';
    try {
      if (target.mode === 'matter') {
        const res = await this.host.requestAs<{
          delegation?: { childSessionId?: string };
          receipt?: Receipt;
        }>(subject, {
          origin: 'human',
          method: 'POST',
          url: '/api/matters/dispatch',
          payload: {
            matterId: target.matterId,
            ...(target.supervisorSessionId && { supervisorSessionId: target.supervisorSessionId }),
            ...(target.deviceId && { deviceId: target.deviceId }),
            ...(target.agent && { agent: target.agent }),
            ...(target.cwd && { cwd: target.cwd }),
            text,
            goal: text.slice(0, 120),
            ...(target.pierMcp && { pierMcp: target.pierMcp }),
            requestId: randomUUID(),
          },
        });
        createdSessionId = res.delegation?.childSessionId || res.receipt?.sessionId || '';
      } else {
        const receipt = await this.host.requestAs<Receipt>(subject, {
          origin: 'human',
          method: 'POST',
          url: '/api/workspace/sessions',
          payload: {
            deviceId: target.deviceId,
            agent: target.agent,
            cwd: target.cwd,
            text,
            pierMcp: target.pierMcp ?? 'read',
            requestId: randomUUID(),
          },
        });
        createdSessionId = receipt.sessionId || '';
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.safeReplyText(transport, messageId, `派单失败：${msg}`);
      return;
    }

    // Persist thread mapping BEFORE attempting Feishu ack so an ack network failure
    // never drops thread continuity or tricks the user into re-sending a duplicate task.
    if (createdSessionId) {
      this.store.recordFeishuThread({
        messageId,
        rootId: messageId,
        principalId: binding.principalId,
        sessionId: createdSessionId,
        category: 'dispatch',
      });
    }
    const ack = await this.safeReplyText(
      transport,
      messageId,
      createdSessionId
        ? `已为你创建会话（${createdSessionId}），直接在此话题下回复即可继续对话。`
        : '已派发任务。',
    );
    if (createdSessionId && ack?.messageId) {
      this.store.recordFeishuThread({
        messageId: ack.messageId,
        rootId: messageId,
        principalId: binding.principalId,
        sessionId: createdSessionId,
        category: 'dispatch',
      });
    }
  }
}
