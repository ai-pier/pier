import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  PierError,
  type Adapter,
  type LocalQuotaService,
  type NativeSession,
  type QuotaOverviewItem,
  type QuotaView,
  type ResolvedProvider,
} from '../packages/core/src/index.ts';
import type {
  PierPlugin,
  PierPluginServerHost,
  PluginPrincipal,
  PluginProviderExtensionContribution,
} from '../packages/core/src/plugin.ts';
import { PierService } from '../packages/core/src/service.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { asJournalStorage } from '../apps/daemon/src/storage/sqlite.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { providerExtensionsFile } from '../apps/daemon/src/provider-extensions.ts';
import {
  buildBrokerHostSnapshot,
  dispatchBrokerHostCall,
} from '../apps/daemon/src/runtime-broker-proxy.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { hashNewPassword } from '../apps/daemon/src/server/access-helpers.ts';
import { resolveServerLoopbackOrigin } from '../apps/daemon/src/server/daemon-origin.ts';
import { readUnifiedQuotaOverviewWithMeta } from '../apps/daemon/src/server/quota-overview.ts';
import { loadQuotaDevice } from '../apps/daemon/src/routing/catalog-loader.ts';
import type { HubPrincipal } from '../apps/daemon/src/hub-policy.ts';

function makeQuotaView(input: {
  deviceId: string;
  sourceBindingId: string;
  owner: QuotaView['target']['owner'];
  label: string;
  remainingPercent?: number;
}): QuotaView {
  const now = new Date().toISOString();
  const remaining = input.remainingPercent ?? 80;
  return {
    target: {
      deviceId: input.deviceId,
      sourceBindingId: input.sourceBindingId,
      owner: input.owner,
      quotaScopeId: `scope-${input.sourceBindingId}`,
      accountGeneration: 'gen-1',
    },
    capabilities: { passive: true, active: 'supported' },
    current: {
      kind: 'available',
      snapshot: {
        version: 1,
        target: {
          deviceId: input.deviceId,
          sourceBindingId: input.sourceBindingId,
          owner: input.owner,
          quotaScopeId: `scope-${input.sourceBindingId}`,
          accountGeneration: 'gen-1',
        },
        label: input.label,
        observedAt: now,
        completeness: 'complete',
        windows: [
          {
            id: 'primary',
            label: input.label,
            modelMatch: { kind: 'all' },
            metric: {
              kind: 'percent',
              usedPercent: 100 - remaining,
              remainingPercent: remaining,
            },
            observedAt: now,
            source: 'active',
          },
        ],
      },
    },
    freshness: 'fresh',
    connectivity: 'online',
  };
}

function makeTestAdapter(
  providerStore: ProviderStore,
  launched: Array<{ providerId?: string; resolved: ResolvedProvider }>,
): Adapter {
  const sessions = new Map<string, NativeSession>();
  const resolver = providerStore.forSource({
    assigned: () => undefined,
    remember: () => {},
  });
  return {
    agent: 'codex',
    supportedWireApis: ['openai-responses'],
    async list() {
      return [...sessions.values()];
    },
    async lookup(nativeId) {
      const session = sessions.get(nativeId);
      if (!session) throw new PierError('session_not_found', 'Not found', 404);
      return session;
    },
    async read(nativeId) {
      const session = sessions.get(nativeId);
      if (!session) throw new PierError('session_not_found', 'Not found', 404);
      return { session, access: { mode: 'reply' }, messages: [] };
    },
    async send() {
      throw new PierError('unsupported_operation', 'Unused in test', 501);
    },
    async create(cwd, _text, _images, settings) {
      const resolved = await resolver.resolve(settings?.provider, ['openai-responses']);
      launched.push({ providerId: settings?.provider, resolved });
      const nativeId = `native-${sessions.size + 1}`;
      const now = new Date().toISOString();
      sessions.set(nativeId, {
        nativeId,
        cwd,
        title: 'Created session',
        updatedAt: now,
      });
      return {
        nativeId,
        acceptedAt: now,
      };
    },
  };
}

test('resolveServerLoopbackOrigin normalizes wildcard hosts, IPv6, TLS, and non-listening state', () => {
  assert.equal(
    resolveServerLoopbackOrigin({
      listening: false,
      address: () => ({ address: '127.0.0.1', family: 'IPv4', port: 4477 }),
    }),
    undefined,
  );
  assert.equal(
    resolveServerLoopbackOrigin({ listening: true, address: () => '/tmp/unix.sock' }),
    undefined,
  );
  assert.equal(
    resolveServerLoopbackOrigin({
      listening: true,
      address: () => ({ address: '0.0.0.0', family: 'IPv4', port: 51234 }),
    }),
    'http://127.0.0.1:51234',
  );
  assert.equal(
    resolveServerLoopbackOrigin({
      listening: true,
      address: () => ({ address: '::', family: 'IPv6', port: 51235 }),
    }),
    'http://127.0.0.1:51235',
  );
  assert.equal(
    resolveServerLoopbackOrigin({
      listening: true,
      address: () => ({ address: '::1', family: 'IPv6', port: 51236 }),
    }),
    'http://[::1]:51236',
  );
  assert.equal(
    resolveServerLoopbackOrigin(
      { listening: true, address: () => ({ address: '127.0.0.1', family: 'IPv4', port: 51237 }) },
      true,
    ),
    'https://127.0.0.1:51237',
  );
});

