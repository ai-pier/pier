import { windowsServeEntry } from '../apps/daemon/src/daemon-owner.ts';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve, win32 } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import {
  daemonPaths,
  ensureBackgroundDaemon,
  isLocalDaemonReachable,
  isProcessAlive,
  readLiveDaemonPid,
  stopBackgroundDaemon,
} from '../apps/daemon/src/daemon-control.ts';
import { restartCommand, restartWithIpc } from '../apps/daemon/src/daemon-restart.ts';
import { runNpm } from '../apps/daemon/src/npm-command.ts';
import {
  compareReferences,
  skillPathKey,
  syncBundleReferences,
  validateSkillReferencePath,
  writeSkillFile,
} from '../apps/daemon/src/skill-disk.ts';
import {
  listenForWindowsShutdown,
  requestWindowsShutdown,
  windowsDaemon,
} from '../apps/daemon/src/windows-shutdown.ts';

const run = promisify(execFile);
const entry = resolve('apps/daemon/src/cli.ts');
const installer = resolve('packages/setup/install.ps1');
const setup: {
  checkPlatform(platform: string, arch?: string): { supported: boolean };
  runSetupCli(args: string[], env: NodeJS.ProcessEnv, deps: Record<string, unknown>): number;
  detectLocalRuntimes(options: Record<string, unknown>): { detected: string[] };
} = await import(new URL('../packages/setup/bin/pier-setup.mjs', import.meta.url).href);

