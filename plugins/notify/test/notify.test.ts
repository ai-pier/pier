import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
  NotifyStore,
  assertLarkApiSuccess,
  buildQuestionCard,
  extractTurnFinalText,
  notifyDatabase,
  notifyPrincipalKey,
  registerNotifyServer,
  resolveUnsupportedEnvProxy,
  type FeishuCardActionEvent,
  type FeishuCardJson,
  type FeishuInboundMessageEvent,
  type FeishuReplyOptions,
  type FeishuSentMessage,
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
  sentCards: Array<{
    openId?: string;
    rootId?: string;
    options?: FeishuReplyOptions;
    card: FeishuCardJson;
    messageId: string;
  }> = [];
  patchedCards: Array<{ messageId: string; card: FeishuCardJson }> = [];
  repliedTexts: Array<{
    messageId: string;
    text: string;
    replyId: string;
    options?: FeishuReplyOptions;
  }> = [];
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

  async sendCard(openId: string, card: FeishuCardJson): Promise<FeishuSentMessage> {
    const messageId = `om_card_${++this.seq}`;
    this.sentCards.push({ openId, card, messageId });
    return { messageId };
  }

  async replyCard(
    rootId: string,
    card: FeishuCardJson,
    options?: FeishuReplyOptions,
  ): Promise<FeishuSentMessage> {
    const messageId = `om_card_${++this.seq}`;
    this.sentCards.push({ rootId, card, messageId, options });
    return { messageId, rootId, threadId: `omt_${rootId}` };
  }

  async patchCard(messageId: string, card: FeishuCardJson): Promise<void> {
    this.patchedCards.push({ messageId, card });
  }

  async replyText(
    messageId: string,
    text: string,
    options?: FeishuReplyOptions,
  ): Promise<FeishuSentMessage> {
    const replyId = `om_reply_${++this.seq}`;
    this.repliedTexts.push({ messageId, text, replyId, options });
    return {
      messageId: replyId,
      ...(options?.replyInThread && { rootId: messageId, threadId: `omt_${messageId}` }),
    };
  }

  async sendText(openId: string, text: string): Promise<FeishuSentMessage> {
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
    events: Array<Omit<PierEvent, 'cursor' | 'observedAt' | 'agent'> & { observedAt?: string }>,
    reset = false,
  ) {
    const fullEvents: PierEvent[] = events.map((e) => ({
      ...e,
      cursor: ++eventCursor,
      agent: 'codex',
      observedAt: e.observedAt ?? new Date(opts.now ? opts.now() : Date.now()).toISOString(),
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
    setGroupingPlugin(sessionGroupingPluginId?: string) {
      workspace = { ...workspace, sessionGroupingPluginId };
    },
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

test('extractTurnFinalText selects only persisted, visible answer fragments of one turn', () => {
  const part = {
    role: 'assistant',
    turnId: 't',
    phase: 'final_answer',
    sourceMessageId: 'a',
  } as const;
  const messages: Detail['messages'] = [
    { ...part, id: '1', sourceMessageId: 'older', text: 'superseded answer' },
    { ...part, id: '2', text: '**one**' },
    { ...part, id: '3', text: 'two' },
    { ...part, id: '4', text: 'progress', phase: 'commentary' },
    { ...part, id: '5', text: '   ' },
    { ...part, id: '6', role: 'tool', text: 'tool output' },
    {
      ...part,
      id: '7',
      text: 'internal',
      presentation: { kind: 'notice', title: 'error', status: 'failed' },
    },
    { ...part, id: '8', sourceMessageId: 'live', text: 'stream', provisional: true },
    { ...part, id: '9', turnId: 'other', text: 'another turn' },
  ];
  assert.equal(extractTurnFinalText(messages, 't'), '**one**\n\ntwo');
  assert.equal(extractTurnFinalText(messages.slice(3), 't'), undefined);
  assert.equal(extractTurnFinalText(messages, 'missing'), undefined);

  // Multi-exchange turn: a wakeup after an earlier final_answer opens a new exchange;
  // prefer the last exchange's unphased reply and never fall back to an earlier exchange.
  const wakeupMessages: Detail['messages'] = [
    { id: 'u1', role: 'user', turnId: 't-wake', text: 'Run build' },
    {
      id: 'a1',
      role: 'assistant',
      turnId: 't-wake',
      phase: 'final_answer',
      text: '构建已启动',
    },
    {
      id: 'tool1',
      role: 'assistant',
      turnId: 't-wake',
      text: '',
      presentation: { kind: 'tool', name: 'bash', status: 'completed' },
    },
    { id: 'a2', role: 'assistant', turnId: 't-wake', text: '构建已完成' },
  ];
  assert.equal(extractTurnFinalText(wakeupMessages, 't-wake'), '构建已完成');
  const wakeupCommentaryOnly: Detail['messages'] = [
    ...wakeupMessages.slice(0, 3),
    { id: 'c2', role: 'assistant', turnId: 't-wake', phase: 'commentary', text: '等待中' },
  ];
  assert.equal(extractTurnFinalText(wakeupCommentaryOnly, 't-wake'), undefined);
});

function bindFeishu(store: NotifyRuntimeHandle['store'], id = 'admin', appId = 'cli') {
  const subject: PluginSubject = { id, role: id === 'admin' ? 'admin' : 'user' };
  const { code } = store.createFeishuPairCode(notifyPrincipalKey(subject), subject);
  const result = store.redeemFeishuPairCode(code, {
    appId,
    tenantKey: 'tenant',
    openId: id,
  });
  assert.ok(result.ok);
}

function feishuDM(
  transport: MockFeishuTransport,
  messageId: string,
  text: string,
  refs: Pick<
    NonNullable<FeishuInboundMessageEvent['message']>,
    'root_id' | 'parent_id' | 'thread_id'
  > = {},
) {
  return transport.handlers!.onInboundMessage({
    app_id: 'cli',
    tenant_key: 'tenant',
    sender: { sender_type: 'user', sender_id: { open_id: 'admin' } },
    message: {
      message_id: messageId,
      ...refs,
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text }),
    },
  });
}

async function checkCardReply(
  h: Awaited<ReturnType<typeof createHarness>>,
  messageId: string,
  sessionId: string,
) {
  await feishuDM(h.transports[0]!, 'reply-' + messageId, 'continue', { parent_id: messageId });
  const { input } = h.requestAsCalls.at(-1)!;
  assert.equal(input.origin, 'human');
  assert.equal(input.method, 'POST');
  assert.equal(input.url, `/api/sessions/${encodeURIComponent(sessionId)}/messages`);
}

function adminAnchorKey(sessionId: string, appId = 'cli', openId = 'admin') {
  return { principalId: 'local:admin', appId, tenantKey: 'tenant', openId, sessionId };
}

test('Feishu migrates legacy threads and preserves anchors and snapshots across restarts', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-notify-legacy-'));
  const dir = join(stateDir, 'plugins', 'notify');
  await mkdir(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, notifyDatabase));
  db.exec(`
    CREATE TABLE feishu_threads (
      message_id TEXT PRIMARY KEY, root_id TEXT, principal_id TEXT NOT NULL,
      session_id TEXT NOT NULL, category TEXT NOT NULL, created_at TEXT NOT NULL
    );
    INSERT INTO feishu_threads VALUES ('old', 'old', 'p', 's', 'approval', '2026-01-01');
  `);
  db.close();
  let store = new NotifyStore(stateDir);
  t.after(async () => {
    store.close();
    await rm(stateDir, { recursive: true, force: true });
  });
  assert.equal(store.resolveFeishuThread({ rootId: 'old' })?.sessionId, 's');
  const anchor = {
    principalId: 'p',
    appId: 'cli',
    tenantKey: 'tenant',
    openId: 'ou_1',
    sessionId: 's',
    rootMessageId: 'old',
  };
  store.upsertFeishuSessionAnchor({ ...anchor, threadId: 'omt_1' });
  store.recordFeishuThread({
    principalId: 'p',
    sessionId: 's',
    messageId: 'new',
    rootId: 'old',
    threadId: 'omt_1',
    category: 'reply',
  });
  const items = [{ index: 1, sessionId: 's', title: 'Session' }];
  store.saveFeishuSessionSnapshot('p', items);
  store.close();
  store = new NotifyStore(stateDir);
  assert.deepEqual(store.getFeishuSessionSnapshot('p'), items);
  assert.equal(store.resolveFeishuThread({ threadId: 'omt_1' })?.rootId, 'old');
  assert.equal(store.resolveFeishuThread({ rootId: 'old' })?.messageId, 'old');
  assert.equal(store.upsertFeishuSessionAnchor(anchor).threadId, 'omt_1');
  assert.equal(
    store.upsertFeishuSessionAnchor({ ...anchor, rootMessageId: 'other' }).threadId,
    undefined,
  );
});

test('concurrent Feishu notifications share one coordinator root across card types', async (t) => {
  const h = await createHarness({ feishuAppId: 'cli', feishuAppSecret: 'test' });
  t.after(() => h.cleanup());
  const { store, feishu } = h.handle;
  bindFeishu(store);
  const sessionId = 'main';
  const base = {
    principalId: 'local:admin',
    subject: { id: 'admin', role: 'admin' },
    sessionId,
    title: 'Coordinator',
    summary: '',
  } as const;
  const terminal = (turnId: string) =>
    feishu.send({
      ...base,
      category: 'turn_terminal',
      dedupeKey: turnId,
      turnTerminal: { sessionId, turnId, status: 'completed', role: 'coordinator' },
    });
  const results = await Promise.all([
    terminal('first'),
    feishu.send({
      ...base,
      category: 'approval',
      dedupeKey: 'approval',
      approval: { sessionId, key: 'k', title: 'Run', description: 'Check', choices: ['decline'] },
    }),
    terminal('last'),
  ]);
  assert.ok(results.every((result) => result.delivered));
  const cards = h.transports[0]!.sentCards;
  const root = cards[0]!.messageId;
  assert.deepEqual(
    cards.map((c) => c.openId ?? c.rootId),
    ['admin', root, root],
  );
  for (const card of cards.slice(1)) {
    assert.deepEqual(card.options, { replyInThread: true });
    const mapped = store.resolveFeishuThread({ parentId: card.messageId });
    assert.equal(mapped?.rootId, root);
    assert.equal(mapped.threadId, `omt_${root}`);
  }
  assert.equal(store.getFeishuSessionAnchor(adminAnchorKey(sessionId))?.threadId, `omt_${root}`);
});

