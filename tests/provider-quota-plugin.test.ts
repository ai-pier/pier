import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type {
  QuotaTarget,
  QuotaView,
  SessionQuotaAttribution,
} from '../packages/core/src/index.ts';
import type {
  PierNodeMethodHandler,
  PierNodePluginHost,
  PierPluginDeviceInfo,
  PierPluginServerHost,
  PluginPostgresDatabaseContext,
} from '../packages/core/src/plugin.ts';
import { QuotaClient, buildSessionQuotaPath } from '../plugins/usage/src/quota-client.ts';
import {
  LIST_TIMEOUT_MS,
  QuotaFederation,
  REFRESH_TIMEOUT_MS,
} from '../plugins/usage/src/quota-federation.ts';
import {
  quotaRefreshParamsSchema,
  quotaTargetKey,
  quotaViewSchema,
  type QuotaNodeResponse,
  type QuotaSessionResponse,
} from '../plugins/usage/src/quota-model.ts';
import { registerQuotaNode } from '../plugins/usage/src/quota-node.ts';
import { registerQuotaRoutes, hideQuotaTarget } from '../plugins/usage/src/quota-routes.ts';
import { QuotaStore, type QuotaMirrorStore } from '../plugins/usage/src/quota-store.ts';
import { PostgresQuotaStore } from '../plugins/usage/src/quota-store-postgres.ts';

const require = createRequire(new URL('../plugins/usage/package.json', import.meta.url));
const Fastify = require('fastify') as () => {
  close(): Promise<void>;
  inject(input: { method: string; url: string }): Promise<{
    statusCode: number;
    json<T>(): T;
  }>;
};
const observedAt = '2026-12-18T01:00:00.000Z';
const now = Date.parse(observedAt);
function target(deviceId = 'node-a', generation = 'generation-a'): QuotaTarget {
  return {
    deviceId,
    sourceBindingId: 'runtime.012345678901234567890123',
    owner: { kind: 'runtime', agent: 'runtime' },
    quotaScopeId: 'scope-a',
    accountGeneration: generation,
  };
}
function view(deviceId = 'node-a'): QuotaView {
  const owner = target(deviceId);
  return {
    target: owner,
    current: {
      kind: 'available',
      snapshot: {
        version: 1,
        target: owner,
        label: 'Runtime subscription',
        observedAt,
        completeness: 'complete',
        windows: [
          {
            id: 'weekly',
            label: 'Weekly',
            modelMatch: { kind: 'all' },
            metric: { kind: 'percent', remainingPercent: 25, usedPercent: 75 },
            observedAt,
            source: 'active',
            resetsAt: '2026-12-21T01:00:00.000Z',
          },
        ],
      },
    },
    freshness: 'fresh',
    connectivity: 'online',
    fetchedAt: observedAt,
  };
}
function device(id = 'node-a', online = true): PierPluginDeviceInfo {
  return {
    id,
    name: id,
    role: 'node',
    local: false,
    online,
    ownerId: 'owner-a',
    plugins: [
      {
        id: 'usage',
        version: '1',
        methods: ['usage.quota.list', 'usage.quota.read', 'usage.quota.refresh'],
      },
    ],
    capabilities: { pluginCall: true },
  };
}
function envelope(deviceId: string, values = [view(deviceId)]): QuotaNodeResponse {
  return {
    version: 1,
    deviceId,
    sources: [...new Set(values.map((item) => item.target.sourceBindingId))],
    views: values,
  };
}
class MemoryMirror implements QuotaMirrorStore {
  readonly values = new Map<string, QuotaView[]>();
  async readDevice(id: string) {
    return this.values.get(id) ?? [];
  }
  async replaceDevice(id: string, values: readonly QuotaView[]) {
    this.values.set(id, [...values]);
  }
  async write(value: QuotaView) {
    const values = this.values.get(value.target.deviceId) ?? [];
    this.values.set(value.target.deviceId, [
      ...values.filter((item) => quotaTargetKey(item.target) !== quotaTargetKey(value.target)),
      value,
    ]);
  }
  async pruneDevices(ids: readonly string[]) {
    for (const id of this.values.keys()) if (!ids.includes(id)) this.values.delete(id);
  }
  close() {}
}
function host(
  devices: PierPluginDeviceInfo[],
  rpc: (id: string, method: string, params: unknown, request: unknown) => Promise<unknown>,
  authorize: (action: string, resourceId: string, request: unknown) => boolean = () => true,
): PierPluginServerHost {
  return {
    captureSubject(request: unknown) {
      return request ? { id: 'reader', role: 'user' as const } : undefined;
    },
    getRequestPrincipal(request: unknown) {
      return request ? { id: 'reader', role: 'user' as const } : undefined;
    },
    async listDevices(options: { request?: unknown }) {
      assert.ok(options.request);
      return devices;
    },
    async callDevicePlugin(
      id: string,
      plugin: string,
      method: string,
      params: unknown,
      options: { request: unknown; timeoutMs: number; signal: AbortSignal },
    ) {
      assert.equal(plugin, 'usage');
      assert.ok(options.request);
      assert.equal(
        options.timeoutMs,
        method === 'usage.quota.refresh' ? REFRESH_TIMEOUT_MS : LIST_TIMEOUT_MS,
      );
      assert.ok(options.signal);
      return rpc(id, method, params, options.request);
    },
    async authorizeResource(
      request: unknown,
      action: string,
      resource: { type: string; id: string },
    ) {
      assert.equal(resource.type, 'provider-quota');
      return authorize(action, resource.id, request);
    },
    log() {},
  } as unknown as PierPluginServerHost;
}

