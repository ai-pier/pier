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
import { createAgentToolExecutor, parseAgentToolCall } from '../src/agent-tools.ts';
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

  // 4. Omitting `capabilities` on metadata edits preserves existing capabilities (matches apiKey semantics)
  const preserveRes = await app.inject({
    method: 'PUT',
    url: '/api/providers/custom-compact',
    headers: auth,
    payload: {
      label: 'Custom Compact Renamed',
      wireApi: 'openai-responses',
      baseUrl: 'https://custom-compact.example.test/v1',
    },
  });
  assert.equal(preserveRes.statusCode, 200);
  assert.equal(preserveRes.json<ProviderProfile>().label, 'Custom Compact Renamed');
  assert.deepEqual(preserveRes.json<ProviderProfile>().capabilities, { remoteCompaction: 'v2' });
  assert.deepEqual(new ProviderStore(dir, {}).get('custom-compact')?.capabilities, {
    remoteCompaction: 'v2',
  });

  // Direct store.upsert omitting `capabilities` also preserves existing value
  providers.upsert({
    id: 'custom-compact',
    label: 'Custom Compact Store Edit',
    wireApi: 'openai-responses',
    baseUrl: 'https://custom-compact.example.test/v1',
  });
  assert.deepEqual(providers.get('custom-compact')?.capabilities, { remoteCompaction: 'v2' });

  // 5. Explicit empty object `{}` clears capabilities cleanly from disk while preserving apiKey
  const clearEmptyRes = await app.inject({
    method: 'PUT',
    url: '/api/providers/custom-compact',
    headers: auth,
    payload: {
      label: 'Custom Compact Cleared',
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
  assert.equal(
    Object.hasOwn(new ProviderStore(dir, {}).get('legacy-gw') ?? {}, 'capabilities'),
    false,
  );
});

test('translateResolvedProvider strips upstream capabilities fail-closed unless translator explicitly declares valid target capabilities', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-provider-caps-translate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Translator omitting target.capabilities strips upstream capabilities
  const storeStrip = new ProviderStore(dir, {});
  storeStrip.registerExtension('upstream-ext', {
    providers: [
      {
        id: 'upstream-compact',
        label: 'Upstream Compact',
        wireApi: 'openai-responses',
        baseUrl: 'https://upstream.example.test/v1',
        capabilities: { remoteCompaction: 'v2' },
        resolveCredentials: () => ({ apiKey: 'up-secret' }),
      },
    ],
    translators: [
      {
        fromWireApi: 'anthropic-messages',
        toWireApi: 'openai-responses',
        async prepare() {
          return { baseUrl: 'http://127.0.0.1:41001/v1' };
        },
      },
    ],
  });
  const stripped = await storeStrip.resolve('upstream-compact', ['anthropic-messages']);
  assert.equal(stripped.profile.wireApi, 'anthropic-messages');
  assert.equal(stripped.profile.baseUrl, 'http://127.0.0.1:41001/v1');
  assert.equal(Object.hasOwn(stripped.profile, 'capabilities'), false);

  // 2. Translator explicitly declaring valid target.capabilities propagates frozen capabilities
  const storeDeclare = new ProviderStore(dir, {});
  storeDeclare.registerExtension('upstream-ext-2', {
    providers: [
      {
        id: 'upstream-plain',
        label: 'Upstream Plain',
        wireApi: 'anthropic-messages',
        baseUrl: 'https://upstream-anth.example.test/v1',
        resolveCredentials: () => ({ apiKey: 'anth-secret' }),
      },
    ],
    translators: [
      {
        fromWireApi: 'openai-responses',
        toWireApi: 'anthropic-messages',
        async prepare() {
          return {
            baseUrl: 'http://127.0.0.1:41002/v1',
            capabilities: { remoteCompaction: 'v2' },
          };
        },
      },
    ],
  });
  const declared = await storeDeclare.resolve('upstream-plain', ['openai-responses']);
  assert.equal(declared.profile.wireApi, 'openai-responses');
  assert.deepEqual(declared.profile.capabilities, { remoteCompaction: 'v2' });
  assert.equal(Object.isFrozen(declared.profile.capabilities), true);

  // 3. Translator returning invalid target.capabilities fails closed and invokes release()
  let released = 0;
  const storeInvalid = new ProviderStore(dir, {});
  storeInvalid.registerExtension('upstream-ext-3', {
    providers: [
      {
        id: 'upstream-bad-target',
        label: 'Upstream Bad Target',
        wireApi: 'anthropic-messages',
        baseUrl: 'https://upstream-bad.example.test/v1',
      },
    ],
    translators: [
      {
        fromWireApi: 'openai-responses',
        toWireApi: 'anthropic-messages',
        async prepare() {
          return {
            baseUrl: 'http://127.0.0.1:41003/v1',
            capabilities: { remoteCompaction: 'v1' } as unknown as ProviderCapabilities,
            release: () => {
              released += 1;
            },
          };
        },
      },
    ],
  });
  await assert.rejects(
    () => storeInvalid.resolve('upstream-bad-target', ['openai-responses']),
    (err: unknown) =>
      err instanceof PierError && err.code === 'invalid_provider' && err.status === 400,
  );
  assert.equal(released, 1);
});