test('Feishu quote and thread replies forward slash text verbatim and acknowledge only the root', async (t) => {
  const h = await createHarness({ feishuAppId: 'cli', feishuAppSecret: 'test' });
  t.after(() => h.cleanup());
  const { store, feishu } = h.handle;
  bindFeishu(store);
  const tr = h.transports[0]!;
  await feishu.sendTest('local:admin', { id: 'admin', role: 'admin' }, 'main');
  const root = tr.sentCards[0]!.messageId;
  const threadId = `omt_${root}`;
  await feishuDM(tr, 'quote', '/s', { root_id: root });
  assert.equal(store.getFeishuSessionAnchor(adminAnchorKey('main'))?.threadId, threadId);
  await feishuDM(tr, 'follow', '/to other continue', { thread_id: threadId });
  const posts = h.requestAsCalls.filter(({ input }) => input.method === 'POST');
  assert.deepEqual(
    posts.map(({ input }) => [input.url, (input.payload as { text: string }).text]),
    [
      ['/api/sessions/main/messages', '/s'],
      ['/api/sessions/main/messages', '/to other continue'],
    ],
  );
  assert.equal(tr.repliedTexts.length, 2);
  for (const ack of tr.repliedTexts) {
    assert.equal(ack.messageId, root);
    assert.deepEqual(ack.options, { replyInThread: true });
  }
  for (const parentId of ['quote', 'follow', ...tr.repliedTexts.map((ack) => ack.replyId)]) {
    const thread = store.resolveFeishuThread({ parentId });
    assert.equal(thread?.rootId, root);
    assert.equal(thread.threadId, threadId);
  }
});

test('Feishu replaces only stale roots and does not resend failed replies for other API errors', async (t) => {
  const h = await createHarness({ feishuAppId: 'cli', feishuAppSecret: 'test' });
  t.after(() => h.cleanup());
  const { store, feishu } = h.handle;
  bindFeishu(store);
  const tr = h.transports[0]!;
  const push = () => feishu.sendTest('local:admin', { id: 'admin', role: 'admin' }, 's');
  const anchor = () => store.getFeishuSessionAnchor(adminAnchorKey('s'))!;
  await push();
  for (const code of [230011, 230019, 230050, 230020, 230025]) {
    const previous = anchor();
    const count = tr.sentCards.length;
    let attemptedRoot: string | undefined;
    tr.replyCard = async (rootId) => {
      attemptedRoot = rootId;
      if (code === 230011) throw { response: { data: { code } } };
      if (code === 230019) throw { code };
      return assertLarkApiSuccess('im.v1.message.reply', { code }, true);
    };
    const result = await push();
    assert.equal(attemptedRoot, previous.rootMessageId);
    if (code === 230020 || code === 230025) {
      assert.equal(result.delivered, false);
      assert.equal(tr.sentCards.length, count);
      assert.deepEqual(anchor(), previous);
    } else {
      assert.equal(result.delivered, true);
      assert.equal(tr.sentCards.length, count + 1);
      assert.equal(tr.sentCards.at(-1)!.openId, 'admin');
      assert.equal(anchor().rootMessageId, tr.sentCards.at(-1)!.messageId);
      assert.equal(store.resolveFeishuThread({ rootId: anchor().rootMessageId })?.sessionId, 's');
    }
  }
});

test('Feishu escalation anchors belong to the child and never cross app IDs', async (t) => {
  const h = await createHarness();
  t.after(() => h.cleanup());
  const { store, feishu } = h.handle;
  await feishu.updateAppConfig({ appId: 'cli', appSecret: 'test' });
  bindFeishu(store);
  const subject = { id: 'admin', role: 'admin' } as const;
  const principalId = notifyPrincipalKey(subject);
  await feishu.sendTest(principalId, subject, 'main');
  await feishu.send({
    principalId,
    subject,
    sessionId: 'main',
    category: 'escalation',
    dedupeKey: 'escalation:d:1',
    title: 'Choose',
    summary: '',
    escalation: {
      matterId: 'm',
      delegationId: 'd',
      supervisorSessionId: 'main',
      childSessionId: 'child',
      escalationRevision: 1,
      goal: 'Choose',
      reason: 'Review',
      options: ['Yes', 'No'],
    },
  });
  await feishu.sendTest(principalId, subject, 'child');
  await feishu.sendTest(principalId, subject, 'main');
  const cards = h.transports[0]!.sentCards;
  assert.deepEqual(
    cards.map((c) => c.openId ?? c.rootId),
    ['admin', 'admin', cards[1]!.messageId, cards[0]!.messageId],
  );
  await checkCardReply(h, cards[1]!.messageId, 'child');
  await feishu.updateAppConfig({ appId: 'cli2', appSecret: 'test' });
  bindFeishu(store, 'admin', 'cli2');
  await feishu.sendTest(principalId, subject, 'child');
  assert.equal(h.transports[1]!.sentCards[0]!.openId, 'admin');
  assert.equal(store.getFeishuSessionAnchor(adminAnchorKey('child', 'cli')), undefined);
  assert.equal(
    store.getFeishuSessionAnchor(adminAnchorKey('child', 'cli2'))?.rootMessageId,
    h.transports[1]!.sentCards[0]!.messageId,
  );
});

test('Feishu rebind or unbind under the same app clears old anchors and snapshots to prevent cross-account delivery', async (t) => {
  const h = await createHarness({ feishuAppId: 'cli', feishuAppSecret: 'test' });
  t.after(() => h.cleanup());
  const { store, feishu } = h.handle;
  const subject: PluginSubject = { id: 'admin', role: 'admin' };
  const principalId = notifyPrincipalKey(subject);
  const pairAs = (openId: string, tenantKey = 'tenant') => {
    const { code } = store.createFeishuPairCode(principalId, subject);
    assert.ok(store.redeemFeishuPairCode(code, { appId: 'cli', tenantKey, openId }).ok);
  };
  pairAs('ou_old_account');
  await feishu.sendTest(principalId, subject, 'main');
  const oldRoot = h.transports[0]!.sentCards[0]!.messageId;
  store.saveFeishuSessionSnapshot(principalId, [{ index: 1, sessionId: 'main', title: 'Main' }]);
  assert.equal(
    store.getFeishuSessionAnchor(adminAnchorKey('main', 'cli', 'ou_old_account'))?.rootMessageId,
    oldRoot,
  );

  // Rebind same principal to a new Feishu open_id under the SAME appId:
  // must wipe old anchor & snapshot and never replyCard into ou_old_account's DM.
  pairAs('ou_new_account');
  assert.equal(
    store.getFeishuSessionAnchor(adminAnchorKey('main', 'cli', 'ou_old_account')),
    undefined,
  );
  assert.equal(store.getFeishuSessionSnapshot(principalId), undefined);
  await feishu.sendTest(principalId, subject, 'main');
  const secondCard = h.transports[0]!.sentCards[1]!;
  assert.equal(secondCard.openId, 'ou_new_account');
  assert.equal(secondCard.rootId, undefined);
  assert.equal(
    store.getFeishuSessionAnchor(adminAnchorKey('main', 'cli', 'ou_new_account'))?.rootMessageId,
    secondCard.messageId,
  );

  // Unbinding also clears anchors and snapshots.
  store.saveFeishuSessionSnapshot(principalId, [{ index: 1, sessionId: 'main', title: 'Main' }]);
  assert.equal(store.deleteFeishuBinding(principalId), true);
  assert.equal(
    store.getFeishuSessionAnchor(adminAnchorKey('main', 'cli', 'ou_new_account')),
    undefined,
  );
  assert.equal(store.getFeishuSessionSnapshot(principalId), undefined);
});

async function createCommandHarness() {
  const logs: unknown[] = [];
  let now = Date.now();
  const sessions: Session[] = [
    { ...makeDetail('s:b', 'idle').session, title: 'Build tools', cwd: '/tmp/compiler' },
    {
      ...makeDetail('s:a', 'running').session,
      customTitle: 'Build',
      updatedAt: '2026-12-17T00:00:00Z',
      device: { id: 'remote', name: 'Cloud password=hiddenKey', online: true },
    },
    { ...makeDetail('archived', 'idle').session, archived: true },
    { ...makeDetail('ephemeral', 'idle').session, ephemeral: true },
    { ...makeDetail('hidden', 'idle').session, visibility: 'hidden' },
    makeDetail('delegated', 'idle').session,
  ];
  const h = await createHarness({
    feishuAppId: 'cli',
    feishuAppSecret: 'test',
    now: () => now,
    log: (...args) => logs.push(args),
    async requestAsHandler(_subject, { url, payload }) {
      if (url === '/api/sessions') {
        return { sessions: sessions.filter((s) => s.visibility !== 'hidden'), issues: [] };
      }
      if (url === '/api/sessions?includeHidden=true') return { sessions, issues: [] };
      if (url.endsWith('/delegated/role')) return { role: 'member', delegated: true };
      if (url.endsWith('/s%3Aa/role')) return { role: 'coordinator' };
      if (url.endsWith('/s%3Ab/role')) throw new Error('Role unavailable');
      if (url.endsWith('/messages')) {
        const { text } = payload as { text: string };
        if (text.startsWith('PRIVATE_FAILURE')) throw new Error(`request failed: ${text}`);
      }
      return {};
    },
  });
  h.setGroupingPlugin('matters');
  const { store, feishu } = h.handle;
  bindFeishu(store);
  const tr = h.transports[0]!;
  const posts = () => h.requestAsCalls.filter(({ input }) => input.method === 'POST');
  const click = (action: FeishuCardActionEvent['action'], openId = 'admin') =>
    tr.handlers!.onCardAction({
      header: { app_id: 'cli', tenant_key: 'tenant' },
      context: { open_message_id: tr.sentCards.at(-1)!.messageId },
      operator: { open_id: openId },
      action,
    });
  return {
    h,
    store,
    feishu,
    tr,
    posts,
    sessions,
    click,
    logs,
    expire: () => {
      now += 30 * 60 * 1000;
    },
  };
}

type SessionButton = { value: { actionId: string; optionIndex: number } };