test('quota schemas reject NaN, out of range, inconsistent percentages and caller-picked scopes', () => {
  const sample = view();
  assert.equal(quotaViewSchema.safeParse(sample).success, true);
  for (const usedPercent of [Number.NaN, Number.POSITIVE_INFINITY, -1, 101, 50]) {
    const changed = structuredClone(sample);
    assert.equal(changed.current.kind, 'available');
    if (changed.current.kind === 'available')
      changed.current.snapshot.windows = [
        {
          ...changed.current.snapshot.windows[0]!,
          metric: { kind: 'percent', usedPercent, remainingPercent: 25 },
        },
      ];
    assert.equal(quotaViewSchema.safeParse(changed).success, false);
  }
  assert.equal(
    quotaRefreshParamsSchema.safeParse({
      version: 1,
      ...target(),
      quotaScopeId: 'foreign',
    }).success,
    false,
  );
});

test('Node registers three strict methods and fails explicitly without quota dependency', async () => {
  const handlers = new Map<string, PierNodeMethodHandler>();
  let refreshCalls = 0;
  const node = {
    deviceId: 'node-a',
    quota: {
      async list() {
        return [view()];
      },
      async read(
        _source: string,
        _owner: unknown,
        options: { mode: string; signal: AbortSignal; expectedScope?: unknown },
      ) {
        options.signal.throwIfAborted();
        if (options.mode === 'refresh') {
          assert.deepEqual(options.expectedScope, {
            quotaScopeId: target().quotaScopeId,
            accountGeneration: target().accountGeneration,
          });
          refreshCalls++;
        }
        return view();
      },
    },
    registerMethod(method: string, handler: PierNodeMethodHandler) {
      handlers.set(method, handler);
    },
  } as unknown as PierNodePluginHost;
  registerQuotaNode(node);
  assert.equal(handlers.size, 3);
  const context = {
    pluginId: 'usage',
    method: 'usage.quota.list',
    callerPluginId: 'usage',
    deviceId: 'node-a',
    signal: new AbortController().signal,
  };
  assert.deepEqual(
    await handlers.get('usage.quota.list')!({ version: 1 }, context),
    envelope('node-a'),
  );
  await assert.rejects(async () =>
    handlers.get('usage.quota.list')!({ version: 1, force: true }, context),
  );
  await handlers.get('usage.quota.refresh')!(
    {
      version: 1,
      sourceBindingId: target().sourceBindingId,
      owner: target().owner,
      expectedScope: {
        quotaScopeId: target().quotaScopeId,
        accountGeneration: target().accountGeneration,
      },
    },
    context,
  );
  assert.equal(refreshCalls, 1);
  assert.throws(() => registerQuotaNode({} as PierNodePluginHost), /explicitly injected/);
});

