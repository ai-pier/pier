import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { PierError, type NativeChange } from '../packages/core/src/index.ts';
import { openLocalPier } from '../packages/sdk/src/local.ts';
import { isProcessAlive, readLiveDaemonPid } from '../apps/daemon/src/daemon-control.ts';
import {
  BrokerDetachedError,
  BrokerPeer,
  BrokerPreDeliveryDetachedError,
  brokerOperationScope,
  type BrokerAttachment,
  type BrokerBinding,
  type BrokerMessage,
} from '../apps/daemon/src/runtime-broker-protocol.ts';
import {
  BrokerReconnect,
  type BrokerReconnectActions,
} from '../apps/daemon/src/runtime-broker-reconnect.ts';
import { BrokerReplacement } from '../apps/daemon/src/runtime-broker-replacement.ts';
import {
  RuntimeBrokerClient,
  inspectRuntimeBroker,
  stopRuntimeBroker,
} from '../apps/daemon/src/runtime-broker-client.ts';

type ClientOptions = ConstructorParameters<typeof RuntimeBrokerClient>[1];

const run = promisify(execFile);
const entry = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/broker-runtime.ts', import.meta.url));
const unix = { skip: process.platform === 'win32', timeout: 60_000 };

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error('等待条件超时');
    await delay(10);
  }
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
  await new Promise<void>((resolve) => broker.server.close(() => resolve()));
}

function bindingDescriptor(
  methods: BrokerBinding['methods'] = ['list', 'read', 'send', 'create', 'readQuota'],
  supportsImageInput = false,
): BrokerBinding {
  return {
    source: 'src',
    label: 'Mock',
    mcpSources: [],
    adapter: { agent: 'codex', supportsImageInput },
    methods,
  };
}

function snapshot(overrides: Partial<BrokerAttachment> = {}): BrokerAttachment {
  return {
    epoch: 'epoch-1',
    brokerVersion: '0.16.0',
    bindings: [bindingDescriptor()],
    bindingMutations: [],
    activeOperations: [],
    settledOperations: [],
    replayEvents: [],
    reloadRecommended: false,
    pendingUpgrade: false,
    ...overrides,
  };
}

function baseOptions(
  extra: Partial<ClientOptions> = {},
  counters?: { catalogRequests: number; cursorReads: string[] },
): ClientOptions {
  return {
    stateDir: '/tmp/pier-reconnect-test',
    journal: {
      runtimeBindings: async () => ({ mcpAccess: [], sessionProviders: [] }),
      applyRuntimeBinding: async () => undefined,
      reconcileOperation: async () => undefined,
    } as unknown as ClientOptions['journal'],
    events: {
      brokerCursor: async (epoch: string) => {
        counters?.cursorReads.push(epoch);
        return 0;
      },
      advanceBrokerCursor: async () => true,
      requestCatalog: async () => {
        if (counters) counters.catalogRequests += 1;
        return counters?.catalogRequests ?? 1;
      },
    } as unknown as ClientOptions['events'],
    providers: {
      list: () => [],
      listAsync: async () => [],
    } as unknown as ClientOptions['providers'],
    servers: (() => ({})) as ClientOptions['servers'],
    hostVersion: '0.16.0',
    replaceRetryDelayMs: 15,
    reconnectBaseDelayMs: 15,
    reconnectMaxDelayMs: 60,
    ...extra,
  };
}

test('BrokerReconnect single-flights attempts, bounds exponential backoff, and cleans up on dispose', async () => {
  let relaunchCalls = 0;
  let failRemaining = 3;
  let handoffDepth = 0;
  const backoffDelays: number[] = [];
  let peerClosed = true;

  const actions: BrokerReconnectActions = {
    isReplacementRunning: () => false,
    isPeerClosed: () => peerClosed,
    relaunchSocket: async () => {
      relaunchCalls += 1;
      await delay(5);
      if (failRemaining > 0) {
        failRemaining -= 1;
        throw new Error('lock busy');
      }
      return { destroy() {} } as Socket;
    },
    adoptSocket: async () => {
      peerClosed = false;
    },
    acquireHandoff: () => {
      handoffDepth += 1;
      let done = false;
      return () => {
        if (done) return;
        done = true;
        handoffDepth -= 1;
      };
    },
    onAttemptFailed: (_error, nextDelayMs) => {
      backoffDelays.push(nextDelayMs);
    },
  };

  const reconnect = new BrokerReconnect(actions, { baseDelayMs: 10, maxDelayMs: 25 });
  reconnect.markDisconnected({ immediate: true });
  // Concurrent callers join the single in-flight attempt rather than spawning extras.
  const joined = Promise.all([reconnect.ensureConnected(), reconnect.ensureConnected()]);
  await joined;
  assert.equal(relaunchCalls, 1);

  await waitFor(() => !reconnect.isDisconnected);
  assert.deepEqual(backoffDelays, [10, 20, 25]);
  assert.equal(relaunchCalls, 4);
  assert.equal(handoffDepth, 0);

  // After recovery, backoff resets from baseDelayMs and dispose cancels pending retries.
  peerClosed = true;
  failRemaining = 10;
  reconnect.markDisconnected({ immediate: false });
  reconnect.dispose();
  const countAfterDispose = relaunchCalls;
  await delay(60);
  assert.equal(relaunchCalls, countAfterDispose);
  assert.equal(handoffDepth, 0);
});