function pickerForm(card: FeishuCardJson) {
  const elements = card.elements as Array<{
    name: string;
    elements: Array<SessionButton & { tag: string; options: Array<{ value: string }> }>;
  }>;
  const form = elements.find((el) => el.name === 'pier_session_send_form')!;
  return {
    value: form.elements.find((el) => el.tag === 'button')!.value,
    options: form.elements.find((el) => el.tag === 'select_static')!.options,
  };
}

function disambiguationButtons(card: FeishuCardJson) {
  const elements = card.elements as Array<{ tag: string; actions: SessionButton[] }>;
  return elements.find((el) => el.tag === 'action')!.actions;
}

test('Feishu /s filters sessions and validates the picker before claiming the selected target', async (t) => {
  const { h, tr, store, feishu, posts, click } = await createCommandHarness();
  t.after(() => h.cleanup());
  const snapshot = () => store.getFeishuSessionSnapshot('local:admin')!.map((s) => s.sessionId);
  await feishuDM(tr, 'list', '/s');
  assert.deepEqual(snapshot(), ['s:a', 's:b']);
  assert.ok(h.requestAsCalls.some(({ input }) => input.url === '/api/matters/sessions/s%3Aa/role'));
  assert.ok(
    h.requestAsCalls
      .filter(({ input }) => input.url.includes('/sessions'))
      .every(({ input }) => input.origin === 'human' && input.method === 'GET'),
  );
  const { card, messageId } = tr.sentCards[0]!;
  assert.equal(store.resolveFeishuThread({ parentId: messageId }), undefined);
  assert.equal(store.getFeishuSessionAnchor(adminAnchorKey('s:a')), undefined);
  assert.match(JSON.stringify(card), /主控/);
  assert.doesNotMatch(JSON.stringify(card), /hiddenKey/);
  assert.doesNotMatch(JSON.stringify(store.getFeishuSessionSnapshot('local:admin')), /hiddenKey/);
  const { value, options } = pickerForm(card);
  assert.deepEqual(
    options.map((item) => item.value),
    ['s:0', 's:1'],
  );
  const action = () => store.getFeishuAction(value.actionId)!;
  assert.equal(action().kind, 'session_picker');
  const submit = (session_idx: string, message: string, user?: string) =>
    click({ value, form_value: { session_idx, message } }, user);
  for (const args of [
    ['s:1', '   '],
    ['s:b', 'text'],
    ['s:2', 'text'],
    ['s:0', 'text', 'other'],
  ]) {
    assert.equal((await submit(args[0], args[1], args[2])).toast?.type, 'error');
    assert.equal(action().status, 'pending');
  }
  assert.equal(posts().length, 0);
  assert.ok((await submit(options[1]!.value, 'PRIVATE_SUCCESS')).card);
  await feishu.flushPendingActions();
  assert.equal(posts().length, 1);
  const { input } = posts()[0]!;
  assert.equal(input.url, '/api/sessions/s%3Ab/messages');
  assert.equal(input.origin, 'human');
  assert.equal((input.payload as { text: string }).text, 'PRIVATE_SUCCESS');
  assert.equal(action().status, 'succeeded');
  assert.doesNotMatch(action().resultSummary!, /PRIVATE_SUCCESS/);
  assert.match(JSON.stringify(tr.patchedCards[0]!.card), /Build tools/);
  assert.equal(store.getFeishuSessionAnchor(adminAnchorKey('s:b')), undefined);
  h.setGroupingPlugin('matters');
  await feishuDM(tr, 'alias', '/sessions cLOud');
  assert.deepEqual(snapshot(), ['s:a']);
  assert.ok(h.requestAsCalls.some(({ input }) => input.url === '/api/matters/sessions/s%3Aa/role'));
});

test('Feishu numeric sends pin the last /s order and fail closed without a valid snapshot entry', async (t) => {
  const { h, tr, store, sessions, posts, expire } = await createCommandHarness();
  t.after(() => h.cleanup());
  for (const command of ['/to', '/to 1', '/1']) {
    await feishuDM(tr, randomUUID(), command);
    assert.match(tr.repliedTexts.at(-1)!.text, /\/to/);
  }
  await feishuDM(tr, 'missing', '/1 no snapshot');
  assert.match(tr.repliedTexts.at(-1)!.text, /\/s/);
  await feishuDM(tr, 'list', '/s');
  sessions[0]!.updatedAt = '2026-12-18T00:00:00Z';
  await feishuDM(tr, 'range', '/to 3 outside');
  assert.match(tr.repliedTexts.at(-1)!.text, /2|范围/);
  assert.equal(posts().length, 0);
  await feishuDM(tr, 'first', '/to 1 hello\nagain');
  await feishuDM(tr, 'second', '/1 continue');
  assert.deepEqual(
    posts().map(({ input }) => [input.url, (input.payload as { text: string }).text]),
    [
      ['/api/sessions/s%3Aa/messages', 'hello\nagain'],
      ['/api/sessions/s%3Aa/messages', 'continue'],
    ],
  );
  assert.equal(store.getFeishuSessionAnchor(adminAnchorKey('s:a'))?.rootMessageId, 'first');
  expire();
  await feishuDM(tr, 'expired', '/to 1 expired');
  assert.equal(posts().length, 2);
  assert.match(tr.repliedTexts.at(-1)!.text, /\/s/);
});

test('a failed Feishu picker delivery cannot change the numbers in the last visible list', async (t) => {
  const { h, tr, posts } = await createCommandHarness();
  t.after(() => h.cleanup());
  await feishuDM(tr, 'visible', '/s');
  tr.sendCard = async () => {
    throw new Error('delivery failed');
  };
  await feishuDM(tr, 'failed', '/s compiler');
  await feishuDM(tr, 'send', '/1 continue');
  assert.equal(posts()[0]!.input.url, '/api/sessions/s%3Aa/messages');
});

test('Feishu /to prefers exact titles, acknowledges inside active roots, preserves active roots against legacy replies, and purges pending message text', async (t) => {
  const { h, tr, store, feishu, posts, click } = await createCommandHarness();
  t.after(() => h.cleanup());
  const anchor = () => store.getFeishuSessionAnchor(adminAnchorKey('s:a'))!;
  await feishuDM(tr, 'missing', '/to absent ignore');
  assert.equal(posts().length, 0);
  await feishuDM(tr, 'root', '/to BUILD first');
  assert.equal(posts()[0]!.input.url, '/api/sessions/s%3Aa/messages');
  assert.equal(anchor().rootMessageId, 'root');
  assert.equal(anchor().threadId, 'omt_root');
  assert.equal(store.resolveFeishuThread({ threadId: 'omt_root' })?.sessionId, 's:a');
  assert.deepEqual(tr.repliedTexts.at(-1)!.options, { replyInThread: true });
  await feishuDM(tr, 'again', '/to s:a second');
  assert.equal(anchor().rootMessageId, 'root');
  const directAck = tr.repliedTexts.at(-1)!;
  assert.equal(directAck.messageId, 'root');
  assert.deepEqual(directAck.options, { replyInThread: true });
  assert.equal(store.resolveFeishuThread({ parentId: directAck.replyId })?.rootId, 'root');

  // Legacy thread mapping for the same session routes to s:a without overwriting active anchor `root`.
  store.recordFeishuThread({
    messageId: 'legacy_card',
    rootId: 'legacy_card',
    principalId: 'local:admin',
    sessionId: 's:a',
    category: 'turn_terminal',
  });
  await feishuDM(tr, 'reply-legacy', 'from legacy card', { parent_id: 'legacy_card' });
  assert.equal(anchor().rootMessageId, 'root');
  assert.equal(tr.repliedTexts.at(-1)!.messageId, 'root');
  assert.deepEqual(tr.repliedTexts.at(-1)!.options, { replyInThread: true });

  const message = 'password=syntheticCredential\n' + 'x'.repeat(210) + 'PRIVATE_TAIL';
  await feishuDM(tr, 'ambiguous', '/to buil ' + message);
  assert.equal(posts().length, 3);
  const { card, messageId } = tr.sentCards.at(-1)!;
  assert.equal(store.resolveFeishuThread({ parentId: messageId }), undefined);
  assert.doesNotMatch(JSON.stringify(card), /syntheticCredential|PRIVATE_TAIL|hiddenKey/);
  const buttons = disambiguationButtons(card);
  assert.equal(buttons.length, 2);
  const { value } = buttons[1]!;
  assert.equal((await click({ value: { ...value, optionIndex: 2 } })).toast?.type, 'error');
  assert.equal(posts().length, 3);
  assert.ok((await click({ value })).card);
  await feishu.flushPendingActions();
  assert.equal(posts().length, 4);
  const { input } = posts()[3]!;
  assert.equal(input.origin, 'human');
  assert.equal(input.url, '/api/sessions/s%3Ab/messages');
  assert.equal((input.payload as { text: string }).text, message);
  const action = store.getFeishuAction(value.actionId)!;
  assert.equal(action.kind, 'session_disambiguate');
  assert.equal(action.sessionId, 's:b');
  assert.equal(action.status, 'succeeded');
  assert.equal('message' in action.payload, false);
  assert.doesNotMatch(JSON.stringify(action.payload), /syntheticCredential|PRIVATE_TAIL|hiddenKey/);
  assert.doesNotMatch(action.resultSummary!, /syntheticCredential|PRIVATE_TAIL/);
  assert.match(JSON.stringify(tr.patchedCards.at(-1)!.card), /Build tools/);
  assert.equal(store.getFeishuSessionAnchor(adminAnchorKey('s:b')), undefined);
});