test('fresh mirror is zero-RPC and authorization is rechecked after revocation', async () => {
  const mirror = new MemoryMirror();
  await mirror.write(view());
  let calls = 0;
  let allowed = true;
  const server = host(
    [device()],
    async () => {
      calls++;
      return envelope('node-a');
    },
    () => allowed,
  );
  const federation = new QuotaFederation(server, mirror, () => now);
  assert.equal((await federation.list({})).devices[0]!.views.length, 1);
  assert.equal(calls, 0);
  allowed = false;
  assert.deepEqual((await federation.list({})).devices[0]!.views, []);
  assert.equal((await federation.list({})).devices[0]!.status, 'hidden');
  assert.equal(calls, 0);
  await assert.rejects(() => federation.list(undefined), /authenticated subject/);
});

test('read permission cannot authorize refresh and cached scope denial avoids RPC', async () => {
  const mirror = new MemoryMirror();
  await mirror.write(view());
  let refreshCalls = 0;
  let read = true;
  const server = host(
    [device()],
    async (id, method, params) => {
      assert.equal('deviceId' in (params as object), false);
      if (method === 'usage.quota.refresh') refreshCalls++;
      return envelope(id);
    },
    (action, id) => action === 'read' && (id.startsWith('device:') || read),
  );
  const federation = new QuotaFederation(server, mirror, () => now);
  const params = {
    version: 1 as const,
    deviceId: 'node-a',
    sourceBindingId: target().sourceBindingId,
    owner: target().owner,
  };
  await assert.rejects(() => federation.refresh({}, params), /independent permission/);
  assert.deepEqual((await federation.list({})).devices[0]!.refreshableTargets, []);
  assert.equal(refreshCalls, 0);
  read = false;
  await assert.rejects(() => federation.read({}, params), /hidden/);
});

test('single device failure is isolated; offline mirrors retain last snapshot and never call RPC', async () => {
  const mirror = new MemoryMirror();
  await mirror.write(view('offline-node'));
  const calls: string[] = [];
  const server = host(
    [device('healthy'), device('failed'), device('offline-node', false)],
    async (id) => {
      calls.push(id);
      if (id === 'failed') throw new Error('upstream failed');
      return envelope(id);
    },
  );
  const federation = new QuotaFederation(server, mirror, () => now + 120_000);
  const result = await federation.list({});
  assert.equal(result.devices.find((item) => item.deviceId === 'healthy')!.status, 'ready');
  assert.equal(result.devices.find((item) => item.deviceId === 'failed')!.status, 'failed');
  const offline = result.devices.find((item) => item.deviceId === 'offline-node')!;
  assert.equal(offline.status, 'offline');
  assert.equal(offline.views[0]!.freshness, 'stale');
  assert.ok(offline.views[0]!.lastSnapshot);
  assert.equal(calls.includes('offline-node'), false);
});

test('RPC envelopes reject spoofed devices/sources and over-sized payloads', async () => {
  for (const malformed of [
    envelope('another-node'),
    { ...envelope('node-a'), sources: ['foreign-source'] },
    { ...envelope('node-a'), extra: 'x'.repeat(70 * 1024) },
  ]) {
    const mirror = new MemoryMirror();
    const federation = new QuotaFederation(
      host([device()], async () => malformed),
      mirror,
      () => now,
    );
    const result = await federation.list({});
    assert.equal(result.devices[0]!.status, 'failed');
    assert.equal(result.devices[0]!.code, 'protocol-error');
    assert.equal((await mirror.readDevice('node-a')).length, 0);
  }
});

test('manual RPC timeout remains failed with lastSnapshot, never returns cached success', async () => {
  const mirror = new MemoryMirror();
  await mirror.write(view());
  const server = host([device()], async (id, method) => {
    if (method === 'usage.quota.refresh') throw new DOMException('Timeout', 'TimeoutError');
    return envelope(id);
  });
  const federation = new QuotaFederation(server, mirror, () => now);
  const result = await federation.refresh(
    {},
    {
      version: 1,
      deviceId: 'node-a',
      sourceBindingId: target().sourceBindingId,
      owner: target().owner,
    },
  );
  assert.deepEqual(result.current, { kind: 'failed', code: 'timeout' });
  assert.ok(result.lastSnapshot);
  assert.equal(result.freshness, 'stale');
});

