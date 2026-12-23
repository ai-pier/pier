import assert from 'node:assert/strict';
import { execFile, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  detectHeadlessReason,
  formatBrowserFallbackHint,
  isSshSession,
  isWslEnvironment,
  openUrlInBrowser,
  resolveOpenOptions,
} from '../apps/daemon/src/browser-open.ts';

const execFileAsync = promisify(execFile);
const cliPath = 'apps/daemon/src/cli.ts';

interface FakeChildProcess extends EventEmitter {
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  unreffed: boolean;
  unref: () => void;
  stdin: null;
  stdout: null;
  stderr: null;
}

function createFakeChild(
  init: { exitCode?: number | null; signalCode?: NodeJS.Signals | null } = {},
): FakeChildProcess {
  const emitter = new EventEmitter() as FakeChildProcess;
  emitter.exitCode = init.exitCode ?? null;
  emitter.signalCode = init.signalCode ?? null;
  emitter.unreffed = false;
  emitter.unref = () => {
    emitter.unreffed = true;
  };
  emitter.stdin = null;
  emitter.stdout = null;
  emitter.stderr = null;
  return emitter;
}

function buildCleanCliEnv(stateDir: string, port: number): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PIER_STATE_DIR: stateDir,
    PIER_PORT: String(port),
  };
  delete env.DISPLAY;
  delete env.WAYLAND_DISPLAY;
  delete env.SSH_CONNECTION;
  delete env.SSH_TTY;
  delete env.SSH_CLIENT;
  delete env.WSL_DISTRO_NAME;
  delete env.WSL_INTEROP;
  return env;
}

test('browser-open unit: headless & SSH detection across platforms', () => {
  assert.equal(isSshSession({}), false);
  assert.equal(isSshSession({ SSH_CONNECTION: '   ' }), false);
  assert.equal(isSshSession({ SSH_CONNECTION: '198.51.100.1 12345 198.51.100.2 22' }), true);
  assert.equal(isSshSession({ SSH_TTY: '/dev/pts/0' }), true);
  assert.equal(isSshSession({ SSH_CLIENT: '198.51.100.1 12345 22' }), true);

  // Linux without DISPLAY or WAYLAND_DISPLAY -> no-display
  assert.equal(detectHeadlessReason('linux', {}), 'no-display');
  assert.equal(detectHeadlessReason('linux', { DISPLAY: '  ', WAYLAND_DISPLAY: '' }), 'no-display');

  // Linux with DISPLAY or WAYLAND_DISPLAY -> GUI available
  assert.equal(detectHeadlessReason('linux', { DISPLAY: ':0' }), undefined);
  assert.equal(detectHeadlessReason('linux', { WAYLAND_DISPLAY: 'wayland-0' }), undefined);

  // SSH on any platform (even with DISPLAY set) -> ssh-session
  assert.equal(
    detectHeadlessReason('linux', { DISPLAY: ':0', SSH_CONNECTION: '1.2.3.4 1 5.6.7.8 22' }),
    'ssh-session',
  );
  assert.equal(detectHeadlessReason('darwin', { SSH_TTY: '/dev/ttys001' }), 'ssh-session');
  assert.equal(detectHeadlessReason('win32', { SSH_CLIENT: '1.2.3.4 1 22' }), 'ssh-session');

  // macOS & Windows without SSH -> GUI available
  assert.equal(detectHeadlessReason('darwin', {}), undefined);
  assert.equal(detectHeadlessReason('win32', {}), undefined);

  // WSL on Linux (without DISPLAY, non-SSH) preserves WSL -> Windows browser interop
  assert.equal(isWslEnvironment('linux', { WSL_DISTRO_NAME: 'Ubuntu' }), true);
  assert.equal(isWslEnvironment('linux', { WSL_INTEROP: '/run/WSL/1_interop' }), true);
  assert.equal(isWslEnvironment('linux', { WSL_DISTRO_NAME: '   ' }), false);
  assert.equal(isWslEnvironment('darwin', { WSL_DISTRO_NAME: 'Ubuntu' }), false);
  assert.equal(detectHeadlessReason('linux', { WSL_DISTRO_NAME: 'Ubuntu' }), undefined);
  assert.equal(detectHeadlessReason('linux', { WSL_INTEROP: '/run/WSL/1_interop' }), undefined);
  assert.equal(
    detectHeadlessReason('linux', {
      WSL_DISTRO_NAME: 'Ubuntu',
      SSH_CONNECTION: '198.51.100.1 12345 198.51.100.2 22',
    }),
    'ssh-session',
  );

  // Default open options: non-WSL Linux pins system xdg-open; WSL/macOS/Windows use native open defaults
  assert.deepEqual(resolveOpenOptions('linux', { DISPLAY: ':0' }), { app: { name: 'xdg-open' } });
  assert.equal(resolveOpenOptions('linux', { WSL_DISTRO_NAME: 'Ubuntu' }), undefined);
  assert.equal(resolveOpenOptions('linux', { WSL_INTEROP: '/run/WSL/1_interop' }), undefined);
  assert.equal(resolveOpenOptions('darwin', {}), undefined);
  assert.equal(resolveOpenOptions('win32', {}), undefined);
});

