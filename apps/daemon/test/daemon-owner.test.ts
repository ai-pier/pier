import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import {
  UNIX_PS_TIMEOUT_MS,
  inspectUnixPsIdentity,
  isMissingUnixPsProcessError,
  managedOwner,
  parseUnixPsLstartAndCommand,
  type UnixPsOptions,
} from '../src/daemon-owner.ts';

const tempDirs: string[] = [];

function makeStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pier-daemon-owner-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makePsError(fields: {
  message: string;
  code?: string;
  status?: number | null;
  signal?: NodeJS.Signals | null;
  stdout?: string | Buffer;
  stderr?: string | Buffer;
}): Error {
  return Object.assign(new Error(fields.message), {
    code: fields.code,
    status: fields.status,
    signal: fields.signal,
    stdout: fields.stdout,
    stderr: fields.stderr,
  });
}

test('parseUnixPsLstartAndCommand parses standard and single-digit day lstart with spaces in command', () => {
  assert.deepEqual(
    parseUnixPsLstartAndCommand(
      'Tue Dec 23 12:06:01 2026 /usr/local/bin/node /opt/ai-pier/cli.js serve\n',
    ),
    {
      started: 'Tue Dec 23 12:06:01 2026',
      command: '/usr/local/bin/node /opt/ai-pier/cli.js serve',
    },
  );

  // Preserves internal double spacing in single-digit day timestamps for backward
  // compatibility with existing daemon-owner.json records.
  assert.deepEqual(
    parseUnixPsLstartAndCommand(
      '  Tue Dec  3 09:05:01 2026   /Users/Alice Smith/Library/Application Support/ai-pier/node/bin/node /Users/Alice Smith/ai-pier/cli.js serve  \n',
    ),
    {
      started: 'Tue Dec  3 09:05:01 2026',
      command:
        '/Users/Alice Smith/Library/Application Support/ai-pier/node/bin/node /Users/Alice Smith/ai-pier/cli.js serve',
    },
  );

  assert.equal(parseUnixPsLstartAndCommand(''), undefined);
  assert.equal(parseUnixPsLstartAndCommand('   \n'), undefined);
  assert.equal(parseUnixPsLstartAndCommand('malformed ps output'), undefined);
  assert.equal(parseUnixPsLstartAndCommand('Tue Dec 23 12:06:01 2026'), undefined);
});

test('inspectUnixPsIdentity uses a single ps call with 10s timeout and LC_ALL=C when execPath matches', () => {
  const execPath = '/Users/Alice Smith/Library/Application Support/ai-pier/node/bin/node';
  const entry = '/Users/Alice Smith/Library/Application Support/ai-pier/release/cli.js';
  const calls: Array<{ args: string[]; options: UnixPsOptions }> = [];

  const identity = inspectUnixPsIdentity(43210, {
    execPath,
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'zh_CN.UTF-8', LANG: 'zh_CN.UTF-8' },
    runPs(args, options) {
      calls.push({ args, options });
      return `Tue Dec 23 12:06:01 2026 ${execPath} ${entry} serve\n`;
    },
  });

  assert.deepEqual(identity, {
    started: 'Tue Dec 23 12:06:01 2026',
    entry,
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['-ww', '-p', '43210', '-o', 'lstart=', '-o', 'command=']);
  assert.equal(calls[0].options.encoding, 'utf8');
  assert.equal(calls[0].options.timeout, UNIX_PS_TIMEOUT_MS);
  assert.equal(UNIX_PS_TIMEOUT_MS, 10_000);
  assert.deepEqual(calls[0].options.stdio, ['ignore', 'pipe', 'pipe']);
  assert.equal(calls[0].options.env.LC_ALL, 'C');
});

