import { isIP } from 'node:net';
import webpush from 'web-push';
import { PierError } from '@ai-pier/core';
import type { PluginSubject } from '@ai-pier/core/plugin';
import type { NotifyCategory, NotifyEventPayload } from '../model.ts';
import type { NotifyStore } from '../store.ts';
import type { ChannelDeliveryResult, NotifyChannel } from './types.ts';

export interface VapidKeyPair {
  publicKey: string;
  privateKey: string;
  subject: string;
}

export interface WebPushSendInput {
  subscription: {
    endpoint: string;
    keys: {
      p256dh: string;
      auth: string;
    };
  };
  payload: string;
  timeoutMs: number;
  vapidDetails: {
    subject: string;
    publicKey: string;
    privateKey: string;
  };
}

export type WebPushSender = (input: WebPushSendInput) => Promise<{ statusCode?: number } | void>;

const VAPID_SECRET_FILE = 'vapid.json';
const DEFAULT_VAPID_SUBJECT = 'https://ai-pier.local';
export const DEFAULT_WEB_PUSH_TIMEOUT_MS = 10_000;

const TRUSTED_PUSH_EXACT_HOSTS = new Set([
  'fcm.googleapis.com',
  'android.googleapis.com',
  'updates.push.services.mozilla.com',
  'web.push.apple.com',
]);

const TRUSTED_PUSH_HOST_SUFFIXES = [
  '.fcm.googleapis.com',
  '.push.services.mozilla.com',
  '.push.apple.com',
  '.notify.windows.com',
  '.push.samsungosp.com',
  '.push.opera.com',
];

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+={0,2}$/;

/**
 * Validate that a Web Push subscription endpoint points to a known HTTPS browser Push Service.
 * Prevents SSRF to localhost, private RFC1918 networks, metadata services, or arbitrary hosts.
 */
export function validateWebPushEndpoint(
  rawEndpoint: string,
  extraTrustedHosts?: readonly string[],
): { endpoint: string; host: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawEndpoint.trim());
  } catch {
    throw new PierError('invalid_push_endpoint', '推送订阅地址格式无效。', 400);
  }
  if (parsed.protocol !== 'https:') {
    throw new PierError('invalid_push_endpoint', '推送订阅地址必须使用 HTTPS 协议。', 400);
  }
  if (parsed.username || parsed.password) {
    throw new PierError('invalid_push_endpoint', '推送订阅地址不能包含认证凭据。', 400);
  }
  if (parsed.port && parsed.port !== '443') {
    throw new PierError('invalid_push_endpoint', '推送订阅地址不允许使用非标准端口。', 400);
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || host.endsWith('.') || isIP(host) !== 0) {
    throw new PierError(
      'invalid_push_endpoint',
      '推送订阅地址必须使用受信任的域名，禁止 IP 直连。',
      400,
    );
  }
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new PierError('invalid_push_endpoint', '推送订阅地址不能指向本机或内网域名。', 400);
  }
  const extraSet = new Set(
    (extraTrustedHosts ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean),
  );
  const trusted =
    TRUSTED_PUSH_EXACT_HOSTS.has(host) ||
    extraSet.has(host) ||
    TRUSTED_PUSH_HOST_SUFFIXES.some(
      (suffix) => host.endsWith(suffix) && host.length > suffix.length,
    );
  if (!trusted) {
    throw new PierError(
      'invalid_push_endpoint',
      `推送订阅域名（${host}）不在受信任的浏览器 Push Service 白名单内。`,
      400,
    );
  }
  return { endpoint: parsed.toString(), host };
}

export function validateWebPushKeys(keys: { p256dh: string; auth: string }): void {
  if (!BASE64URL_PATTERN.test(keys.p256dh) || !BASE64URL_PATTERN.test(keys.auth)) {
    throw new PierError('invalid_request', 'Web Push 加密密钥格式无效。', 400);
  }
}

function categoryLabel(category: NotifyCategory, status?: 'completed' | 'failed'): string {
  switch (category) {
    case 'approval':
      return 'AI Pier · 需要审批';
    case 'question':
      return 'AI Pier · 需要回答问题';
    case 'escalation':
      return 'AI Pier · 事项需要拍板';
    case 'turn_terminal':
      return status === 'failed' ? 'AI Pier · 任务执行失败' : 'AI Pier · 会话已回复';
  }
}

function sanitizeDeviceName(raw: string | undefined): string {
  if (!raw) return '';
  const cleaned = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > 32 ? cleaned.slice(0, 31) + '…' : cleaned;
}

function fixedCategorySummary(category: NotifyCategory, status?: 'completed' | 'failed'): string {
  switch (category) {
    case 'approval':
      return '有会话等待审批确认，点击进入处理';
    case 'question':
      return '有会话等待回答问题，点击进入查看';
    case 'escalation':
      return '有事项升级等待人工拍板，点击进入决策';
    case 'turn_terminal':
      return status === 'failed' ? '任务执行失败，点击查看详情' : '会话已回复，点击查看详情';
  }
}

/**
 * Build minimal, sanitized Web Push payload matching `apps/web/src/pwa/sw.js`.
 * Uses ONLY fixed safe category summaries (optionally with safe device name) and public sessionId.
 * Never includes raw session titles, first user prompts, matter goals, commands, or auth tokens.
 */
