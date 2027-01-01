import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import {
  PierError,
  SCOPED_PROJECTION_SCHEMA_VERSION,
  type ScopedShareCredentialHost,
  type ScopedShareProvider,
} from '@ai-pier/core';
import { pluginProtocolVersion, type PierPlugin } from '@ai-pier/core/plugin';
import {
  pluginServer,
  type PluginHostBindings,
  type PluginServerHost,
} from '../src/plugin-server.ts';
import {
  attachScopedShareProviderHost,
  createScopedShareProviderHost,
  createUnavailableScopedShareCredentials,
} from '../src/scoped-share/provider-host.ts';
import { ScopedShareRegistry } from '../src/scoped-share/registry.ts';

function makeProvider(
  key: string,
  options?: { onClose?: () => void | Promise<void> },
): ScopedShareProvider {
  return {
    key,
    async resolveGuest() {
      return undefined;
    },
    async authorize(input) {
      return {
        grant: input.grant,
        ...(input.resource && { resource: input.resource }),
        revision: '1',
        authorizationVersion: '1',
      };
    },
    async readProjection() {
      return {
        schemaVersion: SCOPED_PROJECTION_SCHEMA_VERSION,
        revision: '1',
        authorizationVersion: '1',
        resource: { id: 'scope-1', title: 'Shared Scope' },
        sessions: [],
        relations: [],
        documents: [],
        capabilities: { sendText: false },
      };
    },
    async subscribe() {
      return {
        revision: '1',
        authorizationVersion: '1',
        close() {},
      };
    },
    ...(options?.onClose && { close: options.onClose }),
  };
}

function makeMinimalServerHost(): PluginServerHost {
  return {
    stateDir: '/tmp/pier-scoped-registry-test',
    log() {},
    notifyWorkspaceChange() {},
    onPluginEvent: () => () => {},
    onEvent: () => () => {},
    onHumanSend: () => () => {},
    onHumanSendLifecycle: () => () => {},
    onSessionCreated: () => () => {},
    workspace: () => ({ id: 'ws-1', role: 'hub' }),
    onWorkspaceChange: () => () => {},
    captureSubject: () => undefined,
    async requestAs() {
      return {};
    },
    watchEvents: () => () => {},
    registerCreatePromptContributor() {},
    registerSendPromptContributor() {},
    async listSessions() {
      return { sessions: [], issues: [] };
    },
    async readSession() {
      throw new PierError('not_found', 'unused', 404);
    },
    async readSessionConfiguration() {
      throw new PierError('not_found', 'unused', 404);
    },
    creationCapabilities: () => ({ pierMcp: false }),
    permissionModes: () => [],
    async sendSystemMessage() {
      throw new PierError('not_found', 'unused', 404);
    },
    async readOperation() {
      return undefined;
    },
    listProviders: () => [],
    listRuntimeRoots: () => [],
  } as unknown as PluginServerHost;
}