test('Feishu /to rejects invalid numbers, finds exact title past 100 candidates, and never falls back from archived exact ID', async (t) => {
  const sessions: Session[] = [
    {
      ...makeDetail('s-release', 'idle').session,
      title: 'Pier release',
      cwd: '/tmp/pier',
      updatedAt: '2026-12-18T12:00:00Z',
    },
    ...Array.from({ length: 99 }, (_, i) => ({
      ...makeDetail(`s-dir-${i}`, 'idle').session,
      title: `Task ${i}`,
      cwd: '/tmp/pier',
      updatedAt: new Date(Date.parse('2026-12-18T11:00:00Z') - i * 1000).toISOString(),
    })),
    {
      ...makeDetail('s-exact', 'idle').session,
      title: 'Pier',
      cwd: '/tmp/pier',
      updatedAt: '2026-12-17T00:00:00Z',
    },
    {
      ...makeDetail('s-zero', 'idle').session,
      title: '2026-10',
      cwd: '/tmp/other',
      updatedAt: '2026-12-16T00:00:00Z',
    },
    {
      ...makeDetail('codex.src.first', 'idle').session,
      title: 'Archived first',
      archived: true,
    },
    {
      ...makeDetail('codex.src.first-2', 'idle').session,
      title: 'Active sibling',
    },
    {
      ...makeDetail('codex.src.secret-hidden', 'idle').session,
      title: 'Hidden session',
      visibility: 'hidden',
    },
    {
      ...makeDetail('codex.src.decoy', 'idle').session,
      title: 'Mentions codex.src.secret-hidden in title',
    },
  ];
  const h = await createHarness({
    feishuAppId: 'cli',
    feishuAppSecret: 'test',
    async requestAsHandler(_subject, { url }) {
      if (url === '/api/sessions') {
        return { sessions: sessions.filter((s) => s.visibility !== 'hidden'), issues: [] };
      }
      if (url === '/api/sessions?includeHidden=true') return { sessions, issues: [] };
      if (url.endsWith('/role')) return { role: 'standalone' };
      return {};
    },
  });
  t.after(() => h.cleanup());
  h.setGroupingPlugin('matters');
  const { store } = h.handle;
  bindFeishu(store);
  store.updateFeishuDefaultTarget('local:admin', {
    mode: 'session',
    deviceId: 'dev-1',
    agent: 'codex',
    cwd: '/tmp/default',
  });
  const tr = h.transports[0]!;
  const posts = () => h.requestAsCalls.filter(({ input }) => input.method === 'POST');

  // 1. Invalid numeric targets must NEVER match title "2026-10" or trigger default dispatch.
  for (const cmd of ['/to 0 hi', '/to 01 hi', '/0 hi', '/01 hi']) {
    await feishuDM(tr, randomUUID(), cmd);
    assert.match(tr.repliedTexts.at(-1)!.text, /从 1 开始/);
  }
  assert.equal(posts().length, 0);

  // 2. Exact archived or hidden session ID must fail closed instead of matching another session.
  await feishuDM(tr, 'archived-exact', '/to codex.src.first hello');
  assert.equal(posts().length, 0);
  assert.match(tr.repliedTexts.at(-1)!.text, /没找到/);

  await feishuDM(tr, 'hidden-exact', '/to codex.src.secret-hidden hello');
  assert.equal(posts().length, 0);
  assert.match(tr.repliedTexts.at(-1)!.text, /没找到/);

  // 3. Exact title at position #101 must still beat "Pier release" at #1 under Matters grouping.
  await feishuDM(tr, 'exact-101', '/to pier continue');
  assert.equal(posts().length, 1);
  assert.equal(posts()[0]!.input.url, '/api/sessions/s-exact/messages');
});

test('in-flight Feishu /s aborts card delivery and snapshot write when principal rebinds mid-query', async (t) => {
  let releaseSessions!: () => void;
  let markSessionsEntered!: () => void;
  const sessionsReady = new Promise<void>((resolve) => {
    releaseSessions = resolve;
  });
  const sessionsEntered = new Promise<void>((resolve) => {
    markSessionsEntered = resolve;
  });
  const h = await createHarness({
    feishuAppId: 'cli',
    feishuAppSecret: 'test',
    async requestAsHandler(_subject, { url }) {
      if (url === '/api/sessions') {
        markSessionsEntered();
        await sessionsReady;
        return { sessions: [makeDetail('s-1', 'idle').session], issues: [] };
      }
      return {};
    },
  });
  t.after(() => h.cleanup());
  const { store } = h.handle;
  const subject: PluginSubject = { id: 'admin', role: 'admin' };
  const principalId = notifyPrincipalKey(subject);
  const pairAs = (openId: string) => {
    const { code } = store.createFeishuPairCode(principalId, subject);
    assert.ok(store.redeemFeishuPairCode(code, { appId: 'cli', tenantKey: 'tenant', openId }).ok);
  };
  pairAs('ou_old');
  const tr = h.transports[0]!;
  const pending = tr.handlers!.onInboundMessage({
    app_id: 'cli',
    tenant_key: 'tenant',
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_old' } },
    message: {
      message_id: 'om_inflight_s',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: '/s' }),
    },
  });
  // Wait until GET /api/sessions is actually in flight, then rebind to ou_new.
  await sessionsEntered;
  pairAs('ou_new');
  releaseSessions();
  await pending;
  assert.equal(tr.sentCards.length, 0);
  assert.equal(store.getFeishuSessionSnapshot(principalId), undefined);

  // Switching Feishu app or deactivating Hub while /to is in flight must also abort sending.
  let releaseSecond!: () => void;
  const secondReady = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  const h2 = await createHarness({
    async requestAsHandler(_subject, { url }) {
      if (url.startsWith('/api/sessions')) {
        await secondReady;
        return {
          sessions: [{ ...makeDetail('s-target', 'idle').session, title: 'Target' }],
          issues: [],
        };
      }
      return {};
    },
  });
  t.after(() => h2.cleanup());
  await h2.handle.feishu.updateAppConfig({ appId: 'cli_a', appSecret: 'sec_a' });
  bindFeishu(h2.handle.store, 'admin', 'cli_a');
  const trA = h2.transports[0]!;
  const pendingTo = trA.handlers!.onInboundMessage({
    app_id: 'cli_a',
    tenant_key: 'tenant',
    sender: { sender_type: 'user', sender_id: { open_id: 'admin' } },
    message: {
      message_id: 'om_inflight_to',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: '/to Target hello' }),
    },
  });
  await h2.handle.feishu.updateAppConfig({ appId: 'cli_b', appSecret: 'sec_b' });
  releaseSecond();
  await pendingTo;
  assert.equal(
    h2.requestAsCalls.filter(({ input }) => input.method === 'POST').length,
    0,
    'app switch mid-query must prevent stale transport from posting to Pier session',
  );
  assert.equal(trA.sentCards.length, 0);
});

test('Feishu session callbacks never log or persist echoed message bodies in outcomes', async (t) => {
  const { h, tr, store, feishu, click, logs } = await createCommandHarness();
  t.after(() => h.cleanup());
  const message = 'PRIVATE_FAILURE';
  for (const command of ['/s', '/to buil ' + message]) {
    await feishuDM(tr, randomUUID(), command);
    const { card } = tr.sentCards.at(-1)!;
    const picker = command === '/s';
    const { value } = picker ? pickerForm(card) : disambiguationButtons(card)[0]!;
    await click({ value, ...(picker && { form_value: { session_idx: 's:0', message } }) });
    await feishu.flushPendingActions();
    const action = store.getFeishuAction(value.actionId)!;
    assert.equal(action.status, 'failed');
    assert.doesNotMatch(
      JSON.stringify([logs, action.resultSummary, tr.patchedCards]),
      /PRIVATE_FAILURE/,
    );
  }
});

test('Feishu /to merges fuzzy matches across title and directory, disambiguates duplicate titles, and purges expired/unbound disambiguation payloads', async (t) => {
  let now = Date.parse('2026-12-18T12:00:00Z');
  const sessions: Session[] = [
    {
      ...makeDetail('s-title-sub', 'idle').session,
      title: 'fix build scripts',
      cwd: '/repo/scripts',
      updatedAt: '2026-12-18T12:00:00Z',
    },
    {
      ...makeDetail('s-dir-hit', 'idle').session,
      title: 'release',
      cwd: '/repo/build',
      updatedAt: '2026-12-18T11:59:00Z',
    },
    {
      ...makeDetail('dup-111111', 'idle').session,
      title: 'Deploy',
      cwd: '/repo/frontend',
      updatedAt: '2026-12-18T11:58:00Z',
    },
    {
      ...makeDetail('dup-222222', 'idle').session,
      title: 'Deploy',
      cwd: '/repo/backend',
      updatedAt: '2026-12-18T11:57:00Z',
    },
    {
      ...makeDetail('dup-333333', 'idle').session,
      title: 'Deploy',
      cwd: '/repo/backend',
      updatedAt: '2026-12-18T11:56:00Z',
    },
  ];
  const h = await createHarness({
    feishuAppId: 'cli',
    feishuAppSecret: 'test',
    now: () => now,
    async requestAsHandler(_subject, { url }) {
      if (url === '/api/sessions' || url === '/api/sessions?includeHidden=true') {
        return { sessions, issues: [] };
      }
      return {};
    },
  });
  t.after(() => h.cleanup());
  const { store } = h.handle;
  bindFeishu(store);
  const tr = h.transports[0]!;
  const posts = () => h.requestAsCalls.filter(({ input }) => input.method === 'POST');

  // 1. Title substring ("fix build scripts") must NOT shadow directory match ("/repo/build").
  await feishuDM(tr, 'fuzzy-build', '/to build SECRET_PENDING_EXPIRED');
  assert.equal(posts().length, 0, 'fuzzy title + directory hits must require disambiguation');
  const buildCard = tr.sentCards.at(-1)!.card;
  const buildButtons = disambiguationButtons(buildCard);
  assert.equal(buildButtons.length, 2);
  const expiredActionId = buildButtons[0]!.value.actionId;
  assert.equal(store.getFeishuAction(expiredActionId)?.payload.message, 'SECRET_PENDING_EXPIRED');

  // 2. Duplicate titles on same device show directory names, and short ID only where dirs collide.
  await feishuDM(tr, 'dup-deploy', '/to Deploy SECRET_PENDING_UNBIND');
  assert.equal(posts().length, 0);
  const dupCard = tr.sentCards.at(-1)!.card;
  const dupCardJson = JSON.stringify(dupCard);
  assert.match(dupCardJson, /frontend/);
  assert.match(dupCardJson, /backend/);
  assert.match(dupCardJson, /222222/);
  assert.match(dupCardJson, /333333/);
  assert.doesNotMatch(dupCardJson, /111111/);
  const unbindActionId = disambiguationButtons(dupCard)[0]!.value.actionId;

  // 3. Advancing past TTL purges unclicked expired disambiguation text on store reopen or thread activity,
  //    and re-clicking expired or already-handled disambiguation buttons returns the proper status toast.
  now += 25 * 60 * 60 * 1000;
  const reopened = new NotifyStore(h.stateDir, { now: () => now });
  const expiredOnStartup = reopened.getFeishuAction(expiredActionId)!;
  reopened.close();
  assert.equal(expiredOnStartup.status, 'expired');
  assert.equal('message' in expiredOnStartup.payload, false);

  const expiredClick = await tr.handlers!.onCardAction({
    header: { app_id: 'cli', tenant_key: 'tenant' },
    operator: { open_id: 'admin', tenant_key: 'tenant' },
    context: { open_message_id: tr.sentCards[0]!.messageId },
    action: { value: buildButtons[0]!.value },
  });
  assert.equal(expiredClick.toast?.type, 'warning');
  assert.match(expiredClick.toast?.content ?? '', /过期/);

  // Clicking a valid disambiguation card twice reports "已经处理过了" (never "请输入要发送的内容").
  await feishuDM(tr, 'dup-deploy-claim', '/to Deploy CLAIM_TWICE');
  const claimBtn = disambiguationButtons(tr.sentCards.at(-1)!.card)[0]!;
  const firstClaim = await tr.handlers!.onCardAction({
    header: { app_id: 'cli', tenant_key: 'tenant' },
    operator: { open_id: 'admin', tenant_key: 'tenant' },
    context: { open_message_id: tr.sentCards.at(-1)!.messageId },
    action: { value: claimBtn.value },
  });
  assert.ok(firstClaim.card);
  await h.handle.feishu.flushPendingActions();
  const secondClaim = await tr.handlers!.onCardAction({
    header: { app_id: 'cli', tenant_key: 'tenant' },
    operator: { open_id: 'admin', tenant_key: 'tenant' },
    context: { open_message_id: tr.sentCards.at(-1)!.messageId },
    action: { value: claimBtn.value },
  });
  assert.equal(secondClaim.toast?.type, 'info');
  assert.match(secondClaim.toast?.content ?? '', /已经处理过了/);

  // 4. Unbinding immediately purges and expires still-pending disambiguation cards so rebinding the
  //    same account cannot hit a "请输入要发送的内容" error on an old button card.
  await feishuDM(tr, 'dup-deploy-2', '/to Deploy SECRET_UNBIND_NOW');
  const unbindBtn = disambiguationButtons(tr.sentCards.at(-1)!.card)[0]!;
  const unbindCardMsgId = tr.sentCards.at(-1)!.messageId;
  const pendingUnbindId = unbindBtn.value.actionId;
  assert.equal(store.getFeishuAction(pendingUnbindId)?.payload.message, 'SECRET_UNBIND_NOW');
  store.deleteFeishuBinding('local:admin');
  const clearedAfterUnbind = store.getFeishuAction(pendingUnbindId)!;
  assert.equal(clearedAfterUnbind.status, 'expired');
  assert.equal('message' in clearedAfterUnbind.payload, false);
  assert.equal('message' in store.getFeishuAction(unbindActionId)!.payload, false);
  bindFeishu(store);
  const rebindOldClick = await tr.handlers!.onCardAction({
    header: { app_id: 'cli', tenant_key: 'tenant' },
    operator: { open_id: 'admin', tenant_key: 'tenant' },
    context: { open_message_id: unbindCardMsgId },
    action: { value: unbindBtn.value },
  });
  assert.equal(rebindOldClick.toast?.type, 'warning');
  assert.match(rebindOldClick.toast?.content ?? '', /过期/);
});

