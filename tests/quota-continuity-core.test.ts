import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import type {
  Adapter,
  CreateCatalogSnapshot,
  Detail,
  Message,
  NativeChange,
  NativeSession,
  PierEvent,
  ReplyModels,
  ReplySettings,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import type { PierPlugin, SessionCreatedInfo } from '../packages/core/src/plugin.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { QuotaExhaustionStore } from '../apps/daemon/src/quota-exhaustion.ts';
import { RoutingService } from '../apps/daemon/src/routing/service.ts';
import { SqliteRoutingPreferenceStore } from '../apps/daemon/src/routing/preference-store.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

test('QuotaExhaustionStore persists across restarts, auto-expires, and clears on recovery', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-exhaustion-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let now = Date.parse('2026-12-22T10:00:00.000Z');
  const store1 = new QuotaExhaustionStore(dir, { clock: () => now });
  const recorded = store1.record({
    agent: 'codex',
    providerId: 'native',
    resetsAt: '2026-12-22T12:00:00.000Z',
    code: 'usage_limit_exceeded',
    detail: 'You hit your usage limit',
  });
  assert.equal(recorded.expiresAt, '2026-12-22T12:00:00.000Z');

  // Bounded 15-minute window when resetsAt is omitted.
  const noReset = store1.record({
    agent: 'claude',
    providerId: 'proxy-a',
    detail: 'Credit balance is too low',
  });
  assert.equal(noReset.expiresAt, '2026-12-22T10:15:00.000Z');
  store1.close();

  // Reopen a fresh store instance to prove SQLite persistence.
  const store2 = new QuotaExhaustionStore(dir, { clock: () => now });
  t.after(() => store2.close());
  assert.equal(store2.listActive().length, 2);
  assert.equal(store2.getActive('codex', 'native')?.resetsAt, '2026-12-22T12:00:00.000Z');

  // Advance clock past the 15-minute window: claude/proxy-a auto-expires, codex/native stays active.
  now = Date.parse('2026-12-22T10:16:00.000Z');
  assert.equal(store2.getActive('claude', 'proxy-a'), undefined);
  assert.ok(store2.getActive('codex', 'native'));

  // Successful turn clears the channel exhaustion immediately.
  assert.equal(store2.clear('codex', 'native'), true);
  assert.equal(store2.getActive('codex', 'native'), undefined);
});

