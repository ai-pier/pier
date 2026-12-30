import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PierError, type Adapter, type NativeSession, type ReplyModels } from '@ai-pier/core';
import { PierService } from '@ai-pier/core/service';
import { PierClient, PierClientError } from '@ai-pier/sdk';
import { DeviceHub } from '../src/device-hub.ts';
import { DeviceNode } from '../src/device-node.ts';
import { DevicesStore } from '../src/devices-store.ts';
import { EventStore } from '../src/event-store.ts';
import { FederatedService } from '../src/federated-service.ts';
import { SendJournal } from '../src/journal.ts';
import { buildServer } from '../src/server.ts';

function makeForkAdapter(dir: string, catalog: ReplyModels) {
  let forkCalls = 0;
  const receivedEfforts: Array<string | undefined> = [];
  const sessions = new Map<string, NativeSession>([
    [
      'src-1',
      {
        nativeId: 'src-1',
        title: 'Source Session',
        cwd: dir,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      },
    ],
  ]);

  const adapter: Adapter = {
    agent: 'qafork',
    async list() {
      return [...sessions.values()];
    },
    async lookup(nativeId: string) {
      const s = sessions.get(nativeId);
      if (!s) throw new PierError('session_not_found', 'not found', 404);
      return s;
    },
    async read(nativeId: string) {
      const session = await this.lookup(nativeId);
      return {
        session,
        messages: [],
        turns: [],
        canFork: true,
        access: { mode: 'reply' as const },
      };
    },
    async createModels() {
      return catalog;
    },
    async replyModels() {
      return catalog;
    },
    async send(nativeId: string) {
      return { nativeId, turnId: 't1' };
    },
    async fork(nativeId: string, options) {
      forkCalls += 1;
      receivedEfforts.push(options?.settings?.effort);
      const createdId = `${nativeId}-fork-${forkCalls}`;
      sessions.set(createdId, {
        nativeId: createdId,
        title: 'Forked',
        cwd: dir,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      return { nativeId: createdId, turnId: 'f1' };
    },
  };

  return { adapter, sessions, receivedEfforts, forkCalls: () => forkCalls };
}

test('QA1-D006: HTTP fork rejects unsupported and bogus effort with 409 reply_settings_invalid before creating native session, and normalizes valid effort', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-fork-effort-d006-'));
  const unsupportedMock = makeForkAdapter(dir, {
    controls: { model: true, effort: false },
    models: [{ id: 'no-effort-model', name: 'No Effort', isDefault: true, efforts: [] }],
  });
  const supportedMock = makeForkAdapter(dir, {
    controls: { model: true, effort: true },
    models: [
      {
        id: 'effort-model',
        name: 'Effort Model',
        efforts: [
          { id: 'low', description: 'Low' },
          { id: 'high', description: 'High' },
        ],
      },
    ],
  });
  // Use distinct agent names so both bindings coexist cleanly.
  Object.defineProperty(supportedMock.adapter, 'agent', { value: 'qafork2' });

  const service = new PierService(
    [
      { adapter: unsupportedMock.adapter, source: dir },
      { adapter: supportedMock.adapter, source: dir },
    ],
    () => true,
  );
  const events = new EventStore(dir);
  const journal = new SendJournal(dir);
  const server = buildServer({ service, journal, events, plugins: [] });

  try {
    const roots = service.runtimeRoots();
    const unsupportedPrefix = roots.find((r) => r.agent === 'qafork')!.sourcePrefix;
    const supportedPrefix = roots.find((r) => r.agent === 'qafork2')!.sourcePrefix;

    // 1. Runtime with controls.effort=false rejects explicit --effort low with 409 and 0 native forks.
    const res1 = await server.inject({
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(`${unsupportedPrefix}.src-1`)}/fork`,
      headers: { authorization: `Bearer ${journal.token}` },
      payload: {
        requestId: '11111111-1111-4111-8111-111111111111',
        text: 'fork unsupported',
        settings: { effort: 'low' },
      },
    });
    assert.equal(res1.statusCode, 409);
    assert.equal((res1.json() as { error: { code: string } }).error.code, 'reply_settings_invalid');
    assert.equal(unsupportedMock.forkCalls(), 0);
    assert.equal(unsupportedMock.sessions.size, 1);

    // 2. Runtime supporting effort rejects bogus effort BoGuS with 409 and 0 native forks.
    const res2 = await server.inject({
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(`${supportedPrefix}.src-1`)}/fork`,
      headers: { authorization: `Bearer ${journal.token}` },
      payload: {
        requestId: '22222222-2222-4222-8222-222222222222',
        text: 'fork bogus',
        settings: { effort: 'BoGuS' },
      },
    });
    assert.equal(res2.statusCode, 409);
    assert.equal((res2.json() as { error: { code: string } }).error.code, 'reply_settings_invalid');
    assert.equal(supportedMock.forkCalls(), 0);
    assert.equal(supportedMock.sessions.size, 1);

    // 3. Valid uppercase LOW on single-model catalog without isDefault succeeds and normalizes to 'low'.
    const res3 = await server.inject({
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(`${supportedPrefix}.src-1`)}/fork`,
      headers: { authorization: `Bearer ${journal.token}` },
      payload: {
        requestId: '33333333-3333-4333-8333-333333333333',
        text: 'fork valid',
        settings: { effort: 'LOW' },
      },
    });
    assert.equal(res3.statusCode, 200);
    assert.equal(supportedMock.forkCalls(), 1);
    assert.equal(supportedMock.receivedEfforts[0], 'low');
  } finally {
    await server.close();
    events.close();
    journal.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('P1-1: remote cross-runtime fork preserves explicitEffort and rejects unsupported/bogus effort with 409 and 0 native sessions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pier-remote-xrt-effort-'));
  const hubDir = join(root, 'hub');
  const nodeDir = join(root, 'node');
  const projDir = join(root, 'proj');
  await mkdir(hubDir, { recursive: true, mode: 0o700 });
  await mkdir(nodeDir, { recursive: true, mode: 0o700 });
  await mkdir(projDir, { recursive: true, mode: 0o700 });

  const targetCreates: Array<{ effort?: string }> = [];
  const sourceSession: NativeSession = {
    nativeId: 'remote-src-1',
    cwd: projDir,
    title: 'Remote Source',
    updatedAt: new Date().toISOString(),
    activity: { state: 'idle' },
  };
  const nodeSourceAdapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    list: async () => [sourceSession],
    lookup: async () => sourceSession,
    read: async () => ({
      session: sourceSession,
      access: { mode: 'reply' as const },
      canFork: true,
      messages: [{ id: 'm1', role: 'user' as const, text: 'hello' }],
    }),
    send: async (id) => ({ nativeId: id }),
    create: async () => ({ nativeId: 'codex-c1' }),
  };
  const nodeTargetAdapter: Adapter = {
    agent: 'claude',
    supportsPierMcp: true,
    list: async () => [],
    lookup: async () => {
      throw new PierError('session_not_found', 'not found', 404);
    },
    read: async () => {
      throw new PierError('session_not_found', 'not found', 404);
    },
    send: async (id) => ({ nativeId: id }),
    createModels: async () => ({
      controls: { model: true, effort: true },
      models: [
        {
          id: 'target-high-only',
          name: 'Target High Only',
          isDefault: true,
          efforts: [{ id: 'high', description: 'High' }],
        },
      ],
    }),
    create: async (_cwd, _text, _images, settings) => {
      targetCreates.push({ effort: settings?.effort });
      return { nativeId: `claude-created-${targetCreates.length}`, turnId: 't1' };
    },
  };

  const hubJournal = new SendJournal(hubDir);
  const hubEvents = new EventStore(hubDir);
  const hubStore = new DevicesStore(hubDir, 'Hub');
  const hub = new DeviceHub(hubStore);
  const hubService = new FederatedService(
    [{ adapter: nodeSourceAdapter, source: join(hubDir, 'src') }],
    () => true,
    hub,
    hubJournal,
  );
  const hubNode = new DeviceNode(hubStore, hubService, hubJournal);
  const hubServer = buildServer({
    service: hubService,
    journal: hubJournal,
    events: hubEvents,
    hub,
    node: hubNode,
  });
  const hubUrl = await hubServer.listen({ host: '127.0.0.1', port: 0 });
  await hubNode.start();

  const nodeJournal = new SendJournal(nodeDir);
  const nodeEvents = new EventStore(nodeDir);
  const nodeStore = new DevicesStore(nodeDir, 'Node');
  const nodeHub = new DeviceHub(nodeStore);
  const nodeService = new FederatedService(
    [
      { adapter: nodeSourceAdapter, source: join(nodeDir, 'codex') },
      { adapter: nodeTargetAdapter, source: join(nodeDir, 'claude') },
    ],
    () => true,
    nodeHub,
    nodeJournal,
  );
  const nodeClient = new DeviceNode(nodeStore, nodeService, nodeJournal);
  const nodeServer = buildServer({
    service: nodeService,
    journal: nodeJournal,
    events: nodeEvents,
    hub: nodeHub,
    node: nodeClient,
  });
  const nodeUrl = await nodeServer.listen({ host: '127.0.0.1', port: 0 });
  await nodeClient.start();

  try {
    const hubApi = new PierClient({ baseUrl: hubUrl, token: hubJournal.token });
    const nodeApi = new PierClient({ baseUrl: nodeUrl, token: nodeJournal.token });
    const { link } = await hubApi.deviceInvitation(hubUrl);
    await nodeApi.joinDevice(link);

    const deadline = Date.now() + 10_000;
    let remoteSessionId = '';
    while (Date.now() < deadline) {
      if (hub.online(nodeStore.id)) {
        const listed = await hubApi.list();
        const found = listed.sessions.find(
          (s) => s.nativeId === 'remote-src-1' && s.id.startsWith('device.'),
        );
        if (found) {
          remoteSessionId = found.id;
          break;
        }
      }
      await delay(30);
    }
    assert.ok(remoteSessionId, 'Expected remote source session to appear on Hub');

    // 1. Explicit unsupported effort 'low' and bogus 'BoGuS' both fail 409 reply_settings_invalid with 0 creates.
    for (const badEffort of ['low', 'BoGuS']) {
      await assert.rejects(
        () =>
          hubApi.fork(remoteSessionId, randomUUID(), {
            agent: 'claude',
            settings: { model: 'target-high-only', effort: badEffort },
          }),
        (err: unknown) =>
          err instanceof PierClientError &&
          err.status === 409 &&
          err.code === 'reply_settings_invalid',
      );
    }
    assert.equal(targetCreates.length, 0);

    // 2. Valid explicit uppercase 'HIGH' succeeds and normalizes to 'high'.
    const ok = await hubApi.fork(remoteSessionId, randomUUID(), {
      agent: 'claude',
      settings: { model: 'target-high-only', effort: 'HIGH' },
    });
    assert.ok(ok.sessionId);
    assert.equal(targetCreates.length, 1);
    assert.equal(targetCreates[0]?.effort, 'high');
  } finally {
    await nodeClient.close();
    await hubNode.close();
    await nodeServer.close();
    await hubServer.close();
    nodeEvents.close();
    hubEvents.close();
    nodeJournal.close();
    hubJournal.close();
    nodeStore.close();
    hubStore.close();
    await rm(root, { recursive: true, force: true });
  }
});
