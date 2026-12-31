import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  PierError,
  type Adapter,
  type ForkAdapterOptions,
  type NativeSession,
  type ReplySettings,
  type Session,
} from '../packages/core/src/index.ts';
import { PierService, runtimeSourcePrefix } from '../packages/core/src/service.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import { configuration } from '../apps/daemon/src/config.ts';
import { createCoreCliProgram } from '../apps/daemon/src/cli-program.ts';
import { DeviceHub, remoteSession } from '../apps/daemon/src/device-hub.ts';
import { handleDeviceSessionUpsert } from '../apps/daemon/src/device-hub-session-upsert.ts';
import { DeviceNode } from '../apps/daemon/src/device-node.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { connection } from '../apps/daemon/src/device-wire.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { adapterMethods, type BrokerBinding } from '../apps/daemon/src/runtime-broker-protocol.ts';
import { buildBrokerCall, createBrokerProxy } from '../apps/daemon/src/runtime-broker-proxy.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

class MockRuntimeAdapter implements Adapter {
  readonly agent: string;
  readonly supportsPierMcp = true;
  readonly supportsDisallowedTools?: boolean;
  readonly sessions = new Map<string, NativeSession>();
  listCalls = 0;
  lookupCalls: string[] = [];
  hintCalls: Readonly<Record<string, string>>[] = [];
  createCalls: Array<{ cwd: string; text: string; settings?: ReplySettings }> = [];
  forkCalls: Array<{ nativeId: string; options: ForkAdapterOptions }> = [];
  sendCalls: Array<{ nativeId: string; text: string; settings?: ReplySettings }> = [];
  private readonly enableResolveHint: boolean;

  constructor(options: {
    agent: string;
    supportsDisallowedTools?: boolean;
    enableResolveHint?: boolean;
  }) {
    this.agent = options.agent;
    this.supportsDisallowedTools = options.supportsDisallowedTools;
    this.enableResolveHint = options.enableResolveHint ?? false;
    if (this.enableResolveHint) {
      this.resolveNativeSession = async (hint: Readonly<Record<string, string>>) => {
        this.hintCalls.push(hint);
        const byTitle = hint.title;
        const byId = hint.id;
        for (const session of this.sessions.values()) {
          if (byId && session.nativeId === byId) return session;
          if (byTitle && session.title === byTitle) return session;
        }
        return undefined;
      };
    }
  }

  resolveNativeSession?: (
    hint: Readonly<Record<string, string>>,
  ) => Promise<NativeSession | undefined>;

  seed(nativeId: string, cwd: string, title = `Session ${nativeId}`) {
    this.sessions.set(nativeId, {
      nativeId,
      title,
      cwd,
      updatedAt: '2026-12-23T09:00:00.000Z',
      activity: { state: 'idle' },
    });
  }

  async list(): Promise<NativeSession[]> {
    this.listCalls += 1;
    return [...this.sessions.values()];
  }

  async lookup(nativeId: string): Promise<NativeSession> {
    this.lookupCalls.push(nativeId);
    const found = this.sessions.get(nativeId);
    if (!found) throw new PierError('session_not_found', '会话不存在。', 404);
    return found;
  }

  async read(nativeId: string) {
    const session = await this.lookup(nativeId);
    return {
      session,
      messages: [],
      access: { mode: 'reply' as const },
      canFork: true,
      canConfigureReply: true,
    };
  }

  async permissionModes() {
    return [
      { id: 'read-only', label: 'Read Only', description: 'Read only' },
      { id: 'ask', label: 'Ask', description: 'Ask before writes', isDefault: true },
      { id: 'auto', label: 'Auto', description: 'Auto edits' },
    ];
  }

  async create(cwd: string, text: string, _images?: readonly unknown[], settings?: ReplySettings) {
    this.createCalls.push({ cwd, text, settings });
    const nativeId = `created-${this.createCalls.length}`;
    this.seed(nativeId, cwd, 'Created Session');
    return { nativeId };
  }

  async fork(nativeId: string, options: ForkAdapterOptions) {
    this.forkCalls.push({ nativeId, options });
    const parent = await this.lookup(nativeId);
    const childId = `forked-${this.forkCalls.length}`;
    this.seed(childId, parent.cwd, 'Forked Session');
    return { nativeId: childId };
  }

  async send(
    nativeId: string,
    text: string,
    _images?: readonly unknown[],
    settings?: ReplySettings,
  ) {
    this.sendCalls.push({ nativeId, text, settings });
    return { nativeId };
  }
}

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(20);
  }
  throw new Error('Timed out waiting for condition');
}

