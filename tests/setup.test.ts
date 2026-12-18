import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { openLocalPier } from '../packages/sdk/src/local.ts';

const installer = fileURLToPath(new URL('../packages/setup/install.sh', import.meta.url));
const cliArtifact = fileURLToPath(
  new URL(
    '../dist/packages/ai-pier-cli-' + (process.env.PIER_PACKAGE_VERSION || '0.1.0') + '.tgz',
    import.meta.url,
  ),
);

test(
  'one command reuses the local environment or prepares its own, then pairs and reconnects',
  {
    skip: process.platform === 'win32' || process.env.PIER_NATIVE_SETUP !== '1',
    timeout: 270_000,
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-setup-'));
    const cleanPath = '/usr/bin:/bin';
    const children: {
      child: ReturnType<typeof spawn>;
      closed: Promise<[number | null, string | null]>;
    }[] = [];
    t.after(async () => {
      for (const { child, closed } of children) {
        if (child.pid && child.exitCode === null && child.signalCode === null)
          process.kill(-child.pid, 'SIGTERM');
        await closed;
      }
      await rm(root, { recursive: true, force: true });
    });

    async function profile(name: string, path?: string) {
      const directory = join(root, name);
      await mkdir(directory);
      // npm must not walk up from an empty staging directory into a parent project.
      await writeFile(join(directory, 'package.json'), '{"name":"parent-fixture","private":true}');
      const profiles = Object.fromEntries(
        ['PIER_CLAUDE_HOME', 'CODEX_HOME'].map((key) => [key, join(directory, key)]),
      );
      await Promise.all(Object.values(profiles).map((path) => mkdir(path)));
      const reservation = createServer().listen(0, '127.0.0.1');
      await once(reservation, 'listening');
      const address = reservation.address();
      assert.ok(address && typeof address !== 'string');
      assert.notEqual(address.port, 4477);
      await new Promise<void>((resolve) => reservation.close(() => resolve()));
      const install = join(directory, 'install');
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ...profiles,
        PATH: path ?? process.env.PATH,
        PIER_INSTALL_DIR: install,
        PIER_PORT: String(address.port),
        PIER_STATE_DIR: join(directory, 'state'),
        PIER_PROJECTS: JSON.stringify([directory]),
        PIER_LOG_LEVEL: 'warn',
      };
      env.PIER_CLI_PACKAGE = cliArtifact;
      env.PIER_CODEX_ENDPOINT = 'unix://' + join(directory, 'inactive-codex.sock');
      delete env.PIER_RUNTIME_CONFIG;
      delete env.PIER_PUBLIC_CERT;
      delete env.BASH_ENV;
      return { directory, env, install, origin: 'http://127.0.0.1:' + address.port };
    }
    async function until(
      check: () => boolean | Promise<boolean>,
      timeout: number,
      message: () => string,
    ) {
      const end = Date.now() + timeout;
      while (!(await check())) {
        assert.ok(Date.now() < end, message());
        await delay(100);
      }
    }
    async function launch(data: Awaited<ReturnType<typeof profile>>, input = '') {
      const child = spawn('/bin/bash', [installer, '--no-open'], {
        cwd: data.directory,
        env: data.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
      });
      const closed = once(child, 'close') as Promise<[number | null, string | null]>;
      children.push({ child, closed });
      let output = '';
      child.stdout.on('data', (chunk) => {
        output += chunk;
      });
      child.stderr.on('data', (chunk) => {
        output += chunk;
      });
      child.stdin.end(input);
      await until(
        () => {
          assert.equal(child.exitCode, null, output);
          return output.includes('Pier 正在运行');
        },
        210_000,
        () => output,
      );
      assert.equal(
        await readFile(join(data.directory, 'package.json'), 'utf8'),
        '{"name":"parent-fixture","private":true}',
      );
      await assert.rejects(lstat(join(data.directory, 'node_modules')), { code: 'ENOENT' });
      return { child, closed, output };
    }

    assert.notEqual(
      spawnSync('/bin/bash', ['-c', 'type -P node'], { env: { PATH: cleanPath } }).status,
      0,
      'this integration fixture requires a system path without Node',
    );
    const center = await profile('center');
    const hub = await launch(center);
    assert.match(hub.output, /正在安装 Pier/);
    assert.doesNotMatch(hub.output, /正在为这台设备准备/);
    const client = openLocalPier(center.env);
    if (process.env.PIER_RUNTIME_PACKAGE_DIR) {
      const expected = ['claude', 'codex'];
      assert.deepEqual((await client.runtimes()).map(({ id }) => id).sort(), expected);
      const release = (await readdir(center.install)).find((name) => name.startsWith('pier-'));
      assert.ok(release);
      const registrations = JSON.parse(
        await readFile(join(center.install, release, 'runtimes.json'), 'utf8'),
      );
      assert.equal(registrations.length, 2);
      assert.ok(
        registrations.every(({ module }: { module: string }) =>
          /\/node_modules\/@ai-pier\/runtime-(?:claude|codex)\/index\.js$/.test(module),
        ),
      );
    }
    const invitation = await client.deviceInvitation(center.origin);

    const source = await profile('source', cleanPath);
    const node = await launch(source, invitation.link + '\n');
    assert.match(node.output, /正在为这台设备准备/);
    assert.match(node.output, /正在安装 Pier/);
    assert.ok(
      (
        await lstat(join(source.install, `runtime-24.17.0-${process.platform}-${process.arch}`))
      ).isSymbolicLink(),
    );
    await until(
      async () => (await client.devices()).devices[0]?.online === true,
      10_000,
      () => 'new device is online',
    );
    const id = (await client.devices()).devices[0].id;

    node.child.kill('SIGINT');
    assert.equal((await node.closed)[0], 0);
    await until(
      async () => (await client.devices()).devices[0]?.online === false,
      10_000,
      () => 'stopped device is offline',
    );
    const restarted = await launch(source);
    assert.doesNotMatch(restarted.output, /正在为这台设备准备|正在安装 Pier/);
    await until(
      async () => (await client.devices()).devices[0]?.online === true,
      10_000,
      () => 'paired device reconnects',
    );
    assert.equal((await client.devices()).devices[0].id, id);
  },
);
