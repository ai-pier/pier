import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import { defaultHttpInstance } from '@larksuiteoapi/node-sdk';
import {
  PierError,
  type Approval,
  type AttentionSnapshot,
  type Detail,
  type PierEvent,
  type Session,
} from '@ai-pier/core';
import type {
  PierPluginServerHost,
  PluginAgentToolDefinition,
  PluginEventBatch,
  PluginEventWatchOptions,
  PluginPrincipal,
  PluginRequestAsInput,
  PluginRouteOptions,
  PluginSubject,
  PluginWorkspaceInfo,
} from '@ai-pier/core/plugin';
import {
  buildQuestionCard,
  notifyPrincipalKey,
  registerNotifyServer,
  resolveUnsupportedEnvProxy,
  type FeishuCardActionEvent,
  type FeishuCardJson,
  type FeishuInboundMessageEvent,
  type FeishuTransport,
  type FeishuTransportHandlers,
  type NotifyPluginOptions,
  type NotifyRuntimeHandle,
  type WebPushSendInput,
} from '../src/index.ts';
import { createFeishuHttpInstance } from '../src/channels/feishu.ts';

interface MockRequestCall {
  subject: PluginSubject;
  input: PluginRequestAsInput;
}

class MockFeishuTransport implements FeishuTransport {
  handlers?: FeishuTransportHandlers;
  startedCount = 0;
  stoppedCount = 0;
  connected = false;
  sentCards: Array<{ openId: string; card: FeishuCardJson; messageId: string }> = [];
  patchedCards: Array<{ messageId: string; card: FeishuCardJson }> = [];
  repliedTexts: Array<{ messageId: string; text: string; replyId: string }> = [];
  sentTexts: Array<{ openId: string; text: string; messageId: string }> = [];
  private seq = 0;

  async start(handlers: FeishuTransportHandlers): Promise<void> {
    this.handlers = handlers;
    this.startedCount += 1;
    this.connected = true;
  }

  async stop(): Promise<void> {
    this.stoppedCount += 1;
    this.connected = false;
  }

  isConnected(): boolean {
    return this.connected;
  }

  async sendCard(openId: string, card: FeishuCardJson): Promise<{ messageId?: string }> {
    const messageId = `om_card_${++this.seq}`;
    this.sentCards.push({ openId, card, messageId });
    return { messageId };
  }

  async patchCard(messageId: string, card: FeishuCardJson): Promise<void> {
    this.patchedCards.push({ messageId, card });
  }

  async replyText(messageId: string, text: string): Promise<{ messageId?: string }> {
    const replyId = `om_reply_${++this.seq}`;
    this.repliedTexts.push({ messageId, text, replyId });
    return { messageId: replyId };
  }

  async sendText(openId: string, text: string): Promise<{ messageId?: string }> {
    const messageId = `om_text_${++this.seq}`;
    this.sentTexts.push({ openId, text, messageId });
    return { messageId };
  }
}

interface HarnessOptions {
  log?: PierPluginServerHost['log'];
  feishu?: NotifyPluginOptions['feishu'];
  initialRole?: 'hub' | 'node';
  now?: () => number;
  presenceTtlMs?: number;
  feishuAppId?: string;
  feishuAppSecret?: string;
  requestAsHandler?: (subject: PluginSubject, input: PluginRequestAsInput) => Promise<unknown>;
  webPushSender?: (input: WebPushSendInput) => Promise<{ statusCode?: number } | void>;
}

async function createHarness(opts: HarnessOptions = {}) {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-notify-test-'));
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

  let workspace: PluginWorkspaceInfo = {
    id: 'ws-hub-1',
    role: opts.initialRole ?? 'hub',
  };
  const workspaceListeners = new Set<(ws: PluginWorkspaceInfo) => void>();
  const eventWatchers = new Set<{
    options: PluginEventWatchOptions;
    consume: (batch: PluginEventBatch) => void | Promise<void>;
  }>();
  const registeredTools: PluginAgentToolDefinition[] = [];
  const registeredRoutes: Array<{
    register: (api: unknown) => void;
    options?: PluginRouteOptions;
  }> = [];
  const requestAsCalls: MockRequestCall[] = [];
  const sentWebPushes: WebPushSendInput[] = [];
  const transports: MockFeishuTransport[] = [];

  const detailsBySession = new Map<string, Detail>();
  const approvalsBySession = new Map<string, Approval[]>();
  let attentionSnapshot: AttentionSnapshot = {
    generatedAt: new Date().toISOString(),
    total: 0,
    items: [],
    dismissals: {},
  };

  function principalFromReq(req: unknown): { principal?: PluginPrincipal; isGuest: boolean } {
    const headers = (req as { headers?: Record<string, unknown> })?.headers ?? {};
    const guest = headers['x-test-guest'] === '1';
    if (guest) {
      return { principal: undefined, isGuest: true };
    }
    const id =
      typeof headers['x-test-principal'] === 'string' ? headers['x-test-principal'] : 'admin';
    const role = headers['x-test-role'] === 'user' ? 'user' : 'admin';
    return { principal: { id, role }, isGuest: false };
  }

  const host: PierPluginServerHost = {
    stateDir,
    options: Object.freeze({}),
    workspace: () => workspace,
    onWorkspaceChange(listener) {
      workspaceListeners.add(listener);
      return () => workspaceListeners.delete(listener);
    },
    captureSubject(req) {
      const { principal, isGuest } = principalFromReq(req);
      if (isGuest || !principal) return undefined;
      return { id: principal.id, role: principal.role };
    },
    async requestAs<T = unknown>(subject: PluginSubject, input: PluginRequestAsInput): Promise<T> {
      requestAsCalls.push({ subject, input });
      if (opts.requestAsHandler) {
        return (await opts.requestAsHandler(subject, input)) as T;
      }
      const parsed = new URL(input.url, 'http://pier.local');
      if (input.method === 'GET' && parsed.pathname === '/api/attention') {
        return attentionSnapshot as T;
      }
      const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(parsed.pathname);
      if (input.method === 'GET' && sessionMatch) {
        const sid = decodeURIComponent(sessionMatch[1]!);
        const detail = detailsBySession.get(sid);
        if (!detail) throw new PierError('not_found', 'Session not found', 404);
        return detail as T;
      }
      const inspectMatch = /^\/api\/sessions\/([^/]+)\/approvals\/inspect$/.exec(parsed.pathname);
      if (input.method === 'POST' && inspectMatch) {
        const sid = decodeURIComponent(inspectMatch[1]!);
        return (approvalsBySession.get(sid) ?? []) as T;
      }
      if (
        input.method === 'POST' &&
        /^\/api\/sessions\/[^/]+\/approvals\/decision$/.test(parsed.pathname)
      ) {
        return { ok: true } as T;
      }
      if (
        input.method === 'POST' &&
        /^\/api\/sessions\/[^/]+\/questions\/answer$/.test(parsed.pathname)
      ) {
        return { ok: true } as T;
      }
      if (input.method === 'POST' && /^\/api\/sessions\/[^/]+\/messages$/.test(parsed.pathname)) {
        return { nativeId: 'native-1', sessionId: 's-1' } as T;
      }
      if (input.method === 'POST' && parsed.pathname === '/api/workspace/sessions') {
        return { nativeId: 'native-new', sessionId: 'codex.src.created-1' } as T;
      }
      if (
        input.method === 'POST' &&
        /^\/api\/matters\/delegations\/[^/]+\/resolve$/.test(parsed.pathname)
      ) {
        return { delegation: { status: 'active' }, duplicate: false } as T;
      }
      throw new PierError(
        'not_found',
        `Unhandled mock requestAs: ${input.method} ${input.url}`,
        404,
      );
    },
    watchEvents(options, consume) {
      const watcher = { options, consume };
      eventWatchers.add(watcher);
      return () => {
        eventWatchers.delete(watcher);
      };
    },
    registerWebSocket() {
      throw new Error('Not used in notify tests');
    },
    issueStreamTicket() {
      throw new Error('Not used in notify tests');
    },
    consumeStreamTicket() {
      return undefined;
    },
    async listDevices() {
      return [];
    },
    async getWorkspaceRole() {
      return workspace.role === 'node'
        ? { role: 'node', ...(workspace.hubId && { hubId: workspace.hubId }) }
        : { role: 'hub' };
    },
    async callDevicePlugin() {
      throw new Error('Not used in notify tests');
    },
    async openDeviceStream() {
      throw new Error('Not used in notify tests');
    },
    async authorizeSession() {
      return true;
    },
    async listSessionsForRequest() {
      return { sessions: [], issues: [] };
    },
    listProviders() {
      return [];
    },
    listRuntimeRoots() {
      return [];
    },
    registerAgentTool(tool) {
      registeredTools.push(tool);
    },
    registerRoutes(register, options) {
      registeredRoutes.push({ register, options });
    },
    getRequestPrincipal(req) {
      return principalFromReq(req).principal;
    },
    async authorizeResource(req, _action, resource) {
      const { principal, isGuest } = principalFromReq(req);
      if (isGuest || !principal) return false;
      if (principal.role === 'admin') return true;
      return resource.ownerId === principal.id;
    },
    registerAttentionProvider() {},
    emitPluginEvent() {},
    onEvent: () => () => {},
    onHumanSend: () => () => {},
    onHumanSendLifecycle: () => () => {},
    readOperation: async () => undefined,
    onSessionCreated: () => () => {},
    registerCreatePromptContributor() {},
    registerSendPromptContributor() {},
    notifyWorkspaceChange() {},
    async listSessions() {
      return { sessions: [], issues: [] };
    },
    async readSession(sessionId) {
      const detail = detailsBySession.get(sessionId);
      if (!detail) throw new PierError('not_found', 'Not found', 404);
      return detail;
    },
    async readSessionConfiguration() {
      throw new Error('Not used');
    },
    creationCapabilities: () => ({ pierMcp: true }),
    permissionModes: () => [],
    async sendSystemMessage() {
      throw new Error('Not used');
    },
    async createSession() {
      throw new Error('Not used');
    },
    log: opts.log ?? (() => {}),
  };

  const pluginOptions: NotifyPluginOptions = {
    now: opts.now,
    presenceTtlMs: opts.presenceTtlMs,
    webPushSender:
      opts.webPushSender ??
      (async (input) => {
        sentWebPushes.push(input);
        return { statusCode: 201 };
      }),
    feishu: {
      ...(opts.feishuAppId && { appId: opts.feishuAppId }),
      ...(opts.feishuAppSecret && { appSecret: opts.feishuAppSecret }),
      transportFactory: () => {
        const transport = new MockFeishuTransport();
        transports.push(transport);
        return transport;
      },
      env: {},
      ...opts.feishu,
    },
  };

  const handle: NotifyRuntimeHandle = await registerNotifyServer(host, pluginOptions);
  await app.register(
    async (api) => {
      for (const reg of registeredRoutes) {
        reg.register(api);
      }
    },
    { prefix: '/api' },
  );
  await app.ready();

  let eventCursor = 0;
  async function emitBatch(
    events: Array<Omit<PierEvent, 'cursor' | 'observedAt' | 'agent'>>,
    reset = false,
  ) {
    const fullEvents: PierEvent[] = events.map((e) => ({
      ...e,
      cursor: ++eventCursor,
      agent: 'codex',
      observedAt: new Date(opts.now ? opts.now() : Date.now()).toISOString(),
    }));
    const batch: PluginEventBatch = {
      epoch: 'epoch-1',
      cursor: eventCursor || 1,
      reset,
      events: fullEvents,
    };
    for (const watcher of [...eventWatchers]) {
      await watcher.consume(batch);
    }
  }

  async function setWorkspaceRole(role: 'hub' | 'node') {
    workspace = { id: 'ws-hub-1', role, ...(role === 'node' ? { hubId: 'remote-hub' } : {}) };
    for (const listener of [...workspaceListeners]) {
      listener(workspace);
    }
    await handle.router.waitForLifecycle();
  }

  return {
    stateDir,
    app,
    handle,
    detailsBySession,
    approvalsBySession,
    setAttention: (next: AttentionSnapshot) => {
      attentionSnapshot = next;
    },
    requestAsCalls,
    sentWebPushes,
    transports,
    registeredTools,
    eventWatchers,
    emitBatch,
    setWorkspaceRole,
    async cleanup() {
      await handle.close();
      await app.close();
      await rm(stateDir, { recursive: true, force: true });
    },
  };
}

function makeDetail(
  sessionId: string,
  activityState: Session['activity']['state'],
  overrides: Partial<Detail> = {},
): Detail {
  return {
    session: {
      id: sessionId,
      nativeId: sessionId,
      agent: 'codex',
      title: `Session ${sessionId}`,
      cwd: '/tmp/repo',
      updatedAt: '2026-12-16T00:00:00.000Z',
      activity: { state: activityState },
    },
    messages: [],
    access: { mode: 'reply' },
    acceptsImages: false,
    canReview: true,
    ...overrides,
  };
}

