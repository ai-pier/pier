import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PierError, type Adapter, type NativeSession } from '../packages/core/src/index.ts';
import type { PierPlugin } from '../packages/core/src/plugin.ts';
import {
  chunkTimeoutMs,
  maxBufferedResponses,
  maxLegacyResponse,
  maxRpcFrame,
  maxRpcResponse,
  responseChunks,
  RpcResponses,
} from '../apps/daemon/src/device-chunking.ts';
import { DeviceHub, remoteSession } from '../apps/daemon/src/device-hub.ts';
import { DeviceNode } from '../apps/daemon/src/device-node.ts';
import { connection, fromRpc, maxDeviceFrame } from '../apps/daemon/src/device-wire.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { DEFAULT_UNBOUNDED_DETAIL_MAX_BYTES } from '../apps/daemon/src/server/detail-guard.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

const MiB = 1024 * 1024;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function fixture(t: TestContext, legacy = false) {
  const root = await mkdtemp(join(tmpdir(), 'pier-large-rpc-'));
  const session: NativeSession = {
    nativeId: randomUUID(),
    title: 'Long conversation',
    cwd: root,
    updatedAt: '2026-01-01T00:00:00Z',
  };
  let output = '';
  const adapter: Adapter = {
    agent: 'codex',
    list: async () => [session],
    lookup: async () => session,
    async read(_id, options) {
      const text = options?.toolBodies === 'on-demand' ? 'summary' : output;
      return {
        session,
        access: { mode: 'read-only', reason: 'Test transcript' },
        messages: [
          {
            id: 'call',
            role: 'tool',
            text: 'command',
            presentation: { kind: 'tool', name: 'test', status: 'completed', output: text },
          },
          { id: 'answer', role: 'assistant', text: 'end of transcript' },
        ],
      };
    },
    async send() {
      throw new Error('Unexpected write');
    },
  };
  let calls = 0;
  const plugin: PierPlugin = {
    protocolVersion: 1,
    id: 'payload',
    name: 'Payload',
    version: '1.0.0',
    node(host) {
      host.registerMethod('read', () => {
        calls++;
        return output;
      });
      host.registerStreamHandler('echo', (stream) => {
        stream.onData((data) => stream.send(data));
      });
    },
  };
  async function host(name: string, source?: Adapter) {
    const directory = join(root, name);
    const journal = new SendJournal(directory);
    const store = new DevicesStore(directory, name);
    const hub = new DeviceHub(store);
    const service = new FederatedService(
      source ? [{ adapter: source, source: directory }] : [],
      () => true,
      hub,
      journal,
    );
    const node = new DeviceNode(store, service, journal);
    const events = new EventStore(directory);
    const server = buildServer({
      journal,
      hub,
      node,
      service,
      events,
      plugins: source ? [plugin] : [],
    });
    const url = await server.listen({ host: '127.0.0.1', port: 0 });
    return { store, hub, node, url, journal, server, service, events };
  }
  const center = await host('center');
  const peer = await host('peer', adapter);
  t.after(async () => {
    await peer.server.close();
    await center.server.close();
    peer.events.close();
    center.events.close();
    await rm(root, { recursive: true, force: true });
  });

  const frames: number[] = [];
  let connections = 0;
  let closes = 0;
  const states: string[] = [];
  center.server.websocketServer.on('connection', (socket, request) => {
    if (request.url !== '/api/device-link') return;
    connections++;
    socket.on('message', (raw: Buffer) => {
      frames.push(raw.byteLength);
    });
    socket.on('close', () => closes++);
  });
  const ready = deferred<void>();
  peer.node.onStatusChange((state) => {
    states.push(state);
    if (state === 'connected') ready.resolve();
  });
  let legacyRpc: ReturnType<typeof connection> | undefined;
  if (legacy) {
    // A v1 Hub does not acknowledge chunkedRpc even when the node advertises it.
    center.hub.attach = async (_id, socket) => {
      const rpc = connection(socket);
      legacyRpc = rpc;
      rpc.onRequest('catalog', () => ({ ok: true }));
      rpc.onRequest('events', () => ({ cursor: 0 }));
      rpc.listen();
      try {
        const hello = await rpc.sendRequest<{ capabilities: { chunkedRpc: boolean } }>(
          'identity',
          {},
        );
        assert.equal(hello.capabilities.chunkedRpc, true);
        await rpc.sendRequest('list', {});
        await rpc.sendNotification('ready', { hubId: center.store.id });
      } catch (error) {
        ready.reject(error);
      }
    };
  }
  const token = randomBytes(32).toString('base64url');
  const device = peer.store.id;
  center.store.redeem(center.store.issueInvitation(), device, 'Peer', token);
  peer.store.join({ id: center.store.id, token, origin: center.url });
  await peer.node.start();
  await ready.promise;
  const localId = peer.service.sourceAgents[0].prefix + '.' + session.nativeId;
  const id = remoteSession(device, localId);
  const read = (suffix = '') =>
    fetch(center.url + '/api/sessions/' + id + suffix, {
      headers: { Authorization: 'Bearer ' + center.journal.token },
      signal: AbortSignal.timeout(15_000),
    });
  return {
    id,
    localId,
    read,
    frames,
    legacyRpc,
    device,
    hub: center.hub,
    events: peer.events,
    setOutput(value: string) {
      output = value;
    },
    pluginCalls: () => calls,
    assertOnline() {
      assert.equal(connections, 1);
      assert.equal(closes, 0);
      assert.deepEqual(states, ['connecting', 'connected']);
      if (!legacy) assert.equal(center.hub.online(device), true);
    },
  };
}

