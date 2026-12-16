import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  addCliExtensionEntry,
  readCliExtensionEntries,
} from '../apps/daemon/src/cli-extensions.ts';
import { pluginsFile } from '../apps/daemon/src/plugins.ts';
import { providerExtensionsFile } from '../apps/daemon/src/provider-extensions.ts';
import {
  addRuntimeEntries,
  readRuntimeEntries,
  resolveRegisteredOptions,
  runtimesFile,
} from '../apps/daemon/src/runtimes.ts';

const execFileAsync = promisify(execFile);
const cliEntry = resolve('apps/daemon/src/cli.ts');

async function runCli(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const res = await execFileAsync(process.execPath, [cliEntry, ...args], { env });
    return { stdout: res.stdout, stderr: res.stderr, exitCode: 0 };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; code?: number | string };
    return {
      stdout: String(err.stdout ?? ''),
      stderr: String(err.stderr ?? ''),
      exitCode: typeof err.code === 'number' ? err.code : 1,
    };
  }
}

async function packModule(
  workDir: string,
  pkgName: string,
  version: string,
  sourceCode: string,
  entryName = 'index.js',
): Promise<Buffer> {
  const safe = `${pkgName.replace(/[^a-z0-9-]/gi, '_')}-${version}-${Math.random().toString(36).slice(2, 8)}`;
  const pkgDir = join(workDir, safe);
  await mkdir(pkgDir, { recursive: true });
  await writeFile(
    join(pkgDir, 'package.json'),
    JSON.stringify({
      name: pkgName,
      version,
      type: 'module',
      main: `./${entryName}`,
      exports: `./${entryName}`,
      files: [entryName],
    }),
  );
  await writeFile(join(pkgDir, entryName), sourceCode);
  const { stdout } = await execFileAsync('npm', ['pack', '--quiet', '--ignore-scripts'], {
    cwd: pkgDir,
  });
  const tarballName = stdout.trim().split(/\r?\n/).pop()!;
  return await readFile(join(pkgDir, tarballName));
}

async function startMockRegistry(
  t: test.TestContext,
  packages: Record<
    string,
    { versions: Record<string, { bytes: Buffer; entryName?: string }>; latest: () => string }
  >,
): Promise<string> {
  const sha = (buf: Buffer) => createHash('sha1').update(buf).digest('hex');
  const sockets = new Set<import('node:net').Socket>();
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? '/';
    const addr = server.address() as { port: number };
    const origin = `http://127.0.0.1:${addr.port}`;

    for (const [pkgName, spec] of Object.entries(packages)) {
      const encoded = pkgName.replace('/', '%2f');
      if (url === `/${encoded}` || url === `/${pkgName}`) {
        const versionsObj: Record<string, unknown> = {};
        for (const [ver, meta] of Object.entries(spec.versions)) {
          const entry = meta.entryName ?? 'index.js';
          versionsObj[ver] = {
            name: pkgName,
            version: ver,
            type: 'module',
            main: `./${entry}`,
            exports: `./${entry}`,
            dist: {
              shasum: sha(meta.bytes),
              tarball: `${origin}/tarballs/${encodeURIComponent(pkgName)}-${ver}.tgz`,
            },
          };
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            name: pkgName,
            'dist-tags': { latest: spec.latest() },
            versions: versionsObj,
          }),
        );
        return;
      }
      for (const [ver, meta] of Object.entries(spec.versions)) {
        if (url === `/tarballs/${encodeURIComponent(pkgName)}-${ver}.tgz`) {
          res.writeHead(200, { 'content-type': 'application/octet-stream' });
          res.end(meta.bytes);
          return;
        }
      }
    }
    res.writeHead(404);
    res.end();
  });
  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    for (const sock of sockets) sock.destroy();
    await new Promise<void>((r) => server.close(() => r()));
  });
  const port = (server.address() as { port: number }).port;
  return `http://127.0.0.1:${port}/`;
}

test('resolveRegisteredOptions preserves, updates, and clears options deterministically', () => {
  assert.deepEqual(resolveRegisteredOptions(undefined, { sidecarId: 'ai-pier-dialogue' }), {
    sidecarId: 'ai-pier-dialogue',
  });
  assert.deepEqual(
    resolveRegisteredOptions({ sidecarId: 'next-sidecar' }, { sidecarId: 'ai-pier-dialogue' }),
    { sidecarId: 'next-sidecar' },
  );
  assert.equal(resolveRegisteredOptions({}, { sidecarId: 'ai-pier-dialogue' }), undefined);
  assert.equal(resolveRegisteredOptions(undefined, {}), undefined);
  assert.equal(resolveRegisteredOptions(undefined, undefined), undefined);
});