test('120s exact boundary, ordinary waiting-input & reviewing suppression, and startup reset safety', async (t) => {
  const h = await createHarness();
  t.after(() => h.cleanup());

  // Register a valid Web Push subscription for admin so notifications are eligible.
  const subRes = await h.app.inject({
    method: 'POST',
    url: '/api/notify/subscriptions',
    payload: {
      endpoint: 'https://fcm.googleapis.com/fcm/send/token-alpha-123456',
      keys: {
        p256dh:
          'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
        auth: 'tBHItJI5svbpez7KI4CCXg',
      },
    },
  });
  assert.equal(subRes.statusCode, 200);

  // 1) Long-turn exact 120000ms boundary must NOT push; 120001ms MUST push; missing duration must NOT push.
  h.detailsBySession.set(
    's-turn',
    makeDetail('s-turn', 'idle', {
      turns: [
        { id: 't-exact', status: 'completed', durationMs: 120_000 },
        { id: 't-over', status: 'completed', durationMs: 120_001 },
        {
          id: 't-failed-ts',
          status: 'failed',
          startedAt: '2026-12-16T10:00:00.000Z',
          completedAt: '2026-12-16T10:02:05.000Z',
        },
        { id: 't-missing-dur', status: 'completed' },
      ],
    }),
  );

  await h.emitBatch([
    { type: 'turn.completed', sessionId: 's-turn', turnId: 't-exact', source: 'native' },
    { type: 'turn.completed', sessionId: 's-turn', turnId: 't-missing-dur', source: 'native' },
  ]);
  assert.equal(h.sentWebPushes.length, 0, 'exact 120000ms and missing duration must not push');

  await h.emitBatch([
    { type: 'turn.completed', sessionId: 's-turn', turnId: 't-over', source: 'native' },
    { type: 'turn.failed', sessionId: 's-turn', turnId: 't-failed-ts', source: 'native' },
  ]);
  assert.equal(h.sentWebPushes.length, 2, '120001ms completed and 125000ms failed must push');

  // Re-emitting duplicate turn.completed must be deduped.
  await h.emitBatch([
    { type: 'turn.completed', sessionId: 's-turn', turnId: 't-over', source: 'native' },
  ]);
  assert.equal(h.sentWebPushes.length, 2, 'duplicate turnId must be deduped');

  // 2) Ordinary waiting-input (no pendingQuestions) must NOT push; running with pendingQuestions MUST push.
  h.detailsBySession.set('s-wait', makeDetail('s-wait', 'waiting-input', { pendingQuestions: [] }));
  await h.emitBatch([
    {
      type: 'session.activity',
      sessionId: 's-wait',
      source: 'snapshot',
      activity: { state: 'waiting-input' },
    },
  ]);
  assert.equal(
    h.sentWebPushes.length,
    2,
    'ordinary waiting-input without pendingQuestions must not push',
  );

  h.detailsBySession.set(
    's-q',
    makeDetail('s-q', 'running', {
      pendingQuestions: [
        {
          key: 'qkey-1',
          turnId: 'turn-1',
          blocking: true,
          skip: 'none',
          questions: [
            {
              id: 'choice',
              title: 'Select environment',
              allowCustom: false,
              options: [
                { label: 'Staging', value: 'staging' },
                { label: 'Prod', value: 'prod' },
              ],
            },
          ],
        },
      ],
    }),
  );
  await h.emitBatch([{ type: 'session.capabilities', sessionId: 's-q', source: 'snapshot' }]);
  assert.equal(h.sentWebPushes.length, 3, 'pendingQuestions while running must push');

  // 3) Matters escalation: if live attention does NOT show needs-human (e.g. reviewing/resolved), must NOT push.
  h.setAttention({ generatedAt: new Date().toISOString(), total: 0, items: [], dismissals: {} });
  await h.emitBatch([
    {
      type: 'plugin.matters.delegation.escalated',
      sessionId: 's-child',
      resourceId: 'del-1',
      source: 'plugin',
      payload: {
        delegationId: 'del-1',
        matterId: 'mat-1',
        childSessionId: 's-child',
        supervisorSessionId: 's-sup',
        status: 'reviewing',
        escalationRevision: 1,
        goal: 'Deploy patch',
        reason: 'Needs decision',
        options: ['Ship', 'Hold'],
      },
    },
  ]);
  assert.equal(h.sentWebPushes.length, 3, 'non-needs-human escalation must not push');

  // When live attention confirms needs-human, it pushes once per revision.
  h.setAttention({
    generatedAt: new Date().toISOString(),
    total: 1,
    dismissals: {},
    items: [
      {
        id: 'plugin:matters:delegation:del-1',
        source: 'matters',
        reason: 'needs-human',
        severity: 'urgent',
        title: 'AI Pier: Deploy patch',
        summary: 'Choose rollout target',
        sessionId: 's-child',
        resourceId: 'del-1',
        parentResourceId: 'mat-1',
        at: new Date().toISOString(),
        metadata: {
          matterId: 'mat-1',
          matterTitle: 'AI Pier',
          delegationId: 'del-1',
          supervisorSessionId: 's-sup',
          childSessionId: 's-child',
          status: 'needs-human',
          escalationRevision: 1,
          options: ['Ship', 'Hold'],
        },
      },
    ],
  });
  await h.emitBatch([
    {
      type: 'plugin.matters.delegation.escalated',
      sessionId: 's-child',
      resourceId: 'del-1',
      source: 'plugin',
      payload: { delegationId: 'del-1', escalationRevision: 1 },
    },
  ]);
  assert.equal(h.sentWebPushes.length, 4, 'live needs-human escalation must push');

  // 4) Reset sweep checks only live blocking items (already marked del-1 is deduped) and never backfills old completed turns.
  await h.emitBatch([], true);
  assert.equal(
    h.sentWebPushes.length,
    4,
    'reset must not backfill historical completed turns or re-push marked escalations',
  );
});

test('multi-user multi-tab in-view presence silences only active viewer and never back-pushes after leave', async (t) => {
  let clock = 1_700_000_000_000;
  const h = await createHarness({ now: () => clock, presenceTtlMs: 45_000 });
  t.after(() => h.cleanup());

  const regSub = async (principal: string, endpointSuffix: string) => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/notify/subscriptions',
      headers: { 'x-test-principal': principal, 'x-test-role': 'user' },
      payload: {
        endpoint: `https://fcm.googleapis.com/fcm/send/${endpointSuffix}`,
        keys: {
          p256dh:
            'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
          auth: 'tBHItJI5svbpez7KI4CCXg',
        },
      },
    });
    assert.equal(res.statusCode, 200);
  };
  await regSub('user-a', 'sub-user-a');
  await regSub('user-b', 'sub-user-b');

  // User A views s-1 in two tabs; User B is not viewing s-1.
  for (const tabId of ['tab-1', 'tab-2']) {
    const r = await h.app.inject({
      method: 'POST',
      url: '/api/notify/presence',
      headers: { 'x-test-principal': 'user-a', 'x-test-role': 'user' },
      payload: { tabId, sessionId: 's-1', active: true },
    });
    assert.equal(r.statusCode, 200);
  }

  h.detailsBySession.set('s-1', makeDetail('s-1', 'waiting-approval'));
  h.approvalsBySession.set('s-1', [
    {
      key: 'ap-1',
      title: 'Run tests',
      description: 'Run npm test',
      choices: ['accept', 'decline'],
    },
  ]);

  await h.emitBatch([{ type: 'approval.requested', sessionId: 's-1', source: 'native' }]);
  // User A silenced, User B pushed!
  assert.equal(h.sentWebPushes.length, 1);
  assert.ok(h.sentWebPushes[0]!.subscription.endpoint.endsWith('sub-user-b'));

  // Closing only tab-1 keeps s-1 silenced for User A because tab-2 is still active on s-1.
  await h.app.inject({
    method: 'POST',
    url: '/api/notify/presence',
    headers: { 'x-test-principal': 'user-a', 'x-test-role': 'user' },
    payload: { tabId: 'tab-1', sessionId: null, active: false },
  });
  h.approvalsBySession.set('s-1', [
    {
      key: 'ap-1',
      title: 'Run tests',
      description: 'Run npm test',
      choices: ['accept', 'decline'],
    },
    { key: 'ap-2', title: 'Build app', description: 'Run build', choices: ['accept', 'decline'] },
  ]);
  await h.emitBatch([{ type: 'approval.requested', sessionId: 's-1', source: 'native' }]);
  assert.equal(
    h.sentWebPushes.length,
    2,
    'only user-b should receive ap-2 while user-a tab-2 is active',
  );
  assert.ok(h.sentWebPushes[1]!.subscription.endpoint.endsWith('sub-user-b'));

  // Blur / leave tab-2: previously silenced ap-1 & ap-2 must NEVER be back-pushed,
  // while a new approval ap-3 DOES reach User A.
  await h.app.inject({
    method: 'POST',
    url: '/api/notify/presence',
    headers: { 'x-test-principal': 'user-a', 'x-test-role': 'user' },
    payload: { tabId: 'tab-2', sessionId: null, active: false },
  });
  h.approvalsBySession.set('s-1', [
    {
      key: 'ap-1',
      title: 'Run tests',
      description: 'Run npm test',
      choices: ['accept', 'decline'],
    },
    { key: 'ap-2', title: 'Build app', description: 'Run build', choices: ['accept', 'decline'] },
    { key: 'ap-3', title: 'Deploy', description: 'Deploy release', choices: ['accept', 'decline'] },
  ]);
  await h.emitBatch([{ type: 'approval.requested', sessionId: 's-1', source: 'native' }]);
  // ap-3 delivered to both user-a and user-b (total +2 = 4), ap-1/ap-2 never back-pushed!
  assert.equal(h.sentWebPushes.length, 4);
  const endpointsForAp3 = h.sentWebPushes
    .slice(2)
    .map((p) => p.subscription.endpoint)
    .sort();
  assert.deepEqual(endpointsForAp3, [
    'https://fcm.googleapis.com/fcm/send/sub-user-a',
    'https://fcm.googleapis.com/fcm/send/sub-user-b',
  ]);

  // Verify TTL expiration (45s) automatically clears stale presence.
  await h.app.inject({
    method: 'POST',
    url: '/api/notify/presence',
    headers: { 'x-test-principal': 'user-a', 'x-test-role': 'user' },
    payload: { tabId: 'tab-ttl', sessionId: 's-1', active: true },
  });
  const userAKey = notifyPrincipalKey({ id: 'user-a', role: 'user' });
  assert.equal(h.handle.presence.isViewing(userAKey, 's-1'), true);
  clock += 45_001;
  assert.equal(h.handle.presence.isViewing(userAKey, 's-1'), false);
});

test('Feishu pair binding, 3s atomic claim dedupe, unauthorized user rejection, approval guard, Matters resolve, and thread/DM routing', async (t) => {
  let resolveSlowDecision!: () => void;
  const slowDecisionGate = new Promise<void>((r) => {
    resolveSlowDecision = r;
  });
  let decisionCalls = 0;
  let mattersResolveCalls: Array<{ url: string; origin: string; payload: unknown }> = [];
  let messageCalls: Array<{ url: string; origin: string; payload: unknown }> = [];
  let createCalls: Array<{ url: string; origin: string; payload: unknown }> = [];

  const h = await createHarness({
    feishuAppId: 'cli_test_app',
    feishuAppSecret: 'sec_super_secret_do_not_leak',
    async requestAsHandler(_subject, input) {
      if (input.method === 'GET' && input.url.startsWith('/api/sessions/')) {
        const sid = decodeURIComponent(input.url.slice('/api/sessions/'.length).split('?')[0]!);
        const detail = h.detailsBySession.get(sid);
        if (!detail) throw new PierError('not_found', 'Not found', 404);
        return detail;
      }
      if (input.method === 'POST' && input.url.endsWith('/approvals/inspect')) {
        const sid = decodeURIComponent(
          input.url.slice('/api/sessions/'.length, -'/approvals/inspect'.length),
        );
        return h.approvalsBySession.get(sid) ?? [];
      }
      if (input.method === 'GET' && input.url === '/api/attention') {
        return {
          generatedAt: new Date().toISOString(),
          total: 1,
          dismissals: {},
          items: [
            {
              id: 'plugin:matters:delegation:del-99',
              source: 'matters',
              reason: 'needs-human',
              severity: 'urgent',
              title: 'Matter Alpha: Pick DB',
              summary: 'SQLite or Postgres?',
              sessionId: 's-child-99',
              resourceId: 'del-99',
              parentResourceId: 'mat-99',
              at: new Date().toISOString(),
              metadata: {
                matterId: 'mat-99',
                matterTitle: 'Matter Alpha',
                delegationId: 'del-99',
                supervisorSessionId: 's-sup-99',
                childSessionId: 's-child-99',
                status: 'needs-human',
                escalationRevision: 2,
                options: ['Keep SQLite', 'Use Postgres'],
              },
            },
          ],
        } satisfies AttentionSnapshot;
      }
      if (input.method === 'POST' && input.url.endsWith('/approvals/decision')) {
        decisionCalls += 1;
        await slowDecisionGate;
        return { ok: true };
      }
      if (input.method === 'POST' && input.url.includes('/matters/delegations/')) {
        mattersResolveCalls.push({ url: input.url, origin: input.origin, payload: input.payload });
        return { delegation: { id: 'del-99', status: 'active' }, duplicate: false };
      }
      if (input.method === 'POST' && input.url.endsWith('/messages')) {
        messageCalls.push({ url: input.url, origin: input.origin, payload: input.payload });
        return { nativeId: 'n-1', sessionId: 's-ap' };
      }
      if (input.method === 'POST' && input.url === '/api/workspace/sessions') {
        createCalls.push({ url: input.url, origin: input.origin, payload: input.payload });
        return { nativeId: 'n-new', sessionId: 'codex.src.dm-session-1' };
      }
      return { ok: true };
    },
  });
  t.after(() => h.cleanup());

  assert.equal(h.transports.length, 1);
  const transport = h.transports[0]!;
  assert.equal(transport.connected, true);

  // 1) Generate one-time pair code and redeem via inbound DM.
  const pairRes = await h.app.inject({
    method: 'POST',
    url: '/api/notify/feishu/pair-code',
    headers: { 'x-test-principal': 'user-a', 'x-test-role': 'user' },
  });
  assert.equal(pairRes.statusCode, 200);
  const { code } = pairRes.json<{ code: string; expiresAt: string }>();
  assert.match(code, /^PIER-[A-Z0-9]{4}-[A-Z0-9]{4}$/);

  const sendInbound = (ev: FeishuInboundMessageEvent) => transport.handlers!.onInboundMessage(ev);
  await sendInbound({
    app_id: 'cli_test_app',
    tenant_key: 'tenant-1',
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_user_a_123456' } },
    message: {
      message_id: 'om_pair_1',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: code }),
    },
  });
  assert.match(transport.repliedTexts.at(-1)!.text, /绑定成功/);

  // Reusing the same one-time code must fail.
  await sendInbound({
    app_id: 'cli_test_app',
    tenant_key: 'tenant-1',
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_attacker_999' } },
    message: {
      message_id: 'om_pair_reuse',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: code }),
    },
  });
  assert.match(transport.repliedTexts.at(-1)!.text, /已被使用/);

  // 2) Approval card safety: empty description MUST suppress Accept button.
  h.detailsBySession.set('s-ap-nodesc', makeDetail('s-ap-nodesc', 'waiting-approval'));
  h.approvalsBySession.set('s-ap-nodesc', [
    { key: 'k-nodesc', title: 'Dangerous op', description: '   ', choices: ['accept', 'decline'] },
  ]);
  await h.emitBatch([{ type: 'approval.requested', sessionId: 's-ap-nodesc', source: 'native' }]);
  const noDescCard = transport.sentCards.at(-1)!.card;
  const noDescJson = JSON.stringify(noDescCard);
  assert.ok(
    !noDescJson.includes('"content":"批准"'),
    'Accept button must NOT be rendered when description is empty',
  );
  assert.ok(noDescJson.includes('"content":"拒绝"'), 'Decline button may still be rendered');

  // 3) Valid approval card: unauthorized click rejected; concurrent double-click claims once and responds immediately (<3s).
  h.detailsBySession.set('s-ap', makeDetail('s-ap', 'waiting-approval'));
  h.approvalsBySession.set('s-ap', [
    {
      key: 'k-ok',
      title: 'Run migration',
      description: 'Apply schema v2',
      choices: ['accept', 'decline'],
    },
  ]);
  await h.emitBatch([{ type: 'approval.requested', sessionId: 's-ap', source: 'native' }]);
  const sentAp = transport.sentCards.at(-1)!;
  const actionElements = (
    sentAp.card.elements as Array<{
      tag: string;
      actions?: Array<{ value?: { actionId?: string; optionIndex?: number } }>;
    }>
  ).find((el) => el.tag === 'action');
  const acceptVal = actionElements!.actions![0]!.value!;
  assert.ok(acceptVal.actionId);
  assert.equal(acceptVal.optionIndex, 0);
  // Card callback payload must ONLY carry actionId + optionIndex.
  assert.deepEqual(Object.keys(acceptVal).sort(), ['actionId', 'optionIndex']);

  // Unauthorized Feishu user clicks card -> rejected without claiming.
  const unauthResp = await transport.handlers!.onCardAction({
    header: { app_id: 'cli_test_app', tenant_key: 'tenant-1' },
    context: { open_message_id: sentAp.messageId },
    operator: { open_id: 'ou_attacker_999' },
    action: { value: acceptVal },
  } satisfies FeishuCardActionEvent);
  assert.equal(unauthResp.toast?.type, 'error');
  assert.equal(unauthResp.card, undefined);

  // Legitimate user double-clicks concurrently while downstream requestAs is slow:
  const t0 = Date.now();
  const [click1, click2] = await Promise.all([
    transport.handlers!.onCardAction({
      header: { app_id: 'cli_test_app', tenant_key: 'tenant-1' },
      context: { open_message_id: sentAp.messageId },
      operator: { open_id: 'ou_user_a_123456' },
      action: { value: acceptVal },
    }),
    transport.handlers!.onCardAction({
      header: { app_id: 'cli_test_app', tenant_key: 'tenant-1' },
      context: { open_message_id: sentAp.messageId },
      operator: { open_id: 'ou_user_a_123456' },
      action: { value: acceptVal },
    }),
  ]);
  const elapsedMs = Date.now() - t0;
  assert.ok(
    elapsedMs < 1000,
    `Card callback must return well inside 3s budget, took ${elapsedMs}ms`,
  );
  // Exactly one returned processing card, the other got duplicate toast!
  const withCard = [click1, click2].filter((r) => Boolean(r.card));
  const dupOnly = [click1, click2].filter((r) => !r.card);
  assert.equal(withCard.length, 1);
  assert.equal(dupOnly.length, 1);
  assert.match(dupOnly[0]!.toast?.content ?? '', /已提交或已被处理/);

  // Unblock slow downstream and await completion -> card patched to final state, exactly 1 downstream decision call.
  resolveSlowDecision();
  await h.handle.feishu.flushPendingActions();
  assert.equal(decisionCalls, 1);
  assert.equal(transport.patchedCards.length, 1);
  assert.ok(JSON.stringify(transport.patchedCards[0]!.card).includes('已完成'));

  // 4) Matters escalation card -> server-side POST /api/matters/delegations/del-99/resolve with origin='human'.
  await h.emitBatch([
    {
      type: 'plugin.matters.delegation.escalated',
      sessionId: 's-child-99',
      resourceId: 'del-99',
      source: 'plugin',
      payload: { delegationId: 'del-99', escalationRevision: 2 },
    },
  ]);
  const escCard = transport.sentCards.at(-1)!;
  const escActionEl = (
    escCard.card.elements as Array<{
      tag: string;
      actions?: Array<{ value?: { actionId?: string; optionIndex?: number } }>;
    }>
  ).find((el) => el.tag === 'action');
  const escOpt1 = escActionEl!.actions![1]!.value!;
  assert.equal(escOpt1.optionIndex, 1);
  const escResp = await transport.handlers!.onCardAction({
    header: { app_id: 'cli_test_app', tenant_key: 'tenant-1' },
    context: { open_message_id: escCard.messageId },
    operator: { open_id: 'ou_user_a_123456' },
    action: { value: escOpt1 },
  });
  assert.ok(escResp.card);
  await h.handle.feishu.flushPendingActions();
  assert.equal(mattersResolveCalls.length, 1);
  assert.equal(mattersResolveCalls[0]!.url, '/api/matters/delegations/del-99/resolve');
  assert.equal(mattersResolveCalls[0]!.origin, 'human');
  assert.deepEqual(
    {
      escalationRevision: (mattersResolveCalls[0]!.payload as Record<string, unknown>)
        .escalationRevision,
      optionIndex: (mattersResolveCalls[0]!.payload as Record<string, unknown>).optionIndex,
      target: (mattersResolveCalls[0]!.payload as Record<string, unknown>).target,
    },
    { escalationRevision: 2, optionIndex: 1, target: 'child' },
  );

  // 5) Thread reply continuation -> sends origin='human' message to mapped session; unmapped reply errors without creating session.
  await sendInbound({
    app_id: 'cli_test_app',
    tenant_key: 'tenant-1',
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_user_a_123456' } },
    message: {
      message_id: 'om_thread_reply_1',
      root_id: sentAp.messageId,
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: 'Also check rollback scripts' }),
    },
  });
  assert.equal(messageCalls.length, 1);
  assert.equal(messageCalls[0]!.url, '/api/sessions/s-ap/messages');
  assert.equal(messageCalls[0]!.origin, 'human');

  await sendInbound({
    app_id: 'cli_test_app',
    tenant_key: 'tenant-1',
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_user_a_123456' } },
    message: {
      message_id: 'om_unmapped_reply',
      root_id: 'om_nonexistent_root',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: 'Hello?' }),
    },
  });
  assert.equal(
    createCalls.length,
    0,
    'unmapped thread reply must NEVER silently create a new session',
  );
  assert.match(transport.repliedTexts.at(-1)!.text, /未找到该话题对应的 Pier 会话映射/);

  // 6) Configure default DM dispatch target & send DM text -> creates session and registers thread mapping.
  const targetRes = await h.app.inject({
    method: 'PATCH',
    url: '/api/notify/feishu/binding',
    headers: { 'x-test-principal': 'user-a', 'x-test-role': 'user' },
    payload: {
      defaultTarget: {
        mode: 'session',
        deviceId: 'dev-1',
        agent: 'codex',
        cwd: '/repo/demo',
        pierMcp: 'read',
      },
    },
  });
  assert.equal(targetRes.statusCode, 200);

  await sendInbound({
    app_id: 'cli_test_app',
    tenant_key: 'tenant-1',
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_user_a_123456' } },
    message: {
      message_id: 'om_dm_1',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: 'Run daily check' }),
    },
  });
  assert.equal(createCalls.length, 1);
  assert.equal(createCalls[0]!.origin, 'human');
  // Replying to the DM thread continues the newly created session!
  await sendInbound({
    app_id: 'cli_test_app',
    tenant_key: 'tenant-1',
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_user_a_123456' } },
    message: {
      message_id: 'om_dm_followup',
      root_id: 'om_dm_1',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: 'Follow up in thread' }),
    },
  });
  assert.equal(messageCalls.length, 2);
  assert.equal(messageCalls[1]!.url, '/api/sessions/codex.src.dm-session-1/messages');
});