test('readStoredProviders loads newer or unrecognized capabilities forward-compatibly without dropping provider or apiKey', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-provider-caps-fwd-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeFile(
    join(dir, 'providers.json'),
    JSON.stringify(
      [
        {
          id: 'future-extra-key',
          label: 'Future Extra Key Gateway',
          wireApi: 'openai-responses',
          baseUrl: 'https://future-extra.example.test/v1',
          apiKey: 'secret-extra-key',
          capabilities: { remoteCompaction: 'v2', futureCap: true },
        },
        {
          id: 'future-enum-v3',
          label: 'Future Enum v3 Gateway',
          wireApi: 'openai-responses',
          baseUrl: 'https://future-v3.example.test/v1',
          apiKey: 'secret-v3-key',
          capabilities: { remoteCompaction: 'v3' },
        },
        {
          id: 'corrupt-caps-type',
          label: 'Corrupt Caps Type Gateway',
          wireApi: 'openai-responses',
          baseUrl: 'https://corrupt-caps.example.test/v1',
          apiKey: 'secret-corrupt-key',
          capabilities: 'not-an-object',
        },
      ],
      null,
      2,
    ),
    'utf8',
  );

  const store = new ProviderStore(dir, {});

  const resolvedExtra = await store.resolve('future-extra-key', ['openai-responses']);
  assert.deepEqual(resolvedExtra.profile.capabilities, { remoteCompaction: 'v2' });
  assert.equal(resolvedExtra.apiKey, 'secret-extra-key');

  const resolvedV3 = await store.resolve('future-enum-v3', ['openai-responses']);
  assert.equal(Object.hasOwn(resolvedV3.profile, 'capabilities'), false);
  assert.equal(resolvedV3.apiKey, 'secret-v3-key');

  const resolvedCorrupt = await store.resolve('corrupt-caps-type', ['openai-responses']);
  assert.equal(Object.hasOwn(resolvedCorrupt.profile, 'capabilities'), false);
  assert.equal(resolvedCorrupt.apiKey, 'secret-corrupt-key');

  // Write path remains strictly fail-closed on unknown capability keys or future enums
  assert.throws(
    () =>
      store.upsert({
        id: 'strict-write-check',
        label: 'Strict Write Check',
        wireApi: 'openai-responses',
        baseUrl: 'https://strict.example.test/v1',
        capabilities: {
          remoteCompaction: 'v2',
          futureCap: true,
        } as unknown as ProviderCapabilities,
      }),
    (err: unknown) =>
      err instanceof PierError && err.code === 'invalid_provider' && err.status === 400,
  );
  assert.throws(
    () =>
      store.upsert({
        id: 'strict-write-check',
        label: 'Strict Write Check',
        wireApi: 'openai-responses',
        baseUrl: 'https://strict.example.test/v1',
        capabilities: { remoteCompaction: 'v3' } as unknown as ProviderCapabilities,
      }),
    (err: unknown) =>
      err instanceof PierError && err.code === 'invalid_provider' && err.status === 400,
  );
});

