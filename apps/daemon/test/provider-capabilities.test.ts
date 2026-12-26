import assert from 'node:assert/strict';
import { createConnection, createServer, type AddressInfo, type Socket } from 'node:net';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  PierError,
  type ProviderCapabilities,
  type ProviderProfile,
  type ResolvedProvider,
} from '@ai-pier/core';
import type { PierPlugin } from '@ai-pier/core/plugin';
import { PierService } from '@ai-pier/core/service';
import { EventStore } from '../src/event-store.ts';
import { SendJournal } from '../src/journal.ts';
import { ProviderStore } from '../src/provider-store.ts';
import { BrokerPeer } from '../src/runtime-broker-peer.ts';
import type { BrokerHostRequest } from '../src/runtime-broker-protocol.ts';
import { buildBrokerHostSnapshot, dispatchBrokerHostCall } from '../src/runtime-broker-proxy.ts';
import { buildServer } from '../src/server.ts';
import { asJournalStorage } from '../src/storage/sqlite.ts';

async function createSocketPair(): Promise<[Socket, Socket, () => Promise<void>]> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const accepted = new Promise<Socket>((resolve) => server.once('connection', resolve));
  const client = createConnection({ host: '127.0.0.1', port });
  await new Promise<void>((resolve, reject) => {
    client.once('connect', resolve);
    client.once('error', reject);
  });
  const serverSocket = await accepted;
  return [
    client,
    serverSocket,
    async () => {
      client.destroy();
      serverSocket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  ];
}