async function checkDetail(response: Response, id: string, expected: string) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-pier-detail-truncated'), null);
  const detail = (await response.json()) as {
    session: { id: string };
    messages: { text: string; presentation: { output: string } }[];
    truncated?: unknown;
  };
  assert.equal(detail.truncated, undefined);
  assert.equal(detail.session.id, id);
  assert.equal(detail.messages.length, 2);
  assert.ok(
    detail.messages[0].presentation.output === expected,
    'tool output must match byte for byte',
  );
  assert.equal(detail.messages[1].text, 'end of transcript');
}

test(
  'full HTTP read crosses maxPayload intact alongside other calls on one socket while bare read enforces detail-guard',
  { timeout: 30_000 },
  async (t) => {
    const f = await fixture(t);
    assert.equal(f.hub.deviceCapabilities(f.device).chunkedRpc, true);
    const output = '0123456789abcdef'.repeat((maxDeviceFrame + MiB) / 16);
    f.setOutput(output);
    const plugin = { pluginId: 'payload', callerPluginId: 'payload', method: 'read' };
    const [detail, result, summary] = await Promise.all([
      f.read('?full=1'),
      f.hub.callPlugin<string>(f.device, plugin),
      f.read('?toolBodies=on-demand'),
    ]);
    assert.ok(result === output);
    await checkDetail(detail, f.id, output);
    await checkDetail(summary, f.id, 'summary');
    assert.ok(f.frames.filter((bytes) => bytes > MiB / 2).length > (2 * maxDeviceFrame) / MiB);
    assert.ok(f.frames.every((bytes) => bytes <= maxRpcFrame));

    // Bare GET without ?turns= or ?full=1 still crosses chunked RPC safely without dropping the
    // link, and enforces the 4 MiB detail-guard response cap with explicit truncation metadata.
    const bare = await f.read();
    assert.equal(bare.status, 200);
    assert.equal(bare.headers.get('x-pier-detail-truncated'), 'true');
    const bareRaw = await bare.text();
    assert.ok(
      Buffer.byteLength(bareRaw, 'utf8') <= DEFAULT_UNBOUNDED_DETAIL_MAX_BYTES,
      'bare HTTP detail response must stay within DEFAULT_UNBOUNDED_DETAIL_MAX_BYTES',
    );
    const bareDetail = JSON.parse(bareRaw) as {
      session: { id: string };
      messages: { text: string }[];
      truncated?: {
        reason: string;
        totalMessages: number;
        returnedMessages: number;
        maxBytes: number;
        hint: string;
      };
    };
    assert.equal(bareDetail.session.id, f.id);
    assert.equal(bareDetail.messages.length, 1);
    assert.equal(bareDetail.messages[0].text, 'end of transcript');
    assert.equal(bareDetail.truncated?.reason, 'payload_limit_exceeded');
    assert.equal(bareDetail.truncated?.totalMessages, 2);
    assert.equal(bareDetail.truncated?.returnedMessages, 1);
    assert.equal(bareDetail.truncated?.maxBytes, DEFAULT_UNBOUNDED_DETAIL_MAX_BYTES);
    assert.match(bareDetail.truncated?.hint ?? '', /\?full=1/);

    const start = Date.now();
    await checkDetail(await f.read('?toolBodies=on-demand'), f.id, 'summary');
    assert.ok(Date.now() - start < 2_000);
    f.assertOnline();
  },
);