test('inspectUnixPsIdentity lazily queries comm with spaced paths when execPath does not match', () => {
  const oldNode = '/Users/Alice Smith/Library/Application Support/ai-pier/node/bin/node';
  const entry = '/Users/Alice Smith/Library/Application Support/ai-pier/release/cli.js';
  const calls: string[][] = [];

  const identity = inspectUnixPsIdentity(9876, {
    execPath: '/opt/ai-pier/new/bin/node',
    runPs(args, options) {
      calls.push(args);
      assert.equal(options.timeout, 10_000);
      assert.equal(options.env.LC_ALL, 'C');
      if (args.includes('comm=')) return `${oldNode}\n`;
      return `Tue Dec 23 12:06:01 2026 ${oldNode} ${entry} serve\n`;
    },
  });

  assert.deepEqual(identity, {
    started: 'Tue Dec 23 12:06:01 2026',
    entry,
  });
  assert.deepEqual(calls, [
    ['-ww', '-p', '9876', '-o', 'lstart=', '-o', 'command='],
    ['-ww', '-p', '9876', '-o', 'comm='],
  ]);
});

test('inspectUnixPsIdentity skips comm lookup when command is not a serve invocation', () => {
  let callCount = 0;
  const identity = inspectUnixPsIdentity(5555, {
    execPath: '/usr/local/bin/node',
    runPs() {
      callCount += 1;
      return 'Tue Dec 23 12:06:01 2026 /other/bin/node /opt/app.js --watch\n';
    },
  });

  assert.equal(callCount, 1);
  assert.deepEqual(identity, {
    started: 'Tue Dec 23 12:06:01 2026',
    entry: undefined,
  });
});

test('isMissingUnixPsProcessError distinguishes missing PID from timeouts and ps failures', () => {
  assert.equal(
    isMissingUnixPsProcessError(
      makePsError({
        message: 'Command failed: ps -ww -p 99999 -o lstart= -o command=',
        status: 1,
        signal: null,
        stdout: '',
        stderr: '',
      }),
    ),
    true,
  );
  assert.equal(
    isMissingUnixPsProcessError(
      makePsError({
        message: 'Command failed',
        status: 1,
        signal: null,
        stdout: Buffer.alloc(0),
        stderr: Buffer.from('   \n'),
      }),
    ),
    true,
  );
  assert.equal(
    isMissingUnixPsProcessError(
      makePsError({
        message: 'spawnSync ps ETIMEDOUT',
        code: 'ETIMEDOUT',
        status: null,
        signal: 'SIGTERM',
        stdout: '',
        stderr: '',
      }),
    ),
    false,
  );
  assert.equal(
    isMissingUnixPsProcessError(
      makePsError({
        message: 'spawnSync ps ENOENT',
        code: 'ENOENT',
        status: null,
        signal: null,
      }),
    ),
    false,
  );
  assert.equal(
    isMissingUnixPsProcessError(
      makePsError({
        message: 'ps error',
        status: 1,
        signal: null,
        stdout: '',
        stderr: 'ps: illegal option -- Z\n',
      }),
    ),
    false,
  );
});