test('SQLite mirrors are private, survive fresh instances and prune revoked devices', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-mirror-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const first = new QuotaStore(dir);
  await first.write(view());
  first.close();
  const second = new QuotaStore(dir);
  t.after(() => second.close());
  assert.deepEqual(await second.readDevice('node-a'), [view()]);
  const changed = view();
  changed.target = target('node-a', 'generation-b');
  if (changed.current.kind === 'available') changed.current.snapshot.target = changed.target;
  await second.write(changed);
  assert.deepEqual(await second.readDevice('node-a'), [changed]);
  assert.equal((await stat(join(dir, 'provider-quota', 'mirror.sqlite'))).mode & 0o777, 0o600);
  assert.equal((await stat(join(dir, 'provider-quota'))).mode & 0o777, 0o700);
  await second.pruneDevices([]);
  assert.deepEqual(await second.readDevice('node-a'), []);
});

test('PostgreSQL mirror uses same snapshot contract and transaction replacement', async (t) => {
  const pg = new PGlite();
  t.after(() => pg.close());
  const database = {
    driver: 'postgres',
    schema: 'public',
    query: (sql: string, params?: readonly unknown[]) => pg.query(sql, [...(params ?? [])]),
    transaction: async <T>(
      fn: (tx: { query(sql: string, params?: readonly unknown[]): Promise<unknown> }) => Promise<T>,
    ) => pg.transaction((tx) => fn({ query: (sql, params) => tx.query(sql, [...(params ?? [])]) })),
    async ping() {
      return true;
    },
  } as unknown as PluginPostgresDatabaseContext;
  const store = new PostgresQuotaStore(database);
  await store.init();
  await store.replaceDevice('node-a', [view()]);
  assert.deepEqual(await store.readDevice('node-a'), [view()]);
  const changed = view();
  changed.target = target('node-a', 'generation-b');
  if (changed.current.kind === 'available') changed.current.snapshot.target = changed.target;
  await store.write(changed);
  assert.deepEqual(await store.readDevice('node-a'), [changed]);
  await store.replaceDevice('node-a', []);
  assert.deepEqual(await store.readDevice('node-a'), []);
  assert.throws(() => new PostgresQuotaStore({ ...database, schema: 'bad;schema' }), /identifier/);
});

test('session hidden attribution strips scope/plan and does not derive native owner from provider', async () => {
  const attributed: SessionQuotaAttribution = {
    sessionId: 'runtime.012345678901234567890123.session',
    deviceId: 'node-a',
    sourceBindingId: target().sourceBindingId,
    agent: 'runtime',
    observedAt,
    channel: 'provider',
    providerId: 'custom-gateway',
    providerLabel: 'Custom Gateway',
    quotaTarget: { ...target(), owner: { kind: 'provider', providerId: 'custom-gateway' } },
  };
  const safe = hideQuotaTarget(attributed);
  assert.equal('quotaTarget' in safe, false);
  assert.equal(safe.channel, 'provider');
  if (safe.channel === 'provider') assert.equal(safe.providerLabel, 'Custom Gateway');
});

test('session HTTP resolves attribution without history and shares are hidden', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-routes-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const api = Fastify();
  t.after(() => api.close());
  let publicId = '';
  const server = host(
    [device()],
    async (id) => envelope(id),
    (_action, id) => id.startsWith('device:'),
  );
  Object.assign(server, {
    stateDir: dir,
    registerRoutes(register: (api: unknown) => void) {
      register(api);
    },
    async authorizeSession() {
      return true;
    },
    async requestAs(_subject: unknown, input: { url: string }) {
      publicId = input.url;
      return {
        sessionId: 'runtime.012345678901234567890123.session',
        deviceId: 'node-a',
        sourceBindingId: target().sourceBindingId,
        agent: 'runtime',
        observedAt,
        channel: 'native',
        nativeMode: 'subscription',
        quotaTarget: target(),
      };
    },
  });
  const routes = await registerQuotaRoutes(server);
  t.after(() => routes.close());
  const response = await api.inject({
    method: 'GET',
    url: '/plugins/usage/sessions/runtime.012345678901234567890123.session/quota',
  });
  assert.equal(response.statusCode, 200);
  const data = response.json<QuotaSessionResponse>();
  assert.equal(data.quotaVisibility, 'hidden');
  assert.equal('quotaTarget' in data.attribution, false);
  assert.equal('view' in data, false);
  assert.ok(publicId.endsWith('/quota-attribution'));
});

