import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import test from 'node:test';
import { PierError } from '../packages/core/src/index.ts';
import {
  brokerAttachmentIsStale,
  BrokerPeer,
  runtimeFingerprintDrifted,
  type BrokerAttachment,
  type BrokerMessage,
  type BrokerOperationRecord,
} from '../apps/daemon/src/runtime-broker-protocol.ts';
import {
  BrokerReplacement,
  type BrokerReplacementActions,
} from '../apps/daemon/src/runtime-broker-replacement.ts';
import { RuntimeBrokerClient } from '../apps/daemon/src/runtime-broker-client.ts';

type ClientOptions = ConstructorParameters<typeof RuntimeBrokerClient>[1];

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('等待条件超时');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

interface FakeBroker {
  server: Server;
  port: number;
  peers: Set<BrokerPeer>;
  sockets: Set<Socket>;
}

async function startFakeBroker(
  handler: (message: BrokerMessage) => Promise<unknown> | unknown,
): Promise<FakeBroker> {
  const server = createServer();
  const peers = new Set<BrokerPeer>();
  const sockets = new Set<Socket>();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fake broker 地址无效');
  server.on('connection', (socket) => {
    sockets.add(socket);
    const peer = new BrokerPeer(socket, async (message) => handler(message));
    peers.add(peer);
    socket.on('close', () => {
      peers.delete(peer);
      sockets.delete(socket);
    });
  });
  return { server, port: address.port, peers, sockets };
}

async function connectSocket(port: number): Promise<Socket> {
  const socket = createConnection(port, '127.0.0.1');
  await once(socket, 'connect');
  return socket;
}

async function destroyBroker(broker: FakeBroker): Promise<void> {
  for (const peer of broker.peers) peer.disconnect();
  for (const socket of broker.sockets) socket.destroy();
  await closeServer(broker.server);
}

function baseOptions(extra: Partial<ClientOptions> = {}): ClientOptions {
  return {
    stateDir: '/tmp/pier-u23-replacement-test',
    journal: {
      runtimeBindings: async () => ({ mcpAccess: [], sessionProviders: [] }),
      applyRuntimeBinding: async () => undefined,
      reconcileOperation: async () => undefined,
    } as unknown as ClientOptions['journal'],
    events: { brokerCursor: async () => 0 } as unknown as ClientOptions['events'],
    providers: {
      list: () => [],
      listAsync: async () => [],
    } as unknown as ClientOptions['providers'],
    servers: (() => ({})) as ClientOptions['servers'],
    hostVersion: '0.15.7',
    replaceRetryDelayMs: 5,
    ...extra,
  };
}

function attachmentSnapshot(overrides: Partial<BrokerAttachment> = {}): BrokerAttachment {
  return {
    epoch: 'epoch-1',
    brokerVersion: '0.15.6',
    bindings: [],
    bindingMutations: [],
    activeOperations: [],
    settledOperations: [],
    replayEvents: [],
    reloadRecommended: false,
    pendingUpgrade: false,
    ...overrides,
  };
}

test('U23 brokerAttachmentIsStale detects version gaps and upgrade flags', () => {
  assert.equal(
    brokerAttachmentIsStale(
      { brokerVersion: '0.15.7', pendingUpgrade: false, reloadRecommended: false },
      '0.15.7',
    ),
    false,
  );
  assert.equal(
    brokerAttachmentIsStale(
      { brokerVersion: '0.15.6', pendingUpgrade: false, reloadRecommended: false },
      '0.15.7',
    ),
    true,
  );
  // A pre-U23 broker omits brokerVersion entirely; it must be replaced.
  assert.equal(
    brokerAttachmentIsStale(
      {
        brokerVersion: undefined as unknown as string,
        pendingUpgrade: false,
        reloadRecommended: false,
      },
      '0.15.7',
    ),
    true,
  );
  assert.equal(
    brokerAttachmentIsStale(
      { brokerVersion: '0.15.7', pendingUpgrade: true, reloadRecommended: false },
      '0.15.7',
    ),
    true,
  );
  assert.equal(
    brokerAttachmentIsStale(
      { brokerVersion: '0.15.7', pendingUpgrade: false, reloadRecommended: true },
      '0.15.7',
    ),
    true,
  );
});