test('browser-open unit: launch error, immediate non-zero exit, signal exit, exit 0, and settle timeout', async () => {
  let launchCalls = 0;

  // Headless never calls launch
  const noDisplay = await openUrlInBrowser('http://127.0.0.1:45100/?open=1#invite=secret', {
    platform: 'linux',
    env: {},
    launch: async () => {
      launchCalls += 1;
      return createFakeChild() as unknown as ChildProcess;
    },
  });
  assert.deepEqual(noDisplay, { opened: false, reason: 'no-display' });
  assert.equal(launchCalls, 0);

  // WSL without DISPLAY (non-SSH) proceeds to launch instead of no-display short-circuit
  let wslLaunchCalls = 0;
  const wslLaunch = await openUrlInBrowser('http://127.0.0.1:45100/?open=1', {
    platform: 'linux',
    env: { WSL_DISTRO_NAME: 'Ubuntu' },
    launch: async (_url, platform, env) => {
      wslLaunchCalls += 1;
      assert.equal(resolveOpenOptions(platform, env), undefined);
      return createFakeChild({ exitCode: 0 }) as unknown as ChildProcess;
    },
  });
  assert.deepEqual(wslLaunch, { opened: true });
  assert.equal(wslLaunchCalls, 1);

  // WSL over SSH still short-circuits to ssh-session without calling launch
  const wslSsh = await openUrlInBrowser('http://127.0.0.1:45100/?open=1', {
    platform: 'linux',
    env: {
      WSL_DISTRO_NAME: 'Ubuntu',
      SSH_CONNECTION: '198.51.100.1 54321 198.51.100.2 22',
    },
    launch: async () => {
      wslLaunchCalls += 1;
      return createFakeChild({ exitCode: 0 }) as unknown as ChildProcess;
    },
  });
  assert.deepEqual(wslSsh, { opened: false, reason: 'ssh-session' });
  assert.equal(wslLaunchCalls, 1);

  // ENOENT spawn error
  const enoent = await openUrlInBrowser('http://127.0.0.1:45100/?open=1#invite=secret', {
    platform: 'linux',
    env: { DISPLAY: ':0' },
    launch: async () => {
      const err = new Error('spawn xdg-open ENOENT') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    },
  });
  assert.equal(enoent.opened, false);
  assert.equal(enoent.reason, 'spawn-error');
  if (!enoent.opened && enoent.reason === 'spawn-error') {
    assert.equal(enoent.code, 'ENOENT');
    const hint = formatBrowserFallbackHint(enoent, { port: 45100, isLoopback: true });
    assert.match(hint, /未找到浏览器打开命令/);
    assert.doesNotMatch(hint, /secret/);
  }

  // Already exited non-zero before settle attaches
  const alreadyFailed = await openUrlInBrowser('http://127.0.0.1:45100/?open=1', {
    platform: 'linux',
    env: { DISPLAY: ':0' },
    launch: async () => createFakeChild({ exitCode: 3 }) as unknown as ChildProcess,
  });
  assert.deepEqual(alreadyFailed, {
    opened: false,
    reason: 'launch-failed',
    exitCode: 3,
    signal: null,
  });

  // Asynchronous non-zero exit within settle window
  const asyncFailed = await openUrlInBrowser('http://127.0.0.1:45100/?open=1', {
    platform: 'linux',
    env: { DISPLAY: ':0' },
    settleMs: 200,
    launch: async () => {
      const child = createFakeChild();
      setTimeout(() => {
        child.exitCode = 4;
        child.emit('exit', 4, null);
      }, 15);
      return child as unknown as ChildProcess;
    },
  });
  assert.deepEqual(asyncFailed, {
    opened: false,
    reason: 'launch-failed',
    exitCode: 4,
    signal: null,
  });

  // Killed by signal within settle window
  const signalFailed = await openUrlInBrowser('http://127.0.0.1:45100/?open=1', {
    platform: 'darwin',
    env: {},
    settleMs: 200,
    launch: async () => {
      const child = createFakeChild();
      setTimeout(() => {
        child.signalCode = 'SIGTERM';
        child.emit('exit', null, 'SIGTERM');
      }, 15);
      return child as unknown as ChildProcess;
    },
  });
  assert.deepEqual(signalFailed, {
    opened: false,
    reason: 'launch-failed',
    exitCode: null,
    signal: 'SIGTERM',
  });

  // Exit 0 -> opened: true
  const fastSuccess = await openUrlInBrowser('http://127.0.0.1:45100/?open=1', {
    platform: 'linux',
    env: { DISPLAY: ':0' },
    settleMs: 200,
    launch: async () => {
      const child = createFakeChild();
      setTimeout(() => {
        child.exitCode = 0;
        child.emit('exit', 0, null);
      }, 10);
      return child as unknown as ChildProcess;
    },
  });
  assert.deepEqual(fastSuccess, { opened: true });

  // Long-running browser stays alive past settle window -> opened: true and unref called
  let longChild: FakeChildProcess | undefined;
  const longRunning = await openUrlInBrowser('http://127.0.0.1:45100/?open=1', {
    platform: 'linux',
    env: { DISPLAY: ':0' },
    settleMs: 40,
    launch: async () => {
      longChild = createFakeChild();
      return longChild as unknown as ChildProcess;
    },
  });
  assert.deepEqual(longRunning, { opened: true });
  assert.equal(longChild?.unreffed, true);
});