test('unexpected disconnect keeps in-flight send as delivery_unknown without resending and transparently recovers subsequent calls + observers', async (t) => {
  const oldCalls: { method: string; operationId?: string }[] = [];
  const newCalls: { method: string; operationId?: string }[] = [];
  let holdOldSend: (() => void) | undefined;
  const oldSendArrived = new Promise<void>((resolve) => {
    holdOldSend = resolve;
  });

  const oldBroker = await startFakeBroker(async (message) => {
    if (message.method === 'broker.attach') {
      return snapshot({
        epoch: 'epoch-old',
        bindings: [bindingDescriptor(['list', 'read', 'send', 'create', 'readQuota'], false)],
      });
    }
    if (message.method === 'broker.call') {
      oldCalls.push({ method: message.call.method, operationId: message.call.operationId });
      if (message.call.method === 'send') {
        holdOldSend?.();
        // Stay pending until the broker is forcefully dropped.
        return new Promise(() => {});
      }
      return { value: [] };
    }
    return {};
  });

  const newBroker = await startFakeBroker(async (message) => {
    if (message.method === 'broker.attach') {
      return snapshot({
        epoch: 'epoch-new',
        bindings: [
          bindingDescriptor(['list', 'read', 'send', 'create', 'readQuota', 'interrupt'], true),
        ],
      });
    }
    if (message.method === 'broker.call') {
      newCalls.push({ method: message.call.method, operationId: message.call.operationId });
      switch (message.call.method) {
        case 'list':
          return {
            value: [
              {
                nativeId: 's1',
                title: 'recovered',
                cwd: '/tmp',
                updatedAt: '2026-12-21T00:00:00Z',
              },
            ],
          };
        case 'read':
          return {
            value: {
              session: {
                nativeId: 's1',
                title: 'recovered',
                cwd: '/tmp',
                updatedAt: '2026-12-21T00:00:00Z',
              },
              messages: [],
              access: { mode: 'reply' },
            },
          };
        case 'send':
          return { value: { nativeId: 's1', turnId: message.call.operationId } };
        case 'create':
          return { value: { nativeId: 's2', turnId: message.call.operationId } };
        case 'readQuota':
          return {
            value: {
              kind: 'available',
              snapshot: {
                capturedAt: '2026-12-21T00:00:00Z',
                windows: [],
              },
            },
          };
        default:
          return { value: {} };
      }
    }
    return {};
  });
  t.after(async () => {
    await destroyBroker(oldBroker);
    await destroyBroker(newBroker);
  });

  const counters = { catalogRequests: 0, cursorReads: [] as string[] };
  let relaunchCalls = 0;
  const socket = await connectSocket(oldBroker.port);
  const client = new RuntimeBrokerClient(
    socket,
    baseOptions(
      {
        relaunch: async () => {
          relaunchCalls += 1;
          await delay(25);
          return connectSocket(newBroker.port);
        },
      },
      counters,
    ),
  );
  t.after(() => client.detachForShutdown().catch(() => undefined));

  assert.equal(await client.attach(), true);
  const adapter = client.bindings[0]!.adapter;
  const observed: NativeChange[] = [];
  const stopObserve = await adapter.observe!((change) => observed.push(change));
  t.after(() => stopObserve?.());

  // Dispatch an in-flight write on the old broker.
  const inFlightSend = brokerOperationScope.run({ requestId: 'op-old-1', cwd: '/tmp' }, () =>
    adapter.send('s1', 'hello', undefined, undefined, { requestId: 'op-old-1' }),
  );
  await oldSendArrived;

  // Forcefully drop the old broker while the write is in flight.
  for (const sock of oldBroker.sockets) sock.destroy();

  await assert.rejects(inFlightSend, (error: unknown) => {
    assert.ok(error instanceof PierError);
    assert.equal(error.code, 'delivery_unknown');
    assert.equal(error.status, 502);
    return true;
  });

  // Subsequent operations transparently wait behind the handoff gate and land on the new broker.
  const [listed, readDetail, sent, created, quota] = await Promise.all([
    adapter.list(),
    adapter.read('s1'),
    adapter.send('s1', 'after', undefined, undefined, { requestId: 'op-new-1' }),
    adapter.create!('/tmp', 'new', undefined, undefined, { requestId: 'op-new-2' }),
    adapter.readQuota!({ mode: 'refresh' }),
  ]);

  assert.equal(relaunchCalls, 1, 'concurrent callers must share one single-flight relaunch');
  assert.equal(listed.length, 1);
  assert.equal(readDetail.session.title, 'recovered');
  assert.equal(sent.turnId, 'op-new-1');
  assert.equal(created.nativeId, 's2');
  assert.equal(quota.kind, 'available');

  // The in-flight write was NEVER retried on the new broker.
  assert.deepEqual(
    oldCalls.filter((c) => c.method === 'send'),
    [{ method: 'send', operationId: 'op-old-1' }],
  );
  assert.equal(
    newCalls.some((c) => c.operationId === 'op-old-1'),
    false,
    'in-flight operation must never be replayed to the new broker',
  );

  // Capabilities, epoch, cursor, catalog refresh, and observer delivery all updated.
  assert.equal(adapter.supportsImageInput, true);
  assert.equal(typeof adapter.interrupt, 'function');
  assert.equal((client as unknown as { epoch: string }).epoch, 'epoch-new');
  assert.deepEqual(counters.cursorReads, ['epoch-old', 'epoch-new']);
  assert.ok(counters.catalogRequests >= 1);

  const newPeer = [...newBroker.peers][0];
  assert.ok(newPeer);
  newPeer.send({
    method: 'broker.event',
    event: {
      type: 'native_change',
      epoch: 'epoch-new',
      seq: 1,
      agent: 'codex',
      sessionId: 'codex.src.s1',
      change: { nativeId: 's1', scope: 'session' },
    },
  });
  await waitFor(() => observed.length === 1);
  assert.equal(observed[0]?.nativeId, 's1');
});