test('Feishu session picker strips <pier-intake> tags, collapses multi-line titles to single lines, and omits idle noise', async (t) => {
  const sessions: Session[] = [
    {
      ...makeDetail('s-intake', 'running').session,
      title:
        'ad govern 策略工作台分支\n\n<pier-intake>\n纯问答和调研直接回答，不调归组工具。首次明确转入实干时',
      cwd: '/repo/audit_fe',
      updatedAt: '2026-12-18T12:00:00Z',
    },
    {
      ...makeDetail('s-multiline', 'idle').session,
      title: '修复两处体验细节（严禁过度设计）：\n\n### 修复项\n1. xxx',
      cwd: '/repo/pier',
      updatedAt: '2026-12-18T11:59:00Z',
    },
  ];
  const h = await createHarness({
    feishuAppId: 'cli',
    feishuAppSecret: 'test',
    async requestAsHandler(_subject, { url }) {
      if (url === '/api/sessions' || url === '/api/sessions?includeHidden=true') {
        return { sessions, issues: [] };
      }
      return {};
    },
  });
  t.after(() => h.cleanup());
  const { store } = h.handle;
  bindFeishu(store);
  const tr = h.transports[0]!;

  await feishuDM(tr, 'clean-list', '/s');
  const card = tr.sentCards.at(-1)!.card as {
    elements: Array<{ tag: string; text?: { tag: string; content: string } }>;
  };
  const listContent = card.elements[0]!.text!.content;
  assert.equal(listContent.split('\n').length, 2, 'each session must occupy exactly one line');
  assert.doesNotMatch(listContent, /pier-intake|纯问答|修复项|空闲/);
  assert.match(listContent, /ad govern 策略工作台分支/);
  assert.match(listContent, /运行中/);
  assert.ok(card.elements.some((el) => el.tag === 'hr'));

  // Stripping <pier-intake> also prevents false /to keyword hits on injected prompt instructions.
  await feishuDM(tr, 'no-intake-hit', '/to pier-intake hello');
  assert.match(tr.repliedTexts.at(-1)!.text, /没找到/);
});

test('Feishu /1 waits for an in-flight /s card send so delayed card acks never misroute to a stale snapshot', async (t) => {
  const sessions: Session[] = [
    { ...makeDetail('s-alpha', 'idle').session, title: 'Alpha', cwd: '/repo/alpha' },
    { ...makeDetail('s-beta', 'idle').session, title: 'Beta', cwd: '/repo/beta' },
  ];
  const h = await createHarness({
    feishuAppId: 'cli',
    feishuAppSecret: 'test',
    async requestAsHandler(_subject, { method, url }) {
      if (url === '/api/sessions' || url === '/api/sessions?includeHidden=true') {
        return { sessions, issues: [] };
      }
      if (method === 'POST' && url.endsWith('/messages')) return {};
      return {};
    },
  });
  t.after(() => h.cleanup());
  const { store } = h.handle;
  bindFeishu(store);
  const tr = h.transports[0]!;
  const posts = () => h.requestAsCalls.filter(({ input }) => input.method === 'POST');

  // Establish initial snapshot: 1 = Alpha.
  await feishuDM(tr, 'list-alpha', '/s Alpha');

  // Start /s Beta and pause its sendCard response after the card is visible to the user.
  let releaseBetaCard!: () => void;
  const betaCardSent = new Promise<void>((resolve) => {
    const origSendCard = tr.sendCard.bind(tr);
    tr.sendCard = async (openId, card) => {
      const res = await origSendCard(openId, card);
      if (JSON.stringify(card).includes('Beta')) {
        resolve();
        await new Promise<void>((r) => {
          releaseBetaCard = r;
        });
      }
      return res;
    };
  });
  const pendingBetaList = feishuDM(tr, 'list-beta', '/s Beta');
  await betaCardSent;

  // User immediately sees the Beta card and sends "/1 continue" before sendCard's HTTP response returns.
  const pendingNumeric = feishuDM(tr, 'send-beta', '/1 continue');
  await Promise.resolve();
  assert.equal(posts().length, 0, '/1 must wait while /s Beta sendCard is still in flight');
  releaseBetaCard();
  await Promise.all([pendingBetaList, pendingNumeric]);
  assert.equal(posts().length, 1);
  assert.equal(posts()[0]!.input.url, '/api/sessions/s-beta/messages');
});

