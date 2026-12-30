import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import {
  PierError,
  nativeProviderId,
  type Adapter,
  type NativeSession,
  type PermissionMode,
  type ReplySettings,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DeviceNode } from '../apps/daemon/src/device-node.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { sanitizeForkModelAndEffort } from '../apps/daemon/src/server/fork-settings.ts';
import type { HubAuthPolicy } from '../apps/daemon/src/hub-policy.ts';

const CODEX_MODES: PermissionMode[] = [
  { id: 'read-only', label: '只读', description: 'read-only' },
  { id: 'ask-user', label: '询问', description: 'ask', isDefault: true },
  { id: 'auto-review', label: '自动', description: 'auto' },
  { id: 'full-access', label: '完全访问', description: 'full', requiresConfirmation: true },
];

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for condition');
    await delay(25);
  }
}

test('P0-3: permission catalog lookup failures fail closed instead of stripping restricted permissionMode', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-fork-permfail-state-'));
  const projectDir = await mkdtemp(join(tmpdir(), 'pier-fork-permfail-proj-'));
  t.after(async () => {
    await rm(stateDir, { recursive: true, force: true });
    await rm(projectDir, { recursive: true, force: true });
  });

  const session: NativeSession = {
    nativeId: 's1',
    cwd: projectDir,
    title: 'Source',
    updatedAt: '2026-12-24T00:00:00.000Z',
    activity: { state: 'idle' },
  };
  let forkCalled = false;
  let createCalled = false;

  const codexAdapter: Adapter = {
    agent: 'codex',
    permissionModes: async () => {
      throw new PierError('permissions_unavailable', 'permission probe failed', 502);
    },
    list: async () => [session],
    lookup: async () => session,
    read: async () => ({
      session,
      access: { mode: 'reply' },
      canFork: true,
      messages: [{ id: 'u1', role: 'user', text: 'hi' }],
    }),
    send: async (id) => ({ nativeId: id }),
    fork: async () => {
      forkCalled = true;
      return { nativeId: 'forked-should-not-run' };
    },
  };

  const claudeAdapter: Adapter = {
    agent: 'claude',
    permissionModes: async () => {
      throw new PierError('permissions_unavailable', 'claude probe failed', 502);
    },
    list: async () => [],
    lookup: async () => session,
    read: async () => ({ session, access: { mode: 'reply' }, messages: [] }),
    send: async (id) => ({ nativeId: id }),
    create: async () => {
      createCalled = true;
      return { nativeId: 'created-should-not-run' };
    },
  };

  const journal = new SendJournal(stateDir);
  const service = new PierService(
    [
      { source: 'codex-pf', adapter: codexAdapter },
      { source: 'claude-pf', adapter: claudeAdapter },
    ],
    () => true,
  );
  const app = buildServer({ service, journal });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await app.close();
    journal.close();
  });

  const client = new PierClient({ baseUrl, token: journal.token });
  const sourceId = (await client.list()).sessions[0]!.id;

  // Same-runtime fork with ask-user MUST fail closed with 502, never strip permissionMode.
  await assert.rejects(
    () =>
      client.fork(sourceId, randomUUID(), {
        settings: { permissionMode: 'ask-user' },
      }),
    (err: unknown) =>
      err instanceof PierClientError &&
      err.status === 502 &&
      err.code === 'permissions_unavailable',
  );
  assert.equal(forkCalled, false);

  // Cross-runtime fork with auto-review MUST fail closed with 502, never downgrade to permissionless.
  await assert.rejects(
    () =>
      client.fork(sourceId, randomUUID(), {
        agent: 'claude',
        settings: { permissionMode: 'auto-review' },
      }),
    (err: unknown) =>
      err instanceof PierClientError &&
      err.status === 502 &&
      err.code === 'permissions_unavailable',
  );
  assert.equal(createCalled, false);
});

