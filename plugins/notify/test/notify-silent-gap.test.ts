import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import { PierError } from '@ai-pier/core';
import type {
  PierPluginServerHost,
  PluginAgentToolDefinition,
  PluginPrincipal,
  PluginRouteOptions,
} from '@ai-pier/core/plugin';
import {
  registerNotifyServer,
  type FeishuTransport,
  type FeishuTransportHandlers,
  type NotifyStatusSnapshot,
} from '../src/index.ts';

class DummyFeishuTransport implements FeishuTransport {
  handlers?: FeishuTransportHandlers;
  connected = false;
  async start(handlers: FeishuTransportHandlers): Promise<void> {
    this.handlers = handlers;
    this.connected = true;
  }
  async stop(): Promise<void> {
    this.connected = false;
  }
  isConnected(): boolean {
    return this.connected;
  }
  async sendCard() {
    return { messageId: 'om_1' };
  }
  async replyCard() {
    return { messageId: 'om_2' };
  }
  async patchCard() {}
  async replyText() {
    return { messageId: 'om_3' };
  }
  async sendText() {
    return { messageId: 'om_4' };
  }
}

async function createSilentGapHarness() {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-notify-silent-gap-'));
  const app: FastifyInstance = Fastify({ logger: false });
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof PierError) {
      return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    return reply
      .status(status)
      .send({ error: { code: 'internal_error', message: (err as Error).message } });
  });

  const registeredRoutes: Array<{
    register: (api: unknown) => void;
    options?: PluginRouteOptions;
  }> = [];
  const registeredTools: PluginAgentToolDefinition[] = [];
  const transports: DummyFeishuTransport[] = [];

  const principalOf = (): PluginPrincipal => ({ id: 'admin', role: 'admin' });

  const host: PierPluginServerHost = {
    stateDir,
    options: Object.freeze({}),
    workspace: () => ({ id: 'ws-gap', role: 'hub' }),
    onWorkspaceChange: () => () => {},
    captureSubject: () => principalOf(),
    requestAs: async () => {
      throw new PierError('not_found', 'unused', 404);
    },
    watchEvents: () => () => {},
    registerWebSocket: () => ({ revoke: () => 0, close: () => {}, activeCount: () => 0 }),
    issueStreamTicket: () => ({ ticket: 't', expiresAt: new Date().toISOString(), ttlMs: 30_000 }),
    consumeStreamTicket: () => undefined,
    listDevices: async () => [],
    getWorkspaceRole: async () => ({ role: 'hub' }),
    callDevicePlugin: async () => {
      throw new Error('unused');
    },
    openDeviceStream: async () => {
      throw new Error('unused');
    },
    authorizeSession: async () => true,
    listSessionsForRequest: async () => ({ sessions: [], issues: [] }),
    listProviders: () => [],
    listRuntimeRoots: () => [],
    registerAgentTool(tool) {
      registeredTools.push(tool);
    },
    registerRoutes(register, options) {
      registeredRoutes.push({ register, options });
    },
    getRequestPrincipal: () => principalOf(),
    authorizeResource: async () => true,
    registerAttentionProvider: () => {},
    emitPluginEvent: () => {},
    onEvent: () => () => {},
    onHumanSend: () => () => {},
    onHumanSendLifecycle: () => () => {},
    readOperation: async () => undefined,
    onSessionCreated: () => () => {},
    registerCreatePromptContributor: () => {},
    registerSendPromptContributor: () => {},
    notifyWorkspaceChange: () => {},
    listSessions: async () => ({ sessions: [], issues: [] }),
    readSession: async () => {
      throw new Error('unused');
    },
    readSessionConfiguration: async () => {
      throw new Error('unused');
    },
    creationCapabilities: () => ({ pierMcp: true }),
    permissionModes: () => [],
    sendSystemMessage: async () => ({ nativeId: 'n1' }),
    createSession: async () => ({ nativeId: 'n1', sessionId: 'codex.s1' }),
    log: () => {},
  };

  const handle = await registerNotifyServer(host, {
    webPushSender: async () => ({ statusCode: 201 }),
    feishu: {
      transportFactory: () => {
        const tr = new DummyFeishuTransport();
        transports.push(tr);
        return tr;
      },
      env: {},
    },
  });

  await app.register(
    async (api) => {
      for (const reg of registeredRoutes) reg.register(api);
    },
    { prefix: '/api' },
  );
  await app.ready();

  return {
    app,
    handle,
    registeredTools,
    transports,
    async cleanup() {
      await handle.close();
      await app.close();
      await rm(stateDir, { recursive: true, force: true });
    },
  };
}

