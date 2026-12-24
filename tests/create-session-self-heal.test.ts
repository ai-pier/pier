import assert from 'node:assert/strict';
import { existsSync, readFileSync, chmodSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { PierError } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClientError, type PierClient } from '../packages/sdk/src/index.ts';
import { isProcessAlive } from '../apps/daemon/src/daemon-control.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { deliverClaimedOperation, SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import {
  RuntimeBrokerClient,
  stopRuntimeBroker,
} from '../apps/daemon/src/runtime-broker-client.ts';
import {
  openBrokerSocket,
  openOrLaunchBrokerSocket,
} from '../apps/daemon/src/runtime-broker-process.ts';
import {
  BrokerPeer,
  brokerOperationScope,
  runtimeBrokerPaths,
  type BrokerAttachment,
  type BrokerBinding,
  type BrokerMessage,
} from '../apps/daemon/src/runtime-broker-protocol.ts';
import { resolveCurrentBrokerExpectedRuntimes } from '../apps/daemon/src/runtime-broker-proxy.ts';
import { closeHostedAdaptersBounded } from '../apps/daemon/src/runtime-broker-server-helpers.ts';
import { asEventStorage, asJournalStorage } from '../apps/daemon/src/storage/sqlite.ts';
import {
  probeUnknownNewSessionCreation,
  resolveUnknownNewSessionRetry,
  shouldKeepNewSessionRequestId,
} from '../apps/web/src/new-session-submission.ts';
import { shouldRetryRuntimeQuery } from '../apps/web/src/useNewSessionRuntime.ts';

const entry = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));
const unix = { skip: process.platform === 'win32', timeout: 60_000 };

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error('等待条件超时');
    await delay(20);
  }
}

function makeSimpleRuntimeModule(params: {
  id: string;
  label: string;
  root: string;
  versionTag: string;
  throwOnCreateAdapter?: boolean;
  hangOnClose?: boolean;
}) {
  return `const root = ${JSON.stringify(params.root)};
const versionTag = ${JSON.stringify(params.versionTag)};
let counter = 0;
export default {
  protocolVersion: 1,
  hosting: 'broker',
  id: ${JSON.stringify(params.id)},
  label: ${JSON.stringify(params.label)},
  create() {
    ${params.throwOnCreateAdapter ? "throw new Error('simulated broken runtime extension');" : ''}
    const makeSession = (nativeId) => ({
      nativeId,
      cwd: root,
      title: versionTag + ':' + nativeId,
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    });
    return {
      source: root + '/${params.id}',
      adapter: {
        agent: ${JSON.stringify(params.id)},
        async list() { return []; },
        async lookup(id) { return makeSession(id); },
        async read(id) {
          return { session: makeSession(id), access: { mode: 'reply' }, messages: [] };
        },
        async send(id) { return { nativeId: id }; },
        async create() {
          counter += 1;
          return { nativeId: versionTag + '-' + counter };
        },
        ${params.hangOnClose ? 'async close() { return new Promise(() => {}); },' : ''}
      },
    };
  },
};
`;
}

