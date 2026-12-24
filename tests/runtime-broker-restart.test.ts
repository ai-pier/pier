import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { isProcessAlive, readLiveDaemonPid } from '../apps/daemon/src/daemon-control.ts';
import { createNativeSession } from '../apps/daemon/src/create-session.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { connectRuntimeBroker } from '../apps/daemon/src/runtime-broker-client.ts';
import { createSqliteHubStorage } from '../apps/daemon/src/storage/sqlite.ts';
import { PierError, type Adapter } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { pierMcpServers } from '../packages/sdk/src/mcp-config.ts';
import {
  BrokerDetachedError,
  BrokerPeer,
  brokerRuntimeEnvDigest,
  runtimeBrokerProtocolVersion,
  type BrokerAttachment,
} from '../apps/daemon/src/runtime-broker-protocol.ts';
import { openLocalPier } from '../packages/sdk/src/local.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { registerBrokerStorageTests } from './fixtures/runtime-broker-storage.ts';

const run = promisify(execFile);
const entry = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/broker-runtime.ts', import.meta.url));
const unix = { skip: process.platform === 'win32', timeout: 60_000 };

async function until(probe: () => boolean | Promise<boolean>, label: string, timeout = 10_000) {
  const limit = Date.now() + timeout;
  while (!(await probe())) {
    if (Date.now() >= limit) assert.fail('Timed out waiting for ' + label);
    await delay(20);
  }
}

