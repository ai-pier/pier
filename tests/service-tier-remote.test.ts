import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  normalizeReplySettings,
  type Adapter,
  type NativeSession,
  type ReplyModels,
  type ReplySettings,
} from '../packages/core/src/index.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DeviceNode } from '../apps/daemon/src/device-node.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('timed out waiting for Hub/DeviceNode condition');
}

test('Hub + DeviceNode cross-device serviceTier: P1-1 remote empty-catalog queue 409, P1-2 fork read-failure fail-closed, P1-3 remote proxy send/queue 409, and mixed-version RPC payload compatibility', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-service-tier-remote-'));
  const hubDir = join(root, 'hub');
  const nodeDir = join(root, 'node');
  const workDir = join(root, 'work');
  await mkdir(hubDir, { recursive: true, mode: 0o700 });
  await mkdir(nodeDir, { recursive: true, mode: 0o700 });
  await chmod(hubDir, 0o700);
  await chmod(nodeDir, 0o700);
  await mkdir(workDir, { recursive: true });

  let proxyFastRevoked = false;
  let nativeCatalogEmpty = false;
  const nodeProviders = new ProviderStore(join(nodeDir, 'providers'), {});
  nodeProviders.registerExtension('remote-relay-ext', {
    providers: [
      {
        id: 'relay-ext',
        label: 'Remote Relay Ext',
        wireApi: 'openai-responses',
        baseUrl: 'https://remote-relay.example.test/v1',
        defaultModel: 'proxy-fast',
        listModels: async () => [
          {
            id: 'proxy-fast',
            name: 'Proxy Fast',
            ...(proxyFastRevoked
              ? {}
              : {
                  serviceTiers: [{ id: 'fast', name: 'Fast' }],
                  defaultServiceTier: 'fast',
                }),
          },
          {
            id: 'proxy-plain',
            name: 'Proxy Plain',
          },
        ],
      },
    ],
  });

  const nativeCatalog: ReplyModels = {
    controls: { model: true, effort: true, serviceTier: true },
    current: { model: 'gpt-5.4', effort: 'high', serviceTier: 'fast' },
    models: [
      {
        id: 'gpt-5.4',
        name: 'GPT-5.4',
        isDefault: true,
        efforts: [{ id: 'high', description: 'High' }],
        defaultEffort: 'high',
        serviceTiers: [{ id: 'fast', name: 'Fast' }],
        defaultServiceTier: 'fast',
      },
    ],
  };

  const sessions = new Map<string, NativeSession>([
    [
      'r-native-1',
      {
        nativeId: 'r-native-1',
        title: 'Remote Native Fast',
        cwd: workDir,
        updatedAt: '2026-12-29T00:00:00.000Z',
        activity: { state: 'idle' },
      },
    ],
    [
      'r-proxy-1',
      {
        nativeId: 'r-proxy-1',
        title: 'Remote Proxy Session',
        cwd: workDir,
        updatedAt: '2026-12-29T00:00:01.000Z',
        activity: { state: 'idle' },
      },
    ],
  ]);
  const sessionProviders = new Map<string, string>([['r-proxy-1', 'relay-ext']]);
  let failNativeRead = false;
  const codexCreates: Array<{ settings?: ReplySettings }> = [];
  const codexSends: Array<{ nativeId: string; settings?: ReplySettings }> = [];
  const codexForks: Array<{ nativeId: string; settings?: ReplySettings }> = [];

  const nodeCodexAdapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    supportedWireApis: ['openai-responses'],
    sessionProvider: (nativeId) => sessionProviders.get(nativeId),
    list: async () => [...sessions.values()],
    lookup: async (nativeId) => {
      const s = sessions.get(nativeId);
      if (!s) throw new Error('missing');
      return s;
    },
    read: async (nativeId) => {
      if (nativeId === 'r-native-1' && failNativeRead) {
        throw new Error('simulated transient parent read failure');
      }
      const s = sessions.get(nativeId);
      if (!s) throw new Error('missing');
      const isProxy = sessionProviders.has(nativeId);
      return {
        session: s,
        messages: [{ id: 'm1', role: 'user', text: 'hello' }],
        access: { mode: 'reply' },
        canConfigureReply: true,
        canFork: true,
        replySelection: isProxy
          ? { model: 'proxy-fast', serviceTier: 'fast' }
          : { model: 'gpt-5.4', effort: 'high', serviceTier: 'fast' },
      };
    },
    createModels: async () => nativeCatalog,
    replyModels: async (nativeId) =>
      sessionProviders.has(nativeId)
        ? nodeProviders.replyModels(sessionProviders.get(nativeId)!)
        : nativeCatalogEmpty
          ? { controls: { model: true, effort: false, serviceTier: true }, models: [] }
          : nativeCatalog,
    create: async (_cwd, _text, _images, settings) => {
      codexCreates.push({ settings });
      const nativeId = 'r-created-' + codexCreates.length;
      sessions.set(nativeId, {
        nativeId,
        title: 'Created',
        cwd: workDir,
        updatedAt: '2026-12-29T00:01:00.000Z',
        activity: { state: 'idle' },
      });
      return { nativeId };
    },
    send: async (nativeId, _text, _images, settings) => {
      codexSends.push({ nativeId, settings });
      return { nativeId };
    },
    fork: async (nativeId, opts) => {
      codexForks.push({ nativeId, settings: opts.settings });
      const forkedId = 'r-forked-' + codexForks.length;
      sessions.set(forkedId, {
        nativeId: forkedId,
        title: 'Forked',
        cwd: workDir,
        updatedAt: '2026-12-29T00:02:00.000Z',
        activity: { state: 'idle' },
      });
      return { nativeId: forkedId };
    },
  };

  let emptySendCalls = 0;
  const emptyCatalog: ReplyModels = {
    controls: { model: true, effort: false, serviceTier: true },
    models: [],
  };
  const emptySession: NativeSession = {
    nativeId: 'r-empty-1',
    title: 'Remote Empty Catalog',
    cwd: workDir,
    updatedAt: '2026-12-29T00:00:02.000Z',
    activity: { state: 'idle' },
  };
  const nodeEmptyAdapter: Adapter = {
    agent: 'emptycat',
    list: async () => [emptySession],
    lookup: async () => emptySession,
    read: async () => ({
      session: emptySession,
      messages: [],
      access: { mode: 'reply' },
      canConfigureReply: true,
    }),
    createModels: async () => emptyCatalog,
    replyModels: async () => emptyCatalog,
    send: async (nativeId) => {
      emptySendCalls++;
      return { nativeId };
    },
  };

  const hubAdapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    list: async () => [],
    lookup: async (nativeId) => ({
      nativeId,
      title: 'Hub',
      cwd: workDir,
      updatedAt: '2026-12-29T00:00:00.000Z',
    }),
    read: async (nativeId) => ({
      session: {
        nativeId,
        title: 'Hub',
        cwd: workDir,
        updatedAt: '2026-12-29T00:00:00.000Z',
      },
      access: { mode: 'reply' },
      messages: [],
    }),
    send: async (nativeId) => ({ nativeId }),
    create: async () => ({ nativeId: 'hub-1' }),
  };

  const hubJournal = new SendJournal(hubDir);
  const hubStore = new DevicesStore(hubDir, 'Hub');
  const hub = new DeviceHub(hubStore);
  const outboundCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const rawCall = hub.call.bind(hub);
  hub.call = ((device: string, method: string, params: object, beforeDispatch?: () => unknown) => {
    outboundCalls.push({ method, params: structuredClone(params as Record<string, unknown>) });
    return rawCall(device, method, params, beforeDispatch as (() => Promise<void>) | undefined);
  }) as typeof hub.call;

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
      { adapter: nodeEmptyAdapter, source: join(nodeDir, 'empty') },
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
  await waitFor(async () => {
    const ids = (await hubApi.list()).sessions.map((s) => s.nativeId);
    return ids.includes('r-native-1') && ids.includes('r-proxy-1') && ids.includes('r-empty-1');
  });

  const listed = (await hubApi.list()).sessions;
  const remoteNativeSid = listed.find((s) => s.nativeId === 'r-native-1')!.id;
  const remoteProxySid = listed.find((s) => s.nativeId === 'r-proxy-1')!.id;
  const remoteEmptySid = listed.find((s) => s.nativeId === 'r-empty-1')!.id;

  // ---- 1. P1-1: Remote empty-catalog Queue rejects 409 BEFORE persisting any queue row ----
  await assert.rejects(
    () =>
      hubApi.send(remoteEmptySid, 'queue empty remote', randomUUID(), {
        delivery: { mode: 'queue' },
        settings: { serviceTier: 'fast' },
      }),
    (err: unknown) =>
      err instanceof PierClientError && err.status === 409 && err.code === 'reply_settings_invalid',
  );
  assert.equal(
    (await hubJournal.sessionQueue.listActive(remoteEmptySid)).length,
    0,
    'rejected remote queue must persist 0 rows',
  );
  assert.equal(emptySendCalls, 0, 'rejected remote queue must never call adapter');

  // ---- 2. P1-2: Remote Fork transient parent read failure MUST fail closed (0 adapter fork calls) ----
  failNativeRead = true;
  try {
    await assert.rejects(
      () =>
        hubApi.fork(remoteNativeSid, randomUUID(), {
          text: 'fork while parent read transiently fails',
          settings: { provider: 'relay-ext', model: 'proxy-plain', serviceTier: 'fast' },
        }),
      (err: unknown) =>
        err instanceof PierClientError &&
        err.status === 409 &&
        err.code === 'reply_settings_unavailable',
    );
  } finally {
    failNativeRead = false;
  }
  assert.equal(codexForks.length, 0, 'transient parent read failure must fail closed with 0 forks');

  // After parent read recovers, explicit unsupported proxy-plain + fast still rejects 409
  await assert.rejects(
    () =>
      hubApi.fork(remoteNativeSid, randomUUID(), {
        text: 'fork proxy-plain explicit fast',
        settings: { provider: 'relay-ext', model: 'proxy-plain', serviceTier: 'fast' },
      }),
    (err: unknown) =>
      err instanceof PierClientError && err.status === 409 && err.code === 'reply_settings_invalid',
  );
  assert.equal(codexForks.length, 0);

  // Valid remote cross-provider fork with proxy-fast + fast succeeds
  const okFork = await hubApi.fork(remoteNativeSid, randomUUID(), {
    text: 'fork proxy-fast',
    settings: { provider: 'relay-ext', model: 'proxy-fast', serviceTier: 'fast' },
  });
  assert.ok(okFork.sessionId);
  assert.equal(codexForks.length, 1);
  assert.deepEqual(codexForks[0]?.settings, {
    provider: 'relay-ext',
    model: 'proxy-fast',
    serviceTier: 'fast',
  });

  // ---- 3. P1-3: Remote proxy Send & Queue both reject proxy-plain + fast (409, 0 writes, 0 adapter calls) ----
  await assert.rejects(
    () =>
      hubApi.send(remoteProxySid, 'bad remote proxy send', randomUUID(), {
        settings: { model: 'proxy-plain', serviceTier: 'fast' },
      }),
    (err: unknown) =>
      err instanceof PierClientError && err.status === 409 && err.code === 'reply_settings_invalid',
  );
  await assert.rejects(
    () =>
      hubApi.send(remoteProxySid, 'bad remote proxy queue', randomUUID(), {
        delivery: { mode: 'queue' },
        settings: { model: 'proxy-plain', serviceTier: 'fast' },
      }),
    (err: unknown) =>
      err instanceof PierClientError && err.status === 409 && err.code === 'reply_settings_invalid',
  );
  assert.equal(
    (await hubJournal.sessionQueue.listActive(remoteProxySid)).length,
    0,
    'rejected remote proxy queue must persist 0 rows',
  );
  assert.equal(codexSends.length, 0, 'rejected remote proxy send/queue must make 0 adapter calls');

  // Valid remote proxy Send + Queue both succeed and forward serviceTier: 'fast'
  await hubApi.send(remoteProxySid, 'ok remote proxy send', randomUUID(), {
    settings: { model: 'proxy-fast', serviceTier: 'fast' },
  });
  assert.equal(codexSends.length, 1);
  assert.deepEqual(codexSends[0]?.settings, { model: 'proxy-fast', serviceTier: 'fast' });

  const queuedOk = await hubApi.send(remoteProxySid, 'ok remote proxy queue', randomUUID(), {
    delivery: { mode: 'queue' },
    settings: { model: 'proxy-fast', serviceTier: 'fast' },
  });
  assert.equal(queuedOk.queued, true);
  await waitFor(() => codexSends.length === 2);
  assert.deepEqual(codexSends[1]?.settings, { model: 'proxy-fast', serviceTier: 'fast' });

  // ---- 3b. R4 P1: Warmed model caches MUST refresh before remote queueing ----
  // Warm both remote native and remote proxy catalogs while Fast is still supported
  const warmedNative = await hubApi.replyModels(remoteNativeSid);
  assert.equal(warmedNative.models[0]?.serviceTiers?.[0]?.id, 'fast');
  const warmedProxy = await hubService.remoteProviderModels(remoteDeviceId, 'relay-ext', false);
  assert.equal(warmedProxy.models[0]?.serviceTiers?.[0]?.id, 'fast');

  // Now empty the native catalog and revoke Fast on proxy-fast: warmed caches are stale!
  nativeCatalogEmpty = true;
  proxyFastRevoked = true;
  const sendsBeforeStaleCache = codexSends.length;
  const staleNativeReqId = randomUUID();
  const staleProxyReqId = randomUUID();
  try {
    await assert.rejects(
      () =>
        hubApi.send(remoteNativeSid, 'stale cache native queue', staleNativeReqId, {
          delivery: { mode: 'queue' },
          settings: { serviceTier: 'fast' },
        }),
      (err: unknown) =>
        err instanceof PierClientError &&
        err.status === 409 &&
        err.code === 'reply_settings_invalid',
    );
    await assert.rejects(
      () =>
        hubApi.send(remoteProxySid, 'stale cache proxy queue', staleProxyReqId, {
          delivery: { mode: 'queue' },
          settings: { model: 'proxy-fast', serviceTier: 'fast' },
        }),
      (err: unknown) =>
        err instanceof PierClientError &&
        err.status === 409 &&
        err.code === 'reply_settings_invalid',
    );
    assert.equal(
      await hubJournal.sessionQueue.findByRequestId(staleNativeReqId),
      undefined,
      'stale-cache native rejection must write 0 rows to SQLite session_queue',
    );
    assert.equal(
      await hubJournal.sessionQueue.findByRequestId(staleProxyReqId),
      undefined,
      'stale-cache proxy rejection must write 0 rows to SQLite session_queue',
    );
    assert.equal(
      codexSends.length,
      sendsBeforeStaleCache,
      'stale-cache rejections must invoke adapter 0 times',
    );
  } finally {
    nativeCatalogEmpty = false;
    proxyFastRevoked = false;
  }

  // ---- 4. Mixed-version compatibility: omitted serviceTier MUST NOT serialize redundant key on wire ----
  const cleaned = normalizeReplySettings({ model: 'gpt-5.4', serviceTier: undefined });
  assert.equal(cleaned && Object.prototype.hasOwnProperty.call(cleaned, 'serviceTier'), false);

  outboundCalls.length = 0;
  const createRes = await fetch(`${hubUrl}/api/workspace/sessions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${hubJournal.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      deviceId: remoteDeviceId,
      agent: 'codex',
      cwd: workDir,
      text: 'remote create without tier',
      requestId: randomUUID(),
      settings: { model: 'gpt-5.4' },
    }),
  });
  assert.equal(createRes.status, 200);
  await hubApi.send(remoteNativeSid, 'remote send without tier', randomUUID(), {
    settings: { model: 'gpt-5.4' },
  });
  await hubApi.fork(remoteNativeSid, randomUUID(), {
    text: 'remote fork without tier',
    settings: { model: 'gpt-5.4' },
  });

  for (const method of ['create', 'send', 'fork'] as const) {
    const call = outboundCalls.find((entry) => entry.method === method);
    assert.ok(call, `expected outbound RPC call for ${method}`);
    const wireSettings = call.params.settings as Record<string, unknown> | undefined;
    assert.ok(wireSettings, `expected settings on outbound ${method}`);
    assert.equal(
      Object.prototype.hasOwnProperty.call(wireSettings, 'serviceTier'),
      false,
      `outbound ${method} RPC must omit serviceTier when not specified for older DeviceNode compatibility`,
    );
  }
});