async function createBrokerHarness(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pier-create-heal-')));
  const state = join(root, 'state');
  await mkdir(state, { mode: 0o700 });
  const journal = new SendJournal(state);
  const events = new EventStore(state);
  const providers = new ProviderStore(state);
  const pidFile = join(state, 'runtime-broker.pid');
  const activeClients = new Set<RuntimeBrokerClient>();

  t.after(async () => {
    for (const client of activeClients) {
      await client.detachForShutdown().catch(() => undefined);
    }
    try {
      await stopRuntimeBroker(state, { force: true }).catch(() => undefined);
      if (existsSync(pidFile)) {
        const pid = Number(readFileSync(pidFile, 'utf8'));
        if (isProcessAlive(pid)) {
          process.kill(pid, 'SIGTERM');
          await waitFor(() => !isProcessAlive(pid), 5_000).catch(() => undefined);
        }
      }
    } finally {
      journal.close();
      events.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  return { root, state, journal, events, providers, activeClients };
}

test('BrokerPeer.request enforces timeoutMs and rejects immediately on non-writable socket', async (t) => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const serverSockets = new Set<Socket>();
  server.on('connection', (sock) => {
    serverSockets.add(sock);
    sock.on('close', () => serverSockets.delete(sock));
    // Intentionally never reply to trigger request timeout.
  });
  t.after(async () => {
    for (const sock of serverSockets) sock.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const socket = createConnection(address.port, '127.0.0.1');
  await once(socket, 'connect');
  const peer = new BrokerPeer(socket, async () => ({}));
  t.after(() => peer.disconnect());

  await assert.rejects(
    peer.request({ method: 'broker.status' }, { timeoutMs: 40 }),
    (error: unknown) => {
      assert.ok(error instanceof PierError);
      assert.equal(error.code, 'runtime_timeout');
      assert.equal(error.status, 504);
      return true;
    },
  );

  // Half-closed / non-writable socket must reject immediately instead of hanging forever.
  socket.end();
  await delay(10);
  await assert.rejects(
    peer.request({ method: 'broker.status' }, { timeoutMs: 2_000 }),
    (error: unknown) => {
      assert.ok(error instanceof PierError);
      assert.equal(error.code, 'delivery_unknown');
      return true;
    },
  );
});

test('closeHostedAdaptersBounded finishes within timeout even when an adapter close() hangs', async () => {
  let unobserved = false;
  const started = performance.now();
  const outcome = await closeHostedAdaptersBounded(
    [
      {
        unobserve: () => {
          unobserved = true;
        },
        binding: {
          source: 'hung',
          adapter: {
            agent: 'hung',
            list: async () => [],
            lookup: async () => {
              throw new PierError('session_not_found', 'none', 404);
            },
            read: async () => {
              throw new PierError('session_not_found', 'none', 404);
            },
            send: async (nativeId) => ({ nativeId }),
            close: () => new Promise<void>(() => {}),
          },
        },
      },
    ],
    50,
  );
  const elapsed = performance.now() - started;
  assert.equal(unobserved, true);
  assert.equal(outcome.timedOut, true);
  assert.equal(outcome.hadFailure, true);
  assert.ok(elapsed < 500, `expected bounded close, took ${elapsed}ms`);
});

test('deliverClaimedOperation always invokes context.onSettled even when reconcileOperation throws', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pier-journal-settle-')));
  const journal = new SendJournal(root);
  t.after(async () => {
    journal.close();
    await rm(root, { recursive: true, force: true });
  });

  let settledCount = 0;
  const failingJournal = {
    sessionCredentials: journal.sessionCredentials,
    savePendingOperationSecurity: () => undefined,
    reconcileOperation: () => {
      throw new Error('simulated sqlite write failure');
    },
  };

  await assert.rejects(
    deliverClaimedOperation(
      failingJournal,
      'req-reconcile-boom',
      async () => {
        const ctx = brokerOperationScope.getStore();
        assert.ok(ctx);
        ctx.onSettled = () => {
          settledCount += 1;
        };
        return { nativeId: 'n1', sessionId: 'codex.src.n1' };
      },
      { cwd: root, kind: 'message', creation: true },
    ),
    /simulated sqlite write failure/,
  );
  assert.equal(settledCount, 1, 'onSettled must run even if reconcileOperation throws');
});

test(
  'openBrokerSocket recovers from corrupt metaFile while preserving socket permission checks',
  unix,
  async (t) => {
    const { root, state } = await createBrokerHarness(t);
    const paths = runtimeBrokerPaths(state);

    // Truncated / corrupt runtime-broker.json must return undefined so relaunch proceeds.
    await writeFile(paths.metaFile, '{"socketPath":', { mode: 0o600 });
    assert.equal(await openBrokerSocket(state), undefined);

    // Wrong socket permissions (0644 instead of 0600) must still fail closed for security.
    const badSockServer = createServer();
    await new Promise<void>((resolve) => badSockServer.listen(paths.socketPath, resolve));
    chmodSync(paths.socketPath, 0o644);
    await writeFile(paths.metaFile, JSON.stringify({ socketPath: paths.socketPath }), {
      mode: 0o600,
    });
    t.after(async () => {
      await new Promise<void>((resolve) => badSockServer.close(() => resolve()));
      await rm(paths.socketPath, { force: true });
    });
    await assert.rejects(openBrokerSocket(state), /权限异常/);
    await new Promise<void>((resolve) => badSockServer.close(() => resolve()));
    await rm(paths.socketPath, { force: true });

    // Missing socket after valid metaFile returns undefined and allows fresh launch.
    await writeFile(
      join(state, 'runtimes.json'),
      JSON.stringify([{ module: join(root, 'rt.mjs') }]),
    );
    await writeFile(
      join(root, 'rt.mjs'),
      makeSimpleRuntimeModule({ id: 'rt-ok', label: 'OK', root, versionTag: 'v1' }),
    );
    const launched = await openOrLaunchBrokerSocket(entry, {
      stateDir: state,
      env: { PATH: process.env.PATH, HOME: root, PIER_STATE_DIR: state },
    });
    launched.destroy();
  },
);

test(
  'dynamic expectedRuntimes + PierService.syncBindings apply runtime add/upgrade/remove on broker reload with zero daemon restart',
  unix,
  async (t) => {
    const { root, state, journal, events, providers, activeClients } = await createBrokerHarness(t);
    const alphaPath = join(root, 'alpha-rt.mjs');
    const betaPath = join(root, 'beta-rt.mjs');
    await writeFile(
      alphaPath,
      makeSimpleRuntimeModule({ id: 'alpha-rt', label: 'Alpha', root, versionTag: 'alpha-v1' }),
    );
    await writeFile(join(state, 'runtimes.json'), JSON.stringify([{ module: alphaPath }]));

    const env = { PATH: process.env.PATH, HOME: root, PIER_STATE_DIR: state };
    let service: PierService | undefined;
    const socket = await openOrLaunchBrokerSocket(entry, { stateDir: state, env });
    const client = new RuntimeBrokerClient(socket, {
      stateDir: state,
      env,
      journal: asJournalStorage(journal),
      events: asEventStorage(events),
      providers,
      servers: () => ({}),
      resolveExpectedRuntimes: () => resolveCurrentBrokerExpectedRuntimes(state, env),
      onBindingsChanged: (bindings) => service?.syncBindings(bindings),
      relaunch: () => openOrLaunchBrokerSocket(entry, { stateDir: state, env }),
    });
    activeClients.add(client);
    assert.equal(await client.attach(), true);

    service = new PierService(client.bindings, () => true);
    assert.deepEqual(
      service.runtimeSources().map((r) => r.id),
      ['alpha-rt'],
    );
    const createdV1 = await (
      await service.prepareCreate('alpha-rt', root, crypto.randomUUID(), 'hello v1')
    ).deliver();
    assert.match(createdV1.nativeId, /^alpha-v1-/);

    // Upgrade alpha-rt in place AND install a brand-new beta-rt without restarting daemon!
    await delay(20);
    await writeFile(
      alphaPath,
      makeSimpleRuntimeModule({
        id: 'alpha-rt',
        label: 'Alpha',
        root,
        versionTag: 'alpha-v2-upgraded',
      }),
    );
    await writeFile(
      betaPath,
      makeSimpleRuntimeModule({ id: 'beta-rt', label: 'Beta', root, versionTag: 'beta-v1' }),
    );
    await writeFile(
      join(state, 'runtimes.json'),
      JSON.stringify([{ module: alphaPath }, { module: betaPath }]),
    );

    const reloaded = await client.reload({ force: false });
    assert.equal(reloaded.reloaded, true);
    assert.equal(reloaded.status.pendingUpgrade, false);
    assert.equal(reloaded.status.reloadRecommended, false);

    // Newly added beta-rt must be immediately creatable (NOT blocked with 409 runtime_reload_required!)
    const sourcesAfterAdd = service.runtimeSources();
    assert.deepEqual(sourcesAfterAdd.map((r) => r.id).sort(), ['alpha-rt', 'beta-rt']);
    assert.equal(sourcesAfterAdd.find((r) => r.id === 'beta-rt')?.canCreate, true);

    const createdV2 = await (
      await service.prepareCreate('alpha-rt', root, crypto.randomUUID(), 'hello v2')
    ).deliver();
    assert.match(createdV2.nativeId, /^alpha-v2-upgraded-/);

    const createdBeta = await (
      await service.prepareCreate('beta-rt', root, crypto.randomUUID(), 'hello beta')
    ).deliver();
    assert.match(createdBeta.nativeId, /^beta-v1-/);

    // Remove beta-rt and reload: PierService cleanly drops beta-rt with zero stale pendingUpgrade loop.
    await writeFile(join(state, 'runtimes.json'), JSON.stringify([{ module: alphaPath }]));
    const reloadedAfterRemove = await client.reload({ force: false });
    assert.equal(reloadedAfterRemove.status.pendingUpgrade, false);
    assert.deepEqual(
      service.runtimeSources().map((r) => r.id),
      ['alpha-rt'],
    );
  },
);

test(
  'broken runtime extension in broker is isolated so healthy sibling runtimes still attach and create',
  unix,
  async (t) => {
    const { root, state, journal, events, providers, activeClients } = await createBrokerHarness(t);
    const brokenPath = join(root, 'broken-rt.mjs');
    const healthyPath = join(root, 'healthy-rt.mjs');
    await writeFile(
      brokenPath,
      makeSimpleRuntimeModule({
        id: 'broken-rt',
        label: 'Broken',
        root,
        versionTag: 'v1',
        throwOnCreateAdapter: true,
      }),
    );
    await writeFile(
      healthyPath,
      makeSimpleRuntimeModule({ id: 'healthy-rt', label: 'Healthy', root, versionTag: 'ok' }),
    );
    await writeFile(
      join(state, 'runtimes.json'),
      JSON.stringify([{ module: brokenPath }, { module: healthyPath }]),
    );

    const env = { PATH: process.env.PATH, HOME: root, PIER_STATE_DIR: state };
    const socket = await openOrLaunchBrokerSocket(entry, { stateDir: state, env });
    const client = new RuntimeBrokerClient(socket, {
      stateDir: state,
      env,
      journal: asJournalStorage(journal),
      events: asEventStorage(events),
      providers,
      servers: () => ({}),
      relaunch: () => openOrLaunchBrokerSocket(entry, { stateDir: state, env }),
    });
    activeClients.add(client);
    assert.equal(await client.attach(), true);

    const service = new PierService(client.bindings, () => true);
    assert.deepEqual(
      service.runtimeSources().map((r) => r.id),
      ['healthy-rt'],
    );
    const created = await (
      await service.prepareCreate('healthy-rt', root, crypto.randomUUID(), 'still works')
    ).deliver();
    assert.match(created.nativeId, /^ok-/);
  },
);

test('RuntimeBrokerClient triggers reconnect if peer closed between waitForReady and call dispatch', async (t) => {
  const descriptor: BrokerBinding = {
    source: 'src',
    label: 'Mock',
    mcpSources: [],
    adapter: { agent: 'codex' },
    methods: ['list', 'create'],
  };
  const makeSnapshot = (epoch: string): BrokerAttachment => ({
    epoch,
    brokerVersion: '0.16.0',
    bindings: [descriptor],
    bindingMutations: [],
    activeOperations: [],
    settledOperations: [],
    replayEvents: [],
    reloadRecommended: false,
    pendingUpgrade: false,
  });

  async function startFake(epoch: string) {
    const server = createServer();
    const sockets = new Set<Socket>();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    server.on('connection', (sock) => {
      sockets.add(sock);
      sock.on('close', () => sockets.delete(sock));
      new BrokerPeer(sock, async (msg: BrokerMessage) => {
        if (msg.method === 'broker.attach') return makeSnapshot(epoch);
        if (msg.method === 'broker.call') return { value: { nativeId: `${epoch}-created` } };
        return {};
      });
    });
    return { server, port, sockets };
  }

  const oldBroker = await startFake('epoch-old');
  const newBroker = await startFake('epoch-new');
  t.after(async () => {
    for (const s of [...oldBroker.sockets, ...newBroker.sockets]) s.destroy();
    await new Promise<void>((r) => oldBroker.server.close(() => r()));
    await new Promise<void>((r) => newBroker.server.close(() => r()));
  });

  const connect = async (port: number) => {
    const sock = createConnection(port, '127.0.0.1');
    await once(sock, 'connect');
    return sock;
  };

  let dropDuringProviderRead = false;
  const client = new RuntimeBrokerClient(await connect(oldBroker.port), {
    stateDir: '/tmp/pier-midcall-test',
    journal: {
      runtimeBindings: async () => ({ mcpAccess: [], sessionProviders: [] }),
      applyRuntimeBinding: async () => undefined,
      reconcileOperation: async () => undefined,
    } as unknown as ConstructorParameters<typeof RuntimeBrokerClient>[1]['journal'],
    events: { brokerCursor: async () => 0 } as unknown as ConstructorParameters<
      typeof RuntimeBrokerClient
    >[1]['events'],
    providers: {
      list: () => [],
      listAsync: async () => {
        if (dropDuringProviderRead) {
          dropDuringProviderRead = false;
          for (const s of oldBroker.sockets) s.destroy();
          await delay(20);
        }
        return [];
      },
    } as unknown as ConstructorParameters<typeof RuntimeBrokerClient>[1]['providers'],
    servers: () => ({}),
    hostVersion: '0.16.0',
    reconnectBaseDelayMs: 10,
    reconnectMaxDelayMs: 40,
    relaunch: () => connect(newBroker.port),
  });
  t.after(() => client.detachForShutdown().catch(() => undefined));

  assert.equal(await client.attach(), true);
  dropDuringProviderRead = true;
  const receipt = await client.bindings[0]!.adapter.create!('/tmp', 'hi', undefined, undefined, {
    requestId: 'req-pre-send-heal',
  });
  assert.equal(receipt.nativeId, 'epoch-new-created');
});

test('Web NewSession helpers: bounded runtime query retries, settings-conflict rotation, and delivery_unknown reconciliation', async () => {
  // 1. Runtime queries retry transient 5xx/network errors twice, never auth/4xx errors.
  assert.equal(shouldRetryRuntimeQuery(0, new Error('network drop')), true);
  assert.equal(
    shouldRetryRuntimeQuery(1, new PierClientError('runtime_unavailable', '503', 503)),
    true,
  );
  assert.equal(
    shouldRetryRuntimeQuery(2, new PierClientError('runtime_unavailable', '503', 503)),
    false,
  );
  assert.equal(shouldRetryRuntimeQuery(0, new PierClientError('unauthorized', '401', 401)), false);
  assert.equal(
    shouldRetryRuntimeQuery(0, new PierClientError('device_not_found', '404', 404)),
    false,
  );

  // 2. NewSession rotates requestId on settings conflict, keeps only delivery_unknown.
  assert.equal(
    shouldKeepNewSessionRequestId(
      new PierClientError('reply_settings_unavailable', 'managed', 409),
    ),
    false,
  );
  assert.equal(
    shouldKeepNewSessionRequestId(new PierClientError('delivery_unknown', 'unknown', 502)),
    true,
  );

  // 3. delivery_unknown operation probe handles completed / submitted / failed / 404 / unknown cleanly.
  const makeClient = (impl: () => Promise<unknown>) =>
    ({ operation: impl }) as unknown as PierClient;

  assert.deepEqual(
    await probeUnknownNewSessionCreation(
      makeClient(async () => ({
        state: 'completed',
        receipt: { nativeId: 'n1', sessionId: 'codex.src.n1' },
      })),
      'req-1',
    ),
    { status: 'completed', receipt: { nativeId: 'n1', sessionId: 'codex.src.n1' } },
  );
  assert.deepEqual(
    await probeUnknownNewSessionCreation(
      makeClient(async () => ({ state: 'submitted' })),
      'req-1',
    ),
    { status: 'submitted' },
  );
  assert.deepEqual(
    await probeUnknownNewSessionCreation(
      makeClient(async () => ({ state: 'failed' })),
      'req-1',
    ),
    { status: 'failed' },
  );
  assert.deepEqual(
    await probeUnknownNewSessionCreation(
      makeClient(async () => {
        throw new PierClientError('operation_not_found', 'not found', 404);
      }),
      'req-1',
    ),
    { status: 'failed' },
  );
  assert.deepEqual(
    await probeUnknownNewSessionCreation(
      makeClient(async () => ({ state: 'unknown' })),
      'req-1',
    ),
    { status: 'unknown' },
  );

  // 4. resolveUnknownNewSessionRetry transitions unknown -> verifiedUnknown=true instead of 502-looping.
  const unknownResolution = await resolveUnknownNewSessionRetry({
    client: makeClient(async () => ({ state: 'unknown' })),
    requestId: 'req-unknown',
    pendingKey: 'ai-pier.draft.new-session.test',
    homeDraftId: 'home-composer.test',
    ownership: { requestId: 'req-unknown' },
    photos: [],
    isEn: true,
  });
  assert.equal(unknownResolution.action, 'update-message');
  if (unknownResolution.action === 'update-message') {
    assert.equal(unknownResolution.verifiedUnknown, true);
  }
});