function makeMinimalBindings(): PluginHostBindings {
  return {
    getRequestPrincipal: () => ({ id: 'admin', role: 'admin' as const }),
    getTrustedCallerSession: () => undefined,
    authorizeResource: async () => true,
    authorizeSession: async () => true,
    forwardInternalAuth: () => ({ headers: {} }),
    registerRoutes() {},
    registerAttentionProvider() {},
    registerAttentionFilter() {},
    listAttention: async () => [],
    registerSessionTopologyProvider: () => () => {},
    readSessionTopology: async () => new Map(),
    readSessionTopologyOverview: async () => ({
      available: false,
      hasProvider: false,
      providerCount: 0,
      items: new Map(),
    }),
    readCapabilityAvailability: () => ({
      topology: { available: false, hasProvider: false, providerCount: 0 },
      schedules: { available: false, hasProvider: false, providerCount: 0 },
      channels: { available: false, hasProvider: false, providerCount: 0 },
      usage: { available: false, hasProvider: false, providerCount: 0 },
      summaries: { available: false, hasProvider: false, providerCount: 0 },
    }),
    readCapabilityOverview: async () => ({
      capabilities: {
        topology: { available: false, hasProvider: false, providerCount: 0 },
        schedules: { available: false, hasProvider: false, providerCount: 0 },
        channels: { available: false, hasProvider: false, providerCount: 0 },
        usage: { available: false, hasProvider: false, providerCount: 0 },
        summaries: { available: false, hasProvider: false, providerCount: 0 },
      },
      extensions: [],
    }),
    registerScheduleOverviewProvider: () => () => {},
    readScheduleOverview: async () => ({
      available: false,
      hasProvider: false,
      providerCount: 0,
      items: [],
    }),
    registerChannelOverviewProvider: () => () => {},
    readChannelOverview: async () => ({
      available: false,
      hasProvider: false,
      providerCount: 0,
      items: [],
    }),
    registerUsageOverviewProvider: () => () => {},
    readUsageOverview: async () => ({
      available: false,
      hasProvider: false,
      providerCount: 0,
    }),
    registerExtensionSummaryProvider: () => () => {},
    readExtensionSummaries: async () => ({
      available: false,
      hasProvider: false,
      providerCount: 0,
      items: [],
    }),
    registerSessionProtectionProvider: () => () => {},
    hasOtherSessionProtectionProviders: () => false,
    readSessionProtection: async () => ({
      preventGrouping: false,
      preventAutomaticCapture: false,
    }),
    registerSessionTargetResolver() {},
    resolveSessionTarget: async () => undefined,
    registerSessionHealthProvider() {},
    readSessionHealth: async () => undefined,
    registerSessionSuccessionAdapter() {},
    listSuccessionCandidates: async () => [],
    executeSessionSuccession: async () => {
      throw new PierError('not_implemented', 'unused', 501);
    },
    inspectSessionSuccession: async () => ({ status: 'not_found' }),
    registerSessionSuccessionVerifier() {},
    verifySessionSuccession: async () => ({
      fromSessionId: '',
      toSessionId: '',
      verifiedAt: new Date().toISOString(),
      ok: true,
      checks: [],
    }),
    registerSessionCreationHook() {},
    registerDefaultPermissionModeResolver() {},
    registerQuotaOverviewProvider() {},
    readQuotaOverview: async () => [],
    readSessionReadCursors: async () => ({}),
    markSessionsRead: async () => ({}),
    registerRoutingScopeAuthorizer() {},
    resolveRoute: async () => {
      throw new PierError('not_implemented', 'unused', 501);
    },
    assertDispatchRouteAllowed: async () => {},
    createSession: async () => {
      throw new PierError('not_implemented', 'unused', 501);
    },
    readCreatedSessionId: () => undefined,
    registerWebSocket: () => ({ revoke: () => 0, activeCount: () => 0 }),
    issueStreamTicket: () => {
      throw new PierError('not_implemented', 'unused', 501);
    },
    consumeStreamTicket: () => undefined,
    listDevices: async () => [],
    getWorkspaceRole: async () => 'hub' as const,
    callDevicePlugin: async () => ({}),
    openDeviceStream: async () => {
      throw new PierError('not_implemented', 'unused', 501);
    },
    listSessionsForRequest: async () => ({ sessions: [], issues: [] }),
    emitPluginEvent() {},
  } as unknown as PluginHostBindings;
}

