import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { maintenanceLabel, type DeviceMaintenance } from '../packages/core/src/index.ts';
import {
  DEFAULT_DAEMON_READY_TIMEOUT_MS,
  DEFAULT_LOCAL_DAEMON_PROBE_TIMEOUT_MS,
  ensureBackgroundDaemon,
  isLocalDaemonReachable,
  readLiveDaemonPid,
  stopBackgroundDaemon,
} from '../apps/daemon/src/daemon-control.ts';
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
  saveUpgrade,
  type UpgradeState,
} from '../apps/daemon/src/upgrade-state.ts';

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
});