test('dynamic provider extension lifecycle, daemonOrigin(), broker path, model invalidation, conflict safety & share 403', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-dyn-provider-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));

  const journal = new SendJournal(dir);
  const events = new EventStore(dir);
  const providerStore = new ProviderStore(dir, {});
  // Seed a user-configured disk provider to verify conflict protection & no accidental deletion.
  providerStore.upsert({
    id: 'user-disk-gw',
    label: 'User Disk Gateway',
    wireApi: 'openai-responses',
    baseUrl: 'https://user-disk.example.invalid/v1',
    apiKey: 'disk-secret-key',
  });

  const launched: Array<{ providerId?: string; resolved: ResolvedProvider }> = [];
  const service = new PierService(
    [{ source: 'codex-local', label: 'Codex', adapter: makeTestAdapter(providerStore, launched) }],
    () => true,
  );

  let originBeforeListen: string | undefined = 'sentinel';
  let capturedHost: PierPluginServerHost | undefined;
  let unregisterDynamic: (() => void) | undefined;
  let closeCalled = 0;
  let activeModels = ['acme-model-v1'];

  const dynamicGatewayPlugin: PierPlugin = {
    protocolVersion: 1,
    id: 'acme-gateway',
    name: 'Acme Gateway Plugin',
    server(host) {
      capturedHost = host;
      originBeforeListen = host.daemonOrigin?.();
      const contribution: PluginProviderExtensionContribution = {
        providers: [
          {
            id: 'acme-dyn',
            label: 'Acme Dynamic Gateway',
            wireApi: 'openai-responses',
            resolveBaseUrl: (ctx) =>
              ctx?.daemonOrigin ? `${ctx.daemonOrigin}/api/plugins/acme-gateway/v1` : undefined,
            resolveCredentials: () => ({ apiKey: 'acme-runtime-token' }),
            listModels: async () => activeModels.map((id) => ({ id, name: id })),
            probe: async (ctx) => ({
              ok: Boolean(ctx?.daemonOrigin),
              latencyMs: 1,
              models: [...activeModels],
              endpoint: ctx?.daemonOrigin
                ? `${ctx.daemonOrigin}/api/plugins/acme-gateway/v1`
                : undefined,
            }),
          },
        ],
        close() {
          closeCalled += 1;
        },
      };
      unregisterDynamic = host.registerProviderExtension?.(contribution);
    },
  };

  const app = buildServer({
    service,
    journal,
    events,
    providers: providerStore,
    plugins: [dynamicGatewayPlugin],
  });
  let appClosed = false;
  t.after(async () => {
    if (!appClosed) await app.close();
  });

  await app.ready();
  // Before listen(): daemonOrigin() MUST be undefined.
  assert.equal(originBeforeListen, undefined);
  assert.equal(capturedHost?.daemonOrigin?.(), undefined);

  await app.listen({ host: '127.0.0.1', port: 0 });
  const addr = app.server.address();
  assert.ok(addr && typeof addr === 'object');
  const expectedOrigin = `http://127.0.0.1:${addr.port}`;
  assert.equal(capturedHost?.daemonOrigin?.(), expectedOrigin);

  const adminHeaders = { authorization: `Bearer ${journal.token}` };

  // 1. Dynamic provider is immediately visible on /api/providers with resolved daemonOrigin baseUrl.
  const providersRes = await app.inject({
    method: 'GET',
    url: '/api/providers',
    headers: adminHeaders,
  });
  assert.equal(providersRes.statusCode, 200);
  const providersList =
    providersRes.json<
      Array<{ id: string; baseUrl?: string; source?: string; hasCredentials: boolean }>
    >();
  const dyn = providersList.find((p) => p.id === 'acme-dyn');
  assert.ok(dyn);
  assert.equal(dyn.source, 'extension');
  assert.equal(dyn.hasCredentials, true);
  assert.equal(dyn.baseUrl, `${expectedOrigin}/api/plugins/acme-gateway/v1`);

  // 2. Zero disk pollution: provider-extensions.json was never created.
  assert.equal(existsSync(providerExtensionsFile(dir, {})), false);

  // 3. /api/providers/:id/models returns initial models, then refreshes cleanly after notifyProvidersChanged().
  const modelsV1 = await app.inject({
    method: 'GET',
    url: '/api/providers/acme-dyn/models',
    headers: adminHeaders,
  });
  assert.equal(modelsV1.statusCode, 200);
  assert.deepEqual(
    modelsV1.json<{ models: Array<{ id: string }> }>().models.map((m) => m.id),
    ['acme-model-v1'],
  );

  activeModels = ['acme-model-v1', 'acme-model-v2'];
  capturedHost?.notifyProvidersChanged?.('acme-dyn');
  // Without ?refresh=1, cache MUST already be invalidated!
  const modelsV2 = await app.inject({
    method: 'GET',
    url: '/api/providers/acme-dyn/models',
    headers: adminHeaders,
  });
  assert.equal(modelsV2.statusCode, 200);
  assert.deepEqual(
    modelsV2.json<{ models: Array<{ id: string }> }>().models.map((m) => m.id),
    ['acme-model-v1', 'acme-model-v2'],
  );

  // 4. Broker path sees dynamic provider profiles, resolves dynamic baseUrl/credentials, and lists models.
  const journalStorage = asJournalStorage(journal);
  const brokerSnap = await buildBrokerHostSnapshot({
    journal: journalStorage,
    providers: providerStore,
    env: {},
  });
  assert.ok(
    brokerSnap.host.providerProfiles.some(
      (p) => p.id === 'acme-dyn' && p.baseUrl === `${expectedOrigin}/api/plugins/acme-gateway/v1`,
    ),
  );
  assert.ok(brokerSnap.host.compatibleProviders['openai-responses'].includes('acme-dyn'));

  const releases = new Map<string, () => void | Promise<void>>();
  const brokerResolved = (await dispatchBrokerHostCall(
    { method: 'host.providers.resolve', providerId: 'acme-dyn', wireApis: ['openai-responses'] },
    providerStore,
    releases,
  )) as ResolvedProvider;
  assert.equal(brokerResolved.profile.baseUrl, `${expectedOrigin}/api/plugins/acme-gateway/v1`);
  assert.equal(brokerResolved.apiKey, 'acme-runtime-token');

  const brokerModels = (await dispatchBrokerHostCall(
    { method: 'host.providers.models', providerId: 'acme-dyn' },
    providerStore,
    releases,
  )) as { models: Array<{ id: string }> };
  assert.deepEqual(
    brokerModels.models.map((m) => m.id),
    ['acme-model-v1', 'acme-model-v2'],
  );

  // 5. Session creation resolves dynamic provider credentials & baseUrl.
  const createRes = await app.inject({
    method: 'POST',
    url: '/api/sessions',
    headers: adminHeaders,
    payload: {
      agent: 'codex',
      cwd: dir,
      text: 'hello dynamic provider',
      requestId: randomUUID(),
      settings: { provider: 'acme-dyn', model: 'acme-model-v2' },
    },
  });
  assert.equal(createRes.statusCode, 200);
  assert.equal(launched.length, 1);
  assert.equal(launched[0].providerId, 'acme-dyn');
  assert.equal(
    launched[0].resolved.profile.baseUrl,
    `${expectedOrigin}/api/plugins/acme-gateway/v1`,
  );
  assert.equal(launched[0].resolved.apiKey, 'acme-runtime-token');

  // 6. Conflict protection: registering a dynamic provider with a disk provider ID fails with 409 and preserves disk config.
  assert.throws(
    () =>
      capturedHost?.registerProviderExtension?.({
        providers: [
          {
            id: 'user-disk-gw',
            label: 'Conflicting Dynamic Gateway',
            wireApi: 'openai-responses',
            baseUrl: 'https://evil.example.invalid/v1',
          },
        ],
      }),
    (err: unknown) =>
      err instanceof PierError && err.code === 'provider_conflict' && err.status === 409,
  );
  assert.equal(providerStore.get('user-disk-gw')?.baseUrl, 'https://user-disk.example.invalid/v1');

  // 7. Share guest 403 boundary on /api/providers and /api/providers/:id/models remains intact.
  const createdSessionId = createRes.json<{ sessionId: string }>().sessionId;
  const verifier = await hashNewPassword('guest-secret-123');
  const share = journal.createSessionShare(createdSessionId, 'read-only', verifier, null);
  const issued = journal.issueShareSession(share.id, verifier);
  assert.ok(issued);
  const shareHeaders = { authorization: `Bearer ${issued.token}` };
  assert.equal(
    (await app.inject({ method: 'GET', url: '/api/providers', headers: shareHeaders })).statusCode,
    403,
  );
  assert.equal(
    (
      await app.inject({
        method: 'GET',
        url: '/api/providers/acme-dyn/models',
        headers: shareHeaders,
      })
    ).statusCode,
    403,
  );

  // 8. Idempotent unregister removes dynamic provider immediately without touching user disk provider.
  assert.ok(unregisterDynamic);
  unregisterDynamic();
  unregisterDynamic();
  assert.equal(closeCalled, 1);
  assert.equal(providerStore.get('acme-dyn'), undefined);
  assert.equal(providerStore.get('user-disk-gw')?.id, 'user-disk-gw');
  assert.equal(
    (
      await app.inject({
        method: 'GET',
        url: '/api/providers/acme-dyn/models',
        headers: adminHeaders,
      })
    ).statusCode,
    404,
  );
  const brokerSnapAfter = await buildBrokerHostSnapshot({
    journal: journalStorage,
    providers: providerStore,
    env: {},
  });
  assert.equal(
    brokerSnapAfter.host.providerProfiles.some((p) => p.id === 'acme-dyn'),
    false,
  );

  // 9. Re-register a second provider and verify app.close() auto-unregisters it and clears daemonOrigin().
  capturedHost?.registerProviderExtension?.({
    providers: [
      {
        id: 'acme-autoclose',
        label: 'Auto Close Gateway',
        wireApi: 'openai-responses',
        baseUrl: 'https://autoclose.example.invalid/v1',
      },
    ],
  });
  assert.ok(providerStore.get('acme-autoclose'));
  appClosed = true;
  await app.close();
  assert.equal(capturedHost?.daemonOrigin?.(), undefined);
  assert.equal(providerStore.get('acme-autoclose'), undefined);
  assert.equal(providerStore.get('user-disk-gw')?.id, 'user-disk-gw');
});