async function setupPairedHubAndNode(
  t: TestContext,
  options: {
    supportsDisallowedTools?: boolean;
    enableResolveHint?: boolean;
    includeUnsupportedAgent?: boolean;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'pier-resolve-policy-'));
  const workDir = join(root, 'work');
  const hubDir = join(root, 'hub');
  const nodeDir = join(root, 'node');
  await import('node:fs/promises').then((fs) => fs.mkdir(workDir, { recursive: true }));

  const codexAdapter = new MockRuntimeAdapter({
    agent: 'codex',
    supportsDisallowedTools: options.supportsDisallowedTools ?? true,
    enableResolveHint: options.enableResolveHint ?? true,
  });
  const plainAdapter = new MockRuntimeAdapter({
    agent: 'plain',
    supportsDisallowedTools: false,
    enableResolveHint: false,
  });

  const nodeBindings = [
    { adapter: codexAdapter, source: join(nodeDir, 'codex-home') },
    ...(options.includeUnsupportedAgent
      ? [{ adapter: plainAdapter, source: join(nodeDir, 'plain-home') }]
      : []),
  ];

  const hubJournal = new SendJournal(hubDir);
  const hubStore = new DevicesStore(hubDir, 'center-hub');
  const hub = new DeviceHub(hubStore);
  const hubEvents = new EventStore(hubDir);
  const hubService = new FederatedService([], () => true, hub, hubJournal);
  const hubServer = buildServer({
    service: hubService,
    journal: hubJournal,
    events: hubEvents,
    hub,
  });
  const hubUrl = await hubServer.listen({ host: '127.0.0.1', port: 0 });
  const hubClient = new PierClient({ baseUrl: hubUrl, token: hubJournal.token });

  const nodeJournal = new SendJournal(nodeDir);
  const nodeStore = new DevicesStore(nodeDir, 'worker-node');
  const nodeEvents = new EventStore(nodeDir);
  const nodeService = new PierService(nodeBindings, () => true, { roots: [workDir] });
  const node = new DeviceNode(nodeStore, nodeService, nodeJournal);
  const nodeServer = buildServer({
    service: nodeService,
    journal: nodeJournal,
    events: nodeEvents,
    node,
  });
  const nodeUrl = await nodeServer.listen({ host: '127.0.0.1', port: 0 });
  const nodeClient = new PierClient({ baseUrl: nodeUrl, token: nodeJournal.token });

  const pairToken = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
  const enrolled = hubStore.enroll(nodeStore.id, nodeStore.name, pairToken);
  nodeStore.join({ id: enrolled.hubId, origin: hubUrl, token: pairToken });
  await node.start();
  await waitFor(() => hub.online(nodeStore.id) && node.status() === 'connected');

  t.after(async () => {
    await node.close();
    await nodeServer.close();
    await hubServer.close();
    nodeEvents.close();
    hubEvents.close();
    nodeJournal.close();
    hubJournal.close();
    nodeStore.close();
    hubStore.close();
    await rm(root, { recursive: true, force: true });
  });

  return {
    root,
    workDir,
    codexAdapter,
    plainAdapter,
    hub: {
      store: hubStore,
      hub,
      events: hubEvents,
      service: hubService,
      server: hubServer,
      client: hubClient,
      url: hubUrl,
    },
    node: {
      store: nodeStore,
      node,
      events: nodeEvents,
      service: nodeService,
      server: nodeServer,
      client: nodeClient,
      url: nodeUrl,
      codexSource: join(nodeDir, 'codex-home'),
    },
  };
}