test('pier runtime add --upgrade preserves existing options, replaces on explicit --options, and clears on {}', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-rt-upgrade-opts-'));
  const stateDir = join(root, 'state');
  const npmCache = join(root, 'npm-cache');
  await mkdir(npmCache, { recursive: true });
  t.after(async () => {
    await chmod(stateDir, 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  const makeRuntimeCode = (label: string) => `export default {
  protocolVersion: 1,
  id: 'agy-app',
  label: ${JSON.stringify(label)},
  create({ options }) {
    return {
      source: String(options.sidecarId || 'default'),
      adapter: {
        agent: 'agy-app',
        async list() { return []; },
        async lookup() { throw new Error('missing'); },
        async read() { throw new Error('missing'); },
        async send() { return { nativeId: 'x' }; },
      },
    };
  },
};\n`;

  const v1Bytes = await packModule(
    root,
    '@ai-pier/runtime-agy-app',
    '0.10.0',
    makeRuntimeCode('Agy App v1'),
  );
  const v2Bytes = await packModule(
    root,
    '@ai-pier/runtime-agy-app',
    '0.11.1',
    makeRuntimeCode('Agy App v2'),
    'entry-v2.js',
  );

  let latestVer = '0.10.0';
  const registryUrl = await startMockRegistry(t, {
    '@ai-pier/runtime-agy-app': {
      versions: {
        '0.10.0': { bytes: v1Bytes, entryName: 'index.js' },
        '0.11.1': { bytes: v2Bytes, entryName: 'entry-v2.js' },
      },
      latest: () => latestVer,
    },
  });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PIER_STATE_DIR: stateDir,
    npm_config_cache: npmCache,
    npm_config_fetch_retries: '0',
  };
  delete env.PIER_RUNTIME_CONFIG;

  // 1. Register agy-app with explicit options
  const addV1 = await runCli(
    [
      'runtime',
      'add',
      'agy-app',
      '--registry',
      registryUrl,
      '--options',
      '{"sidecarId":"ai-pier-dialogue"}',
    ],
    env,
  );
  assert.equal(addV1.exitCode, 0, addV1.stderr);
  let stored = (await readRuntimeEntries(stateDir, env)).entries;
  assert.equal(stored.length, 1);
  assert.deepEqual(stored[0].options, { sidecarId: 'ai-pier-dialogue' });

  // 2. Upgrade WITHOUT --options (even across an entry path change) -> options MUST be preserved!
  latestVer = '0.11.1';
  const upgradeKeep = await runCli(
    ['runtime', 'add', 'agy-app', '--upgrade', '--registry', registryUrl],
    env,
  );
  assert.equal(upgradeKeep.exitCode, 0, upgradeKeep.stderr);
  const upgradeKeepJson = JSON.parse(upgradeKeep.stdout) as {
    added: Array<{ label: string; updated: boolean; module: string }>;
  };
  assert.equal(upgradeKeepJson.added[0].updated, true);
  assert.equal(upgradeKeepJson.added[0].label, 'Agy App v2');
  assert.match(upgradeKeepJson.added[0].module, /entry-v2\.js$/);
  stored = (await readRuntimeEntries(stateDir, env)).entries;
  assert.equal(stored.length, 1);
  assert.deepEqual(stored[0].options, { sidecarId: 'ai-pier-dialogue' });

  // 3. Upgrade WITH new --options -> replaces options
  const upgradeUpdate = await runCli(
    [
      'runtime',
      'add',
      'agy-app',
      '--upgrade',
      '--registry',
      registryUrl,
      '--options',
      '{"sidecarId":"custom-sidecar","timeoutMs":5000}',
    ],
    env,
  );
  assert.equal(upgradeUpdate.exitCode, 0, upgradeUpdate.stderr);
  stored = (await readRuntimeEntries(stateDir, env)).entries;
  assert.equal(stored.length, 1);
  assert.deepEqual(stored[0].options, { sidecarId: 'custom-sidecar', timeoutMs: 5000 });

  // 4. Upgrade WITH --options '{}' -> clears options (key omitted from runtimes.json)
  const upgradeClear = await runCli(
    ['runtime', 'add', 'agy-app', '--upgrade', '--registry', registryUrl, '--options', '{}'],
    env,
  );
  assert.equal(upgradeClear.exitCode, 0, upgradeClear.stderr);
  const rawJson = JSON.parse(await readFile(runtimesFile(stateDir, env), 'utf8')) as Array<
    Record<string, unknown>
  >;
  assert.equal(rawJson.length, 1);
  assert.equal('options' in rawJson[0], false, 'clearing with {} must omit options key');

  // 5. Reject empty --options "" and reject --options '{}' with multiple targets
  const emptyFlag = await runCli(['runtime', 'add', 'agy-app', '--options', ''], env);
  assert.notEqual(emptyFlag.exitCode, 0);
  await assert.rejects(
    () => addRuntimeEntries(stateDir, ['agy-app', 'codex'], { options: {}, env }),
    /不能共用 --options/,
  );
});

test('pier plugin add --upgrade preserves, updates, and clears options cleanly', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-plugin-upgrade-opts-'));
  const stateDir = join(root, 'state');
  const npmCache = join(root, 'npm-cache');
  await mkdir(npmCache, { recursive: true });
  t.after(async () => {
    await chmod(stateDir, 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  const makePluginCode = (version: string) => `export default {
  protocolVersion: 1,
  id: 'opts-demo',
  name: 'Options Demo',
  version: ${JSON.stringify(version)},
};\n`;

  const v1Bytes = await packModule(
    root,
    '@acme/plugin-opts-demo',
    '1.0.0',
    makePluginCode('1.0.0'),
  );
  const v2Bytes = await packModule(
    root,
    '@acme/plugin-opts-demo',
    '1.1.0',
    makePluginCode('1.1.0'),
  );

  let latestVer = '1.0.0';
  const registryUrl = await startMockRegistry(t, {
    '@acme/plugin-opts-demo': {
      versions: {
        '1.0.0': { bytes: v1Bytes },
        '1.1.0': { bytes: v2Bytes },
      },
      latest: () => latestVer,
    },
  });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PIER_STATE_DIR: stateDir,
    npm_config_cache: npmCache,
    npm_config_fetch_retries: '0',
  };
  delete env.PIER_PLUGINS_CONFIG;
  delete env.PIER_PLUGINS;

  // 1. Register plugin with --options
  const addV1 = await runCli(
    [
      'plugin',
      'add',
      '@acme/plugin-opts-demo',
      '--registry',
      registryUrl,
      '--options',
      '{"endpoint":"https://example.invalid/a"}',
    ],
    env,
  );
  assert.equal(addV1.exitCode, 0, addV1.stderr);
  const readManifest = async () =>
    JSON.parse(await readFile(pluginsFile(stateDir, env), 'utf8')) as Array<
      Record<string, unknown>
    >;
  assert.deepEqual((await readManifest())[0].options, { endpoint: 'https://example.invalid/a' });

  // 2. Upgrade WITHOUT --options -> preserves options
  latestVer = '1.1.0';
  const upgradeKeep = await runCli(['plugin', 'add', '@acme/plugin-opts-demo', '--upgrade'], env);
  assert.equal(upgradeKeep.exitCode, 0, upgradeKeep.stderr);
  let manifest = await readManifest();
  assert.equal(manifest.length, 1);
  assert.deepEqual(manifest[0].options, { endpoint: 'https://example.invalid/a' });

  // 3. Upgrade WITH new --options -> replaces options
  const upgradeUpdate = await runCli(
    [
      'plugin',
      'add',
      '@acme/plugin-opts-demo',
      '--upgrade',
      '--options',
      '{"endpoint":"https://example.invalid/b"}',
    ],
    env,
  );
  assert.equal(upgradeUpdate.exitCode, 0, upgradeUpdate.stderr);
  manifest = await readManifest();
  assert.deepEqual(manifest[0].options, { endpoint: 'https://example.invalid/b' });

  // 4. Upgrade WITH --options '{}' -> clears options (key omitted from plugins.json)
  const upgradeClear = await runCli(
    ['plugin', 'add', '@acme/plugin-opts-demo', '--upgrade', '--options', '{}'],
    env,
  );
  assert.equal(upgradeClear.exitCode, 0, upgradeClear.stderr);
  manifest = await readManifest();
  assert.equal(manifest.length, 1);
  assert.equal('options' in manifest[0], false, 'clearing with {} must omit options key');
});

test('pier provider extension add --upgrade and cli-extensions preserve, update, and clear options cleanly', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-prov-cli-opts-'));
  const stateDir = join(root, 'state');
  const npmCache = join(root, 'npm-cache');
  await mkdir(npmCache, { recursive: true });
  t.after(async () => {
    await chmod(stateDir, 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  const makeProvCode = (label: string) => `export default {
  protocolVersion: 1,
  id: 'opts-gw',
  label: ${JSON.stringify(label)},
  create() { return { providers: [] }; },
};\n`;

  const v1Bytes = await packModule(root, '@acme/provider-opts-gw', '1.0.0', makeProvCode('GW v1'));
  const v2Bytes = await packModule(root, '@acme/provider-opts-gw', '1.1.0', makeProvCode('GW v2'));

  let latestVer = '1.0.0';
  const registryUrl = await startMockRegistry(t, {
    '@acme/provider-opts-gw': {
      versions: {
        '1.0.0': { bytes: v1Bytes },
        '1.1.0': { bytes: v2Bytes },
      },
      latest: () => latestVer,
    },
  });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PIER_STATE_DIR: stateDir,
    npm_config_cache: npmCache,
    npm_config_fetch_retries: '0',
  };
  delete env.PIER_PROVIDER_EXTENSIONS;
  delete env.PIER_CLI_EXTENSIONS;

  const readProvManifest = async () =>
    JSON.parse(await readFile(providerExtensionsFile(stateDir, env), 'utf8')) as Array<
      Record<string, unknown>
    >;

  // 1. Provider extension: register -> upgrade keep -> upgrade replace -> upgrade clear
  const addProv = await runCli(
    [
      'provider',
      'extension',
      'add',
      '@acme/provider-opts-gw',
      '--registry',
      registryUrl,
      '--options',
      '{"region":"ap-east"}',
    ],
    env,
  );
  assert.equal(addProv.exitCode, 0, addProv.stderr);
  assert.deepEqual((await readProvManifest())[0].options, { region: 'ap-east' });

  latestVer = '1.1.0';
  const keepProv = await runCli(
    ['provider', 'extension', 'add', '@acme/provider-opts-gw', '--upgrade'],
    env,
  );
  assert.equal(keepProv.exitCode, 0, keepProv.stderr);
  assert.deepEqual((await readProvManifest())[0].options, { region: 'ap-east' });

  const updateProv = await runCli(
    [
      'provider',
      'extension',
      'add',
      '@acme/provider-opts-gw',
      '--upgrade',
      '--options',
      '{"region":"eu-west"}',
    ],
    env,
  );
  assert.equal(updateProv.exitCode, 0, updateProv.stderr);
  assert.deepEqual((await readProvManifest())[0].options, { region: 'eu-west' });

  const clearProv = await runCli(
    ['provider', 'extension', 'add', '@acme/provider-opts-gw', '--upgrade', '--options', '{}'],
    env,
  );
  assert.equal(clearProv.exitCode, 0, clearProv.stderr);
  const provAfterClear = await readProvManifest();
  assert.equal(provAfterClear.length, 1);
  assert.equal('options' in provAfterClear[0], false, 'clearing with {} must omit options key');

  // 2. CLI extension: preserve, update, clear
  const cliExtMod = join(root, 'demo-cli-ext.mjs');
  await writeFile(
    cliExtMod,
    `export default { protocolVersion: 1, id: 'demo-cli-ext', register() {} };\n`,
  );
  await addCliExtensionEntry(stateDir, cliExtMod, { flag: 'keep-me' }, env);
  await addCliExtensionEntry(stateDir, cliExtMod, undefined, env);
  assert.deepEqual((await readCliExtensionEntries(stateDir, env)).entries[0].options, {
    flag: 'keep-me',
  });
  await addCliExtensionEntry(stateDir, cliExtMod, { flag: 'updated' }, env);
  assert.deepEqual((await readCliExtensionEntries(stateDir, env)).entries[0].options, {
    flag: 'updated',
  });
  await addCliExtensionEntry(stateDir, cliExtMod, {}, env);
  assert.equal((await readCliExtensionEntries(stateDir, env)).entries[0].options, undefined);
});