test('U23 runtimeFingerprintDrifted catches in-place mtime/size reinstalls', () => {
  const current = {
    module: '/opt/pier/runtime.js',
    mtimeMs: 1000,
    size: 100,
    optionsJson: '{}',
    runtimeEnvJson: '{}',
    runtimeEnvDigest: 'digest',
  };
  assert.equal(runtimeFingerprintDrifted(current, { ...current }), false);
  assert.equal(runtimeFingerprintDrifted(current, { ...current, mtimeMs: 1001 }), true);
  assert.equal(runtimeFingerprintDrifted(current, { ...current, size: 101 }), true);
  assert.equal(
    runtimeFingerprintDrifted(current, { ...current, module: '/opt/pier/runtime2.js' }),
    true,
  );
  assert.equal(runtimeFingerprintDrifted(current, { ...current, optionsJson: '{"x":1}' }), true);
  assert.equal(runtimeFingerprintDrifted(current, { ...current, runtimeEnvDigest: 'other' }), true);
});

function mockActions(initialActive = true) {
  const calls = { shutdown: 0, relaunch: 0, adopt: 0 };
  let active = initialActive;
  let busyOnce = false;
  const actions: BrokerReplacementActions = {
    hasActiveOperations: () => active,
    requestShutdown: async () => {
      calls.shutdown += 1;
      if (busyOnce) {
        busyOnce = false;
        throw new PierError('runtime_busy', '运行时繁忙', 409);
      }
      return { stopped: true };
    },
    relaunchSocket: async () => {
      calls.relaunch += 1;
      return {} as Socket;
    },
    adoptSocket: async () => {
      calls.adopt += 1;
    },
  };
  return {
    actions,
    calls,
    setActive: (value: boolean) => {
      active = value;
    },
    failNextShutdownWithBusy: () => {
      busyOnce = true;
    },
  };
}

test('U23 BrokerReplacement replaces once the active set drains', async () => {
  const mock = mockActions(true);
  const replacement = new BrokerReplacement(mock.actions, 5);
  assert.equal(await replacement.tryReplace(), 'not-stale');
  replacement.markStale();
  assert.equal(await replacement.tryReplace(), 'busy');
  assert.equal(mock.calls.shutdown, 0);

  mock.setActive(false);
  replacement.onActiveDrained();
  await waitFor(() => mock.calls.adopt === 1);
  assert.equal(mock.calls.relaunch, 1);
  assert.equal(replacement.pending, false);
});

test('U23 BrokerReplacement retries after broker runtime_busy and then replaces', async () => {
  const mock = mockActions(false);
  mock.failNextShutdownWithBusy();
  const replacement = new BrokerReplacement(mock.actions, 5);
  replacement.markStale();
  assert.equal(await replacement.tryReplace(), 'deferred');
  assert.equal(mock.calls.shutdown, 1);
  await waitFor(() => mock.calls.adopt === 1);
  assert.equal(mock.calls.shutdown, 2);
  assert.equal(replacement.pending, false);
});

test('U23 notifyBusy arms the bounded retry even without a direct tryReplace', async () => {
  const mock = mockActions(false);
  const replacement = new BrokerReplacement(mock.actions, 5);
  replacement.markStale();
  replacement.notifyBusy();
  await waitFor(() => mock.calls.adopt === 1);
  assert.equal(replacement.pending, false);
});

test('U23 dispose cancels a pending busy retry', async () => {
  const mock = mockActions(false);
  const replacement = new BrokerReplacement(mock.actions, 80);
  replacement.markStale();
  replacement.notifyBusy();
  replacement.dispose();
  await new Promise((resolve) => setTimeout(resolve, 140));
  assert.equal(mock.calls.shutdown, 0);
});