test('POST /api/sessions/resolve covers nativeId, hint, 409, 404, 400, 403, and single-row upsert without list()', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-resolve-local-'));
  const workDir = join(root, 'work');
  await import('node:fs/promises').then((fs) => fs.mkdir(workDir, { recursive: true }));

  const codex = new MockRuntimeAdapter({
    agent: 'codex',
    supportsDisallowedTools: true,
    enableResolveHint: true,
  });
  const plain = new MockRuntimeAdapter({
    agent: 'plain',
    supportsDisallowedTools: false,
    enableResolveHint: false,
  });
  plain.seed('plain-1', workDir, 'Plain Target');

  const journal = new SendJournal(root);
  const store = new DevicesStore(root, 'local-box');
  const hub = new DeviceHub(store);
  const events = new EventStore(root);
  const service = new PierService(
    [
      { adapter: codex, source: join(root, 'codex-src') },
      { adapter: plain, source: join(root, 'plain-src') },
    ],
    () => true,
    { roots: [workDir] },
  );
  const server = buildServer({
    service,
    journal,
    events,
    hub,
    policy: {
      resolvePrincipal: (req) =>
        req.headers.authorization === 'Bearer user-scoped-token-1234'
          ? { id: 'user-1', role: 'user' }
          : undefined,
    },
  });
  await server.ready();
  t.after(async () => {
    await server.close();
    events.close();
    journal.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  // Wait for initial background startup scan to settle, then seed new sessions so resolve performs
  // genuine single-row catalog upserts without calling adapter.list().
  await waitFor(() => codex.listCalls >= 1 && events.directoryRevision() >= 1);
  codex.seed('sess-direct-1', workDir, 'Direct Lookup Target');
  codex.seed('sess-hint-2', workDir, 'Hint Lookup Target');
  const expectedPrefix = runtimeSourcePrefix('codex', join(root, 'codex-src'));
  const expectedId = `${expectedPrefix}.sess-direct-1`;
  assert.equal(
    events.catalogAfter(0)?.list.sessions.some((s) => s.id === expectedId),
    false,
    'newly seeded session must not exist in catalog before resolve',
  );
  const listBefore = codex.listCalls;
  const dirRevBefore = events.directoryRevision();

  // 1. Direct nativeId resolve -> 200, no list(), catalog_revision & directory_revision advance
  const directRes = await server.inject({
    method: 'POST',
    url: '/api/sessions/resolve',
    headers: { authorization: `Bearer ${journal.token}` },
    payload: { agent: 'codex', nativeId: 'sess-direct-1' },
  });
  assert.equal(directRes.statusCode, 200);
  const directBody = directRes.json();
  assert.equal(directBody.sessionId, expectedId);
  assert.equal(directBody.nativeId, 'sess-direct-1');
  assert.equal(directBody.deviceId, store.id);
  assert.equal(directBody.federatedSessionId, remoteSession(store.id, expectedId));
  assert.equal(directBody.synced, false);
  assert.equal(directBody.syncMode, 'offline');
  assert.equal(directBody.session.title, 'Direct Lookup Target');
  assert.equal(codex.listCalls, listBefore, 'resolve by nativeId must never call adapter.list()');
  const dirRevAfterInsert = events.directoryRevision();
  assert.ok(dirRevAfterInsert > dirRevBefore, 'directory_revision must advance');
  const snapshot = events.catalogAfter(0);
  assert.ok(snapshot?.list.sessions.some((s) => s.id === expectedId));

  // 1b. Re-resolving an unchanged session preserves skip-write optimization (no revision churn)
  const repeatRes = await server.inject({
    method: 'POST',
    url: '/api/sessions/resolve',
    headers: { authorization: `Bearer ${journal.token}` },
    payload: { agent: 'codex', nativeId: 'sess-direct-1' },
  });
  assert.equal(repeatRes.statusCode, 200);
  assert.equal(codex.listCalls, listBefore);
  assert.equal(
    events.directoryRevision(),
    dirRevAfterInsert,
    'unchanged resolve must skip redundant catalog revision bump',
  );

  // 1c. Resolving an effective session update advances directory_revision and refreshes catalog
  codex.sessions.set('sess-direct-1', {
    nativeId: 'sess-direct-1',
    title: 'Direct Lookup Target Updated',
    cwd: workDir,
    updatedAt: '2026-12-23T09:05:00.000Z',
    activity: { state: 'idle' },
  });
  const updatedRes = await server.inject({
    method: 'POST',
    url: '/api/sessions/resolve',
    headers: { authorization: `Bearer ${journal.token}` },
    payload: { agent: 'codex', nativeId: 'sess-direct-1' },
  });
  assert.equal(updatedRes.statusCode, 200);
  assert.equal(codex.listCalls, listBefore);
  const dirRevAfterUpdate = events.directoryRevision();
  assert.ok(
    dirRevAfterUpdate > dirRevAfterInsert,
    'directory_revision must advance on effective session update',
  );
  assert.equal(
    events.catalogAfter(0)?.list.sessions.find((s) => s.id === expectedId)?.title,
    'Direct Lookup Target Updated',
  );

  // 2. Hint resolve -> calls resolveNativeSession, no list(), advances directory_revision
  const hintRes = await server.inject({
    method: 'POST',
    url: '/api/sessions/resolve',
    headers: { authorization: `Bearer ${journal.token}` },
    payload: { agent: 'codex', hint: { title: 'Hint Lookup Target' } },
  });
  assert.equal(hintRes.statusCode, 200);
  assert.equal(hintRes.json().nativeId, 'sess-hint-2');
  assert.equal(codex.listCalls, listBefore, 'resolve by hint must never call adapter.list()');
  assert.deepEqual(codex.hintCalls.at(-1), { title: 'Hint Lookup Target' });
  assert.ok(
    events.directoryRevision() > dirRevAfterUpdate,
    'directory_revision must advance on newly resolved hint session',
  );

  // 3. Adapter without resolveNativeSession -> 409 resolve_unsupported
  const unsupportedRes = await server.inject({
    method: 'POST',
    url: '/api/sessions/resolve',
    headers: { authorization: `Bearer ${journal.token}` },
    payload: { agent: 'plain', hint: { title: 'Plain Target' } },
  });
  assert.equal(unsupportedRes.statusCode, 409);
  assert.equal(unsupportedRes.json().error.code, 'resolve_unsupported');

  // 4. Missing session -> 404 session_not_found
  const missingNative = await server.inject({
    method: 'POST',
    url: '/api/sessions/resolve',
    headers: { authorization: `Bearer ${journal.token}` },
    payload: { agent: 'codex', nativeId: 'nonexistent-999' },
  });
  assert.equal(missingNative.statusCode, 404);
  assert.equal(missingNative.json().error.code, 'session_not_found');

  const missingHint = await server.inject({
    method: 'POST',
    url: '/api/sessions/resolve',
    headers: { authorization: `Bearer ${journal.token}` },
    payload: { agent: 'codex', hint: { title: 'Does Not Exist' } },
  });
  assert.equal(missingHint.statusCode, 404);
  assert.equal(missingHint.json().error.code, 'session_not_found');

  // 5. Invalid payloads -> 400 invalid_request
  const tooManyHints = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, 'v']));
  for (const badPayload of [
    { agent: 'codex' },
    { agent: 'codex', hint: {} },
    { agent: 'codex', hint: tooManyHints },
    { agent: 'codex', hint: { k: 'x'.repeat(513) } },
    { agent: 'INVALID AGENT!', nativeId: 'sess-direct-1' },
    { agent: 'codex', nativeId: 'sess-direct-1', unknownExtra: true },
  ]) {
    const res = await server.inject({
      method: 'POST',
      url: '/api/sessions/resolve',
      headers: { authorization: `Bearer ${journal.token}` },
      payload: badPayload,
    });
    assert.equal(res.statusCode, 400, `Expected 400 for ${JSON.stringify(badPayload)}`);
  }

  // 6. Non-admin user -> 403 forbidden
  const nonAdminRes = await server.inject({
    method: 'POST',
    url: '/api/sessions/resolve',
    headers: { authorization: 'Bearer user-scoped-token-1234' },
    payload: { agent: 'codex', nativeId: 'sess-direct-1' },
  });
  assert.equal(nonAdminRes.statusCode, 403);
  assert.equal(nonAdminRes.json().error.code, 'forbidden');
});