test('quota client keeps SDK contract lightweight, uses native public ID and explicit refresh', async () => {
  const requests: { path: string; init?: RequestInit }[] = [];
  const client = new QuotaClient({
    async requestJson<T>(path: string, init?: RequestInit): Promise<T> {
      requests.push({ path, init });
      return { version: 1, devices: [] } as T;
    },
  });
  await client.list({ deviceId: 'device-a' });
  await client.session('public.id');
  await client.refreshSession('public.id');
  assert.equal(requests[0]!.path, '/api/plugins/usage/quota?deviceId=device-a');
  assert.equal(requests[1]!.path, buildSessionQuotaPath('public.id'));
  assert.equal(requests[2]!.init?.method, 'POST');
  assert.equal(requests[2]!.init?.body, '{}');
});

test('concurrent global reads single-flight per authenticated device, without sharing authorization', async () => {
  let calls = 0;
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const mirror = new MemoryMirror();
  const federation = new QuotaFederation(
    host([device()], async (id) => {
      calls++;
      await gate;
      return envelope(id);
    }),
    mirror,
    () => now,
  );
  const reads = [federation.list({}), federation.list({})];
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  release!();
  const results = await Promise.all(reads);
  assert.equal(results.length, 2);
  assert.equal(results[0]!.devices[0]!.views.length, 1);
});

test('older nodes without declared quota methods are unsupported, not historical scan fallbacks', async () => {
  const older = device();
  older.plugins = [{ id: 'usage', version: '0', methods: ['usage.delta'] }];
  let calls = 0;
  const federation = new QuotaFederation(
    host([older], async () => {
      calls++;
      return {};
    }),
    new MemoryMirror(),
    () => now,
  );
  const result = await federation.list({});
  assert.equal(result.devices[0]!.status, 'unsupported');
  assert.equal(calls, 0);
});

test('refresh rechecks changed account write permission and preserves only the authorized generation', async () => {
  const mirror = new MemoryMirror();
  await mirror.write(view());
  const changed = view();
  changed.target = target('node-a', 'generation-b');
  if (changed.current.kind === 'available') changed.current.snapshot.target = changed.target;
  const server = host(
    [device()],
    async (id, method, params) => {
      if (method !== 'usage.quota.refresh') return envelope(id);
      assert.deepEqual((params as { expectedScope: unknown }).expectedScope, {
        quotaScopeId: target().quotaScopeId,
        accountGeneration: target().accountGeneration,
      });
      return envelope(id, [changed]);
    },
    (action, id) => action === 'read' || id === quotaTargetKey(target()),
  );
  const federation = new QuotaFederation(server, mirror, () => now);
  await assert.rejects(
    () =>
      federation.refresh(
        {},
        {
          version: 1,
          deviceId: 'node-a',
          sourceBindingId: target().sourceBindingId,
          owner: target().owner,
        },
      ),
    /permission changed/,
  );
  assert.deepEqual(await mirror.readDevice('node-a'), [view()]);
  assert.equal(
    quotaRefreshParamsSchema.safeParse({
      version: 1,
      deviceId: 'node-a',
      sourceBindingId: target().sourceBindingId,
      owner: target().owner,
      expectedScope: { quotaScopeId: 'foreign', accountGeneration: 'foreign' },
    }).success,
    false,
  );
});