test('MCP provider_upsert tool validates, persists, preserves on omit, and clears capabilities on empty object', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-provider-caps-mcp-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const journal = new SendJournal(dir);
  const providers = new ProviderStore(dir, {});
  const service = new PierService([], () => true);
  const app = buildServer({ service, journal, providers });
  await app.ready();
  t.after(() => app.close());

  const execute = createAgentToolExecutor(app, journal.token);

  // 1. Create with capabilities: { remoteCompaction: 'v2' }
  const createCall = parseAgentToolCall({
    tool: 'provider_upsert',
    args: {
      id: 'mcp-gw',
      label: 'MCP Gateway',
      wireApi: 'openai-responses',
      baseUrl: 'https://mcp-gw.example.test/v1',
      apiKey: 'mcp-secret',
      capabilities: { remoteCompaction: 'v2' },
      verify: false,
    },
  });
  const createResult = (await execute(createCall)) as { provider: ProviderProfile };
  assert.deepEqual(createResult.provider.capabilities, { remoteCompaction: 'v2' });
  assert.deepEqual(new ProviderStore(dir, {}).get('mcp-gw')?.capabilities, {
    remoteCompaction: 'v2',
  });

  // 2. Invalid values are rejected fail-closed at parseAgentToolCall
  for (const invalidCaps of [
    { remoteCompaction: 'v1' },
    { remote_compaction: 'v2' },
    { remoteCompaction: 'v2', extra: true },
    'v2',
    null,
  ]) {
    assert.throws(
      () =>
        parseAgentToolCall({
          tool: 'provider_upsert',
          args: {
            id: 'mcp-gw',
            label: 'MCP Gateway',
            wireApi: 'openai-responses',
            baseUrl: 'https://mcp-gw.example.test/v1',
            capabilities: invalidCaps,
            verify: false,
          },
        }),
      (err: unknown) =>
        err instanceof PierError && err.code === 'invalid_request' && err.status === 400,
    );
  }

  // 3. Omitting capabilities on edit preserves existing capabilities & apiKey
  const editCall = parseAgentToolCall({
    tool: 'provider_upsert',
    args: {
      id: 'mcp-gw',
      label: 'MCP Gateway Renamed',
      wireApi: 'openai-responses',
      baseUrl: 'https://mcp-gw.example.test/v1',
      verify: false,
    },
  });
  const editResult = (await execute(editCall)) as { provider: ProviderProfile };
  assert.equal(editResult.provider.label, 'MCP Gateway Renamed');
  assert.deepEqual(editResult.provider.capabilities, { remoteCompaction: 'v2' });
  assert.equal((await providers.resolve('mcp-gw', ['openai-responses'])).apiKey, 'mcp-secret');

  // 4. Passing capabilities: {} explicitly clears capabilities while keeping apiKey
  const clearCall = parseAgentToolCall({
    tool: 'provider_upsert',
    args: {
      id: 'mcp-gw',
      label: 'MCP Gateway Cleared',
      wireApi: 'openai-responses',
      baseUrl: 'https://mcp-gw.example.test/v1',
      capabilities: {},
      verify: false,
    },
  });
  const clearResult = (await execute(clearCall)) as { provider: ProviderProfile };
  assert.equal(Object.hasOwn(clearResult.provider, 'capabilities'), false);
  const reloaded = await new ProviderStore(dir, {}).resolve('mcp-gw', ['openai-responses']);
  assert.equal(Object.hasOwn(reloaded.profile, 'capabilities'), false);
  assert.equal(reloaded.apiKey, 'mcp-secret');
});