test('U23 client shuts down an idle stale broker on attach and reports replacement needed', async (t) => {
  let shutdownCalls = 0;
  const broker = await startFakeBroker(async (message) => {
    if (message.method === 'broker.attach') {
      return attachmentSnapshot({ brokerVersion: '0.15.6', pendingUpgrade: true });
    }
    if (message.method === 'broker.shutdown') {
      shutdownCalls += 1;
      return { stopped: true };
    }
    return {};
  });
  t.after(() => destroyBroker(broker));

  const socket = await connectSocket(broker.port);
  const client = new RuntimeBrokerClient(socket, baseOptions());
  t.after(() => client.detachForShutdown().catch(() => undefined));

  assert.equal(await client.attach(), false);
  assert.equal(shutdownCalls, 1);
});

test('U23 client attaches to a matching broker without shutdown', async (t) => {
  let shutdownCalls = 0;
  const broker = await startFakeBroker(async (message) => {
    if (message.method === 'broker.attach') return attachmentSnapshot({ brokerVersion: '0.15.7' });
    if (message.method === 'broker.shutdown') shutdownCalls += 1;
    return {};
  });
  t.after(() => destroyBroker(broker));

  const socket = await connectSocket(broker.port);
  const client = new RuntimeBrokerClient(socket, baseOptions());
  t.after(() => client.detachForShutdown().catch(() => undefined));

  assert.equal(await client.attach(), true);
  assert.equal(shutdownCalls, 0);
  const replacement = (client as unknown as { replacement: BrokerReplacement }).replacement;
  assert.equal(replacement.pending, false);
});

test('U23 busy stale broker retries after drain and adopts the fresh broker socket', async (t) => {
  let oldShutdownCalls = 0;
  const newAttachHostVersions: string[] = [];
  const oldBroker = await startFakeBroker(async (message) => {
    if (message.method === 'broker.attach') {
      return attachmentSnapshot({
        epoch: 'epoch-old',
        brokerVersion: '0.15.6',
        activeOperations: [{ requestId: 'op-u23-1', state: 'in_flight' }],
      });
    }
    if (message.method === 'broker.shutdown') {
      oldShutdownCalls += 1;
      if (oldShutdownCalls === 1) {
        throw new PierError('runtime_busy', '运行时仍有活跃操作', 409);
      }
      return { stopped: true };
    }
    return {};
  });
  const newBroker = await startFakeBroker(async (message) => {
    if (message.method === 'broker.attach') {
      newAttachHostVersions.push(message.hostVersion ?? '');
      return attachmentSnapshot({ epoch: 'epoch-new', brokerVersion: '0.15.7' });
    }
    return {};
  });
  t.after(async () => {
    await destroyBroker(oldBroker);
    await destroyBroker(newBroker);
  });

  let relaunchCalls = 0;
  const socket = await connectSocket(oldBroker.port);
  const client = new RuntimeBrokerClient(
    socket,
    baseOptions({
      relaunch: async () => {
        relaunchCalls += 1;
        return connectSocket(newBroker.port);
      },
    }),
  );
  t.after(() => client.detachForShutdown().catch(() => undefined));

  assert.equal(await client.attach(), true);
  const replacement = (client as unknown as { replacement: BrokerReplacement }).replacement;
  assert.equal(replacement.pending, true);

  const oldPeer = [...oldBroker.peers][0];
  assert.ok(oldPeer, '旧 broker 连接应存在');
  oldPeer.send({
    method: 'broker.operation',
    operation: {
      requestId: 'op-u23-1',
      state: 'failed',
      error: { code: 'runtime_resource_exhausted', message: '资源不足', status: 503 },
    } as BrokerOperationRecord,
  });

  await waitFor(() => relaunchCalls === 1);
  await waitFor(() => replacement.pending === false);
  assert.equal(oldShutdownCalls, 2);
  assert.deepEqual(newAttachHostVersions, ['0.15.7']);
  assert.equal((client as unknown as { epoch: string }).epoch, 'epoch-new');
});