test('Real dual-end DeviceNode -> DeviceHub incremental session.upsert syncs in < 500ms and blocks cross-device tampering', async (t) => {
  const env = await setupPairedHubAndNode(t);

  // Seed a brand-new native session AFTER initial pairing handshake (so Hub does not have it yet)
  env.codexAdapter.seed('instant-new-1', env.workDir, 'Instant Upsert Session');
  const listCallsBefore = env.codexAdapter.listCalls;

  const startedAt = Date.now();
  const resolved = await env.node.client.resolveSession({
    agent: 'codex',
    nativeId: 'instant-new-1',
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(resolved.synced, true);
  assert.equal(resolved.syncMode, 'incremental');
  assert.equal(resolved.deviceId, env.node.store.id);
  assert.equal(resolved.federatedSessionId, remoteSession(env.node.store.id, resolved.sessionId));
  assert.ok(elapsedMs < 500, `Expected incremental resolve+sync < 500ms, took ${elapsedMs}ms`);
  assert.equal(
    env.codexAdapter.listCalls,
    listCallsBefore,
    'incremental resolve must not scan adapter.list()',
  );

  // Immediately visible on Hub catalog & cachedSession without waiting for poll
  const cached = await env.hub.hub.cachedSession(resolved.federatedSessionId);
  assert.ok(cached, 'Session must be immediately present in Hub cachedSession');
  assert.equal(cached.title, 'Instant Upsert Session');

  const hubCatalog = await env.hub.client.list();
  assert.ok(
    hubCatalog.sessions.some((s) => s.id === resolved.federatedSessionId),
    'Session must be immediately queryable from Hub GET /api/sessions',
  );

  // syncToHub: false skips Hub sync and reports offline
  env.codexAdapter.seed('local-only-2', env.workDir, 'Local Only');
  const localOnly = await env.node.client.resolveSession({
    agent: 'codex',
    nativeId: 'local-only-2',
    syncToHub: false,
  });
  assert.equal(localOnly.synced, false);
  assert.equal(localOnly.syncMode, 'offline');

  // Cross-device tamper protection on Hub session.upsert handler
  const forgedDeviceId = randomUUID();
  await assert.rejects(
    () =>
      handleDeviceSessionUpsert({
        deviceId: env.node.store.id,
        ready: true,
        store: env.hub.hub.store,
        events: env.hub
          .events as unknown as import('../apps/daemon/src/storage/event-types.ts').EventStorage,
        remoteSessionId: remoteSession,
        rawParams: {
          session: {
            ...resolved.session,
            device: { id: forgedDeviceId, name: 'Spoofed', online: true },
          },
        },
      }),
    (err: unknown) => err instanceof Error && err.message.includes('设备归属'),
  );
});

test('Legacy Hub without sessionUpsert capability falls back to catalog_pump and offline node returns offline', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-resolve-legacy-hub-'));
  const workDir = join(root, 'work');
  const hubDir = join(root, 'hub');
  const nodeDir = join(root, 'node');
  await import('node:fs/promises').then((fs) => fs.mkdir(workDir, { recursive: true }));

  const receivedCatalogs: Array<{ sessions: Session[] }> = [];
  const hubJournal = new SendJournal(hubDir);
  const hubStore = new DevicesStore(hubDir, 'legacy-hub');
  const legacyHub = new DeviceHub(hubStore);
  legacyHub.attach = async (_id, socket) => {
    const rpc = connection(socket);
    rpc.onRequest('catalog', async (params: unknown) => {
      receivedCatalogs.push(params as { sessions: Session[] });
      return { ok: true };
    });
    rpc.onRequest('events', async () => ({ cursor: 1 }));
    rpc.listen();
    await rpc.sendRequest('identity', {});
    // Simulate an older Hub that sends capabilities WITHOUT sessionUpsert
    await rpc.sendNotification('capabilities', { chunkedRpc: true, sendPermissionPolicy: true });
    await rpc.sendRequest('list', {});
    await rpc.sendNotification('ready', { hubId: hubStore.id });
  };
  const hubService = new FederatedService([], () => true, legacyHub, hubJournal);
  const hubServer = buildServer({ service: hubService, journal: hubJournal, hub: legacyHub });
  const legacyHubOrigin = await hubServer.listen({ host: '127.0.0.1', port: 0 });

  const adapter = new MockRuntimeAdapter({ agent: 'codex', enableResolveHint: true });
  const nodeJournal = new SendJournal(nodeDir);
  const nodeStore = new DevicesStore(nodeDir, 'legacy-worker');
  const nodeEvents = new EventStore(nodeDir);
  const nodeService = new PierService(
    [{ adapter, source: join(nodeDir, 'codex-src') }],
    () => true,
    { roots: [workDir] },
  );
  const node = new DeviceNode(nodeStore, nodeService, nodeJournal);
  const server = buildServer({
    service: nodeService,
    journal: nodeJournal,
    events: nodeEvents,
    node,
  });
  const nodeUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl: nodeUrl, token: nodeJournal.token });

  t.after(async () => {
    await node.close();
    await server.close();
    await hubServer.close();
    nodeEvents.close();
    nodeJournal.close();
    hubJournal.close();
    nodeStore.close();
    hubStore.close();
    await rm(root, { recursive: true, force: true });
  });

  // Before joining Hub -> offline
  adapter.seed('offline-1', workDir, 'Offline Session');
  const offlineRes = await client.resolveSession({ agent: 'codex', nativeId: 'offline-1' });
  assert.equal(offlineRes.synced, false);
  assert.equal(offlineRes.syncMode, 'offline');

  // Join legacy Hub -> catalog_pump fallback
  const pairToken = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
  const enrolled = hubStore.enroll(nodeStore.id, nodeStore.name, pairToken);
  nodeStore.join({ id: enrolled.hubId, origin: legacyHubOrigin, token: pairToken });
  await node.start();
  await waitFor(() => node.status() === 'connected');

  adapter.seed('legacy-2', workDir, 'Legacy Pump Target');
  const pumpRes = await client.resolveSession({ agent: 'codex', nativeId: 'legacy-2' });
  assert.equal(pumpRes.synced, true);
  assert.equal(pumpRes.syncMode, 'catalog_pump');
  assert.ok(
    receivedCatalogs.some((cat) => cat.sessions.some((s) => s.id === pumpRes.sessionId)),
    'Legacy Hub must receive session via immediate catalog_pump',
  );
});

