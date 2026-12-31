import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  maintenanceLabel,
  type Adapter,
  type DeviceMaintenance,
  type NativeSession,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import {
  DEFAULT_DAEMON_READY_TIMEOUT_MS,
  DEFAULT_LOCAL_DAEMON_PROBE_TIMEOUT_MS,
  ensureBackgroundDaemon,
  isLocalDaemonReachable,
  readLiveDaemonPid,
  stopBackgroundDaemon,
} from '../apps/daemon/src/daemon-control.ts';
import { DeviceNode } from '../apps/daemon/src/device-node.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { connection } from '../apps/daemon/src/device-wire.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import {
  startBoundedCatalogProbe,
  startBoundedOptionalProbe,
} from '../apps/daemon/src/lifecycle/index.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  VERIFY_PLUGINS_DIAGNOSTICS_TIMEOUT_MS,
  VERIFY_PROBE_MAX_ATTEMPTS,
  VERIFY_PROBE_WINDOW_MS,
  runGuardedUpgrade,
  verifyStartedDaemon,
} from '../apps/daemon/src/upgrade-guard.ts';
import {
  localNotice,
  maintenanceSchema,
  parseStoredMaintenance,
  saveUpgrade,
  type UpgradeState,
} from '../apps/daemon/src/upgrade-state.ts';
import { startFederatedDevice } from './fixtures/federated-device.ts';

type WireSocket = Parameters<typeof connection>[0];
const daemonRequire = createRequire(new URL('../apps/daemon/package.json', import.meta.url));
const { WebSocketServer } = daemonRequire('ws') as {
  WebSocketServer: new (options: { server: ReturnType<typeof createServer>; path: string }) => {
    on(event: 'connection', listener: (socket: WireSocket) => void): void;
    close(): void;
  };
};

async function freePort(): Promise<number> {
  const srv = createServer();
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const port = (srv.address() as { port: number }).port;
  srv.close();
  await once(srv, 'close');
  return port;
}