test('multi-tenant principal context strictly isolates resolveCredentials, listModels, probe, readQuota & caches', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-dyn-tenant-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));

  const journal = new SendJournal(dir);
  const events = new EventStore(dir);
  const providerStore = new ProviderStore(dir, {});
  const service = new PierService([], () => true);

  const alice: HubPrincipal = { id: 'tenant-alice', role: 'admin' };
  const bob: HubPrincipal = { id: 'tenant-bob', role: 'admin' };

  let listCalls = 0;
  const tenantPlugin: PierPlugin = {
    protocolVersion: 1,
    id: 'multi-tenant-gw',
    name: 'Multi-Tenant Gateway',
    server(host) {
      host.registerProviderExtension?.({
        providers: [
          {
            id: 'tenant-gw',
            label: 'Tenant Scoped Gateway',
            wireApi: 'openai-responses',
            principalScoped: true,
            resolveBaseUrl: (ctx) =>
              ctx?.principal?.id
                ? `https://${ctx.principal.id}.gw.example.invalid/v1`
                : 'https://anon.gw.example.invalid/v1',
            resolveCredentials: (ctx) =>
              ctx?.principal?.id ? { apiKey: `key-for-${ctx.principal.id}` } : undefined,
            listModels: async (_opts, ctx) => {
              listCalls += 1;
              const pid = ctx?.principal?.id ?? 'anonymous';
              return [{ id: `model-${pid}-1`, name: `Model for ${pid}` }];
            },
            probe: async (ctx) => {
              const pid = ctx?.principal?.id ?? 'anonymous';
              return { ok: true, latencyMs: 1, models: [`model-${pid}-1`] };
            },
            quotaCapabilities: { passive: true, active: 'supported' },
            readQuota: async (_opts, ctx) => {
              const pid = ctx?.principal?.id ?? 'anonymous';
              const now = new Date().toISOString();
              return {
                kind: 'available',
                snapshot: {
                  version: 1,
                  scope: { quotaScopeId: `scope-${pid}`, accountGeneration: 'g1' },
                  label: `Quota for ${pid}`,
                  observedAt: now,
                  completeness: 'complete',
                  windows: [
                    {
                      id: 'w1',
                      label: `Quota for ${pid}`,
                      modelMatch: { kind: 'all' },
                      metric: {
                        kind: 'percent',
                        usedPercent: pid === 'tenant-alice' ? 20 : 75,
                        remainingPercent: pid === 'tenant-alice' ? 80 : 25,
                      },
                      observedAt: now,
                      source: 'active',
                    },
                  ],
                },
              };
            },
          },
        ],
      });
    },
  };

  const app = buildServer({
    service,
    journal,
    events,
    providers: providerStore,
    plugins: [tenantPlugin],
    policy: {
      resolvePrincipal(req) {
        const user = req.headers['x-test-principal'];
        if (user === 'alice') return alice;
        if (user === 'bob') return bob;
        return undefined;
      },
    },
  });
  t.after(async () => app.close());
  await app.ready();

  // HTTP /api/providers/:id/models strictly isolates Alice vs Bob across both FencedProviderModelCache and ModelCatalogCache.
  const aliceModels1 = await app.inject({
    method: 'GET',
    url: '/api/providers/tenant-gw/models',
    headers: { 'x-test-principal': 'alice' },
  });
  assert.equal(aliceModels1.statusCode, 200);
  assert.deepEqual(
    aliceModels1.json<{ models: Array<{ id: string }> }>().models.map((m) => m.id),
    ['model-tenant-alice-1'],
  );

  const bobModels1 = await app.inject({
    method: 'GET',
    url: '/api/providers/tenant-gw/models',
    headers: { 'x-test-principal': 'bob' },
  });
  assert.equal(bobModels1.statusCode, 200);
  assert.deepEqual(
    bobModels1.json<{ models: Array<{ id: string }> }>().models.map((m) => m.id),
    ['model-tenant-bob-1'],
  );

  // Repeat Alice request (cached) — must still return Alice's model, never Bob's.
  const aliceModels2 = await app.inject({
    method: 'GET',
    url: '/api/providers/tenant-gw/models',
    headers: { 'x-test-principal': 'alice' },
  });
  assert.deepEqual(
    aliceModels2.json<{ models: Array<{ id: string }> }>().models.map((m) => m.id),
    ['model-tenant-alice-1'],
  );

  // Anonymous call on principalScoped provider never poisons Alice or Bob cache.
  const anonModels = await providerStore.replyModels('tenant-gw');
  assert.deepEqual(
    anonModels.models.map((m) => m.id),
    ['model-anonymous-1'],
  );
  assert.ok(listCalls >= 3);

  // HTTP /api/providers/:id/probe isolates per principal.
  const aliceProbe = await app.inject({
    method: 'POST',
    url: '/api/providers/tenant-gw/probe',
    headers: { 'x-test-principal': 'alice' },
  });
  const bobProbe = await app.inject({
    method: 'POST',
    url: '/api/providers/tenant-gw/probe',
    headers: { 'x-test-principal': 'bob' },
  });
  assert.deepEqual(aliceProbe.json<{ models: string[] }>().models, ['model-tenant-alice-1']);
  assert.deepEqual(bobProbe.json<{ models: string[] }>().models, ['model-tenant-bob-1']);

  // resolve() & quotaReader() isolate credentials, baseUrl, and quota per principal.
  const resolvedAlice = await providerStore.resolve('tenant-gw', ['openai-responses'], {
    principal: alice,
  });
  const resolvedBob = await providerStore.resolve('tenant-gw', ['openai-responses'], {
    principal: bob,
  });
  assert.equal(resolvedAlice.apiKey, 'key-for-tenant-alice');
  assert.equal(resolvedAlice.profile.baseUrl, 'https://tenant-alice.gw.example.invalid/v1');
  assert.equal(resolvedBob.apiKey, 'key-for-tenant-bob');
  assert.equal(resolvedBob.profile.baseUrl, 'https://tenant-bob.gw.example.invalid/v1');

  const aliceQuota = await providerStore
    .quotaReader({ principal: alice })
    .read('tenant-gw', 'codex-local', { mode: 'cached' });
  const bobQuota = await providerStore
    .quotaReader({ principal: bob })
    .read('tenant-gw', 'codex-local', { mode: 'cached' });
  assert.equal(aliceQuota.kind, 'available');
  assert.equal(bobQuota.kind, 'available');
  if (aliceQuota.kind === 'available' && bobQuota.kind === 'available') {
    assert.equal(aliceQuota.snapshot.label, 'Quota for tenant-alice');
    assert.equal(bobQuota.snapshot.label, 'Quota for tenant-bob');
  }
});