test('Feishu WS and token requests bypass only unsupported effective proxies', async () => {
  const target = 'https://open.feishu.cn';
  const socks = 'socks5://user:pass@127.0.0.1:1080';
  for (const [env, baseURL, scheme] of [
    [{ HTTPS_PROXY: socks }, target, 'socks5'],
    [{ ALL_PROXY: 'SOCKS5H://127.0.0.1:1080' }, target, 'socks5h'],
    [{ HTTP_PROXY: 'socks4://localhost' }, 'http://open.feishu.cn', 'socks4'],
    [{ HTTPS_PROXY: 'http://proxy.corp:8080' }, target, undefined],
    [{ HTTPS_PROXY: 'https://proxy.corp:8080' }, target, undefined],
    [{ HTTPS_PROXY: socks, NO_PROXY: '.feishu.cn' }, target, undefined],
  ] as const) {
    const logs: unknown[] = [];
    const http = createFeishuHttpInstance(undefined, {
      env,
      baseDomainUrl: baseURL,
      log: (...args) => logs.push(args),
    });
    const adapter = async (config: { proxy?: unknown }) => ({
      data: { proxy: config.proxy },
      config,
    });
    const opts = Object.freeze({ url: '/callback/ws/endpoint', baseURL, adapter });
    const proxy = { host: 'custom', port: 8080 };
    const explicit = { ...opts, proxy };
    assert.deepEqual(await http.request(explicit), { proxy });
    assert.equal(logs.length, 0);
    const expected = { proxy: scheme ? false : undefined };
    assert.deepEqual(await http.request(opts), expected);
    const postOpts = { timeout: 100, adapter };
    assert.deepEqual(await http.post('/token', {}, postOpts), expected);
    const warning = [
      'warn',
      'pier.notify.feishu.proxy_bypassed',
      { scheme, reason: 'unsupported_axios_proxy_scheme' },
    ];
    assert.deepEqual(logs, scheme ? [warning] : []);
  }
  for (const no_proxy of ['*', 'open.feishu.cn', '*feishu.cn:443', 'localhost, .feishu.cn']) {
    assert.equal(resolveUnsupportedEnvProxy(target, { no_proxy, ALL_PROXY: socks }), undefined);
  }
  assert.deepEqual(
    resolveUnsupportedEnvProxy(target, {
      https_proxy: socks,
      HTTPS_PROXY: 'http://proxy',
      NO_PROXY: 'open.feishu.cn:80',
    }),
    { scheme: 'socks5' },
  );
  assert.equal(resolveUnsupportedEnvProxy(target, { HTTPS_PROXY: 'proxy:8080' }), undefined);
  assert.equal(resolveUnsupportedEnvProxy('wss://open.feishu.cn', { ALL_PROXY: socks }), undefined);
});