test('waitForReady uses 45s default timeout and respects explicit short timeoutMs override', async (t) => {
  assert.equal(DEFAULT_DAEMON_READY_TIMEOUT_MS, 45_000);

  const dir = await mkdtemp(join(tmpdir(), 'pier-wait-ready-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const stallEntry = join(dir, 'stall-entry.mjs');
  await writeFile(stallEntry, 'setInterval(() => {}, 10_000);\n');
  const port = await freePort();

  const startedAt = Date.now();
  await assert.rejects(
    ensureBackgroundDaemon(stallEntry, { stateDir: dir, port, timeoutMs: 250 }),
    /等待 Pier 后台进程监听端口 .* 超时/,
  );
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 4_000, `expected explicit 250ms timeout to fire quickly, got ${elapsed}ms`);
  assert.equal(readLiveDaemonPid(dir), undefined);
});

test('isLocalDaemonReachable defaults to 5s (survives >1.5s cold-start slowness) and enforces custom timeoutMs', async (t) => {
  assert.equal(DEFAULT_LOCAL_DAEMON_PROBE_TIMEOUT_MS, 5_000);

  let responseDelayMs = 1_800;
  const server = createServer((req, res) => {
    if (req.url !== '/api/access/password/status') {
      res.statusCode = 404;
      res.end();
      return;
    }
    const timer = setTimeout(() => {
      res.statusCode = 200;
      res.end('{}');
    }, responseDelayMs);
    req.on('close', () => clearTimeout(timer));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  t.after(async () => {
    server.close();
    await once(server, 'close');
  });

  // Slow 1.8s cold-start response MUST pass with the 5s default (would fail under legacy 1.5s).
  assert.equal(await isLocalDaemonReachable(port), true);

  // Explicit short timeoutMs MUST fail fast.
  responseDelayMs = 1_000;
  const t0 = Date.now();
  assert.equal(await isLocalDaemonReachable(port, 200), false);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 900, `expected custom 200ms timeout to fail fast, got ${elapsed}ms`);

  // Non-finite timeoutMs (NaN) safely falls back to the default timeout instead of throwing.
  responseDelayMs = 20;
  assert.equal(await isLocalDaemonReachable(port, Number.NaN), true);
});

test('verifyStartedDaemon bounds probe retries for transient cold-start spikes and fails immediately when daemon exits', async () => {
  assert.equal(VERIFY_PROBE_MAX_ATTEMPTS, 3);
  assert.equal(VERIFY_PROBE_WINDOW_MS, 10_000);
  assert.equal(VERIFY_PLUGINS_DIAGNOSTICS_TIMEOUT_MS, 10_000);

  const opts = { stateDir: '/tmp/unused', port: 4499 };

  // 1. Transient cold-start failures recover within 3 attempts; diagnostics succeeds with AbortSignal.
  const probeCalls: Array<number | undefined> = [];
  const results = [false, false, true, false, true];
  let diagnosticsSignalAborted: boolean | undefined;
  await verifyStartedDaemon(opts, 4242, true, {
    readPid: () => 4242,
    isReachable: async (_port, timeoutMs) => {
      probeCalls.push(timeoutMs);
      return results.shift() ?? false;
    },
    hasDatabase: () => true,
    fetchPluginDiagnostics: async (signal) => {
      diagnosticsSignalAborted = signal.aborted;
      return { failures: [] };
    },
    sleep: async () => undefined,
  });
  assert.equal(probeCalls.length, 5);
  assert.equal(diagnosticsSignalAborted, false);
  assert.ok(probeCalls.every((ms) => typeof ms === 'number' && ms > 0 && ms <= 5_000));

  // 2. If daemon exits after first probe failure, fail immediately without burning remaining retries.
  let live = true;
  let exitProbeCount = 0;
  await assert.rejects(
    verifyStartedDaemon(opts, 4242, false, {
      readPid: () => (live ? 4242 : undefined),
      isReachable: async () => {
        exitProbeCount += 1;
        live = false;
        return false;
      },
      sleep: async () => undefined,
    }),
    /daemon exited during verification/,
  );
  assert.equal(exitProbeCount, 1, 'must stop retrying immediately once daemon process exits');

  // 3. Persistent probe failures while process stays alive stop after bounded maxAttempts (3).
  let persistentCalls = 0;
  await assert.rejects(
    verifyStartedDaemon(opts, 4242, false, {
      readPid: () => 4242,
      isReachable: async () => {
        persistentCalls += 1;
        return false;
      },
      sleep: async () => undefined,
    }),
    /health probe \/api\/access\/password\/status failed/,
  );
  assert.equal(persistentCalls, VERIFY_PROBE_MAX_ATTEMPTS);

  // 4. Exhausted probe window terminates even before maxAttempts.
  let fakeNow = 1_000;
  let windowCalls = 0;
  await assert.rejects(
    verifyStartedDaemon(opts, 4242, false, {
      readPid: () => 4242,
      now: () => fakeNow,
      probeWindowMs: 10_000,
      isReachable: async () => {
        windowCalls += 1;
        fakeNow += 11_000;
        return false;
      },
      sleep: async () => undefined,
    }),
    /health probe \/api\/access\/password\/status failed/,
  );
  assert.equal(windowCalls, 1);
});

test('runGuardedUpgrade with kind=restart recovers without claiming an upgrade rollback', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-restart-kind-'));
  const port = await freePort();
  t.after(async () => {
    await stopBackgroundDaemon(dir).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  });

  const healthyEntry = join(dir, 'healthy-entry.mjs');
  await writeFile(
    healthyEntry,
    `import { createServer } from 'node:http';
const server = createServer((req, res) => {
  res.statusCode = 200;
  res.end('{}');
});
server.listen(Number(process.env.PIER_PORT), '127.0.0.1', () => {
  process.send?.({ type: 'pier.ready', version: '0.16.23' });
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`,
  );

  const failingEntry = join(dir, 'failing-entry.mjs');
  await writeFile(failingEntry, 'process.exit(1);\n');

  const initial = await ensureBackgroundDaemon(healthyEntry, {
    stateDir: dir,
    port,
    timeoutMs: 5_000,
  });
  assert.equal(initial.started, true);

  await assert.rejects(
    runGuardedUpgrade({
      stateDir: dir,
      port,
      timeoutMs: 2_000,
      targetVersion: '0.16.23',
      current: { entry: failingEntry, version: '0.16.23' },
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /已重新拉起服务 0\.16\.23/);
      assert.doesNotMatch(error.message, /已自动回退至/);
      return true;
    },
  );

  // Verify recovered daemon is alive and localNotice projects kind='restart' accurately.
  assert.ok(readLiveDaemonPid(dir));
  assert.equal(await isLocalDaemonReachable(port), true);
  const notice = localNotice(dir);
  assert.ok(notice);
  assert.equal(notice.kind, 'restart');
  assert.equal(notice.state, 'rolled_back');
  assert.equal(notice.message, '重启失败，已恢复运行 v0.16.23');
  assert.equal(maintenanceLabel(notice, true), 'Restart failed, restored v0.16.23');
  assert.ok(!notice.message?.includes('升级失败'));
  await delay(50);
});

test('DeviceMaintenance projects kind=restart vs kind=upgrade and preserves legacy node compatibility', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-maint-kind-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const now = new Date().toISOString();
  const base: UpgradeState = {
    kind: 'restart',
    phase: 'failed',
    fromVersion: '0.16.23',
    targetVersion: '0.16.23',
    expectedReturnSec: 180,
    startedAt: now,
    updatedAt: now,
    lastError: 'health probe failed',
    rollbackVersion: null,
    activePid: null,
  };

  // 1. Restart failed
  saveUpgrade(dir, { ...base, kind: 'restart', phase: 'failed' });
  const restartFailed = localNotice(dir)!;
  assert.equal(restartFailed.kind, 'restart');
  assert.equal(restartFailed.state, 'failed');
  assert.equal(maintenanceLabel(restartFailed, false), '重启失败');
  assert.equal(maintenanceLabel(restartFailed, true), 'Restart failed');
  assert.equal(maintenanceSchema.safeParse(restartFailed).success, true);

  // 2. Restart rolled_back (recovered)
  saveUpgrade(dir, { ...base, kind: 'restart', phase: 'rolled_back', rollbackVersion: '0.16.23' });
  const restartRecovered = localNotice(dir)!;
  assert.equal(restartRecovered.kind, 'restart');
  assert.equal(restartRecovered.state, 'rolled_back');
  assert.equal(maintenanceLabel(restartRecovered, false), '重启失败，已恢复运行 v0.16.23');
  assert.equal(maintenanceLabel(restartRecovered, true), 'Restart failed, restored v0.16.23');

  // 3. Restart in progress
  saveUpgrade(dir, { ...base, kind: 'restart', phase: 'restarting' });
  const restarting = localNotice(dir)!;
  assert.equal(restarting.kind, 'restart');
  assert.equal(restarting.state, 'restarting');
  assert.equal(maintenanceLabel(restarting, false), '重启中');
  assert.equal(maintenanceLabel(restarting, true), 'Restarting');

  // 4. Upgrade failed & rolled_back
  saveUpgrade(dir, {
    ...base,
    kind: 'upgrade',
    targetVersion: '0.16.24',
    phase: 'failed',
  });
  const upgradeFailed = localNotice(dir)!;
  assert.equal(upgradeFailed.kind, 'upgrade');
  assert.equal(maintenanceLabel(upgradeFailed, false), '升级失败');
  assert.equal(maintenanceLabel(upgradeFailed, true), 'Upgrade failed');

  saveUpgrade(dir, {
    ...base,
    kind: 'upgrade',
    targetVersion: '0.16.24',
    phase: 'rolled_back',
    rollbackVersion: '0.16.23',
  });
  const upgradeRolledBack = localNotice(dir)!;
  assert.equal(upgradeRolledBack.kind, 'upgrade');
  assert.equal(maintenanceLabel(upgradeRolledBack, false), '升级失败，已自动回退唤醒 v0.16.23');
  assert.equal(maintenanceLabel(upgradeRolledBack, true), 'Upgrade failed, restored v0.16.23');

  // 5. Legacy node payload without `kind` remains valid and defaults to upgrade wording.
  const legacyNotice: DeviceMaintenance = {
    state: 'failed',
    fromVersion: '0.16.20',
    targetVersion: '0.16.21',
    expectedReturnSec: 180,
    at: now,
  };
  assert.equal(maintenanceSchema.safeParse(legacyNotice).success, true);
  assert.equal(maintenanceLabel(legacyNotice, false), '升级失败');
  assert.equal(maintenanceLabel(legacyNotice, true), 'Upgrade failed');

  // 6. Tolerant storage reader accepts legacy rows, new rows, forward unknown keys, and ignores corrupt JSON.
  assert.equal(parseStoredMaintenance(JSON.stringify(legacyNotice))?.state, 'failed');
  assert.equal(parseStoredMaintenance(JSON.stringify(restartFailed))?.kind, 'restart');
  assert.equal(
    parseStoredMaintenance(JSON.stringify({ ...restartFailed, futureField: 'v2' }))?.kind,
    'restart',
  );
  assert.equal(parseStoredMaintenance('{not-json'), undefined);
});