test('P0-4: non-admin user cross-runtime fork & broken proxy catalog still enforce forbid rules on default gateway and defaultModel', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-fork-forbid-state-'));
  const projectDir = await mkdtemp(join(tmpdir(), 'pier-fork-forbid-proj-'));
  t.after(async () => {
    await rm(stateDir, { recursive: true, force: true });
    await rm(projectDir, { recursive: true, force: true });
  });

  const journal = new SendJournal(stateDir);
  const providers = new ProviderStore(stateDir, process.env);
  providers.registerExtension('forbid-ext', {
    providers: [
      {
        id: 'proxy-broken-cat',
        label: 'Proxy Broken Catalog',
        wireApi: 'anthropic-messages',
        baseUrl: 'http://127.0.0.1:9/v1',
        defaultModel: 'forbidden-default-model',
        listModels: async () => {
          throw new PierError('upstream_down', 'catalog down', 503);
        },
      },
    ],
  });
  providers.setDefaultForWireApi('anthropic-messages', 'proxy-broken-cat');

  const session: NativeSession = {
    nativeId: 's-user-1',
    cwd: projectDir,
    title: 'User Session',
    updatedAt: '2026-12-24T00:00:00.000Z',
    activity: { state: 'idle' },
  };
  let claudeCreates = 0;

  const codexAdapter: Adapter = {
    agent: 'codex',
    permissionModes: async () => CODEX_MODES,
    list: async () => [session],
    lookup: async () => session,
    read: async () => ({
      session,
      access: { mode: 'reply' },
      canFork: true,
      messages: [{ id: 'm1', role: 'user', text: 'start' }],
    }),
    send: async (id) => ({ nativeId: id }),
    fork: async () => ({ nativeId: 'forked-codex' }),
  };

  const claudeAdapter: Adapter = {
    agent: 'claude',
    supportedWireApis: ['anthropic-messages'],
    permissionModes: async () => CODEX_MODES,
    list: async () => [],
    lookup: async () => session,
    read: async () => ({ session, access: { mode: 'reply' }, messages: [] }),
    send: async (id) => ({ nativeId: id }),
    create: async () => {
      claudeCreates += 1;
      return { nativeId: 'claude-created-forbidden' };
    },
  };

  const policy: HubAuthPolicy = {
    resolvePrincipal: (req) => {
      if (req.headers.authorization === 'Bearer alice-token') {
        return { id: 'alice', role: 'user' };
      }
      return undefined;
    },
    authorizeSession: async (principal) => principal.id === 'alice',
  };

  const service = new PierService(
    [
      { source: 'codex-fb', adapter: codexAdapter },
      { source: 'claude-fb', adapter: claudeAdapter },
    ],
    () => true,
  );
  const app = buildServer({ service, journal, providers, policy });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await app.close();
    journal.close();
    await providers.close();
  });

  const adminClient = new PierClient({ baseUrl, token: journal.token });
  const aliceClient = new PierClient({ baseUrl, token: 'alice-token' });
  const sourceId = (await adminClient.list()).sessions[0]!.id;

  // Alice creates a personal forbid rule on `forbidden-default-model` (which is the defaultModel
  // of the default anthropic gateway `proxy-broken-cat`, whose upstream /models endpoint throws 503).
  const prefRes = await fetch(`${baseUrl}/api/routing/preferences`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer alice-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      scope: 'workspace',
      action: 'forbid',
      agent: 'claude',
      provider: 'proxy-broken-cat',
      model: 'forbidden-default-model',
      note: 'Do not use forbidden default model',
    }),
  });
  assert.equal(prefRes.status, 200);

  // Alice (non-admin user!) forks cross-runtime to claude WITHOUT explicit provider or model.
  // Must resolve default gateway `proxy-broken-cat` + fallback `profile.defaultModel` and reject 403!
  await assert.rejects(
    () => aliceClient.fork(sourceId, randomUUID(), { agent: 'claude' }),
    (err: unknown) =>
      err instanceof PierClientError && err.status === 403 && err.code === 'route_forbidden',
  );
  assert.equal(claudeCreates, 0);
});

