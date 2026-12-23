import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inspect } from 'node:util';
import {
  PierError,
  type Adapter,
  type NativeSession,
  type ProviderProfile,
  type ReplyModels,
} from '@ai-pier/core';
import { PierService } from '@ai-pier/core/service';
import type { RoutingDecision } from '@ai-pier/core/routing';
import { registerDeviceCatalogMetaHandlers } from '../src/device-node-catalog-meta.ts';
import type { DeviceRequestHandler } from '../src/device-node-requests.ts';
import { SendJournal } from '../src/journal.ts';
import {
  hasResolvedExtensionCredentials,
  hasResolvedExtensionCredentialsAsync,
} from '../src/provider-credentials.ts';
import { ProviderStore } from '../src/provider-store.ts';
import { buildServer } from '../src/server.ts';

const nativeModels: ReplyModels = {
  controls: { model: true, effort: true },
  models: [
    {
      id: 'native-model-1',
      name: 'Native Model 1',
      isDefault: true,
      defaultEffort: 'medium',
      efforts: [
        { id: 'low', description: 'Low' },
        { id: 'medium', description: 'Medium' },
        { id: 'high', description: 'High' },
      ],
      acceptsImages: true,
    },
  ],
};

function makeAdapter(): Adapter {
  const sessions = new Map<string, NativeSession>();
  return {
    agent: 'codex',
    supportedWireApis: ['openai-responses'],
    async list() {
      return [...sessions.values()];
    },
    async lookup(nativeId) {
      const found = sessions.get(nativeId);
      if (!found) throw new PierError('not_found', 'Not found', 404);
      return found;
    },
    async read(nativeId) {
      const found = sessions.get(nativeId);
      if (!found) throw new PierError('not_found', 'Not found', 404);
      return {
        session: found,
        messages: [],
        access: { mode: 'reply' as const },
        canConfigureReply: true,
      };
    },
    async createModels() {
      return nativeModels;
    },
    async replyModels() {
      return nativeModels;
    },
    async create(cwd, text) {
      const nativeId = 'created-1';
      sessions.set(nativeId, {
        nativeId,
        title: text.slice(0, 20),
        cwd,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      return { nativeId };
    },
    async send(nativeId) {
      return { nativeId };
    },
  };
}

test('hasResolvedExtensionCredentials evaluates sync/async resolvers and fails closed without leaking secrets', async () => {
  const secretValue = 'sk-super-secret-value-1234567890';
  const baseDef = {
    id: 'ext-check',
    label: 'Ext Check',
    wireApi: 'openai-responses' as const,
    baseUrl: 'https://gateway.example.test/v1',
  };

  assert.equal(hasResolvedExtensionCredentials({ ...baseDef }), false);
  assert.equal(await hasResolvedExtensionCredentialsAsync({ ...baseDef }), false);

  assert.equal(
    hasResolvedExtensionCredentials({ ...baseDef, resolveCredentials: () => undefined }),
    false,
  );
  assert.equal(
    hasResolvedExtensionCredentials({ ...baseDef, resolveCredentials: () => ({ apiKey: '' }) }),
    false,
  );
  assert.equal(
    hasResolvedExtensionCredentials({ ...baseDef, resolveCredentials: () => ({ apiKey: '   ' }) }),
    false,
  );
  assert.equal(
    hasResolvedExtensionCredentials({
      ...baseDef,
      resolveCredentials: () => ({ publicHeaders: { 'X-Tenant': 'team-a' } }),
    }),
    false,
  );
  assert.equal(
    hasResolvedExtensionCredentials({
      ...baseDef,
      resolveCredentials: () => ({ apiKey: 'invalid\nkey' }),
    }),
    false,
  );
  assert.equal(
    hasResolvedExtensionCredentials({
      ...baseDef,
      resolveCredentials: () => ({ apiKey: secretValue }),
    }),
    true,
  );

  // Throwing sync resolver fails closed
  assert.equal(
    hasResolvedExtensionCredentials({
      ...baseDef,
      resolveCredentials: () => {
        throw new Error(`vault error with ${secretValue}`);
      },
    }),
    false,
  );
  assert.equal(
    await hasResolvedExtensionCredentialsAsync({
      ...baseDef,
      resolveCredentials: () => {
        throw new Error(`vault error with ${secretValue}`);
      },
    }),
    false,
  );

  // Async resolvers: sync check fails closed, async check resolves accurately
  const asyncEmptyDef = {
    ...baseDef,
    resolveCredentials: async () => ({ apiKey: '' }),
  };
  assert.equal(hasResolvedExtensionCredentials(asyncEmptyDef), false);
  assert.equal(await hasResolvedExtensionCredentialsAsync(asyncEmptyDef), false);

  const asyncValidDef = {
    ...baseDef,
    resolveCredentials: async () => ({ apiKey: secretValue }),
  };
  assert.equal(hasResolvedExtensionCredentials(asyncValidDef), false);
  assert.equal(await hasResolvedExtensionCredentialsAsync(asyncValidDef), true);

  const asyncRejectDef = {
    ...baseDef,
    resolveCredentials: async () => {
      throw new Error(`rejected with ${secretValue}`);
    },
  };
  assert.equal(hasResolvedExtensionCredentials(asyncRejectDef), false);
  assert.equal(await hasResolvedExtensionCredentialsAsync(asyncRejectDef), false);

  // Never-resolving async resolver hits bounded timeout and fails closed without hanging
  const stalledDef = {
    ...baseDef,
    resolveCredentials: () => new Promise<undefined>(() => {}),
  };
  const startedAt = performance.now();
  assert.equal(await hasResolvedExtensionCredentialsAsync(stalledDef, 30), false);
  assert.ok(performance.now() - startedAt < 1_000, 'stalled resolver must fail closed quickly');
});

test('ProviderStore, HTTP API, DeviceNode RPC, and route recommend reflect real-time extension credentials without leaking secrets', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-ext-creds-'));
  const workDir = join(dir, 'repo');
  await mkdir(workDir, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  let syncApiKey: string | undefined = undefined;
  let asyncApiKey: string | undefined = undefined;
  const syncSecret = 'sk-sync-secret-token-abcdef123456';
  const asyncSecret = 'sk-async-secret-token-fedcba654321';

  const providers = new ProviderStore(dir, {});
  providers.registerExtension('demo-ext', {
    providers: [
      {
        id: 'ext-sync-gw',
        label: 'Sync Extension Gateway',
        wireApi: 'openai-responses',
        baseUrl: 'https://sync-gw.example.test/v1',
        defaultModel: 'ext-sync-pro',
        models: ['ext-sync-pro'],
        resolveCredentials: () => (syncApiKey !== undefined ? { apiKey: syncApiKey } : undefined),
        listModels: async () => [{ id: 'ext-sync-pro', name: 'Ext Sync Pro' }],
      },
      {
        id: 'ext-async-gw',
        label: 'Async Extension Gateway',
        wireApi: 'openai-responses',
        baseUrl: 'https://async-gw.example.test/v1',
        defaultModel: 'ext-async-pro',
        models: ['ext-async-pro'],
        resolveCredentials: async () =>
          asyncApiKey !== undefined ? { apiKey: asyncApiKey } : undefined,
        listModels: async () => [{ id: 'ext-async-pro', name: 'Ext Async Pro' }],
      },
      {
        id: 'ext-throwing-gw',
        label: 'Throwing Extension Gateway',
        wireApi: 'openai-responses',
        baseUrl: 'https://broken-gw.example.test/v1',
        defaultModel: 'ext-broken-pro',
        models: ['ext-broken-pro'],
        resolveCredentials: async () => {
          throw new Error(`credential lookup failed: ${asyncSecret}`);
        },
        listModels: async () => [{ id: 'ext-broken-pro', name: 'Ext Broken Pro' }],
      },
    ],
  });

  // Set unconfigured extension as default gateway for openai-responses to test the worst-case pollution path.
  providers.setDefaultForWireApi('openai-responses', 'ext-sync-gw');

  const service = new PierService(
    [{ adapter: makeAdapter(), source: join(dir, 'codex-src') }],
    () => true,
  );
  const journal = new SendJournal(dir);
  const app = buildServer({ service, journal, providers });
  await app.ready();
  t.after(async () => {
    await app.close();
    await providers.close();
  });

  const auth = { authorization: 'Bearer ' + journal.token };

  // Also register DeviceNode RPC handlers to verify remote providers RPC parity.
  const rpcHandlers = new Map<string, (params: unknown) => Promise<unknown>>();
  const serve: DeviceRequestHandler = (method, schema, handler) => {
    rpcHandlers.set(method, async (params) => handler(schema.parse(params)));
  };
  registerDeviceCatalogMetaHandlers(serve, { service, providers });
  const callNodeProvidersRpc = async () =>
    (await rpcHandlers.get('providers')!({})) as ProviderProfile[];

  // 1. Before any API key is configured: all three extensions report hasCredentials: false
  assert.equal(providers.get('ext-sync-gw')?.hasCredentials, false);
  assert.equal((await providers.getAsync('ext-async-gw'))?.hasCredentials, false);
  assert.equal((await providers.getAsync('ext-throwing-gw'))?.hasCredentials, false);

  const resolvedUnconfigured = await providers.resolve('ext-sync-gw');
  assert.equal(resolvedUnconfigured.profile.hasCredentials, false);
  assert.equal(resolvedUnconfigured.apiKey, undefined);

  const listRes1 = await app.inject({ method: 'GET', url: '/api/providers', headers: auth });
  assert.equal(listRes1.statusCode, 200);
  const profiles1 = listRes1.json<ProviderProfile[]>();
  assert.equal(profiles1.find((p) => p.id === 'ext-sync-gw')?.hasCredentials, false);
  assert.equal(profiles1.find((p) => p.id === 'ext-async-gw')?.hasCredentials, false);
  assert.equal(profiles1.find((p) => p.id === 'ext-throwing-gw')?.hasCredentials, false);
  assert.equal(profiles1.find((p) => p.id === 'native')?.hasCredentials, true);
  assert.doesNotMatch(listRes1.body, new RegExp(`${syncSecret}|${asyncSecret}`));

  const nodeRpc1 = await callNodeProvidersRpc();
  assert.equal(nodeRpc1.find((p) => p.id === 'ext-sync-gw')?.hasCredentials, false);
  assert.equal(nodeRpc1.find((p) => p.id === 'ext-async-gw')?.hasCredentials, false);
  assert.equal(nodeRpc1.find((p) => p.id === 'ext-throwing-gw')?.hasCredentials, false);

  // 2. route recommend MUST NOT recommend unconfigured extension gateways (even when set as default!)
  const rec1 = await app.inject({
    method: 'POST',
    url: '/api/routing/recommend',
    headers: auth,
    payload: { operation: 'create', role: 'work', target: { cwd: workDir } },
  });
  assert.equal(rec1.statusCode, 200);
  const decision1 = rec1.json<RoutingDecision>();
  assert.equal(decision1.status, 'recommended');
  assert.equal(decision1.settings?.provider, 'native');

  // Explicit request for an unconfigured extension gateway must be blocked, not recommended
  const recExplicitUnconfigured = await app.inject({
    method: 'POST',
    url: '/api/routing/recommend',
    headers: auth,
    payload: {
      operation: 'create',
      role: 'work',
      target: { cwd: workDir },
      explicit: { agent: 'codex', provider: 'ext-sync-gw' },
    },
  });
  assert.equal(recExplicitUnconfigured.statusCode, 200);
  assert.equal(recExplicitUnconfigured.json<RoutingDecision>().status, 'blocked');

  // 3. Configure valid API keys at runtime -> immediately reflected as hasCredentials: true
  syncApiKey = syncSecret;
  asyncApiKey = asyncSecret;

  assert.equal(providers.get('ext-sync-gw')?.hasCredentials, true);
  assert.equal(providers.list().find((p) => p.id === 'ext-sync-gw')?.hasCredentials, true);
  assert.equal((await providers.getAsync('ext-async-gw'))?.hasCredentials, true);
  assert.equal((await providers.getAsync('ext-throwing-gw'))?.hasCredentials, false);

  const listRes2 = await app.inject({ method: 'GET', url: '/api/providers', headers: auth });
  assert.equal(listRes2.statusCode, 200);
  const profiles2 = listRes2.json<ProviderProfile[]>();
  assert.equal(profiles2.find((p) => p.id === 'ext-sync-gw')?.hasCredentials, true);
  assert.equal(profiles2.find((p) => p.id === 'ext-async-gw')?.hasCredentials, true);
  assert.equal(profiles2.find((p) => p.id === 'ext-throwing-gw')?.hasCredentials, false);
  assert.doesNotMatch(listRes2.body, new RegExp(`${syncSecret}|${asyncSecret}`));

  const catalogRes2 = await app.inject({
    method: 'GET',
    url: '/api/create/catalog',
    headers: auth,
  });
  assert.equal(catalogRes2.statusCode, 200);
  assert.doesNotMatch(catalogRes2.body, new RegExp(`${syncSecret}|${asyncSecret}`));

  const nodeRpc2 = await callNodeProvidersRpc();
  assert.equal(nodeRpc2.find((p) => p.id === 'ext-sync-gw')?.hasCredentials, true);
  assert.equal(nodeRpc2.find((p) => p.id === 'ext-async-gw')?.hasCredentials, true);
  assert.equal(nodeRpc2.find((p) => p.id === 'ext-throwing-gw')?.hasCredentials, false);

  // Resolved provider never leaks secret through JSON.stringify or util.inspect
  const resolvedConfigured = await providers.resolve('ext-async-gw');
  assert.equal(resolvedConfigured.profile.hasCredentials, true);
  assert.equal(resolvedConfigured.apiKey, asyncSecret);
  assert.doesNotMatch(JSON.stringify(resolvedConfigured), new RegExp(asyncSecret));
  assert.doesNotMatch(inspect(resolvedConfigured), new RegExp(asyncSecret));

  // 4. Now that the default extension gateway has valid credentials, route recommend selects it
  const rec2 = await app.inject({
    method: 'POST',
    url: '/api/routing/recommend',
    headers: auth,
    payload: { operation: 'create', role: 'work', target: { cwd: workDir } },
  });
  assert.equal(rec2.statusCode, 200);
  const decision2 = rec2.json<RoutingDecision>();
  assert.equal(decision2.status, 'recommended');
  assert.equal(decision2.settings?.provider, 'ext-sync-gw');

  // 5. Revoking key back to blank string immediately flips hasCredentials back to false
  syncApiKey = '   ';
  const listRes3 = await app.inject({ method: 'GET', url: '/api/providers', headers: auth });
  assert.equal(
    listRes3.json<ProviderProfile[]>().find((p) => p.id === 'ext-sync-gw')?.hasCredentials,
    false,
  );

  // 6. Keyless local custom proxy (e.g. local Ollama/LiteLLM) set as default gateway
  //    MUST still be recommended by route recommend, while keyless extension stays blocked.
  providers.upsert({
    id: 'local-no-key-gw',
    label: 'Local No-Key Proxy',
    wireApi: 'openai-responses',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'local-coder-7b',
    models: ['local-coder-7b'],
  });
  providers.setDefaultForWireApi('openai-responses', 'local-no-key-gw');

  const listRes4 = await app.inject({ method: 'GET', url: '/api/providers', headers: auth });
  const profiles4 = listRes4.json<ProviderProfile[]>();
  assert.equal(profiles4.find((p) => p.id === 'local-no-key-gw')?.hasCredentials, false);
  assert.equal(profiles4.find((p) => p.id === 'ext-sync-gw')?.hasCredentials, false);

  const recCustomDefault = await app.inject({
    method: 'POST',
    url: '/api/routing/recommend',
    headers: auth,
    payload: { operation: 'create', role: 'work', target: { cwd: workDir } },
  });
  assert.equal(recCustomDefault.statusCode, 200);
  const decisionCustom = recCustomDefault.json<RoutingDecision>();
  assert.equal(decisionCustom.status, 'recommended');
  assert.equal(decisionCustom.settings?.provider, 'local-no-key-gw');

  const recStillBlockedExt = await app.inject({
    method: 'POST',
    url: '/api/routing/recommend',
    headers: auth,
    payload: {
      operation: 'create',
      role: 'work',
      target: { cwd: workDir },
      explicit: { agent: 'codex', provider: 'ext-sync-gw' },
    },
  });
  assert.equal(recStillBlockedExt.statusCode, 200);
  assert.equal(recStillBlockedExt.json<RoutingDecision>().status, 'blocked');

  // 7. Unauthenticated extension provider (omitting resolveCredentials) has requiresCredentials unset
  //    and remains selectable in route recommend (no false block on keyless local extensions).
  providers.registerExtension('ext-no-auth', {
    providers: [
      {
        id: 'ext-keyless-gw',
        label: 'Keyless Local Extension Gateway',
        wireApi: 'openai-responses',
        baseUrl: 'http://127.0.0.1:9/v1',
        defaultModel: 'local-ext-model',
        models: ['local-ext-model'],
      },
    ],
  });
  const listRes5 = await app.inject({ method: 'GET', url: '/api/providers', headers: auth });
  const keylessExtProfile = listRes5
    .json<ProviderProfile[]>()
    .find((p) => p.id === 'ext-keyless-gw');
  assert.equal(keylessExtProfile?.hasCredentials, false);
  assert.equal(keylessExtProfile?.requiresCredentials, undefined);
  assert.equal(
    listRes5.json<ProviderProfile[]>().find((p) => p.id === 'ext-sync-gw')?.requiresCredentials,
    true,
  );

  const recKeylessExt = await app.inject({
    method: 'POST',
    url: '/api/routing/recommend',
    headers: auth,
    payload: {
      operation: 'create',
      role: 'work',
      target: { cwd: workDir },
      explicit: { agent: 'codex', provider: 'ext-keyless-gw' },
    },
  });
  assert.equal(recKeylessExt.statusCode, 200);
  const decisionKeylessExt = recKeylessExt.json<RoutingDecision>();
  assert.equal(decisionKeylessExt.status, 'recommended');
  assert.equal(decisionKeylessExt.settings?.provider, 'ext-keyless-gw');
});