test('cross-version WebSocket compatibility: new Node connects and sends device.maintenance to legacy strictObject Hub with zero ZodError, and preserves kind on new Hub', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-xver-maint-'));
  const nodeDir = join(root, 'node');
  const newHubDir = join(root, 'new-hub');
  const newNodeDir = join(root, 'new-node');
  await mkdir(nodeDir, { recursive: true, mode: 0o700 });
  await mkdir(newHubDir, { recursive: true, mode: 0o700 });
  await mkdir(newNodeDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(root, { recursive: true, force: true }));

  const stubSession: NativeSession = {
    nativeId: 's1',
    cwd: nodeDir,
    title: 'Sample',
    updatedAt: '2026-12-24T00:00:00.000Z',
    activity: { state: 'idle' },
  };
  const makeAdapter = (cwd: string): Adapter => ({
    agent: 'codex',
    supportsPierMcp: true,
    list: async () => [{ ...stubSession, cwd }],
    lookup: async () => ({ ...stubSession, cwd }),
    read: async () => ({
      session: { ...stubSession, cwd },
      access: { mode: 'reply' },
      messages: [],
    }),
    send: async (nativeId) => ({ nativeId }),
    create: async () => ({ nativeId: 'c1' }),
  });

  // 1) Legacy Hub with strict maintenance schema (NO `kind` field allowed) and NO `maintenanceKind` in ready.
  const allowedLegacyMaintenanceKeys = new Set([
    'fromVersion',
    'targetVersion',
    'expectedReturnSec',
    'state',
    'at',
    'message',
  ]);
  const assertLegacyStrictMaintenance = (value: unknown) => {
    assert.ok(value && typeof value === 'object' && !Array.isArray(value));
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (!allowedLegacyMaintenanceKeys.has(key)) {
        throw new Error(`Legacy strictObject rejected unrecognized key: ${key}`);
      }
    }
    assert.equal(typeof record.fromVersion, 'string');
    assert.equal(typeof record.targetVersion, 'string');
    assert.equal(typeof record.expectedReturnSec, 'number');
    assert.equal(typeof record.state, 'string');
    assert.equal(typeof record.at, 'string');
    return record;
  };

  const legacyHubId = randomUUID();
  const legacySecret = 'legacy-secret-token-1234567890';
  let legacyHandshakeOk = false;
  let legacyRpcReceived: Record<string, unknown> | null | undefined;
  let legacyHandshakeError: unknown;

  const nodeStore = new DevicesStore(nodeDir, 'New Node');
  const legacyDeviceId = nodeStore.id;

  const httpServer = createServer();
  const wss = new WebSocketServer({ server: httpServer, path: '/api/device-link' });
  wss.on('connection', (socket: WireSocket) => {
    void (async () => {
      const rpc = connection(socket);
      rpc.onRequest('catalog', async () => ({ ok: true }));
      rpc.onRequest('events', async () => ({ cursor: 0 }));
      rpc.onRequest('device.maintenance', async (input: unknown) => {
        assert.ok(input && typeof input === 'object' && !Array.isArray(input));
        const keys = Object.keys(input as Record<string, unknown>);
        if (keys.length !== 1 || keys[0] !== 'notice') {
          throw new Error(
            `Legacy device.maintenance strictObject rejected keys: ${keys.join(',')}`,
          );
        }
        const notice = (input as { notice: unknown }).notice;
        legacyRpcReceived = notice === null ? null : assertLegacyStrictMaintenance(notice);
        return { ok: true };
      });
      rpc.listen();
      try {
        const rawHello = (await rpc.sendRequest('identity', {})) as Record<string, unknown>;
        assert.equal(rawHello.deviceId, legacyDeviceId);
        assert.equal(rawHello.hubId, legacyHubId);
        const maintenance = assertLegacyStrictMaintenance(rawHello.maintenance);
        assert.equal(maintenance.state, 'failed');
        assert.equal('kind' in maintenance, false);
        await rpc.sendRequest('list', {});
        await rpc.sendNotification('ready', {
          hubId: legacyHubId,
          maintenance: true,
        });
        legacyHandshakeOk = true;
      } catch (error) {
        legacyHandshakeError = error;
        socket.close(1008, 'device handshake failed');
      }
    })();
  });
  httpServer.listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  const legacyPort = (httpServer.address() as { port: number }).port;
  t.after(() => {
    wss.close();
    httpServer.close();
  });

  // Persist a restart failure with kind='restart' BEFORE connecting to legacy Hub.
  const now = new Date().toISOString();
  saveUpgrade(nodeDir, {
    kind: 'restart',
    phase: 'failed',
    fromVersion: '0.16.23',
    targetVersion: '0.16.23',
    expectedReturnSec: 180,
    startedAt: now,
    updatedAt: now,
    lastError: 'probe failed',
    rollbackVersion: null,
    activePid: null,
  });

  nodeStore.join({
    id: legacyHubId,
    origin: `http://127.0.0.1:${legacyPort}`,
    token: legacySecret,
  });
  const nodeJournal = new SendJournal(nodeDir);
  const nodeService = new PierService(
    [{ adapter: makeAdapter(nodeDir), source: join(nodeDir, 'src') }],
    () => true,
  );
  const legacyTestNode = new DeviceNode(nodeStore, nodeService, nodeJournal);
  const nodeApp = buildServer({ service: nodeService, journal: nodeJournal, node: legacyTestNode });
  await nodeApp.listen({ host: '127.0.0.1', port: 0 });

  t.after(async () => {
    await legacyTestNode.close();
    await nodeApp.close();
    nodeJournal.close();
    nodeStore.close();
  });

  let legacyNodeConnected = false;
  legacyTestNode.onStatusChange((st) => {
    if (st === 'connected') legacyNodeConnected = true;
  });
  await legacyTestNode.start();
  const deadline = Date.now() + 8_000;
  while (
    (!legacyHandshakeOk || !legacyNodeConnected) &&
    !legacyHandshakeError &&
    Date.now() < deadline
  ) {
    await delay(25);
  }
  assert.equal(
    legacyHandshakeError,
    undefined,
    `legacy Hub handshake threw: ${String(legacyHandshakeError)}`,
  );
  assert.equal(
    legacyHandshakeOk,
    true,
    'new Node must handshake cleanly with legacy strictObject Hub',
  );

  // Sending live device.maintenance RPC with kind='restart' must strip `kind` for legacy Hub!
  const ack = await legacyTestNode.announceMaintenance(localNotice(nodeDir));
  assert.equal(ack, 'acknowledged');
  assert.ok(legacyRpcReceived && typeof legacyRpcReceived === 'object');
  assert.equal(legacyRpcReceived.state, 'failed');
  assert.equal('kind' in legacyRpcReceived, false);

  // 2) New Node <-> New Hub restores maintenance.kind='restart' on both handshake and live RPC.
  saveUpgrade(newNodeDir, {
    kind: 'restart',
    phase: 'failed',
    fromVersion: '0.16.23',
    targetVersion: '0.16.23',
    expectedReturnSec: 180,
    startedAt: now,
    updatedAt: now,
    lastError: 'probe failed',
    rollbackVersion: null,
    activePid: null,
  });
  const newHub = await startFederatedDevice(
    makeAdapter(newHubDir),
    newHubDir,
    'New Hub',
    join(newHubDir, 'src'),
  );
  const newNode = await startFederatedDevice(
    makeAdapter(newNodeDir),
    newNodeDir,
    'New Node',
    join(newNodeDir, 'src'),
  );
  t.after(async () => {
    await newNode.node.close();
    await newHub.node.close();
    await newNode.server.close();
    await newHub.server.close();
    newNode.journal.close();
    newHub.journal.close();
    newNode.store.close();
    newHub.store.close();
  });
  const { link } = await newHub.client.deviceInvitation(newHub.url);
  let newNodeConnected = false;
  newNode.node.onStatusChange((st) => {
    if (st === 'connected') newNodeConnected = true;
  });
  await newNode.client.joinDevice(link);
  const remoteId = newNode.store.id;
  const waitOnline = Date.now() + 8_000;
  while ((!newHub.hub.online(remoteId) || !newNodeConnected) && Date.now() < waitOnline) {
    await delay(25);
  }
  assert.equal(newHub.hub.online(remoteId), true);
  assert.equal(newNodeConnected, true);
  const afterHandshake = await newHub.store.get(remoteId);
  assert.equal(afterHandshake?.maintenance?.state, 'failed');
  assert.equal(afterHandshake?.maintenance?.kind, 'restart');
  assert.equal(maintenanceLabel(afterHandshake?.maintenance, false), '重启失败');

  // Live RPC update with kind='restart' & state='rolled_back' also preserves kind!
  saveUpgrade(newNodeDir, {
    kind: 'restart',
    phase: 'rolled_back',
    fromVersion: '0.16.23',
    targetVersion: '0.16.23',
    expectedReturnSec: 180,
    startedAt: now,
    updatedAt: new Date().toISOString(),
    lastError: 'probe failed',
    rollbackVersion: '0.16.23',
    activePid: process.pid,
  });
  assert.equal(await newNode.node.announceMaintenance(localNotice(newNodeDir)), 'acknowledged');
  const afterRpc = await newHub.store.get(remoteId);
  assert.equal(afterRpc?.maintenance?.state, 'rolled_back');
  assert.equal(afterRpc?.maintenance?.kind, 'restart');
  assert.equal(maintenanceLabel(afterRpc?.maintenance, false), '重启失败，已恢复运行 v0.16.23');
});