test('pier resolve CLI invokes POST /api/sessions/resolve with native-id, hint, and --no-sync', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-resolve-cli-'));
  const workDir = join(root, 'work');
  await import('node:fs/promises').then((fs) => fs.mkdir(workDir, { recursive: true }));

  const adapter = new MockRuntimeAdapter({ agent: 'codex', enableResolveHint: true });
  adapter.seed('cli-sess-1', workDir, 'CLI Target');
  const journal = new SendJournal(root);
  const store = new DevicesStore(root, 'cli-box');
  const hub = new DeviceHub(store);
  const events = new EventStore(root);
  const service = new PierService([{ adapter, source: join(root, 'codex-src') }], () => true, {
    roots: [workDir],
  });
  const server = buildServer({ service, journal, events, hub });
  const url = await server.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await server.close();
    events.close();
    journal.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  const outputs: unknown[] = [];
  const client = new PierClient({ baseUrl: url, token: journal.token });
  const program = createCoreCliProgram({
    config: configuration({ PIER_PORT: '4477', PIER_STATE_DIR: root }),
    client: () => client,
    output: (value) => outputs.push(value),
    exitOverride: true,
  });

  await program.parseAsync(
    ['node', 'pier', 'resolve', '--agent', 'codex', '--native-id', 'cli-sess-1'],
    { from: 'node' },
  );
  const first = outputs.at(-1) as { nativeId: string; synced: boolean; syncMode: string };
  assert.equal(first.nativeId, 'cli-sess-1');
  assert.equal(first.synced, false);
  assert.equal(first.syncMode, 'offline');

  await program.parseAsync(
    [
      'node',
      'pier',
      'resolve',
      '--agent',
      'codex',
      '--hint',
      'title=CLI Target',
      '--hint',
      'extra=ok',
      '--no-sync',
    ],
    { from: 'node' },
  );
  const second = outputs.at(-1) as { nativeId: string; synced: boolean };
  assert.equal(second.nativeId, 'cli-sess-1');
  assert.equal(second.synced, false);
});

