import { randomUUID } from 'node:crypto';
import { saveUpgrade } from '../apps/daemon/src/upgrade-state.ts';
import { snapshotUpgrade } from '../apps/daemon/src/upgrade-snapshot.ts';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  ensureBackgroundDaemon,
  isProcessAlive,
  readLiveDaemonPid,
} from '../apps/daemon/src/daemon-control.ts';
import { createPierHub } from '../packages/hub/src/index.ts';

const run = promisify(execFile);
const entry = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));
const windowsControl = new URL('../apps/daemon/src/windows-shutdown.ts', import.meta.url).href;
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
    ...(process.platform === 'win32' && {
      SystemRoot: process.env.SystemRoot,
      TEMP: root,
      TMP: root,
    }),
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
  async function stop(pid: number, disconnected = true) {
    assert.deepEqual(await json('disconnect', '--stop'), {
      ok: true,
      disconnected,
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
  return { cli, json, state, port, hub, pair, ready, stop, origin, env };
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
    assert.doesNotMatch(
      log,
      /EPIPE|ECONNRESET|EADDRINUSE|database is not open|pier\.shutdown\.(?:failed|timeout|forced)/,
    );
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
  'a foreign PID in a stale pidfile receives neither TERM nor KILL',
  { timeout: 30_000 },
  async (t) => {
    const { state, cli, json } = await setup(t);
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
      await writeFile(
        join(state, 'daemon.pid'),
        JSON.stringify(
          process.platform === 'win32' ? { pid: old.pid, shutdownKey: randomUUID() } : old.pid,
        ),
      );
      let signalled = false;
      old.once('message', () => {
        signalled = true;
      });
      await assert.rejects(cli('connect', '--restart'), { code: 1, stderr: /无法确认托管身份/ });
      assert.equal(signalled, false);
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

test(
  'a managed daemon ignoring graceful shutdown is reaped before its replacement takes the port',
  { timeout: 45000 },
  async (t) => {
    const { state, port, cli, ready, stop } = await setup(t);
    const stuck = join(state, 'stuck.mjs');
    await writeFile(
      stuck,
      `
    import {createServer} from 'node:http';
    import {writeFileSync} from 'node:fs';
    const ignore=()=>writeFileSync(process.env.PIER_STATE_DIR+'/draining','yes');
    process.on('SIGTERM',ignore);
    const control=process.platform==='win32'?await (await import(${JSON.stringify(windowsControl)})).listenForWindowsShutdown(ignore):undefined;
    createServer((_,res)=>res.end('ok')).listen(+process.env.PIER_PORT,'127.0.0.1',()=>process.send({type:'pier.ready',shutdownKey:control?.shutdownKey}));
  `,
    );
    const old = await ensureBackgroundDaemon(stuck, { stateDir: state, port });
    assert.ok(old.pid);
    const replacement = cli('connect', '--restart');
    await until(() => existsSync(join(state, 'draining')), 'graceful stop request');
    await assert.rejects(ensureBackgroundDaemon(entry, { stateDir: state, port }), /操作正在执行/);
    await assert.rejects(cli('disconnect', '--stop'), { code: 1, stderr: /操作正在执行/ });
    const result = JSON.parse((await replacement).stdout);
    assert.notEqual(result.daemon.pid, old.pid);
    assert.equal(isProcessAlive(old.pid), false);
    assert.match(readFileSync(join(state, 'daemon.log'), 'utf8'), /pier.shutdown.forced/);
    await ready();
    await stop(result.daemon.pid, false);
  },
);

for (const mode of ['crash', 'unhealthy', 'flash'] as const) {
  test(
    'guard restores the previous entry, plugins and node after ' + mode,
    { timeout: 40_000 },
    async (t) => {
      const { state, cli, pair, hub, ready, stop, json, origin } = await setup(t);
      const plugins = join(state, 'plugins.json');
      await writeFile(plugins, '[]\n', { mode: 0o600 });
      const initial = await pair();
      const candidate = join(state, 'candidate.mjs');
      await writeFile(
        candidate,
        `
    import {createServer} from 'node:http';
    import {writeFileSync} from 'node:fs';
    writeFileSync(process.env.PIER_STATE_DIR+'/plugins.json','broken');
    const mode=${JSON.stringify(mode)};
    if(mode==='crash')process.exit(2);
    const control=process.platform==='win32'?await (await import(${JSON.stringify(windowsControl)})).listenForWindowsShutdown(()=>setTimeout(()=>process.exit(0),50)):undefined;
    createServer((req,res)=>{
      res.statusCode=mode==='unhealthy'?503:200;
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify({failures:[]}));
      if(mode==='flash' && req.url==='/api/plugins/diagnostics')setTimeout(()=>process.exit(3),350);
    }).listen(+process.env.PIER_PORT,'127.0.0.1',()=>{
      process.send({type:'pier.ready',shutdownKey:control?.shutdownKey});
    });
  `,
      );
      const failure = assert.rejects(
        cli('upgrade', '--entry', candidate, '--target-version', '9.9.9'),
        { code: 1, stderr: /已自动回退/ },
      );
      await until(
        async () =>
          (await hub.listDevices()).some((d) => !d.online && d.maintenance?.state === 'upgrading'),
        'persistent offline maintenance notice',
      );
      const api = await fetch(origin + '/api/devices', {
        headers: { authorization: 'Bearer ' + hub.masterToken },
      });
      const device = (await api.json()).devices[0];
      assert.equal(device.maintenance.state, 'upgrading');
      assert.equal(device.maintenance.targetVersion, '9.9.9');
      assert.equal(device.online, false);
      await failure;
      await ready();
      const stateData = JSON.parse(readFileSync(join(state, 'upgrade-state.json'), 'utf8'));
      assert.equal(stateData.phase, 'rolled_back');
      assert.equal(stateData.rollbackVersion, initialVersion());
      assert.match(
        stateData.lastError,
        mode === 'crash' ? /startup/ : mode === 'unhealthy' ? /health probe/ : /exited/,
      );
      assert.equal(stateData.activePid, readLiveDaemonPid(state));
      assert.notEqual(stateData.activePid, initial.daemon.pid);
      assert.equal(readFileSync(plugins, 'utf8'), '[]\n');
      assert.equal((await json('devices')).maintenance.state, 'rolled_back');
      assert.match((await json('doctor')).maintenance.message, /已自动回退/);
      await until(
        async () =>
          (await hub.listDevices()).some((d) => d.online && d.maintenance?.state === 'rolled_back'),
        'rollback notice',
      );
      await stop(stateData.activePid);
    },
  );
}
function initialVersion(): string {
  return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
}

test(
  'a fresh CLI recovers an interrupted install from its persisted snapshot before loading broken extensions',
  { timeout: 30000 },
  async (t) => {
    const { state, json, cli, ready } = await setup(t);
    const plugins = join(state, 'plugins.json');
    await writeFile(plugins, '[]\n', { mode: 0o600 });
    await snapshotUpgrade(state, entry, initialVersion());
    const startedAt = new Date().toISOString();
    saveUpgrade(state, {
      kind: 'upgrade',
      phase: 'installing',
      fromVersion: initialVersion(),
      targetVersion: '3.0.0',
      startedAt,
      updatedAt: startedAt,
      lastError: null,
      rollbackVersion: null,
      activePid: null,
      expectedReturnSec: 180,
    });
    await writeFile(plugins, 'broken');
    await writeFile(join(state, 'runtimes.json'), 'broken');
    await assert.rejects(cli('doctor'), { code: 1, stdout: /升级中/ });
    await assert.rejects(cli('connect'), { code: 1, stderr: /interrupted upgrade/ });
    await ready();
    assert.equal(readFileSync(plugins, 'utf8'), '[]\n');
    assert.equal(existsSync(join(state, 'runtimes.json')), false);
    assert.equal((await json('status')).maintenance.state, 'rolled_back');
    assert.equal((await json('disconnect', '--stop')).daemonStopped, true);
  },
);

test(
  'successful candidate rejoins without a stale lease and the completed state owns its pid',
  { timeout: 30000 },
  async (t) => {
    const { state, pair, json, ready, stop, hub } = await setup(t);
    const initial = await pair();
    const next = await json('upgrade', '--entry', entry, '--target-version', initialVersion());
    assert.notEqual(next.pid, initial.daemon.pid);
    await ready();
    const stateData = JSON.parse(readFileSync(join(state, 'upgrade-state.json'), 'utf8'));
    assert.equal(stateData.phase, 'completed');
    assert.equal(stateData.activePid, next.pid);
    const [device] = await hub.listDevices();
    assert.ok(device.online);
    assert.equal(device.maintenance, undefined);
    assert.equal((await json('devices')).maintenance, undefined);
    await stop(next.pid);
  },
);

test(
  'global upgrade restores deleted CLI package, relative npm link and runtime packages without registry access',
  { skip: process.platform === 'win32', timeout: 35_000 },
  async (t) => {
    const { state, ready, stop, env } = await setup(t);
    const bin = join(state, 'prefix/bin');
    const modules = join(state, 'prefix/lib/node_modules');
    const pkg = join(modules, '@ai-pier/cli');
    const runtime = join(state, 'runtime-packages');
    await mkdir(join(pkg, 'apps/daemon/src'), { recursive: true });
    await mkdir(bin, { recursive: true });
    await mkdir(runtime);
    await writeFile(join(runtime, 'marker'), 'original');
    await writeFile(
      join(pkg, 'package.json'),
      JSON.stringify({ name: '@ai-pier/cli', type: 'module', version: initialVersion() }),
    );
    const wrapper = 'await import(' + JSON.stringify(pathToFileURL(entry).href) + ');';
    await writeFile(join(pkg, 'apps/daemon/src/cli.js'), wrapper);
    const pier = join(bin, 'pier');
    await symlink('../lib/node_modules/@ai-pier/cli/apps/daemon/src/cli.js', pier);
    await writeFile(
      join(bin, 'npm'),
      `#!/usr/bin/env node
      import {rmSync} from 'node:fs';
      if(process.argv.slice(2).join(' ')==='root -g')console.log(${JSON.stringify(modules)});
      else if(process.argv[2]==='install' && process.argv.at(-1)==='@ai-pier/cli@9.9.9'){
        for(const path of ${JSON.stringify([pier, pkg, runtime])})rmSync(path,{recursive:true});
        process.exit(9);
      }else process.exit(10);
    `,
      { mode: 0o755 },
    );
    const invoke = (...args: string[]) =>
      run(process.execPath, [pier, ...args], {
        env: { ...env, PATH: bin + ':' + env.PATH },
        timeout: 30000,
      });
    const before = JSON.parse((await invoke('connect')).stdout).daemon.pid;
    await assert.rejects(invoke('upgrade', '--target-version', '9.9.9'), {
      code: 1,
      stderr: /已自动回退/,
    });
    await ready();
    assert.equal(readFileSync(pier, 'utf8'), wrapper);
    assert.equal(readFileSync(join(runtime, 'marker'), 'utf8'), 'original');
    const current = JSON.parse(readFileSync(join(state, 'upgrade-state.json'), 'utf8'));
    assert.equal(current.phase, 'rolled_back');
    assert.notEqual(current.activePid, before);
    assert.equal(current.activePid, readLiveDaemonPid(state));
    assert.equal(current.lastError, 'installing: installation failed');
    await stop(current.activePid, false);
  },
);