async function temporary(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pier windows 测试-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('install.ps1 stays ASCII and PowerShell 5.1 compatible with pinned x64 and arm64 downloads', () => {
  const source = readFileSync(installer, 'utf8');
  assert.match(source, /^#Requires -Version 5\.1/);
  assert.doesNotMatch(
    source,
    /[^\x00-\x7f]|\?\?|\?\.|&&|\|\||\s\?\s|\?\[|ForEach-Object\s+-Parallel/i,
  );
  assert.match(source, /node-v\$nodeVersion-win-\$arch/);
  assert.match(source, /x64\s+= '[\da-f]{64}'/);
  assert.match(source, /arm64\s+= '[\da-f]{64}'/);
  assert.match(source, /SHASUMS256\.txt/);
  assert.match(
    source,
    /SHA256\]::Create\(\)[\s\S]+Get-Sha256Hex \$archive[\s\S]+Expand-ZipArchive \$archive \$stage/,
  );
  assert.match(source, /\$env:LOCALAPPDATA 'ai-pier'/);
  assert.match(source, /DoNotExpandEnvironmentNames/);
  assert.doesNotMatch(source, /LocalMachine|Set-ExecutionPolicy|\bsetx\s+PATH/i);
});

test('Windows setup selects the native architecture and user profile, never the shell HOME', () => {
  for (const arch of [undefined, 'x64', 'arm64'])
    assert.ok(setup.checkPlatform('win32', arch).supported);
  assert.equal(setup.checkPlatform('win32', 'ia32').supported, false);
  const home = 'C:\\Users\\A B';
  const result = setup.detectLocalRuntimes({
    platform: 'win32',
    env: { USERPROFILE: home, HOME: '/wrong' },
    pathExists: (path: string) => path === win32.join(home, '.codex'),
    commandExists: () => false,
  });
  assert.deepEqual(result.detected, ['codex']);
  assert.equal(skillPathKey('C:\\Users\\A', 'win32'), skillPathKey('c:\\users\\a', 'win32'));
  for (const bad of ['C:relative', 'ref.md:stream', 'a/con.txt', 'space /x', 'a./b', 'a\\b'])
    assert.throws(() => validateSkillReferencePath(bad, 'win32'), /Invalid plugin skill reference/);
});

test('Windows setup uses the isolated Node, forwards pairing once and surfaces restart failure', () => {
  const root = 'C:\\Users\\Test User\\AppData\\Local\\ai-pier';
  const nodeBin = win32.join(root, 'node', 'node.exe');
  const cliBin = win32.join(root, 'release', 'cli.js');
  const registry = 'https://registry.example.org/';
  const hub = 'https://hub.example.com/workspace';
  const name = 'Office & Lab (PC)';
  for (const failed of [false, true]) {
    const calls: string[][] = [];
    let stdout = '';
    const result = setup.runSetupCli(
      [
        '--json',
        '--upgrade',
        '--hub',
        hub,
        '--pair',
        'PAIR-CODE',
        '--name',
        name,
        '--registry',
        registry,
        '--plugins',
        'matters',
        '--runtimes',
        'codex',
      ],
      { Path: 'C:\\Windows', LOCALAPPDATA: win32.dirname(root) },
      {
        platform: 'win32',
        arch: 'arm64',
        stdout: {
          write(value: string) {
            stdout += value;
          },
        },
        stderr: {
          write(value: string) {
            assert.fail(value);
          },
        },
        spawnSync(
          cmd: string,
          args: string[],
          opts: { windowsHide: boolean; shell?: boolean; env: NodeJS.ProcessEnv },
        ) {
          assert.equal(opts.windowsHide, true);
          assert.ok(!opts.shell);
          if (cmd === 'powershell.exe') {
            assert.ok(args.includes(installer) && args.includes('--install-only'));
            assert.ok(!args.includes('PAIR-CODE'));
            assert.equal(opts.env.PIER_NPM_REGISTRY, registry);
            assert.equal(opts.env.PIER_CLI_VERSION, 'latest');
            writeFileSync(
              opts.env.PIER_SETUP_META_FILE!,
              JSON.stringify({ nodeBin, cliBin, installRoot: root }),
            );
          } else {
            assert.equal(cmd, nodeBin);
            assert.equal(args[0], cliBin);
            assert.equal(opts.env.PATH, win32.dirname(nodeBin) + ';C:\\Windows');
            assert.equal(opts.env.PIER_SETUP_META_FILE, undefined);
            calls.push(args.slice(1));
            if (failed && args[1] === 'connect') return { status: 1, stderr: 'restart refused' };
          }
          return { status: 0, stdout: '', stderr: '' };
        },
      },
    );
    assert.equal(result, failed ? 1 : 0);
    const report = JSON.parse(stdout);
    assert.equal(report.ok, !failed);
    if (failed) assert.match(report.error, /restart refused/);
    assert.deepEqual(calls, [
      ['runtime', 'add', 'codex', '--upgrade', '--registry', registry],
      ['plugin', 'add', 'matters', '--upgrade', '--registry', registry],
      ['skill', 'install', '--target', 'all'],
      ['connect', '--hub', hub, '--pair', 'PAIR-CODE', '--name', name, '--restart'],
    ]);
  }
});

test('Skill copies replace files atomically, normalize CRLF and detect body-only drift', async (t) => {
  const home = await temporary(t);
  const env = {
    ...process.env,
    USERPROFILE: home,
    HOME: process.platform === 'win32' ? join(home, 'wrong') : home,
    PIER_STATE_DIR: join(home, 'state'),
    PIER_PORT: '1',
    PIER_SKILL_ROOTS: join(home, '.agents', 'skills') + ', ' + join(home, 'custom'),
    PIER_PLUGINS: '',
  };
  const cli = async (...args: string[]) =>
    JSON.parse((await run(process.execPath, [entry, 'skill', ...args], { env })).stdout);
  const { installed } = await cli('install', '--target', 'all');
  const expected = ['.agents', '.claude', '.codex'].map((name) =>
    join(home, name, 'skills', 'ai-pier', 'SKILL.md'),
  );
  assert.deepEqual(installed, [...expected, join(home, 'custom', 'ai-pier', 'SKILL.md')]);
  const file = expected[0];
  assert.ok((await lstat(file)).isFile());
  const original = await readFile(file, 'utf8');
  await writeFile(file, original.replaceAll('\n', '\r\n'));
  assert.equal((await cli('status')).upToDate, true);
  await writeFile(file, original + 'body changed');
  assert.equal((await cli('status')).upToDate, false);
  const old = join(home, 'old.md');
  await link(file, old);
  await cli('install');
  assert.equal(await readFile(old, 'utf8'), original + 'body changed');
  assert.equal((await cli('status')).upToDate, true);
  const plugin = join(home, 'plugin');
  const refs = { 'docs/guide.md': 'one\ntwo' };
  await syncBundleReferences(plugin, refs);
  const guide = join(plugin, 'references', 'docs', 'guide.md');
  await writeFile(guide, 'one\r\ntwo');
  assert.deepEqual(await compareReferences(plugin, refs), []);
  await writeFile(guide, 'changed');
  assert.deepEqual(await compareReferences(plugin, refs), ['references/docs/guide.md']);
  await syncBundleReferences(plugin, {});
  assert.ok(!existsSync(join(plugin, 'references')));
});

test('foreign junctions inside managed Skills cannot redirect writes or hide drift', async (t) => {
  const home = await temporary(t);
  const foreign = join(home, 'foreign');
  const root = join(home, 'skill');
  await mkdir(foreign);
  await mkdir(join(root, 'references'), { recursive: true });
  const junction = join(root, 'references', 'docs');
  await symlink(foreign, junction, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(writeSkillFile(join(junction, 'SKILL.md'), 'x'), /linked or non-regular/);
  await assert.rejects(syncBundleReferences(root, { 'docs/notes.md': 'x' }), /Unsafe Skill/);
  assert.deepEqual(await compareReferences(root, {}), ['references/docs']);
  assert.deepEqual(await readdir(foreign), []);
});

test('Windows shutdown requires a per-launch key and acknowledges a graceful close', async () => {
  let stopped = false;
  const control = await listenForWindowsShutdown(() => {
    stopped = true;
  });
  try {
    assert.equal(
      windowsDaemon.safeParse({ pid: -1, shutdownKey: control.shutdownKey }).success,
      false,
    );
    await assert.rejects(requestWindowsShutdown(randomUUID()));
    assert.equal(stopped, false);
    await requestWindowsShutdown(control.shutdownKey);
    assert.equal(stopped, true);
  } finally {
    control.close();
  }
});

async function isolatedDaemon(t: TestContext) {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier daemon 测试-'));
  t.after(async () => {
    await stopBackgroundDaemon(stateDir);
    await rm(stateDir, { recursive: true, force: true });
  });
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  assert.ok(address && typeof address === 'object');
  const { port } = address;
  assert.notEqual(port, 4477);
  probe.close();
  await once(probe, 'close');
  return { stateDir, port };
}

test(
  'detached Windows IPC executor replaces only a managed daemon, releases port and PID',
  { timeout: 45000 },
  async (t) => {
    const options = await isolatedDaemon(t);
    const { stateDir, port } = options;
    const { pidFile, logFile } = daemonPaths(stateDir);
    const self =
      process.platform === 'win32' ? { pid: process.pid, shutdownKey: randomUUID() } : process.pid;
    await writeFile(pidFile, JSON.stringify(self));
    try {
      await assert.rejects(stopBackgroundDaemon(stateDir), /PID/);
    } finally {
      await rm(pidFile);
    }
    const first = await ensureBackgroundDaemon(entry, options);
    assert.ok(first.started && first.pid);
    const log = openSync(logFile, 'a');
    try {
      const next = await restartWithIpc(entry, options, log);
      assert.notEqual(next.pid, first.pid);
      assert.equal(isProcessAlive(first.pid), false);
      assert.equal(readLiveDaemonPid(stateDir), next.pid);
      assert.equal(await isLocalDaemonReachable(port), true);
      assert.equal((await ensureBackgroundDaemon(entry, options)).started, false);
      assert.deepEqual(await stopBackgroundDaemon(stateDir), { stopped: true, pid: next.pid });
      assert.equal(isProcessAlive(next.pid), false);
      assert.equal(await isLocalDaemonReachable(port), false);
      assert.ok(!existsSync(pidFile));
    } finally {
      closeSync(log);
    }
  },
);

test(
  'a detached IPC restart finishes after the requesting process disconnects',
  { timeout: 30000 },
  async (t) => {
    const { stateDir, port } = await isolatedDaemon(t);
    const executor = spawn(process.execPath, [entry, restartCommand, '--execute'], {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      env: { ...process.env, PIER_STATE_DIR: stateDir, PIER_PORT: String(port) },
    });
    // After the parent closes IPC there is no reply channel to drain.
    const done = once(executor, 'exit');
    executor.disconnect();
    assert.equal((await done)[0], 0);
    assert.ok(readLiveDaemonPid(stateDir));
    assert.equal(await isLocalDaemonReachable(port), true);
  },
);

test(
  'Windows PowerShell 5.1 loads both the file and one-line bootstrap without a shell parser for arguments',
  { skip: process.platform !== 'win32' },
  async () => {
    const flags = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];
    const help = await run('powershell.exe', [...flags, '-File', installer, '--help']);
    assert.match(help.stdout, /--upgrade/);
    await assert.rejects(
      run(
        'powershell.exe',
        [
          ...flags,
          '-Command',
          '& ([scriptblock]::Create((Get-Content -Raw -LiteralPath $env:SCRIPT))) --pair CODE',
        ],
        { env: { ...process.env, SCRIPT: installer } },
      ),
      /--pair requires --hub/,
    );
  },
);

// Only a disposable Actions user may exercise real user PATH registration.
test(
  'Windows installer pairs via an offline CLI fixture and the installed pier.cmd uses the selected Node',
  { skip: process.platform !== 'win32' || process.env.GITHUB_ACTIONS !== 'true' },
  async (t) => {
    const root = await realpath(await temporary(t));
    const cli = join(root, 'apps', 'daemon', 'src');
    await mkdir(cli, { recursive: true });
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ name: '@ai-pier/cli', version: '1.0.0' }),
    );
    await writeFile(
      join(cli, 'cli.js'),
      `require('node:fs').writeFileSync(process.env.REPORT,JSON.stringify([process.execPath,...process.argv.slice(2)]));`,
    );
    const { stdout } = await runNpm(['pack', '--quiet', '--ignore-scripts'], { cwd: root });
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) {
      const lower = key.toLowerCase();
      if (lower === 'psmodulepath' || lower === 'localappdata') delete env[key];
    }
    env.LOCALAPPDATA = root;
    env.PIER_CLI_PACKAGE = join(root, stdout.trim());
    env.REPORT = join(root, 'calls.json');
    await run(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        resolve('tests/fixtures/windows-install.ps1'),
      ],
      { env, timeout: 60000 },
    );
  },
);