test('Notify status exposes observable silentGapWarning when blocking/escalation alerts are enabled with 0 active channels, and clears once any channel is active', async (t) => {
  const h = await createSilentGapHarness();
  t.after(() => h.cleanup());

  const getStatus = async (): Promise<NotifyStatusSnapshot> => {
    const res = await h.app.inject({ method: 'GET', url: '/api/notify/status' });
    assert.equal(res.statusCode, 200, res.body);
    return res.json<NotifyStatusSnapshot>();
  };

  // 1. Default preferences: enabled=true, categories.escalation=true, 0 active channels -> silentGapWarning present!
  const initial = await getStatus();
  assert.equal(initial.preferences.enabled, true);
  assert.equal(initial.preferences.categories.escalation, true);
  assert.equal(initial.activeChannelCount, 0);
  assert.deepEqual(initial.activeChannels, []);
  assert.ok(
    initial.silentGapWarning,
    'silentGapWarning must be present when 0 channels are active',
  );
  assert.equal(initial.silentGapWarning.code, 'no_active_outbound_channels');
  assert.equal(
    initial.silentGapWarning.message,
    '已开启待拍板告警，但当前无活跃外推通道，离线期间无法触达',
  );
  assert.deepEqual(initial.silentGapWarning.affectedCategories, [
    'approval',
    'question',
    'escalation',
  ]);

  // Verify read-only MCP tool `notify_status` surfaces the same warning.
  const statusTool = h.registeredTools.find((tool) => tool.name === 'notify_status');
  assert.ok(statusTool);
  const toolResult = (await statusTool.handler(
    {},
    {
      access: 'read',
      request: async () => getStatus(),
    },
  )) as NotifyStatusSnapshot;
  assert.equal(toolResult.activeChannelCount, 0);
  assert.equal(toolResult.silentGapWarning?.code, 'no_active_outbound_channels');

  // 2. Disabling master switch clears silentGapWarning.
  const disabledRes = await h.app.inject({
    method: 'PATCH',
    url: '/api/notify/preferences',
    payload: { enabled: false },
  });
  assert.equal(disabledRes.statusCode, 200);
  const disabledStatus = disabledRes.json<{ status: NotifyStatusSnapshot }>().status;
  assert.equal(disabledStatus.activeChannelCount, 0);
  assert.equal(disabledStatus.silentGapWarning, undefined);

  // 3. Re-enabling master switch with ONLY turn_terminal (all blocking categories off) -> no silentGapWarning.
  const nonBlockingRes = await h.app.inject({
    method: 'PATCH',
    url: '/api/notify/preferences',
    payload: {
      enabled: true,
      categories: { approval: false, question: false, escalation: false, turn_terminal: true },
    },
  });
  assert.equal(nonBlockingRes.statusCode, 200);
  assert.equal(
    nonBlockingRes.json<{ status: NotifyStatusSnapshot }>().status.silentGapWarning,
    undefined,
  );

  // 4. Enabling a blocking category (approval=true, escalation=false) triggers blocking silentGapWarning.
  const approvalOnlyRes = await h.app.inject({
    method: 'PATCH',
    url: '/api/notify/preferences',
    payload: { categories: { approval: true } },
  });
  assert.equal(approvalOnlyRes.statusCode, 200);
  const approvalOnlyStatus = approvalOnlyRes.json<{ status: NotifyStatusSnapshot }>().status;
  assert.ok(approvalOnlyStatus.silentGapWarning);
  assert.deepEqual(approvalOnlyStatus.silentGapWarning.affectedCategories, ['approval']);
  assert.equal(
    approvalOnlyStatus.silentGapWarning.message,
    '已开启阻塞告警，但当前无活跃外推通道，离线期间无法触达',
  );

  // Re-enable escalation.
  await h.app.inject({
    method: 'PATCH',
    url: '/api/notify/preferences',
    payload: { categories: { escalation: true } },
  });
  assert.ok((await getStatus()).silentGapWarning);

  // 5. Subscribing an active Web Push endpoint clears silentGapWarning immediately!
  const subRes = await h.app.inject({
    method: 'POST',
    url: '/api/notify/subscriptions',
    payload: {
      endpoint: 'https://fcm.googleapis.com/fcm/send/test-silent-gap-token',
      keys: {
        p256dh:
          'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
        auth: 'tBHItJI5svbpez7KI4CCXg',
      },
    },
  });
  assert.equal(subRes.statusCode, 200, subRes.body);
  const subId = subRes.json<{ subscription: { id: string } }>().subscription.id;

  const afterPush = await getStatus();
  assert.equal(afterPush.activeChannelCount, 1);
  assert.deepEqual(afterPush.activeChannels, ['web-push']);
  assert.equal(
    afterPush.silentGapWarning,
    undefined,
    'silentGapWarning must clear once Web Push subscription is active',
  );

  // 6. Disabling Web Push channel toggle re-triggers silentGapWarning (effective active channels === 0).
  const pushMutedRes = await h.app.inject({
    method: 'PATCH',
    url: '/api/notify/preferences',
    payload: { channels: { webPush: false } },
  });
  assert.equal(pushMutedRes.statusCode, 200);
  const pushMutedStatus = pushMutedRes.json<{ status: NotifyStatusSnapshot }>().status;
  assert.equal(pushMutedStatus.activeChannelCount, 0);
  assert.ok(pushMutedStatus.silentGapWarning);

  // Remove Web Push subscription and re-enable channel toggle.
  await h.app.inject({ method: 'DELETE', url: `/api/notify/subscriptions/${subId}` });
  await h.app.inject({
    method: 'PATCH',
    url: '/api/notify/preferences',
    payload: { channels: { webPush: true } },
  });
  assert.ok((await getStatus()).silentGapWarning);

  // 7. Configuring Feishu app & binding user clears silentGapWarning!
  const appCfgRes = await h.app.inject({
    method: 'PATCH',
    url: '/api/notify/feishu/binding',
    payload: { appId: 'cli_gap_test', appSecret: 'sec_gap_test', domain: 'feishu' },
  });
  assert.equal(appCfgRes.statusCode, 200, appCfgRes.body);
  // App configured but user not yet bound -> still 0 active channels!
  assert.equal((await getStatus()).activeChannelCount, 0);
  assert.ok((await getStatus()).silentGapWarning);

  const pairRes = await h.app.inject({ method: 'POST', url: '/api/notify/feishu/pair-code' });
  assert.equal(pairRes.statusCode, 200, pairRes.body);
  const pairCode = pairRes.json<{ code: string }>().code;
  const redeemed = h.handle.store.redeemFeishuPairCode(pairCode, {
    appId: 'cli_gap_test',
    tenantKey: 'tenant-gap',
    openId: 'ou_gap_admin',
  });
  assert.equal(redeemed.ok, true);

  const afterFeishu = await getStatus();
  assert.equal(afterFeishu.activeChannelCount, 1);
  assert.deepEqual(afterFeishu.activeChannels, ['feishu']);
  assert.equal(
    afterFeishu.silentGapWarning,
    undefined,
    'silentGapWarning must clear once Feishu channel is configured and bound',
  );

  // 8. Unbinding Feishu re-triggers silentGapWarning!
  const unbindRes = await h.app.inject({ method: 'DELETE', url: '/api/notify/feishu/binding' });
  assert.equal(unbindRes.statusCode, 200);
  const afterUnbind = await getStatus();
  assert.equal(afterUnbind.activeChannelCount, 0);
  assert.ok(afterUnbind.silentGapWarning);
});