async function setup(t: TestContext, idleMs = 300_000) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pier-rb-')));
  const state = join(root, '运行时'.repeat(12));
  await mkdir(state, { mode: 0o700 });
  await writeFile(join(state, 'runtimes.json'), JSON.stringify([{ module: fixture }]));
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  server.close();
  await once(server, 'close');
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    PIER_STATE_DIR: state,
    PIER_PORT: String(address.port),
    PIER_PROJECTS: JSON.stringify([root]),
    PIER_LOG_LEVEL: 'info',
    PIER_RUNTIME_BROKER_IDLE_MS: String(idleMs),
  };
  const cli = async (...args: string[]) =>
    JSON.parse((await run(process.execPath, [entry, ...args], { env, timeout: 25_000 })).stdout);
  const pidFile = join(state, 'runtime-broker.pid');
  const metaFile = join(state, 'runtime-broker.json');
  t.after(async () => {
    try {
      const pid = readLiveDaemonPid(state);
      if (pid) {
        process.kill(pid, 'SIGTERM');
        await until(() => !isProcessAlive(pid), 'daemon cleanup');
      }
      if (existsSync(pidFile)) {
        const broker = Number(readFileSync(pidFile));
        if (isProcessAlive(broker)) {
          process.kill(broker, 'SIGTERM');
          await until(() => !isProcessAlive(broker), 'broker cleanup');
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  await cli('connect');
  const client = openLocalPier(env);
  const [{ id, title }] = (await client.list()).sessions;
  const native = Number(title);
  const { pid: broker, socketPath } = JSON.parse(readFileSync(metaFile, 'utf8'));
  assert.ok(Number.isSafeInteger(native) && native > 1 && isProcessAlive(native));
  assert.ok(Number.isSafeInteger(broker) && broker > 1 && isProcessAlive(broker));
  assert.equal(Number(readFileSync(pidFile)), broker);
  assert.ok(Buffer.byteLength(socketPath) <= 96);
  assert.equal(statSync(socketPath).mode & 0o777, 0o600);
  const cleaned = () => ![pidFile, metaFile, socketPath].some((path) => existsSync(path));
  const writes = (): { pid: number; method: string; requestId: string }[] =>
    existsSync(join(root, 'writes'))
      ? readFileSync(join(root, 'writes'), 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : [];
  async function restart(inGap?: () => void) {
    const old = readLiveDaemonPid(state)!;
    const log = join(state, 'daemon.log');
    const offset = statSync(log).size;
    const [replacement] = await Promise.all([
      cli('connect', '--restart'),
      (async () => {
        // Exclude CLI/handoff startup from the daemon's shutdown deadline.
        await until(
          () => readFileSync(log).subarray(offset).includes('pier.shutdown.start'),
          'SIGTERM',
        );
        const start = performance.now();
        await until(() => !isProcessAlive(old), 'old daemon exit', 3000);
        assert.ok(performance.now() - start < 3000);
        inGap?.();
      })(),
    ]);
    assert.notEqual(replacement.daemon.pid, old);
  }
  return {
    client,
    cli,
    state,
    root,
    env,
    id,
    native,
    broker,
    socketPath,
    cleaned,
    writes,
    restart,
  };
}

// Act as a short-lived daemon. Commit one real delta, then lose the UDS before
// acknowledging it. The next serve must resume after the committed sequence.
async function dropAck(state: string, socketPath: string, native: number, requestId: string) {
  const socket = createConnection(socketPath);
  const events = new EventStore(state);
  try {
    const peer = new BrokerPeer(socket, async (message) => {
      if (message.method !== 'broker.event' || message.event.type !== 'stream_update') return;
      const { epoch, seq, session, request, update } = message.event;
      if (update.type !== 'delta') return;
      events.applyBrokerStream(epoch, seq, session, request, update);
      socket.destroy();
    });
    const attachment = await peer.request<BrokerAttachment>({
      method: 'broker.attach',
      version: runtimeBrokerProtocolVersion,
      host: {
        mcpAccess: [],
        sessionProviders: [],
        providerProfiles: [],
        compatibleProviders: {
          'anthropic-messages': [],
          'openai-responses': [],
          'openai-chat': [],
        },
      },
    });
    assert.equal(attachment.activeOperations[0].requestId, requestId);
    await assert.rejects(
      peer.request({
        method: 'broker.call',
        call: {
          agent: 'broker-test',
          method: 'create',
          operationId: requestId,
          args: [],
        },
      }),
      { code: 'delivery_unknown' },
    );
    const before = events.brokerCursor(attachment.epoch);
    const closed = once(socket, 'close', { signal: AbortSignal.timeout(5000) });
    process.kill(native, 'SIGUSR2');
    await closed;
    assert.ok(events.brokerCursor(attachment.epoch) > before);
  } finally {
    socket.destroy();
    events.close();
  }
}

test(
  'stdio stream, approval and question stay with one native turn across serve restarts',
  unix,
  async (t) => {
    const { client, cli, state, id, native, broker, cleaned, writes, restart } = await setup(t);
    const requestId = crypto.randomUUID();
    const live = async () => (await client.readLive(id)).messages.map((m) => m.text);
    const sent = assert.rejects(client.send(id, 'Private prompt', requestId));
    await until(async () => (await live())[0] === 'before|', 'first native delta');
    await restart(() => process.kill(native, 'SIGUSR2'));
    await sent;
    const operation = await client.operation(requestId);
    assert.equal(operation.state, 'completed');
    assert.equal(operation.receipt?.turnId, requestId);
    assert.deepEqual(await live(), ['before|offline|']);
    const approvals = await client.approvals(id);
    assert.equal(approvals[0].key, 'approve');
    await writeFile(
      join(state, 'runtimes.json'),
      JSON.stringify([{ module: fixture, options: { revision: 2 } }]),
    );
    await restart();
    assert.equal(Number((await client.read(id)).session.title), native);
    assert.deepEqual(await client.approvals(id), approvals);
    await cli('disconnect', '--stop');
    const status = await cli('runtime', 'status');
    assert.equal(status.running, true);
    assert.equal(status.pid, broker);
    assert.equal(status.pendingApprovals, 1);
    assert.equal(status.pendingUpgrade, true);
    await assert.rejects(cli('runtime', 'stop'), { code: 1 });
    await cli('connect');
    await client.decide(id, 'approve', 'accept');
    await restart();
    const question = (await client.read(id)).pendingQuestions![0];
    assert.equal(question.turnId, requestId);
    await client.answerQuestion(
      id,
      { key: question.key, action: 'submit', answers: { name: ['Pier'] } },
      crypto.randomUUID(),
    );
    assert.equal((await client.read(id)).session.activity.state, 'idle');
    assert.deepEqual(await live(), ['before|offline|approved|done']);
    assert.deepEqual(
      writes().map(({ pid, method }) => [pid, method]),
      [
        [native, 'send'],
        [native, 'decideApproval'],
        [native, 'answerQuestion'],
      ],
    );
    assert.doesNotMatch(
      readFileSync(join(state, 'runtime-broker.log'), 'utf8'),
      /Private prompt|Private approval|offline\|/,
    );
    // U23: the busy replacement retry converges as soon as the turn drains, so
    // the stale broker is replaced without waiting for another daemon restart.
    let replacedPid = 0;
    await until(
      async () => {
        const status = await cli('runtime', 'status');
        if (status.running !== true || typeof status.pid !== 'number' || status.pid === broker) {
          return false;
        }
        replacedPid = status.pid;
        return true;
      },
      'automatic broker replacement after drain',
      20_000,
    );
    const freshStatus = await cli('runtime', 'status');
    assert.equal(freshStatus.pid, replacedPid);
    assert.equal(freshStatus.reloadRecommended, false);
    assert.equal(freshStatus.pendingUpgrade, false);
    // A further daemon restart must attach to the current broker without churn.
    await restart();
    assert.equal((await cli('runtime', 'status')).pid, replacedPid);
    await cli('disconnect', '--stop');
    assert.ok((await cli('runtime', 'stop')).stopped);
    await until(cleaned, 'safe stop cleanup');
    assert.ok(!isProcessAlive(native));
  },
);

test(
  'new serve protects active operations and reconciles offline create and fork security',
  unix,
  async (t) => {
    const { client, cli, state, root, id, native, writes, restart, cleaned, socketPath } =
      await setup(t);
    const provider = await client.upsertProvider({
      id: 'broker-local',
      label: 'Local fixture',
      wireApi: 'openai-chat',
      baseUrl: 'http://127.0.0.1:12345',
      apiKey: 'local-fixture-secret',
    });
    const options = {
      settings: { provider: provider.id },
      maxPermissionMode: 'read-only',
      pierMcp: 'read',
      visibility: 'hidden',
      ephemeral: true,
      delegatedOwnerId: 'delegate',
    } as const;
    for (const method of ['create', 'fork'] as const) {
      const requestId = crypto.randomUUID();
      const interrupted = assert.rejects(
        method === 'create'
          ? client.create('broker-test', root, 'Create', requestId, options)
          : client.fork(id, requestId, { ...options, text: 'Fork' }),
      );
      await until(() => writes().some((w) => w.requestId === requestId), 'native ' + method);
      await restart();
      await interrupted;
      assert.equal((await client.operation(requestId)).state, 'submitted');
      if (method === 'create') {
        await cli('disconnect', '--stop');
        await dropAck(state, socketPath, native, requestId);
        await cli('connect');
      } else {
        process.kill(native, 'SIGUSR2');
      }
      await until(async () => (await client.operation(requestId)).state === 'completed', 'receipt');
      const { receipt } = await client.operation(requestId);
      assert.ok(receipt?.sessionId);
      assert.equal(receipt.turnId, requestId);
      assert.deepEqual(
        (await client.readLive(receipt.sessionId)).messages.map((m) => m.text),
        ['accepted'],
      );
      const { session, replySelection } = await client.read(receipt.sessionId);
      assert.equal(session.maxPermissionMode, options.maxPermissionMode);
      assert.equal(replySelection?.permissionMode, options.maxPermissionMode);
      assert.equal(session.visibility, options.visibility);
      assert.equal(session.ephemeral, true);
      assert.equal(session.pierMcp, options.pierMcp);
      assert.equal(session.provider, provider.id);
      const db = new DatabaseSync(join(state, 'pier.sqlite'), { readOnly: true });
      try {
        assert.equal(
          db
            .prepare('SELECT delegated_owner_id FROM session_isolation WHERE session_id=?')
            .get(session.id)?.delegated_owner_id,
          'delegate',
        );
        assert.equal(
          db
            .prepare('SELECT access FROM session_mcp WHERE source=? AND native_id=?')
            .get('broker-test:' + root, receipt.nativeId)?.access,
          'read',
        );
        assert.equal(
          db.prepare('SELECT value FROM settings WHERE key=?').get('op-meta:' + requestId),
          undefined,
        );
        assert.equal(
          db
            .prepare('SELECT provider_id FROM session_providers WHERE source=? AND native_id=?')
            .get('broker-test:' + root, receipt.nativeId)?.provider_id,
          provider.id,
        );
      } finally {
        db.close();
      }
      assert.deepEqual(
        writes().filter((w) => w.requestId === requestId),
        [{ pid: native, method, requestId }],
      );
    }
    assert.doesNotMatch(
      readFileSync(join(state, 'runtime-broker.log'), 'utf8'),
      /local-fixture-secret/,
    );
    assert.ok((await cli('disconnect', '--stop', '--stop-runtimes')).runtimesStopped);
    await until(cleaned, 'explicit disconnect cleanup');
  },
);

test(
  'restricted MCP cannot gain workspace access when the host detaches before remember',
  unix,
  async (t) => {
    const { state, root, cli, env, native, writes, client } = await setup(t);
    await cli('disconnect', '--stop');
    const storage = createSqliteHubStorage({ stateDir: state });
    await storage.init();
    const { journal, events } = storage;
    const providers = new ProviderStore(state, env);
    const broker = await connectRuntimeBroker(entry, {
      stateDir: state,
      env,
      journal,
      events,
      providers,
      servers: (access) => pierMcpServers({ access }),
    });
    const requestId = crypto.randomUUID();
    try {
      const service = new PierService(broker.bindings, (session) => session.cwd === root);
      const pending = assert.rejects(
        createNativeSession(service, journal, events, {
          agent: 'broker-test',
          cwd: root,
          text: 'Restricted',
          requestId,
          restrictedPluginId: 'test',
          settings: { permissionMode: 'read-only' },
          pierMcp: 'read-write',
        }),
        { code: 'delivery_unknown' },
      );
      await until(() => writes().length === 1, 'restricted native launch');
      await broker.detachForShutdown();
      await pending;
      assert.equal((await journal.operation(requestId)).state, 'submitted');
    } finally {
      await broker.detachForShutdown();
      await providers.close();
      await storage.close();
    }
    process.kill(native, 'SIGUSR2');
    await cli('connect');
    const receipt = (await client.operation(requestId)).receipt;
    assert.ok(receipt?.sessionId);
    assert.equal((await client.read(receipt.sessionId)).session.pierMcp, 'read');
    // Cold list() must also resolve per-session restricted MCP credentials via { nativeId }.
    await writeFile(join(root, 'check-list-mcp'), receipt.nativeId);
    const listed = await client.list();
    assert.ok(listed.sessions.some((s) => s.id === receipt.sessionId));
    await rm(join(root, 'check-list-mcp'), { force: true });
    const db = new DatabaseSync(join(state, 'pier.sqlite'), { readOnly: true });
    try {
      const row = db
        .prepare('SELECT value FROM settings WHERE key=?')
        .get('mcp-session:' + requestId);
      assert.equal(JSON.parse(String(row?.value)).sessionId, receipt.sessionId);
      assert.equal(
        db.prepare('SELECT 1 FROM session_mcp WHERE native_id=?').get(receipt.nativeId),
        undefined,
      );
    } finally {
      db.close();
    }
  },
);

for (const target of ['native', 'broker'] as const) {
  test('losing the ' + target + ' process records unknown without resending', unix, async (t) => {
    const { client, cli, id, native, broker, writes, restart, cleaned } = await setup(t, 500);
    const requestId = crypto.randomUUID();
    const sent = assert.rejects(client.send(id, 'Crash', requestId));
    await until(() => writes().length === 1, 'native write');
    process.kill(target === 'broker' ? broker : native, 'SIGKILL');
    await sent;
    if (target === 'broker') await restart();
    else assert.equal((await client.read(id)).session.activity.state, 'interrupted');
    assert.equal((await client.operation(requestId)).state, 'unknown');
    await assert.rejects(client.send(id, 'Crash', requestId), { code: 'delivery_unknown' });
    assert.deepEqual(writes(), [{ pid: native, method: 'send', requestId }]);
    if (target === 'native') {
      await cli('disconnect', '--stop');
      await until(cleaned, 'automatic idle exit');
    } else {
      const pending = assert.rejects(client.send(id, 'Active', crypto.randomUUID()));
      await until(() => writes().length === 2, 'new prompt');
      assert.ok((await cli('runtime', 'stop', '--force')).stopped);
      await pending;
      await until(cleaned, 'forced stop cleanup');
    }
  });
}

registerBrokerStorageTests();

test(
  'broker guards offline durable events, uncertain list status, and runtime env drift',
  unix,
  async (t) => {
    const { client, cli, root, env, id, native, broker, cleaned } = await setup(t, 250);
    // 1. Offline durable completion prevents idle auto-exit even when activeSessions and pending ops are 0.
    const req1 = crypto.randomUUID();
    const sent = client.send(id, 'Offline finish', req1);
    await until(async () => (await client.readLive(id)).messages[0]?.text === 'before|', 'delta');
    process.kill(native, 'SIGUSR2');
    await sent;
    await cli('disconnect', '--stop');
    // Finish the already-acknowledged turn while disconnected so activeSessions drops to 0.
    process.kill(native, 'SIGUSR1');
    await delay(700);
    const offlineStatus = await cli('runtime', 'status');
    assert.equal(offlineStatus.running, true);
    assert.equal(offlineStatus.pid, broker);
    assert.equal(offlineStatus.activeSessions, 0);
    assert.equal(offlineStatus.activeOperations, 0);
    assert.equal(offlineStatus.unsettledReceipts, 0);
    assert.ok(offlineStatus.unackedDurableEvents > 0);
    await assert.rejects(cli('runtime', 'stop'), { code: 1 });
    await cli('connect');
    assert.equal((await cli('runtime', 'status')).unackedDurableEvents, 0);
    assert.deepEqual(
      (await client.readLive(id)).messages.map((m) => m.text),
      ['before|offline|offline-done'],
    );

    // 2. When a touched runtime fails list(), status reports unknownRuntimes and non-force stop refuses.
    const failFlag = join(root, 'fail-list');
    await writeFile(failFlag, '1');
    const uncertain = await cli('runtime', 'status');
    assert.equal(uncertain.unknownRuntimes, 1);
    await assert.rejects(cli('runtime', 'stop'), { code: 1 });
    await rm(failFlag, { force: true });

    // 3. Changing CODEX_HOME on connect --restart marks pendingUpgrade while busy without
    //    blocking new session creation, and reloads once idle.
    const req2 = crypto.randomUUID();
    const activeTurn = client.send(id, 'Keep busy', req2);
    await until(
      async () => (await client.readLive(id)).messages.some((m) => m.text === 'before|'),
      'busy stream',
    );
    process.kill(native, 'SIGUSR2');
    await activeTurn;
    await until(async () => (await client.approvals(id)).length === 1, 'busy approval');
    const envB = { ...env, CODEX_HOME: join(root, 'codex-b') };
    const cliB = async (...args: string[]) =>
      JSON.parse(
        (await run(process.execPath, [entry, ...args], { env: envB, timeout: 25_000 })).stdout,
      );
    await cliB('connect', '--restart');
    const busyStatus = await cliB('runtime', 'status');
    assert.equal(busyStatus.pid, broker);
    assert.equal(busyStatus.pendingUpgrade, true);
    const nonBlockingReq = crypto.randomUUID();
    const nonBlockingCreate = client.create(
      'broker-test',
      root,
      'Create succeeds despite pending env drift',
      nonBlockingReq,
      { pierMcp: 'read' },
    );
    const writesFile = join(root, 'writes');
    await until(
      () => existsSync(writesFile) && readFileSync(writesFile, 'utf8').includes(nonBlockingReq),
      'non-blocking create write',
    );
    process.kill(native, 'SIGUSR2');
    const nonBlockingReceipt = await nonBlockingCreate;
    assert.ok(nonBlockingReceipt.sessionId);
    const [approval2] = await client.approvals(id);
    await client.decide(id, approval2.key, 'accept');
    const [question2] = (await client.read(id)).pendingQuestions!;
    await client.answerQuestion(
      id,
      { key: question2.key, action: 'submit', answers: { name: ['Pier'] } },
      crypto.randomUUID(),
    );
    await until(async () => (await client.read(id)).session.activity.state === 'idle', 'idle2');
    await cliB('connect', '--restart');
    assert.notEqual((await cliB('runtime', 'status')).pid, broker);
    assert.ok((await cliB('disconnect', '--stop', '--stop-runtimes')).runtimesStopped);
    await until(cleaned, 'final cleanup');
  },
);

test('BrokerPeer preserves U+2028/U+2029 without breaking framing and BrokerDetachedError exposes delivery_unknown', async (t) => {
  const err = new BrokerDetachedError();
  assert.equal(err.code, 'delivery_unknown');
  assert.ok(err instanceof BrokerDetachedError);
  assert.ok(err instanceof PierError);

  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  let serverPeer: BrokerPeer | undefined;
  server.on('connection', (sock) => {
    serverPeer = new BrokerPeer(sock, async (msg) => {
      if (msg.method === 'broker.call') return { value: msg.call.args[0] };
      return { ok: true };
    });
  });
  const clientSock = createConnection({ host: '127.0.0.1', port: addr.port });
  await once(clientSock, 'connect');
  const clientPeer = new BrokerPeer(clientSock, async () => ({}));
  t.after(() => {
    clientPeer.disconnect();
    serverPeer?.disconnect();
    server.close();
  });

  const payload = 'line1\u2028line2\u2029line3\nline4';
  const echoed = await clientPeer.request<{ value: string }>({
    method: 'broker.call',
    call: { agent: 'test', method: 'send', args: [payload] },
  });
  assert.equal(echoed.value, payload);
  // Shared connection must stay intact for subsequent requests.
  const followup = await clientPeer.request<{ value: string }>({
    method: 'broker.call',
    call: { agent: 'test', method: 'send', args: ['after-separators'] },
  });
  assert.equal(followup.value, 'after-separators');
});

test(
  'slow or failing runtime observe() does not block daemon startup and in-process writes >500ms settle on close',
  unix,
  async (t) => {
    // 1. Slow/hanging observe() in one broker runtime must not block broker.attach / pier connect.
    const root = await realpath(await mkdtemp(join(tmpdir(), 'pier-rb-obs-')));
    const state = join(root, 'state');
    await mkdir(state, { mode: 0o700 });
    const slowMod = join(root, 'slow-observe.mjs');
    await writeFile(
      slowMod,
      `export default {
  protocolVersion: 1,
  hosting: 'broker',
  id: 'slow-obs',
  label: 'Slow Observe',
  create() {
    return {
      source: ${JSON.stringify(root)},
      adapter: {
        agent: 'slow-obs',
        observe() { return new Promise(() => {}); },
        async list() { return []; },
        async lookup() { throw new Error('missing'); },
        async read() { throw new Error('missing'); },
        async send() { throw new Error('missing'); },
      },
    };
  },
};`,
    );
    await writeFile(
      join(state, 'runtimes.json'),
      JSON.stringify([{ module: slowMod }, { module: fixture }]),
    );
    const srv = createServer().listen(0, '127.0.0.1');
    await once(srv, 'listening');
    const port = (srv.address() as { port: number }).port;
    srv.close();
    await once(srv, 'close');
    const env = {
      PATH: process.env.PATH,
      HOME: root,
      PIER_STATE_DIR: state,
      PIER_PORT: String(port),
      PIER_PROJECTS: JSON.stringify([root]),
    };
    const pidFile = join(state, 'runtime-broker.pid');
    t.after(async () => {
      try {
        const pid = readLiveDaemonPid(state);
        if (pid) process.kill(pid, 'SIGTERM');
        if (existsSync(pidFile)) {
          const b = Number(readFileSync(pidFile));
          if (isProcessAlive(b)) process.kill(b, 'SIGTERM');
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
    const t0 = performance.now();
    await run(process.execPath, [entry, 'connect'], { env, timeout: 10_000 });
    assert.ok(performance.now() - t0 < 10_000, 'daemon must not block on slow observe()');
    const client = openLocalPier(env);
    assert.ok((await client.list()).sessions.some((s) => s.agent === 'broker-test'));
    await run(process.execPath, [entry, 'disconnect', '--stop', '--stop-runtimes'], {
      env,
      timeout: 15_000,
    });

    // 2. An in-process write taking >500ms must settle its journal receipt and isolation on close().
    const inProcDir = await mkdtemp(join(tmpdir(), 'pier-inproc-close-'));
    t.after(() => rm(inProcDir, { recursive: true, force: true }));
    const createdNativeId = crypto.randomUUID();
    const inProcAdapter: Adapter = {
      agent: 'agy-app',
      list: async () => [],
      lookup: async () => ({
        nativeId: createdNativeId,
        cwd: inProcDir,
        title: 'Slow in-process',
        updatedAt: new Date().toISOString(),
      }),
      read: async () => ({
        session: {
          nativeId: createdNativeId,
          cwd: inProcDir,
          title: 'Slow in-process',
          updatedAt: new Date().toISOString(),
        },
        access: { mode: 'reply' },
        messages: [],
      }),
      send: async (id) => ({ nativeId: id }),
      create: async () => {
        await delay(800);
        return { nativeId: createdNativeId };
      },
    };
    const journal = new SendJournal(inProcDir);
    const app = buildServer({
      service: new PierService([{ adapter: inProcAdapter, source: inProcDir }], () => true),
      journal,
    });
    const base = await app.listen({ host: '127.0.0.1', port: 0 });
    const reqId = crypto.randomUUID();
    const sdk = new PierClient({ baseUrl: base, token: journal.token });
    const createReq = sdk.create('agy-app', inProcDir, 'slow create', reqId, {
      visibility: 'hidden',
    });
    await delay(150);
    const closing = app.close();
    const receipt = await createReq;
    assert.ok(receipt.sessionId);
    await closing;
    const verifyJournal = new SendJournal(inProcDir);
    try {
      assert.equal(verifyJournal.operation(reqId).state, 'completed');
      assert.equal(verifyJournal.sessionIsolation(receipt.sessionId)?.visibility, 'hidden');
    } finally {
      verifyJournal.close();
    }
  },
);

test(
  'in-place hosting upgrade, dynamic ACP capability recovery, and detached plugin sessionCreated replay',
  unix,
  async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'pier-rb-upg-')));
    const state = join(root, 'state');
    await mkdir(state, { mode: 0o700 });
    const upgradeMod = join(root, 'upgradable-runtime.mjs');
    const onlineFlag = join(root, 'acp-online');
    const writeRuntime = async (hosting: 'broker' | undefined) => {
      await writeFile(
        upgradeMod,
        `import { existsSync } from 'node:fs';
const onlineFlag = ${JSON.stringify(onlineFlag)};
const root = ${JSON.stringify(root)};
let online = existsSync(onlineFlag);
export default {
  protocolVersion: 1,
  ${hosting ? "hosting: 'broker'," : ''}
  id: 'dyn-acp',
  label: 'Dynamic ACP',
  create() {
    return {
      source: root,
      adapter: {
        agent: 'dyn-acp',
        get supportsImageInput() { return online; },
        get supportsPierMcp() { return online; },
        async list() {
          online = existsSync(onlineFlag);
          return [{ nativeId: 'dyn-1', cwd: root, title: 'Dynamic', updatedAt: new Date().toISOString(), activity: { state: 'idle' } }];
        },
        async lookup(id) {
          return { nativeId: id, cwd: root, title: 'Dynamic', updatedAt: new Date().toISOString(), activity: { state: 'idle' } };
        },
        async read(id) {
          return {
            session: { nativeId: id, cwd: root, title: 'Dynamic', updatedAt: new Date().toISOString(), activity: { state: 'idle' } },
            access: { mode: 'reply' },
            messages: [],
          };
        },
        async send(id) { return { nativeId: id }; },
        async create() { return { nativeId: 'dyn-created' }; },
      },
    };
  },
};`,
      );
    };
    // 1. Start with broker-test (broker) + dyn-acp (in-process)
    await writeRuntime(undefined);
    await writeFile(
      join(state, 'runtimes.json'),
      JSON.stringify([{ module: fixture }, { module: upgradeMod }]),
    );
    const srv = createServer().listen(0, '127.0.0.1');
    await once(srv, 'listening');
    const port = (srv.address() as { port: number }).port;
    srv.close();
    await once(srv, 'close');
    const env = {
      PATH: process.env.PATH,
      HOME: root,
      PIER_STATE_DIR: state,
      PIER_PORT: String(port),
      PIER_PROJECTS: JSON.stringify([root]),
    };
    const pidFile = join(state, 'runtime-broker.pid');
    t.after(async () => {
      try {
        const pid = readLiveDaemonPid(state);
        if (pid) process.kill(pid, 'SIGTERM');
        if (existsSync(pidFile)) {
          const b = Number(readFileSync(pidFile));
          if (isProcessAlive(b)) process.kill(b, 'SIGTERM');
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
    const cli = async (...args: string[]) =>
      JSON.parse((await run(process.execPath, [entry, ...args], { env, timeout: 25_000 })).stdout);
    await cli('connect');
    const client = openLocalPier(env);
    assert.ok((await client.list()).sessions.some((s) => s.agent === 'dyn-acp'));

    // 2. Upgrade dyn-acp in-place from in-process to broker hosting and restart: must NOT vanish!
    await delay(25);
    await writeRuntime('broker');
    await cli('connect', '--restart');
    const status = await cli('runtime', 'status');
    assert.ok(status.agents.includes('dyn-acp'), 'upgraded runtime must be hosted in broker');
    assert.ok((await client.list()).sessions.some((s) => s.agent === 'dyn-acp'));

    // 3. dyn-acp starts offline (supportsImageInput=false, supportsPierMcp=false), then comes online on list():
    const samplePng = {
      mediaType: 'image/png' as const,
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    };
    const beforeCaps = await client.creationCapabilities('dyn-acp');
    assert.equal(beforeCaps.pierMcp, false);
    await assert.rejects(
      client.create('dyn-acp', root, 'img before', crypto.randomUUID(), { images: [samplePng] }),
      { code: 'image_input_unavailable' },
    );
    await writeFile(onlineFlag, '1');
    await client.refreshCatalog();
    const afterCaps = await client.creationCapabilities('dyn-acp');
    assert.equal(afterCaps.pierMcp, true);
    const createdWithImg = await client.create('dyn-acp', root, 'img after', crypto.randomUUID(), {
      images: [samplePng],
      pierMcp: 'read',
    });
    assert.equal(createdWithImg.nativeId, 'dyn-created');
    await cli('disconnect', '--stop', '--stop-runtimes');

    // 4. Detached broker creation replays plugin onSessionCreated on fresh server onReady once.
    const pluginDir = await mkdtemp(join(tmpdir(), 'pier-plugin-replay-'));
    t.after(() => rm(pluginDir, { recursive: true, force: true }));
    const journal1 = new SendJournal(pluginDir);
    const reqId = crypto.randomUUID();
    const createdSessionId = 'dyn-acp.src.created-1';
    await assert.rejects(
      journal1.dispatch(
        'dyn-acp.src.' + reqId,
        'dispatch child',
        reqId,
        async () => {
          journal1.savePendingOperationSecurity(reqId, {
            sessionCreated: {
              agent: 'dyn-acp',
              cwd: pluginDir,
              requestId: reqId,
              pierMcp: 'read-write',
              pluginData: { matterId: 'matter-42', role: 'worker' },
            },
          });
          throw new BrokerDetachedError();
        },
        { cwd: pluginDir, kind: 'message', creation: true, pierMcp: 'read-write' },
      ),
      { code: 'delivery_unknown' },
    );
    journal1.reconcileOperation(reqId, {
      state: 'completed',
      receipt: { nativeId: 'created-1', sessionId: createdSessionId },
    });
    journal1.close();

    const received: unknown[] = [];
    const journal2 = new SendJournal(pluginDir);
    const app = buildServer({
      service: new PierService([], () => true),
      journal: journal2,
      plugins: [
        {
          protocolVersion: 1,
          id: 'test-matters',
          name: 'Test Matters',
          version: '1.0.0',
          server(host) {
            host.onSessionCreated(async (info) => {
              received.push(info);
            });
          },
        },
      ],
    });
    await app.ready();
    await app.close();
    assert.deepEqual(received, [
      {
        sessionId: createdSessionId,
        agent: 'dyn-acp',
        cwd: pluginDir,
        requestId: reqId,
        pierMcp: 'read-write',
        pluginData: { matterId: 'matter-42', role: 'worker' },
      },
    ]);
    const journal3 = new SendJournal(pluginDir);
    try {
      assert.deepEqual(journal3.listPendingSessionCreated(), []);
    } finally {
      journal3.close();
    }

    // 5. Gateway env digest detects ANTHROPIC_BASE_URL drift while ignoring daemon-only PIER_PORT.
    assert.notEqual(
      brokerRuntimeEnvDigest({ ANTHROPIC_BASE_URL: 'https://gw-a.example', PIER_PORT: '1' }),
      brokerRuntimeEnvDigest({ ANTHROPIC_BASE_URL: 'https://gw-b.example', PIER_PORT: '1' }),
    );
    assert.equal(
      brokerRuntimeEnvDigest({ ANTHROPIC_BASE_URL: 'https://gw-a.example', PIER_PORT: '1' }),
      brokerRuntimeEnvDigest({ ANTHROPIC_BASE_URL: 'https://gw-a.example', PIER_PORT: '2' }),
    );

    // 6. Custom JournalStorage without optional pending-created hooks starts cleanly,
    //    and concurrent detached completions both trigger plugin onSessionCreated without loss.
    const customDir = await mkdtemp(join(tmpdir(), 'pier-custom-journal-'));
    t.after(() => rm(customDir, { recursive: true, force: true }));
    const rawJournal = new SendJournal(customDir);
    const wrappedStorage = createSqliteHubStorage({ stateDir: customDir });
    await wrappedStorage.init();
    const minimalJournal = Object.assign(Object.create(wrappedStorage.journal), {
      listPendingSessionCreated: undefined,
      clearPendingSessionCreated: undefined,
    });
    const minimalApp = buildServer({
      service: new PierService([], () => true),
      journal: minimalJournal,
    });
    await minimalApp.ready();
    await minimalApp.close();
    rawJournal.close();

    const concDir = await mkdtemp(join(tmpdir(), 'pier-conc-created-'));
    t.after(() => rm(concDir, { recursive: true, force: true }));
    const concJournal = new SendJournal(concDir);
    const r1 = crypto.randomUUID();
    const r2 = crypto.randomUUID();
    for (const [req, label] of [
      [r1, 'one'],
      [r2, 'two'],
    ] as const) {
      await assert.rejects(
        concJournal.dispatch(
          'dyn-acp.src.' + req,
          label,
          req,
          async () => {
            concJournal.savePendingOperationSecurity(req, {
              sessionCreated: {
                agent: 'dyn-acp',
                cwd: concDir,
                requestId: req,
                pluginData: { tag: label },
              },
            });
            throw new BrokerDetachedError();
          },
          { cwd: concDir, kind: 'message', creation: true },
        ),
        { code: 'delivery_unknown' },
      );
    }
    const seenTags: string[] = [];
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((res) => {
      releaseFirst = res;
    });
    let unblockFirst!: () => void;
    const holdFirst = new Promise<void>((res) => {
      unblockFirst = res;
    });
    const concApp = buildServer({
      service: new PierService([], () => true),
      journal: concJournal,
      plugins: [
        {
          protocolVersion: 1,
          id: 'conc-plugin',
          name: 'Conc Plugin',
          server(host) {
            host.onSessionCreated(async (info) => {
              const tag = String(info.pluginData?.tag ?? '');
              seenTags.push(tag);
              if (tag === 'one') {
                releaseFirst();
                await holdFirst;
              }
            });
          },
        },
      ],
    });
    await concApp.ready();
    // Settle first, wait until listener is mid-flight, then settle second before first finishes.
    concJournal.reconcileOperation(
      r1,
      { state: 'completed', receipt: { nativeId: 'n1', sessionId: 'dyn-acp.src.n1' } },
      { notifyPendingCreated: true },
    );
    await firstEntered;
    concJournal.reconcileOperation(
      r2,
      { state: 'completed', receipt: { nativeId: 'n2', sessionId: 'dyn-acp.src.n2' } },
      { notifyPendingCreated: true },
    );
    unblockFirst();
    await until(() => seenTags.length === 2, 'both concurrent sessionCreated callbacks');
    assert.deepEqual(seenTags, ['one', 'two']);
    await concApp.close();
  },
);

test(
  'bounded single-scan reload, fork reload guard, class-based observe binding, and detached operation reconciliation',
  unix,
  async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'pier-broker-guard-')));
    const state = join(root, 'state');
    await mkdir(state, { recursive: true, mode: 0o700 });
    const observedFile = join(root, 'observed.txt');
    const listLogFile = join(root, 'list-pids.log');
    const busyFlag = join(root, 'busy.flag');
    const delayFlag = join(root, 'delay.flag');
    const guardMod = join(root, 'guard-runtime.mjs');
    await writeFile(
      guardMod,
      `import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
const root = ${JSON.stringify(root)};
const observedFile = ${JSON.stringify(observedFile)};
const listLogFile = ${JSON.stringify(listLogFile)};
const busyFlag = ${JSON.stringify(busyFlag)};
const delayFlag = ${JSON.stringify(delayFlag)};
class GuardAdapter {
  agent = 'guard-rt';
  constructor() {
    this.marker = 'class-bound-ok';
  }
  async observe() {
    if (this?.marker !== 'class-bound-ok') throw new Error('lost this binding');
    writeFileSync(observedFile, this.marker + ':' + process.pid);
    return () => {};
  }
  session(id = 's1') {
    return {
      nativeId: id,
      cwd: root,
      title: 'Guard',
      updatedAt: new Date().toISOString(),
      activity: { state: existsSync(busyFlag) ? 'running' : 'idle' },
    };
  }
  async list() {
    appendFileSync(listLogFile, process.pid + '\\n');
    if (existsSync(delayFlag)) await delay(15000);
    return [this.session()];
  }
  async lookup(id) { return this.session(id); }
  async read(id) { return { session: this.session(id), access: { mode: 'reply' }, messages: [] }; }
  async send(id) { return { nativeId: id }; }
  async create() { return { nativeId: 'created-1' }; }
  async fork(id) { return { nativeId: id + '-fork' }; }
}
export default {
  protocolVersion: 1,
  id: 'guard-rt',
  label: 'Guard Runtime',
  hosting: 'broker',
  create() {
    return {
      source: root,
      adapter: new GuardAdapter(),
    };
  },
};`,
    );
    await writeFile(join(state, 'runtimes.json'), JSON.stringify([{ module: guardMod }]));
    const srv = createServer().listen(0, '127.0.0.1');
    await once(srv, 'listening');
    const port = (srv.address() as { port: number }).port;
    srv.close();
    await once(srv, 'close');
    const baseEnv = {
      PATH: process.env.PATH,
      HOME: root,
      PIER_STATE_DIR: state,
      PIER_PORT: String(port),
      PIER_PROJECTS: JSON.stringify([root]),
    };
    const pidFile = join(state, 'runtime-broker.pid');
    t.after(async () => {
      try {
        const pid = readLiveDaemonPid(state);
        if (pid) process.kill(pid, 'SIGTERM');
        if (existsSync(pidFile)) {
          const b = Number(readFileSync(pidFile));
          if (isProcessAlive(b)) process.kill(b, 'SIGTERM');
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
    const cli = async (extraEnv: Record<string, string>, ...args: string[]) =>
      JSON.parse(
        (
          await run(process.execPath, [entry, ...args], {
            env: { ...baseEnv, ...extraEnv },
            timeout: 25_000,
          })
        ).stdout,
      );

    // 1. Class-based observe() preserves `this` binding inside broker.
    await cli({}, 'connect');
    await until(() => existsSync(observedFile), 'class-based observe() marker');
    const pid1 = Number(readFileSync(pidFile, 'utf8'));
    assert.equal(readFileSync(observedFile, 'utf8'), 'class-bound-ok:' + pid1);

    // 2. Idle config/env reload scans list() on the old broker at most once (untouched skips scan).
    await writeFile(listLogFile, '');
    await cli({ ANTHROPIC_BASE_URL: 'https://gw-1.example' }, 'connect', '--restart');
    const pid2 = Number(readFileSync(pidFile, 'utf8'));
    assert.notEqual(pid2, pid1, 'idle broker should reload on env drift');
    const oldPidScans = readFileSync(listLogFile, 'utf8')
      .trim()
      .split('\n')
      .filter((line) => Number(line) === pid1).length;
    assert.ok(oldPidScans <= 1, 'idle startup reload must scan old broker list() at most once');

    // 3. Busy broker (driven by a real Pier write) stays alive on env drift with pendingUpgrade=true
    //    and keeps BOTH create and fork unblocked for healthy registered runtimes.
    const client = openLocalPier(baseEnv);
    const guardSession = (await client.list()).sessions.find((s) => s.agent === 'guard-rt');
    assert.ok(guardSession);
    await writeFile(busyFlag, '1');
    await client.send(guardSession.id, 'Keep guard runtime busy', crypto.randomUUID());
    await cli({ ANTHROPIC_BASE_URL: 'https://gw-2.example' }, 'connect', '--restart');
    assert.equal(Number(readFileSync(pidFile, 'utf8')), pid2);
    assert.equal(
      (await cli({ ANTHROPIC_BASE_URL: 'https://gw-2.example' }, 'runtime', 'status'))
        .pendingUpgrade,
      true,
    );
    const createdDuringDrift = await client.create(
      'guard-rt',
      root,
      'Create while drifted',
      crypto.randomUUID(),
    );
    assert.ok(createdDuringDrift.sessionId);
    const forkedDuringDrift = await client.fork(guardSession.id, crypto.randomUUID(), {
      text: 'Fork while drifted',
    });
    assert.ok(forkedDuringDrift.sessionId);

    // 4. Slow list() (>5s) on a touched runtime does NOT block startup reload indefinitely; bounded by probe timeout.
    await rm(busyFlag, { force: true });
    await writeFile(delayFlag, '1');
    const started = Date.now();
    await cli({ ANTHROPIC_BASE_URL: 'https://gw-3.example' }, 'connect', '--restart');
    const elapsed = Date.now() - started;
    assert.equal(Number(readFileSync(pidFile, 'utf8')), pid2);
    assert.ok(elapsed < 12_000, `slow list() restart should stay bounded, took ${elapsed}ms`);
    await rm(delayFlag, { force: true });
    await cli({}, 'disconnect', '--stop', '--stop-runtimes');

    // 5. Detached human message reconciliation emits onHumanSendLifecycle (including pre-ready
    //    buffer) with delivery mode, while non-human messages and approvals do not.
    const recDir = await mkdtemp(join(tmpdir(), 'pier-reconcile-human-'));
    t.after(() => rm(recDir, { recursive: true, force: true }));
    const recJournal = new SendJournal(recDir);
    const msgReq = crypto.randomUUID();
    const agentMsgReq = crypto.randomUUID();
    const approvalReq = crypto.randomUUID();
    await assert.rejects(
      recJournal.dispatch(
        'guard-rt.guard-src.s1',
        'detached hello',
        msgReq,
        async () => {
          recJournal.savePendingOperationSecurity(msgReq, { humanSend: { delivery: 'steer' } });
          throw new BrokerDetachedError();
        },
        { cwd: recDir, kind: 'message', settings: { permissionMode: 'full-access' } },
      ),
      { code: 'delivery_unknown' },
    );
    await assert.rejects(
      recJournal.dispatch(
        'guard-rt.guard-src.s1',
        'agent message',
        agentMsgReq,
        async () => {
          throw new BrokerDetachedError();
        },
        { cwd: recDir, kind: 'message' },
      ),
      { code: 'delivery_unknown' },
    );
    await assert.rejects(
      recJournal.dispatch(
        'guard-rt.guard-src.s1',
        '["k","accept"]',
        approvalReq,
        async () => {
          throw new BrokerDetachedError();
        },
        { cwd: recDir, kind: 'approval' },
      ),
      { code: 'delivery_unknown' },
    );
    const lifecycleEvents: unknown[] = [];
    const recApp = buildServer({
      service: new PierService([], () => true),
      journal: recJournal,
      plugins: [
        {
          protocolVersion: 1,
          id: 'human-rec-plugin',
          name: 'Human Reconcile Plugin',
          server(host) {
            host.onHumanSendLifecycle((event) => {
              lifecycleEvents.push(event);
            });
          },
        },
      ],
    });
    // Settle BEFORE app.ready() to verify pre-ready buffering + flush on onReady.
    recJournal.reconcileOperation(
      msgReq,
      { state: 'completed', receipt: { nativeId: 's1', turnId: 't-detached' } },
      { notifyPendingCreated: true },
    );
    recJournal.reconcileOperation(
      agentMsgReq,
      { state: 'completed', receipt: { nativeId: 's1', turnId: 't-agent' } },
      { notifyPendingCreated: true },
    );
    recJournal.reconcileOperation(
      approvalReq,
      { state: 'completed', receipt: { nativeId: 's1' } },
      { notifyPendingCreated: true },
    );
    await recApp.ready();
    await recApp.close();
    assert.deepEqual(lifecycleEvents, [
      {
        sessionId: 'guard-rt.guard-src.s1',
        requestId: msgReq,
        phase: 'delivered',
        delivery: 'steer',
        receipt: { nativeId: 's1', turnId: 't-detached' },
      },
    ]);
    const verifyJournal = new SendJournal(recDir);
    try {
      assert.equal(verifyJournal.sessionPermissionMode('guard-rt.guard-src.s1'), 'full-access');
    } finally {
      verifyJournal.close();
    }
  },
);
