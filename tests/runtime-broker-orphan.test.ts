import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isProcessAlive } from '../apps/daemon/src/daemon-control.ts';
import {
  captureBrokerEndpointIdentity,
  cleanupOwnedBrokerFiles,
  createBrokerOrphanState,
  isBrokerEndpointOrphaned,
  resetBrokerOrphanState,
  resolveOrphanCheckIntervalMs,
  shouldPreserveBrokerSocketOnClose,
} from '../apps/daemon/src/runtime-broker-orphan.ts';
import { launchBroker } from '../apps/daemon/src/runtime-broker-process.ts';
import {
  BrokerPeer,
  runtimeBrokerPaths,
  runtimeBrokerProtocolVersion,
  type BrokerAttachment,
  type BrokerHost,
  type BrokerStatus,
} from '../apps/daemon/src/runtime-broker-protocol.ts';

const cliEntry = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));
const serverModuleUrl = pathToFileURL(
  fileURLToPath(new URL('../apps/daemon/src/runtime-broker-server.ts', import.meta.url)),
).href;
const fixtureRuntime = fileURLToPath(new URL('./fixtures/broker-runtime.ts', import.meta.url));
const unixOnly = { skip: process.platform === 'win32', timeout: 30_000 };

async function until(probe: () => boolean | Promise<boolean>, label: string, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await probe())) {
    if (Date.now() >= deadline) assert.fail(`Timed out waiting for ${label}`);
    await delay(25);
  }
}

function emptyHost(): BrokerHost {
  return {
    mcpAccess: [],
    sessionProviders: [],
    providerProfiles: [],
    compatibleProviders: {
      'anthropic-messages': [],
      'openai-responses': [],
      'openai-chat': [],
    },
  };
}

