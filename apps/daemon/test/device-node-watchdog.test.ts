import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import { DeviceNode } from '../src/device-node.ts';
import { DeviceHub } from '../src/device-hub.ts';
import { DevicesStore } from '../src/devices-store.ts';
import { EventStore } from '../src/event-store.ts';
import { FederatedService } from '../src/federated-service.ts';
import { SendJournal } from '../src/journal.ts';
import { SessionDirectory } from '../src/session-directory.ts';

interface Harness {
  dir: string;
  wss: WebSocketServer;
  port: number;
  node: DeviceNode;
  events: EventStore;
  store: DevicesStore;
  serverSockets: Set<WsSocket>;
  connectionCount: () => number;
  firstClosed: Promise<void>;
  close: () => Promise<void>;
}

async function startHarness(t: TestContext, options: { ping?: boolean } = {}): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'pier-node-watchdog-'));
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      wss.removeListener('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      wss.removeListener('error', onError);
      resolve();
    };
    wss.once('listening', onListening);
    wss.once('error', onError);
  });
  const address = wss.address();
  if (!address || typeof address === 'string') throw new Error('expected tcp address');
  const port = address.port;
  const serverSockets = new Set<WsSocket>();
  let connections = 0;
  let resolveFirstClosed!: () => void;
  const firstClosed = new Promise<void>((resolve) => {
    resolveFirstClosed = resolve;
  });
  wss.on('connection', (socket) => {
    connections += 1;
    serverSockets.add(socket);
    socket.on('close', () => {
      serverSockets.delete(socket);
      if (connections === 1) resolveFirstClosed();
    });
    if (options.ping) {
      const pinger = setInterval(() => {
        if (socket.readyState === socket.OPEN) socket.ping();
      }, 30);
      socket.on('close', () => clearInterval(pinger));
    }
  });

  const journal = new SendJournal(dir);
  const store = new DevicesStore(dir, 'watchdog-node');
  const hub = new DeviceHub(store);
  const service = new FederatedService([], () => true, hub, journal);
  const node = new DeviceNode(store, service, journal, undefined, {
    activityTimeoutMs: 150,
  });
  const events = new EventStore(dir);
  const directory = new SessionDirectory(events, service, new AbortController().signal);
  node.bindEvents(events, directory);
  store.join({ id: randomUUID(), origin: `http://127.0.0.1:${port}`, token: 'test-token' });
  await node.start();

  const close = async () => {
    await node.close();
    for (const socket of serverSockets) socket.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    events.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  };
  t.after(() => close());

  return {
    dir,
    wss,
    port,
    node,
    events,
    store,
    serverSockets,
    connectionCount: () => connections,
    firstClosed,
    close,
  };
}

test('silent half-open node link is terminated and triggers reconnect', async (t) => {
  const h = await startHarness(t);
  // The first socket must be dropped by the node watchdog (no inbound packet).
  await assert.doesNotReject(
    Promise.race([
      h.firstClosed.then(() => 'closed'),
      delay(4000).then(() => {
        throw new Error('first silent connection was not terminated in time');
      }),
    ]),
  );
  // The backoff reconnect opens a second connection to the same hub endpoint.
  const deadline = Date.now() + 6000;
  while (h.connectionCount() < 2 && Date.now() < deadline) await delay(50);
  assert.ok(
    h.connectionCount() >= 2,
    `expected a reconnect connection, got ${h.connectionCount()}`,
  );
});

test('inbound pings refresh activity and keep a healthy link alive', async (t) => {
  const h = await startHarness(t, { ping: true });
  await delay(700);
  assert.equal(h.connectionCount(), 1, 'pinged link must not be treated as silent');
  assert.equal(h.node.status(), 'connecting');
  assert.equal(h.serverSockets.size, 1);
});