test(
  'oversized response, plugin request and stream data fail before sending and leave links usable',
  { timeout: 30_000 },
  async (t) => {
    const f = await fixture(t);
    f.setOutput('x'.repeat(maxRpcResponse));
    const [rejected, summary] = await Promise.all([f.read(), f.read('?toolBodies=on-demand')]);
    assert.equal(rejected.status, 413);
    const body = (await rejected.json()) as { error: { code: string; message: string } };
    assert.equal(body.error.code, 'payload_too_large');
    assert.match(body.error.message, /toolBodies=on-demand/);
    assert.match(body.error.message, /recentTurns/);
    await checkDetail(summary, f.id, 'summary');
    assert.ok(f.frames.every((bytes) => bytes < 4096));

    f.setOutput('ok');
    const plugin = { pluginId: 'payload', callerPluginId: 'payload', method: 'read' };
    const tooLarge = { code: 'payload_too_large', status: 413 };
    await assert.rejects(
      f.hub.callPlugin(f.device, { ...plugin, params: '界'.repeat(maxDeviceFrame / 3) }),
      tooLarge,
    );
    assert.equal(f.pluginCalls(), 0);
    assert.equal(await f.hub.callPlugin(f.device, plugin), 'ok');

    const stream = await f.hub.openDeviceStream(f.device, { ...plugin, streamType: 'echo' });
    assert.throws(() => stream.send(new Uint8Array(maxDeviceFrame)), tooLarge);
    const echo = new Promise<unknown>((resolve) => stream.onData(resolve));
    stream.send('ping');
    assert.equal(await echo, 'ping');
    stream.close();
    await checkDetail(await f.read(), f.id, 'ok');
    f.assertOnline();
  },
);

test(
  'new node refuses oversized replies to a legacy Hub without sending chunks or disconnecting',
  { timeout: 15_000 },
  async (t) => {
    const f = await fixture(t, true);
    const rpc = f.legacyRpc;
    assert.ok(rpc);
    f.setOutput('x'.repeat(maxLegacyResponse));
    await assert.rejects(
      rpc.sendRequest('read', { id: f.localId }).catch((e: unknown) => fromRpc(e)),
      { code: 'payload_too_large', status: 413 },
    );
    assert.ok(f.frames.every((bytes) => bytes < 4096));
    const next = await rpc.sendRequest<{ session: { id: string } }>('read', {
      id: f.localId,
      toolBodies: 'on-demand',
    });
    assert.equal(next.session.id, f.localId);
    assert.equal(rpc.hasPendingResponse(), false);
    f.assertOnline();
  },
);

test(
  'an oversized catalog blocks only that revision and the next one publishes without reconnect',
  { timeout: 15_000 },
  async (t) => {
    const f = await fixture(t);
    const snapshot = f.events.catalogAfter(0);
    assert.ok(snapshot);
    const oversized = snapshot.revision + 1;
    const blocked = deferred<void>();
    const published = deferred<void>();
    let current = oversized;
    let attempts = 0;
    t.mock.method(f.events, 'catalogAfter', (revision: number) => {
      if (revision === oversized && current === oversized) blocked.resolve();
      if (revision === oversized + 1) published.resolve();
      if (current <= revision) return;
      if (current === oversized) attempts++;
      const title = current === oversized ? 'x'.repeat(maxDeviceFrame) : 'New revision';
      const sessions = snapshot.list.sessions.map((s) => ({ ...s, title }));
      return { ...snapshot, revision: current, list: { sessions, issues: [] } };
    });
    await blocked.promise;
    assert.equal(attempts, 1);
    await checkDetail(await f.read('?toolBodies=on-demand'), f.id, 'summary');
    current++;
    await published.promise;
    assert.equal((await f.hub.store.get(f.device))?.sessions[0].title, 'New revision');
    f.assertOnline();
  },
);

function observeTransfer(t: TestContext) {
  const original = RpcResponses.prototype.chunk;
  const started = deferred<RpcResponses>();
  t.mock.method(RpcResponses.prototype, 'chunk', function (this: RpcResponses, input: unknown) {
    original.call(this, input);
    if (this.bufferedBytes) started.resolve(this);
  });
  return started.promise;
}