test('static and dynamic extension providers propagate capabilities.remoteCompaction through store, HTTP API, and broker IPC', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-provider-caps-ext-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const journal = new SendJournal(dir);
  const events = new EventStore(dir);
  const providers = new ProviderStore(dir, {});

  providers.registerExtension('static-ext', {
    providers: [
      {
        id: 'static-compact-gw',
        label: 'Static Compact Gateway',
        wireApi: 'openai-responses',
        baseUrl: 'https://static-compact.example.test/v1',
        capabilities: { remoteCompaction: 'v2' },
        resolveCredentials: () => ({ apiKey: 'static-secret' }),
      },
      {
        id: 'static-plain-gw',
        label: 'Static Plain Gateway',
        wireApi: 'openai-responses',
        baseUrl: 'https://static-plain.example.test/v1',
      },
    ],
  });

  const dynamicPlugin: PierPlugin = {
    protocolVersion: 1,
    id: 'dynamic-cap-plugin',
    name: 'Dynamic Capability Plugin',
    server(host) {
      host.registerProviderExtension?.({
        providers: [
          {
            id: 'dynamic-compact-gw',
            label: 'Dynamic Compact Gateway',
            wireApi: 'openai-responses',
            baseUrl: 'https://dynamic-compact.example.test/v1',
            capabilities: { remoteCompaction: 'v2' },
            resolveCredentials: () => ({ apiKey: 'dynamic-secret' }),
          },
          {
            id: 'dynamic-plain-gw',
            label: 'Dynamic Plain Gateway',
            wireApi: 'openai-responses',
            baseUrl: 'https://dynamic-plain.example.test/v1',
          },
        ],
      });
    },
  };

  const service = new PierService([], () => true);
  const app = buildServer({ service, journal, events, providers, plugins: [dynamicPlugin] });
  await app.ready();
  t.after(async () => {
    await app.close();
    await providers.close();
  });

  // 1. ProviderStore sync/async list, get, and resolve preserve capabilities precisely
  const listed = providers.list();
  const listedAsync = await providers.listAsync();
  for (const profiles of [listed, listedAsync]) {
    const staticCompact = profiles.find((p) => p.id === 'static-compact-gw');
    const staticPlain = profiles.find((p) => p.id === 'static-plain-gw');
    const dynamicCompact = profiles.find((p) => p.id === 'dynamic-compact-gw');
    const dynamicPlain = profiles.find((p) => p.id === 'dynamic-plain-gw');
    const native = profiles.find((p) => p.id === 'native');

    assert.deepEqual(staticCompact?.capabilities, { remoteCompaction: 'v2' });
    assert.deepEqual(dynamicCompact?.capabilities, { remoteCompaction: 'v2' });
    assert.equal(Object.hasOwn(staticPlain ?? {}, 'capabilities'), false);
    assert.equal(Object.hasOwn(dynamicPlain ?? {}, 'capabilities'), false);
    assert.equal(Object.hasOwn(native ?? {}, 'capabilities'), false);
  }

  const resolvedStatic = await providers.resolve('static-compact-gw', ['openai-responses']);
  assert.deepEqual(resolvedStatic.profile.capabilities, { remoteCompaction: 'v2' });
  const resolvedStaticPlain = await providers.resolve('static-plain-gw', ['openai-responses']);
  assert.equal(Object.hasOwn(resolvedStaticPlain.profile, 'capabilities'), false);

  const resolvedDynamic = await providers.resolve('dynamic-compact-gw', ['openai-responses']);
  assert.deepEqual(resolvedDynamic.profile.capabilities, { remoteCompaction: 'v2' });
  const resolvedDynamicPlain = await providers.resolve('dynamic-plain-gw', ['openai-responses']);
  assert.equal(Object.hasOwn(resolvedDynamicPlain.profile, 'capabilities'), false);

  // 2. HTTP /api/providers preserves capabilities and omits it when undeclared
  const auth = { authorization: `Bearer ${journal.token}` };
  const httpRes = await app.inject({ method: 'GET', url: '/api/providers', headers: auth });
  assert.equal(httpRes.statusCode, 200);
  const httpProfiles = httpRes.json<ProviderProfile[]>();
  assert.deepEqual(httpProfiles.find((p) => p.id === 'static-compact-gw')?.capabilities, {
    remoteCompaction: 'v2',
  });
  assert.deepEqual(httpProfiles.find((p) => p.id === 'dynamic-compact-gw')?.capabilities, {
    remoteCompaction: 'v2',
  });
  assert.equal(
    Object.hasOwn(httpProfiles.find((p) => p.id === 'static-plain-gw') ?? {}, 'capabilities'),
    false,
  );

  // 3. Broker host snapshot & real BrokerPeer IPC round-trip preserve ResolvedProvider.profile.capabilities
  const snap = await buildBrokerHostSnapshot({
    journal: asJournalStorage(journal),
    providers,
    env: {},
  });
  assert.deepEqual(
    snap.host.providerProfiles.find((p) => p.id === 'static-compact-gw')?.capabilities,
    { remoteCompaction: 'v2' },
  );
  assert.deepEqual(
    snap.host.providerProfiles.find((p) => p.id === 'dynamic-compact-gw')?.capabilities,
    { remoteCompaction: 'v2' },
  );
  assert.equal(
    Object.hasOwn(
      snap.host.providerProfiles.find((p) => p.id === 'dynamic-plain-gw') ?? {},
      'capabilities',
    ),
    false,
  );

  const [brokerSocket, hostSocket, closeSockets] = await createSocketPair();
  t.after(closeSockets);
  const releases = new Map<string, () => void | Promise<void>>();
  const hostPeer = new BrokerPeer(hostSocket, async (msg) =>
    dispatchBrokerHostCall(msg as BrokerHostRequest, providers, releases),
  );
  const brokerPeer = new BrokerPeer(brokerSocket, async () => undefined);
  t.after(() => {
    hostPeer.disconnect();
    brokerPeer.disconnect();
  });

  const ipcStatic = await brokerPeer.request<ResolvedProvider>({
    method: 'host.providers.resolve',
    providerId: 'static-compact-gw',
    wireApis: ['openai-responses'],
  });
  assert.deepEqual(ipcStatic.profile.capabilities, { remoteCompaction: 'v2' });
  assert.equal(ipcStatic.apiKey, 'static-secret');

  const ipcDynamic = await brokerPeer.request<ResolvedProvider>({
    method: 'host.providers.resolve',
    providerId: 'dynamic-compact-gw',
    wireApis: ['openai-responses'],
  });
  assert.deepEqual(ipcDynamic.profile.capabilities, { remoteCompaction: 'v2' });
  assert.equal(ipcDynamic.apiKey, 'dynamic-secret');

  const ipcPlain = await brokerPeer.request<ResolvedProvider>({
    method: 'host.providers.resolve',
    providerId: 'static-plain-gw',
    wireApis: ['openai-responses'],
  });
  assert.equal(Object.hasOwn(ipcPlain.profile, 'capabilities'), false);
});

