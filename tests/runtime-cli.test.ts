import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import {
  addRuntimeEntries,
  listRuntimeEntries,
  loadRuntimes,
  removeRuntimeEntry,
  runtimePackagesDir,
} from '../apps/daemon/src/runtimes.ts';

const execFileAsync = promisify(execFile);

test('Runtime CLI & registry: add/list/remove local modules, cached npm packages, and validation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pier-runtime-cli-'));
  const stateDir = join(root, 'state');
  const modDir = join(root, 'mods');
  await mkdir(modDir, { recursive: true });

  const validMod = join(modDir, 'demo-runtime.mjs');
  await writeFile(
    validMod,
    `export default {
  protocolVersion: 1,
  id: 'demo-rt',
  label: 'Demo Runtime',
  create({ options }) {
    return {
      source: String(options.profile || 'default'),
      adapter: {
        agent: 'demo-rt',
        async list() { return []; },
        async lookup() { throw new Error('missing'); },
        async read() { throw new Error('missing'); },
        async send() { return { nativeId: 'x' }; },
      },
    };
  },
};\n`,
  );

  const invalidMod = join(modDir, 'bad-runtime.mjs');
  await writeFile(invalidMod, `export default { protocolVersion: 99, id: 'bad' };\n`);

  // Pre-seed a fake official runtime package in <stateDir>/runtime-packages/node_modules/@ai-pier/runtime-codex
  // to verify shorthand alias resolution ('codex' -> '@ai-pier/runtime-codex') without hitting network!
  const fakeCodexPkg = join(
    runtimePackagesDir(stateDir),
    'node_modules',
    '@ai-pier',
    'runtime-codex',
  );
  await mkdir(fakeCodexPkg, { recursive: true });
  await writeFile(
    join(fakeCodexPkg, 'package.json'),
    JSON.stringify({
      name: '@ai-pier/runtime-codex',
      version: '0.1.0',
      type: 'module',
      exports: './index.js',
    }),
  );
  await writeFile(
    join(fakeCodexPkg, 'index.js'),
    `export default {
  protocolVersion: 1,
  id: 'codex',
  label: 'Codex Fixture',
  create() {
    return {
      source: 'codex-fixture',
      adapter: {
        agent: 'codex',
        async list() { return []; },
        async lookup() { throw new Error('missing'); },
        async read() { throw new Error('missing'); },
        async send() { return { nativeId: 'x' }; },
      },
    };
  },
};\n`,
  );

  const isolatedEnv: NodeJS.ProcessEnv = { ...process.env, PIER_STATE_DIR: stateDir };
  delete isolatedEnv.PIER_RUNTIME_CONFIG;

  try {
    // 1. Reject invalid extension without creating corrupt manifest
    await assert.rejects(
      () => addRuntimeEntries(stateDir, [invalidMod], { env: isolatedEnv }),
      /Invalid runtime extension/,
    );

    // 2. Add local custom runtime with --options via real CLI
    const { stdout: addOut } = await execFileAsync(
      process.execPath,
      [
        'apps/daemon/src/cli.ts',
        'runtime',
        'add',
        validMod,
        '--options',
        '{"profile":"/tmp/demo-profile"}',
      ],
      { env: isolatedEnv },
    );
    const added = JSON.parse(addOut);
    assert.equal(added.restartRequired, true);
    assert.equal(added.added.length, 1);
    assert.equal(added.added[0].id, 'demo-rt');
    assert.equal(added.added[0].label, 'Demo Runtime');
    assert.equal(added.added[0].updated, false);

    // File permissions must be strict 0600
    const mode = (await stat(added.file)).mode & 0o777;
    assert.equal(mode, 0o600);

    // 3. Add built-in shorthand alias 'codex' -> resolves cached @ai-pier/runtime-codex
    const { stdout: aliasOut } = await execFileAsync(
      process.execPath,
      ['apps/daemon/src/cli.ts', 'runtime', 'add', 'codex'],
      { env: isolatedEnv },
    );
    const aliasAdded = JSON.parse(aliasOut);
    assert.equal(aliasAdded.added[0].id, 'codex');
    assert.equal(aliasAdded.added[0].installedFrom, '@ai-pier/runtime-codex');

    // 4. Re-adding same id updates in place instead of creating duplicates
    const updated = await addRuntimeEntries(stateDir, [validMod], {
      options: { profile: '/tmp/demo-profile-2' },
      env: isolatedEnv,
    });
    assert.equal(updated.added[0].updated, true);

    // 5. listRuntimeEntries + loadRuntimes both reflect the 2 clean entries
    const listed = await listRuntimeEntries(stateDir, isolatedEnv);
    assert.equal(listed.entries.length, 2);
    assert.deepEqual(
      listed.entries.map((e) => e.id),
      ['demo-rt', 'codex'],
    );
    assert.equal(listed.entries[0].options?.profile, '/tmp/demo-profile-2');

    const bindings = await loadRuntimes(stateDir, isolatedEnv, () => ({
      access: () => undefined,
      servers: () => ({}),
      remember: () => {},
    }));
    assert.equal(bindings.length, 2);
    assert.equal(bindings[0].source, '/tmp/demo-profile-2');

    // 6. Remove by shorthand / id via CLI
    const { stdout: rmOut } = await execFileAsync(
      process.execPath,
      ['apps/daemon/src/cli.ts', 'runtime', 'remove', 'codex'],
      { env: isolatedEnv },
    );
    const removed = JSON.parse(rmOut);
    assert.equal(removed.remaining, 1);

    const afterRm = await removeRuntimeEntry(stateDir, 'demo-rt', isolatedEnv);
    assert.equal(afterRm.remaining, 0);
    assert.equal(JSON.parse(await readFile(added.file, 'utf8')).length, 0);

    // Removing missing runtime returns 404
    await assert.rejects(
      () => removeRuntimeEntry(stateDir, 'non-existent', isolatedEnv),
      /未在运行时清单中找到/,
    );
  } finally {
    await chmod(stateDir, 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Failed to allocate port')));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

test('CLI onboarding UX: SSH open --print hint, running-daemon runtime add hints, and connect --restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pier-cli-ux-'));
  const stateDir = join(root, 'state');
  const modDir = join(root, 'mods');
  await mkdir(modDir, { recursive: true });
  const port = await freePort();

  const agyAppMod = join(modDir, 'agy-app-fixture.mjs');
  await writeFile(
    agyAppMod,
    `export default {
  protocolVersion: 1,
  id: 'agy-app',
  label: 'Agy App Fixture',
  create() {
    return {
      source: 'agy-app-fixture',
      adapter: {
        agent: 'agy-app',
        async list() { return []; },
        async lookup() { throw new Error('missing'); },
        async read() { throw new Error('missing'); },
        async send() { return { nativeId: 'x' }; },
      },
    };
  },
};\n`,
  );

  const cleanBaseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PIER_STATE_DIR: stateDir,
    PIER_PORT: String(port),
  };
  delete cleanBaseEnv.SSH_CONNECTION;
  delete cleanBaseEnv.SSH_TTY;
  delete cleanBaseEnv.SSH_CLIENT;
  delete cleanBaseEnv.PIER_RUNTIME_CONFIG;

  try {
    // 1. Over SSH with default loopback: stdout stays pure URL, stderr prints forwarding hint
    const sshOpen = await execFileAsync(
      process.execPath,
      ['apps/daemon/src/cli.ts', 'open', '--print'],
      {
        env: {
          ...cleanBaseEnv,
          SSH_CONNECTION: '198.51.100.10 54321 198.51.100.20 22',
        },
      },
    );
    const sshUrl = new URL(sshOpen.stdout.trim());
    assert.equal(sshUrl.origin, `http://127.0.0.1:${port}`);
    assert.equal(sshUrl.searchParams.get('open'), '1');
    assert.match(sshUrl.hash, /^#invite=/);
    assert.match(sshOpen.stderr, new RegExp(`ssh -N -L ${port}:127\\.0\\.0\\.1:${port}`));

    // 2. Non-SSH loopback & explicit HTTPS origin emit no SSH forwarding hint
    const localOpen = await execFileAsync(
      process.execPath,
      ['apps/daemon/src/cli.ts', 'open', '--print'],
      { env: cleanBaseEnv },
    );
    assert.equal(new URL(localOpen.stdout.trim()).origin, `http://127.0.0.1:${port}`);
    assert.equal(localOpen.stderr.trim(), '');

    const httpsOpen = await execFileAsync(
      process.execPath,
      ['apps/daemon/src/cli.ts', 'open', '--origin', 'https://pier.example', '--print'],
      {
        env: {
          ...cleanBaseEnv,
          SSH_TTY: '/dev/pts/1',
        },
      },
    );
    assert.equal(new URL(httpsOpen.stdout.trim()).origin, 'https://pier.example');
    assert.equal(httpsOpen.stderr.trim(), '');

    // 3. Start background daemon, then add agy-app -> stdout JSON stays valid, stderr hints restart & Sidecar
    const firstConnect = await execFileAsync(
      process.execPath,
      ['apps/daemon/src/cli.ts', 'connect'],
      { env: cleanBaseEnv },
    );
    const firstPid = JSON.parse(firstConnect.stdout).daemon.pid as number;
    assert.ok(Number.isInteger(firstPid) && firstPid > 0);

    const addAgy = await execFileAsync(
      process.execPath,
      ['apps/daemon/src/cli.ts', 'runtime', 'add', agyAppMod],
      { env: cleanBaseEnv },
    );
    const addPayload = JSON.parse(addAgy.stdout);
    assert.equal(addPayload.added[0].id, 'agy-app');
    assert.match(addAgy.stderr, /pier connect --restart/);
    assert.match(addAgy.stderr, /Sidecar/);

    // 4. `pier connect --restart` reloads daemon cleanly with new PID and active agy-app runtime
    const restarted = await execFileAsync(
      process.execPath,
      ['apps/daemon/src/cli.ts', 'connect', '--restart'],
      { env: cleanBaseEnv },
    );
    const restartPayload = JSON.parse(restarted.stdout);
    assert.equal(restartPayload.daemon.started, true);
    assert.notEqual(restartPayload.daemon.pid, firstPid);

    const status = await execFileAsync(process.execPath, ['apps/daemon/src/cli.ts', 'status'], {
      env: cleanBaseEnv,
    });
    const statusPayload = JSON.parse(status.stdout);
    assert.equal(statusPayload.running, true);
    assert.ok(
      statusPayload.runtimes.some((r: { id: string }) => r.id === 'agy-app'),
      'restarted daemon must load newly registered agy-app runtime',
    );
  } finally {
    await execFileAsync(process.execPath, ['apps/daemon/src/cli.ts', 'disconnect', '--stop'], {
      env: cleanBaseEnv,
    }).catch(() => {});
    await chmod(stateDir, 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});
