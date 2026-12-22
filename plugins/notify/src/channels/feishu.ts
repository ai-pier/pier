import type { PierPluginServerHost, PluginSubject } from '@ai-pier/core/plugin';
import type {
  FeishuAppConfigPublic,
  FeishuBindingPublic,
  FeishuDomain,
  NotifyEventPayload,
} from '../model.ts';
import type { NotifyStore } from '../store.ts';
import {
  buildApprovalCard,
  buildEscalationCard,
  buildQuestionCard,
  buildTurnTerminalCard,
  evaluateApprovalCardSafety,
  type FeishuCardJson,
} from './feishu-cards.ts';
import type { ChannelDeliveryResult, NotifyChannel } from './types.ts';
import {
  createLarkSdkTransport,
  extractFeishuErrorCode,
  FEISHU_STALE_ANCHOR_ERROR_CODES,
  redactKnownSecrets,
  type FeishuCredentials,
  type FeishuSentMessage,
  type FeishuTransport,
  type FeishuTransportFactory,
} from './feishu-transport.ts';
import { FeishuCallbacks } from './feishu-callbacks.ts';

export {
  assertLarkApiSuccess,
  createFeishuHttpInstance,
  createSanitizedLarkLogger,
  extractFeishuErrorCode,
  FEISHU_STALE_ANCHOR_ERROR_CODES,
  resolveUnsupportedEnvProxy,
  type FeishuCardActionEvent,
  type FeishuCardCallbackResponse,
  type FeishuCredentials,
  type FeishuInboundMessageEvent,
  type FeishuReplyOptions,
  type FeishuSentMessage,
  type FeishuTransport,
  type FeishuTransportFactory,
  type FeishuTransportHandlers,
  type LarkApiResponseLike,
} from './feishu-transport.ts';

const FEISHU_SECRET_FILE = 'feishu-secret.json';

export interface FeishuChannelOptions {
  appId?: string;
  appSecret?: string;
  domain?: FeishuDomain;
  transportFactory?: FeishuTransportFactory;
  env?: NodeJS.ProcessEnv;
  initialConnectWaitMs?: number;
}

export class FeishuChannel extends FeishuCallbacks implements NotifyChannel {
  readonly id = 'feishu';
  protected readonly host: PierPluginServerHost;
  protected readonly store: NotifyStore;
  private readonly options: FeishuChannelOptions;
  private readonly transportFactory: FeishuTransportFactory;
  private readonly pendingBackground = new Set<Promise<void>>();
  private finishInitialConnect?: () => void;
  private hubActive = false;
  private lastError?: string;

