import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { isProcessAlive, readLiveDaemonPid } from '../apps/daemon/src/daemon-control.ts';
import { inspectRuntimeBroker } from '../apps/daemon/src/runtime-broker-process.ts';
import {
  brokerRuntimeEnvDigest,
  normalizeBrokerPathEnv,
  runtimeBrokerPaths,
} from '../apps/daemon/src/runtime-broker-protocol.ts';
import { openLocalPier } from '../packages/sdk/src/local.ts';

const run = promisify(execFile);
const entry = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));
const unix = { skip: process.platform === 'win32', timeout: 60_000 };

async function until(probe: () => boolean | Promise<boolean>, label: string, timeout = 15_000) {
  const limit = Date.now() + timeout;
  while (!(await probe())) {
    if (Date.now() >= limit) assert.fail('Timed out waiting for ' + label);
    await delay(25);
  }
}

test('normalizeBrokerPathEnv and brokerRuntimeEnvDigest detect PATH additions without leaking secrets', () => {
  assert.equal(normalizeBrokerPathEnv(undefined, ':'), undefined);
  assert.equal(normalizeBrokerPathEnv('  : :: ', ':'), undefined);
  assert.equal(normalizeBrokerPathEnv('/usr/bin:/bin:/usr/bin:', ':'), '/usr/bin:/bin');
  assert.notEqual(
    normalizeBrokerPathEnv('/a:/b', ':'),
    normalizeBrokerPathEnv('/b:/a', ':'),
    'lookup precedence changes must remain distinct',
  );

  const secret = 'sk-super-secret-token-never-plain';
  const digestBase = brokerRuntimeEnvDigest({
    PATH: `/usr/local/bin${delimiter}/usr/bin${delimiter}/bin`,
    ANTHROPIC_API_KEY: secret,
    PIER_PORT: '4477',
  });
  const digestTrailingEmpty = brokerRuntimeEnvDigest({
    PATH: `/usr/local/bin${delimiter}/usr/bin${delimiter}/bin${delimiter}`,
    ANTHROPIC_API_KEY: secret,
    PIER_PORT: '4488',
  });
  const digestWithLocalBin = brokerRuntimeEnvDigest({
    PATH: `/home/user/.local/bin${delimiter}/usr/local/bin${delimiter}/usr/bin${delimiter}/bin`,
    ANTHROPIC_API_KEY: secret,
    PIER_PORT: '4477',
  });

  assert.match(digestBase, /^[a-f0-9]{64}$/);
  assert.equal(digestBase.includes(secret), false);
  assert.equal(digestBase, digestTrailingEmpty);
  assert.notEqual(digestBase, digestWithLocalBin);
});

async function createPathAwareRuntimeFixture(root: string, busyFlag: string, cliName: string) {
  const modPath = join(root, 'path-aware-runtime.mjs');
  await writeFile(
    modPath,
    `import { accessSync, constants, existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { PierError } from ${JSON.stringify(fileURLToPath(new URL('../packages/core/src/index.ts', import.meta.url)))};

const root = ${JSON.stringify(root)};
const busyFlag = ${JSON.stringify(busyFlag)};
const cliName = ${JSON.stringify(cliName)};

function hasCliInPath() {
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    try {
      accessSync(join(dir, cliName), constants.X_OK);
      return true;
    } catch {
      /* continue */
    }
  }
  return false;
}

const sessions = new Map([
  [
    'seed-1',
    {
      nativeId: 'seed-1',
      title: 'Seed session',
      cwd: root,
      updatedAt: new Date().toISOString(),
    },
  ],
]);

export default {
  protocolVersion: 1,
  id: 'path-rt',
  label: 'Path Runtime',
  hosting: 'broker',
  create() {
    const adapter = {
      agent: 'path-rt',
      async list(reportIssue) {
        if (!hasCliInPath()) {
          reportIssue?.(
            new PierError('cli_not_installed', '未检测到本机 Path Runtime CLI。', 503, 'warning'),
          );
        }
        return [...sessions.values()].map((s) => ({
          ...s,
          activity: { state: existsSync(busyFlag) ? 'running' : 'idle' },
        }));
      },
      async lookup(id) {
        const s = sessions.get(id);
        if (!s) throw new PierError('session_not_found', 'not found', 404);
        return { ...s, activity: { state: existsSync(busyFlag) ? 'running' : 'idle' } };
      },
      async read(id) {
        const s = await adapter.lookup(id);
        return { session: s, access: { mode: 'reply' }, messages: [] };
      },
      async create(cwd, text) {
        if (!hasCliInPath()) {
          throw new PierError('cli_not_installed', '未检测到本机 Path Runtime CLI。', 503, 'warning');
        }
        const nativeId = 'created-' + process.pid + '-' + Date.now();
        sessions.set(nativeId, {
          nativeId,
          title: text,
          cwd,
          updatedAt: new Date().toISOString(),
        });
        return { nativeId };
      },
      async send(id) {
        return { nativeId: id };
      },
    };
    return { source: root, adapter };
  },
};
`,
  );
  return modPath;
}