test(
  'disconnect during chunk transfer settles the pending call and releases its buffer',
  { timeout: 15_000 },
  async (t) => {
    const f = await fixture(t);
    const started = observeTransfer(t);
    f.setOutput('x'.repeat(4 * MiB));
    const pending = f.hub.call(f.device, 'read', { id: f.localId });
    const receiver = await started;
    assert.ok(receiver.bufferedBytes > 4 * MiB);
    f.hub.disconnect(f.device);
    await assert.rejects(pending, { code: 'device_offline', status: 503 });
    assert.equal(receiver.bufferedBytes, 0);
  },
);

test(
  'plugin abort releases partial data and ignores remaining fragments on the same link',
  { timeout: 15_000 },
  async (t) => {
    const f = await fixture(t);
    f.setOutput('x'.repeat(6 * MiB));
    const started = observeTransfer(t);
    const controller = new AbortController();
    const plugin = { pluginId: 'payload', callerPluginId: 'payload', method: 'read' };
    const pending = f.hub.callPlugin(f.device, { ...plugin, signal: controller.signal });
    const receiver = await started;
    assert.ok(receiver.bufferedBytes > 6 * MiB);
    controller.abort();
    await assert.rejects(pending, { code: 'plugin_call_aborted' });
    assert.equal(receiver.bufferedBytes, 0);
    f.setOutput('small');
    assert.equal(await f.hub.callPlugin(f.device, plugin), 'small');
    f.assertOnline();
  },
);

function chunkParams(id: number, result = '界💡'.repeat(180_000)) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result }));
  return Array.from(responseChunks(id, body), ({ params }) => params);
}

test('invalid sequences, changed totals, forged ids and malformed base64 affect only their RPC', () => {
  const errors = new Map<number, PierError>();
  const delivered: unknown[] = [];
  const receiver = new RpcResponses(
    (message) => delivered.push(message),
    (id, error) => errors.set(id, error),
  );
  const [first, last] = chunkParams(1);
  const [other, tail] = chunkParams(2);
  receiver.chunk(first);
  assert.equal(receiver.bufferedBytes, 0);
  receiver.expect(2);
  receiver.chunk(other);
  for (const invalid of [
    [last],
    [first, first],
    [first, { ...last, seq: 2 }],
    [first, { ...last, bytes: last.bytes + 1 }],
    [{ ...first, data: '!' + first.data.slice(1) }],
    [{ ...first, data: first.data.slice(4) }],
    [
      { ...other, id: 1 },
      { ...tail, id: 1 },
    ],
  ]) {
    receiver.expect(1);
    for (const input of invalid) receiver.chunk(input);
    assert.equal(errors.get(1)?.code, 'invalid_rpc_chunk');
    errors.clear();
    receiver.chunk(first);
    assert.equal(receiver.bufferedBytes, other.bytes);
  }
  receiver.expect(3);
  receiver.chunk({ ...first, id: 3, bytes: maxRpcResponse + 1 });
  assert.equal(errors.get(3)?.status, 413);
  receiver.chunk(tail);
  assert.deepEqual(delivered, [{ jsonrpc: '2.0', id: 2, result: '界💡'.repeat(180_000) }]);
  assert.equal(receiver.bufferedBytes, 0);
});

test('aggregate budget, timeout and disposal reclaim all reservations without reviving stale ids', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const errors: [number, string][] = [];
  const receiver = new RpcResponses(
    () => assert.fail('partial response was delivered'),
    (id, error) => errors.push([id, error.code]),
  );
  const [first] = chunkParams(1);
  for (const id of [1, 2, 3]) {
    receiver.expect(id);
    receiver.chunk({ ...first, id, bytes: maxRpcResponse });
  }
  assert.equal(receiver.bufferedBytes, maxBufferedResponses);
  assert.deepEqual(errors, [[3, 'rpc_buffer_limit']]);
  t.mock.timers.tick(chunkTimeoutMs);
  assert.deepEqual(errors.slice(1), [
    [1, 'rpc_chunk_timeout'],
    [2, 'rpc_chunk_timeout'],
  ]);
  receiver.chunk(first);
  assert.equal(receiver.bufferedBytes, 0);
  receiver.expect(4);
  receiver.chunk({ ...first, id: 4 });
  assert.equal(receiver.bufferedBytes, first.bytes);
  receiver.dispose();
  t.mock.timers.tick(chunkTimeoutMs);
  assert.equal(receiver.bufferedBytes, 0);
  assert.equal(errors.length, 3);
});