  constructor(host: PierPluginServerHost, store: NotifyStore, options: FeishuChannelOptions = {}) {
    super();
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

  protected trackBackground(task: Promise<void>): void {
    const settled = task
      .catch((err) => {
        this.host.log('warn', 'pier.notify.feishu.background_failed', {
          code: extractFeishuErrorCode(err),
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

  protected getActiveTransport(): FeishuTransport | undefined {
    if (!this.hubActive) return undefined;
    return this.transport;
  }

  private sendCardToSessionThread(input: {
    transport: FeishuTransport;
    principalId: string;
    appId: string;
    tenantKey: string;
    openId: string;
    sessionId: string;
    category: string;
    card: FeishuCardJson;
  }): Promise<ChannelDeliveryResult> {
    const { transport, principalId, appId, tenantKey, openId, sessionId, category, card } = input;
    const anchorKey = { principalId, appId, tenantKey, openId, sessionId };
    return this.inSessionThread(input, async () => {
      if (!this.isCurrentBinding(anchorKey, transport)) return { delivered: false, skipped: true };
      let anchor = this.store.getFeishuSessionAnchor(anchorKey);
      let sent: FeishuSentMessage;
      if (anchor) {
        try {
          sent = await transport.replyCard(anchor.rootMessageId, card, { replyInThread: true });
        } catch (err) {
          const code = extractFeishuErrorCode(err);
          if (code === undefined || !FEISHU_STALE_ANCHOR_ERROR_CODES.has(code)) throw err;
          this.store.deleteFeishuSessionAnchor(anchorKey);
          if (!this.isCurrentBinding(anchorKey, transport)) {
            return { delivered: false, skipped: true };
          }
          anchor = undefined;
          sent = await transport.sendCard(openId, card);
        }
      } else {
        sent = await transport.sendCard(openId, card);
      }
      if (!sent.messageId) return { delivered: false, error: '飞书发送卡片未返回消息 ID。' };
      if (!this.isCurrentBinding(anchorKey, transport)) return { delivered: false, skipped: true };
      const rootId = anchor?.rootMessageId ?? sent.messageId;
      const threadId = sent.threadId ?? anchor?.threadId;
      if (!anchor || threadId !== anchor.threadId) {
        this.store.upsertFeishuSessionAnchor({
          ...anchorKey,
          rootMessageId: rootId,
          threadId,
        });
      }
      this.store.recordFeishuThread({
        messageId: sent.messageId,
        rootId,
        threadId,
        principalId,
        sessionId,
        category,
      });
      return { delivered: true, externalMessageId: sent.messageId };
    }).catch((err) => {
      // Transport errors can quote the submitted card.
      const code = extractFeishuErrorCode(err);
      return {
        delivered: false,
        error: code ? `飞书发送卡片失败（code=${code}）。` : '飞书发送卡片失败。',
      };
    });
  }

  async send(notification: NotifyEventPayload): Promise<ChannelDeliveryResult> {
    // Strictly never send or recreate transport once Hub mode is deactivated (Node switch / shutdown).
    const transport = this.getActiveTransport();
    if (!transport) return { delivered: false, skipped: true };
    const creds = this.resolveCredentials();
    if (!creds) return { delivered: false, skipped: true };
    const binding = this.store.getFeishuBinding(notification.principalId);
    if (!binding || binding.appId !== creds.appId) return { delivered: false, skipped: true };

    const targetSessionId = notification.escalation?.childSessionId ?? notification.sessionId;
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
      const action = this.store.createFeishuAction({
        principalId: notification.principalId,
        appId: binding.appId,
        tenantKey: binding.tenantKey,
        openId: binding.openId,
        kind: 'escalation',
        sessionId: targetSessionId,
        payload: { escalation },
      });
      card = buildEscalationCard({ actionId: action.actionId, escalation });
    } else if (notification.category === 'turn_terminal' && notification.turnTerminal) {
      card = buildTurnTerminalCard({
        sessionTitle: notification.title,
        deviceName: notification.deviceName,
        turnTerminal: notification.turnTerminal,
      });
    } else {
      return { delivered: false, skipped: true };
    }

    return this.sendCardToSessionThread({
      transport,
      principalId: notification.principalId,
      appId: binding.appId,
      tenantKey: binding.tenantKey,
      openId: binding.openId,
      sessionId: targetSessionId,
      category: notification.category,
      card,
    });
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
          title: { tag: 'plain_text', content: '通知测试' },
        },
        elements: [
          {
            tag: 'div',
            text: {
              tag: 'lark_md',
              content: '飞书通知已连通，后续任务回复、审批、提问和拍板都会直接发到这里。',
            },
          },
          ...(sessionId
            ? [
                {
                  tag: 'note',
                  elements: [
                    {
                      tag: 'plain_text',
                      content: '直接回复此话题即可继续对话',
                    },
                  ],
                },
              ]
            : []),
        ],
      };
      if (sessionId) {
        return this.sendCardToSessionThread({
          transport,
          principalId,
          appId: binding.appId,
          tenantKey: binding.tenantKey,
          openId: binding.openId,
          sessionId,
          category: 'test',
          card,
        });
      }
      const sent = await transport.sendCard(binding.openId, card);
      if (!sent.messageId) {
        return { delivered: false, error: '飞书发送测试卡片未返回消息 ID。' };
      }
      return { delivered: true, externalMessageId: sent.messageId };
    } catch (err) {
      return { delivered: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