test('disallowedTools validates strictly, deduplicates preserving order, forwards locally & remotely, and fails closed with 409', async (t) => {
  const env = await setupPairedHubAndNode(t, {
    supportsDisallowedTools: true,
    includeUnsupportedAgent: true,
  });
  env.codexAdapter.seed('src-codex-1', env.workDir, 'Codex Source');
  env.plainAdapter.seed('src-plain-1', env.workDir, 'Plain Source');

  const resolvedCodex = await env.node.client.resolveSession({
    agent: 'codex',
    nativeId: 'src-codex-1',
  });
  const resolvedPlain = await env.node.client.resolveSession({
    agent: 'plain',
    nativeId: 'src-plain-1',
  });

  // 1. Validation errors -> 400
  const invalidLists = [
    ['Bash;rm'],
    ['x'.repeat(65)],
    Array.from({ length: 33 }, (_, i) => `Tool_${i}`),
  ];
  for (const badTools of invalidLists) {
    await assert.rejects(
      () =>
        env.node.client.create('codex', env.workDir, 'hello', randomUUID(), {
          settings: { disallowedTools: badTools },
        }),
      (err: unknown) => err instanceof PierClientError && err.status === 400,
    );
    await assert.rejects(
      () =>
        env.node.client.fork(resolvedCodex.sessionId, randomUUID(), {
          text: 'fork check',
          settings: { disallowedTools: badTools },
        }),
      (err: unknown) => err instanceof PierClientError && err.status === 400,
    );
  }

  // 2. Local create & fork on supporting adapter -> deduped & order-preserved
  await env.node.client.create('codex', env.workDir, 'local create', randomUUID(), {
    settings: { disallowedTools: ['Bash', 'Write', 'Bash', 'Edit.File:v1'] },
  });
  assert.deepEqual(env.codexAdapter.createCalls.at(-1)?.settings?.disallowedTools, [
    'Bash',
    'Write',
    'Edit.File:v1',
  ]);

  await env.node.client.fork(resolvedCodex.sessionId, randomUUID(), {
    text: 'local fork',
    settings: { disallowedTools: ['Write', 'Bash', 'Write'] },
  });
  assert.deepEqual(env.codexAdapter.forkCalls.at(-1)?.options.settings?.disallowedTools, [
    'Write',
    'Bash',
  ]);

  // 3. Federated remote create & remote fork on supporting adapter -> forwarded end-to-end
  await env.hub.client.createWorkspaceSession({
    deviceId: env.node.store.id,
    agent: 'codex',
    cwd: env.workDir,
    text: 'remote create',
    requestId: randomUUID(),
    settings: { disallowedTools: ['Bash', 'NotebookEdit', 'Bash'] },
  });
  assert.deepEqual(env.codexAdapter.createCalls.at(-1)?.settings?.disallowedTools, [
    'Bash',
    'NotebookEdit',
  ]);

  await env.hub.client.fork(resolvedCodex.federatedSessionId, randomUUID(), {
    text: 'remote fork',
    settings: { disallowedTools: ['Bash', 'Write', 'Bash'] },
  });
  assert.deepEqual(env.codexAdapter.forkCalls.at(-1)?.options.settings?.disallowedTools, [
    'Bash',
    'Write',
  ]);

  // 4. Fail-closed on unsupported adapter (local create/fork + remote create/fork -> 409 tool_policy_unsupported)
  const plainCreateCountBefore = env.plainAdapter.createCalls.length;
  const plainForkCountBefore = env.plainAdapter.forkCalls.length;

  await assert.rejects(
    () =>
      env.node.client.create('plain', env.workDir, 'blocked local create', randomUUID(), {
        settings: { disallowedTools: ['Bash'] },
      }),
    (err: unknown) =>
      err instanceof PierClientError &&
      err.status === 409 &&
      err.code === 'tool_policy_unsupported',
  );
  await assert.rejects(
    () =>
      env.node.client.fork(resolvedPlain.sessionId, randomUUID(), {
        text: 'blocked local fork',
        settings: { disallowedTools: ['Bash'] },
      }),
    (err: unknown) =>
      err instanceof PierClientError &&
      err.status === 409 &&
      err.code === 'tool_policy_unsupported',
  );
  await assert.rejects(
    () =>
      env.hub.client.createWorkspaceSession({
        deviceId: env.node.store.id,
        agent: 'plain',
        cwd: env.workDir,
        text: 'blocked remote create',
        requestId: randomUUID(),
        settings: { disallowedTools: ['Bash'] },
      }),
    (err: unknown) =>
      err instanceof PierClientError &&
      err.status === 409 &&
      err.code === 'tool_policy_unsupported',
  );
  await assert.rejects(
    () =>
      env.hub.client.fork(resolvedPlain.federatedSessionId, randomUUID(), {
        text: 'blocked remote fork',
        settings: { disallowedTools: ['Bash'] },
      }),
    (err: unknown) =>
      err instanceof PierClientError &&
      err.status === 409 &&
      err.code === 'tool_policy_unsupported',
  );

  assert.equal(
    env.plainAdapter.createCalls.length,
    plainCreateCountBefore,
    'Unsupported adapter.create must never be called when disallowedTools is non-empty',
  );
  assert.equal(
    env.plainAdapter.forkCalls.length,
    plainForkCountBefore,
    'Unsupported adapter.fork must never be called when disallowedTools is non-empty',
  );

  // 5. Omitted or empty disallowedTools: [] keeps 100% original behavior even on unsupported adapter
  await env.node.client.create('plain', env.workDir, 'empty tools ok', randomUUID(), {
    settings: { disallowedTools: [] },
  });
  assert.equal(env.plainAdapter.createCalls.at(-1)?.settings?.disallowedTools, undefined);

  await env.node.client.fork(resolvedPlain.sessionId, randomUUID(), {
    text: 'empty tools fork ok',
    settings: { disallowedTools: [] },
  });
  assert.equal(env.plainAdapter.forkCalls.at(-1)?.options.settings?.disallowedTools, undefined);
});