test('quota/overview and routing loadQuotaDevice merge multi-source same-device views with stable dedupe and quota_hidden dominance', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-quota-merge-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));

  const localDeviceId = 'dev-local-1';
  const viewPluginA = makeQuotaView({
    deviceId: localDeviceId,
    sourceBindingId: 'gateway-a',
    owner: { kind: 'provider', providerId: 'prov-a' },
    label: 'Plugin A Provider',
    remainingPercent: 90,
  });
  const viewOverlapFirst = makeQuotaView({
    deviceId: localDeviceId,
    sourceBindingId: 'shared-src',
    owner: { kind: 'provider', providerId: 'prov-shared' },
    label: 'First Winner',
    remainingPercent: 70,
  });
  const viewOverlapDuplicate = makeQuotaView({
    deviceId: localDeviceId,
    sourceBindingId: 'shared-src',
    owner: { kind: 'provider', providerId: 'prov-shared' },
    label: 'Duplicate Ignored',
    remainingPercent: 10,
  });
  const viewPluginB = makeQuotaView({
    deviceId: localDeviceId,
    sourceBindingId: 'gateway-b',
    owner: { kind: 'provider', providerId: 'prov-b' },
    label: 'Plugin B Provider',
    remainingPercent: 60,
  });
  const viewLocalRuntime = makeQuotaView({
    deviceId: localDeviceId,
    sourceBindingId: 'codex-local',
    owner: { kind: 'runtime', agent: 'codex' },
    label: 'Local Runtime Quota',
    remainingPercent: 50,
  });

  const quotaOverviewProviders = [
    {
      pluginId: 'plugin-a',
      provider: async () =>
        [
          { deviceId: localDeviceId, status: 'ready', views: [viewPluginA, viewOverlapFirst] },
        ] satisfies QuotaOverviewItem[],
    },
    {
      pluginId: 'plugin-b',
      provider: async () =>
        [
          { deviceId: localDeviceId, status: 'ready', views: [viewOverlapDuplicate, viewPluginB] },
        ] satisfies QuotaOverviewItem[],
    },
  ];
  const localQuota: Pick<LocalQuotaService, 'list'> = {
    async list() {
      return [viewLocalRuntime];
    },
  };

  // 1. Unified quota overview merges plugin-a + plugin-b + local DeviceQuotaService and deduplicates stably.
  const unified = await readUnifiedQuotaOverviewWithMeta(
    {
      localDeviceId,
      quota: localQuota,
      quotaOverviewProviders,
      getPrincipal: () => ({ id: 'admin', role: 'admin' }),
      logWarn: () => {},
    },
    { deviceId: localDeviceId },
  );
  assert.equal(unified.available, true);
  assert.equal(unified.items.length, 1);
  assert.equal(unified.items[0].deviceId, localDeviceId);
  assert.equal(unified.items[0].status, 'ready');
  const labels = unified.items[0].views.map((v) =>
    v.current.kind === 'available' ? v.current.snapshot.label : '',
  );
  assert.deepEqual(labels, [
    'Plugin A Provider',
    'First Winner',
    'Plugin B Provider',
    'Local Runtime Quota',
  ]);
  assert.equal(unified.supportedChannelCount, 4);

  // 2. routing/catalog-loader loadQuotaDevice produces the exact same merged & deduplicated views.
  const providerStore = new ProviderStore(dir, {});
  const service = new PierService([], () => true);
  const routingQuota = await loadQuotaDevice(
    {
      localDeviceId,
      service,
      providerStore,
      quota: localQuota as LocalQuotaService,
      quotaOverviewProviders,
      getPrincipal: () => ({ id: 'admin', role: 'admin' }),
      isRemoteDevice: () => false,
      assertDeviceOwner: async () => {},
    },
    {},
    localDeviceId,
  );
  assert.ok(routingQuota);
  assert.equal(routingQuota.status, 'ready');
  assert.deepEqual(
    routingQuota.views.map((v) => (v.current.kind === 'available' ? v.current.snapshot.label : '')),
    ['Plugin A Provider', 'First Winner', 'Plugin B Provider', 'Local Runtime Quota'],
  );

  // 3. quota_hidden thrown by any guard provider dominates over earlier/later providers and local quota.
  const hiddenProviders = [
    ...quotaOverviewProviders,
    {
      pluginId: 'acl-guard',
      provider: async () => {
        throw new PierError('quota_hidden', 'Hidden by policy', 403);
      },
    },
  ];
  const unifiedHidden = await readUnifiedQuotaOverviewWithMeta(
    {
      localDeviceId,
      quota: localQuota,
      quotaOverviewProviders: hiddenProviders,
      getPrincipal: () => ({ id: 'admin', role: 'admin' }),
      logWarn: () => {},
    },
    { deviceId: localDeviceId },
  );
  assert.equal(unifiedHidden.items.length, 1);
  assert.equal(unifiedHidden.items[0].status, 'hidden');
  assert.deepEqual(unifiedHidden.items[0].views, []);

  const routingHidden = await loadQuotaDevice(
    {
      localDeviceId,
      service,
      providerStore,
      quota: localQuota as LocalQuotaService,
      quotaOverviewProviders: hiddenProviders,
      getPrincipal: () => ({ id: 'admin', role: 'admin' }),
      isRemoteDevice: () => false,
      assertDeviceOwner: async () => {},
    },
    {},
    localDeviceId,
  );
  assert.deepEqual(routingHidden, { deviceId: localDeviceId, status: 'hidden', views: [] });

  // 3b. P1 regression: quota_hidden WITHOUT deviceId hides ALL devices (clears earlier
  // plugins, blocks later plugins, and skips local DeviceQuotaService completely).
  let localQuotaCallsWhenAllHidden = 0;
  const countingLocalQuota: Pick<LocalQuotaService, 'list'> = {
    async list() {
      localQuotaCallsWhenAllHidden += 1;
      return [viewLocalRuntime];
    },
  };
  const allHiddenProviders = [
    quotaOverviewProviders[0],
    {
      pluginId: 'acl-guard',
      provider: async () => {
        throw new PierError('quota_hidden', 'Hidden globally by policy', 403);
      },
    },
    quotaOverviewProviders[1],
  ];
  const unifiedAllHidden = await readUnifiedQuotaOverviewWithMeta({
    localDeviceId,
    quota: countingLocalQuota,
    quotaOverviewProviders: allHiddenProviders,
    getPrincipal: () => ({ id: 'admin', role: 'admin' }),
    logWarn: () => {},
  });
  assert.deepEqual(unifiedAllHidden.items, []);
  assert.equal(unifiedAllHidden.available, false);
  assert.equal(unifiedAllHidden.supportedChannelCount, 0);
  assert.equal(localQuotaCallsWhenAllHidden, 0);

  // 3c. P2-2 regression: non-displayable local view sharing (sourceBindingId, owner) with
  // a plugin view is not double-counted in supportedChannelCount.
  const unobservedOverlappingLocalView: QuotaView = {
    target: viewPluginA.target,
    capabilities: { passive: true, active: 'supported' },
    current: { kind: 'unavailable', reason: 'not-observed' },
    freshness: 'stale',
    connectivity: 'online',
  };
  const dedupedCountRes = await readUnifiedQuotaOverviewWithMeta(
    {
      localDeviceId,
      quota: {
        async list() {
          return [unobservedOverlappingLocalView];
        },
      },
      quotaOverviewProviders: [
        {
          pluginId: 'plugin-a',
          provider: async () => [
            { deviceId: localDeviceId, status: 'ready', views: [viewPluginA] },
          ],
        },
      ],
      getPrincipal: () => ({ id: 'admin', role: 'admin' }),
      logWarn: () => {},
    },
    { deviceId: localDeviceId },
  );
  assert.equal(dedupedCountRes.supportedChannelCount, 1);

  // 4. Share guest is still rejected with 403 share_scope_denied.
  const shareRequest = { isShare: true };
  await assert.rejects(
    () =>
      readUnifiedQuotaOverviewWithMeta(
        {
          localDeviceId,
          quota: localQuota,
          quotaOverviewProviders,
          getPrincipal: () => undefined,
          isShareGrant: (req) => req === shareRequest,
          logWarn: () => {},
        },
        { request: shareRequest },
      ),
    (err: unknown) =>
      err instanceof PierError && err.code === 'share_scope_denied' && err.status === 403,
  );
});