test('target-free core attribution classifies denied source as hidden without quota RPC', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-hidden-source-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const api = Fastify();
  t.after(() => api.close());
  let rpcCalls = 0;
  const server = host(
    [device()],
    async (id) => {
      rpcCalls++;
      return envelope(id);
    },
    (_action, id) => id.startsWith('device:'),
  );
  Object.assign(server, {
    stateDir: dir,
    registerRoutes(register: (api: unknown) => void) {
      register(api);
    },
    async authorizeSession() {
      return true;
    },
    async requestAs() {
      return {
        sessionId: 'runtime.012345678901234567890123.session',
        deviceId: 'node-a',
        sourceBindingId: target().sourceBindingId,
        agent: 'runtime',
        observedAt,
        channel: 'native',
        nativeMode: 'subscription',
      };
    },
  });
  const routes = await registerQuotaRoutes(server);
  t.after(() => routes.close());
  const response = await api.inject({
    method: 'GET',
    url: '/plugins/usage/sessions/runtime.012345678901234567890123.session/quota',
  });
  assert.equal(response.statusCode, 200);
  const data = response.json<QuotaSessionResponse>();
  assert.equal(data.quotaVisibility, 'hidden');
  assert.equal('quotaTarget' in data.attribution, false);
  assert.equal('view' in data, false);
  assert.equal(rpcCalls, 0);
});

test('first observation requires explicit broad source/device grants, never a placeholder target grant', async () => {
  const initial: QuotaView = {
    target: target(),
    capabilities: { passive: false, active: 'supported' },
    current: { kind: 'unavailable', reason: 'scope-unverified' },
    freshness: 'stale',
    connectivity: 'online',
  };
  const actual = view();
  actual.target = target('node-a', 'actual-generation');
  if (actual.current.kind === 'available') actual.current.snapshot.target = actual.target;
  for (const broadGrant of [false, true]) {
    let refreshCalls = 0;
    const mirror = new MemoryMirror();
    const server = host(
      [device()],
      async (id, method, params) => {
        if (method === 'usage.quota.read') return envelope(id, [initial]);
        refreshCalls++;
        assert.equal('expectedScope' in (params as object), false);
        assert.equal((params as { establishScope: boolean }).establishScope, true);
        return envelope(id, [actual]);
      },
      (action, id) =>
        (action === 'read' && id === 'device:node-a') ||
        (broadGrant && (id.startsWith('device:') || id.startsWith('source:'))) ||
        id === quotaTargetKey(broadGrant ? actual.target : initial.target),
    );
    const federation = new QuotaFederation(server, mirror, () => now);
    const refresh = () =>
      federation.refresh(
        {},
        {
          version: 1,
          deviceId: 'node-a',
          sourceBindingId: target().sourceBindingId,
          owner: target().owner,
        },
      );
    if (broadGrant) {
      const result = await refresh();
      assert.equal(result.current.kind, 'available');
      assert.equal(result.target.accountGeneration, 'actual-generation');
      assert.equal(refreshCalls, 1);
    } else {
      await assert.rejects(refresh, /independent permission/);
      assert.equal(refreshCalls, 0);
    }
  }
  assert.equal(
    quotaRefreshParamsSchema.safeParse({
      version: 1,
      deviceId: 'node-a',
      sourceBindingId: target().sourceBindingId,
      owner: target().owner,
      establishScope: true,
    }).success,
    false,
  );
});