test('Feishu delivery errors avoid retry prompts on uncertain outcomes, guard stale card patches/errors, and persist first anchor before ack finishes', async (t) => {
  let sendError: Error | undefined;
  let sendGate: Promise<void> | undefined;
  let onSendEntered: (() => void) | undefined;
  let queryError: Error | undefined;
  let queryGate: Promise<void> | undefined;
  let onQueryEntered: (() => void) | undefined;
  const sessions: Session[] = [
    { ...makeDetail('s-main', 'idle').session, title: 'Alpha', cwd: '/repo/alpha' },
  ];
  const h = await createHarness({
    feishuAppId: 'cli',
    feishuAppSecret: 'test',
    async requestAsHandler(_subject, { method, url }) {
      if (url === '/api/sessions' || url === '/api/sessions?includeHidden=true') {
        if (queryGate) {
          onQueryEntered?.();
          await queryGate;
        }
        if (queryError) throw queryError;
        return { sessions, issues: [] };
      }
      if (method === 'POST' && url === '/api/workspace/sessions') {
        throw new PierError('plugin_binding_failed', '原生会话已创建，插件写入失败', 500);
      }
      if (method === 'POST' && url.endsWith('/messages')) {
        if (sendGate) {
          onSendEntered?.();
          await sendGate;
        }
        if (sendError) throw sendError;
        return { sessionId: 's-main', messageId: 'm-1' };
      }
      return {};
    },
  });
  t.after(() => h.cleanup());
  const { store, feishu } = h.handle;
  bindFeishu(store);
  const tr = h.transports[0]!;

  // 1. plugin_delivery_hook_failed & delivery_unknown on /to must never suggest retrying.
  sendError = new PierError('plugin_delivery_hook_failed', 'hook failed', 500);
  await feishuDM(tr, 'to-hook-fail', '/to Alpha hello');
  assert.match(tr.repliedTexts.at(-1)!.text, /已发出.*不要重复发送/);
  assert.doesNotMatch(tr.repliedTexts.at(-1)!.text, /重试/);

  sendError = new PierError('delivery_unknown', 'disconnected', 502);
  await feishuDM(tr, 'to-unknown', '/to Alpha hello2');
  assert.match(tr.repliedTexts.at(-1)!.text, /暂不确定.*避免重复发送/);
  assert.doesNotMatch(tr.repliedTexts.at(-1)!.text, /重试/);

  // 2. Thread reply inherits the same uncertain-delivery warning, and default dispatch handles plugin_binding_failed.
  store.updateFeishuDefaultTarget('local:admin', {
    mode: 'session',
    deviceId: 'dev-1',
    agent: 'codex',
    cwd: '/repo/alpha',
  });
  await feishuDM(tr, 'dispatch-binding-failed', 'start a new session');
  assert.match(tr.repliedTexts.at(-1)!.text, /对话已创建.*不要重复发送/);
  assert.doesNotMatch(tr.repliedTexts.at(-1)!.text, /发起任务失败/);

  store.recordFeishuThread({
    messageId: 'root-msg',
    rootId: 'root-msg',
    principalId: 'local:admin',
    sessionId: 's-main',
    category: 'turn_terminal',
  });
  await feishuDM(tr, 'reply-unknown', 'follow up', { parent_id: 'root-msg' });
  assert.match(tr.repliedTexts.at(-1)!.text, /暂不确定.*避免重复发送/);
  assert.doesNotMatch(tr.repliedTexts.at(-1)!.text, /重试/);

  // 3. Picker card action renders orange "请核对" card on uncertain delivery error.
  sendError = undefined;
  await feishuDM(tr, 'open-picker', '/s');
  const picker = tr.sentCards.at(-1)!;
  const { value } = pickerForm(picker.card);
  sendError = new PierError('plugin_delivery_hook_failed', 'hook failed', 500);
  await tr.handlers!.onCardAction({
    header: { app_id: 'cli', tenant_key: 'tenant' },
    operator: { open_id: 'admin', tenant_key: 'tenant' },
    context: { open_message_id: picker.messageId },
    action: { value, form_value: { session_idx: 's:0', message: 'hi' } },
  });
  await feishu.flushPendingActions();
  const patched = tr.patchedCards.at(-1)!.card as {
    header: { template: string; title: { content: string } };
  };
  assert.equal(patched.header.template, 'orange');
  assert.match(patched.header.title.content, /请核对/);
  assert.match(JSON.stringify(patched), /已发出.*不要重复发送/);

  // 4. First successful send persists the session anchor BEFORE replyText settles (survives Hub stop mid-ack).
  sendError = undefined;
  let releaseAck!: () => void;
  const ackStarted = new Promise<void>((resolve) => {
    const origReplyText = tr.replyText.bind(tr);
    tr.replyText = async (messageId, text, options) => {
      if (messageId === 'first-direct') {
        resolve();
        await new Promise<void>((r) => {
          releaseAck = r;
        });
      }
      return origReplyText(messageId, text, options);
    };
  });
  const pendingFirst = feishuDM(tr, 'first-direct', '/to Alpha create-anchor');
  await ackStarted;
  await h.setWorkspaceRole('node');
  releaseAck();
  await pendingFirst;
  assert.equal(
    store.getFeishuSessionAnchor(adminAnchorKey('s-main'))?.rootMessageId,
    'first-direct',
    'initial anchor must already be persisted before ack completes',
  );

  // 5. Mid-action unbind suppresses stale async patchCard, and mid-query unbind suppresses stale error reply.
  await h.setWorkspaceRole('hub');
  const tr2 = h.transports.at(-1)!;
  await feishuDM(tr2, 'picker-unbind', '/s');
  const picker2 = tr2.sentCards.at(-1)!;
  const p2 = pickerForm(picker2.card).value;
  const patchedBefore = tr2.patchedCards.length;
  let releaseSendGate!: () => void;
  sendGate = new Promise<void>((resolve) => {
    releaseSendGate = resolve;
  });
  const sendEntered = new Promise<void>((resolve) => {
    onSendEntered = resolve;
  });
  const actionResp = await tr2.handlers!.onCardAction({
    header: { app_id: 'cli', tenant_key: 'tenant' },
    operator: { open_id: 'admin', tenant_key: 'tenant' },
    context: { open_message_id: picker2.messageId },
    action: { value: p2, form_value: { session_idx: 's:0', message: 'after-unbind' } },
  });
  assert.ok(actionResp.card);
  await sendEntered;
  store.deleteFeishuBinding('local:admin');
  releaseSendGate();
  sendGate = undefined;
  onSendEntered = undefined;
  await feishu.flushPendingActions();
  assert.equal(
    tr2.patchedCards.length,
    patchedBefore,
    'unbound principal must not receive stale patchCard',
  );

  // Rebind, start failing /s query, unbind mid-query -> no stale error reply.
  bindFeishu(store);
  const repliesBefore = tr2.repliedTexts.length;
  queryError = new Error('temporary backend failure');
  let releaseQueryGate!: () => void;
  queryGate = new Promise<void>((resolve) => {
    releaseQueryGate = resolve;
  });
  const queryEntered = new Promise<void>((resolve) => {
    onQueryEntered = resolve;
  });
  const failingS = feishuDM(tr2, 's-fail-unbind', '/s');
  await queryEntered;
  store.deleteFeishuBinding('local:admin');
  releaseQueryGate();
  queryGate = undefined;
  onQueryEntered = undefined;
  await failingS;
  assert.equal(
    tr2.repliedTexts.length,
    repliesBefore,
    'unbound principal must not receive stale error reply',
  );
});

