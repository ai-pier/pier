import type { FastifyInstance, FastifyRequest } from 'fastify';
import { PierError } from '@ai-pier/core';
import type {
  PierPluginServerHost,
  PluginPrincipal,
  PluginResourceAction,
  PluginSubject,
} from '@ai-pier/core/plugin';
import { FeishuChannel, type FeishuChannelOptions } from './channels/feishu.ts';
import { WebPushChannel, type WebPushSender } from './channels/web-push.ts';
import {
  feishuConfigPatchSchema,
  notifyPreferencesPatchSchema,
  notifyPrincipalKey,
  presenceInputSchema,
  testNotificationInputSchema,
  webPushSubscriptionInputSchema,
  type FeishuDomain,
  type NotifyOutboundChannelId,
  type NotifySilentGapWarning,
  type NotifyStatusSnapshot,
} from './model.ts';
import { PresenceTracker } from './presence.ts';
import { NotifyRouter } from './router.ts';
import { NotifyStore } from './store.ts';

export interface NotifyPluginOptions {
  now?: () => number;
  presenceTtlMs?: number;
  vapidSubject?: string;
  extraTrustedPushHosts?: readonly string[];
  webPushTimeoutMs?: number;
  webPushSender?: WebPushSender;
  feishu?: FeishuChannelOptions;
}

export interface NotifyRuntimeHandle {
  store: NotifyStore;
  presence: PresenceTracker;
  webPush: WebPushChannel;
  feishu: FeishuChannel;
  router: NotifyRouter;
  close(): Promise<void>;
}

