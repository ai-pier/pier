import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  ensureBackgroundDaemon,
  isProcessAlive,
  readLiveDaemonPid,
} from '../apps/daemon/src/daemon-control.ts';
import { createPierHub } from '../packages/hub/src/index.ts';

const run = promisify(execFile);
const entry = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/restart-runtime.ts', import.meta.url));

async function until(probe: () => boolean | Promise<boolean>, description: string) {
  const deadline = Date.now() + 15_000;
  while (!(await probe())) {
    if (Date.now() >= deadline) assert.fail('Timed out waiting for ' + description);
    await delay(50);
  }
}

async function setup(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pier-restart-')));
  const state = join(root, 'node');
  await mkdir(state, { mode: 0o700 });
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const { port } = address;
  assert.notEqual(port, 4477);
  server.close();
  await once(server, 'close');
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    USERPROFILE: root,
    PIER_STATE_DIR: state,
    PIER_PORT: String(port),
    PIER_PROJECTS: JSON.stringify([root]),
    PIER_LOG_LEVEL: 'info',
  };
  const cli = (...args: string[]) =>
    run(process.execPath, [entry, ...args], { env, timeout: 30_000 });
  const json = async (...args: string[]) => JSON.parse((await cli(...args)).stdout);
  const hub = await createPierHub({ stateDir: join(root, 'hub'), logLevel: 'warn' });
  const origin = await hub.listen();
  t.after(async () => {
    try {
      const pid = readLiveDaemonPid(state);
      if (pid) {
        process.kill(pid, 'SIGTERM');
        await until(() => !isProcessAlive(pid), 'test daemon exit');
      }
    } finally {
      await hub.close();
      await rm(root, { recursive: true, force: true });
    }
  });
  async function pair() {
    const { code } = await hub.issuePairCode({ origin });
    const result = await json('connect', '--hub', origin, '--pair', code, '--name', 'restart-node');
    assert.equal(result.workspace.hub.connection, 'connected');
    assert.equal(result.daemon.pid, readLiveDaemonPid(state));
    return result;
  }
  const ready = async () => {
    const response = await fetch(`http://127.0.0.1:${port}/readyz`, {
      signal: AbortSignal.timeout(1500),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, status: 'ready' });
  };
  async function stop(pid: number) {
    assert.deepEqual(await json('disconnect', '--stop'), {
      ok: true,
      disconnected: true,
      daemonStopped: true,
      pid,
    });
    assert.equal(isProcessAlive(pid), false);
    assert.equal(existsSync(join(state, 'daemon.pid')), false);
    assert.deepEqual(
      (await readdir(state)).filter((file) => /\.(lock|tmp)$/.test(file)),
      [],
    );
  }
  return { cli, json, state, port, hub, pair, ready, stop };
}