test('Remote fork uses Hub cachedSession and never triggers full service.list()', async (t) => {
  const env = await setupPairedHubAndNode(t);
  env.codexAdapter.seed('remote-fork-src', env.workDir, 'Remote Fork Source');
  const resolved = await env.node.client.resolveSession({
    agent: 'codex',
    nativeId: 'remote-fork-src',
  });

  let hubServiceListCalls = 0;
  const originalList = env.hub.service.list.bind(env.hub.service);
  env.hub.service.list = async () => {
    hubServiceListCalls += 1;
    return originalList();
  };

  const receipt = await env.hub.client.fork(resolved.federatedSessionId, randomUUID(), {
    text: 'fast remote fork',
  });
  assert.ok(receipt.sessionId);
  assert.equal(
    hubServiceListCalls,
    0,
    'Remote fork hot path must never invoke full FederatedService.list()',
  );
});

test('Runtime broker protocol and proxy preserve resolveNativeSession and supportsDisallowedTools', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-broker-resolve-'));
  const journal = new SendJournal(root);
  t.after(async () => {
    journal.close();
    await rm(root, { recursive: true, force: true });
  });

  assert.ok(adapterMethods.includes('resolveNativeSession'));
  const descriptor: BrokerBinding = {
    source: join(root, 'codex-src'),
    mcpSources: [],
    adapter: {
      agent: 'codex',
      supportsDisallowedTools: true,
    },
    methods: ['list', 'lookup', 'read', 'send', 'resolveNativeSession'],
  };
  const forwarded: Array<{ method: string; args: unknown[] }> = [];
  const { binding } = createBrokerProxy(descriptor, {
    observers: new Map(),
    hints: new Map(),
    call: async (b, method, args) => {
      const built = buildBrokerCall({
        binding: b,
        method,
        args,
        journal: journal as unknown as import('../apps/daemon/src/storage/types.ts').JournalStorage,
        servers: () => ({}),
      });
      forwarded.push({ method: built.call.method, args: built.call.args });
      return {
        value: {
          nativeId: 'broker-resolved-1',
          title: 'From Broker',
          cwd: root,
          updatedAt: '2026-12-23T09:00:00.000Z',
        },
      };
    },
  });

  assert.equal(binding.adapter.supportsDisallowedTools, true);
  assert.equal(typeof binding.adapter.resolveNativeSession, 'function');
  const resolved = await binding.adapter.resolveNativeSession!({ file: '/tmp/a.jsonl' });
  assert.equal(resolved?.nativeId, 'broker-resolved-1');
  assert.deepEqual(forwarded, [
    { method: 'resolveNativeSession', args: [{ file: '/tmp/a.jsonl' }] },
  ]);
});