test('extension registration rejects invalid remoteCompaction values fail-closed and rolls back atomically', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-provider-caps-invalid-ext-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const providers = new ProviderStore(dir, {});

  const badCapabilities: unknown[] = [
    { remoteCompaction: 'v1' },
    { remoteCompaction: 'invalid' },
    { remoteCompaction: 2 },
    { remoteCompaction: null },
    { remote_compaction: 'v2' },
    'v2',
  ];

  for (const capabilities of badCapabilities) {
    assert.throws(
      () =>
        providers.registerExtension('bad-static-ext', {
          providers: [
            {
              id: 'bad-static-gw',
              label: 'Bad Static',
              wireApi: 'openai-responses',
              baseUrl: 'https://bad.example.test/v1',
              capabilities: capabilities as ProviderCapabilities,
            },
          ],
        }),
      (err: unknown) =>
        err instanceof PierError && err.code === 'invalid_provider' && err.status === 400,
    );
    assert.equal(providers.get('bad-static-gw'), undefined);
  }

  // Dynamic registration rolls back earlier valid entries when a later entry has invalid capabilities
  assert.throws(
    () =>
      providers.registerDynamicExtension('atomic-plugin', {
        providers: [
          {
            id: 'first-valid-gw',
            label: 'First Valid',
            wireApi: 'openai-responses',
            baseUrl: 'https://valid.example.test/v1',
            capabilities: { remoteCompaction: 'v2' },
          },
          {
            id: 'second-invalid-gw',
            label: 'Second Invalid',
            wireApi: 'openai-responses',
            baseUrl: 'https://invalid.example.test/v1',
            capabilities: { remoteCompaction: 'v1' } as unknown as ProviderCapabilities,
          },
        ],
      }),
    (err: unknown) =>
      err instanceof PierError && err.code === 'invalid_provider' && err.status === 400,
  );
  assert.equal(providers.get('first-valid-gw'), undefined);
  assert.equal(providers.get('second-invalid-gw'), undefined);
});