test(
  'pier open CLI: headless Linux, SSH, missing/failing xdg-open fallback, --print, and GUI success',
  { skip: process.platform !== 'linux' },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-open-headless-'));
    t.after(async () => {
      await rm(root, { recursive: true, force: true });
    });

    const stateDir = join(root, 'state');
    const port = 45777;
    const baseEnv = buildCleanCliEnv(stateDir, port);

    // Helper: create a temp bin directory with a custom xdg-open script
    const makeBinDir = async (name: string, script?: string) => {
      const dir = join(root, name);
      await mkdir(dir, { recursive: true });
      if (script !== undefined) {
        const bin = join(dir, 'xdg-open');
        await writeFile(bin, script, 'utf8');
        await chmod(bin, 0o755);
      }
      return dir;
    };

    // (a) Linux without DISPLAY / WAYLAND_DISPLAY: auto-prints URL, does NOT invoke xdg-open
    const sentinelMarker = join(root, 'sentinel-called.txt');
    const sentinelBin = await makeBinDir(
      'bin-sentinel',
      `#!/bin/sh\necho "$1" > "${sentinelMarker}"\nexit 0\n`,
    );
    const noDisplayEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      PATH: `${sentinelBin}:${baseEnv.PATH ?? '/usr/bin:/bin'}`,
    };
    for (const args of [['open'], ['open', '--local']]) {
      const res = await execFileAsync(process.execPath, [cliPath, ...args], { env: noDisplayEnv });
      const parsed = new URL(res.stdout.trim());
      assert.equal(parsed.origin, `http://127.0.0.1:${port}`);
      assert.equal(parsed.searchParams.get('open'), '1');
      assert.ok(new URLSearchParams(parsed.hash.slice(1)).get('invite'));
      assert.match(res.stderr, /DISPLAY\/WAYLAND_DISPLAY/);
      assert.match(res.stderr, new RegExp(`ssh -N -L ${port}:127\\.0\\.0\\.1:${port}`));
      assert.equal(res.stderr.trim().split('\n').length, 1);
      assert.equal(existsSync(sentinelMarker), false, 'headless open must not invoke xdg-open');
    }

    // (b) SSH session (even when DISPLAY is set): auto-prints URL, does NOT invoke xdg-open
    for (const sshEnvPatch of [
      { SSH_CONNECTION: '198.51.100.10 54321 198.51.100.20 22' },
      { SSH_TTY: '/dev/pts/1' },
      { SSH_CLIENT: '198.51.100.10 54321 22' },
    ]) {
      const sshRes = await execFileAsync(process.execPath, [cliPath, 'open'], {
        env: {
          ...noDisplayEnv,
          DISPLAY: ':0',
          ...sshEnvPatch,
        },
      });
      const sshUrl = new URL(sshRes.stdout.trim());
      assert.equal(sshUrl.origin, `http://127.0.0.1:${port}`);
      assert.equal(sshUrl.searchParams.get('open'), '1');
      assert.ok(new URLSearchParams(sshUrl.hash.slice(1)).get('invite'));
      assert.match(sshRes.stderr, /SSH/);
      assert.match(sshRes.stderr, new RegExp(`ssh -N -L ${port}:127\\.0\\.0\\.1:${port}`));
      assert.equal(sshRes.stderr.trim().split('\n').length, 1);
      assert.equal(existsSync(sentinelMarker), false, 'SSH open must not invoke xdg-open');
    }

    // SSH with non-loopback --origin prints URL and SSH hint without localhost forwarding hint
    const sshHttpsRes = await execFileAsync(
      process.execPath,
      [cliPath, 'open', '--origin', 'https://pier.example'],
      {
        env: {
          ...noDisplayEnv,
          DISPLAY: ':0',
          SSH_CONNECTION: '198.51.100.10 54321 198.51.100.20 22',
        },
      },
    );
    assert.equal(new URL(sshHttpsRes.stdout.trim()).origin, 'https://pier.example');
    assert.match(sshHttpsRes.stderr, /SSH/);
    assert.doesNotMatch(sshHttpsRes.stderr, /ssh -N -L/);

    // (c1) DISPLAY set, xdg-open missing (ENOENT): auto-falls back to printing URL
    const emptyBin = await makeBinDir('bin-empty');
    const enoentRes = await execFileAsync(process.execPath, [cliPath, 'open'], {
      env: {
        ...baseEnv,
        DISPLAY: ':0',
        PATH: emptyBin,
      },
    });
    const enoentUrl = new URL(enoentRes.stdout.trim());
    const enoentInvite = new URLSearchParams(enoentUrl.hash.slice(1)).get('invite');
    assert.equal(enoentUrl.origin, `http://127.0.0.1:${port}`);
    assert.ok(enoentInvite);
    assert.match(enoentRes.stderr, /未找到浏览器打开命令/);
    assert.equal(enoentRes.stderr.includes(enoentInvite), false);
    assert.equal(enoentRes.stderr.trim().split('\n').length, 1);

    // (c2) DISPLAY set, xdg-open immediately exits non-zero (code 3): auto-falls back to printing URL
    const failingBin = await makeBinDir('bin-fail', '#!/bin/sh\nexit 3\n');
    const failRes = await execFileAsync(process.execPath, [cliPath, 'open'], {
      env: {
        ...baseEnv,
        DISPLAY: ':0',
        PATH: `${failingBin}:${baseEnv.PATH ?? '/usr/bin:/bin'}`,
      },
    });
    const failUrl = new URL(failRes.stdout.trim());
    const failInvite = new URLSearchParams(failUrl.hash.slice(1)).get('invite');
    assert.equal(failUrl.origin, `http://127.0.0.1:${port}`);
    assert.ok(failInvite);
    assert.match(failRes.stderr, /退出码 3/);
    assert.equal(failRes.stderr.includes(failInvite), false);
    assert.equal(failRes.stderr.trim().split('\n').length, 1);

    // (d) Explicit --print stays pure URL output and never invokes xdg-open
    const printRes = await execFileAsync(process.execPath, [cliPath, 'open', '--print'], {
      env: {
        ...noDisplayEnv,
        DISPLAY: ':0',
      },
    });
    assert.equal(new URL(printRes.stdout.trim()).origin, `http://127.0.0.1:${port}`);
    assert.equal(printRes.stderr.trim(), '');
    assert.equal(existsSync(sentinelMarker), false, '--print must not invoke xdg-open');

    // (e1) Real GUI (DISPLAY) + working xdg-open (exit 0): silent stdout/stderr, URL handed to xdg-open
    const openedUrlFile = join(root, 'opened-url.txt');
    const okBin = await makeBinDir('bin-ok', `#!/bin/sh\necho "$1" > "${openedUrlFile}"\nexit 0\n`);
    const guiOkRes = await execFileAsync(process.execPath, [cliPath, 'open'], {
      env: {
        ...baseEnv,
        DISPLAY: ':0',
        PATH: `${okBin}:${baseEnv.PATH ?? '/usr/bin:/bin'}`,
      },
    });
    assert.equal(guiOkRes.stdout, '');
    assert.equal(guiOkRes.stderr, '');
    const recordedUrl = new URL((await readFile(openedUrlFile, 'utf8')).trim());
    assert.equal(recordedUrl.origin, `http://127.0.0.1:${port}`);
    assert.equal(recordedUrl.searchParams.get('open'), '1');
    assert.ok(new URLSearchParams(recordedUrl.hash.slice(1)).get('invite'));

    // (e2) Real GUI (WAYLAND_DISPLAY) + long-running xdg-open: settles cleanly without hanging
    const longUrlFile = join(root, 'long-opened-url.txt');
    const longPidFile = join(root, 'long-opener.pid');
    const longBin = await makeBinDir(
      'bin-long',
      `#!/bin/sh\necho "$$" > "${longPidFile}"\necho "$1" > "${longUrlFile}"\nexec sleep 4\n`,
    );
    t.after(async () => {
      try {
        const pid = Number((await readFile(longPidFile, 'utf8')).trim());
        if (Number.isInteger(pid) && pid > 0) process.kill(pid, 'SIGTERM');
      } catch {
        /* already exited */
      }
    });
    const t0 = performance.now();
    const guiLongRes = await execFileAsync(process.execPath, [cliPath, 'open'], {
      env: {
        ...baseEnv,
        WAYLAND_DISPLAY: 'wayland-0',
        PATH: `${longBin}:${baseEnv.PATH ?? '/usr/bin:/bin'}`,
      },
    });
    const elapsedMs = performance.now() - t0;
    assert.equal(guiLongRes.stdout, '');
    assert.equal(guiLongRes.stderr, '');
    assert.ok(
      elapsedMs < 2500,
      `Expected long-running opener to detach after settle window, took ${Math.round(elapsedMs)}ms`,
    );
    const longRecordedUrl = new URL((await readFile(longUrlFile, 'utf8')).trim());
    assert.equal(longRecordedUrl.origin, `http://127.0.0.1:${port}`);
  },
);