test('RoutingService avoids exhausted channels automatically while preserving explicit selection', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-routing-exhaustion-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const codexCatalog: ReplyModels = {
    models: [{ id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', isDefault: true, efforts: [] }],
  };
  const claudeCatalog: ReplyModels = {
    models: [{ id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', isDefault: true, efforts: [] }],
  };
  const makeAdapter = (agent: string, catalog: ReplyModels): Adapter => ({
    agent,
    async list() {
      return [];
    },
    async lookup() {
      throw new Error('not_found');
    },
    async read() {
      throw new Error('not_found');
    },
    async create() {
      return { nativeId: `${agent}-new` };
    },
    async createModels() {
      return catalog;
    },
    async send(nativeId) {
      return { nativeId };
    },
  });

  const service = new PierService(
    [
      { adapter: makeAdapter('codex', codexCatalog), source: 'codex-src' },
      { adapter: makeAdapter('claude', claudeCatalog), source: 'claude-src' },
    ],
    () => true,
  );
  const providerStore = new ProviderStore(join(dir, 'providers'), {});
  const prefStore = new SqliteRoutingPreferenceStore(dir);
  let now = Date.parse('2026-12-22T10:00:00.000Z');
  const exhaustions = new QuotaExhaustionStore(dir, { clock: () => now });
  t.after(async () => {
    exhaustions.close();
    await prefStore.close();
    await providerStore.close();
  });

  const routing = new RoutingService({
    stateDir: dir,
    localDeviceId: 'local-dev',
    service,
    providerStore,
    quotaExhaustions: exhaustions,
    preferenceStore: prefStore,
    quotaOverviewProviders: [],
    scopeAuthorizers: [],
    getPrincipal: () => undefined,
    isRemoteDevice: () => false,
    assertDeviceOwner: async () => undefined,
    requireAdmin: () => undefined,
    clock: () => now,
  });

  // Mark claude/native as exhausted (claude sorts ahead of codex alphabetically).
  exhaustions.record({
    agent: 'claude',
    providerId: 'native',
    resetsAt: '2026-12-22T12:00:00.000Z',
    code: 'usage_limit_exceeded',
  });

  // Auto-routing avoids claude/native and picks healthy codex/native with explicit reason.
  const autoDecision = await routing.recommend(undefined, {
    operation: 'create',
    target: { cwd: dir },
  });
  assert.equal(autoDecision.status, 'recommended');
  assert.equal(autoDecision.agent, 'codex');
  assert.ok(
    autoDecision.reasons.includes('avoided_exhausted_channel'),
    `expected avoided_exhausted_channel in ${JSON.stringify(autoDecision.reasons)}`,
  );

  // Explicit user selection of exhausted channel is NOT blocked or tampered with.
  const explicitDecision = await routing.recommend(undefined, {
    operation: 'create',
    target: { cwd: dir },
    explicit: { agent: 'claude', provider: 'native' },
  });
  assert.equal(explicitDecision.status, 'recommended');
  assert.equal(explicitDecision.agent, 'claude');
  assert.equal(explicitDecision.settings?.provider, 'native');
  assert.ok(
    explicitDecision.reasons.includes('channel_quota_exhausted'),
    `expected channel_quota_exhausted in ${JSON.stringify(explicitDecision.reasons)}`,
  );

  // When ALL auto-routable channels are exhausted, auto-routing blocks explicitly.
  exhaustions.record({ agent: 'codex', providerId: 'native', code: 'usage_limit_exceeded' });
  const allBlocked = await routing.recommend(undefined, {
    operation: 'create',
    target: { cwd: dir },
  });
  assert.equal(allBlocked.status, 'blocked');
  assert.deepEqual(allBlocked.reasons, ['quota_exhausted']);

  // Clearing claude/native immediately restores recommendation.
  exhaustions.clear('claude', 'native');
  const recovered = await routing.recommend(undefined, {
    operation: 'create',
    target: { cwd: dir },
  });
  assert.equal(recovered.status, 'recommended');
  assert.equal(recovered.agent, 'claude');
});

test('Daemon surfaces Detail.lastFailure, EventStore session.failed, GET /api/create/catalog exhaustion, and switch-runtime lineage + permission inheritance', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-continuity-http-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sourceNativeId = '11111111-1111-4111-8111-111111111111';
  let notifyCodex: ((change: NativeChange) => void) | undefined;
  let codexFailed = true;
  const createdRequests: Array<{
    agent: string;
    cwd: string;
    text: string;
    settings?: ReplySettings;
  }> = [];
  const createdLineageEvents: SessionCreatedInfo[] = [];
  const observedEvents: PierEvent[] = [];

  const codexSession = (): NativeSession => ({
    nativeId: sourceNativeId,
    title: 'Codex Quota Task',
    cwd: dir,
    updatedAt: '2026-12-22T10:00:00.000Z',
    activity: { state: codexFailed ? 'failed' : 'idle' },
  });

  const failedMessages: Message[] = [
    {
      id: 'm1',
      turnId: 'turn-1',
      role: 'user',
      text: '实现新模块并跑测试',
      at: '2026-12-22T09:59:00.000Z',
    },
    {
      id: 'm2',
      turnId: 'turn-1',
      role: 'system',
      nativeType: 'turn/failed',
      text: '本轮执行失败',
      at: '2026-12-22T10:00:00.000Z',
      presentation: {
        kind: 'notice',
        title: '本轮执行失败',
        status: 'failed',
        detail: {
          code: 'usage_limit_exceeded',
          message: 'You’ve hit your usage limit. Try again at Dec 27th, 2026 11:47 AM UTC.',
        },
      },
    },
  ];

  const codexAdapter: Adapter = {
    agent: 'codex',
    supportedWireApis: ['openai-responses'],
    async list() {
      return [codexSession()];
    },
    async lookup() {
      return codexSession();
    },
    async read() {
      return {
        session: codexSession(),
        messages: codexFailed
          ? failedMessages
          : [
              ...failedMessages,
              {
                id: 'm3',
                turnId: 'turn-2',
                role: 'assistant',
                text: 'Recovered ok',
                at: '2026-12-22T10:05:00.000Z',
              },
            ],
        turns: codexFailed
          ? [{ id: 'turn-1', status: 'failed' }]
          : [
              { id: 'turn-1', status: 'failed' },
              { id: 'turn-2', status: 'completed' },
            ],
        replySelection: { permissionMode: 'read-only' },
        access: { mode: 'reply' },
      };
    },
    async permissionModes() {
      return [
        { id: 'read-only', label: 'Read Only', description: 'Read-only access' },
        { id: 'workspace-write', label: 'Auto', description: 'Workspace write access' },
      ];
    },
    async observe(listener) {
      notifyCodex = listener;
      return () => {
        notifyCodex = undefined;
      };
    },
    async create(cwd, text, _images, settings) {
      createdRequests.push({ agent: 'codex', cwd, text, settings });
      return { nativeId: 'codex-created-1' };
    },
    async send(nativeId) {
      return { nativeId };
    },
  };

  const claudeAdapter: Adapter = {
    agent: 'claude',
    async list() {
      return [];
    },
    async lookup() {
      throw new Error('not_found');
    },
    async read() {
      throw new Error('not_found');
    },
    async permissionModes() {
      return [
        { id: 'plan', label: 'Plan (Read Only)', description: 'Read-only planning mode' },
        { id: 'acceptEdits', label: 'Accept Edits', description: 'Accept edits automatically' },
      ];
    },
    async create(cwd, text, _images, settings) {
      createdRequests.push({ agent: 'claude', cwd, text, settings });
      return { nativeId: 'claude-created-1' };
    },
    async send(nativeId) {
      return { nativeId };
    },
  };

  const observerPlugin: PierPlugin = {
    protocolVersion: 1,
    id: 'test-continuity-observer',
    name: 'Test Continuity Observer',
    server(host) {
      host.onSessionCreated((info) => {
        createdLineageEvents.push(info);
      });
      host.onEvent((event) => {
        observedEvents.push(event);
      });
    },
  };

  const providers = new ProviderStore(join(dir, 'providers'), {});
  providers.upsert({
    id: 'backup-proxy',
    label: 'Backup Proxy',
    wireApi: 'openai-responses',
    baseUrl: 'http://127.0.0.1:9',
    agents: ['codex'],
  });

  const service = new PierService(
    [
      { adapter: codexAdapter, source: 'codex-main' },
      { adapter: claudeAdapter, source: 'claude-main' },
    ],
    () => true,
  );
  const journal = new SendJournal(join(dir, 'journal'));
  const server = buildServer({
    service,
    journal,
    providers,
    plugins: [observerPlugin],
  });
  const base = await server.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => server.close());

  const headers = {
    Authorization: `Bearer ${journal.token}`,
    'Content-Type': 'application/json',
  };
  const sourceId = (await service.list()).sessions[0]!.id;

  // Wait for observer to collect the initial failed session and emit session.failed.
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (observedEvents.some((ev) => ev.type === 'session.failed' && ev.sessionId === sourceId)) {
      break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }

  // 1) GET /api/sessions/:id returns structured Detail.lastFailure & session.lastFailure.
  const detailRes = await fetch(`${base}/api/sessions/${encodeURIComponent(sourceId)}`, {
    headers,
  });
  assert.equal(detailRes.status, 200);
  const detail = (await detailRes.json()) as Detail;
  assert.equal(detail.lastFailure?.kind, 'quota_exhausted');
  assert.equal(detail.lastFailure?.code, 'usage_limit_exceeded');
  assert.equal(detail.lastFailure?.resetsAt, '2026-12-27T11:47:00.000Z');
  assert.equal(detail.session.lastFailure?.kind, 'quota_exhausted');

  // 2) EventStore emitted session.failed with structured lastFailure in payload.
  const failedEvent = observedEvents.find(
    (ev) => ev.type === 'session.failed' && ev.sessionId === sourceId,
  );
  assert.ok(failedEvent, 'expected session.failed event');
  assert.equal(failedEvent.lastFailure?.kind, 'quota_exhausted');
  assert.equal(
    (failedEvent.payload?.lastFailure as { resetsAt?: string } | undefined)?.resetsAt,
    '2026-12-27T11:47:00.000Z',
  );

  // 3) GET /api/create/catalog exposes codex/native exhaustion while backup-proxy & claude stay healthy.
  const catalogRes = await fetch(`${base}/api/create/catalog`, { headers });
  assert.equal(catalogRes.status, 200);
  const catalog = (await catalogRes.json()) as CreateCatalogSnapshot;
  const codexNative = catalog.channels.find(
    (ch) => ch.agent === 'codex' && ch.providerId === 'native',
  );
  const codexBackup = catalog.channels.find(
    (ch) => ch.agent === 'codex' && ch.providerId === 'backup-proxy',
  );
  const claudeNative = catalog.channels.find(
    (ch) => ch.agent === 'claude' && ch.providerId === 'native',
  );
  assert.equal(codexNative?.exhaustion?.resetsAt, '2026-12-27T11:47:00.000Z');
  assert.equal(codexBackup?.exhaustion, undefined);
  assert.equal(claudeNative?.exhaustion, undefined);

  // 4) POST /api/sessions with sourceSessionId + lineageKind: 'switch-runtime' + mentions:
  //    inherits source read-only permission mapped to claude's 'plan' without escalating!
  const createRes = await fetch(`${base}/api/sessions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      agent: 'claude',
      cwd: dir,
      text: '请接续 @Codex Quota Task 的工作',
      requestId: randomUUID(),
      sourceSessionId: sourceId,
      lineageKind: 'switch-runtime',
      mentions: [{ sessionId: sourceId, title: 'Codex Quota Task', mode: 'summary' }],
    }),
  });
  assert.equal(createRes.status, 200);
  assert.equal(createdRequests.length, 1);
  assert.equal(createdRequests[0]!.agent, 'claude');
  assert.equal(createdRequests[0]!.settings?.permissionMode, 'plan');
  assert.match(createdRequests[0]!.text, /<pier-mentions>/);
  assert.ok(createdRequests[0]!.text.includes(`id=${sourceId}`));

  assert.equal(createdLineageEvents.length, 1);
  assert.equal(createdLineageEvents[0]!.sourceSessionId, sourceId);
  assert.equal(createdLineageEvents[0]!.lineageKind, 'switch-runtime');

  // 5) When a turn subsequently completes on codex/native, channel exhaustion clears automatically.
  codexFailed = false;
  notifyCodex?.({
    nativeId: sourceNativeId,
    scope: 'session',
    transition: { type: 'turn.completed', turnId: 'turn-2' },
  });
  const clearDeadline = Date.now() + 5000;
  while (Date.now() < clearDeadline) {
    const res = await fetch(`${base}/api/create/catalog`, { headers });
    const snap = (await res.json()) as CreateCatalogSnapshot;
    const ch = snap.channels.find((c) => c.agent === 'codex' && c.providerId === 'native');
    if (!ch?.exhaustion) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const finalCatalog = (await (
    await fetch(`${base}/api/create/catalog`, { headers })
  ).json()) as CreateCatalogSnapshot;
  assert.equal(
    finalCatalog.channels.find((c) => c.agent === 'codex' && c.providerId === 'native')?.exhaustion,
    undefined,
  );
});