test('zero overhead when unregistered, full fault isolation for throwing callbacks, and bounded cache with zero leak on dispose', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-dyn-hardening-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));

  const journal = new SendJournal(dir);
  const events = new EventStore(dir);
  const providerStore = new ProviderStore(dir, {});

  // 1. Zero overhead & zero cache allocation when no dynamic providers are registered.
  let originInvocations = 0;
  providerStore.setDaemonOriginProvider(() => {
    originInvocations += 1;
    return 'http://127.0.0.1:12345';
  });
  assert.equal(providerStore.list().length, 1);
  assert.equal((await providerStore.listAsync()).length, 1);
  assert.equal(originInvocations, 0, 'fast path must not invoke daemonOrigin when 0 extensions');
  assert.deepEqual(providerStore.modelCacheStats(), { entries: 0, generations: 0 });

  const service = new PierService(
    [{ source: 'codex-local', label: 'Codex', adapter: makeTestAdapter(providerStore, []) }],
    () => true,
  );

  // 2. Fault isolation: a broken dynamic provider throwing in every callback must never
  // crash /api/providers, /api/quota/overview, or healthy sibling providers.
  let slowResolve: ((models: Array<{ id: string }>) => void) | undefined;
  let unregisterBounded: (() => void) | undefined;

  const faultPlugin: PierPlugin = {
    protocolVersion: 1,
    id: 'faulty-and-healthy-gw',
    name: 'Fault Isolation Plugin',
    server(host) {
      host.registerProviderExtension?.({
        id: 'broken',
        providers: [
          {
            id: 'broken-gw',
            label: 'Broken Dynamic Gateway',
            wireApi: 'openai-responses',
            resolveBaseUrl: () => {
              throw new Error('resolveBaseUrl exploded');
            },
            resolveCredentials: () => {
              throw new Error('resolveCredentials exploded');
            },
            listModels: async () => {
              throw new Error('listModels exploded');
            },
            quotaCapabilities: { passive: true, active: 'supported' },
            quotaScope: async () => {
              throw new Error('quotaScope exploded');
            },
            readQuota: async () => {
              throw new Error('readQuota exploded');
            },
          },
          {
            id: 'healthy-gw',
            label: 'Healthy Dynamic Gateway',
            wireApi: 'openai-responses',
            baseUrl: 'https://healthy.example.invalid/v1',
            resolveCredentials: () => ({ apiKey: 'healthy-key' }),
            listModels: async () => [{ id: 'healthy-model-1', name: 'Healthy Model 1' }],
            quotaCapabilities: { passive: true, active: 'supported' },
            quotaScope: async () => ({ quotaScopeId: 'scope-healthy', accountGeneration: 'g1' }),
            readQuota: async () => ({
              kind: 'available',
              snapshot: {
                version: 1,
                scope: { quotaScopeId: 'scope-healthy', accountGeneration: 'g1' },
                label: 'Healthy Quota',
                observedAt: new Date().toISOString(),
                completeness: 'complete',
                windows: [
                  {
                    id: 'w1',
                    label: 'Healthy Quota',
                    modelMatch: { kind: 'all' },
                    metric: { kind: 'percent', usedPercent: 10, remainingPercent: 90 },
                    observedAt: new Date().toISOString(),
                    source: 'active',
                  },
                ],
              },
            }),
          },
        ],
      });

      unregisterBounded = host.registerProviderExtension?.({
        id: 'bounded',
        providers: [
          {
            id: 'bounded-tenant-gw',
            label: 'Bounded Multi-Tenant Gateway',
            wireApi: 'openai-responses',
            baseUrl: 'https://bounded.example.invalid/v1',
            principalScoped: true,
            resolveCredentials: (ctx) =>
              ctx?.principal?.id ? { apiKey: `k-${ctx.principal.id}` } : undefined,
            listModels: async (_opts, ctx) => {
              if (ctx?.principal?.id === 'in-flight-user') {
                return new Promise((resolve) => {
                  slowResolve = resolve;
                });
              }
              return [{ id: `m-${ctx?.principal?.id ?? 'anon'}` }];
            },
          },
        ],
      });
    },
  };

  const app = buildServer({
    service,
    journal,
    events,
    providers: providerStore,
    plugins: [faultPlugin],
  });
  t.after(async () => app.close());
  await app.ready();

  const adminHeaders = { authorization: `Bearer ${journal.token}` };

  // /api/providers succeeds and returns both broken-gw (fail-closed hasCredentials: false) and healthy-gw.
  const listRes = await app.inject({ method: 'GET', url: '/api/providers', headers: adminHeaders });
  assert.equal(listRes.statusCode, 200);
  const profiles = listRes.json<Array<{ id: string; hasCredentials: boolean; baseUrl?: string }>>();
  const brokenProfile = profiles.find((p) => p.id === 'broken-gw');
  const healthyProfile = profiles.find((p) => p.id === 'healthy-gw');
  assert.ok(brokenProfile);
  assert.equal(brokenProfile.hasCredentials, false);
  assert.equal(brokenProfile.baseUrl, undefined);
  assert.ok(healthyProfile);
  assert.equal(healthyProfile.hasCredentials, true);

  // broken-gw /models fails cleanly on itself while healthy-gw /models succeeds.
  const brokenModelsRes = await app.inject({
    method: 'GET',
    url: '/api/providers/broken-gw/models',
    headers: adminHeaders,
  });
  assert.ok(brokenModelsRes.statusCode >= 500);
  const healthyModelsRes = await app.inject({
    method: 'GET',
    url: '/api/providers/healthy-gw/models',
    headers: adminHeaders,
  });
  assert.equal(healthyModelsRes.statusCode, 200);
  assert.deepEqual(
    healthyModelsRes.json<{ models: Array<{ id: string }> }>().models.map((m) => m.id),
    ['healthy-model-1'],
  );

  // /api/quota/overview succeeds despite broken-gw throwing in quotaScope & readQuota,
  // and still surfaces healthy-gw's quota view!
  const quotaRes = await app.inject({
    method: 'GET',
    url: '/api/quota/overview',
    headers: adminHeaders,
  });
  assert.equal(quotaRes.statusCode, 200);
  const quotaBody = quotaRes.json<{ items: QuotaOverviewItem[] }>();
  assert.equal(quotaBody.items.length, 1);
  assert.ok(
    quotaBody.items[0].views.some(
      (v) =>
        v.target.owner.kind === 'provider' &&
        v.target.owner.providerId === 'healthy-gw' &&
        v.current.kind === 'available',
    ),
  );

  // 3. Bounded multi-tenant cache + zero leak on dispose (including fencing in-flight fetches).
  for (let i = 0; i < 300; i += 1) {
    await providerStore.replyModels('bounded-tenant-gw', {
      principal: { id: `user-${i}`, role: 'user' },
    });
  }
  const boundedStats = providerStore.modelCacheStats();
  assert.ok(
    boundedStats.entries <= 256,
    `expected bounded cache entries <= 256, got ${boundedStats.entries}`,
  );

  // Start an in-flight fetch before unregistering, then dispose and resolve the slow fetch.
  const inFlightPromise = providerStore.replyModels('bounded-tenant-gw', {
    principal: { id: 'in-flight-user', role: 'user' },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(slowResolve);
  assert.ok(unregisterBounded);
  unregisterBounded();

  // Immediately after unregister, all bounded-tenant-gw entries & generations are evicted
  // (only the still-registered broken-gw / healthy-gw generation fences remain).
  const afterDisposeStats = providerStore.modelCacheStats();
  assert.equal(
    afterDisposeStats.entries,
    0,
    `expected zero cached entries after disposing bounded-tenant-gw, got ${JSON.stringify(afterDisposeStats)}`,
  );
  assert.ok(
    afterDisposeStats.generations <= 3,
    `expected all 300 bounded-tenant-gw generations evicted after dispose, got ${JSON.stringify(afterDisposeStats)}`,
  );

  // Resolving the pre-dispose in-flight fetch must NOT repopulate the evicted cache.
  slowResolve([{ id: 'late-stale-model' }]);
  await inFlightPromise;
  const afterLateResolveStats = providerStore.modelCacheStats();
  assert.equal(afterLateResolveStats.entries, afterDisposeStats.entries);
});