test('Feishu surfaces SDK errors logged without an onError callback', async (t) => {
  const { createSanitizedLarkLogger } = await import('../src/index.ts');
  const summaries: string[] = [];
  const logger = createSanitizedLarkLogger(
    () => {},
    ['secret-value'],
    (summary) => summaries.push(summary),
  );
  logger.error(['[ws]', 'timeout secret-value Bearer abcdefghijk']);
  assert.deepEqual(summaries, ['[ws] | timeout [REDACTED] Bearer [REDACTED]']);

  const harness = await createHarness({
    feishu: { transportFactory: undefined },
  });
  t.after(() => harness.cleanup());
  const channel = harness.handle.feishu;
  const state = await channel.updateAppConfig({ appId: 'invalid', appSecret: 'secret-value' });
  assert.equal(state.connected, false);
  assert.match(state.lastError!, /invalid appId/);

  t.mock.method(defaultHttpInstance, 'request', async () => {
    throw new Error('ECONNRESET secret-value');
  });
  await channel.updateAppConfig({ appId: 'cli_0123456789abcdef' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(channel.getAppConfigPublic().lastError, '[ws] | ECONNRESET [REDACTED]');
  // Switching to standby / stopping transport clears stale connection error.
  await channel.stop();
  assert.equal(channel.getAppConfigPublic().lastError, undefined);
});

test('Feishu SDK requests bypass process.env SOCKS proxy even when credentials come from options.env', async (t) => {
  const savedEnv = {
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    https_proxy: process.env.https_proxy,
    NO_PROXY: process.env.NO_PROXY,
    no_proxy: process.env.no_proxy,
  };
  process.env.HTTPS_PROXY = 'socks5://127.0.0.1:1080';
  delete process.env.https_proxy;
  delete process.env.NO_PROXY;
  delete process.env.no_proxy;
  t.after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const capturedConfigs: Array<{ proxy?: unknown }> = [];
  t.mock.method(defaultHttpInstance, 'request', async (opts: { proxy?: unknown }) => {
    capturedConfigs.push({ proxy: opts.proxy });
    throw new Error('offline');
  });
  const envHarness = await createHarness({
    feishu: {
      transportFactory: undefined,
      env: {
        PIER_NOTIFY_FEISHU_APP_ID: 'cli_0123456789abcdef',
        PIER_NOTIFY_FEISHU_APP_SECRET: 'secret-value',
      },
      initialConnectWaitMs: 50,
    },
  });
  t.after(() => envHarness.cleanup());
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(capturedConfigs.length > 0);
  assert.equal(capturedConfigs[0]!.proxy, false);
});

test('Feishu waits only on save and reports redacted async connection outcomes', async (t) => {
  const logs: unknown[][] = [];
  const transports: MockFeishuTransport[] = [];
  const harness = await createHarness({
    log: (...args) => logs.push(args),
    feishu: {
      appId: 'cli_test',
      appSecret: 'private-app-secret',
      initialConnectWaitMs: 500,
      transportFactory: () => {
        const transport = new MockFeishuTransport();
        transport.start = async (handlers) => {
          transport.handlers = handlers;
        };
        transports.push(transport);
        return transport;
      },
    },
  });
  t.after(() => harness.cleanup());
  const channel = harness.handle.feishu;
  const first = transports[0]!;
  const logged = (event: string) => logs.some(([, name]) => name === `pier.notify.feishu.${event}`);
  assert.equal(channel.getAppConfigPublic().connected, false);
  assert.ok(logged('connecting'));
  assert.ok(!logged('connected'));
  first.handlers!.onError!('timeout private-app-secret Bearer abcdefghijk');
  assert.ok(logged('connect_failed'));
  assert.equal(channel.getAppConfigPublic().lastError, 'timeout [REDACTED] Bearer [REDACTED]');
  assert.doesNotMatch(JSON.stringify(logs), /private-app-secret|abcdefghijk/);
  first.connected = true;
  first.handlers!.onReady!();
  assert.ok(logged('connected'));
  assert.equal(channel.getAppConfigPublic().connected, true);
  assert.equal(channel.getAppConfigPublic().lastError, undefined);
  first.connected = false;
  first.handlers!.onReconnecting!();
  first.handlers!.onError!('offline');
  first.connected = true;
  first.handlers!.onReconnected!();
  assert.ok(logged('reconnected'));
  assert.equal(channel.getAppConfigPublic().lastError, undefined);

  t.mock.timers.enable({ apis: ['setTimeout'] });
  const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
  for (const outcome of ['error', 'timeout', 'ready', 'stop']) {
    let settled = false;
    const saving = channel.updateAppConfig({}).then((state) => {
      settled = true;
      return state;
    });
    await turn();
    assert.equal(settled, false);
    const current = transports.at(-1)!;
    if (outcome === 'error') current.handlers!.onError!('bad credentials');
    if (outcome === 'ready') {
      current.connected = true;
      current.handlers!.onReady!();
    }
    if (outcome === 'timeout') t.mock.timers.tick(500);
    if (outcome === 'stop') await channel.stop();
    await turn();
    assert.equal(settled, true, outcome);
    const state = await saving;
    assert.equal(state.connected, outcome === 'ready');
    assert.equal(state.lastError, outcome === 'error' ? 'bad credentials' : undefined);
    const count = logs.length;
    const stale = outcome === 'stop' ? current : first;
    stale.handlers!.onError!('stale');
    stale.handlers!.onReady!();
    assert.equal(logs.length, count);
    assert.deepEqual(channel.getAppConfigPublic(), state);
  }
});

test('Hub <-> Node role guard starts/stops event watcher and Feishu WSClient cleanly', async (t) => {
  const h = await createHarness({
    initialRole: 'node',
    feishuAppId: 'cli_role_app',
    feishuAppSecret: 'sec_role_secret',
  });
  t.after(() => h.cleanup());

  // Starting as paired Node: no event watcher and no Feishu WSClient started.
  assert.equal(h.handle.router.isHubActive(), false);
  assert.equal(h.eventWatchers.size, 0);
  assert.equal(h.transports.length, 0);

  // Switch node -> hub: starts Feishu WSClient and event watcher.
  await h.setWorkspaceRole('hub');
  assert.equal(h.handle.router.isHubActive(), true);
  assert.equal(h.eventWatchers.size, 1);
  assert.equal(h.transports.length, 1);
  assert.equal(h.transports[0]!.startedCount, 1);
  assert.equal(h.transports[0]!.connected, true);

  // Switch hub -> node: immediately stops Feishu WSClient and unsubscribes event watcher.
  await h.setWorkspaceRole('node');
  assert.equal(h.handle.router.isHubActive(), false);
  assert.equal(h.eventWatchers.size, 0);
  assert.equal(h.transports[0]!.stoppedCount, 1);
  assert.equal(h.transports[0]!.connected, false);
});

test('VAPID private key isolation, SSRF guard, subscription sanitization, 410 deactivation, Share guest 403, and read-only MCP', async (t) => {
  let failWith410 = false;
  const payloadsSent: string[] = [];
  const h = await createHarness({
    feishuAppId: 'cli_sec_app',
    feishuAppSecret: 'sec_never_expose_me',
    async webPushSender(input) {
      payloadsSent.push(input.payload);
      if (failWith410) {
        const err = new Error('Subscription gone') as Error & { statusCode?: number };
        err.statusCode = 410;
        throw err;
      }
      return { statusCode: 201 };
    },
  });
  t.after(() => h.cleanup());

  // 1) VAPID public key endpoint never exposes privateKey; vapid.json file is 0600.
  const keyRes = await h.app.inject({ method: 'GET', url: '/api/notify/push/key' });
  assert.equal(keyRes.statusCode, 200);
  const keyBody = keyRes.json<Record<string, unknown>>();
  assert.deepEqual(Object.keys(keyBody), ['publicKey']);
  assert.equal(typeof keyBody.publicKey, 'string');
  assert.equal('privateKey' in keyBody, false);

  const vapidStat = await stat(join(h.stateDir, 'plugins', 'notify', 'vapid.json'));
  assert.equal(vapidStat.mode & 0o777, 0o600);

  // 2) SSRF rejection for http, localhost, IP literal, untrusted host.
  const badEndpoints = [
    'http://fcm.googleapis.com/fcm/send/abc',
    'https://127.0.0.1/push',
    'https://localhost/push',
    'https://169.254.169.254/latest/meta-data',
    'https://evil.example.com/fcm/send/abc',
  ];
  for (const endpoint of badEndpoints) {
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/notify/subscriptions',
      payload: {
        endpoint,
        keys: {
          p256dh:
            'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
          auth: 'tBHItJI5svbpez7KI4CCXg',
        },
      },
    });
    assert.equal(res.statusCode, 400, `SSRF endpoint must be rejected: ${endpoint}`);
  }

  // 3) Valid subscription saved, sanitized in GET response (no p256dh/auth/raw secret path), isolated across users.
  const goodSub = await h.app.inject({
    method: 'POST',
    url: '/api/notify/subscriptions',
    headers: { 'x-test-principal': 'user-a', 'x-test-role': 'user' },
    payload: {
      endpoint: 'https://fcm.googleapis.com/fcm/send/SUPER_SECRET_ENDPOINT_TOKEN_999',
      keys: {
        p256dh:
          'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
        auth: 'tBHItJI5svbpez7KI4CCXg',
      },
    },
  });
  assert.equal(goodSub.statusCode, 200);
  const listA = await h.app.inject({
    method: 'GET',
    url: '/api/notify/subscriptions',
    headers: { 'x-test-principal': 'user-a', 'x-test-role': 'user' },
  });
  const listAText = listA.body;
  assert.ok(
    !listAText.includes('SUPER_SECRET_ENDPOINT_TOKEN_999'),
    'full endpoint token must not be echoed',
  );
  assert.ok(!listAText.includes('tBHItJI5svbpez7KI4CCXg'), 'auth key must never be echoed');
  assert.ok(!listAText.includes('BEl62iUYg'), 'p256dh must never be echoed');

  const listB = await h.app.inject({
    method: 'GET',
    url: '/api/notify/subscriptions',
    headers: { 'x-test-principal': 'user-b', 'x-test-role': 'user' },
  });
  assert.equal(listB.json<{ subscriptions: unknown[] }>().subscriptions.length, 0);

  // 4) Minimal sanitized Web Push payload: never leaks approval command/description; 410 deactivates subscription.
  h.detailsBySession.set('s-sec', makeDetail('s-sec', 'waiting-approval'));
  h.approvalsBySession.set('s-sec', [
    {
      key: 'ap-sec',
      title: 'Run shell',
      description: 'SENSITIVE_SECRET_COMMAND_ARG_XYZ',
      choices: ['accept', 'decline'],
    },
  ]);
  await h.emitBatch([{ type: 'approval.requested', sessionId: 's-sec', source: 'native' }]);
  assert.equal(payloadsSent.length, 1);
  assert.ok(!payloadsSent[0]!.includes('SENSITIVE_SECRET_COMMAND_ARG_XYZ'));
  const parsedPush = JSON.parse(payloadsSent[0]!) as Record<string, unknown>;
  assert.equal(parsedPush.sessionId, 's-sec');
  assert.equal(parsedPush.category, 'approval');

  failWith410 = true;
  h.approvalsBySession.set('s-sec', [
    { key: 'ap-sec-2', title: 'Run shell 2', description: 'desc', choices: ['accept', 'decline'] },
  ]);
  await h.emitBatch([{ type: 'approval.requested', sessionId: 's-sec', source: 'native' }]);
  assert.equal(payloadsSent.length, 2, 'must not auto-retry failed push');
  const after410 = await h.app.inject({
    method: 'GET',
    url: '/api/notify/subscriptions',
    headers: { 'x-test-principal': 'user-a', 'x-test-role': 'user' },
  });
  assert.equal(
    after410.json<{ subscriptions: Array<{ active: boolean }> }>().subscriptions[0]!.active,
    false,
  );

  // 5) Share guests get 403; non-admin cannot overwrite workspace Feishu app credentials; appSecret never leaked.
  const guestRes = await h.app.inject({
    method: 'GET',
    url: '/api/notify/preferences',
    headers: { 'x-test-guest': '1' },
  });
  assert.equal(guestRes.statusCode, 403);

  const nonAdminAppPatch = await h.app.inject({
    method: 'PATCH',
    url: '/api/notify/feishu/binding',
    headers: { 'x-test-principal': 'user-a', 'x-test-role': 'user' },
    payload: { appId: 'cli_hijack', appSecret: 'sec_hijack' },
  });
  assert.equal(nonAdminAppPatch.statusCode, 403);

  const feishuGet = await h.app.inject({ method: 'GET', url: '/api/notify/feishu/binding' });
  assert.equal(feishuGet.statusCode, 200);
  assert.ok(
    !feishuGet.body.includes('sec_never_expose_me'),
    'Feishu appSecret must never appear in HTTP responses',
  );

  // 6) MCP exposes ONLY read-only notify_status.
  assert.equal(h.registeredTools.length, 1);
  assert.equal(h.registeredTools[0]!.name, 'notify_status');
  assert.equal(h.registeredTools[0]!.access, 'read');
  assert.equal(h.registeredTools[0]!.annotations?.readOnlyHint, true);

  // Prevent unused import lint if randomUUID wasn't needed
  assert.ok(randomUUID().length > 0);
});

test('Feishu question card callbacks (single-select, form validation, expiry), real Matters resolve integration, and plugin manifest/CLI', async (t) => {
  let clock = 1_700_000_000_000;
  const { createMattersPlugin } = await import('../../matters/src/index.ts');
  const { Command } = await import('commander');
  const { createNotifyPlugin } = await import('../src/index.ts');

  // 1) Validate PierPlugin v1 export & built web assets + CLI subcommands.
  const plugin = createNotifyPlugin();
  assert.equal(plugin.id, 'notify');
  assert.equal(plugin.protocolVersion, 1);
  assert.ok(plugin.web?.entryFile);
  assert.ok(plugin.web?.cssFile);
  assert.equal((await stat(plugin.web!.entryFile)).isFile(), true);
  assert.equal((await stat(plugin.web!.cssFile!)).isFile(), true);
  const skillText = typeof plugin.skill === 'function' ? await plugin.skill() : plugin.skill;
  assert.ok(skillText && skillText.includes('notify_status'));

  const program = new Command();
  await plugin.cli?.({
    program,
    client: () => ({}),
    config: Object.freeze({ port: 4477, state: tmpdir(), baseUrl: 'http://127.0.0.1:4477' }),
    output: () => {},
    pluginDataDir: (id: string) => join(tmpdir(), 'plugin-data', id),
    env: {},
    options: Object.freeze({}),
  });
  const notifyCmd = program.commands.find((c) => c.name() === 'notify');
  assert.ok(notifyCmd);
  assert.deepEqual(notifyCmd!.commands.map((c) => c.name()).sort(), [
    'pair',
    'status',
    'test',
    'unpair',
  ]);

  // 2) Real Matters + Notify integration in one Fastify instance.
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-notify-matters-int-'));
  const app = Fastify({ logger: false });
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof PierError) {
      return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
    }
    return reply
      .status(500)
      .send({ error: { code: 'internal_error', message: (err as Error).message } });
  });
  const transports: MockFeishuTransport[] = [];
  const questionAnswers: Array<{ url: string; payload: unknown }> = [];
  const childMessagesSent: Array<{ url: string; payload: unknown }> = [];
  const attentionProviders: Array<
    (ctx: {
      principal?: PluginPrincipal;
      request?: unknown;
    }) => Promise<AttentionSnapshot['items']> | AttentionSnapshot['items']
  > = [];
  const watchers = new Set<(batch: PluginEventBatch) => void | Promise<void>>();
  let cursor = 0;

  const sharedHost: PierPluginServerHost = {
    stateDir,
    options: Object.freeze({}),
    workspace: () => ({ id: 'ws-int', role: 'hub' }),
    onWorkspaceChange: () => () => {},
    captureSubject: () => ({ id: 'admin', role: 'admin' }),
    async requestAs<T = unknown>(_subject: PluginSubject, input: PluginRequestAsInput): Promise<T> {
      if (input.method === 'GET' && input.url === '/api/attention') {
        const items = (
          await Promise.all(
            attentionProviders.map((p) => p({ principal: { id: 'admin', role: 'admin' } })),
          )
        ).flat();
        return {
          generatedAt: new Date(clock).toISOString(),
          total: items.length,
          items,
          dismissals: {},
        } as T;
      }
      if (input.method === 'POST' && input.url.endsWith('/questions/answer')) {
        questionAnswers.push({ url: input.url, payload: input.payload });
        return { ok: true } as T;
      }
      if (input.method === 'POST' && input.url.endsWith('/messages')) {
        childMessagesSent.push({ url: input.url, payload: input.payload });
        return { nativeId: 'child-native', sessionId: 'codex.src.child-int' } as T;
      }
      if (input.method === 'POST' && input.url.startsWith('/api/matters/delegations/')) {
        const res = await app.inject({
          method: 'POST',
          url: input.url,
          payload: input.payload,
        });
        if (res.statusCode >= 400) {
          const body = res.json<{ error?: { code?: string; message?: string } }>();
          throw new PierError(
            body.error?.code ?? 'err',
            body.error?.message ?? 'err',
            res.statusCode,
          );
        }
        return res.json<T>();
      }
      throw new PierError('not_found', `Unexpected requestAs: ${input.method} ${input.url}`, 404);
    },
    watchEvents(_options, consume) {
      watchers.add(consume);
      return () => watchers.delete(consume);
    },
    registerWebSocket() {
      throw new Error('unused');
    },
    issueStreamTicket() {
      throw new Error('unused');
    },
    consumeStreamTicket() {
      return undefined;
    },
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
    registerAgentTool() {},
    registerRoutes(register) {
      void app.register(async (api) => register(api), { prefix: '/api' });
    },
    getRequestPrincipal: () => ({ id: 'admin', role: 'admin' }),
    authorizeResource: async () => true,
    registerAttentionProvider(provider) {
      attentionProviders.push(provider);
    },
    emitPluginEvent(ev) {
      const full: PierEvent = {
        cursor: ++cursor,
        type: `plugin.matters.${ev.type}`,
        sessionId: ev.sessionId ?? '',
        resourceId: ev.resourceId,
        ownerId: ev.ownerId,
        payload: ev.payload,
        source: 'plugin',
        pluginId: 'matters',
        agent: 'codex',
        observedAt: new Date(clock).toISOString(),
      };
      for (const consume of watchers) {
        void consume({ epoch: 'ep-int', cursor, reset: false, events: [full] });
      }
    },
    onEvent: () => () => {},
    onHumanSend: () => () => {},
    onHumanSendLifecycle: () => () => {},
    readOperation: async () => undefined,
    onSessionCreated: () => () => {},
    registerCreatePromptContributor() {},
    registerSendPromptContributor() {},
    notifyWorkspaceChange() {},
    listSessions: async () => ({ sessions: [], issues: [] }),
    readSession: async (sessionId) => makeDetail(sessionId, 'idle'),
    readSessionConfiguration: async (sessionId) => ({
      session: makeDetail(sessionId, 'idle').session,
    }),
    creationCapabilities: () => ({ pierMcp: true }),
    permissionModes: () => [],
    sendSystemMessage: async () => ({ nativeId: 'n', sessionId: 's' }),
    createSession: async () => ({ nativeId: 'n', sessionId: 's' }),
    log() {},
  };

  const mattersPlugin = createMattersPlugin();
  const mattersHandle = await mattersPlugin.server?.(sharedHost);
  const notifyHandle = await registerNotifyServer(sharedHost, {
    now: () => clock,
    feishu: {
      appId: 'cli_int',
      appSecret: 'sec_int',
      transportFactory: () => {
        const tr = new MockFeishuTransport();
        transports.push(tr);
        return tr;
      },
      env: {},
    },
  });
  await app.ready();
  t.after(async () => {
    await notifyHandle.close();
    await mattersHandle?.close?.();
    await app.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  // Bind Feishu for admin.
  const pair = await app.inject({ method: 'POST', url: '/api/notify/feishu/pair-code' });
  const { code } = pair.json<{ code: string }>();
  const tr = transports[0]!;
  await tr.handlers!.onInboundMessage({
    app_id: 'cli_int',
    tenant_key: 't-int',
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_admin_int' } },
    message: {
      message_id: 'om_pair_int',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: code }),
    },
  });

  // Create real Matter + Delegation and escalate it to needs-human -> triggers Notify -> Feishu card.
  const matRes = await app.inject({
    method: 'POST',
    url: '/api/matters',
    payload: { title: 'Release M2' },
  });
  assert.equal(matRes.statusCode, 200);
  const matter = matRes.json<{ id: string }>();

  const delRes = await app.inject({
    method: 'POST',
    url: '/api/matters/delegations',
    payload: {
      matterId: matter.id,
      supervisorSessionId: 'codex.0123456789abcdef01234567.sup1',
      childSessionId: 'codex.0123456789abcdef01234567.child1',
      goal: 'Ship notify plugin',
    },
  });
  assert.equal(delRes.statusCode, 200);
  const delegation = delRes.json<{ id: string }>();

  const escRes = await app.inject({
    method: 'POST',
    url: `/api/matters/delegations/${delegation.id}/escalate`,
    payload: {
      reason: 'Choose deployment mode',
      options: ['Hub only', 'All nodes'],
      toHuman: true,
    },
  });
  assert.equal(escRes.statusCode, 200);

  // Wait a microtask tick for emitPluginEvent -> NotifyRouter -> Feishu sendCard.
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(tr.sentCards.length, 1);
  const escCard = tr.sentCards[0]!;
  const escBtnVal = (
    escCard.card.elements as Array<{
      tag: string;
      actions?: Array<{ value?: { actionId?: string; optionIndex?: number } }>;
    }>
  ).find((e) => e.tag === 'action')!.actions![0]!.value!;

  // Click option 0 ("Hub only") on Feishu card -> hits REAL Matters /resolve endpoint!
  const clickRes = await tr.handlers!.onCardAction({
    header: { app_id: 'cli_int', tenant_key: 't-int' },
    context: { open_message_id: escCard.messageId },
    operator: { open_id: 'ou_admin_int' },
    action: { value: escBtnVal },
  });
  assert.ok(clickRes.card);
  await notifyHandle.feishu.flushPendingActions();

  assert.equal(childMessagesSent.length, 1);
  assert.match(String((childMessagesSent[0]!.payload as { text: string }).text), /Hub only/);

  // Verify delegation in real Matters store transitioned from needs-human -> active!
  const afterWs = await app.inject({ method: 'GET', url: '/api/matters/workspace' });
  assert.equal(afterWs.statusCode, 200);
  const resolvedDel = afterWs
    .json<{ delegations: Array<{ id: string; status: string }> }>()
    .delegations.find((d) => d.id === delegation.id);
  assert.equal(resolvedDel?.status, 'active');

  // Verify a racing/stale Web resolve for the same escalationRevision is idempotently rejected without double-sending.
  const staleWebResolve = await app.inject({
    method: 'POST',
    url: `/api/matters/delegations/${delegation.id}/resolve`,
    payload: {
      requestId: randomUUID(),
      escalationRevision: 1,
      optionIndex: 0,
      target: 'child',
    },
  });
  assert.equal(staleWebResolve.statusCode, 409);
  assert.equal(childMessagesSent.length, 1);

  // 3) Feishu Question card: form validation failure does NOT consume action, valid form succeeds, expired action rejected.
  const qSend = await notifyHandle.feishu.send({
    principalId: notifyPrincipalKey({ id: 'admin', role: 'admin' }),
    subject: { id: 'admin', role: 'admin' },
    category: 'question',
    dedupeKey: 'question:s-q-form:qk-form',
    sessionId: 's-q-form',
    title: 'Form Session',
    summary: 'Pick options',
    question: {
      sessionId: 's-q-form',
      pending: {
        key: 'qk-form',
        turnId: 'turn-q',
        blocking: true,
        skip: 'decline',
        questions: [
          {
            id: 'q1',
            title: 'Select mode',
            allowCustom: true,
            customId: 'q1_custom',
            options: [
              { label: 'Fast', value: 'fast' },
              { label: 'Safe', value: 'safe' },
            ],
          },
        ],
      },
    },
  });
  assert.equal(qSend.delivered, true);
  const qCard = tr.sentCards.at(-1)!;
  const formEl = (
    qCard.card.elements as Array<{
      tag: string;
      elements?: Array<{ tag: string; value?: { actionId?: string; optionIndex?: number } }>;
    }>
  ).find((e) => e.tag === 'form')!;
  const submitVal = formEl.elements!.find((e) => e.tag === 'button')!.value!;

  // Empty form submission -> validation error toast, does NOT burn the action.
  const badForm = await tr.handlers!.onCardAction({
    header: { app_id: 'cli_int', tenant_key: 't-int' },
    context: { open_message_id: qCard.messageId },
    operator: { open_id: 'ou_admin_int' },
    action: { value: submitVal, form_value: {} },
  });
  assert.equal(badForm.toast?.type, 'error');
  assert.equal(badForm.card, undefined);

  // Valid form submission succeeds (using opaque option token)!
  const okForm = await tr.handlers!.onCardAction({
    header: { app_id: 'cli_int', tenant_key: 't-int' },
    context: { open_message_id: qCard.messageId },
    operator: { open_id: 'ou_admin_int' },
    action: { value: submitVal, form_value: { q_0: 'opt:1' } },
  });
  assert.ok(okForm.card);
  await notifyHandle.feishu.flushPendingActions();
  assert.equal(questionAnswers.length, 1);
  assert.deepEqual((questionAnswers[0]!.payload as { answers: Record<string, string[]> }).answers, {
    q1: ['safe'],
  });

  // Expired card action is cleanly rejected.
  const expAction = notifyHandle.store.createFeishuAction({
    principalId: notifyPrincipalKey({ id: 'admin', role: 'admin' }),
    appId: 'cli_int',
    tenantKey: 't-int',
    openId: 'ou_admin_int',
    kind: 'approval',
    sessionId: 's-exp',
    payload: {
      approval: { key: 'k-exp', title: 'Expired', description: 'desc', choices: ['accept'] },
      allowedChoices: ['accept'],
    },
    ttlMs: 1000,
  });
  clock += 2000;
  const expResp = await tr.handlers!.onCardAction({
    header: { app_id: 'cli_int', tenant_key: 't-int' },
    context: { open_message_id: 'om_exp' },
    operator: { open_id: 'ou_admin_int' },
    action: { value: { actionId: expAction.actionId, optionIndex: 0 } },
  });
  assert.equal(expResp.toast?.type, 'warning');
  assert.match(expResp.toast?.content ?? '', /过期/);
});