test('managedOwner on darwin matches recorded owner with single ps, returns undefined on missing PID, and propagates ETIMEDOUT', () => {
  const stateDir = makeStateDir();
  const pid = 24680;
  const execPath = '/Users/Test User/Library/Application Support/ai-pier/node/bin/node';
  const entry = '/Users/Test User/Library/Application Support/ai-pier/release/cli.js';
  const started = 'Tue Dec  3 12:06:01 2026';

  writeFileSync(
    join(stateDir, 'daemon-owner.json'),
    JSON.stringify({ pid, entry, started, version: '0.16.18' }) + '\n',
  );

  // 1. Happy path: matches persisted daemon-owner.json in a single ps invocation.
  let psCalls = 0;
  const matched = managedOwner(stateDir, pid, undefined, {
    platform: 'darwin',
    execPath,
    runUnixPs(args, options) {
      psCalls += 1;
      assert.deepEqual(args, ['-ww', '-p', String(pid), '-o', 'lstart=', '-o', 'command=']);
      assert.equal(options.timeout, 10_000);
      assert.equal(options.env.LC_ALL, 'C');
      return `${started} ${execPath} ${entry} serve\n`;
    },
  });
  assert.equal(psCalls, 1);
  assert.deepEqual(matched, { pid, entry, started, version: '0.16.18' });

  // 2. Missing PID on darwin (exit status 1 with empty stdout/stderr) returns undefined cleanly.
  const missing = managedOwner(stateDir, pid, undefined, {
    platform: 'darwin',
    execPath,
    runUnixPs() {
      throw makePsError({
        message: 'Command failed: ps -ww -p 24680 -o lstart= -o command=',
        status: 1,
        signal: null,
        stdout: '',
        stderr: '',
      });
    },
  });
  assert.equal(missing, undefined);

  // 3. Process exits between combined query and lazy comm fallback -> also returns undefined cleanly.
  const exitedDuringComm = managedOwner(stateDir, pid, undefined, {
    platform: 'darwin',
    execPath: '/different/node',
    runUnixPs(args) {
      if (args.includes('comm=')) {
        throw makePsError({
          message: 'Command failed: ps -ww -p 24680 -o comm=',
          status: 1,
          signal: null,
          stdout: '',
          stderr: '',
        });
      }
      return `${started} ${execPath} ${entry} serve\n`;
    },
  });
  assert.equal(exitedDuringComm, undefined);

  // 4. Genuine ETIMEDOUT must surface rather than being silently swallowed.
  assert.throws(
    () =>
      managedOwner(stateDir, pid, undefined, {
        platform: 'darwin',
        execPath,
        runUnixPs() {
          throw makePsError({
            message: 'spawnSync ps ETIMEDOUT',
            code: 'ETIMEDOUT',
            status: null,
            signal: 'SIGTERM',
            stdout: '',
            stderr: '',
          });
        },
      }),
    /ETIMEDOUT/,
  );
});

test('managedOwner on darwin handles legacy non-C locale started timestamps without weakening PID reuse checks', () => {
  const stateDir = makeStateDir();
  const pid = 31337;
  const execPath = '/Users/Test User/ai-pier/node/bin/node';
  const entry = '/Users/Test User/ai-pier/release/cli.js';
  const legacyZhStarted = '二 12/23 12:06:01 2026';
  const cLocaleStarted = 'Tue Dec 23 12:06:01 2026';
  const inheritedEnv: NodeJS.ProcessEnv = {
    PATH: '/usr/bin:/bin',
    LC_ALL: 'zh_CN.UTF-8',
    LANG: 'zh_CN.UTF-8',
  };

  writeFileSync(
    join(stateDir, 'daemon-owner.json'),
    JSON.stringify({ pid, entry, started: legacyZhStarted, version: '0.16.17' }) + '\n',
  );

  // a) Non-C legacy started mismatches LC_ALL=C output -> falls back once to
  //    inherited-env `lstart=` and succeeds on exact match.
  const matchedCalls: Array<{ args: string[]; options: UnixPsOptions }> = [];
  const matched = managedOwner(stateDir, pid, undefined, {
    platform: 'darwin',
    execPath,
    env: inheritedEnv,
    runUnixPs(args, options) {
      matchedCalls.push({ args, options });
      if (args.includes('command=')) {
        assert.equal(options.env.LC_ALL, 'C');
        return `${cLocaleStarted} ${execPath} ${entry} serve\n`;
      }
      assert.deepEqual(args, ['-ww', '-p', String(pid), '-o', 'lstart=']);
      assert.equal(options.timeout, UNIX_PS_TIMEOUT_MS);
      assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
      assert.equal(options.env.LC_ALL, 'zh_CN.UTF-8');
      assert.equal(options.env.LANG, 'zh_CN.UTF-8');
      return `${legacyZhStarted}\n`;
    },
  });
  assert.equal(matchedCalls.length, 2);
  assert.deepEqual(matched, { pid, entry, started: legacyZhStarted, version: '0.16.17' });

  // b) PID reuse: inherited-env `lstart=` differs from persisted non-C timestamp -> returns undefined.
  let reuseCalls = 0;
  const reused = managedOwner(stateDir, pid, undefined, {
    platform: 'darwin',
    execPath,
    env: inheritedEnv,
    runUnixPs(args) {
      reuseCalls += 1;
      if (args.includes('command=')) {
        return `Wed Dec 24 08:00:00 2026 ${execPath} ${entry} serve\n`;
      }
      return '三 12/24 08:00:00 2026\n';
    },
  });
  assert.equal(reuseCalls, 2);
  assert.equal(reused, undefined);

  // b2) Process exits before inherited-env fallback completes -> returns undefined cleanly.
  const exitedDuringFallback = managedOwner(stateDir, pid, undefined, {
    platform: 'darwin',
    execPath,
    env: inheritedEnv,
    runUnixPs(args) {
      if (args.includes('command=')) {
        return `${cLocaleStarted} ${execPath} ${entry} serve\n`;
      }
      throw makePsError({
        message: 'Command failed: ps -ww -p 31337 -o lstart=',
        status: 1,
        signal: null,
        stdout: '',
        stderr: '',
      });
    },
  });
  assert.equal(exitedDuringFallback, undefined);

  // b3) Genuine ETIMEDOUT during inherited-env fallback must still surface.
  assert.throws(
    () =>
      managedOwner(stateDir, pid, undefined, {
        platform: 'darwin',
        execPath,
        env: inheritedEnv,
        runUnixPs(args) {
          if (args.includes('command=')) {
            return `${cLocaleStarted} ${execPath} ${entry} serve\n`;
          }
          throw makePsError({
            message: 'spawnSync ps ETIMEDOUT',
            code: 'ETIMEDOUT',
            status: null,
            signal: 'SIGTERM',
            stdout: '',
            stderr: '',
          });
        },
      }),
    /ETIMEDOUT/,
  );

  // c) Canonical C-locale started that mismatches must NOT trigger fallback query.
  writeFileSync(
    join(stateDir, 'daemon-owner.json'),
    JSON.stringify({ pid, entry, started: 'Mon Dec 22 08:00:00 2026', version: '0.16.18' }) + '\n',
  );
  let canonicalMismatchCalls = 0;
  const canonicalMismatch = managedOwner(stateDir, pid, undefined, {
    platform: 'darwin',
    execPath,
    env: inheritedEnv,
    runUnixPs() {
      canonicalMismatchCalls += 1;
      return `${cLocaleStarted} ${execPath} ${entry} serve\n`;
    },
  });
  assert.equal(canonicalMismatchCalls, 1);
  assert.equal(canonicalMismatch, undefined);
});