test('P1-1: syncSession serializes strictly after an in-flight stale catalog pump so Hub never clobbers the resolved session', async (t) => {
  const env = await setupPairedHubAndNode(t);

  // Seed an earlier session and trigger a normal catalog pump whose Hub-side snapshot we pause in flight.
  env.codexAdapter.seed('stale-old-1', env.workDir, 'Earlier Session');
  const staleSession = await env.node.service.resolveSession({
    agent: 'codex',
    nativeId: 'stale-old-1',
  });

  const timeline: string[] = [];
  let releaseCatalog!: () => void;
  let markCatalogInFlight!: () => void;
  const catalogInFlight = new Promise<void>((resolve) => {
    markCatalogInFlight = resolve;
  });
  const catalogGate = new Promise<void>((resolve) => {
    releaseCatalog = resolve;
  });

  const originalSnapshot = env.hub.hub.store.snapshot.bind(env.hub.hub.store);
  let gated = false;
  env.hub.hub.store.snapshot = async (id, sessions, issues) => {
    if (!gated && sessions.some((s) => s.nativeId === 'stale-old-1')) {
      gated = true;
      timeline.push('catalog:start');
      markCatalogInFlight();
      await catalogGate;
      const result = await originalSnapshot(id, sessions, issues);
      timeline.push('catalog:end');
      return result;
    }
    return originalSnapshot(id, sessions, issues);
  };

  const originalUpsert = env.hub.hub.store.upsertSession.bind(env.hub.hub.store);
  env.hub.hub.store.upsertSession = async (id, session) => {
    if (session.nativeId === 'race-new-1') {
      timeline.push('session.upsert');
    }
    return originalUpsert(id, session);
  };

  // Trigger stale pump via local single-row upsert of the older session.
  env.node.events.upsertCatalogSession(staleSession);
  await catalogInFlight;

  // While the stale catalog RPC is paused in flight, resolve a brand-new session concurrently.
  env.codexAdapter.seed('race-new-1', env.workDir, 'Concurrent Newly Resolved');
  const resolvePromise = env.node.client.resolveSession({
    agent: 'codex',
    nativeId: 'race-new-1',
  });

  // Give the event loop a tick; session.upsert must wait behind the in-flight catalog pump.
  await delay(60);
  assert.deepEqual(
    timeline,
    ['catalog:start'],
    'session.upsert must not overtake an in-flight catalog pump',
  );

  // Release the stale catalog snapshot and await resolve completion.
  releaseCatalog();
  const resolved = await resolvePromise;
  assert.equal(resolved.synced, true);
  assert.equal(resolved.syncMode, 'incremental');
  assert.deepEqual(
    timeline,
    ['catalog:start', 'catalog:end', 'session.upsert'],
    'session.upsert must land strictly after the in-flight catalog pump settles',
  );

  // Confirm the newly resolved session is 100% preserved on the Hub (never clobbered by stale catalog).
  const cached = await env.hub.hub.cachedSession(resolved.federatedSessionId);
  assert.ok(cached, 'Newly resolved session must exist in Hub cache after stale catalog settles');
  assert.equal(cached.title, 'Concurrent Newly Resolved');
  const hubCatalog = await env.hub.client.list();
  assert.ok(hubCatalog.sessions.some((s) => s.id === resolved.federatedSessionId));
  assert.ok(
    hubCatalog.sessions.some((s) => s.id === remoteSession(env.node.store.id, staleSession.id)),
  );
});

test('P2-2 & P2-3: remote send normalizes disallowedTools (and fails closed), and session.upsert rejects malformed id/nativeId segments', async (t) => {
  const env = await setupPairedHubAndNode(t, {
    supportsDisallowedTools: true,
    includeUnsupportedAgent: true,
  });
  env.codexAdapter.seed('send-codex-1', env.workDir, 'Remote Send Codex');
  env.plainAdapter.seed('send-plain-1', env.workDir, 'Remote Send Plain');

  const codexResolved = await env.node.client.resolveSession({
    agent: 'codex',
    nativeId: 'send-codex-1',
  });
  const plainResolved = await env.node.client.resolveSession({
    agent: 'plain',
    nativeId: 'send-plain-1',
  });

  // Remote send to supporting adapter forwards deduplicated disallowedTools
  await env.hub.client.send(codexResolved.federatedSessionId, 'run check', randomUUID(), {
    settings: { disallowedTools: ['Bash', 'Write', 'Bash'] },
  });
  assert.deepEqual(env.codexAdapter.sendCalls.at(-1)?.settings?.disallowedTools, ['Bash', 'Write']);

  // Remote send to unsupported adapter fails closed with 409 tool_policy_unsupported
  const plainSendsBefore = env.plainAdapter.sendCalls.length;
  await assert.rejects(
    () =>
      env.hub.client.send(plainResolved.federatedSessionId, 'blocked send', randomUUID(), {
        settings: { disallowedTools: ['Bash'] },
      }),
    (err: unknown) =>
      err instanceof PierClientError &&
      err.status === 409 &&
      err.code === 'tool_policy_unsupported',
  );
  assert.equal(env.plainAdapter.sendCalls.length, plainSendsBefore);

  // Remote send with empty disallowedTools: [] collapses to absent and succeeds even on unsupported adapter
  await env.hub.client.send(plainResolved.federatedSessionId, 'empty ok', randomUUID(), {
    settings: { disallowedTools: [] },
  });
  assert.equal(env.plainAdapter.sendCalls.at(-1)?.settings?.disallowedTools, undefined);

  // P2-3: Strict 3-segment id/nativeId validation in handleDeviceSessionUpsert
  const baseSession = codexResolved.session;
  for (const malformed of [
    { ...baseSession, nativeId: 'other-native-id' },
    { ...baseSession, id: 'codex.0123456789abcdef01234567.prefix-send-codex-1' },
  ]) {
    await assert.rejects(
      () =>
        handleDeviceSessionUpsert({
          deviceId: env.node.store.id,
          ready: true,
          store: env.hub.hub.store,
          events: env.hub
            .events as unknown as import('../apps/daemon/src/storage/event-types.ts').EventStorage,
          remoteSessionId: remoteSession,
          rawParams: { session: malformed },
        }),
      (err: unknown) => err instanceof Error && err.message.includes('原生会话 ID 不一致'),
    );
  }
});