test('Windows owner checks preserve quoted Unicode paths and reject extra arguments', () => {
  const entry = String.raw`C:\Users\测试 用户\ai-pier\cli.js`;
  assert.equal(windowsServeEntry(`"C:\\Program Files\\node.exe" "${entry}" serve`), entry);
  assert.equal(windowsServeEntry('node.exe C:\\pier\\cli.js serve'), 'C:\\pier\\cli.js');
  assert.equal(windowsServeEntry(`node.exe "${entry}" --profile other serve`), undefined);
  assert.equal(windowsServeEntry(`node.exe "${entry}" serve --other`), undefined);
});

test(
  'Windows IPC carries a real upgrade plan through failed activation and verified recovery',
  { timeout: 45000 },
  async (t) => {
    const options = await isolatedDaemon(t);
    const { stateDir, port } = options;
    const first = await ensureBackgroundDaemon(entry, options);
    const candidate = join(stateDir, 'new 版本.mjs');
    await writeFile(candidate, 'process.exit(17)');
    const log = openSync(daemonPaths(stateDir).logFile, 'a');
    try {
      await assert.rejects(
        restartWithIpc(entry, options, log, { entry: candidate, version: '9.9.9' }),
        /已自动回退/,
      );
      const state = JSON.parse(await readFile(join(stateDir, 'upgrade-state.json'), 'utf8'));
      assert.equal(state.phase, 'rolled_back');
      assert.equal(state.targetVersion, '9.9.9');
      assert.notEqual(state.activePid, first.pid);
      assert.equal(state.activePid, readLiveDaemonPid(stateDir));
      assert.ok(await isLocalDaemonReachable(port));
    } finally {
      closeSync(log);
    }
  },
);