test('deferred startup reconcile prevents Fastify plugin boot deadlock when subscriptions exist without cursor', async (t) => {
  const { NotifyStore } = await import('../src/index.ts');
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-notify-boot-deadlock-'));
  // Pre-seed an existing principal + subscription with NO watch_cursor (simulates daemon restart).
  const seedStore = new NotifyStore(stateDir);
  seedStore.touchSubject({ id: 'admin', role: 'admin' });
  seedStore.upsertWebPushSubscription(notifyPrincipalKey({ id: 'admin', role: 'admin' }), {
    endpoint: 'https://fcm.googleapis.com/fcm/send/preseeded-sub-1',
    endpointHost: 'fcm.googleapis.com',
    p256dh:
      'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
    auth: 'tBHItJI5svbpez7KI4CCXg',
  });
  seedStore.close();

  const app = Fastify({ logger: false });
  let readyCompleted = false;
  let attentionCalledDuringBoot = false;
  let attentionCalls = 0;
  let notifyHandle: NotifyRuntimeHandle | undefined;
  const pushes: WebPushSendInput[] = [];

  app.get('/api/attention', async () => {
    attentionCalls += 1;
    if (!readyCompleted) attentionCalledDuringBoot = true;
    return {
      generatedAt: new Date().toISOString(),
      total: 1,
      dismissals: {},
      items: [
        {
          id: 'session:s-boot-ap',
          source: 'core',
          reason: 'waiting-approval',
          severity: 'urgent',
          title: 'Boot approval',
          sessionId: 's-boot-ap',
          at: new Date().toISOString(),
        },
      ],
    } satisfies AttentionSnapshot;
  });
  app.get('/api/sessions/:id', async (req) => {
    const { id } = req.params as { id: string };
    return makeDetail(id, 'waiting-approval');
  });
  app.post('/api/sessions/:id/approvals/inspect', async () => [
    { key: 'boot-ap-1', title: 'Approve', description: 'Run boot check', choices: ['accept'] },
  ]);

  const bootHost: PierPluginServerHost = {
    stateDir,
    options: Object.freeze({}),
    workspace: () => ({ id: 'ws-boot', role: 'hub' }),
    onWorkspaceChange: () => () => {},
    captureSubject: () => ({ id: 'admin', role: 'admin' }),
    async requestAs<T = unknown>(_subject: PluginSubject, input: PluginRequestAsInput): Promise<T> {
      // Mirrors real daemon: calls app.inject which deadlocks if invoked inside app.register!
      const res = await app.inject({
        method: input.method,
        url: input.url,
        ...(input.payload !== undefined && { payload: input.payload }),
      });
      return res.json<T>();
    },
    watchEvents: () => () => {},
    registerWebSocket() {
      throw new Error('unused');
    },
    issueStreamTicket() {
      throw new Error('unused');
    },
    consumeStreamTicket() {
      return undefined;
    },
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
    registerAgentTool() {},
    registerRoutes(register) {
      void app.register(async (api) => register(api), { prefix: '/api' });
    },
    getRequestPrincipal: () => ({ id: 'admin', role: 'admin' }),
    authorizeResource: async () => true,
    registerAttentionProvider() {},
    emitPluginEvent() {},
    onEvent: () => () => {},
    onHumanSend: () => () => {},
    onHumanSendLifecycle: () => () => {},
    readOperation: async () => undefined,
    onSessionCreated: () => () => {},
    registerCreatePromptContributor() {},
    registerSendPromptContributor() {},
    notifyWorkspaceChange() {},
    listSessions: async () => ({ sessions: [], issues: [] }),
    readSession: async (id) => makeDetail(id, 'idle'),
    readSessionConfiguration: async (id) => ({ session: makeDetail(id, 'idle').session }),
    creationCapabilities: () => ({ pierMcp: true }),
    permissionModes: () => [],
    sendSystemMessage: async () => ({ nativeId: 'n', sessionId: 's' }),
    createSession: async () => ({ nativeId: 'n', sessionId: 's' }),
    log() {},
  };

  await app.register(async () => {
    notifyHandle = await registerNotifyServer(bootHost, {
      webPushSender: async (input) => {
        pushes.push(input);
        return { statusCode: 201 };
      },
      feishu: { env: {} },
    });
  });

  t.after(async () => {
    await notifyHandle?.close();
    await app.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  await app.ready();
  readyCompleted = true;
  assert.equal(
    attentionCalledDuringBoot,
    false,
    'startup reconcile must NOT run before Fastify is ready',
  );

  // Allow deferred setTimeout(0) reconcile to complete after boot.
  await new Promise((r) => setTimeout(r, 40));
  await notifyHandle!.router.waitForLifecycle();
  assert.equal(attentionCalls, 1);
  assert.equal(pushes.length, 1);
});

test('security & concurrency regression guards: logger redaction, endpoint takeover, payload scrubbing, Hub->Node in-flight abort, Feishu code!=0, ack decoupling, session.discovered, Matter validation, dual thread.top, CLI choices', async (t) => {
  const {
    APPROVAL_DESCRIPTION_MAX_CHARS,
    DEFAULT_WEB_PUSH_TIMEOUT_MS,
    assertLarkApiSuccess,
    buildApprovalCard,
    createSanitizedLarkLogger,
  } = await import('../src/index.ts');
  const { registerCli } = await import('../src/cli.ts');
  const { createThreadPresenceSlot } = await import('../src/web/presence-slot.ts');
  const { Command } = await import('commander');

  // 1) Sanitized Feishu SDK logger never leaks app_secret, AxiosError config.data, or Bearer tokens.
  const capturedLogs: Array<{ level: string; msg: string; fields?: Record<string, unknown> }> = [];
  const sdkLogger = createSanitizedLarkLogger(
    (level, msg, fields) => capturedLogs.push({ level, msg, fields }),
    ['MY_TOP_SECRET_APP_SECRET_98765'],
  );
  sdkLogger.error('request failed with MY_TOP_SECRET_APP_SECRET_98765', {
    message: 'Request failed with Bearer secret_token_abcdef123456',
    config: { data: JSON.stringify({ app_secret: 'MY_TOP_SECRET_APP_SECRET_98765' }) },
    response: { status: 400, data: { code: 99991663, msg: 'invalid app_secret' } },
  });
  const serializedLogs = JSON.stringify(capturedLogs);
  assert.ok(!serializedLogs.includes('MY_TOP_SECRET_APP_SECRET_98765'));
  assert.ok(!serializedLogs.includes('secret_token_abcdef123456'));
  assert.equal(capturedLogs[0]!.fields?.httpStatus, 400);
  assert.equal(capturedLogs[0]!.fields?.errorCode, 99991663);

  // 2) Feishu API business code !== 0 & missing message_id throw sanitized PierError.
  assert.throws(
    () => assertLarkApiSuccess('im.v1.message.create', { code: 99991663, msg: 'bad token' }, true),
    /code=99991663/,
  );
  assert.throws(
    () => assertLarkApiSuccess('im.v1.message.create', { code: 0, data: {} }, true),
    /未返回有效消息 ID/,
  );
  assert.deepEqual(
    assertLarkApiSuccess(
      'im.v1.message.create',
      { code: 0, data: { message_id: 'om_ok_1' } },
      true,
    ),
    { messageId: 'om_ok_1' },
  );

  // 3) Truncated approval description disables one-click Accept & scrubs secrets.
  const longDesc =
    'Bearer super_secret_token_999999 sk-live1234567890abcdef ' +
    'x'.repeat(APPROVAL_DESCRIPTION_MAX_CHARS + 50);
  const renderedLong = buildApprovalCard({
    actionId: 'act-long',
    sessionTitle: 'Deploy with ghp_1234567890abcdefghij123456',
    approval: {
      sessionId: 's-long-ap',
      key: 'k-long',
      title: 'Run script',
      description: longDesc,
      choices: ['accept', 'decline'],
    },
  });
  assert.equal(renderedLong.acceptSuppressedForTruncatedDescription, true);
  assert.deepEqual(renderedLong.allowedChoices, ['decline']);
  const renderedLongJson = JSON.stringify(renderedLong.card);
  assert.ok(!renderedLongJson.includes('super_secret_token_999999'));
  assert.ok(!renderedLongJson.includes('sk-live1234567890abcdef'));
  assert.ok(!renderedLongJson.includes('ghp_1234567890abcdefghij123456'));
  assert.ok(!renderedLongJson.includes('"content":"批准"'));

  // 4) CLI --channel rejects typos instead of silently falling back to 'all'.
  const program = new Command();
  program.exitOverride();
  registerCli({
    program,
    client: () => ({}),
    config: Object.freeze({ port: 4477, state: tmpdir(), baseUrl: 'http://127.0.0.1:4477' }),
    output: () => {},
    pluginDataDir: (id: string) => join(tmpdir(), 'plugin-data', id),
    env: {},
    options: Object.freeze({}),
  });
  for (const cmd of program.commands) {
    cmd.exitOverride();
    for (const sub of cmd.commands) sub.exitOverride();
  }
  await assert.rejects(
    () => program.parseAsync(['node', 'pier', 'notify', 'test', '--channel', 'feishuu']),
    /Allowed choices are all, web-push, feishu/,
  );

  // 5) Full harness checks: same-browser endpoint takeover, Web Push payload scrubbing + timeout,
  //    session.discovered, Hub->Node in-flight abort, Feishu code!=0 failure, ack failure decoupling,
  //    Matter defaultTarget validation, and subject role refresh.
  let holdSessionDetailGate: (() => void) | undefined;
  let sessionDetailGate: Promise<void> | undefined;
  const h = await createHarness({
    feishuAppId: 'cli_guard_app',
    feishuAppSecret: 'sec_guard_secret',
    async requestAsHandler(_subject, input) {
      if (input.method === 'GET' && input.url.startsWith('/api/sessions/')) {
        if (sessionDetailGate) await sessionDetailGate;
        const sid = decodeURIComponent(input.url.slice('/api/sessions/'.length).split('?')[0]!);
        const detail = h.detailsBySession.get(sid);
        if (!detail) throw new PierError('not_found', 'Not found', 404);
        return detail;
      }
      if (input.method === 'POST' && input.url.endsWith('/approvals/inspect')) {
        const sid = decodeURIComponent(
          input.url.slice('/api/sessions/'.length, -'/approvals/inspect'.length),
        );
        return h.approvalsBySession.get(sid) ?? [];
      }
      if (input.method === 'POST' && input.url === '/api/workspace/sessions') {
        return { nativeId: 'n-ack', sessionId: 'codex.src.ack-session-1' };
      }
      if (input.method === 'POST' && input.url.endsWith('/messages')) {
        return { nativeId: 'n-msg', sessionId: 'codex.src.ack-session-1' };
      }
      return { ok: true };
    },
  });
  t.after(() => h.cleanup());

  // Same browser endpoint switch: User A -> User B atomically deactivates User A's subscription.
  const sharedEndpoint = 'https://fcm.googleapis.com/fcm/send/shared-browser-endpoint-1';
  const keys = {
    p256dh:
      'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
    auth: 'tBHItJI5svbpez7KI4CCXg',
  };
  await h.app.inject({
    method: 'POST',
    url: '/api/notify/subscriptions',
    headers: { 'x-test-principal': 'user-a', 'x-test-role': 'user' },
    payload: { endpoint: sharedEndpoint, keys },
  });
  await h.app.inject({
    method: 'POST',
    url: '/api/notify/subscriptions',
    headers: { 'x-test-principal': 'user-b', 'x-test-role': 'user' },
    payload: { endpoint: sharedEndpoint, keys },
  });
  const subsA = (
    await h.app.inject({
      method: 'GET',
      url: '/api/notify/subscriptions',
      headers: { 'x-test-principal': 'user-a', 'x-test-role': 'user' },
    })
  ).json<{ subscriptions: Array<{ active: boolean }> }>().subscriptions;
  const subsB = (
    await h.app.inject({
      method: 'GET',
      url: '/api/notify/subscriptions',
      headers: { 'x-test-principal': 'user-b', 'x-test-role': 'user' },
    })
  ).json<{ subscriptions: Array<{ active: boolean }> }>().subscriptions;
  assert.equal(
    subsA[0]!.active,
    false,
    'old account subscription on shared endpoint must be deactivated',
  );
  assert.equal(subsB[0]!.active, true);

  // Web Push payload must NEVER leak raw session.title (e.g. first prompt with secret) & must pass timeoutMs.
  const secretDetail = makeDetail('s-disc-ap', 'waiting-approval');
  secretDetail.session.title = 'Please rotate DB_PASSWORD=ultra_secret_password_999';
  secretDetail.session.device = { id: 'dev-mbp', name: 'MacBook-Pro', online: true };
  h.detailsBySession.set('s-disc-ap', secretDetail);
  h.approvalsBySession.set('s-disc-ap', [
    {
      key: 'ap-disc-1',
      title: 'Approve',
      description: 'Safe desc',
      choices: ['accept', 'decline'],
    },
  ]);

  // Also verify session.discovered checks pending approval (and does NOT backfill idle completed turns).
  h.detailsBySession.set(
    's-disc-idle',
    makeDetail('s-disc-idle', 'idle', {
      turns: [{ id: 't-old', status: 'completed', durationMs: 500_000 }],
    }),
  );
  await h.emitBatch([
    {
      type: 'session.discovered',
      sessionId: 's-disc-ap',
      source: 'snapshot',
      activity: { state: 'waiting-approval' },
    },
    {
      type: 'session.discovered',
      sessionId: 's-disc-idle',
      source: 'snapshot',
      activity: { state: 'idle' },
    },
  ]);
  // Only User B (who owns the active endpoint) gets the approval push; idle discovered session never pushes.
  assert.equal(h.sentWebPushes.length, 1);
  assert.equal(h.sentWebPushes[0]!.timeoutMs, DEFAULT_WEB_PUSH_TIMEOUT_MS);
  assert.ok(!h.sentWebPushes[0]!.payload.includes('ultra_secret_password_999'));
  assert.ok(h.sentWebPushes[0]!.payload.includes('[MacBook-Pro]'));
  assert.equal(JSON.parse(h.sentWebPushes[0]!.payload).sessionId, 's-disc-ap');

  // Bind Feishu for user-b and verify Matter defaultTarget validation + subject role refresh.
  const pairB = await h.app.inject({
    method: 'POST',
    url: '/api/notify/feishu/pair-code',
    headers: { 'x-test-principal': 'user-b', 'x-test-role': 'user' },
  });
  const tr = h.transports[0]!;
  await tr.handlers!.onInboundMessage({
    app_id: 'cli_guard_app',
    tenant_key: 't-guard',
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_user_b' } },
    message: {
      message_id: 'om_pair_b',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: pairB.json<{ code: string }>().code }),
    },
  });

  // External principal with role='admin' is normalized to role='user' in background storage (Plan A).
  await h.app.inject({
    method: 'GET',
    url: '/api/notify/status',
    headers: { 'x-test-principal': 'user-b', 'x-test-role': 'admin' },
  });
  assert.equal(
    h.handle.store.getFeishuBinding(notifyPrincipalKey({ id: 'user-b', role: 'user' }))?.subject
      .role,
    'user',
  );
  assert.equal(
    h.handle.store.getPrincipalSubject(notifyPrincipalKey({ id: 'user-b', role: 'user' }))?.role,
    'user',
  );

  // Default matter target without supervisorSessionId and without agent/cwd MUST fail 400.
  const badMatterTarget = await h.app.inject({
    method: 'PATCH',
    url: '/api/notify/feishu/binding',
    headers: { 'x-test-principal': 'user-b', 'x-test-role': 'user' },
    payload: {
      defaultTarget: { mode: 'matter', matterId: 'matter-uuid-1' },
    },
  });
  assert.equal(badMatterTarget.statusCode, 400);

  // Valid default matter target with agent + cwd succeeds.
  const okMatterTarget = await h.app.inject({
    method: 'PATCH',
    url: '/api/notify/feishu/binding',
    headers: { 'x-test-principal': 'user-b', 'x-test-role': 'user' },
    payload: {
      defaultTarget: { mode: 'matter', matterId: 'matter-uuid-1', agent: 'codex', cwd: '/repo' },
    },
  });
  assert.equal(okMatterTarget.statusCode, 200);

  // Set session target and simulate Feishu replyText failure during DM dispatch -> thread mapping MUST persist and no "派单失败" error sent.
  await h.app.inject({
    method: 'PATCH',
    url: '/api/notify/feishu/binding',
    headers: { 'x-test-principal': 'user-b', 'x-test-role': 'user' },
    payload: {
      defaultTarget: {
        mode: 'session',
        deviceId: 'dev-1',
        agent: 'codex',
        cwd: '/repo',
      },
    },
  });
  const origReplyText = tr.replyText.bind(tr);
  const attemptedReplies: string[] = [];
  tr.replyText = async (_messageId: string, text: string) => {
    attemptedReplies.push(text);
    throw new PierError(
      'feishu_api_error',
      '飞书接口 im.v1.message.reply 返回错误（code=99991400）',
      502,
    );
  };
  await tr.handlers!.onInboundMessage({
    app_id: 'cli_guard_app',
    tenant_key: 't-guard',
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_user_b' } },
    message: {
      message_id: 'om_dm_ack_fail',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: 'Create session even if ack fails' }),
    },
  });
  assert.equal(
    h.handle.store.resolveFeishuThread({ rootId: 'om_dm_ack_fail' })?.sessionId,
    'codex.src.ack-session-1',
    'thread mapping must be persisted BEFORE Feishu ack',
  );
  assert.equal(
    attemptedReplies.some((txt) => txt.includes('派单失败')),
    false,
    'ack failure must NEVER reply 派单失败 after native creation succeeded',
  );
  tr.replyText = origReplyText;

  // Feishu sendCard business error (code !== 0) -> delivery recorded as failed, NOT sent.
  const origSendCard = tr.sendCard.bind(tr);
  tr.sendCard = async () => {
    throw new PierError(
      'feishu_api_error',
      '飞书接口 im.v1.message.create 返回错误（code=230001）',
      502,
    );
  };
  h.detailsBySession.set('s-fs-err', makeDetail('s-fs-err', 'waiting-approval'));
  h.approvalsBySession.set('s-fs-err', [
    { key: 'ap-fs-err', title: 'Approve', description: 'desc', choices: ['accept'] },
  ]);
  await h.emitBatch([{ type: 'approval.requested', sessionId: 's-fs-err', source: 'native' }]);
  assert.equal(
    h.handle.store.deliveryStats(notifyPrincipalKey({ id: 'user-b', role: 'user' })).failed,
    1,
  );
  tr.sendCard = origSendCard;

  // Hub -> Node transition while a batch is in-flight aborts outbound Feishu send and never recreates transport.
  h.detailsBySession.set('s-inflight', makeDetail('s-inflight', 'waiting-approval'));
  h.approvalsBySession.set('s-inflight', [
    { key: 'ap-inflight', title: 'Approve', description: 'desc', choices: ['accept'] },
  ]);
  sessionDetailGate = new Promise<void>((resolve) => {
    holdSessionDetailGate = resolve;
  });
  const cardsBefore = tr.sentCards.length;
  const inFlightBatch = h.emitBatch([
    { type: 'approval.requested', sessionId: 's-inflight', source: 'native' },
  ]);
  // Yield so batch enters fetchSessionDetail and awaits gate.
  await new Promise((r) => setTimeout(r, 15));
  const roleSwitchPromise = h.setWorkspaceRole('node');
  holdSessionDetailGate!();
  sessionDetailGate = undefined;
  await Promise.all([inFlightBatch, roleSwitchPromise]);
  assert.equal(
    tr.sentCards.length,
    cardsBefore,
    'in-flight batch must NOT send Feishu after Hub -> Node switch',
  );
  assert.equal(h.transports.length, 1, 'Node switch must NEVER recreate Feishu transport');

  // 6) Dual thread.top mounts sharing the same tabId use distinct instance keys so side blur does not clear main presence.
  const presenceHost = {
    async request<T>(path: string, init?: RequestInit): Promise<T> {
      const res = await h.app.inject({
        method: (init?.method as 'POST') ?? 'POST',
        url: path,
        headers: {
          'x-test-principal': 'user-b',
          'x-test-role': 'user',
          'content-type': 'application/json',
        },
        payload: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return res.json<T>();
    },
  };
  const fakeEnv = {
    isDocumentVisible: () => true,
    hasDocumentFocus: () => true,
    addListener: () => () => {},
    setInterval: () => setInterval(() => {}, 60_000).unref(),
    clearInterval: (handle: unknown) => clearInterval(handle as ReturnType<typeof setInterval>),
  };
  const mountPresence = createThreadPresenceSlot(presenceHost, 'shared-browser-tab', fakeEnv);
  const mainSlot = mountPresence(null, {
    session: makeDetail('s-main', 'idle').session,
    isActive: true,
  });
  const sideSlot = mountPresence(null, {
    session: makeDetail('s-side', 'idle').session,
    isActive: true,
  });
  await new Promise((r) => setTimeout(r, 20));
  const userBKey = notifyPrincipalKey({ id: 'user-b', role: 'user' });
  assert.notEqual(mainSlot.instanceKey, sideSlot.instanceKey);
  assert.equal(h.handle.presence.isViewing(userBKey, 's-main'), true);
  assert.equal(h.handle.presence.isViewing(userBKey, 's-side'), true);

  // Deactivating / disposing side thread must NOT clear main thread's presence.
  sideSlot.update({ session: makeDetail('s-side', 'idle').session, isActive: false });
  sideSlot.dispose();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.handle.presence.isViewing(userBKey, 's-side'), false);
  assert.equal(h.handle.presence.isViewing(userBKey, 's-main'), true);
  mainSlot.dispose();
});