test(
  'connect --restart refreshes an idle detached broker on PATH change and defers without killing active turns',
  unix,
  async (t: TestContext) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'pier-broker-path-')));
    const state = join(root, 'state');
    const localBin = join(root, 'local-bin');
    const extraBin = join(root, 'extra-bin');
    const busyFlag = join(root, 'busy.flag');
    const cliName = 'pier-test-fake-cli';
    await mkdir(state, { recursive: true, mode: 0o700 });
    await mkdir(localBin, { recursive: true });
    await mkdir(extraBin, { recursive: true });
    const fixtureModule = await createPathAwareRuntimeFixture(root, busyFlag, cliName);
    await writeFile(join(state, 'runtimes.json'), JSON.stringify([{ module: fixtureModule }]));

    const srv = createServer().listen(0, '127.0.0.1');
    await once(srv, 'listening');
    const port = (srv.address() as { port: number }).port;
    srv.close();
    await once(srv, 'close');

    const pidFile = join(state, 'runtime-broker.pid');
    const secretVal = 'sk-broker-secret-do-not-log-12345';
    const baseEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: root,
      PIER_STATE_DIR: state,
      PIER_PORT: String(port),
      PIER_PROJECTS: JSON.stringify([root]),
      ANTHROPIC_API_KEY: secretVal,
    };

    t.after(async () => {
      try {
        const daemonPid = readLiveDaemonPid(state);
        if (daemonPid && isProcessAlive(daemonPid)) {
          process.kill(daemonPid, 'SIGTERM');
          await until(() => !isProcessAlive(daemonPid), 'daemon cleanup');
        }
        if (existsSync(pidFile)) {
          const brokerPid = Number(readFileSync(pidFile, 'utf8'));
          if (isProcessAlive(brokerPid)) {
            process.kill(brokerPid, 'SIGTERM');
            await until(() => !isProcessAlive(brokerPid), 'broker cleanup');
          }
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

    // 1. Initial start without localBin in PATH: create fails with 503 cli_not_installed.
    await cli({}, 'connect');
    const brokerPid1 = Number(readFileSync(pidFile, 'utf8'));
    assert.ok(brokerPid1 > 1 && isProcessAlive(brokerPid1));
    const client = openLocalPier(baseEnv);
    await assert.rejects(client.create('path-rt', root, 'hello', crypto.randomUUID()), {
      status: 503,
      code: 'cli_not_installed',
    });

    // 2. Install CLI into localBin and restart daemon with updated PATH while broker is IDLE.
    const fakeBin = join(localBin, cliName);
    await writeFile(fakeBin, '#!/bin/sh\nexit 0\n');
    await chmod(fakeBin, 0o755);
    const updatedPath = `${localBin}${delimiter}${baseEnv.PATH}`;
    await cli({ PATH: updatedPath }, 'connect', '--restart');

    const brokerPid2 = Number(readFileSync(pidFile, 'utf8'));
    assert.notEqual(
      brokerPid2,
      brokerPid1,
      'idle detached broker must be gracefully replaced when PATH changes',
    );
    await until(() => !isProcessAlive(brokerPid1), 'old idle broker exit');

    // Create now succeeds immediately via the fresh broker that inherited updatedPath.
    const created = await client.create('path-rt', root, 'after path refresh', crypto.randomUUID());
    assert.ok(created.sessionId);

    // 3. Make the broker genuinely BUSY with a Pier-managed turn, then restart with a newer PATH.
    await writeFile(busyFlag, '1');
    await client.send(created.sessionId, 'keep active turn running', crypto.randomUUID());
    const newerPath = `${extraBin}${delimiter}${updatedPath}`;
    await cli({ PATH: newerPath }, 'connect', '--restart');

    // Active turn must NEVER be killed; broker stays on brokerPid2 and reports pendingUpgrade.
    assert.equal(Number(readFileSync(pidFile, 'utf8')), brokerPid2);
    assert.equal(isProcessAlive(brokerPid2), true);
    const busyStatus = await cli({ PATH: newerPath }, 'runtime', 'status');
    assert.equal(busyStatus.pid, brokerPid2);
    assert.equal(busyStatus.pendingUpgrade, true);

    // 4. Once the active turn completes (idle), broker replaces automatically without another restart.
    await rm(busyFlag, { force: true });
    let brokerPid3 = 0;
    await until(
      async () => {
        const status = await cli({ PATH: newerPath }, 'runtime', 'status');
        if (
          status.running !== true ||
          typeof status.pid !== 'number' ||
          status.pid === brokerPid2
        ) {
          return false;
        }
        brokerPid3 = status.pid;
        return true;
      },
      'automatic broker replacement after active turn drains',
      20_000,
    );
    assert.notEqual(brokerPid3, brokerPid2);
    const cleanStatus = await cli({ PATH: newerPath }, 'runtime', 'status');
    assert.equal(cleanStatus.pendingUpgrade, false);

    // 5. Neither broker log nor broker metadata may ever leak raw env secrets.
    const brokerLog = existsSync(join(state, 'runtime-broker.log'))
      ? readFileSync(join(state, 'runtime-broker.log'), 'utf8')
      : '';
    const brokerMeta = existsSync(join(state, 'runtime-broker.json'))
      ? readFileSync(join(state, 'runtime-broker.json'), 'utf8')
      : '';
    assert.equal(brokerLog.includes(secretVal), false);
    assert.equal(brokerMeta.includes(secretVal), false);
  },
);

test(
  'inspectRuntimeBroker returns { running: false } when UDS closes mid-status during broker replacement',
  unix,
  async (t: TestContext) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'pier-broker-status-race-')));
    const state = join(root, 'state');
    await mkdir(state, { recursive: true, mode: 0o700 });
    const paths = runtimeBrokerPaths(state);
    const server = createServer((socket) => {
      // Simulate the old broker closing its UDS right after accepting a read-only
      // status connection during the millisecond replacement window.
      socket.destroy();
    });
    server.listen(paths.socketPath);
    await once(server, 'listening');
    await chmod(paths.socketPath, 0o600);
    await writeFile(paths.metaFile, JSON.stringify({ socketPath: paths.socketPath }));

    t.after(async () => {
      server.close();
      await rm(root, { recursive: true, force: true });
    });

    const status = await inspectRuntimeBroker(state);
    assert.deepEqual(status, { running: false });
  },
);