function errno(code: string): NodeJS.ErrnoException {
  const error = new Error(code) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

async function createTempDir(t: TestContext, prefix = 'pier-rb-orphan-'): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

async function closeNetServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function startFixtureBroker(
  t: TestContext,
  idleMs = 500,
  brokerOptions?: { orphanCheckIntervalMs?: number; orphanInFlightMaxWaitMs?: number },
) {
  const root = await createTempDir(t);
  const stateDir = join(root, 'state');
  await mkdir(stateDir, { mode: 0o700 });
  await writeFile(join(stateDir, 'runtimes.json'), JSON.stringify([{ module: fixtureRuntime }]));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: root,
    PIER_STATE_DIR: stateDir,
    PIER_RUNTIME_BROKER_IDLE_MS: String(idleMs),
  };
  if (brokerOptions) {
    const script = `
      import { runRuntimeBrokerHandoff } from ${JSON.stringify(serverModuleUrl)};
      await runRuntimeBrokerHandoff(
        ${JSON.stringify(cliEntry)},
        {
          stateDir: ${JSON.stringify(stateDir)},
          orphanCheckIntervalMs: ${JSON.stringify(brokerOptions.orphanCheckIntervalMs)},
          orphanInFlightMaxWaitMs: ${JSON.stringify(brokerOptions.orphanInFlightMaxWaitMs)},
        },
        true,
      );
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      detached: true,
      stdio: ['pipe', 'ignore', 'ignore', 'pipe'],
      env,
    });
    const channel = child.stdio[3];
    assert.ok(channel instanceof Readable);
    assert.ok(child.stdin);
    const replyPromise = text(channel);
    child.stdin.end('start');
    const ready = JSON.parse(await replyPromise) as { pid?: number; error?: string };
    assert.equal(ready.error, undefined);
    child.unref();
  } else {
    await launchBroker(cliEntry, { stateDir, env });
  }
  const paths = runtimeBrokerPaths(stateDir);
  const meta = JSON.parse(readFileSync(paths.metaFile, 'utf8')) as {
    pid: number;
    epoch: string;
    socketPath: string;
  };
  let nativePid: number | undefined;
  t.after(async () => {
    if (isProcessAlive(meta.pid)) {
      try {
        process.kill(meta.pid, 'SIGTERM');
      } catch {
        /* ignore */
      }
      await until(() => !isProcessAlive(meta.pid), 'broker cleanup', 5_000).catch(() => {
        try {
          process.kill(meta.pid, 'SIGKILL');
        } catch {
          /* ignore */
        }
      });
    }
    if (nativePid && isProcessAlive(nativePid)) {
      try {
        process.kill(nativePid, 'SIGKILL');
      } catch {
        /* ignore */
      }
    }
  });

  async function attachPeer() {
    const socket = createConnection(meta.socketPath);
    await once(socket, 'connect');
    const peer = new BrokerPeer(socket, async () => undefined);
    const attachment = await peer.request<BrokerAttachment>({
      method: 'broker.attach',
      version: runtimeBrokerProtocolVersion,
      host: emptyHost(),
    });
    const listed = await peer.request<{ value: { nativeId: string; title: string }[] }>({
      method: 'broker.call',
      call: { agent: 'broker-test', method: 'list', args: [] },
    });
    nativePid = Number(listed.value[0]?.title);
    assert.ok(Number.isSafeInteger(nativePid) && nativePid > 1);
    return { socket, peer, attachment, nativePid };
  }

  return { root, stateDir, paths, meta, attachPeer };
}

test('resolveOrphanCheckIntervalMs bounds idleMs to [500, 5000] and honors override', () => {
  assert.equal(resolveOrphanCheckIntervalMs(100), 500);
  assert.equal(resolveOrphanCheckIntervalMs(500), 500);
  assert.equal(resolveOrphanCheckIntervalMs(1_500), 1_500);
  assert.equal(resolveOrphanCheckIntervalMs(300_000), 5_000);
  assert.equal(resolveOrphanCheckIntervalMs(Number.NaN), 5_000);
  assert.equal(resolveOrphanCheckIntervalMs(0), 5_000);
  assert.equal(resolveOrphanCheckIntervalMs(300_000, 80), 80);
  assert.equal(resolveOrphanCheckIntervalMs(300_000, 0.5), 1);
  assert.equal(resolveOrphanCheckIntervalMs(300_000, 0.01), 1);
});

test('isBrokerEndpointOrphaned detects socket_missing, socket_replaced, and meta_replaced on POSIX', async (t) => {
  const dir = await createTempDir(t);
  const socketPath = join(dir, 'runtime-broker.sock');
  const metaFile = join(dir, 'runtime-broker.json');
  writeFileSync(socketPath, 'sock-v1');
  writeFileSync(metaFile, JSON.stringify({ pid: 1001, epoch: 'epoch-1' }));

  const identity = captureBrokerEndpointIdentity(
    socketPath,
    metaFile,
    { pid: 1001, epoch: 'epoch-1' },
    { platform: 'linux' },
  );
  const state = createBrokerOrphanState();
  assert.equal(typeof identity.dev, 'bigint');
  assert.equal(typeof identity.ino, 'bigint');
  assert.deepEqual(isBrokerEndpointOrphaned(identity, state), { orphaned: false });

  // Single half-written JSON must NOT trigger a false positive.
  writeFileSync(metaFile, '{"pid":1001,"epoch":');
  assert.deepEqual(isBrokerEndpointOrphaned(identity, state), { orphaned: false });
  assert.equal(state.consecutiveMetaParseFailures, 1);
  // Explicit reset (e.g. on peer reconnect) clears accumulated parse_error count.
  resetBrokerOrphanState(state);
  assert.equal(state.consecutiveMetaParseFailures, 0);
  assert.deepEqual(isBrokerEndpointOrphaned(identity, state), { orphaned: false });
  assert.equal(state.consecutiveMetaParseFailures, 1);
  // Recovery resets consecutive parse failure counter.
  writeFileSync(metaFile, JSON.stringify({ pid: 1001, epoch: 'epoch-1' }));
  assert.deepEqual(isBrokerEndpointOrphaned(identity, state), { orphaned: false });
  assert.equal(state.consecutiveMetaParseFailures, 0);
  // Two consecutive parse failures classify as meta_replaced.
  writeFileSync(metaFile, '{broken');
  assert.deepEqual(isBrokerEndpointOrphaned(identity, state), { orphaned: false });
  assert.deepEqual(isBrokerEndpointOrphaned(identity, state), {
    orphaned: true,
    reason: 'meta_replaced',
  });

  // Restored valid meta with different epoch immediately reports meta_replaced.
  writeFileSync(metaFile, JSON.stringify({ pid: 1001, epoch: 'epoch-2' }));
  assert.deepEqual(isBrokerEndpointOrphaned(identity, state), {
    orphaned: true,
    reason: 'meta_replaced',
  });

  // Restore meta, remove metaFile -> meta_replaced (ENOENT).
  rmSync(metaFile);
  assert.deepEqual(isBrokerEndpointOrphaned(identity, state), {
    orphaned: true,
    reason: 'meta_replaced',
  });

  // Restore meta, replace socket inode atomically (guarantees new inode even on fast tmpfs/ext4).
  writeFileSync(metaFile, JSON.stringify({ pid: 1001, epoch: 'epoch-1' }));
  const replacementSocket = join(dir, 'runtime-broker.sock.next');
  writeFileSync(replacementSocket, 'sock-v2');
  renameSync(replacementSocket, socketPath);
  assert.deepEqual(isBrokerEndpointOrphaned(identity, state), {
    orphaned: true,
    reason: 'socket_replaced',
  });

  // Remove socket -> socket_missing.
  rmSync(socketPath);
  assert.deepEqual(isBrokerEndpointOrphaned(identity, state), {
    orphaned: true,
    reason: 'socket_missing',
  });
});

test('isBrokerEndpointOrphaned handles Windows meta checks and fail-safe transient errors', async (t) => {
  const dir = await createTempDir(t);
  const metaFile = join(dir, 'runtime-broker.json');
  writeFileSync(metaFile, JSON.stringify({ pid: 2002, epoch: 'win-epoch-1' }));

  const winIdentity = captureBrokerEndpointIdentity(
    '\\\\.\\pipe\\pier-test',
    metaFile,
    { pid: 2002, epoch: 'win-epoch-1' },
    {
      platform: 'win32',
      lstatSync: () => {
        throw new Error('lstatSync must not be called on win32');
      },
    },
  );
  const winState = createBrokerOrphanState();
  assert.equal(winIdentity.dev, undefined);
  assert.equal(winIdentity.ino, undefined);
  assert.deepEqual(isBrokerEndpointOrphaned(winIdentity, winState), { orphaned: false });

  // Transient EACCES on both lstatSync and readFileSync must fail-safe (never kill).
  const posixIdentity = {
    socketPath: join(dir, 'runtime-broker.sock'),
    metaFile,
    pid: 2002,
    epoch: 'win-epoch-1',
    dev: 1n,
    ino: 2n,
    platform: 'linux' as const,
  };
  assert.deepEqual(
    isBrokerEndpointOrphaned(posixIdentity, createBrokerOrphanState(), {
      lstatSync: () => {
        throw errno('EACCES');
      },
      readFileSync: () => {
        throw errno('EACCES');
      },
    }),
    { orphaned: false },
  );

  // ENOTDIR is treated as missing.
  assert.deepEqual(
    isBrokerEndpointOrphaned(posixIdentity, createBrokerOrphanState(), {
      lstatSync: () => {
        throw errno('ENOTDIR');
      },
    }),
    { orphaned: true, reason: 'socket_missing' },
  );

  // Windows meta replacement is detected by pid/epoch mismatch.
  writeFileSync(metaFile, JSON.stringify({ pid: 3003, epoch: 'win-epoch-2' }));
  assert.deepEqual(isBrokerEndpointOrphaned(winIdentity, winState), {
    orphaned: true,
    reason: 'meta_replaced',
  });
});

test('cleanupOwnedBrokerFiles and shouldPreserveBrokerSocketOnClose never delete successor files', async (t) => {
  const dir = await createTempDir(t);
  const paths = {
    pidFile: join(dir, 'runtime-broker.pid'),
    metaFile: join(dir, 'runtime-broker.json'),
    socketPath: join(dir, 'runtime-broker.sock'),
  };
  writeFileSync(paths.socketPath, 'old-sock');
  writeFileSync(paths.pidFile, '111\n');
  writeFileSync(paths.metaFile, JSON.stringify({ pid: 111, epoch: 'old-epoch' }));
  const oldIdentity = captureBrokerEndpointIdentity(
    paths.socketPath,
    paths.metaFile,
    { pid: 111, epoch: 'old-epoch' },
    { platform: 'linux' },
  );

  // Normal close: socket is owned, should NOT skip server.close(), all 3 files deleted.
  assert.equal(shouldPreserveBrokerSocketOnClose(oldIdentity), false);

  // Successor replaces all 3 files (atomic rename guarantees a distinct inode).
  const nextSocket = join(dir, 'runtime-broker.sock.next');
  writeFileSync(nextSocket, 'new-sock');
  renameSync(nextSocket, paths.socketPath);
  writeFileSync(paths.pidFile, '222\n');
  writeFileSync(paths.metaFile, JSON.stringify({ pid: 222, epoch: 'new-epoch' }));

  assert.equal(shouldPreserveBrokerSocketOnClose(oldIdentity, 'socket_replaced'), true);
  assert.equal(shouldPreserveBrokerSocketOnClose(oldIdentity, 'meta_replaced'), true);
  assert.equal(shouldPreserveBrokerSocketOnClose(oldIdentity), true);

  cleanupOwnedBrokerFiles(paths, oldIdentity, { pid: 111, epoch: 'old-epoch' }, 'socket_replaced');
  cleanupOwnedBrokerFiles(paths, oldIdentity, { pid: 111, epoch: 'old-epoch' }, 'meta_replaced');
  cleanupOwnedBrokerFiles(paths, oldIdentity, { pid: 111, epoch: 'old-epoch' });

  assert.equal(readFileSync(paths.socketPath, 'utf8'), 'new-sock');
  assert.equal(readFileSync(paths.pidFile, 'utf8'), '222\n');
  assert.equal(JSON.parse(readFileSync(paths.metaFile, 'utf8')).epoch, 'new-epoch');

  // When files DO belong to the old broker, normal cleanup removes all 3.
  const newIdentity = captureBrokerEndpointIdentity(
    paths.socketPath,
    paths.metaFile,
    { pid: 222, epoch: 'new-epoch' },
    { platform: 'linux' },
  );
  cleanupOwnedBrokerFiles(paths, newIdentity, { pid: 222, epoch: 'new-epoch' });
  assert.equal(existsSync(paths.socketPath), false);
  assert.equal(existsSync(paths.pidFile), false);
  assert.equal(existsSync(paths.metaFile), false);
});

test(
  'detached broker self-reclaims when stateDir/socket is deleted despite pending events and active session',
  unixOnly,
  async (t) => {
    const { stateDir, meta, attachPeer } = await startFixtureBroker(t, 500);
    const { socket, peer, nativePid } = await attachPeer();

    // Start a real send turn and transition to waiting-approval so:
    // 1) pending() === true (unacked durable events + unsettled receipt)
    // 2) activeSessions === 1 (adapter reports active session)
    // 3) activeOperations === 0 (no in_flight operation blocking exit)
    const sendPromise = peer.request({
      method: 'broker.call',
      call: {
        agent: 'broker-test',
        method: 'send',
        operationId: 'req-orphan-pending',
        args: ['original', 'hello', undefined, undefined, {}],
      },
    });
    await until(async () => {
      const st = await peer.request<BrokerStatus>({ method: 'broker.status' });
      return st.activeOperations === 1 && st.activeSessions === 1;
    }, 'in-flight send');
    process.kill(nativePid, 'SIGUSR2');
    await sendPromise;

    const beforeDisconnect = await peer.request<BrokerStatus>({ method: 'broker.status' });
    assert.equal(beforeDisconnect.activeOperations, 0);
    assert.ok(beforeDisconnect.unackedDurableEvents > 0, 'expected unacked durable events');
    assert.ok(beforeDisconnect.unsettledReceipts > 0, 'expected unsettled receipt');
    assert.ok(beforeDisconnect.activeSessions > 0, 'expected active session');

    // Disconnect WITHOUT acking so pending() stays true forever under old scheduleIdle().
    socket.destroy();
    await delay(100);
    assert.equal(isProcessAlive(meta.pid), true);

    // Delete the entire stateDir (including runtime-broker.sock and runtime-broker.json).
    await rm(stateDir, { recursive: true, force: true });

    await until(() => !isProcessAlive(meta.pid), 'orphaned broker exit', 6_000);
    await until(() => !isProcessAlive(nativePid), 'hosted adapter child exit', 5_000);
  },
);

test(
  'orphaned broker exits on socket_replaced without deleting successor socket, meta, or pid files',
  unixOnly,
  async (t) => {
    const { paths, meta, attachPeer } = await startFixtureBroker(t, 500);
    const { socket, peer, nativePid } = await attachPeer();

    // Put broker in pending() === true + activeSessions === 1 so idle timer cannot trigger.
    const sendPromise = peer.request({
      method: 'broker.call',
      call: {
        agent: 'broker-test',
        method: 'send',
        operationId: 'req-orphan-replace',
        args: ['original', 'hello', undefined, undefined, {}],
      },
    });
    await until(async () => {
      const st = await peer.request<BrokerStatus>({ method: 'broker.status' });
      return st.activeOperations === 1 && st.activeSessions === 1;
    }, 'in-flight send');
    process.kill(nativePid, 'SIGUSR2');
    await sendPromise;

    socket.destroy();
    await delay(100);

    // Simulate a successor broker replacing socketPath, metaFile, and pidFile.
    rmSync(paths.socketPath, { force: true });
    let successorConnections = 0;
    const successorServer = createServer((conn) => {
      successorConnections += 1;
      conn.end();
    });
    t.after(async () => {
      await closeNetServer(successorServer).catch(() => undefined);
    });
    successorServer.listen(paths.socketPath);
    await once(successorServer, 'listening');
    const successorSocketStat = lstatSync(paths.socketPath, { bigint: true });
    writeFileSync(paths.pidFile, `${process.pid}\n`);
    writeFileSync(
      paths.metaFile,
      JSON.stringify({
        pid: process.pid,
        epoch: 'successor-epoch-1',
        socketPath: paths.socketPath,
      }),
    );

    // Old broker must detect replacement and exit on its own.
    await until(() => !isProcessAlive(meta.pid), 'replaced old broker exit', 6_000);
    await until(() => !isProcessAlive(nativePid), 'old adapter child exit', 5_000);

    // Critical invariant: successor's socket (same inode), metaFile, and pidFile MUST remain intact.
    assert.equal(existsSync(paths.socketPath), true, 'successor socket must survive');
    const afterStat = lstatSync(paths.socketPath, { bigint: true });
    assert.equal(afterStat.dev, successorSocketStat.dev);
    assert.equal(afterStat.ino, successorSocketStat.ino);
    assert.equal(readFileSync(paths.pidFile, 'utf8').trim(), String(process.pid));
    assert.equal(JSON.parse(readFileSync(paths.metaFile, 'utf8')).epoch, 'successor-epoch-1');

    // Confirm the successor server is still reachable over the surviving socket path.
    const probe = createConnection(paths.socketPath);
    await once(probe, 'connect');
    await once(probe, 'close');
    assert.equal(successorConnections, 1);

    // Diagnostic log should record orphaned_socket_replaced.
    const logContent = readFileSync(paths.logFile, 'utf8');
    assert.ok(logContent.includes('"orphaned_socket_replaced"'));
  },
);

test(
  'healthy broker survives peer disconnect and hot reconnect without false orphan exit',
  unixOnly,
  async (t) => {
    const { paths, meta, attachPeer } = await startFixtureBroker(t, 500);
    const first = await attachPeer();

    // Keep an active session so scheduleIdle() does not exit during the disconnect gap;
    // orphanTimer still fires every 500ms and must see healthy socket + meta.
    const sendPromise = first.peer.request({
      method: 'broker.call',
      call: {
        agent: 'broker-test',
        method: 'send',
        operationId: 'req-healthy-reconnect',
        args: ['original', 'hello', undefined, undefined, {}],
      },
    });
    await until(async () => {
      const st = await first.peer.request<BrokerStatus>({ method: 'broker.status' });
      return st.activeOperations === 1 && st.activeSessions === 1;
    }, 'in-flight send');
    process.kill(first.nativePid, 'SIGUSR2');
    await sendPromise;

    first.socket.destroy();
    // Wait longer than 2 orphan check intervals (2 * 500ms).
    await delay(1_300);
    assert.equal(isProcessAlive(meta.pid), true, 'healthy broker must stay alive across reconnect');

    const second = await attachPeer();
    assert.equal(second.attachment.epoch, meta.epoch);
    const status = await second.peer.request<BrokerStatus>({ method: 'broker.status' });
    assert.equal(status.pid, meta.pid);
    assert.equal(status.epoch, meta.epoch);

    // Normal shutdown must still clean up all owned broker files.
    await second.peer.request({ method: 'broker.shutdown', force: true });
    second.socket.destroy();
    await until(() => !isProcessAlive(meta.pid), 'normal broker shutdown', 5_000);
    assert.equal(existsSync(paths.pidFile), false);
    assert.equal(existsSync(paths.metaFile), false);
    assert.equal(existsSync(paths.socketPath), false);
  },
);

test(
  'orphaned broker waits while an operation is in_flight and exits once it settles',
  unixOnly,
  async (t) => {
    const { stateDir, meta, attachPeer } = await startFixtureBroker(t, 500);
    const { socket, peer, nativePid } = await attachPeer();

    const sendPromise = peer.request({
      method: 'broker.call',
      call: {
        agent: 'broker-test',
        method: 'send',
        operationId: 'req-orphan-inflight',
        args: ['original', 'hello', undefined, undefined, {}],
      },
    });
    await until(async () => {
      const st = await peer.request<BrokerStatus>({ method: 'broker.status' });
      return st.activeOperations === 1 && st.activeSessions === 1;
    }, 'in-flight send');

    // Disconnect peer while operation is still in_flight, then remove stateDir.
    socket.destroy();
    void sendPromise.catch(() => undefined);
    await rm(stateDir, { recursive: true, force: true });

    // Must NOT exit while the in_flight operation is still running (> 1 orphan tick).
    await delay(900);
    assert.equal(isProcessAlive(meta.pid), true, 'broker should wait for in_flight operation');

    // Complete the in_flight turn; broker must self-reclaim on the next check.
    process.kill(nativePid, 'SIGUSR1');
    await until(() => !isProcessAlive(meta.pid), 'orphaned broker exit after settle', 6_000);
    await until(() => !isProcessAlive(nativePid), 'hosted adapter child exit', 5_000);
  },
);

test(
  'SIGTERM on old broker after socket replacement preserves successor socket, meta, and pid files',
  unixOnly,
  async (t) => {
    const { paths, meta, attachPeer } = await startFixtureBroker(t, 60_000);
    const { socket, nativePid } = await attachPeer();
    socket.destroy();
    await delay(100);

    // Replace socket, meta, and pid with a successor broker before SIGTERM arrives.
    rmSync(paths.socketPath, { force: true });
    let successorConnections = 0;
    const successorServer = createServer((conn) => {
      successorConnections += 1;
      conn.end();
    });
    t.after(async () => {
      await closeNetServer(successorServer).catch(() => undefined);
    });
    successorServer.listen(paths.socketPath);
    await once(successorServer, 'listening');
    const successorStat = lstatSync(paths.socketPath, { bigint: true });
    writeFileSync(paths.pidFile, `${process.pid}\n`);
    writeFileSync(
      paths.metaFile,
      JSON.stringify({
        pid: process.pid,
        epoch: 'sigterm-successor-epoch',
        socketPath: paths.socketPath,
      }),
    );

    // Send SIGTERM directly to old broker (orphanReason is undefined on normal signal close).
    process.kill(meta.pid, 'SIGTERM');
    await until(() => !isProcessAlive(meta.pid), 'old broker SIGTERM exit', 6_000);
    await until(() => !isProcessAlive(nativePid), 'old adapter child exit', 5_000);

    assert.equal(existsSync(paths.socketPath), true, 'successor socket must survive SIGTERM');
    const afterStat = lstatSync(paths.socketPath, { bigint: true });
    assert.equal(afterStat.dev, successorStat.dev);
    assert.equal(afterStat.ino, successorStat.ino);
    assert.equal(readFileSync(paths.pidFile, 'utf8').trim(), String(process.pid));
    assert.equal(JSON.parse(readFileSync(paths.metaFile, 'utf8')).epoch, 'sigterm-successor-epoch');
    const probe = createConnection(paths.socketPath);
    await once(probe, 'connect');
    await once(probe, 'close');
    assert.equal(successorConnections, 1);
  },
);

test(
  'orphaned broker forces exit and logs inFlightTimedOut when in_flight exceeds orphanInFlightMaxWaitMs',
  unixOnly,
  async (t) => {
    const { paths, meta, attachPeer } = await startFixtureBroker(t, 60_000, {
      orphanCheckIntervalMs: 100,
      orphanInFlightMaxWaitMs: 350,
    });
    const { socket, peer, nativePid } = await attachPeer();

    const sendPromise = peer.request({
      method: 'broker.call',
      call: {
        agent: 'broker-test',
        method: 'send',
        operationId: 'req-orphan-inflight-timeout',
        args: ['original', 'hello', undefined, undefined, {}],
      },
    });
    await until(async () => {
      const st = await peer.request<BrokerStatus>({ method: 'broker.status' });
      return st.activeOperations === 1 && st.activeSessions === 1;
    }, 'in-flight send');

    // Disconnect while send stays in_flight forever; remove only socketPath so logFile remains readable.
    socket.destroy();
    void sendPromise.catch(() => undefined);
    rmSync(paths.socketPath, { force: true });

    // Must wait briefly before hitting orphanInFlightMaxWaitMs, then force-exit.
    await delay(180);
    assert.equal(isProcessAlive(meta.pid), true, 'broker should still wait within maxWait window');
    await until(() => !isProcessAlive(meta.pid), 'orphaned broker in_flight timeout exit', 6_000);
    await until(() => !isProcessAlive(nativePid), 'hosted adapter child exit', 5_000);

    const logContent = readFileSync(paths.logFile, 'utf8');
    assert.ok(logContent.includes('"orphaned_socket_missing"'));
    assert.ok(logContent.includes('"inFlightTimedOut":true'));
  },
);

test(
  'peer reconnect resets transient meta parse_error count so non-consecutive glitches never kill broker',
  unixOnly,
  async (t) => {
    const { paths, meta, attachPeer } = await startFixtureBroker(t, 60_000, {
      orphanCheckIntervalMs: 400,
    });
    const originalMetaRaw = readFileSync(paths.metaFile, 'utf8');
    const first = await attachPeer();
    first.socket.destroy();

    // First single parse_error tick (400ms < 550ms < 800ms): count becomes 1, broker must stay alive.
    writeFileSync(paths.metaFile, '{"pid":');
    await delay(550);
    assert.equal(isProcessAlive(meta.pid), true, 'single parse_error must not kill broker');

    // A new peer connects while metaFile is still corrupt -> clearOrphanCheck() resets parse_error state.
    const second = await attachPeer();
    const st = await second.peer.request<BrokerStatus>({ method: 'broker.status' });
    assert.equal(st.pid, meta.pid);
    second.socket.destroy();

    // Second single parse_error tick after reconnect: count starts fresh at 0 -> 1, broker must stay alive!
    await delay(550);
    assert.equal(
      isProcessAlive(meta.pid),
      true,
      'reconnect must reset prior parse_error count instead of accumulating across disconnects',
    );

    // Restore healthy metaFile and confirm broker remains reachable and cleans up normally.
    writeFileSync(paths.metaFile, originalMetaRaw);
    const third = await attachPeer();
    await third.peer.request({ method: 'broker.shutdown', force: true });
    third.socket.destroy();
    await until(() => !isProcessAlive(meta.pid), 'normal broker shutdown', 5_000);
  },
);