test('P0-4 & P1-1/P1-2: remote provider switch enforces target forbid without source false-positive, and remote cross-runtime sanitizes on node', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pier-fork-remote-adv-')));
  const hubDir = join(root, 'hub');
  const nodeDir = join(root, 'node');
  const nodeProj = join(root, 'node-proj');
  const nodeBound = join(root, 'node-bound');
  await mkdir(hubDir, { recursive: true, mode: 0o700 });
  await mkdir(nodeDir, { recursive: true, mode: 0o700 });
  await mkdir(nodeProj, { recursive: true });
  await mkdir(nodeBound, { recursive: true });

  const nodeProviders = new ProviderStore(nodeDir, process.env);
  nodeProviders.registerExtension('node-ext', {
    providers: [
      {
        id: 'proxy-alpha',
        label: 'Proxy Alpha',
        wireApi: 'openai-responses',
        baseUrl: 'http://127.0.0.1:9/v1',
        defaultModel: 'alpha-model',
        models: ['alpha-model'],
        listModels: async () => [{ id: 'alpha-model', name: 'Alpha', efforts: [] }],
      },
      {
        id: 'proxy-beta',
        label: 'Proxy Beta',
        wireApi: 'openai-responses',
        baseUrl: 'http://127.0.0.1:9/v1',
        defaultModel: 'beta-model',
        models: ['beta-model'],
        listModels: async () => [{ id: 'beta-model', name: 'Beta', efforts: [] }],
      },
      {
        id: 'proxy-gamma',
        label: 'Proxy Gamma',
        wireApi: 'openai-responses',
        baseUrl: 'http://127.0.0.1:9/v1',
        defaultModel: 'gamma-forbidden',
        listModels: async () => {
          throw new PierError('upstream_down', 'gamma catalog down', 503);
        },
      },
    ],
  });

  const remoteForkCalls: Array<{ settings?: ReplySettings }> = [];
  const remoteSidecarCreates: Array<{ cwd: string; settings?: ReplySettings }> = [];
  const nodeSession: NativeSession = {
    nativeId: 'remote-codex-1',
    cwd: nodeProj,
    title: 'Remote Codex',
    updatedAt: '2026-12-24T00:00:00.000Z',
    activity: { state: 'idle' },
  };
  const nodeCodexAdapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    supportedWireApis: ['openai-responses'],
    sessionProvider: (id) => (id === 'remote-codex-1' ? 'proxy-alpha' : 'proxy-beta'),
    permissionModes: async () => CODEX_MODES,
    list: async () => [nodeSession],
    lookup: async (id) => ({ ...nodeSession, nativeId: id }),
    read: async (id) => ({
      session: { ...nodeSession, nativeId: id },
      access: { mode: 'reply' },
      canFork: true,
      replySelection: { model: 'alpha-model' },
      messages: [{ id: 'u1', role: 'user', text: 'run remote' }],
    }),
    send: async (id) => ({ nativeId: id }),
    create: async () => ({ nativeId: 'remote-codex-created' }),
    fork: async (_id, opts) => {
      remoteForkCalls.push({ settings: opts.settings });
      return { nativeId: 'remote-forked-' + randomUUID().slice(0, 6), turnId: 't-rf' };
    },
  };
  const nodeSidecarAdapter: Adapter = {
    agent: 'sidecar-ide',
    supportsPierMcp: true,
    boundCwd: nodeBound,
    list: async () => [],
    lookup: async (id) => ({ ...nodeSession, nativeId: id, cwd: nodeBound }),
    read: async (id) => ({
      session: { ...nodeSession, nativeId: id, cwd: nodeBound },
      access: { mode: 'reply' },
      messages: [],
    }),
    send: async (id) => ({ nativeId: id }),
    create: async (cwd, _text, _images, settings) => {
      remoteSidecarCreates.push({ cwd, settings });
      return { nativeId: 'remote-sidecar-' + randomUUID().slice(0, 6), turnId: 't-rs' };
    },
  };

  const hubAdapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    list: async () => [],
    lookup: async () => nodeSession,
    read: async () => ({ session: nodeSession, access: { mode: 'reply' }, messages: [] }),
    send: async (id) => ({ nativeId: id }),
    create: async () => ({ nativeId: 'hub-1' }),
  };

  const hubJournal = new SendJournal(hubDir);
  const hubStore = new DevicesStore(hubDir, 'Hub');
  const hub = new DeviceHub(hubStore);
  const hubService = new FederatedService(
    [{ adapter: hubAdapter, source: join(hubDir, 'src') }],
    () => true,
    hub,
    hubJournal,
  );
  const hubNode = new DeviceNode(hubStore, hubService, hubJournal);
  const hubServer = buildServer({ service: hubService, journal: hubJournal, hub, node: hubNode });
  const hubUrl = await hubServer.listen({ host: '127.0.0.1', port: 0 });
  await hubNode.start();

  const nodeJournal = new SendJournal(nodeDir);
  const nodeStore = new DevicesStore(nodeDir, 'Node');
  const nodeHub = new DeviceHub(nodeStore);
  const nodeService = new FederatedService(
    [
      { adapter: nodeCodexAdapter, source: join(nodeDir, 'codex') },
      { adapter: nodeSidecarAdapter, source: join(nodeDir, 'sidecar') },
    ],
    () => true,
    nodeHub,
    nodeJournal,
  );
  const nodeClient = new DeviceNode(nodeStore, nodeService, nodeJournal, nodeProviders);
  const nodeServer = buildServer({
    service: nodeService,
    journal: nodeJournal,
    hub: nodeHub,
    node: nodeClient,
    providers: nodeProviders,
  });
  const nodeUrl = await nodeServer.listen({ host: '127.0.0.1', port: 0 });
  await nodeClient.start();

  t.after(async () => {
    await nodeClient.close();
    await hubNode.close();
    await nodeServer.close();
    await hubServer.close();
    nodeJournal.close();
    hubJournal.close();
    nodeStore.close();
    hubStore.close();
    await nodeProviders.close();
    await rm(root, { recursive: true, force: true });
  });

  const hubApi = new PierClient({ baseUrl: hubUrl, token: hubJournal.token });
  const nodeApi = new PierClient({ baseUrl: nodeUrl, token: nodeJournal.token });
  const { link } = await hubApi.deviceInvitation(hubUrl);
  await nodeApi.joinDevice(link);
  const remoteDeviceId = nodeStore.id;
  await waitFor(() => hub.online(remoteDeviceId));
  await waitFor(async () =>
    (await hubApi.list()).sessions.some((s) => s.nativeId === 'remote-codex-1'),
  );
  const remoteSessionId = (await hubApi.list()).sessions.find(
    (s) => s.nativeId === 'remote-codex-1',
  )!.id;

  // Forbid source provider `proxy-alpha` and target defaultModel `gamma-forbidden` on `proxy-gamma`.
  for (const rule of [
    { agent: 'codex', provider: 'proxy-alpha', model: 'alpha-model' },
    { agent: 'codex', provider: 'proxy-gamma', model: 'gamma-forbidden' },
  ]) {
    const res = await fetch(`${hubUrl}/api/routing/preferences`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${hubJournal.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ scope: 'workspace', action: 'forbid', ...rule }),
    });
    assert.equal(res.status, 200);
  }

  // 1. Remote switch away from forbidden `proxy-alpha` to healthy `proxy-beta` MUST succeed (no source false-positive).
  const okFork = await hubApi.fork(remoteSessionId, randomUUID(), {
    settings: { provider: 'proxy-beta' },
  });
  assert.ok(okFork.sessionId);
  assert.equal(remoteForkCalls.length, 1);
  assert.equal(remoteForkCalls[0]!.settings?.provider, 'proxy-beta');

  // 2. Remote switch to `proxy-gamma` (broken catalog, defaultModel=`gamma-forbidden`) MUST be rejected 403!
  await assert.rejects(
    () =>
      hubApi.fork(remoteSessionId, randomUUID(), {
        settings: { provider: 'proxy-gamma' },
      }),
    (err: unknown) =>
      err instanceof PierClientError && err.status === 403 && err.code === 'route_forbidden',
  );
  assert.equal(remoteForkCalls.length, 1);

  // 3. Remote cross-runtime switch to `sidecar-ide` (no models, no permissions, boundCwd=nodeBound):
  //    explicit unsupported effort MUST reject 409 with 0 creates; omitting explicit effort sanitizes cleanly on node!
  await assert.rejects(
    () =>
      hubApi.fork(remoteSessionId, randomUUID(), {
        agent: 'sidecar-ide',
        settings: {
          provider: nativeProviderId,
          model: 'alpha-model',
          effort: 'xhigh',
          permissionMode: 'full-access',
        },
      }),
    (err: unknown) =>
      err instanceof PierClientError && err.status === 409 && err.code === 'reply_settings_invalid',
  );
  assert.equal(remoteSidecarCreates.length, 0);

  const switchReceipt = await hubApi.fork(remoteSessionId, randomUUID(), {
    agent: 'sidecar-ide',
    settings: {
      provider: nativeProviderId,
      model: 'alpha-model',
      permissionMode: 'full-access',
    },
  });
  assert.ok(switchReceipt.sessionId);
  assert.equal(remoteSidecarCreates.length, 1);
  assert.equal(await realpath(remoteSidecarCreates[0]!.cwd), await realpath(nodeBound));
  assert.equal(remoteSidecarCreates[0]!.settings?.model, undefined);
  assert.equal(remoteSidecarCreates[0]!.settings?.effort, undefined);
  assert.equal(remoteSidecarCreates[0]!.settings?.permissionMode, undefined);
});