test('Plan A hardening: zero unhandledRejection, SSO admin background narrowing, all-4-card secret scrubbing, appId-scoped binding & SDK LoggerProxy arrays', async (t) => {
  const {
    buildApprovalCard,
    buildEscalationCard,
    buildLongTurnCard,
    buildQuestionCard,
    createSanitizedLarkLogger,
    normalizeBackgroundSubject,
  } = await import('../src/index.ts');

  // 1) trackInFlight must NEVER emit an unhandledRejection when batch commit/processing throws.
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => {
    process.off('unhandledRejection', onUnhandled);
  });

  const errHarness = await createHarness();
  t.after(() => errHarness.cleanup());
  const origCommit = errHarness.handle.store.commitBatchCursorAndMarks.bind(
    errHarness.handle.store,
  );
  errHarness.handle.store.commitBatchCursorAndMarks = () => {
    throw new Error('simulated sqlite write failure');
  };
  await assert.rejects(
    () =>
      errHarness.handle.router.handleBatch({
        epoch: 'ep-err',
        cursor: 1,
        reset: false,
        events: [],
      }),
    /simulated sqlite write failure/,
  );
  // Restore commit and flush microtasks/timers to verify no dangling unhandledRejection fired.
  errHarness.handle.store.commitBatchCursorAndMarks = origCommit;
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(unhandled.length, 0, 'handleBatch error must not trigger unhandledRejection');

  // 2) normalizeBackgroundSubject & end-to-end SSO admin narrowing vs standalone local admin.
  assert.deepEqual(normalizeBackgroundSubject({ id: 'admin', role: 'admin' }), {
    id: 'admin',
    role: 'admin',
  });
  assert.deepEqual(
    normalizeBackgroundSubject({ id: 'admin', role: 'admin', metadata: { provider: 'oidc' } }),
    { id: 'admin', role: 'user', metadata: { provider: 'oidc' } },
  );
  assert.deepEqual(normalizeBackgroundSubject({ id: 'sso-admin', role: 'admin' }), {
    id: 'sso-admin',
    role: 'user',
  });

  const observedSubjects: Array<{ principalId: string; role: string; url: string }> = [];
  const h = await createHarness({
    async requestAsHandler(subject, input) {
      observedSubjects.push({ principalId: subject.id, role: subject.role, url: input.url });
      if (input.method === 'GET' && input.url.startsWith('/api/sessions/')) {
        const sid = decodeURIComponent(input.url.slice('/api/sessions/'.length).split('?')[0]!);
        const detail = h.detailsBySession.get(sid);
        if (!detail) throw new PierError('not_found', 'Not found', 404);
        return detail;
      }
      if (input.method === 'POST' && input.url.endsWith('/approvals/inspect')) {
        const sid = decodeURIComponent(
          input.url.slice('/api/sessions/'.length, -'/approvals/inspect'.length),
        );
        return h.approvalsBySession.get(sid) ?? [];
      }
      if (input.method === 'POST' && input.url.endsWith('/approvals/decision')) {
        return { ok: true };
      }
      if (input.method === 'POST' && input.url.endsWith('/messages')) {
        return { nativeId: 'n-sso', sessionId: 's-sso-ap' };
      }
      return { ok: true };
    },
  });
  t.after(() => h.cleanup());

  // Online HTTP admin route STILL permits external SSO admin to configure workspace Feishu app!
  const cfgV1 = await h.app.inject({
    method: 'PATCH',
    url: '/api/notify/feishu/binding',
    headers: { 'x-test-principal': 'sso-admin', 'x-test-role': 'admin' },
    payload: { appId: 'cli_app_v1', appSecret: 'sec_v1', domain: 'feishu' },
  });
  assert.equal(cfgV1.statusCode, 200);
  assert.equal(h.transports.length, 1);

  // Pair both standalone local 'admin' and external 'sso-admin' (role: 'admin').
  const pairSso = await h.app.inject({
    method: 'POST',
    url: '/api/notify/feishu/pair-code',
    headers: { 'x-test-principal': 'sso-admin', 'x-test-role': 'admin' },
  });
  const pairLocal = await h.app.inject({
    method: 'POST',
    url: '/api/notify/feishu/pair-code',
    headers: { 'x-test-principal': 'admin', 'x-test-role': 'admin' },
  });
  const trV1 = h.transports[0]!;
  await trV1.handlers!.onInboundMessage({
    app_id: 'cli_app_v1',
    tenant_key: 't-1',
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_sso_admin' } },
    message: {
      message_id: 'om_pair_sso',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: pairSso.json<{ code: string }>().code }),
    },
  });
  await trV1.handlers!.onInboundMessage({
    app_id: 'cli_app_v1',
    tenant_key: 't-1',
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_local_admin' } },
    message: {
      message_id: 'om_pair_local',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: pairLocal.json<{ code: string }>().code }),
    },
  });

  // Persisted background subjects: sso-admin narrowed to 'user', standalone local admin remains 'admin'.
  assert.equal(
    h.handle.store.getPrincipalSubject(notifyPrincipalKey({ id: 'sso-admin', role: 'user' }))?.role,
    'user',
  );
  assert.equal(
    h.handle.store.getFeishuBinding(notifyPrincipalKey({ id: 'sso-admin', role: 'user' }))?.subject
      .role,
    'user',
  );
  assert.equal(
    h.handle.store.getPrincipalSubject(notifyPrincipalKey({ id: 'admin', role: 'admin' }))?.role,
    'admin',
  );
  assert.equal(
    h.handle.store.getFeishuBinding(notifyPrincipalKey({ id: 'admin', role: 'admin' }))?.subject
      .role,
    'admin',
  );

  // Trigger approval event + click Feishu card + thread reply for sso-admin -> every requestAs uses role='user',
  // while standalone local admin's background requestAs uses role='admin'.
  h.detailsBySession.set('s-sso-ap', makeDetail('s-sso-ap', 'waiting-approval'));
  h.approvalsBySession.set('s-sso-ap', [
    {
      key: 'k-sso-1',
      title: 'Run check',
      description: 'Check status',
      choices: ['accept', 'decline'],
    },
  ]);
  await h.emitBatch([{ type: 'approval.requested', sessionId: 's-sso-ap', source: 'native' }]);

  const ssoCard = trV1.sentCards.find((c) => c.openId === 'ou_sso_admin')!;
  assert.ok(ssoCard);
  const acceptVal = (
    ssoCard.card.elements as Array<{
      tag: string;
      actions?: Array<{ value?: { actionId?: string; optionIndex?: number } }>;
    }>
  ).find((e) => e.tag === 'action')!.actions![0]!.value!;
  await trV1.handlers!.onCardAction({
    header: { app_id: 'cli_app_v1', tenant_key: 't-1' },
    context: { open_message_id: ssoCard.messageId },
    operator: { open_id: 'ou_sso_admin' },
    action: { value: acceptVal },
  });
  await h.handle.feishu.flushPendingActions();

  await trV1.handlers!.onInboundMessage({
    app_id: 'cli_app_v1',
    tenant_key: 't-1',
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_sso_admin' } },
    message: {
      message_id: 'om_sso_reply',
      root_id: ssoCard.messageId,
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: 'Continue please' }),
    },
  });

  const ssoCalls = observedSubjects.filter((c) => c.principalId === 'sso-admin');
  const localCalls = observedSubjects.filter((c) => c.principalId === 'admin');
  assert.ok(ssoCalls.length >= 4);
  assert.ok(
    ssoCalls.every((c) => c.role === 'user'),
    'all sso-admin background calls must use role=user',
  );
  assert.ok(localCalls.length >= 2);
  assert.ok(
    localCalls.every((c) => c.role === 'admin'),
    'standalone local admin retains role=admin',
  );

  // 3) All 4 Feishu card types scrub synthetic credentials while keeping raw callback option values intact.
  const secretBearer = 'Bearer secret_bearer_token_987654321';
  const secretSk = 'sk-secretkey1234567890abcdef';
  const secretGhp = 'ghp_1234567890abcdefghij1234567890';
  const approvalCard = buildApprovalCard({
    actionId: 'a1',
    sessionTitle: `Approval ${secretBearer}`,
    approval: {
      sessionId: 's1',
      key: 'k1',
      title: `Title ${secretSk}`,
      description: `Run with ${secretGhp}`,
      choices: ['accept', 'decline'],
    },
  }).card;
  const simpleQuestionCard = buildQuestionCard({
    actionId: 'q1',
    sessionTitle: `Question ${secretBearer}`,
    question: {
      sessionId: 's2',
      pending: {
        key: 'qk1',
        turnId: 't1',
        blocking: true,
        skip: 'none',
        questions: [
          {
            id: 'env',
            title: `Use ${secretSk}?`,
            allowCustom: false,
            options: [{ label: `Option ${secretGhp}`, value: 'opt_raw_val' }],
          },
        ],
      },
    },
  });
  const formQuestionCard = buildQuestionCard({
    actionId: 'q2',
    sessionTitle: `Form ${secretBearer}`,
    question: {
      sessionId: 's2b',
      pending: {
        key: 'qk2',
        turnId: 't2',
        blocking: true,
        skip: 'none',
        questions: [
          {
            id: 'env',
            title: `Select ${secretSk}`,
            allowCustom: true,
            options: [{ label: `Label ${secretGhp}`, value: 'raw_server_option_value' }],
          },
        ],
      },
    },
  });
  const escalationCard = buildEscalationCard({
    actionId: 'e1',
    escalation: {
      matterId: 'm1',
      matterTitle: `Matter ${secretBearer}`,
      delegationId: 'd1',
      supervisorSessionId: 'sup1',
      childSessionId: 'child1',
      escalationRevision: 1,
      goal: `Goal ${secretSk}`,
      reason: `Reason ${secretGhp}`,
      options: [`Approve ${secretBearer}`, 'Reject'],
    },
  });
  const longTurnCard = buildLongTurnCard({
    sessionTitle: `Long turn ${secretBearer} ${secretSk} ${secretGhp}`,
    longTurn: { sessionId: 's4', turnId: 't4', status: 'completed', durationMs: 180_000 },
  });

  for (const [label, card] of [
    ['approval', approvalCard],
    ['simpleQuestion', simpleQuestionCard],
    ['formQuestion', formQuestionCard],
    ['escalation', escalationCard],
    ['longTurn', longTurnCard],
  ] as const) {
    const json = JSON.stringify(card);
    assert.ok(!json.includes('secret_bearer_token_987654321'), `${label} card leaked Bearer token`);
    assert.ok(!json.includes(secretSk), `${label} card leaked sk- token`);
    assert.ok(!json.includes(secretGhp), `${label} card leaked ghp_ token`);
  }
  // Form select_static sends opaque index tokens instead of raw option values (restored server-side on submit).
  assert.ok(JSON.stringify(formQuestionCard).includes('"value":"opt:0"'));
  assert.equal(JSON.stringify(formQuestionCard).includes('raw_server_option_value'), false);

  // 4a) Rotating appSecret on the SAME appId preserves binding; switching to a DIFFERENT appId invalidates binding.
  const rotateSameApp = await h.app.inject({
    method: 'PATCH',
    url: '/api/notify/feishu/binding',
    headers: { 'x-test-principal': 'admin', 'x-test-role': 'admin' },
    payload: { appId: 'cli_app_v1', appSecret: 'sec_v1_rotated' },
  });
  assert.equal(rotateSameApp.statusCode, 200);
  assert.equal(rotateSameApp.json<{ binding: { bound: boolean } }>().binding.bound, true);
  assert.equal(
    h.handle.feishu.isConfiguredFor(notifyPrincipalKey({ id: 'admin', role: 'admin' })),
    true,
  );
  const testSameApp = await h.app.inject({
    method: 'POST',
    url: '/api/notify/test',
    headers: { 'x-test-principal': 'admin', 'x-test-role': 'admin' },
    payload: { channel: 'feishu' },
  });
  assert.equal(
    testSameApp.json<{ results: { feishu: { delivered: boolean } } }>().results.feishu.delivered,
    true,
  );

  // Switch to a DIFFERENT appId -> old binding must be treated as unbound + rebindRequired!
  const switchApp = await h.app.inject({
    method: 'PATCH',
    url: '/api/notify/feishu/binding',
    headers: { 'x-test-principal': 'admin', 'x-test-role': 'admin' },
    payload: { appId: 'cli_app_v2', appSecret: 'sec_v2' },
  });
  assert.equal(switchApp.statusCode, 200);
  const switchBody = switchApp.json<{ binding: { bound: boolean; rebindRequired?: boolean } }>();
  assert.equal(switchBody.binding.bound, false);
  assert.equal(switchBody.binding.rebindRequired, true);
  assert.equal(
    h.handle.feishu.isConfiguredFor(notifyPrincipalKey({ id: 'admin', role: 'admin' })),
    false,
  );

  const statusAfterSwitch = (
    await h.app.inject({
      method: 'GET',
      url: '/api/notify/status',
      headers: { 'x-test-principal': 'admin', 'x-test-role': 'admin' },
    })
  ).json<{ feishu: { binding: { bound: boolean; rebindRequired?: boolean } } }>();
  assert.equal(statusAfterSwitch.feishu.binding.bound, false);
  assert.equal(statusAfterSwitch.feishu.binding.rebindRequired, true);

  const testAfterSwitch = await h.app.inject({
    method: 'POST',
    url: '/api/notify/test',
    headers: { 'x-test-principal': 'admin', 'x-test-role': 'admin' },
    payload: { channel: 'feishu' },
  });
  const testAfterSwitchFeishu = testAfterSwitch.json<{
    results: { feishu: { delivered: boolean; error?: string } };
  }>().results.feishu;
  assert.equal(testAfterSwitchFeishu.delivered, false);
  assert.match(testAfterSwitchFeishu.error ?? '', /重新生成配对码/);

  // 4b) createSanitizedLarkLogger handles real @larksuiteoapi/node-sdk LoggerProxy nested array envelopes.
  const sdkLogs: Array<{ level: string; msg: string; fields?: Record<string, unknown> }> = [];
  const logger = createSanitizedLarkLogger(
    (level, msg, fields) => sdkLogs.push({ level, msg, fields }),
    ['REAL_APP_SECRET_DO_NOT_LOG'],
  );
  // Mirrors `LoggerProxy.error(...msg) -> this.logger.error(msg)` wrapping `formatErrors(axiosErr)`.
  logger.error([
    [
      {
        message: 'Request failed with status code 400',
        config: {
          method: 'post',
          url: 'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=open_id',
          data: JSON.stringify({
            app_secret: 'REAL_APP_SECRET_DO_NOT_LOG',
            content: 'PRIVATE_CONVERSATION_BODY',
          }),
        },
        response: {
          status: 400,
          data: { code: 99991663, msg: 'invalid app_secret REAL_APP_SECRET_DO_NOT_LOG' },
        },
      },
      { code: 99991663, msg: 'invalid app_secret REAL_APP_SECRET_DO_NOT_LOG' },
    ],
  ]);
  const serialized = JSON.stringify(sdkLogs);
  assert.ok(!serialized.includes('REAL_APP_SECRET_DO_NOT_LOG'));
  assert.ok(!serialized.includes('PRIVATE_CONVERSATION_BODY'));
  assert.ok(!serialized.includes('receive_id_type'));
  assert.equal(sdkLogs[0]!.fields?.operation, 'POST /open-apis/im/v1/messages');
  assert.equal(sdkLogs[0]!.fields?.httpStatus, 400);
  assert.equal(sdkLogs[0]!.fields?.errorCode, 99991663);

  // 5) Prefixed env passwords (DB_PASSWORD=...) and quoted JSON password fields are scrubbed in all 4 Feishu cards,
  // and group-chat inbound messages never trigger replies or pair code redemption.
  const sensitiveTitle = 'Fix DB_PASSWORD=pg_secret_98765 and {"password": "json_secret_54321"}';
  const secCards = [
    buildApprovalCard({
      actionId: 'sec-ap',
      sessionTitle: sensitiveTitle,
      approval: {
        sessionId: 's-sec',
        key: 'ap-1',
        title: 'Run migration',
        description: sensitiveTitle,
        choices: ['accept', 'decline'],
      },
    }).card,
    buildQuestionCard({
      actionId: 'sec-q',
      sessionTitle: sensitiveTitle,
      question: {
        sessionId: 's-sec',
        pending: {
          key: 'q-1',
          turnId: 't-1',
          blocking: true,
          skip: 'none',
          questions: [{ id: 'q1', title: sensitiveTitle, allowCustom: false, options: [] }],
        },
      },
    }),
    buildEscalationCard({
      actionId: 'sec-esc',
      escalation: {
        matterId: 'm-sec',
        matterTitle: sensitiveTitle,
        delegationId: 'del-1',
        supervisorSessionId: 'sup-sec',
        childSessionId: 'child-sec',
        escalationRevision: 1,
        goal: sensitiveTitle,
        reason: sensitiveTitle,
        options: ['Proceed'],
      },
    }),
    buildLongTurnCard({
      sessionTitle: sensitiveTitle,
      longTurn: { sessionId: 's-sec', turnId: 't-sec', status: 'completed', durationMs: 90_000 },
    }),
  ];
  for (const card of secCards) {
    const json = JSON.stringify(card);
    assert.ok(!json.includes('pg_secret_98765'), 'prefixed env password must be scrubbed');
    assert.ok(!json.includes('json_secret_54321'), 'quoted JSON password must be scrubbed');
  }

  // Group chat messages (text, image, pair code) must be ignored silently before any reply or pair redemption.
  const pairRes = await h.app.inject({
    method: 'POST',
    url: '/api/notify/feishu/pair-code',
    headers: { 'x-test-principal': 'admin', 'x-test-role': 'admin' },
  });
  const groupCode = pairRes.json<{ code: string }>().code;
  const activeTransport = h.transports.at(-1)!;
  const repliesBefore = activeTransport.repliedTexts.length;
  await h.handle.feishu.handleInboundMessage({
    app_id: 'cli_app_v2',
    tenant_key: 'tenant-1',
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_group_stranger' } },
    message: {
      message_id: 'om_group_text',
      chat_type: 'group',
      message_type: 'text',
      content: JSON.stringify({ text: 'hello everyone' }),
    },
  });
  await h.handle.feishu.handleInboundMessage({
    app_id: 'cli_app_v2',
    tenant_key: 'tenant-1',
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_group_stranger' } },
    message: {
      message_id: 'om_group_img',
      chat_type: 'group',
      message_type: 'image',
      content: '{}',
    },
  });
  await h.handle.feishu.handleInboundMessage({
    app_id: 'cli_app_v2',
    tenant_key: 'tenant-1',
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_group_stranger' } },
    message: {
      message_id: 'om_group_pair',
      chat_type: 'group',
      message_type: 'text',
      content: JSON.stringify({ text: groupCode }),
    },
  });
  assert.equal(
    activeTransport.repliedTexts.length,
    repliesBefore,
    'group chat must never receive replies',
  );
  assert.equal(
    h.handle.feishu.isConfiguredFor(notifyPrincipalKey({ id: 'admin', role: 'admin' })),
    false,
    'pair code sent in group chat must NOT redeem binding',
  );

  // Regression: external user with id='admin' & role='user' MUST be strictly isolated from standalone local admin.
  const extAdminPair = await h.app.inject({
    method: 'POST',
    url: '/api/notify/feishu/pair-code',
    headers: { 'x-test-principal': 'admin', 'x-test-role': 'user' },
  });
  assert.equal(extAdminPair.statusCode, 200);
  await h.handle.feishu.handleInboundMessage({
    app_id: 'cli_app_v2',
    tenant_key: 'tenant-1',
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_ext_user_admin' } },
    message: {
      message_id: 'om_ext_admin_pair',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: extAdminPair.json<{ code: string }>().code }),
    },
  });

  const localAdminPair = await h.app.inject({
    method: 'POST',
    url: '/api/notify/feishu/pair-code',
    headers: { 'x-test-principal': 'admin', 'x-test-role': 'admin' },
  });
  assert.equal(localAdminPair.statusCode, 200);
  await h.handle.feishu.handleInboundMessage({
    app_id: 'cli_app_v2',
    tenant_key: 'tenant-1',
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_local_admin_owner' } },
    message: {
      message_id: 'om_local_admin_pair',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: localAdminPair.json<{ code: string }>().code }),
    },
  });

  // Standalone local admin touching status/presence MUST NOT upgrade external user:admin binding subject to role='admin'!
  await h.app.inject({
    method: 'GET',
    url: '/api/notify/status',
    headers: { 'x-test-principal': 'admin', 'x-test-role': 'admin' },
  });
  await h.app.inject({
    method: 'POST',
    url: '/api/notify/presence',
    headers: { 'x-test-principal': 'admin', 'x-test-role': 'admin' },
    payload: { tabId: 'tab-local', sessionId: 's-1', active: true },
  });
  const extKey = notifyPrincipalKey({ id: 'admin', role: 'user' });
  const localKey = notifyPrincipalKey({ id: 'admin', role: 'admin' });
  assert.notEqual(extKey, localKey);
  assert.equal(h.handle.store.getFeishuBinding(extKey)?.subject.role, 'user');
  assert.equal(h.handle.store.getFeishuBinding(extKey)?.openId, 'ou_ext_user_admin');
  assert.equal(h.handle.store.getFeishuBinding(localKey)?.subject.role, 'admin');
  assert.equal(h.handle.store.getFeishuBinding(localKey)?.openId, 'ou_local_admin_owner');

  // External user:admin deleting its binding MUST NOT delete standalone local admin's binding!
  const extDel = await h.app.inject({
    method: 'DELETE',
    url: '/api/notify/feishu/binding',
    headers: { 'x-test-principal': 'admin', 'x-test-role': 'user' },
  });
  assert.equal(extDel.statusCode, 200);
  assert.equal(h.handle.store.getFeishuBinding(extKey), undefined);
  assert.equal(h.handle.store.getFeishuBinding(localKey)?.openId, 'ou_local_admin_owner');

  // Regression: Feishu question form sends opaque option tokens (never raw sensitive values)
  // and resolves single-select + multi-select callbacks back to original server-side option values.
  const sensitivePending = {
    key: 'qk-sensitive-form',
    turnId: 'turn-q-sec',
    blocking: true,
    skip: 'decline' as const,
    questions: [
      {
        id: 'q_single',
        title: 'Choose credential source',
        allowCustom: true,
        options: [
          { label: 'Use password=exampleOnly', value: 'password=exampleOnly' },
          { label: 'Use safe env', value: 'env_safe' },
        ],
      },
      {
        id: 'q_multi',
        title: 'Choose extra targets',
        multiple: true,
        allowCustom: false,
        options: [
          { label: 'DB_PASSWORD=topSecret99', value: 'DB_PASSWORD=topSecret99' },
          { label: 'Cache node', value: 'cache_node' },
        ],
      },
    ],
  };
  const renderedFormCard = buildQuestionCard({
    actionId: 'act-sec-form',
    sessionTitle: 'Sensitive Form',
    question: { sessionId: 's-sec-form', pending: sensitivePending },
  });
  const formCardJson = JSON.stringify(renderedFormCard);
  assert.ok(
    !formCardJson.includes('exampleOnly'),
    'form card must never leak raw single-select value',
  );
  assert.ok(
    !formCardJson.includes('topSecret99'),
    'form card must never leak raw multi-select value',
  );
  assert.ok(formCardJson.includes('"opt:0"'), 'form card must use opaque option index tokens');

  const requestCallsBefore = h.requestAsCalls.length;
  const sendSecForm = await h.handle.feishu.send({
    principalId: localKey,
    subject: { id: 'admin', role: 'admin' },
    category: 'question',
    dedupeKey: 'question:s-sec-form:qk-sensitive-form',
    sessionId: 's-sec-form',
    title: 'Sensitive Form',
    summary: 'Answer questions',
    question: { sessionId: 's-sec-form', pending: sensitivePending },
  });
  assert.equal(sendSecForm.delivered, true);
  const sentFormCard = activeTransport.sentCards.at(-1)!;
  assert.ok(!JSON.stringify(sentFormCard.card).includes('exampleOnly'));
  assert.ok(!JSON.stringify(sentFormCard.card).includes('topSecret99'));
  const secFormEl = (
    sentFormCard.card.elements as Array<{
      tag: string;
      elements?: Array<{ tag: string; value?: { actionId?: string; optionIndex?: number } }>;
    }>
  ).find((e) => e.tag === 'form')!;
  const secSubmitVal = secFormEl.elements!.find((e) => e.tag === 'button')!.value!;
  const secSubmitResp = await activeTransport.handlers!.onCardAction({
    header: { app_id: 'cli_app_v2', tenant_key: 'tenant-1' },
    context: { open_message_id: sentFormCard.messageId },
    operator: { open_id: 'ou_local_admin_owner' },
    action: { value: secSubmitVal, form_value: { q_0: 'opt:0', q_1: ['opt:0', 'opt:1'] } },
  });
  assert.ok(secSubmitResp.card);
  assert.ok(!JSON.stringify(secSubmitResp.card).includes('exampleOnly'));
  assert.ok(!JSON.stringify(secSubmitResp.card).includes('topSecret99'));
  await h.handle.feishu.flushPendingActions();
  const answerCalls = h.requestAsCalls
    .slice(requestCallsBefore)
    .filter((call) => call.input.url.endsWith('/questions/answer'));
  assert.equal(answerCalls.length, 1);
  assert.deepEqual((answerCalls[0]!.input.payload as Record<string, unknown>).answers, {
    q_single: ['password=exampleOnly'],
    q_multi: ['DB_PASSWORD=topSecret99', 'cache_node'],
  });
});