test(
  'runtime teardown kills the invoking CLI and its process tree while the replacement rejoins the Hub',
  { skip: process.platform === 'win32', timeout: 45_000 },
  async (t) => {
    const { state, pair, ready, json, hub, stop } = await setup(t);
    await writeFile(join(state, 'runtimes.json'), JSON.stringify([{ module: fixture }]));
    const initial = await pair();
    const old = initial.daemon.pid;
    process.kill(old, 'SIGUSR2');
    const report = join(state, 'caller-exit');
    await until(() => existsSync(report) && !isProcessAlive(old), 'old serve and caller exit');
    const caller = JSON.parse(readFileSync(report, 'utf8'));
    assert.deepEqual(caller, { pid: caller.pid, code: null, signal: 'SIGTERM', children: [] });
    assert.equal(isProcessAlive(caller.pid), false);
    await until(
      async () =>
        Boolean(readLiveDaemonPid(state)) &&
        (await hub.listDevices()).some(
          (device) => device.id === initial.workspace.id && device.online,
        ),
      'same node online again',
    );
    const pid = readLiveDaemonPid(state);
    assert.ok(pid);
    assert.notEqual(pid, old);
    await ready();
    const status = await json('status');
    assert.equal(status.pid, pid);
    assert.equal(status.deviceId, initial.workspace.id);
    assert.equal(status.role, 'node');
    assert.equal(status.hub.connection, 'connected');
    assert.deepEqual(status.runtimes, [{ id: 'restart-test', label: 'Restart fixture' }]);
    const instances = readFileSync(join(state, 'instances'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      instances.map((instance) => instance.pid),
      [old, pid],
    );
    await until(() => !isProcessAlive(instances[1].parent), 'restart executor reaped');
    const log = readFileSync(join(state, 'daemon.log'), 'utf8');
    assert.match(log, /pier.shutdown.complete/);
    assert.doesNotMatch(log, /EPIPE|ECONNRESET|EADDRINUSE/);
    await stop(pid);
  },
);

test(
  'terminal restart waits for readiness and preserves connect JSON, pairing and exit status',
  { timeout: 45_000 },
  async (t) => {
    const { state, port, pair, ready, cli, stop } = await setup(t);
    const initial = await pair();
    const { stdout, stderr } = await cli('connect', '--restart');
    assert.equal(stderr, '');
    const pid = readLiveDaemonPid(state);
    assert.ok(pid);
    assert.notEqual(pid, initial.daemon.pid);
    assert.equal(isProcessAlive(initial.daemon.pid), false);
    assert.deepEqual(JSON.parse(stdout), {
      daemon: { running: true, started: true, pid, port, logFile: join(state, 'daemon.log') },
      workspace: initial.workspace,
    });
    await ready();
    await stop(pid);
    assert.match(readFileSync(join(state, 'daemon.log'), 'utf8'), /pier.shutdown.complete/);
  },
);

test(
  'a process ignoring POSIX SIGTERM retains ownership and excludes concurrent launch and stop',
  { skip: process.platform === 'win32', timeout: 30_000 },
  async (t) => {
    const { state, port, cli, json } = await setup(t);
    const old = spawn(
      process.execPath,
      [
        '-e',
        `
    process.on('SIGTERM', () => process.send('stopping'));
    process.send('ready');
    setInterval(() => {}, 60_000);
  `,
      ],
      { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
    );
    try {
      await once(old, 'message');
      assert.ok(old.pid);
      await writeFile(join(state, 'daemon.pid'), String(old.pid));
      const stopping = once(old, 'message', { signal: AbortSignal.timeout(10_000) });
      const failed = assert.rejects(cli('connect', '--restart'), { code: 1, stderr: /退出超时/ });
      await stopping;
      await assert.rejects(
        ensureBackgroundDaemon(entry, { stateDir: state, port }),
        /操作正在执行/,
      );
      await assert.rejects(cli('disconnect', '--stop'), { code: 1, stderr: /操作正在执行/ });
      await failed;
      assert.equal(readLiveDaemonPid(state), old.pid);
    } finally {
      const exit = once(old, 'exit');
      old.kill('SIGKILL');
      await exit;
    }
    assert.equal((await json('disconnect', '--stop')).daemonStopped, false);
    assert.equal(existsSync(join(state, 'daemon.pid')), false);
  },
);

test(
  'an unmanaged listener is never adopted or stopped by restart',
  { timeout: 30_000 },
  async (t) => {
    const { state, port, cli } = await setup(t);
    let status = 200;
    const server = createHttpServer((_req, res) => {
      res.writeHead(status);
      res.end();
    }).listen(port, '127.0.0.1');
    await once(server, 'listening');
    try {
      await assert.rejects(cli('connect', '--restart'), {
        code: 1,
        stdout: '',
        stderr: /非后台托管/,
      });
      status = 404;
      await assert.rejects(cli('connect', '--restart'), {
        code: 1,
        stdout: '',
        stderr: /EADDRINUSE/,
      });
      assert.equal(server.listening, true);
      assert.equal(existsSync(join(state, 'daemon.pid')), false);
    } finally {
      server.close();
      await once(server, 'close');
    }
  },
);

test(
  'startup failure reaps the child without publishing a PID or keeping the lock',
  { timeout: 30_000 },
  async (t) => {
    const { state, cli, json } = await setup(t);
    await writeFile(
      join(state, 'runtimes.json'),
      JSON.stringify([{ module: fixture, options: { failStartup: true } }]),
    );
    await assert.rejects(cli('connect', '--restart'), {
      code: 1,
      stdout: '',
      stderr: /intentional runtime startup failure/,
    });
    const { pid, parent } = JSON.parse(readFileSync(join(state, 'instances'), 'utf8'));
    assert.equal(isProcessAlive(pid), false);
    await until(() => !isProcessAlive(parent), 'failed executor reaped');
    assert.equal(existsSync(join(state, 'daemon.pid')), false);
    assert.equal(existsSync(join(state, 'daemon.pid.tmp')), false);
    assert.deepEqual(await json('disconnect', '--stop'), {
      ok: true,
      disconnected: false,
      daemonStopped: false,
    });
  },
);