test('P1-1: sanitizeForkModelAndEffort strips stale sourceModel on native createModels catch during cross-runtime switch', async (t) => {
  const projectDir = await mkdtemp(join(tmpdir(), 'pier-fork-native-catch-'));
  t.after(() => rm(projectDir, { recursive: true, force: true }));

  const session: NativeSession = {
    nativeId: 's1',
    cwd: projectDir,
    title: 'Native catch',
    updatedAt: '2026-12-24T00:00:00.000Z',
    activity: { state: 'idle' },
  };
  const claudeAdapter: Adapter = {
    agent: 'claude',
    list: async () => [session],
    lookup: async () => session,
    read: async () => ({ session, access: { mode: 'reply' }, messages: [] }),
    send: async (id) => ({ nativeId: id }),
    create: async () => ({ nativeId: 'c1' }),
    createModels: async () => {
      throw new PierError('upstream_timeout', 'timed out', 504);
    },
  };
  const service = new PierService([{ source: 'claude-nc', adapter: claudeAdapter }], () => true);
  const sanitized = await sanitizeForkModelAndEffort({
    service,
    sourceId: 'codex.000000000000000000000001.s1',
    sourceProviderId: 'proxy-alpha',
    sourceModel: 'stale-alpha-model',
    targetAgent: 'claude',
    targetProviderId: nativeProviderId,
    targetCwd: projectDir,
    crossRuntime: true,
    explicitEffort: false,
    settings: {
      provider: nativeProviderId,
      model: 'stale-alpha-model',
      effort: 'xhigh',
    },
  });
  assert.deepEqual(sanitized, { provider: nativeProviderId });

  // Explicit effort MUST fail closed with 409 reply_settings_unavailable when target catalog is offline.
  await assert.rejects(
    () =>
      sanitizeForkModelAndEffort({
        service,
        sourceId: 'codex.000000000000000000000001.s1',
        sourceProviderId: 'proxy-alpha',
        sourceModel: 'stale-alpha-model',
        targetAgent: 'claude',
        targetProviderId: nativeProviderId,
        targetCwd: projectDir,
        crossRuntime: true,
        explicitEffort: true,
        settings: {
          provider: nativeProviderId,
          model: 'stale-alpha-model',
          effort: 'xhigh',
        },
      }),
    (err: unknown) =>
      err instanceof PierError && err.status === 409 && err.code === 'reply_settings_unavailable',
  );
});