test('ScopedShareRegistry supports O(1) lookup, duplicate key rejection, owner-scoped unregister, and async close cleanup', async () => {
  const warnings: Array<{ message: string; fields: Record<string, unknown> }> = [];
  const registry = new ScopedShareRegistry({
    log(level, fields, message) {
      if (level === 'warn') warnings.push({ message, fields });
    },
  });

  // Empty registry fails closed without affecting normal operation.
  assert.equal(registry.size, 0);
  assert.equal(registry.hasAny(), false);
  assert.equal(registry.has('alpha'), false);
  assert.equal(registry.get('alpha'), undefined);
  assert.deepEqual(registry.listKeys(), []);
  assert.throws(
    () => registry.require('alpha'),
    (err: unknown) =>
      err instanceof PierError && err.code === 'scoped_share_unavailable' && err.status === 503,
  );

  // Invalid keys and incomplete contracts are rejected.
  assert.throws(
    () => registry.register('plugin-a', makeProvider('InvalidKey')),
    (err: unknown) =>
      err instanceof PierError &&
      err.code === 'invalid_scoped_share_provider' &&
      err.status === 400,
  );
  assert.throws(
    () =>
      registry.register('plugin-a', {
        key: 'broken',
      } as unknown as ScopedShareProvider),
    (err: unknown) =>
      err instanceof PierError &&
      err.code === 'invalid_scoped_share_provider' &&
      err.status === 400,
  );

  // Register and lookup.
  let alphaCloses = 0;
  const alpha = makeProvider('alpha', {
    onClose() {
      alphaCloses++;
    },
  });
  const disposeAlpha = registry.register('plugin-a', alpha);
  assert.equal(registry.size, 1);
  assert.equal(registry.hasAny(), true);
  assert.equal(registry.has('alpha'), true);
  assert.equal(registry.get('alpha'), alpha);
  assert.equal(registry.require('alpha'), alpha);
  assert.equal(registry.getEntry('alpha')?.ownerPluginId, 'plugin-a');

  // Duplicate key rejected from both same plugin and another plugin.
  assert.throws(
    () => registry.register('plugin-b', makeProvider('alpha')),
    (err: unknown) =>
      err instanceof PierError &&
      err.code === 'scoped_share_provider_conflict' &&
      err.status === 409,
  );
  assert.equal(registry.get('alpha'), alpha);

  // Cross-plugin unregister must be denied.
  assert.equal(registry.unregisterByOwner('plugin-b', 'alpha'), false);
  assert.equal(registry.get('alpha'), alpha);

  // Re-registering after clean unregister must not be affected by stale disposer.
  disposeAlpha();
  assert.equal(alphaCloses, 1);
  assert.equal(registry.get('alpha'), undefined);
  let replacementCloses = 0;
  const alphaReplacement = makeProvider('alpha', {
    onClose() {
      replacementCloses++;
    },
  });
  registry.register('plugin-a', alphaReplacement);
  disposeAlpha(); // stale disposer must be a no-op
  assert.equal(registry.get('alpha'), alphaReplacement);
  assert.equal(alphaCloses, 1);
  assert.equal(replacementCloses, 0);

  // Async close & failing close isolation during registry.close().
  let asyncCloseFinished = false;
  const beta = makeProvider('beta', {
    async onClose() {
      await new Promise((resolve) => setTimeout(resolve, 15));
      asyncCloseFinished = true;
    },
  });
  const gamma = makeProvider('gamma', {
    onClose() {
      throw new Error('boom on close');
    },
  });
  registry.register('plugin-b', beta);
  registry.register('plugin-c', gamma);
  assert.deepEqual([...registry.listKeys()].sort(), ['alpha', 'beta', 'gamma']);

  await registry.close();
  assert.equal(registry.isClosed, true);
  assert.equal(registry.size, 0);
  assert.equal(registry.hasAny(), false);
  assert.equal(replacementCloses, 1);
  assert.equal(asyncCloseFinished, true);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0]?.message, 'pier.scoped_share.provider_close_failed');
  assert.throws(
    () => registry.register('plugin-d', makeProvider('delta')),
    (err: unknown) =>
      err instanceof PierError && err.code === 'scoped_share_registry_closed' && err.status === 503,
  );
  assert.throws(
    () => registry.require('alpha'),
    (err: unknown) =>
      err instanceof PierError && err.code === 'scoped_share_unavailable' && err.status === 503,
  );
});