export async function registerNotifyServer(
  host: PierPluginServerHost,
  options: NotifyPluginOptions = {},
): Promise<NotifyRuntimeHandle> {
  const store = new NotifyStore(host.stateDir, { now: options.now });
  const presence = new PresenceTracker({
    ttlMs: options.presenceTtlMs,
    now: options.now,
  });
  const webPush = new WebPushChannel(store, {
    sender: options.webPushSender,
    vapidSubject: options.vapidSubject,
    extraTrustedHosts: options.extraTrustedPushHosts,
    timeoutMs: options.webPushTimeoutMs,
  });
  const feishu = new FeishuChannel(host, store, options.feishu);
  const router = new NotifyRouter({
    host,
    store,
    presence,
    channels: [webPush, feishu],
    now: options.now,
  });

  async function requireAuthorized(
    req: FastifyRequest,
    action: PluginResourceAction,
    resourceType: string,
    resourceId?: string,
  ): Promise<{ principal: PluginPrincipal; subject: PluginSubject; ownerKey: string }> {
    const principal = host.getRequestPrincipal(req);
    const subject = host.captureSubject(req);
    // Reject unauthenticated callers and single-session share/grant guests (captureSubject returns undefined).
    if (!principal || !subject) {
      throw new PierError('forbidden', '此操作仅限已认证的工作区用户执行，不支持访客访问。', 403);
    }
    const allowed = await host.authorizeResource(req, action, {
      type: resourceType,
      id: resourceId ?? principal.id,
      ownerId: principal.id,
    });
    if (!allowed) {
      throw new PierError('forbidden', '无权访问或修改此通知资源。', 403);
    }
    const ownerKey = notifyPrincipalKey(subject);
    store.touchSubject(subject);
    return { principal, subject, ownerKey };
  }

  function buildStatusSnapshot(ownerKey: string): NotifyStatusSnapshot {
    const preferences = store.getPreferences(ownerKey);
    const subCounts = store.countWebPushSubscriptions(ownerKey);
    const feishuApp = feishu.getAppConfigPublic();
    const feishuBinding = feishu.getBindingPublic(ownerKey);
    const activeChannels: NotifyOutboundChannelId[] = [];
    if (preferences.channels.webPush && webPush.isConfiguredFor(ownerKey)) {
      activeChannels.push('web-push');
    }
    if (preferences.channels.feishu && feishu.isConfiguredFor(ownerKey)) {
      activeChannels.push('feishu');
    }
    const activeChannelCount = activeChannels.length;
    const affectedCategories = (['approval', 'question', 'escalation'] as const).filter(
      (cat) => preferences.categories[cat],
    );
    const silentGapWarning: NotifySilentGapWarning | undefined =
      preferences.enabled && activeChannelCount === 0 && affectedCategories.length > 0
        ? {
            code: 'no_active_outbound_channels',
            message: preferences.categories.escalation
              ? '已开启待拍板告警，但当前无活跃外推通道，离线期间无法触达'
              : '已开启阻塞告警，但当前无活跃外推通道，离线期间无法触达',
            affectedCategories,
          }
        : undefined;
    return {
      workspaceRole: router.getWorkspaceRole(),
      activeOnThisHost: router.isHubActive(),
      preferences,
      activeChannelCount,
      activeChannels,
      ...(silentGapWarning && { silentGapWarning }),
      webPush: {
        vapidReady: Boolean(webPush.getPublicKey()),
        activeSubscriptions: subCounts.active,
        totalSubscriptions: subCounts.total,
      },
      feishu: {
        ...feishuApp,
        binding: feishuBinding,
      },
      recentDeliveries: store.deliveryStats(ownerKey),
    };
  }

  host.registerRoutes(
    (rawApi) => {
      const api = rawApi as FastifyInstance;

      api.get('/notify/status', async (req) => {
        const { ownerKey } = await requireAuthorized(req, 'read', 'notify_preferences');
        return buildStatusSnapshot(ownerKey);
      });

      api.get('/notify/preferences', async (req) => {
        const { ownerKey } = await requireAuthorized(req, 'read', 'notify_preferences');
        return {
          preferences: store.getPreferences(ownerKey),
          status: buildStatusSnapshot(ownerKey),
        };
      });

      const updatePreferencesHandler = async (req: FastifyRequest) => {
        const { ownerKey, subject } = await requireAuthorized(req, 'write', 'notify_preferences');
        const parsed = notifyPreferencesPatchSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          throw new PierError('invalid_request', '通知偏好配置格式无效。', 400);
        }
        const preferences = store.upsertPreferences(ownerKey, subject, parsed.data);
        return {
          preferences,
          status: buildStatusSnapshot(ownerKey),
        };
      };
      api.patch('/notify/preferences', updatePreferencesHandler);
      api.put('/notify/preferences', updatePreferencesHandler);

      api.get('/notify/push/key', async (req) => {
        await requireAuthorized(req, 'read', 'notify_push');
        return { publicKey: webPush.getPublicKey() };
      });

      api.get('/notify/subscriptions', async (req) => {
        const { ownerKey } = await requireAuthorized(req, 'read', 'notify_subscription');
        return {
          subscriptions: store.listWebPushSubscriptionsPublic(ownerKey),
        };
      });

      api.post('/notify/subscriptions', async (req) => {
        const { ownerKey } = await requireAuthorized(req, 'write', 'notify_subscription');
        const parsed = webPushSubscriptionInputSchema.safeParse(req.body);
        if (!parsed.success) {
          throw new PierError('invalid_request', 'Web Push 订阅参数无效。', 400);
        }
        const validated = webPush.validateSubscription({
          endpoint: parsed.data.endpoint,
          keys: parsed.data.keys,
        });
        const subscription = store.upsertWebPushSubscription(ownerKey, {
          endpoint: validated.endpoint,
          endpointHost: validated.host,
          p256dh: parsed.data.keys.p256dh,
          auth: parsed.data.keys.auth,
          userAgent: parsed.data.userAgent,
        });
        return { subscription };
      });

      api.delete<{ Params: { id: string } }>('/notify/subscriptions/:id', async (req) => {
        const { ownerKey } = await requireAuthorized(
          req,
          'write',
          'notify_subscription',
          req.params.id,
        );
        const deleted = store.deleteWebPushSubscription(ownerKey, req.params.id);
        if (!deleted) {
          throw new PierError('not_found', '未找到指定的推送订阅。', 404);
        }
        return { deleted: true, id: req.params.id };
      });

      api.post('/notify/feishu/pair-code', async (req) => {
        const { ownerKey, subject } = await requireAuthorized(
          req,
          'write',
          'notify_feishu_binding',
        );
        if (!feishu.getAppConfigPublic().configured) {
          throw new PierError(
            'feishu_not_configured',
            '尚未配置飞书应用 App ID 与 App Secret，请先完成应用配置。',
            400,
          );
        }
        return store.createFeishuPairCode(ownerKey, subject);
      });

      api.get('/notify/feishu/binding', async (req) => {
        const { ownerKey } = await requireAuthorized(req, 'read', 'notify_feishu_binding');
        return {
          app: feishu.getAppConfigPublic(),
          binding: feishu.getBindingPublic(ownerKey),
          status: buildStatusSnapshot(ownerKey),
        };
      });

      const updateFeishuBindingHandler = async (req: FastifyRequest) => {
        const { principal, ownerKey } = await requireAuthorized(
          req,
          'write',
          'notify_feishu_binding',
        );
        const parsed = feishuConfigPatchSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          throw new PierError('invalid_request', '飞书配置参数无效。', 400);
        }
        const { appId, appSecret, domain, defaultTarget } = parsed.data;
        if (appId !== undefined || appSecret !== undefined || domain !== undefined) {
          if (principal.role !== 'admin') {
            throw new PierError('forbidden', '修改工作区飞书应用凭据仅限管理员操作。', 403);
          }
          const appAllowed = await host.authorizeResource(req, 'manage', {
            type: 'notify_feishu_app',
            id: 'workspace',
          });
          if (!appAllowed) {
            throw new PierError('forbidden', '无权修改工作区飞书应用配置。', 403);
          }
          await feishu.updateAppConfig({
            ...(appId !== undefined && { appId }),
            ...(appSecret !== undefined && { appSecret }),
            ...(domain !== undefined && { domain: domain as FeishuDomain }),
          });
        }
        if (defaultTarget !== undefined) {
          store.updateFeishuDefaultTarget(ownerKey, defaultTarget);
        }
        return {
          app: feishu.getAppConfigPublic(),
          binding: feishu.getBindingPublic(ownerKey),
          status: buildStatusSnapshot(ownerKey),
        };
      };
      api.patch('/notify/feishu/binding', updateFeishuBindingHandler);
      api.put('/notify/feishu/binding', updateFeishuBindingHandler);

      api.delete('/notify/feishu/binding', async (req) => {
        const { ownerKey } = await requireAuthorized(req, 'write', 'notify_feishu_binding');
        const deleted = store.deleteFeishuBinding(ownerKey);
        return {
          deleted,
          binding: feishu.getBindingPublic(ownerKey),
          status: buildStatusSnapshot(ownerKey),
        };
      });

      api.post('/notify/presence', async (req) => {
        const { ownerKey } = await requireAuthorized(req, 'write', 'notify_presence');
        const parsed = presenceInputSchema.safeParse(req.body);
        if (!parsed.success) {
          throw new PierError('invalid_request', '在场状态上报参数无效。', 400);
        }
        presence.update(ownerKey, parsed.data.tabId, parsed.data.active);
        return { ok: true };
      });

      api.post('/notify/test', async (req) => {
        const { ownerKey, subject } = await requireAuthorized(req, 'write', 'notify_test');
        const parsed = testNotificationInputSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          throw new PierError('invalid_request', '测试推送参数无效。', 400);
        }
        const target = parsed.data.channel ?? 'all';
        const results: Record<string, { delivered: boolean; error?: string; skipped?: boolean }> =
          {};
        if (target === 'all' || target === 'web-push') {
          results['web-push'] = await webPush.sendTest(ownerKey, subject, parsed.data.sessionId);
        }
        if (target === 'all' || target === 'feishu') {
          results.feishu = await feishu.sendTest(ownerKey, subject, parsed.data.sessionId);
        }
        return { results };
      });
    },
    { allowUserPrincipals: true },
  );

  // Register ONLY a read-only, sanitized MCP tool. Never expose approve/answer/bind actions to agents.
  host.registerAgentTool({
    name: 'notify_status',
    title: 'Notification Status',
    description:
      'Read-only sanitized status of the current user notification preferences, Web Push subscription count, and Feishu connection/binding state.',
    access: 'read',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    annotations: {
      title: 'Notification Status',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async handler(_args, ctx) {
      return ctx.request({ method: 'GET', url: '/api/notify/status' });
    },
  });

  await router.start();

  return {
    store,
    presence,
    webPush,
    feishu,
    router,
    async close() {
      await router.stop();
      presence.clear();
      store.close();
    },
  };
}