test('escalation v2 without options never backfills v1 options, and Feishu duplicate resolve reports actual settled decision', async (t) => {
  let resolveReturnValue: unknown = { delegation: { status: 'active' }, duplicate: false };
  let liveAttention: AttentionSnapshot = {
    generatedAt: new Date().toISOString(),
    total: 0,
    items: [],
    dismissals: {},
  };
  const h = await createHarness({
    feishuAppId: 'cli_esc_fix',
    feishuAppSecret: 'sec_esc_fix',
    requestAsHandler: async (_subject, input) => {
      if (input.method === 'GET' && input.url === '/api/attention') {
        return liveAttention;
      }
      if (
        input.method === 'POST' &&
        /^\/api\/matters\/delegations\/[^/]+\/resolve$/.test(input.url)
      ) {
        return resolveReturnValue;
      }
      throw new PierError('not_found', `Unexpected ${input.method} ${input.url}`, 404);
    },
  });
  t.after(() => h.cleanup());

  // Pair admin with Feishu
  const pairRes = await h.app.inject({ method: 'POST', url: '/api/notify/feishu/pair-code' });
  const tr = h.transports[0]!;
  await tr.handlers!.onInboundMessage({
    app_id: 'cli_esc_fix',
    tenant_key: 't-fix',
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_admin_fix' } },
    message: {
      message_id: 'om_pair_fix',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: pairRes.json<{ code: string }>().code }),
    },
  });

  // 1) Batch contains v1 escalation (with options) AND v2 escalation (without options),
  //    while live Attention is already at revision 2 with NO metadata.options -> MUST NOT leak v1 options!
  liveAttention = {
    generatedAt: new Date().toISOString(),
    total: 1,
    dismissals: {},
    items: [
      {
        id: 'plugin:matters:delegation:del-v2',
        source: 'matters',
        reason: 'needs-human',
        severity: 'urgent',
        title: 'Release check',
        summary: 'Revision 2 free-text review',
        sessionId: 'codex.src.child-v2',
        resourceId: 'del-v2',
        parentResourceId: 'mat-v2',
        at: new Date().toISOString(),
        dismissible: false,
        metadata: {
          matterId: 'mat-v2',
          matterTitle: 'Release Matter',
          delegationId: 'del-v2',
          supervisorSessionId: 'codex.src.sup-v2',
          childSessionId: 'codex.src.child-v2',
          status: 'needs-human',
          escalationRevision: 2,
          // Intentionally omitted `options` to guard against legacy/older attention providers too.
        },
      },
    ],
  };

  await h.emitBatch([
    {
      type: 'plugin.matters.delegation.escalated',
      source: 'plugin',
      pluginId: 'matters',
      sessionId: 'codex.src.child-v2',
      resourceId: 'del-v2',
      payload: {
        delegationId: 'del-v2',
        escalationRevision: 1,
        goal: 'Old v1 goal',
        reason: 'Old v1 reason',
        options: ['Stale Option A', 'Stale Option B'],
      },
    },
    {
      type: 'plugin.matters.delegation.escalated',
      source: 'plugin',
      pluginId: 'matters',
      sessionId: 'codex.src.child-v2',
      resourceId: 'del-v2',
      payload: {
        delegationId: 'del-v2',
        escalationRevision: 2,
        goal: 'New v2 goal',
        reason: 'Revision 2 free-text review',
      },
    },
  ]);

  assert.equal(tr.sentCards.length, 1);
  const v2CardJson = JSON.stringify(tr.sentCards[0]!.card);
  assert.ok(!v2CardJson.includes('Stale Option A'), 'v1 option A must never backfill v2 card');
  assert.ok(!v2CardJson.includes('Stale Option B'), 'v1 option B must never backfill v2 card');

  // 2) Feishu escalation card click whose /resolve returns duplicate:true settled by ANOTHER actor/option/target
  //    MUST patch the card with the ACTUAL settled decision and target instead of the un-sent clicked option!
  resolveReturnValue = {
    duplicate: true,
    delegation: {
      id: 'del-race',
      status: 'active',
      escalation: {
        resolution: 'Keep Old Path',
        resolvedTarget: 'supervisor',
        resolvedOptionIndex: 0,
        resolvedRequestId: '00000000-0000-4000-8000-000000000001',
      },
    },
  };
  const sendRace = await h.handle.feishu.send({
    principalId: notifyPrincipalKey({ id: 'admin', role: 'admin' }),
    subject: { id: 'admin', role: 'admin' },
    category: 'escalation',
    dedupeKey: 'escalation:del-race:1',
    sessionId: 'codex.src.child-race',
    title: 'Race Matter',
    summary: 'Pick path',
    escalation: {
      matterId: 'mat-race',
      delegationId: 'del-race',
      supervisorSessionId: 'codex.src.sup-race',
      childSessionId: 'codex.src.child-race',
      escalationRevision: 1,
      goal: 'Pick path',
      reason: 'Pick path',
      options: ['Keep Old Path', 'Switch New Path'],
    },
  });
  assert.equal(sendRace.delivered, true);
  const raceCard = tr.sentCards.at(-1)!;
  const raceBtnOpt1 = (
    raceCard.card.elements as Array<{
      tag: string;
      actions?: Array<{ value?: { actionId?: string; optionIndex?: number } }>;
    }>
  ).find((e) => e.tag === 'action')!.actions![1]!.value!;

  await tr.handlers!.onCardAction({
    header: { app_id: 'cli_esc_fix', tenant_key: 't-fix' },
    context: { open_message_id: raceCard.messageId },
    operator: { open_id: 'ou_admin_fix' },
    action: { value: raceBtnOpt1 },
  });
  await h.handle.feishu.flushPendingActions();

  const patchedRace = tr.patchedCards.at(-1)!;
  const patchedText = JSON.stringify(patchedRace.card);
  assert.ok(patchedText.includes('Keep Old Path'), 'card must show actual settled option');
  assert.ok(patchedText.includes('主控会话'), 'card must show actual settled target');
  assert.ok(
    !patchedText.includes('Switch New Path'),
    'card must NOT claim un-sent option was sent',
  );
});