test('managedOwner legacy adoption fails closed when entry path no longer exists (ENOENT)', () => {
  const stateDir = makeStateDir();
  const pid = 42424;
  const execPath = '/usr/local/bin/node';
  const missingEntry = join(stateDir, 'removed-release', 'apps', 'daemon', 'src', 'cli.js');

  const owner = managedOwner(stateDir, pid, undefined, {
    adoptLegacy: true,
    platform: 'darwin',
    execPath,
    runUnixPs() {
      return `Tue Dec 23 12:06:01 2026 ${execPath} ${missingEntry} serve\n`;
    },
  });
  assert.equal(owner, undefined);
});

test(
  'inspectUnixPsIdentity parses real system ps output for the current process',
  { skip: process.platform === 'win32' },
  () => {
    const result = inspectUnixPsIdentity(process.pid);
    assert.ok(result.started && result.started.length > 0);
    assert.match(
      result.started,
      /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4}$/,
    );
  },
);

test(
  'real exited PID is classified as missing by real ps and returns undefined from managedOwner',
  { skip: process.platform === 'win32' },
  async () => {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    const deadPid = child.pid;
    assert.ok(deadPid && deadPid > 0);
    await once(child, 'exit');

    assert.throws(
      () => inspectUnixPsIdentity(deadPid),
      (error) => isMissingUnixPsProcessError(error),
    );

    const stateDir = makeStateDir();
    writeFileSync(
      join(stateDir, 'daemon-owner.json'),
      JSON.stringify({
        pid: deadPid,
        entry: '/tmp/pier/cli.js',
        started: 'Tue Dec 23 12:06:01 2026',
      }) + '\n',
    );
    const owner = managedOwner(stateDir, deadPid, undefined, { platform: 'darwin' });
    assert.equal(owner, undefined);
  },
);