test('createScopedShareProviderHost exposes fail-closed credentials port by default and validates injected ports', async () => {
  const registry = new ScopedShareRegistry();
  const defaultHost = createScopedShareProviderHost({ registry });
  assert.equal(defaultHost.credentialsAvailable, false);
  assert.throws(
    () => defaultHost.credentials.generateShareId(),
    (err: unknown) =>
      err instanceof PierError &&
      err.code === 'scoped_share_credentials_unavailable' &&
      err.status === 503,
  );
  await assert.rejects(
    () => defaultHost.credentials.hashPassword('secret123'),
    (err: unknown) =>
      err instanceof PierError &&
      err.code === 'scoped_share_credentials_unavailable' &&
      err.status === 503,
  );
  const unavailable = createUnavailableScopedShareCredentials();
  assert.throws(() => unavailable.hashToken('tok'), PierError);

  assert.throws(
    () =>
      createScopedShareProviderHost({
        registry,
        credentials: { generateShareId: () => 'x' } as unknown as ScopedShareCredentialHost,
      }),
    (err: unknown) => err instanceof PierError && err.code === 'invalid_scoped_share_credentials',
  );

  const customCredentials: ScopedShareCredentialHost = {
    generateShareId: () => 'AbCdEfGhIjKlMnOpQrStUv',
    generateGuestToken: (provider) => ({
      token: `psg_${provider}.A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v`,
      tokenDigest: 'digest-1',
    }),
    hashToken: () => 'digest-1',
    hashPassword: async () => 'v1:salt:hash',
    verifyPassword: async (pw) => pw === 'ok',
    formatFragment: (provider, shareId) => `#${provider}-share=${shareId}`,
  };
  const wiredHost = createScopedShareProviderHost({ registry, credentials: customCredentials });
  assert.equal(wiredHost.credentialsAvailable, true);
  assert.equal(wiredHost.credentials.generateShareId(), 'AbCdEfGhIjKlMnOpQrStUv');
  assert.equal(await wiredHost.credentials.verifyPassword('ok', 'v1:salt:hash'), true);
});

