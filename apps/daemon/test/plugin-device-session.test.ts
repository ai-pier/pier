import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  pluginProtocolVersion,
  type PierPlugin,
  type PierDeviceStream,
} from '@ai-pier/core/plugin';
import { PierService } from '@ai-pier/core/service';
import { PierClient } from '@ai-pier/sdk';
import type { FastifyInstance } from 'fastify';
import { WebSocket } from 'ws';
import { DeviceHub } from '../src/device-hub.ts';
import { DeviceNode } from '../src/device-node.ts';
import { DevicesStore } from '../src/devices-store.ts';
import { FederatedService } from '../src/federated-service.ts';
import { SendJournal } from '../src/journal.ts';
import { buildServer } from '../src/server.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function start(t: TestContext, federated: boolean) {
  const dir = await mkdtemp(join(tmpdir(), 'pier-stream-session-'));
  const journal = new SendJournal(dir);
  const store = new DevicesStore(dir);
  const hub = new DeviceHub(store);
  const service = federated
    ? new FederatedService([], () => true, hub, journal)
    : new PierService([], () => true);
  const node = new DeviceNode(store, service, journal);
  const peers: PierDeviceStream[] = [];
  type Open = (id: string, signal?: AbortSignal) => Promise<PierDeviceStream>;
  const requests: Open[] = [];
  const wsStream = deferred<PierDeviceStream>();
  const plugin: PierPlugin = {
    id: 'session-test',
    name: 'Session test',
    version: '1.0.0',
    protocolVersion: pluginProtocolVersion,
    node(host) {
      host.registerStreamHandler('echo', (stream) => {
        peers.push(stream);
        stream.onData((data) => stream.send(data));
      });
    },
    server(host) {
      host.registerWebSocket('socket', async (connection) => {
        const stream = await host.openDeviceStream(store.id, {
          request: connection.request,
          streamType: 'echo',
        });
        stream.onClose(() => connection.close(1000, 'stream finished'));
        wsStream.resolve(stream);
      });
      host.registerRoutes((api) => {
        (api as FastifyInstance).post('/plugins/session-test/bind', (request) => {
          requests.push((id, signal) =>
            host.openDeviceStream(id, { request, streamType: 'echo', signal }),
          );
          return host.issueStreamTicket({ request });
        });
      });
    },
  };
  const app = buildServer({ service, journal, hub, node, plugins: [plugin] });
  t.after(async () => {
    await node.close();
    await app.close();
    journal.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  await node.start();
  const client = new PierClient({ baseUrl, token: journal.token });
  async function session() {
    const { accessToken, sessionId } = await journal.webSessions.issue('invite');
    const res = await app.inject({
      method: 'POST',
      url: '/api/plugins/session-test/bind',
      headers: { authorization: 'Bearer ' + accessToken },
    });
    assert.equal(res.statusCode, 200, res.body);
    const open = requests.shift();
    assert.ok(open);
    return {
      open,
      sessionId,
      async connect() {
        const { ticket } = res.json<{ ticket: string }>();
        const ws = new WebSocket(
          baseUrl.replace(/^http/, 'ws') + '/api/plugins/session-test/socket?ticket=' + ticket,
        );
        const closed = once(ws, 'close');
        await once(ws, 'open');
        return { closed, stream: await wsStream.promise };
      },
      async revoke(id: string) {
        const result = await app.inject({
          method: 'DELETE',
          url: '/api/access/sessions/' + id,
          headers: { authorization: 'Bearer ' + accessToken },
        });
        assert.equal(result.statusCode, 200, result.body);
      },
    };
  }
  return { client, baseUrl, hub, id: store.id, peers, session, webSessions: journal.webSessions };
}

async function pair(t: TestContext, federated: boolean) {
  const local = await start(t, federated);
  const remote = await start(t, false);
  const online = deferred<void>();
  const unsubscribe = local.hub.onDeviceStatusChange(({ deviceId, online: ready }) => {
    if (deviceId === remote.id && ready) online.resolve();
  });
  const { link } = await local.client.deviceInvitation(local.baseUrl);
  await remote.client.joinDevice(link);
  await online.promise;
  unsubscribe();
  return { local, remote };
}

test(
  'web session revocation closes local and federated streams and preserves sibling traffic',
  { timeout: 15000 },
  async (t) => {
    const { local, remote } = await pair(t, true);
    const a = await local.session();
    const b = await local.session();
    const ws = await a.connect();
    const streams = [await a.open(local.id), await a.open(remote.id), ws.stream];
    const sibling = [await b.open(local.id), await b.open(remote.id)];
    const closed = streams.map((stream) => new Promise((resolve) => stream.onClose(resolve)));
    const voluntary = await a.open(local.id);
    const close = t.mock.method(voluntary, 'close');
    local.peers.at(-1)!.close();
    assert.equal(voluntary.closed, true);
    await b.revoke(a.sessionId);
    assert.equal(close.mock.callCount(), 0);
    assert.deepEqual(await ws.closed, [4001, Buffer.from('session revoked')]);
    for (const result of closed) {
      assert.deepEqual(await result, { code: 4001, reason: 'session revoked' });
    }
    await assert.rejects(a.open(local.id), { code: 'unauthorized' });
    for (const stream of sibling) {
      const echoed = new Promise((resolve) => stream.onData(resolve));
      stream.send('live');
      assert.equal(await echoed, 'live');
      stream.close();
    }
    assert.equal(local.hub.activeStreamCount(), 0);
  },
);

test(
  'direct Hub handoff rejects and closes a late stream after revocation',
  { timeout: 15000 },
  async (t) => {
    const { local, remote } = await pair(t, false);
    const a = await local.session();
    const b = await local.session();
    const original = local.hub.openDeviceStream.bind(local.hub);
    const ready = deferred<PierDeviceStream>();
    const release = deferred<void>();
    const signals: AbortSignal[] = [];
    t.mock.method(local.hub, 'openDeviceStream', async (...args: Parameters<typeof original>) => {
      const signal = args[1].signal;
      assert.ok(signal);
      signals.push(signal);
      const stream = await original(...args);
      ready.resolve(stream);
      await release.promise;
      return stream;
    });
    await assert.rejects(a.open(remote.id, AbortSignal.abort()), { code: 'stream_aborted' });
    await assert.rejects(a.open('unknown'), { code: 'device_not_found' });
    const pending = a.open(remote.id, new AbortController().signal);
    const late = await ready.promise;
    assert.equal(late.closed, false);
    await b.revoke(a.sessionId);
    release.resolve();
    await assert.rejects(pending, { code: 'unauthorized' });
    assert.equal(signals[1].aborted, false, 'failed opens must unregister');
    assert.equal(signals[2].aborted, true);
    assert.equal(late.closed, true);
    assert.equal(local.hub.activeStreamCount(), 0);
    assert.equal(local.hub.pendingStreamCount(), 0);
  },
);

test(
  'revocation cancels the Hub handshake before the Node socket attaches',
  { timeout: 15000 },
  async (t) => {
    const { local, remote } = await pair(t, true);
    const a = await local.session();
    const b = await local.session();
    const attach = local.hub.attachDeviceStream.bind(local.hub);
    const arrived = deferred<Parameters<typeof attach>>();
    t.mock.method(local.hub, 'attachDeviceStream', (...args: Parameters<typeof attach>) =>
      arrived.resolve(args),
    );
    const rejected = assert.rejects(a.open(remote.id), { code: 'stream_aborted' });
    const args = await arrived.promise;
    try {
      assert.equal(args[0].settled, false);
      await b.revoke(a.sessionId);
      assert.equal(args[0].settled, true);
      await rejected;
    } finally {
      attach(...args);
    }
    assert.equal(local.hub.activeStreamCount(), 0);
    assert.equal(local.hub.pendingStreamCount(), 0);
  },
);

test(
  'a stale active check cannot start a local handler after revocation',
  { timeout: 10000 },
  async (t) => {
    const local = await start(t, false);
    const a = await local.session();
    const b = await local.session();
    await assert.rejects(a.open(local.id, AbortSignal.abort()), { code: 'stream_aborted' });
    const checked = deferred<boolean>();
    const release = deferred<void>();
    const isActive = local.webSessions.isActive.bind(local.webSessions);
    t.mock.method(local.webSessions, 'isActive', async (id: string) => {
      const active = await isActive(id);
      if (id === a.sessionId) {
        checked.resolve(active);
        await release.promise;
      }
      return active;
    });
    const pending = a.open(local.id);
    assert.equal(await checked.promise, true);
    await b.revoke(a.sessionId);
    release.resolve();
    await assert.rejects(pending, { code: 'unauthorized' });
    assert.equal(local.peers.length, 0);
  },
);