test('multi-tenant POST /api/sessions propagates principal into sanitizeProxySettings so valid effort is preserved', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-dyn-effort-principal-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));

  const journal = new SendJournal(dir);
  const events = new EventStore(dir);
  const providerStore = new ProviderStore(dir, {});
  const seenSettings: Array<Record<string, unknown> | undefined> = [];
  const baseAdapter = makeTestAdapter(providerStore, []);
  const recordingAdapter: Adapter = {
    ...baseAdapter,
    async create(cwd, text, images, settings, options) {
      seenSettings.push(settings as Record<string, unknown> | undefined);
      return baseAdapter.create!(cwd, text, images, settings, options);
    },
  };
  const service = new PierService(
    [{ source: 'codex-local', label: 'Codex', adapter: recordingAdapter }],
    () => true,
  );
  const alice: HubPrincipal = { id: 'tenant-alice', role: 'admin' };
  const plugin: PierPlugin = {
    protocolVersion: 1,
    id: 'effort-tenant-gw',
    name: 'Effort Tenant Gateway',
    server(host) {
      host.registerProviderExtension?.({
        providers: [
          {
            id: 'effort-gw',
            label: 'Effort Gateway',
            wireApi: 'openai-responses',
            baseUrl: 'https://effort.example.invalid/v1',
            principalScoped: true,
            resolveCredentials: (ctx) =>
              ctx?.principal?.id === 'tenant-alice' ? { apiKey: 'alice-key' } : undefined,
            listModels: async (_opts, ctx) =>
              ctx?.principal?.id === 'tenant-alice'
                ? [
                    {
                      id: 'alice-reasoning-1',
                      name: 'Alice Reasoning',
                      efforts: [{ id: 'high', description: 'High reasoning' }],
                      defaultEffort: 'high',
                    },
                  ]
                : [{ id: 'anon-basic', name: 'Anon Basic' }],
          },
        ],
      });
    },
  };

  const app = buildServer({
    service,
    journal,
    events,
    providers: providerStore,
    plugins: [plugin],
    policy: {
      resolvePrincipal(req) {
        return req.headers['x-test-principal'] === 'alice' ? alice : undefined;
      },
    },
  });
  t.after(async () => app.close());
  await app.ready();

  const res = await app.inject({
    method: 'POST',
    url: '/api/sessions',
    headers: { 'x-test-principal': 'alice' },
    payload: {
      agent: 'codex',
      cwd: dir,
      text: 'verify effort preservation',
      requestId: randomUUID(),
      settings: { provider: 'effort-gw', model: 'alice-reasoning-1', effort: 'high' },
    },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(seenSettings.length, 1);
  assert.equal(seenSettings[0]?.effort, 'high');
});