test('custom provider upsert persists, updates, clears capabilities, preserves legacy files, and rejects invalid HTTP/store inputs', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-provider-caps-custom-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Seed a legacy providers.json without any `capabilities` field
  const configFile = join(dir, 'providers.json');
  await writeFile(
    configFile,
    JSON.stringify(
      [
        {
          id: 'legacy-gw',
          label: 'Legacy Gateway',
          wireApi: 'openai-responses',
          baseUrl: 'https://legacy.example.test/v1',
          apiKey: 'legacy-secret',
        },
      ],
      null,
      2,
    ),
    'utf8',
  );

  const journal = new SendJournal(dir);
  const providers = new ProviderStore(dir, {});
  const service = new PierService([], () => true);
  const app = buildServer({ service, journal, providers });
  await app.ready();
  t.after(() => app.close());
  const auth = { authorization: `Bearer ${journal.token}` };

  // Legacy config loads cleanly with zero extra `capabilities` property
  const legacyProfile = providers.get('legacy-gw');
  assert.ok(legacyProfile);
  assert.equal(Object.hasOwn(legacyProfile, 'capabilities'), false);
  const legacyResolved = await providers.resolve('legacy-gw', ['openai-responses']);
  assert.equal(Object.hasOwn(legacyResolved.profile, 'capabilities'), false);

  // 2. HTTP PUT creates custom provider with capabilities: { remoteCompaction: 'v2' }
  const putRes = await app.inject({
    method: 'PUT',
    url: '/api/providers/custom-compact',
    headers: auth,
    payload: {
      label: 'Custom Compact Gateway',
      wireApi: 'openai-responses',
      baseUrl: 'https://custom-compact.example.test/v1',
      apiKey: 'custom-secret',
      capabilities: { remoteCompaction: 'v2' },
    },
  });
  assert.equal(putRes.statusCode, 200);
  assert.deepEqual(putRes.json<ProviderProfile>().capabilities, { remoteCompaction: 'v2' });

  // Verify persistence across a brand-new ProviderStore instance
  const reloadedStore = new ProviderStore(dir, {});
  assert.deepEqual(reloadedStore.get('custom-compact')?.capabilities, { remoteCompaction: 'v2' });
  const reloadedResolved = await reloadedStore.resolve('custom-compact', ['openai-responses']);
  assert.deepEqual(reloadedResolved.profile.capabilities, { remoteCompaction: 'v2' });
  assert.equal(reloadedResolved.apiKey, 'custom-secret');

  // Verify broker dispatch from reloaded store carries capabilities
  const brokerResolved = (await dispatchBrokerHostCall(
    {
      method: 'host.providers.resolve',
      providerId: 'custom-compact',
      wireApis: ['openai-responses'],
    },
    reloadedStore,
    new Map(),
  )) as ResolvedProvider;
  assert.deepEqual(brokerResolved.profile.capabilities, { remoteCompaction: 'v2' });

  // 3. Invalid inputs via HTTP PUT and direct store.upsert are rejected with 400 without corrupting disk state
  for (const invalidCaps of [
    { remoteCompaction: 'v1' },
    { remoteCompaction: 'invalid' },
    { remoteCompaction: 42 },
    { remote_compaction: 'v2' },
    null,
    'v2',
  ]) {
    const badHttp = await app.inject({
      method: 'PUT',
      url: '/api/providers/custom-compact',
      headers: auth,
      payload: {
        label: 'Custom Compact Gateway',
        wireApi: 'openai-responses',
        baseUrl: 'https://custom-compact.example.test/v1',
        capabilities: invalidCaps,
      },
    });
    assert.equal(badHttp.statusCode, 400);

    assert.throws(
      () =>
        providers.upsert({
          id: 'custom-compact',
          label: 'Custom Compact Gateway',
          wireApi: 'openai-responses',
          baseUrl: 'https://custom-compact.example.test/v1',
          capabilities: invalidCaps as unknown as ProviderCapabilities,
        }),
      (err: unknown) =>
        err instanceof PierError && err.code === 'invalid_provider' && err.status === 400,
    );
  }
  // Previous valid config remains intact on disk
  assert.deepEqual(new ProviderStore(dir, {}).get('custom-compact')?.capabilities, {
    remoteCompaction: 'v2',
  });

  // 4. Clearing capabilities via empty object `{}` or omitting `capabilities` removes it cleanly from disk
  const clearEmptyRes = await app.inject({
    method: 'PUT',
    url: '/api/providers/custom-compact',
    headers: auth,
    payload: {
      label: 'Custom Compact Gateway',
      wireApi: 'openai-responses',
      baseUrl: 'https://custom-compact.example.test/v1',
      capabilities: {},
    },
  });
  assert.equal(clearEmptyRes.statusCode, 200);
  assert.equal(Object.hasOwn(clearEmptyRes.json<ProviderProfile>(), 'capabilities'), false);
  const rawAfterClear = JSON.parse(await readFile(configFile, 'utf8')) as Array<
    Record<string, unknown>
  >;
  const savedAfterClear = rawAfterClear.find((entry) => entry.id === 'custom-compact');
  assert.ok(savedAfterClear);
  assert.equal(Object.hasOwn(savedAfterClear, 'capabilities'), false);
  assert.equal(savedAfterClear.apiKey, 'custom-secret');

  // Re-add then clear by omitting `capabilities`
  providers.upsert({
    id: 'custom-compact',
    label: 'Custom Compact Gateway',
    wireApi: 'openai-responses',
    baseUrl: 'https://custom-compact.example.test/v1',
    capabilities: { remoteCompaction: 'v2' },
  });
  assert.deepEqual(providers.get('custom-compact')?.capabilities, { remoteCompaction: 'v2' });
  providers.upsert({
    id: 'custom-compact',
    label: 'Custom Compact Gateway',
    wireApi: 'openai-responses',
    baseUrl: 'https://custom-compact.example.test/v1',
  });
  assert.equal(Object.hasOwn(providers.get('custom-compact') ?? {}, 'capabilities'), false);
  assert.equal(
    Object.hasOwn(new ProviderStore(dir, {}).get('legacy-gw') ?? {}, 'capabilities'),
    false,
  );
});