test('terminal cards use the active Matters role per principal and batch, failing closed', async (t) => {
  const h = await createHarness({
    feishuAppId: 'cli',
    feishuAppSecret: 'test',
    async requestAsHandler(subject, { url }) {
      if (url === '/api/attention') return { items: [] };
      if (url.endsWith('/messages')) return {};
      const sessionId = decodeURIComponent(url.split('/sessions/')[1]!.split(/[/?]/)[0]!);
      if (url.endsWith('/role')) {
        if (sessionId === '403' || sessionId === '404' || sessionId === '500') {
          throw new PierError('request_failed', 'role unavailable', Number(sessionId));
        }
        if (sessionId === 'sub-coord') return { role: 'coordinator', delegated: true };
        if (subject.id === 'other') return { role: 'member' };
        return { role: sessionId === 'main:id' ? 'coordinator' : sessionId };
      }
      const detail = makeDetail(sessionId, 'idle', {
        turns: [
          { id: 'first', status: 'completed' },
          { id: 'second', status: 'completed' },
          { id: 'failed', status: 'failed' },
        ],
        messages: [
          { id: 'a', role: 'assistant', turnId: 'first', text: 'FIRST_ANSWER' },
          { id: 'b', role: 'assistant', turnId: 'second', text: 'SECOND_ANSWER' },
        ],
      });
      if (sessionId === 'hidden') detail.session.visibility = 'hidden';
      if (sessionId === 'temp') detail.session.ephemeral = true;
      return detail;
    },
  });
  t.after(() => h.cleanup());
  bindFeishu(h.handle.store);
  bindFeishu(h.handle.store, 'other');
  const cards = h.transports[0]!.sentCards;
  const sessionIds = [
    'main:id',
    'standalone',
    'sub-coord',
    'member',
    'unknown',
    'hidden',
    'temp',
    '403',
    '404',
    '500',
  ];
  h.setGroupingPlugin('matters');
  const event = { type: 'turn.completed', source: 'native', turnId: 'first' } as const;
  await h.emitBatch([
    ...sessionIds.map((sessionId) => ({ ...event, sessionId })),
    { ...event, sessionId: 'main:id', type: 'turn.failed', turnId: 'failed-main' },
  ]);
  const calls = h.requestAsCalls.filter(({ input }) => input.url.startsWith('/api/matters/'));
  const mainCalls = calls.filter(
    ({ input }) => input.url === '/api/matters/sessions/main%3Aid/role',
  );
  assert.deepEqual(mainCalls.map(({ subject }) => subject.id).sort(), ['admin', 'other']);
  assert.ok(calls.every(({ input }) => input.origin === 'automation' && input.method === 'GET'));
  assert.ok(!calls.some(({ input }) => /\/(hidden|temp)\//.test(input.url)));
  for (const status of [403, 404, 500]) {
    assert.ok(calls.some(({ input }) => input.url.endsWith(`/${status}/role`)));
  }
  assert.deepEqual(
    cards.map((c) => c.openId ?? cards.find((root) => root.messageId === c.rootId)?.openId),
    ['admin', 'admin', 'admin'],
  );
  assert.match(JSON.stringify(cards[0]!.card), /已回复/);
  assert.match(JSON.stringify(cards[0]!.card), /主控/);
  assert.match(JSON.stringify(cards[0]!.card), /FIRST_ANSWER/);
  assert.match(JSON.stringify(cards[1]!.card), /已回复/);
  assert.match(JSON.stringify(cards[1]!.card), /FIRST_ANSWER/);
  assert.doesNotMatch(JSON.stringify(cards[1]!.card), /主控/);
  assert.match(JSON.stringify(cards[2]!.card), /执行失败/);
  assert.match(JSON.stringify(cards[2]!.card), /主控/);
  assert.doesNotMatch(JSON.stringify(cards[2]!.card), /_ANSWER/);
  await checkCardReply(h, cards[0]!.messageId, 'main:id');

  h.setGroupingPlugin('custom-grouping');
  await h.emitBatch([{ ...event, sessionId: 'main:id', turnId: 'second' }]);
  assert.equal(cards.length, 3);

  h.setGroupingPlugin(undefined);
  const before = cards.length;
  await h.emitBatch([
    { type: 'turn.failed', sessionId: 'standalone', source: 'native', turnId: 'failed' },
  ]);
  assert.equal(cards.length, before + 2);
  assert.doesNotMatch(JSON.stringify(cards.slice(before)), /_ANSWER|主控/);
  assert.match(JSON.stringify(cards.at(-1)!.card), /执行失败/);
});

test('terminal answers stay out of SQLite and logs even when the transport echoes a card', async (t) => {
  const logs: unknown[] = [];
  const h = await createHarness({
    feishuAppId: 'cli',
    feishuAppSecret: 'test',
    log: (...args) => logs.push(args),
  });
  const { store } = h.handle;
  const db = new DatabaseSync(join(store.dir, notifyDatabase), { readOnly: true });
  t.after(async () => {
    db.close();
    await h.cleanup();
  });
  bindFeishu(store);
  const sessionId = 'private';
  const detail = makeDetail(sessionId, 'idle', {
    turns: [
      { id: 'ok', status: 'completed' },
      { id: 'error', status: 'completed' },
    ],
    messages: [
      { id: '1', role: 'assistant', turnId: 'ok', text: 'PRIVATE_ANSWER_1' },
      { id: '2', role: 'assistant', turnId: 'error', text: 'PRIVATE_ANSWER_2' },
    ],
  });
  h.detailsBySession.set(sessionId, detail);
  const event = { source: 'native', sessionId, type: 'turn.completed' } as const;
  await h.emitBatch([{ ...event, turnId: 'ok' }]);
  const transport = h.transports[0]!;
  assert.match(JSON.stringify(transport.sentCards), /PRIVATE_ANSWER_1/);
  transport.replyCard = async (_rootId, card) => {
    throw new Error(JSON.stringify(card));
  };
  await h.emitBatch([{ ...event, turnId: 'error' }]);
  assert.deepEqual(store.deliveryStats('local:admin'), { sent: 1, failed: 1, suppressed: 0 });
  const deliveries = db.prepare('SELECT * FROM deliveries').all();
  const marks = db.prepare('SELECT * FROM dedupe_marks').all();
  assert.doesNotMatch(JSON.stringify({ logs, deliveries, marks }), /PRIVATE_ANSWER/);
});

test('Matters escalations offer decisions, bind replies to the child and deduplicate by revision', async (t) => {
  const h = await createHarness({ feishuAppId: 'cli', feishuAppSecret: 'test' });
  const { store } = h.handle;
  t.after(() => h.cleanup());
  bindFeishu(store);
  const cards = h.transports[0]!.sentCards;
  const at = new Date().toISOString();
  const item = {
    id: 'escalation',
    source: 'matters',
    reason: 'needs-human',
    severity: 'urgent',
    title: 'Choose release',
    summary: 'Check rollout',
    sessionId: 'child',
    resourceId: 'del',
    metadata: { escalationRevision: 2, matterTitle: 'Project', options: ['Ship', 'Hold'] },
    at,
  } as const;
  const snapshot: AttentionSnapshot = { generatedAt: at, total: 1, items: [item], dismissals: {} };
  h.setAttention(snapshot);
  const event = { source: 'plugin', resourceId: 'del', sessionId: 'child' } as const;
  await h.emitBatch([{ ...event, type: 'plugin.matters.delegation.escalated' }]);
  assert.equal(cards.length, 1);
  const json = JSON.stringify(cards[0]!.card);
  for (const text of [
    'Project',
    'Choose release',
    'Check rollout',
    'Ship',
    'Hold',
    '直接回复即可指导该任务',
  ]) {
    assert.ok(json.includes(text));
  }
  assert.match(json, /"button"/);
  assert.match(json, /actionId/);
  assert.ok(store.hasDedupeMark('local:admin', 'escalation', 'escalation:del:2'));
  await checkCardReply(h, cards[0]!.messageId, 'child');
  snapshot.items = [{ ...item, metadata: { ...item.metadata, escalationRevision: 3 } }];
  await h.emitBatch([], true);
  assert.equal(cards.length, 2);
  assert.ok(store.hasDedupeMark('local:admin', 'escalation', 'escalation:del:3'));
  await h.emitBatch([{ ...event, type: 'plugin.matters.delegation.escalated' }]);
  assert.equal(cards.length, 2);
});

test('terminal Web Push privacy, ordinary waiting-input & reviewing suppression, and reset safety', async (t) => {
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

  const sessionId = 's-turn';
  const detail = makeDetail(sessionId, 'idle', {
    turns: [
      { id: 'done', status: 'completed', durationMs: 1 },
      { id: 'empty', status: 'completed' },
      { id: 'failed', status: 'failed' },
      { id: 'live', status: 'running' },
    ],
    messages: [
      { id: 'a', turnId: 'done', role: 'assistant', text: 'PRIVATE_ANSWER' },
      { id: 'b', turnId: 'live', role: 'assistant', text: 'unfinished' },
      { id: 'c', turnId: 'missing', role: 'assistant', text: 'missing turn summary' },
    ],
  });
  detail.session.device = { name: 'PRIVATE_DEVICE', id: 'dev', online: true };
  h.detailsBySession.set(sessionId, detail);
  const done = { type: 'turn.completed', sessionId, turnId: 'done', source: 'native' } as const;
  await h.emitBatch([done], true);
  await h.emitBatch([
    { ...done, turnId: 'empty' },
    { ...done, turnId: 'missing' },
    { ...done, turnId: 'live' },
    { ...done, type: 'turn.failed', turnId: 'live' },
    { ...done, type: 'turn.interrupted' },
  ]);
  assert.equal(h.sentWebPushes.length, 0);
  await h.emitBatch([done, { ...done, type: 'turn.failed', turnId: 'failed' }]);
  await h.emitBatch([done]);
  assert.equal(h.sentWebPushes.length, 2);
  for (const { payload } of h.sentWebPushes) {
    assert.equal(JSON.parse(payload).category, 'turn_terminal');
    assert.doesNotMatch(payload, /PRIVATE_|Session s-turn|finalText/);
  }
  assert.match(h.sentWebPushes[0]!.payload, /已回复/);
  assert.match(h.sentWebPushes[1]!.payload, /执行失败/);
  assert.ok(
    h.handle.store.hasDedupeMark('local:admin', 'turn_terminal', 'turn_terminal:s-turn:done'),
  );
  assert.ok(
    h.requestAsCalls.some(
      ({ input }) => input.url === '/api/sessions/s-turn?turns=4&toolBodies=on-demand',
    ),
  );
  assert.ok(!h.requestAsCalls.some(({ input }) => input.url.endsWith('/role')));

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

test('stored notification preferences retain an opt-out and prefer an explicit terminal setting', async (t) => {
  const h = await createHarness({ initialRole: 'node' });
  const { store } = h.handle;
  const db = new DatabaseSync(join(store.dir, notifyDatabase));
  t.after(async () => {
    db.close();
    await h.cleanup();
  });
  const subject = { id: 'user-a', role: 'user' } as const;
  const key = notifyPrincipalKey(subject);
  store.touchSubject(subject);
  assert.equal(store.getPreferences(key).categories.turn_terminal, true);

  const update = db.prepare('UPDATE user_preferences SET prefs_json=? WHERE principal_id=?');
  update.run(JSON.stringify({ categories: { long_turn: false } }), key);
  const migrated = store.getPreferences(key);
  assert.equal(migrated.categories.turn_terminal, false);
  assert.ok(!('long_turn' in migrated.categories));
  assert.deepEqual(store.listPrincipals()[0]!.preferences, migrated);

  update.run(JSON.stringify({ categories: { long_turn: false, turn_terminal: true } }), key);
  assert.equal(store.getPreferences(key).categories.turn_terminal, true);
  assert.equal(store.listPrincipals()[0]!.preferences.categories.turn_terminal, true);
});

test('any active Pier tab silences all sessions for its owner until blur or expiry, with no backfill', async (t) => {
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

  const userAKey = notifyPrincipalKey({ id: 'user-a', role: 'user' });
  async function report(tabId: string, active: boolean) {
    const r = await h.app.inject({
      method: 'POST',
      url: '/api/notify/presence',
      headers: { 'x-test-principal': 'user-a', 'x-test-role': 'user' },
      payload: { tabId, active },
    });
    assert.equal(r.statusCode, 200);
  }

  async function approvalRecipients(sessionId: string, key: string) {
    const before = h.sentWebPushes.length;
    h.detailsBySession.set(sessionId, makeDetail(sessionId, 'waiting-approval'));
    h.approvalsBySession.set(sessionId, [
      { key, title: 'Run tests', description: 'Run npm test', choices: ['accept', 'decline'] },
    ]);
    await h.emitBatch([{ type: 'approval.requested', sessionId, source: 'native' }]);
    return h.sentWebPushes
      .slice(before)
      .map((p) => p.subscription.endpoint.split('/').at(-1))
      .sort();
  }

  await report('home', true);
  await report('settings', true);
  assert.deepEqual(h.handle.presence.activeTabsFor(userAKey), ['home', 'settings']);
  assert.deepEqual(await approvalRecipients('s-1', 'ap-1'), ['sub-user-b']);
  await report('home', false);
  assert.deepEqual(h.handle.presence.activeTabsFor(userAKey), ['settings']);
  assert.deepEqual(await approvalRecipients('s-2', 'ap-2'), ['sub-user-b']);

  await report('settings', false);
  assert.equal(h.handle.presence.isActive(userAKey), false);
  assert.deepEqual(await approvalRecipients('s-1', 'ap-1'), []);
  assert.deepEqual(await approvalRecipients('s-2', 'ap-2'), []);
  assert.deepEqual(await approvalRecipients('s-1', 'ap-3'), ['sub-user-a', 'sub-user-b']);

  await report('home', true);
  clock += 44_999;
  assert.deepEqual(await approvalRecipients('s-2', 'ap-4'), ['sub-user-b']);
  clock += 1;
  assert.deepEqual(h.handle.presence.activeTabsFor(userAKey), []);
  assert.deepEqual(await approvalRecipients('s-2', 'ap-4'), []);
  assert.deepEqual(await approvalRecipients('s-2', 'ap-5'), ['sub-user-a', 'sub-user-b']);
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
  assert.match(transport.repliedTexts.at(-1)!.text, /已经用过了/);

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
  assert.match(dupOnly[0]!.toast?.content ?? '', /已经处理过了/);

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
  assert.match(transport.repliedTexts.at(-1)!.text, /没有关联的对话/);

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
  const dmAck = transport.repliedTexts.at(-1)!;
  assert.equal(dmAck.messageId, 'om_dm_1');
  assert.deepEqual(dmAck.options, { replyInThread: true });
  const user = { id: 'user-a', role: 'user' } as const;
  const created = 'codex.src.dm-session-1';
  const anchor = h.handle.store.getFeishuSessionAnchor({
    principalId: notifyPrincipalKey(user),
    appId: 'cli_test_app',
    tenantKey: 'tenant-1',
    openId: 'ou_user_a_123456',
    sessionId: created,
  });
  assert.equal(anchor?.rootMessageId, 'om_dm_1');
  assert.equal(anchor.threadId, 'omt_om_dm_1');
  assert.equal(h.handle.store.resolveFeishuThread({ parentId: dmAck.replyId })?.sessionId, created);
  await h.handle.feishu.sendTest(notifyPrincipalKey(user), user, created);
  assert.equal(transport.sentCards.at(-1)!.rootId, 'om_dm_1');
  assert.deepEqual(transport.sentCards.at(-1)!.options, { replyInThread: true });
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

  // A previous Hub cursor must not backfill terminal events on activation.
  h.handle.store.setWatchCursor('epoch-1', 10);
  await h.setWorkspaceRole('hub');
  const { options } = [...h.eventWatchers][0]!;
  assert.equal(options.after, undefined);
  assert.ok(!options.types.includes('turn.interrupted'));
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
    'binding',
    'config',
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
      if (input.method === 'GET' && input.url.startsWith('/api/sessions/')) {
        const rawId = input.url.slice('/api/sessions/'.length).split('?')[0] ?? '';
        return makeDetail(decodeURIComponent(rawId), 'idle') as T;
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

test('security & concurrency regression guards: logger redaction, endpoint takeover, payload scrubbing, Hub->Node in-flight abort, Feishu code!=0, ack decoupling, session.discovered, Matter validation, CLI choices', async (t) => {
  const {
    APPROVAL_DESCRIPTION_MAX_CHARS,
    DEFAULT_WEB_PUSH_TIMEOUT_MS,
    buildApprovalCard,
    createSanitizedLarkLogger,
  } = await import('../src/index.ts');
  const { registerCli } = await import('../src/cli.ts');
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
      turns: [{ id: 't-old', status: 'completed' }],
      messages: [{ id: 'm-old', turnId: 't-old', role: 'assistant', text: 'old answer' }],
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
    attemptedReplies.some((txt) => txt.includes('发起任务失败')),
    false,
    'ack failure must NEVER reply 发起任务失败 after native creation succeeded',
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
});

test('createAppPresenceTracker sends heartbeats only while visible and focused, and clears on dispose', async () => {
  const { createAppPresenceTracker } = await import('../src/web/presence-slot.ts');
  let visible = true;
  let focused = true;
  let heartbeat: (() => void) | undefined;
  const listeners = new Map<string, () => void>();
  const reports: unknown[] = [];
  const tracker = createAppPresenceTracker(
    {
      async request<T>(_path: string, init?: RequestInit): Promise<T> {
        reports.push(JSON.parse(String(init?.body)));
        return {} as T;
      },
    },
    'tab',
    {
      isDocumentVisible: () => visible,
      hasDocumentFocus: () => focused,
      addListener(target, event, fn) {
        const key = `${target}.${event}`;
        listeners.set(key, fn);
        return () => listeners.delete(key);
      },
      setInterval(fn) {
        heartbeat = fn;
        return fn;
      },
      clearInterval(handle) {
        assert.equal(handle, heartbeat);
        heartbeat = undefined;
      },
    },
  );

  const active = { tabId: 'tab', active: true };
  const inactive = { tabId: 'tab', active: false };
  heartbeat!();
  focused = false;
  listeners.get('window.blur')!();
  heartbeat!();
  assert.deepEqual(reports, [active, active, inactive]);

  focused = true;
  listeners.get('window.focus')!();
  visible = false;
  listeners.get('document.visibilitychange')!();
  heartbeat!();
  assert.deepEqual(reports.slice(3), [active, inactive]);

  visible = true;
  listeners.get('document.visibilitychange')!();
  tracker.dispose();
  assert.deepEqual(reports.slice(5), [active, inactive]);
  assert.equal(listeners.size, 0);
  assert.equal(heartbeat, undefined);
});

test('Plan A hardening: zero unhandledRejection, SSO admin background narrowing, all-4-card secret scrubbing, appId-scoped binding & SDK LoggerProxy arrays', async (t) => {
  const {
    buildApprovalCard,
    buildEscalationCard,
    buildQuestionCard,
    buildTurnTerminalCard,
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
  const turnTerminalCard = buildTurnTerminalCard({
    sessionTitle: `Session ${secretBearer}`,
    deviceName: `Device ${secretGhp}`,
    turnTerminal: {
      sessionId: 's4',
      turnId: 't4',
      status: 'completed',
      role: 'coordinator',
      finalText: `Answer ${secretSk}`,
    },
  });

  for (const [label, card] of [
    ['approval', approvalCard],
    ['simpleQuestion', simpleQuestionCard],
    ['formQuestion', formQuestionCard],
    ['escalation', escalationCard],
    ['turnTerminal', turnTerminalCard],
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
      { code: 99991663, msg: 'invalid card: PRIVATE_CONVERSATION_BODY' },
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
    buildTurnTerminalCard({
      sessionTitle: sensitiveTitle,
      turnTerminal: {
        sessionId: 's-sec',
        turnId: 't-sec',
        status: 'completed',
        role: 'standalone',
        finalText: (sensitiveTitle + '\n').repeat(15),
      },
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
    payload: { tabId: 'tab-local', active: true },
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
  assert.ok(patchedText.includes('主控'), 'card must show actual settled target');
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

test('Feishu terminal cards fold long Markdown and truncate by serialized UTF-8 bytes', async () => {
  const { buildTurnTerminalCard } = await import('../src/index.ts');
  const render = (finalText: string) => {
    const card = buildTurnTerminalCard({
      sessionTitle: 'Review',
      turnTerminal: {
        sessionId: 's',
        turnId: 't',
        status: 'completed',
        role: 'coordinator',
        finalText,
      },
    });
    assert.equal(card.schema, '2.0');
    assert.deepEqual(card.config, {
      wide_screen_mode: true,
      update_multi: true,
      enable_forward: false,
    });
    assert.ok(Buffer.byteLength(JSON.stringify(card), 'utf8') <= 22_000);
    const { elements } = card.body as {
      elements: Array<{
        tag: string;
        content: string;
        expanded?: boolean;
        elements?: Array<{ tag: string; content: string }>;
      }>;
    };
    return elements;
  };

  const short = '**OK**\n'.repeat(11).padEnd(600, '文');
  const direct = render(short);
  assert.equal(direct.length, 2);
  assert.deepEqual(direct[0], { tag: 'markdown', content: short });
  for (const long of ['文'.repeat(601), '行\n'.repeat(12) + '结束']) {
    const [preview, panel] = render(long);
    assert.equal(preview.tag, 'markdown');
    assert.ok(preview.content.length < long.length);
    assert.equal(panel.tag, 'collapsible_panel');
    assert.equal(panel.expanded, false);
    assert.deepEqual(panel.elements, [{ tag: 'markdown', content: long }]);
  }

  const notice = '\n\n> 内容较长，其余部分请到 Pier 查看。';
  const line = JSON.stringify({ text: '中文🙂 and "quotes" and a backslash \\' }) + '\n';
  const fenced = '```json\n' + line.repeat(1_000) + '```';
  const clipped = render(fenced)[1].elements![0].content;
  assert.ok(clipped.startsWith('```json\n' + line));
  assert.ok(clipped.endsWith(line + '```' + notice));
  assert.equal(clipped.match(/```/g)?.length, 2);

  const singleLine = '中文"\\🙂'.repeat(6_000);
  const unbroken = render(singleLine)[1].elements![0].content;
  assert.ok(unbroken.endsWith(notice));
  const prefix = unbroken.slice(0, -notice.length);
  assert.ok(prefix.length > 600 && singleLine.startsWith(prefix));
  assert.doesNotMatch(prefix, /[\uD800-\uDBFF]$/u);

  const inlineSecret = 'EXAMPLE_ONLY_ordinary1234';
  const querySecret = 'EXAMPLE_ONLY_second5678';
  const hashSecret = 'ab#EXAMPLE_ONLY_hash9012';
  const secretMarkdown =
    'Run `API_KEY=' +
    inlineSecret +
    '` with {"password":"' +
    hashSecret +
    '"} and open [callback](https://example.com/cb?access_token=' +
    inlineSecret +
    '&api_key=' +
    querySecret +
    '#done).';
  for (const body of [secretMarkdown, secretMarkdown + '\n' + '明细行\n'.repeat(15)]) {
    const card = buildTurnTerminalCard({
      sessionTitle: 'Credentials check',
      turnTerminal: {
        sessionId: 's-cred',
        turnId: 't-cred',
        status: 'completed',
        role: 'standalone',
        finalText: body,
      },
    });
    const serialized = JSON.stringify(card);
    assert.ok(!serialized.includes(inlineSecret), 'inline/query secret leaked in card');
    assert.ok(!serialized.includes(querySecret), 'second query secret leaked in card');
    assert.ok(!serialized.includes(hashSecret), 'quoted password containing # leaked in card');
    assert.ok(
      serialized.includes('`API_KEY=[REDACTED]`'),
      'inline code backticks must be preserved',
    );
    assert.ok(
      serialized.includes('\\"password\\":\\"[REDACTED]\\"'),
      'quoted JSON password must preserve closing quote',
    );
    assert.ok(
      serialized.includes(
        '[callback](https://example.com/cb?access_token=[REDACTED]&api_key=[REDACTED]#done)',
      ),
      'markdown link and query delimiters must be preserved',
    );
  }
});

test('replayed remote terminal events from before Hub activation are ignored while live turns push', async (t) => {
  let nowMs = 1_750_000_000_000;
  const h = await createHarness({
    feishuAppId: 'cli',
    feishuAppSecret: 'test',
    now: () => nowMs,
  });
  t.after(() => h.cleanup());
  bindFeishu(h.handle.store);

  const remoteSessionId = 'device.00000000-0000-4000-8000-000000000001.codex.src.remote-1';
  h.detailsBySession.set(
    remoteSessionId,
    makeDetail(remoteSessionId, 'idle', {
      turns: [
        { id: 't-offline', status: 'completed' },
        { id: 't-live', status: 'completed' },
      ],
      messages: [
        { id: 'm1', role: 'assistant', turnId: 't-offline', text: 'OFFLINE_HISTORICAL_REPLY' },
        { id: 'm2', role: 'assistant', turnId: 't-live', text: 'LIVE_POST_RESTART_REPLY' },
      ],
    }),
  );

  // Simulate Node replaying an unacknowledged turn that completed 5s before Hub activated.
  await h.emitBatch([
    {
      type: 'turn.completed',
      sessionId: remoteSessionId,
      turnId: 't-offline',
      source: 'native',
      observedAt: new Date(nowMs - 5_000).toISOString(),
    },
  ]);
  const cards = h.transports[0]!.sentCards;
  assert.equal(cards.length, 0, 'pre-activation replayed remote turn must never push');

  // A live turn observed after Hub activation pushes normally.
  nowMs += 2_000;
  await h.emitBatch([
    {
      type: 'turn.completed',
      sessionId: remoteSessionId,
      turnId: 't-live',
      source: 'native',
      observedAt: new Date(nowMs).toISOString(),
    },
  ]);
  assert.equal(cards.length, 1);
  const json = JSON.stringify(cards[0]!.card);
  assert.ok(json.includes('LIVE_POST_RESTART_REPLY'));
  assert.ok(!json.includes('OFFLINE_HISTORICAL_REPLY'));
});