test('pluginServer integrates ScopedShareRegistry lifecycle: rollback on init failure, conflict isolation, unsubscribe, and close', async (t) => {
  const app = Fastify();
  const host = makeMinimalServerHost();
  const bindings = makeMinimalBindings();
  const registry = new ScopedShareRegistry();
  const providerHost = createScopedShareProviderHost({ registry });
  attachScopedShareProviderHost(host, providerHost);

  let alphaClosed = 0;
  let failingClosed = 0;
  let deltaAsyncClosed = false;

  const pluginAlpha: PierPlugin = {
    protocolVersion: pluginProtocolVersion,
    id: 'plugin-alpha',
    name: 'Plugin Alpha',
    server(serverHost) {
      assert.ok(serverHost.scopedShare, 'attached host should expose scopedShare port');
      serverHost.scopedShare.registerProvider(
        makeProvider('alpha', {
          onClose() {
            alphaClosed++;
          },
        }),
      );
    },
  };

  const pluginFailingInit: PierPlugin = {
    protocolVersion: pluginProtocolVersion,
    id: 'plugin-failing',
    name: 'Plugin Failing',
    server(serverHost) {
      serverHost.scopedShare?.registerProvider(
        makeProvider('beta', {
          onClose() {
            failingClosed++;
          },
        }),
      );
      throw new Error('simulated init failure');
    },
  };

  const pluginConflict: PierPlugin = {
    protocolVersion: pluginProtocolVersion,
    id: 'plugin-conflict',
    name: 'Plugin Conflict',
    server(serverHost) {
      // Duplicate provider key owned by plugin-alpha must throw and leave plugin-alpha intact.
      serverHost.scopedShare?.registerProvider(makeProvider('alpha'));
    },
  };

  const pluginDelta: PierPlugin = {
    protocolVersion: pluginProtocolVersion,
    id: 'plugin-delta',
    name: 'Plugin Delta',
    server(serverHost) {
      serverHost.scopedShare?.registerProvider(
        makeProvider('delta', {
          async onClose() {
            await new Promise((resolve) => setTimeout(resolve, 10));
            deltaAsyncClosed = true;
          },
        }),
      );
    },
  };

  const ps = pluginServer(
    [pluginAlpha, pluginFailingInit, pluginConflict, pluginDelta],
    'master-secret-token',
  );
  await app.register(
    async (api) => {
      await ps.register(
        api,
        host,
        bindings,
        () => {},
        async () => ({}),
      );
      api.get('/ordinary-health', async () => ({ ok: true }));
    },
    { prefix: '/api' },
  );
  await app.ready();

  t.after(async () => {
    await ps.close(app);
    await app.close();
  });

  // Ordinary workspace routes keep working despite plugin init failures.
  const healthRes = await app.inject({ method: 'GET', url: '/api/ordinary-health' });
  assert.equal(healthRes.statusCode, 200);
  assert.deepEqual(healthRes.json(), { ok: true });

  // Failing and conflicting plugins are recorded in failures and rolled back cleanly.
  assert.deepEqual(ps.loadedIds(), ['plugin-alpha', 'plugin-delta']);
  assert.equal(ps.failures().length, 2);
  assert.equal(failingClosed, 1);
  assert.equal(registry.has('beta'), false);
  assert.equal(registry.has('alpha'), true);
  assert.equal(registry.has('delta'), true);
  assert.equal(registry.getEntry('alpha')?.ownerPluginId, 'plugin-alpha');

  // Explicit unsubscribe removes plugin-alpha's provider without touching plugin-delta.
  ps.unsubscribe('plugin-alpha');
  assert.equal(alphaClosed, 1);
  assert.equal(registry.has('alpha'), false);
  assert.equal(registry.has('delta'), true);

  // Closing pluginServer closes remaining providers asynchronously and shuts down registry.
  await ps.close(app);
  assert.equal(deltaAsyncClosed, true);
  assert.equal(registry.isClosed, true);
  assert.equal(registry.size, 0);
});

test('zero plugins leaves ScopedShareRegistry empty and ordinary workspace routes fully operational', async (t) => {
  const app = Fastify();
  const host = makeMinimalServerHost();
  const bindings = makeMinimalBindings();
  const registry = new ScopedShareRegistry();
  attachScopedShareProviderHost(host, createScopedShareProviderHost({ registry }));

  const ps = pluginServer([], 'master-secret-token');
  await app.register(
    async (api) => {
      await ps.register(
        api,
        host,
        bindings,
        () => {},
        async () => ({}),
      );
      api.get('/ping', async () => ({ ok: true }));
    },
    { prefix: '/api' },
  );
  await app.ready();

  t.after(async () => {
    await ps.close(app);
    await app.close();
  });

  assert.deepEqual(ps.loadedIds(), []);
  assert.deepEqual(ps.failures(), []);
  assert.equal(registry.size, 0);
  assert.throws(() => registry.require('any-provider'), PierError);

  const res = await app.inject({ method: 'GET', url: '/api/ping' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { ok: true });
});

test('new scoped-share modules in core and daemon have zero imports from plugins', () => {
  const root = join(import.meta.dirname, '../../..');
  const files = [
    'packages/core/src/scoped-share.ts',
    'packages/core/src/scoped-projection.ts',
    'packages/core/src/scoped-runtime.ts',
    'apps/daemon/src/scoped-share/registry.ts',
    'apps/daemon/src/scoped-share/provider-host.ts',
  ];
  const pluginImportPattern = /\bfrom\s+['"][^'"]*plugins\//;
  for (const rel of files) {
    const content = readFileSync(join(root, rel), 'utf8');
    assert.equal(pluginImportPattern.test(content), false, `${rel} must remain plugin-agnostic`);
  }
});