test('additional approval added while session stays waiting-approval triggers notification via session.updated', async (t) => {
  const h = await createHarness({
    feishuAppId: 'cli_ap2',
    feishuAppSecret: 'sec_ap2',
  });
  t.after(() => h.cleanup());

  const pairRes = await h.app.inject({ method: 'POST', url: '/api/notify/feishu/pair-code' });
  const tr = h.transports[0]!;
  await tr.handlers!.onInboundMessage({
    app_id: 'cli_ap2',
    tenant_key: 't-ap2',
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_admin_ap2' } },
    message: {
      message_id: 'om_pair_ap2',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: pairRes.json<{ code: string }>().code }),
    },
  });

  // First approval arrives with session.activity -> waiting-approval
  h.detailsBySession.set('s-multi-ap', makeDetail('s-multi-ap', 'waiting-approval'));
  h.approvalsBySession.set('s-multi-ap', [
    {
      key: 'ap-first',
      title: 'Run first command',
      description: 'echo 1',
      choices: ['accept', 'decline'],
    },
  ]);
  await h.emitBatch([
    {
      type: 'session.activity',
      sessionId: 's-multi-ap',
      source: 'native',
      activity: { state: 'waiting-approval' },
    },
  ]);
  assert.equal(tr.sentCards.length, 1);
  assert.ok(JSON.stringify(tr.sentCards[0]!.card).includes('Run first command'));

  // Second approval arrives while activity stays waiting-approval -> only session.updated fires!
  h.approvalsBySession.set('s-multi-ap', [
    {
      key: 'ap-first',
      title: 'Run first command',
      description: 'echo 1',
      choices: ['accept', 'decline'],
    },
    {
      key: 'ap-second',
      title: 'Run second command',
      description: 'echo 2',
      choices: ['accept', 'decline'],
    },
  ]);
  await h.emitBatch([
    {
      type: 'session.updated',
      sessionId: 's-multi-ap',
      source: 'native',
    },
  ]);
  assert.equal(tr.sentCards.length, 2, 'second approval must be pushed without duplicating first');
  assert.ok(JSON.stringify(tr.sentCards[1]!.card).includes('Run second command'));
});