test('verifyStartedDaemon overlaps optional broker status with stability window and distinguishes cold catalog warm-up from real 500 errors', async (t) => {
  // 1. Unit semantics of startBoundedCatalogProbe & startBoundedOptionalProbe
  const readyHandle = startBoundedCatalogProbe(async () => true, 500);
  assert.deepEqual(await readyHandle.finish(200), { state: 'ready' });

  const invalidHandle = startBoundedCatalogProbe(async () => false, 500);
  assert.deepEqual(await invalidHandle.finish(200), { state: 'invalid' });
  assert.deepEqual(invalidHandle.getFailure(), { state: 'invalid' });

  const errHandle = startBoundedCatalogProbe(async () => {
    throw Object.assign(new Error('HTTP 500 internal_error'), {
      status: 500,
      code: 'internal_error',
    });
  }, 500);
  assert.deepEqual(await errHandle.finish(200), {
    state: 'error',
    message: 'HTTP 500 internal_error',
  });

  const warmHandle = startBoundedCatalogProbe(async () => {
    throw Object.assign(new Error('catalog warming'), {
      status: 503,
      code: 'catalog_unavailable',
    });
  }, 500);
  assert.deepEqual(await warmHandle.finish(200), { state: 'warming_up' });
  assert.equal(warmHandle.getFailure(), undefined);

  let abortedSlowOptional = false;
  const slowOpt = startBoundedOptionalProbe(async (signal) => {
    await new Promise<void>((resolve) => {
      signal.addEventListener(
        'abort',
        () => {
          abortedSlowOptional = true;
          resolve();
        },
        { once: true },
      );
    });
    return { pendingUpgrade: true };
  }, 5_000);
  const optStart = Date.now();
  assert.equal(await slowOpt.finish(0), undefined);
  assert.equal(abortedSlowOptional, true);
  assert.ok(Date.now() - optStart < 300, 'slow optional probe must abort immediately');

  // 2. Live HTTP server with pier.sqlite: cold slow /api/sessions + slow /api/runtime-broker/status
  //    must NOT stall sequentially or roll back a healthy daemon when /readyz is 200.
  const dir = await mkdtemp(join(tmpdir(), 'pier-verify-bounded-'));
  const journal = new SendJournal(dir);
  t.after(async () => {
    journal.close();
    await rm(dir, { recursive: true, force: true });
  });

  let sessionsMode: 'hang' | 'ok' | '500' = 'hang';
  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('X-Pier-Instance-Id', 'epoch-bounded-1');
    if (path === '/readyz') {
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true, status: 'ready' }));
      return;
    }
    if (path === '/api/access/password/status') {
      res.statusCode = 200;
      res.end(JSON.stringify({ enabled: false }));
      return;
    }
    if (path === '/api/sessions') {
      if (sessionsMode === 'hang') {
        const timer = setTimeout(() => {
          if (!res.writableEnded) {
            res.statusCode = 200;
            res.end(JSON.stringify({ sessions: [] }));
          }
        }, 15_000);
        timer.unref();
        req.on('close', () => clearTimeout(timer));
        return;
      }
      if (sessionsMode === '500') {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: { code: 'internal_error', message: 'db corrupt' } }));
        return;
      }
      res.statusCode = 200;
      res.end(JSON.stringify({ sessions: [] }));
      return;
    }
    if (path === '/api/runtime-broker/status') {
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.statusCode = 200;
          res.end(JSON.stringify({ pendingUpgrade: true }));
        }
      }, 15_000);
      timer.unref();
      req.on('close', () => clearTimeout(timer));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  });

  const t0 = Date.now();
  const warmSummary = await verifyStartedDaemon({ stateDir: dir, port }, process.pid, false, {
    readPid: () => process.pid,
    stabilityWindowMs: 300,
    stabilitySampleIntervalMs: 75,
  });
  const warmElapsed = Date.now() - t0;
  assert.equal(warmSummary.readyzOk, true);
  assert.equal(warmSummary.catalogReadable, false);
  assert.equal(warmSummary.brokerPendingUpgrade, undefined);
  assert.ok(
    warmElapsed < 1_500,
    `cold slow /api/sessions + slow broker status must stay bounded by stabilityWindowMs, took ${warmElapsed}ms`,
  );

  // 3. Warm /api/sessions returning 200 records catalogReadable: true.
  sessionsMode = 'ok';
  const okSummary = await verifyStartedDaemon({ stateDir: dir, port }, process.pid, false, {
    readPid: () => process.pid,
    stabilityWindowMs: 200,
    stabilitySampleIntervalMs: 50,
  });
  assert.equal(okSummary.catalogReadable, true);

  // 4. Broken /api/sessions returning HTTP 500 still fails verification immediately.
  sessionsMode = '500';
  await assert.rejects(
    verifyStartedDaemon({ stateDir: dir, port }, process.pid, false, {
      readPid: () => process.pid,
      stabilityWindowMs: 1_500,
      stabilitySampleIntervalMs: 50,
    }),
    /catalog readiness check failed/,
  );
});