test('QuotaFederation uses 18s timeout for active refresh while keeping 8s for list/read and heals failed shared siblings', async () => {
  assert.equal(LIST_TIMEOUT_MS, 8_000);
  assert.equal(REFRESH_TIMEOUT_MS, 18_000);
  const recordedTimeouts: Array<{ method: string; timeoutMs: number }> = [];
  const cliTarget: QuotaTarget = {
    deviceId: 'node-a',
    sourceBindingId: 'agy.111111111111111111111111',
    owner: { kind: 'runtime', agent: 'agy' },
    quotaScopeId: 'shared-timeout-scope',
    accountGeneration: 'gen-1',
  };
  const appTarget: QuotaTarget = {
    deviceId: 'node-a',
    sourceBindingId: 'agy-app.222222222222222222222222',
    owner: { kind: 'runtime', agent: 'agy-app' },
    quotaScopeId: 'shared-timeout-scope',
    accountGeneration: 'gen-1',
  };
  const tOld = '2026-12-18T00:30:00.000Z';
  const tFresh = '2026-12-18T01:00:00.000Z';
  const tFailedFetch = '2026-12-18T01:05:00.000Z';
  const availableCli: QuotaView = {
    ...view('node-a'),
    target: cliTarget,
    current: {
      kind: 'available',
      snapshot: {
        version: 1,
        target: cliTarget,
        label: 'Agy CLI',
        observedAt: tFresh,
        completeness: 'complete',
        windows: [
          {
            id: 'weekly',
            label: 'Weekly',
            modelMatch: { kind: 'all' },
            metric: { kind: 'percent', remainingPercent: 60, usedPercent: 40 },
            observedAt: tFresh,
            source: 'active',
            resetsAt: '2026-12-25T01:00:00.000Z',
          },
        ],
      },
    },
    fetchedAt: tFresh,
  };
  const failedApp: QuotaView = {
    target: appTarget,
    capabilities: { passive: false, active: 'supported' },
    current: { kind: 'failed', code: 'timeout' },
    lastSnapshot: {
      version: 1,
      target: appTarget,
      label: 'Agy App',
      observedAt: tOld,
      completeness: 'complete',
      windows: [
        {
          id: 'weekly',
          label: 'Weekly',
          modelMatch: { kind: 'all' },
          metric: { kind: 'percent', remainingPercent: 40, usedPercent: 60 },
          observedAt: tOld,
          source: 'active',
          resetsAt: '2026-12-25T01:00:00.000Z',
        },
      ],
    },
    freshness: 'stale',
    connectivity: 'online',
    fetchedAt: tFailedFetch,
  };

  const mirror = new MemoryMirror();
  await mirror.replaceDevice('node-a', [availableCli, failedApp]);
  let failAppRead = false;
  const server = {
    captureSubject: () => ({ id: 'reader', role: 'user' as const }),
    getRequestPrincipal: () => ({ id: 'reader', role: 'user' as const }),
    listDevices: async () => [device('node-a')],
    authorizeResource: async () => true,
    callDevicePlugin: async (
      id: string,
      _plugin: string,
      method: string,
      _params: unknown,
      options: { timeoutMs: number; signal: AbortSignal },
    ) => {
      recordedTimeouts.push({ method, timeoutMs: options.timeoutMs });
      if (method === 'usage.quota.list') return envelope(id, [availableCli, failedApp]);
      if (method === 'usage.quota.read') {
        return envelope(id, [failAppRead ? failedApp : availableCli]);
      }
      return envelope(id, [availableCli]);
    },
    log() {},
  } as unknown as PierPluginServerHost;

  const federation = new QuotaFederation(server, mirror, () => Date.parse(tFailedFetch) + 120_000);
  await federation.list({});
  await federation.read(
    {},
    {
      version: 1,
      deviceId: 'node-a',
      sourceBindingId: cliTarget.sourceBindingId,
      owner: cliTarget.owner,
    },
  );
  // Healthy read on CLI must heal the previously failed App sibling even though App had a newer failed fetchedAt.
  const afterRead = await mirror.readDevice('node-a');
  const healedApp = afterRead.find((v) => v.target.sourceBindingId === appTarget.sourceBindingId);
  assert.equal(healedApp?.current.kind, 'available');

  // Active refresh must pass REFRESH_TIMEOUT_MS (18s) while list/read kept LIST_TIMEOUT_MS (8s).
  await federation.refresh(
    {},
    {
      version: 1,
      deviceId: 'node-a',
      sourceBindingId: cliTarget.sourceBindingId,
      owner: cliTarget.owner,
    },
  );
  assert.deepEqual(recordedTimeouts, [
    { method: 'usage.quota.list', timeoutMs: LIST_TIMEOUT_MS },
    { method: 'usage.quota.read', timeoutMs: LIST_TIMEOUT_MS },
    { method: 'usage.quota.read', timeoutMs: LIST_TIMEOUT_MS },
    { method: 'usage.quota.refresh', timeoutMs: REFRESH_TIMEOUT_MS },
  ]);

  // A subsequent failed read on App must never downgrade the healthy CLI sibling.
  failAppRead = true;
  await federation.read(
    {},
    {
      version: 1,
      deviceId: 'node-a',
      sourceBindingId: appTarget.sourceBindingId,
      owner: appTarget.owner,
    },
  );
  const afterFailedAppRead = await mirror.readDevice('node-a');
  const cliAfter = afterFailedAppRead.find(
    (v) => v.target.sourceBindingId === cliTarget.sourceBindingId,
  );
  assert.equal(cliAfter?.current.kind, 'available');
});