test('external kill during pendingUpgrade seamlessly adopts fresh broker and clears replacement pending state', async (t) => {
  let oldShutdownCalls = 0;
  const oldBroker = await startFakeBroker(async (message) => {
    if (message.method === 'broker.attach') {
      return snapshot({
        epoch: 'epoch-stale',
        brokerVersion: '0.15.9',
        pendingUpgrade: true,
        activeOperations: [{ requestId: 'op-busy', state: 'in_flight' }],
      });
    }
    if (message.method === 'broker.shutdown') {
      oldShutdownCalls += 1;
      throw new PierError('runtime_busy', 'busy', 409);
    }
    return {};
  });
  const newBroker = await startFakeBroker(async (message) => {
    if (message.method === 'broker.attach') {
      return snapshot({ epoch: 'epoch-fresh', brokerVersion: '0.16.0', pendingUpgrade: false });
    }
    if (message.method === 'broker.call') return { value: [] };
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
      hostVersion: '0.16.0',
      replaceRetryDelayMs: 25,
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
  // Arm the replacement busy-retry timer too, simulating an active pendingUpgrade wait.
  replacement.notifyBusy();

  // Externally kill the stale broker (as `pier runtime stop --force` does).
  for (const sock of oldBroker.sockets) sock.destroy();

  await waitFor(() => (client as unknown as { epoch: string }).epoch === 'epoch-fresh');
  assert.equal(relaunchCalls, 1);
  assert.equal(replacement.pending, false, 'pendingUpgrade must be cleared after fresh reconnect');

  // Wait past replaceRetryDelayMs to verify no stale replacement timer fires shutdown.
  await delay(60);
  assert.equal(oldShutdownCalls, 0);
  assert.deepEqual(await client.bindings[0]!.adapter.list(), []);
});

test('detachForShutdown cancels reconnect, releases blocked callers, and destroys late sockets without leaks', async (t) => {
  const oldBroker = await startFakeBroker(async (message) => {
    if (message.method === 'broker.attach') return snapshot({ epoch: 'epoch-1' });
    return {};
  });
  t.after(() => destroyBroker(oldBroker));

  let relaunchCalls = 0;
  let resolveLateSocket: ((socket: Socket) => void) | undefined;
  let relaunchStartedResolve: (() => void) | undefined;
  const relaunchStarted = new Promise<void>((resolve) => {
    relaunchStartedResolve = resolve;
  });

  const socket = await connectSocket(oldBroker.port);
  const client = new RuntimeBrokerClient(
    socket,
    baseOptions({
      relaunch: () => {
        relaunchCalls += 1;
        relaunchStartedResolve?.();
        return new Promise<Socket>((resolve) => {
          resolveLateSocket = resolve;
        });
      },
    }),
  );

  assert.equal(await client.attach(), true);
  for (const sock of oldBroker.sockets) sock.destroy();
  await relaunchStarted;

  const waitingCall = client.bindings[0]!.adapter.list();
  await client.detachForShutdown();

  await assert.rejects(
    waitingCall,
    (error: unknown) =>
      error instanceof BrokerPreDeliveryDetachedError &&
      error.code === 'broker_detached' &&
      error.status === 503,
  );

  let lateDestroyed = false;
  resolveLateSocket?.({
    destroy() {
      lateDestroyed = true;
    },
  } as Socket);
  await delay(20);
  assert.equal(lateDestroyed, true, 'late relaunch socket must be destroyed after shutdown');
  assert.equal(relaunchCalls, 1);

  // Detaching a healthy client must never trigger relaunch either.
  let healthyRelaunch = 0;
  const socket2 = await connectSocket(oldBroker.port);
  const client2 = new RuntimeBrokerClient(
    socket2,
    baseOptions({
      relaunch: async () => {
        healthyRelaunch += 1;
        return connectSocket(oldBroker.port);
      },
    }),
  );
  assert.equal(await client2.attach(), true);
  await client2.detachForShutdown();
  await delay(40);
  assert.equal(healthyRelaunch, 0);
});

test('transient relaunch failures back off without crashing or looping and recover on retry', async (t) => {
  const oldBroker = await startFakeBroker(async (message) => {
    if (message.method === 'broker.attach') return snapshot({ epoch: 'epoch-1' });
    return {};
  });
  const newBroker = await startFakeBroker(async (message) => {
    if (message.method === 'broker.attach') return snapshot({ epoch: 'epoch-2' });
    if (message.method === 'broker.call') return { value: [] };
    return {};
  });
  t.after(async () => {
    await destroyBroker(oldBroker);
    await destroyBroker(newBroker);
  });

  let attempts = 0;
  const socket = await connectSocket(oldBroker.port);
  const client = new RuntimeBrokerClient(
    socket,
    baseOptions({
      reconnectBaseDelayMs: 15,
      reconnectMaxDelayMs: 40,
      relaunch: async () => {
        attempts += 1;
        if (attempts <= 2) throw new Error('old broker still releasing control lock');
        return connectSocket(newBroker.port);
      },
    }),
  );
  t.after(() => client.detachForShutdown().catch(() => undefined));

  assert.equal(await client.attach(), true);
  for (const sock of oldBroker.sockets) sock.destroy();

  // First caller joins the failing attempt and gets a clean pre-delivery error without spinning.
  await assert.rejects(client.bindings[0]!.adapter.list(), (error: unknown) => {
    assert.ok(error instanceof PierError);
    assert.equal(error.code, 'broker_detached');
    assert.equal(error.status, 503);
    return true;
  });

  // Background exponential backoff retries automatically until relaunch succeeds.
  await waitFor(() => (client as unknown as { epoch: string }).epoch === 'epoch-2', 2_000);
  assert.ok(attempts >= 3);
  assert.deepEqual(await client.bindings[0]!.adapter.list(), []);
});

test(
  'live daemon self-heals after external stopRuntimeBroker(--force) and pendingUpgrade force-stop without daemon restart',
  unix,
  async (t: TestContext) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'pier-rb-heal-')));
    const state = join(root, 'state');
    await mkdir(state, { mode: 0o700 });
    await writeFile(join(state, 'runtimes.json'), JSON.stringify([{ module: fixture }]));
    const probe = createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const addr = probe.address();
    assert.ok(addr && typeof addr === 'object');
    probe.close();
    await once(probe, 'close');

    const env = {
      PATH: process.env.PATH,
      HOME: root,
      PIER_STATE_DIR: state,
      PIER_PORT: String(addr.port),
      PIER_PROJECTS: JSON.stringify([root]),
      PIER_LOG_LEVEL: 'info',
      PIER_RUNTIME_BROKER_IDLE_MS: '300000',
    };
    const cli = async (...args: string[]) =>
      JSON.parse((await run(process.execPath, [entry, ...args], { env, timeout: 25_000 })).stdout);
    const pidFile = join(state, 'runtime-broker.pid');
    t.after(async () => {
      try {
        const daemonPid = readLiveDaemonPid(state);
        if (daemonPid) {
          process.kill(daemonPid, 'SIGTERM');
          await waitFor(() => !isProcessAlive(daemonPid), 5_000);
        }
        if (existsSync(pidFile)) {
          const brokerPid = Number(readFileSync(pidFile, 'utf8'));
          if (isProcessAlive(brokerPid)) {
            process.kill(brokerPid, 'SIGTERM');
            await waitFor(() => !isProcessAlive(brokerPid), 5_000);
          }
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    await cli('connect');
    const daemonPid = readLiveDaemonPid(state);
    assert.ok(daemonPid && isProcessAlive(daemonPid));

    const client = openLocalPier(env);
    const initialList = await client.list();
    assert.equal(initialList.issues.length, 0);
    const sessionId = initialList.sessions[0]!.id;
    const oldNativePid = Number(initialList.sessions[0]!.title);
    const initialBroker = await inspectRuntimeBroker(state);
    assert.equal(initialBroker.running, true);
    const oldBrokerPid = initialBroker.pid;
    const oldEpoch = initialBroker.epoch;

    // Start an in-flight write, wait for first delta, then force-stop the broker externally.
    const inFlightReqId = crypto.randomUUID();
    const live = async () => (await client.readLive(sessionId)).messages.map((m) => m.text);
    const inFlightSend = assert.rejects(client.send(sessionId, 'before-kill', inFlightReqId));
    await waitFor(async () => (await live())[0] === 'before|', 10_000);

    const stopped = await stopRuntimeBroker(state, { force: true });
    assert.equal(stopped.stopped, true);
    await inFlightSend;

    // Without restarting the daemon, a fresh broker is launched automatically.
    await waitFor(async () => {
      const status = await inspectRuntimeBroker(state);
      return status.running === true && status.pid !== oldBrokerPid && status.epoch !== oldEpoch;
    }, 15_000);
    assert.equal(readLiveDaemonPid(state), daemonPid, 'daemon PID must stay unchanged');

    const healedList = await client.list();
    assert.equal(
      healedList.issues.some((issue) => issue.code === 'delivery_unknown'),
      false,
      'delivery_unknown issues must clear after broker auto-reconnect',
    );
    const healedDetail = await client.read(sessionId);
    const newNativePid = Number(healedDetail.session.title);
    assert.notEqual(newNativePid, oldNativePid);

    // The in-flight write was recorded once on the old native process and never resent.
    const recordedWrites = readFileSync(join(root, 'writes'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { pid: number; method: string; requestId: string });
    assert.deepEqual(
      recordedWrites.filter((item) => item.requestId === inFlightReqId).map((item) => item.pid),
      [oldNativePid],
    );

    // Subsequent writes and streaming notifications work seamlessly on the new broker.
    const secondReqId = crypto.randomUUID();
    const secondSend = assert.rejects(client.send(sessionId, 'after-heal', secondReqId));
    await waitFor(() => {
      if (!existsSync(join(root, 'writes'))) return false;
      const lines = readFileSync(join(root, 'writes'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { pid: number; requestId: string });
      return lines.some((item) => item.requestId === secondReqId && item.pid === newNativePid);
    }, 10_000);

    // Trigger pendingUpgrade while the turn is active: modify runtimes.json and re-attach
    // via a daemon restart so the live daemon holds pendingUpgrade=true on the stale broker,
    // then force-stop the broker externally and verify the daemon self-heals without restarting.
    await writeFile(
      join(state, 'runtimes.json'),
      JSON.stringify([{ module: fixture, options: { revision: 2 } }]),
    );
    await cli('connect', '--restart');
    const daemonPidAfterRestart = readLiveDaemonPid(state);
    assert.ok(daemonPidAfterRestart && isProcessAlive(daemonPidAfterRestart));
    const staleBroker = await inspectRuntimeBroker(state);
    assert.equal(staleBroker.running, true);
    assert.equal(staleBroker.pendingUpgrade, true);
    const secondBrokerPid = staleBroker.pid;

    await stopRuntimeBroker(state, { force: true });
    await secondSend;

    await waitFor(async () => {
      const status = await inspectRuntimeBroker(state);
      return status.running === true && status.pid !== secondBrokerPid;
    }, 15_000);
    assert.equal(
      readLiveDaemonPid(state),
      daemonPidAfterRestart,
      'daemon PID must stay unchanged across pendingUpgrade force-stop self-heal',
    );
    const upgradedStatus = await inspectRuntimeBroker(state);
    assert.equal(upgradedStatus.running, true);
    assert.equal(upgradedStatus.pendingUpgrade, false);
    assert.equal(upgradedStatus.reloadRecommended, false);
    const finalList = await client.list();
    assert.equal(finalList.issues.length, 0);
  },
);