export function buildSanitizedWebPushPayload(notification: NotifyEventPayload): {
  title: string;
  body: string;
  sessionId: string;
  category: NotifyCategory;
  tag: string;
} {
  const safeDevice =
    notification.category === 'turn_terminal' ? '' : sanitizeDeviceName(notification.deviceName);
  const summary = fixedCategorySummary(notification.category, notification.turnTerminal?.status);
  return {
    title: categoryLabel(notification.category, notification.turnTerminal?.status),
    body: safeDevice ? `[${safeDevice}] ${summary}` : summary,
    sessionId: notification.sessionId,
    category: notification.category,
    tag: `pier-${notification.category}-${notification.sessionId}`,
  };
}

function extractPushStatusCode(err: unknown): number | undefined {
  if (err && typeof err === 'object' && 'statusCode' in err) {
    const code = (err as { statusCode?: unknown }).statusCode;
    if (typeof code === 'number' && Number.isFinite(code)) return code;
  }
  return undefined;
}

export class WebPushChannel implements NotifyChannel {
  readonly id = 'web-push';
  private readonly store: NotifyStore;
  private readonly sender: WebPushSender;
  private readonly extraTrustedHosts?: readonly string[];
  private readonly timeoutMs: number;
  private readonly vapid: VapidKeyPair;

  constructor(
    store: NotifyStore,
    options: {
      sender?: WebPushSender;
      vapidSubject?: string;
      extraTrustedHosts?: readonly string[];
      timeoutMs?: number;
    } = {},
  ) {
    this.store = store;
    this.extraTrustedHosts = options.extraTrustedHosts;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_WEB_PUSH_TIMEOUT_MS;
    this.sender =
      options.sender ??
      (async ({ subscription, payload, vapidDetails, timeoutMs }) => {
        const res = await webpush.sendNotification(subscription, payload, {
          vapidDetails,
          TTL: 300,
          timeout: timeoutMs,
        });
        return { statusCode: res.statusCode };
      });
    this.vapid = this.loadOrCreateVapidKeys(options.vapidSubject ?? DEFAULT_VAPID_SUBJECT);
  }

  private loadOrCreateVapidKeys(subject: string): VapidKeyPair {
    const existing = this.store.readSecretFile<Partial<VapidKeyPair>>(VAPID_SECRET_FILE);
    if (
      existing &&
      typeof existing.publicKey === 'string' &&
      existing.publicKey.trim() &&
      typeof existing.privateKey === 'string' &&
      existing.privateKey.trim()
    ) {
      return {
        publicKey: existing.publicKey,
        privateKey: existing.privateKey,
        subject:
          typeof existing.subject === 'string' && existing.subject.trim()
            ? existing.subject
            : subject,
      };
    }
    const generated = webpush.generateVAPIDKeys();
    const pair: VapidKeyPair = {
      publicKey: generated.publicKey,
      privateKey: generated.privateKey,
      subject,
    };
    this.store.writeSecretFile(VAPID_SECRET_FILE, pair);
    return pair;
  }

  /** Expose ONLY the VAPID public key. The private key never leaves the server. */
  getPublicKey(): string {
    return this.vapid.publicKey;
  }

  validateSubscription(input: { endpoint: string; keys: { p256dh: string; auth: string } }): {
    endpoint: string;
    host: string;
  } {
    validateWebPushKeys(input.keys);
    return validateWebPushEndpoint(input.endpoint, this.extraTrustedHosts);
  }

  isConfiguredFor(principalId: string): boolean {
    return this.store.countWebPushSubscriptions(principalId).active > 0;
  }

  private async deliverToSubscriptions(
    principalId: string,
    payloadJson: string,
  ): Promise<ChannelDeliveryResult> {
    const subs = this.store.listActiveWebPushSubscriptionsInternal(principalId);
    if (!subs.length) {
      return { delivered: false, skipped: true };
    }
    let deliveredCount = 0;
    const errors: string[] = [];
    for (const sub of subs) {
      try {
        await this.sender({
          subscription: {
            endpoint: sub.endpoint,
            keys: { p256dh: sub.p256dh, auth: sub.auth },
          },
          payload: payloadJson,
          timeoutMs: this.timeoutMs,
          vapidDetails: {
            subject: this.vapid.subject,
            publicKey: this.vapid.publicKey,
            privateKey: this.vapid.privateKey,
          },
        });
        deliveredCount += 1;
        if (sub.lastError) {
          this.store.recordWebPushError(sub.id, null);
        }
      } catch (err) {
        const statusCode = extractPushStatusCode(err);
        const msg = err instanceof Error ? err.message : String(err);
        if (statusCode === 404 || statusCode === 410) {
          this.store.deactivateWebPushSubscription(sub.id, `HTTP ${statusCode}: 订阅已失效`);
        } else {
          this.store.recordWebPushError(sub.id, msg);
        }
        errors.push(statusCode ? `HTTP ${statusCode}` : msg);
      }
    }
    if (deliveredCount > 0) {
      return { delivered: true };
    }
    return {
      delivered: false,
      error: errors.join('; ') || 'Web Push 发送失败',
    };
  }

  async send(notification: NotifyEventPayload): Promise<ChannelDeliveryResult> {
    const payload = buildSanitizedWebPushPayload(notification);
    return this.deliverToSubscriptions(notification.principalId, JSON.stringify(payload));
  }

  async sendTest(
    principalId: string,
    _subject: PluginSubject,
    sessionId?: string,
  ): Promise<ChannelDeliveryResult> {
    const payload = {
      title: 'AI Pier · 推送测试',
      body: '当前浏览器 Web Push 通道工作正常',
      ...(sessionId ? { sessionId } : {}),
      tag: 'pier-notify-test',
    };
    return this.deliverToSubscriptions(principalId, JSON.stringify(payload));
  }
}
