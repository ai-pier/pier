import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { PierError } from '../packages/core/src/index.ts';
import {
  addProviderExtensionEntries,
  listProviderExtensionEntries,
  loadProviderExtensions,
  providerExtensionsDir,
  providerExtensionsFile,
  readProviderExtensionEntries,
  removeProviderExtensionEntry,
} from '../apps/daemon/src/provider-extensions.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';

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
    const err = error as {
      stdout?: string;
      stderr?: string;
      code?: number | string;
    };
    return {
      stdout: String(err.stdout ?? ''),
      stderr: String(err.stderr ?? ''),
      exitCode: typeof err.code === 'number' ? err.code : 1,
    };
  }
}

async function freePort(): Promise<number> {
  return await new Promise((resolvePort, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Failed to allocate port')));
        return;
      }
      const { port } = address;
      server.close(() => resolvePort(port));
    });
  });
}

async function packProviderExtension(
  workDir: string,
  opts: {
    pkgName: string;
    version: string;
    sourceCode: string;
    scripts?: Record<string, string>;
    main?: string;
    exports?: unknown;
  },
): Promise<{ tarballPath: string; pkgDir: string }> {
  const safeDir = `${opts.pkgName.replace(/[^a-z0-9-]/gi, '_')}-${opts.version}-${Math.random().toString(36).slice(2, 8)}`;
  const pkgDir = join(workDir, safeDir);
  await mkdir(pkgDir, { recursive: true });
  const pkgJson: Record<string, unknown> = {
    name: opts.pkgName,
    version: opts.version,
    type: 'module',
    main: opts.main ?? './index.js',
    ...(opts.exports !== undefined ? { exports: opts.exports } : { exports: './index.js' }),
    files: ['index.js'],
    ...(opts.scripts && { scripts: opts.scripts }),
  };
  await writeFile(join(pkgDir, 'package.json'), JSON.stringify(pkgJson, null, 2));
  await writeFile(join(pkgDir, 'index.js'), opts.sourceCode);
  const { stdout } = await execFileAsync('npm', ['pack', '--quiet', '--ignore-scripts'], {
    cwd: pkgDir,
  });
  const tarballName = stdout.trim().split(/\r?\n/).pop()!;
  return { tarballPath: join(pkgDir, tarballName), pkgDir };
}

async function listInstallDirs(stateDir: string): Promise<string[]> {
  const root = providerExtensionsDir(stateDir);
  if (!existsSync(root)) return [];
  return (await readdir(root)).filter((name) => name.startsWith('install-')).sort();
}

test('tarball install enforces --ignore-scripts, persists 0600 metadata, supports remove by id/package/module, and cleans failed install-* dirs', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-prov-ext-tgz-'));
  const stateDir = join(root, 'state');
  const npmCache = join(root, 'npm-cache');
  const markerPath = join(root, 'postinstall-ran.flag');
  await mkdir(npmCache, { recursive: true });
  t.after(async () => {
    await chmod(stateDir, 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  const validPack = await packProviderExtension(root, {
    pkgName: '@acme/provider-gateway',
    version: '1.0.0',
    scripts: {
      postinstall: `node -e "require('node:fs').writeFileSync(process.env.TEST_POSTINSTALL_MARKER || '', 'ran')"`,
    },
    sourceCode: `export default {
  protocolVersion: 1,
  id: 'acme-gateway',
  label: 'Acme Provider Gateway',
  create({ options }) {
    return {
      providers: [
        {
          id: 'acme-proxy',
          label: 'Acme Proxy',
          wireApi: 'openai-responses',
          baseUrl: String(options.baseUrl ?? 'https://gateway.example.com/v1'),
          defaultModel: 'acme-gpt-5',
          models: ['acme-gpt-5'],
        },
      ],
    };
  },
};\n`,
  });

  const badContractPack = await packProviderExtension(root, {
    pkgName: '@acme/provider-broken',
    version: '1.0.0',
    sourceCode: `export default { protocolVersion: 99, id: 'broken' };\n`,
  });

  const escapePack = await packProviderExtension(root, {
    pkgName: '@acme/provider-escape',
    version: '1.0.0',
    main: '../../../escaped.js',
    exports: '../../../escaped.js',
    sourceCode: `export default { protocolVersion: 1, id: 'escape', create() { return { providers: [] }; } };\n`,
  });

  const corruptTarball = join(root, 'corrupt.tgz');
  await writeFile(corruptTarball, 'not-a-valid-gzip-tarball');

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PIER_STATE_DIR: stateDir,
    npm_config_cache: npmCache,
    TEST_POSTINSTALL_MARKER: markerPath,
  };
  delete env.PIER_PROVIDER_EXTENSIONS;

  // 1. Install valid .tgz via CLI with --options
  const addRes = await runCli(
    ['provider', 'extension', 'add', validPack.tarballPath, '--options', '{"tenant":"team-a"}'],
    env,
  );
  assert.equal(addRes.exitCode, 0, addRes.stderr);
  assert.equal(
    existsSync(markerPath),
    false,
    '--ignore-scripts must prevent postinstall execution',
  );

  const addJson = JSON.parse(addRes.stdout) as {
    file: string;
    extensionId: string;
    label: string;
    updated: boolean;
    restartRequired: boolean;
    added: Array<{
      id: string;
      label: string;
      package: string;
      version: string;
      installDir: string;
      module: string;
      updated: boolean;
    }>;
  };
  assert.equal(addJson.restartRequired, true);
  assert.equal(addJson.extensionId, 'acme-gateway');
  assert.equal(addJson.label, 'Acme Provider Gateway');
  assert.equal(addJson.updated, false);
  assert.equal(addJson.added.length, 1);
  assert.equal(addJson.added[0].package, '@acme/provider-gateway');
  assert.equal(addJson.added[0].version, '1.0.0');
  assert.ok(addJson.added[0].installDir.startsWith(providerExtensionsDir(stateDir)));
  assert.equal(existsSync(addJson.added[0].installDir), true);

  // Strict 0600 permissions on provider-extensions.json
  const manifestMode = (await stat(addJson.file)).mode & 0o777;
  assert.equal(manifestMode, 0o600);
  assert.deepEqual(await listInstallDirs(stateDir), [addJson.added[0].installDir.split('/').pop()]);

  // 2. `pier provider extension list` reports persisted + live metadata
  const listRes = await runCli(['provider', 'extension', 'list'], env);
  assert.equal(listRes.exitCode, 0, listRes.stderr);
  const listJson = JSON.parse(listRes.stdout) as {
    file: string;
    entries: Array<{
      id: string;
      label: string;
      package: string;
      version: string;
      installDir: string;
      options: Record<string, unknown>;
      exists: boolean;
      managed: boolean;
    }>;
  };
  assert.equal(listJson.file, providerExtensionsFile(stateDir, env));
  assert.equal(listJson.entries.length, 1);
  assert.equal(listJson.entries[0].id, 'acme-gateway');
  assert.equal(listJson.entries[0].package, '@acme/provider-gateway');
  assert.equal(listJson.entries[0].version, '1.0.0');
  assert.deepEqual(listJson.entries[0].options, { tenant: 'team-a' });
  assert.equal(listJson.entries[0].exists, true);
  assert.equal(listJson.entries[0].managed, true);

  // 3. Invalid protocol, escaping entry path, and corrupted tarball MUST fail cleanly with 0 leftover install-* dirs
  for (const badTarball of [badContractPack.tarballPath, escapePack.tarballPath, corruptTarball]) {
    const failRes = await runCli(['provider', 'extension', 'add', badTarball], env);
    assert.notEqual(failRes.exitCode, 0);
    assert.equal(
      (await listInstallDirs(stateDir)).length,
      1,
      `failed install of ${badTarball} must leave zero extra install-* dirs`,
    );
  }

  // 4. Remove by extension `id` deletes managed install directory
  const firstInstallDir = addJson.added[0].installDir;
  const rmById = await runCli(['provider', 'extension', 'remove', 'acme-gateway'], env);
  assert.equal(rmById.exitCode, 0, rmById.stderr);
  const rmByIdJson = JSON.parse(rmById.stdout) as {
    remaining: number;
    id: string;
    package: string;
    cleanedInstallDirs: string[];
  };
  assert.equal(rmByIdJson.remaining, 0);
  assert.equal(rmByIdJson.id, 'acme-gateway');
  assert.equal(rmByIdJson.package, '@acme/provider-gateway');
  assert.deepEqual(rmByIdJson.cleanedInstallDirs, [firstInstallDir]);
  assert.equal(existsSync(firstInstallDir), false);
  assert.deepEqual(await listInstallDirs(stateDir), []);

  // 5. Re-install and remove by `package` name
  const add2 = JSON.parse(
    (await runCli(['provider', 'extension', 'add', validPack.tarballPath], env)).stdout,
  ) as { added: Array<{ installDir: string }> };
  const rmByPkg = await runCli(['provider', 'extension', 'remove', '@acme/provider-gateway'], env);
  assert.equal(rmByPkg.exitCode, 0, rmByPkg.stderr);
  assert.equal(existsSync(add2.added[0].installDir), false);
  assert.deepEqual(await listInstallDirs(stateDir), []);

  // 6. Re-install and remove by exact `module` path
  const add3 = JSON.parse(
    (await runCli(['provider', 'extension', 'add', validPack.tarballPath], env)).stdout,
  ) as { added: Array<{ installDir: string; module: string }> };
  const rmByModule = await runCli(['provider', 'extension', 'remove', add3.added[0].module], env);
  assert.equal(rmByModule.exitCode, 0, rmByModule.stderr);
  assert.equal(existsSync(add3.added[0].installDir), false);
  assert.deepEqual(await listInstallDirs(stateDir), []);
});

test('npm registry install supports @scope/pkg, pkg@ver, persisted registry on --upgrade, and redacted error classification', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-prov-ext-reg-'));
  const stateDir = join(root, 'state');
  const npmCache = join(root, 'npm-cache');
  await mkdir(npmCache, { recursive: true });

  const v1Pack = await packProviderExtension(root, {
    pkgName: '@acme/provider-gateway',
    version: '1.0.0',
    sourceCode: `export default {
  protocolVersion: 1,
  id: 'acme-gateway',
  label: 'Acme Gateway v1',
  create() { return { providers: [] }; },
};\n`,
  });
  const v2Pack = await packProviderExtension(root, {
    pkgName: '@acme/provider-gateway',
    version: '1.1.0',
    sourceCode: `export default {
  protocolVersion: 1,
  id: 'acme-gateway',
  label: 'Acme Gateway v2',
  create() { return { providers: [] }; },
};\n`,
  });

  const v1Bytes = await readFile(v1Pack.tarballPath);
  const v2Bytes = await readFile(v2Pack.tarballPath);
  const sha = (buf: Buffer) => createHash('sha1').update(buf).digest('hex');

  let publishV2 = false;
  let registryHitCount = 0;
  const openSockets = new Set<import('node:net').Socket>();

  const registryServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? '/';
    if (url === '/@acme%2fpkg-auth' || url === '/@acme/pkg-auth' || url === '/pkg-auth') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error:
            'Unable to authenticate with Bearer super-secret-bearer-token-9999 and _authToken=npm_secretToken1234567890',
        }),
      );
      return;
    }
    if (url === '/pkg-missing' || url === '/@acme%2fpkg-missing') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }
    if (url === '/pkg-timeout') {
      return;
    }
    if (url === '/@acme%2fprovider-gateway' || url === '/@acme/provider-gateway') {
      registryHitCount++;
      const addr = registryServer.address() as { port: number };
      const origin = `http://127.0.0.1:${addr.port}`;
      const versions: Record<string, unknown> = {
        '1.0.0': {
          name: '@acme/provider-gateway',
          version: '1.0.0',
          type: 'module',
          main: './index.js',
          exports: './index.js',
          dist: {
            shasum: sha(v1Bytes),
            tarball: `${origin}/tarballs/acme-provider-gateway-1.0.0.tgz`,
          },
        },
      };
      if (publishV2) {
        versions['1.1.0'] = {
          name: '@acme/provider-gateway',
          version: '1.1.0',
          type: 'module',
          main: './index.js',
          exports: './index.js',
          dist: {
            shasum: sha(v2Bytes),
            tarball: `${origin}/tarballs/acme-provider-gateway-1.1.0.tgz`,
          },
        };
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          name: '@acme/provider-gateway',
          'dist-tags': { latest: publishV2 ? '1.1.0' : '1.0.0' },
          versions,
        }),
      );
      return;
    }
    if (url === '/tarballs/acme-provider-gateway-1.0.0.tgz') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(v1Bytes);
      return;
    }
    if (url === '/tarballs/acme-provider-gateway-1.1.0.tgz') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(v2Bytes);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  registryServer.on('connection', (socket) => {
    openSockets.add(socket);
    socket.on('close', () => openSockets.delete(socket));
  });

  await new Promise<void>((resolveListen) => registryServer.listen(0, '127.0.0.1', resolveListen));
  const regPort = (registryServer.address() as { port: number }).port;
  const registryUrl = `http://127.0.0.1:${regPort}/`;

  t.after(async () => {
    for (const sock of openSockets) sock.destroy();
    await new Promise<void>((r) => registryServer.close(() => r()));
    await chmod(stateDir, 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PIER_STATE_DIR: stateDir,
    npm_config_cache: npmCache,
    npm_config_fetch_retries: '0',
  };
  delete env.PIER_PROVIDER_EXTENSIONS;

  // 1. 401 auth failure: classified and strictly redacted, zero install-* leftover
  const authFail = await runCli(
    [
      'provider',
      'extension',
      'add',
      'pkg-auth',
      '--registry',
      `http://alice:TopSecretPass99@127.0.0.1:${regPort}/`,
    ],
    env,
  );
  assert.notEqual(authFail.exitCode, 0);
  assert.match(authFail.stderr, /401\/403|authentication failed/i);
  assert.doesNotMatch(
    authFail.stderr,
    /TopSecretPass99|super-secret-bearer-token-9999|npm_secretToken1234567890/,
  );
  assert.deepEqual(await listInstallDirs(stateDir), []);

  // 2. 404 package not found
  const notFoundFail = await runCli(
    ['provider', 'extension', 'add', 'pkg-missing', '--registry', registryUrl],
    env,
  );
  assert.notEqual(notFoundFail.exitCode, 0);
  assert.match(notFoundFail.stderr, /404|not found/i);
  assert.deepEqual(await listInstallDirs(stateDir), []);

  // 3. Network timeout
  const timeoutFail = await runCli(
    ['provider', 'extension', 'add', 'pkg-timeout', '--registry', registryUrl],
    {
      ...env,
      PIER_PROVIDER_EXTENSION_INSTALL_TIMEOUT_MS: '800',
    },
  );
  assert.notEqual(timeoutFail.exitCode, 0);
  assert.match(timeoutFail.stderr, /timeout|unreachable/i);
  assert.deepEqual(await listInstallDirs(stateDir), []);

  // 4. Invalid registry URL rejected with 400
  await assert.rejects(
    () =>
      addProviderExtensionEntries(stateDir, ['@acme/provider-gateway'], {
        registry: 'ftp://registry.example.com',
        env,
      }),
    (err: unknown) => err instanceof PierError && err.status === 400,
  );

  // 5. Install @scope/pkg@ver with embedded credentials in --registry -> strips credentials before persisting
  const addV1 = await runCli(
    [
      'provider',
      'extension',
      'add',
      '@acme/provider-gateway@1.0.0',
      '--registry',
      `http://alice:MyPass123@127.0.0.1:${regPort}/`,
      '--options',
      '{"region":"us-west"}',
    ],
    env,
  );
  assert.equal(addV1.exitCode, 0, addV1.stderr);
  const addV1Json = JSON.parse(addV1.stdout) as {
    file: string;
    added: Array<{
      id: string;
      label: string;
      package: string;
      version: string;
      registry: string;
      installDir: string;
    }>;
  };
  assert.equal(addV1Json.added[0].id, 'acme-gateway');
  assert.equal(addV1Json.added[0].label, 'Acme Gateway v1');
  assert.equal(addV1Json.added[0].package, '@acme/provider-gateway');
  assert.equal(addV1Json.added[0].version, '1.0.0');
  assert.equal(addV1Json.added[0].registry, registryUrl);
  const rawManifest = await readFile(addV1Json.file, 'utf8');
  assert.doesNotMatch(rawManifest, /alice|MyPass123/);
  const dirsAfterV1 = await listInstallDirs(stateDir);
  assert.equal(dirsAfterV1.length, 1);

  // 6. Re-adding without --upgrade or version pin reuses existing install without hitting registry
  const hitsBeforeReuse = registryHitCount;
  const reuseRes = await runCli(['provider', 'extension', 'add', '@acme/provider-gateway'], env);
  assert.equal(reuseRes.exitCode, 0, reuseRes.stderr);
  assert.equal(registryHitCount, hitsBeforeReuse);
  assert.equal(JSON.parse(reuseRes.stdout).added[0].updated, true);

  // 7. --upgrade WITHOUT --registry reuses persisted registry, preserves options, and reclaims old install-* dir
  publishV2 = true;
  const hitsBeforeUpgrade = registryHitCount;
  const upgradeRes = await runCli(
    ['provider', 'extension', 'add', '@acme/provider-gateway', '--upgrade'],
    env,
  );
  assert.equal(upgradeRes.exitCode, 0, upgradeRes.stderr);
  assert.ok(registryHitCount > hitsBeforeUpgrade, '--upgrade must query persisted registry');
  const upgradeJson = JSON.parse(upgradeRes.stdout) as {
    cleanedInstallDirs?: string[];
    added: Array<{ label: string; version: string; registry: string; updated: boolean }>;
  };
  assert.equal(upgradeJson.added[0].label, 'Acme Gateway v2');
  assert.equal(upgradeJson.added[0].version, '1.1.0');
  assert.equal(upgradeJson.added[0].registry, registryUrl);
  assert.equal(upgradeJson.added[0].updated, true);
  assert.equal(upgradeJson.cleanedInstallDirs?.length, 1);

  const dirsAfterUpgrade = await listInstallDirs(stateDir);
  assert.equal(dirsAfterUpgrade.length, 1);
  assert.notEqual(dirsAfterUpgrade[0], dirsAfterV1[0]);

  // Verify options persisted across upgrade
  const listed = await listProviderExtensionEntries(stateDir, env);
  assert.deepEqual(listed.entries[0].options, { region: 'us-west' });

  // 8. --upgrade by extension ID also works and reuses package + registry
  const hitsBeforeIdUpgrade = registryHitCount;
  const idUpgrade = await runCli(
    ['provider', 'extension', 'add', 'acme-gateway', '--upgrade'],
    env,
  );
  assert.equal(idUpgrade.exitCode, 0, idUpgrade.stderr);
  assert.ok(registryHitCount > hitsBeforeIdUpgrade);
  assert.equal((await listInstallDirs(stateDir)).length, 1);
});

test('legacy provider-extensions.json compatibility, multi-target --options 400 guard, and safe protection of unmanaged files', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-prov-ext-compat-'));
  const stateDir = join(root, 'state');
  const userDir = join(root, 'user-mods');
  await mkdir(stateDir, { recursive: true });
  await mkdir(userDir, { recursive: true });
  t.after(async () => {
    await chmod(stateDir, 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  const env: NodeJS.ProcessEnv = { ...process.env, PIER_STATE_DIR: stateDir };
  delete env.PIER_PROVIDER_EXTENSIONS;

  const legacyExt = join(userDir, 'legacy-gw.mjs');
  await writeFile(
    legacyExt,
    `export default {
  protocolVersion: 1,
  id: 'legacy-gw',
  label: 'Legacy Gateway',
  create({ options }) {
    return {
      providers: [
        {
          id: 'legacy-proxy',
          label: 'Legacy Proxy',
          wireApi: 'openai-responses',
          baseUrl: String(options.baseUrl ?? 'https://legacy.example.com/v1'),
        },
      ],
    };
  },
};\n`,
  );

  const secondExt = join(userDir, 'second-gw.mjs');
  await writeFile(
    secondExt,
    `export default {
  protocolVersion: 1,
  id: 'second-gw',
  label: 'Second Gateway',
  create() { return { providers: [] }; },
};\n`,
  );

  // 1. Hand-written legacy manifest with ONLY `{ module, options }` loads and lists cleanly
  const manifestFile = providerExtensionsFile(stateDir, env);
  await writeFile(
    manifestFile,
    JSON.stringify([{ module: legacyExt, options: { baseUrl: 'https://legacy.example.com/v1' } }]),
    { mode: 0o600 },
  );

  const readLegacy = await readProviderExtensionEntries(stateDir, env);
  assert.equal(readLegacy.entries.length, 1);
  assert.equal(readLegacy.entries[0].module, legacyExt);

  const listLegacy = await listProviderExtensionEntries(stateDir, env);
  assert.equal(listLegacy.entries.length, 1);
  assert.equal(listLegacy.entries[0].id, 'legacy-gw');
  assert.equal(listLegacy.entries[0].label, 'Legacy Gateway');
  assert.equal(listLegacy.entries[0].exists, true);
  assert.equal(listLegacy.entries[0].managed, false);

  const store = new ProviderStore(stateDir, env);
  const loadedIds = await loadProviderExtensions(stateDir, env, store);
  assert.deepEqual(loadedIds, ['legacy-gw']);
  assert.ok(store.list().some((p) => p.id === 'legacy-proxy' && p.source === 'extension'));
  await store.close();

  // 2. Removing legacy entry by ID MUST NOT delete the user's local file
  const rmLegacy = await removeProviderExtensionEntry(stateDir, 'legacy-gw', env);
  assert.equal(rmLegacy.remaining, 0);
  assert.equal(rmLegacy.cleanedInstallDirs, undefined);
  assert.equal(existsSync(legacyExt), true, 'unmanaged local extension file must never be deleted');

  // 3. Multi-target add with --options MUST reject with 400
  await assert.rejects(
    () =>
      addProviderExtensionEntries(stateDir, [legacyExt, secondExt], {
        options: { region: 'eu' },
        env,
      }),
    (err: unknown) =>
      err instanceof PierError && err.status === 400 && err.code === 'invalid_request',
  );

  // 4. Multi-target add without --options registers both cleanly
  const multiAdd = await addProviderExtensionEntries(stateDir, [legacyExt, secondExt], { env });
  assert.equal(multiAdd.added.length, 2);
  assert.equal(multiAdd.extensionId, undefined);

  // 5. Even if a manifest entry has a tampered installDir outside <stateDir>/provider-extensions/,
  // removing it MUST NOT delete that external directory!
  const protectedDir = join(root, 'do-not-delete');
  await mkdir(protectedDir, { recursive: true });
  await writeFile(join(protectedDir, 'keep.txt'), 'precious');
  await writeFile(
    manifestFile,
    JSON.stringify([
      {
        module: legacyExt,
        id: 'legacy-gw',
        installDir: protectedDir,
      },
    ]),
    { mode: 0o600 },
  );
  await removeProviderExtensionEntry(stateDir, 'legacy-gw', env);
  assert.equal(existsSync(join(protectedDir, 'keep.txt')), true);
  assert.equal(existsSync(legacyExt), true);

  // 6. Partial multi-target failure (good tarball + invalid local path) rolls back install-* dir atomically
  const goodPack = await packProviderExtension(root, {
    pkgName: '@acme/provider-atomic',
    version: '1.0.0',
    sourceCode: `export default { protocolVersion: 1, id: 'atomic-gw', create() { return { providers: [] }; } };\n`,
  });
  await assert.rejects(
    () =>
      addProviderExtensionEntries(stateDir, [goodPack.tarballPath, join(userDir, 'missing.mjs')], {
        env,
      }),
    (err: unknown) => err instanceof PierError && err.status === 400,
  );
  assert.deepEqual(await listInstallDirs(stateDir), []);
  assert.equal((await readProviderExtensionEntries(stateDir, env)).entries.length, 0);
});

test('end-to-end daemon integration: tgz provider extension serves provider list/test/models and emits restart hint when daemon is live', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-prov-ext-e2e-'));
  const stateDir = join(root, 'state');
  const npmCache = join(root, 'npm-cache');
  await mkdir(npmCache, { recursive: true });

  // Mock upstream OpenAI-compatible gateway
  const upstream = createServer((req, res) => {
    if (req.url === '/v1/models') {
      const auth = req.headers.authorization;
      if (auth !== 'Bearer acme-demo-token') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            { id: 'acme-model-fast', name: 'Acme Fast' },
            { id: 'acme-model-pro', name: 'Acme Pro' },
          ],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const upstreamPort = (upstream.address() as { port: number }).port;
  const upstreamBaseUrl = `http://127.0.0.1:${upstreamPort}/v1`;

  const port = await freePort();
  let daemonProc: import('node:child_process').ChildProcess | undefined;

  t.after(async () => {
    if (daemonProc && daemonProc.exitCode === null) {
      daemonProc.kill('SIGTERM');
      await new Promise<void>((resolveExit) => {
        daemonProc!.once('exit', () => resolveExit());
        setTimeout(() => {
          if (daemonProc && daemonProc.exitCode === null) daemonProc.kill('SIGKILL');
          resolveExit();
        }, 3000);
      });
    }
    await new Promise<void>((r) => upstream.close(() => r()));
    await chmod(stateDir, 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  const extPack = await packProviderExtension(root, {
    pkgName: '@acme/provider-gateway',
    version: '1.0.0',
    sourceCode: `export default {
  protocolVersion: 1,
  id: 'acme-gateway',
  label: 'Acme Gateway',
  create({ options }) {
    return {
      providers: [
        {
          id: 'acme-proxy',
          label: 'Acme Proxy Gateway',
          wireApi: 'openai-responses',
          baseUrl: String(options.baseUrl),
          defaultModel: 'acme-model-pro',
          resolveCredentials: async () => ({ apiKey: 'acme-demo-token' }),
        },
      ],
    };
  },
};\n`,
  });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PIER_STATE_DIR: stateDir,
    PIER_PORT: String(port),
    npm_config_cache: npmCache,
  };
  delete env.PIER_PROVIDER_EXTENSIONS;
  delete env.PIER_RUNTIME_CONFIG;
  delete env.PIER_PLUGINS_CONFIG;
  delete env.PIER_PLUGINS;

  // 1. Install extension from .tgz
  const addRes = await runCli(
    [
      'provider',
      'extension',
      'add',
      extPack.tarballPath,
      '--options',
      JSON.stringify({ baseUrl: upstreamBaseUrl }),
    ],
    env,
  );
  assert.equal(addRes.exitCode, 0, addRes.stderr);
  const installDir = JSON.parse(addRes.stdout).added[0].installDir as string;

  // 2. Start temporary `pier serve` on isolated port
  daemonProc = spawn(process.execPath, [cliEntry, 'serve'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let ready = false;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/access/password/status`);
      if (res.ok) {
        ready = true;
        break;
      }
    } catch {
      /* waiting for startup */
    }
    await delay(100);
  }
  assert.equal(ready, true, 'temporary pier serve must start and become reachable');

  // 3. Verify `pier provider list`, `test`, and `models` against live daemon
  const provList = await runCli(['provider', 'list'], env);
  assert.equal(provList.exitCode, 0, provList.stderr);
  const profiles = JSON.parse(provList.stdout) as Array<{
    id: string;
    source: string;
    extensionId?: string;
  }>;
  const acmeProfile = profiles.find((p) => p.id === 'acme-proxy');
  assert.equal(acmeProfile?.source, 'extension');
  assert.equal(acmeProfile?.extensionId, 'acme-gateway');

  const provTest = await runCli(['provider', 'test', 'acme-proxy'], env);
  assert.equal(provTest.exitCode, 0, provTest.stderr);
  const probeJson = JSON.parse(provTest.stdout) as { ok: boolean; models: string[] };
  assert.equal(probeJson.ok, true);
  assert.deepEqual(probeJson.models, ['acme-model-fast', 'acme-model-pro']);

  const provModels = await runCli(['provider', 'models', 'acme-proxy', '--refresh'], env);
  assert.equal(provModels.exitCode, 0, provModels.stderr);
  const modelsJson = JSON.parse(provModels.stdout) as { models: Array<{ id: string }> };
  assert.deepEqual(
    modelsJson.models.map((m) => m.id),
    ['acme-model-fast', 'acme-model-pro'],
  );

  // 4. Adding/removing an extension while daemon is live emits friendly restart hint on stderr without polluting stdout JSON
  const liveExt = join(root, 'live-hint-ext.mjs');
  await writeFile(
    liveExt,
    `export default { protocolVersion: 1, id: 'live-hint', create() { return { providers: [] }; } };\n`,
  );
  const liveAdd = await runCli(['provider', 'extension', 'add', liveExt], env);
  assert.equal(liveAdd.exitCode, 0, liveAdd.stderr);
  assert.equal(JSON.parse(liveAdd.stdout).extensionId, 'live-hint');
  assert.match(liveAdd.stderr, /重启.*pier serve|pier connect --restart/);

  const liveRm = await runCli(['provider', 'extension', 'remove', 'live-hint'], env);
  assert.equal(liveRm.exitCode, 0, liveRm.stderr);
  assert.equal(JSON.parse(liveRm.stdout).remaining, 1);
  assert.match(liveRm.stderr, /重启.*pier serve|pier connect --restart/);

  // 5. Remove managed extension and verify managed directory is cleaned up
  const rmManaged = await runCli(['provider', 'extension', 'remove', 'acme-gateway'], env);
  assert.equal(rmManaged.exitCode, 0, rmManaged.stderr);
  assert.equal(existsSync(installDir), false);
  assert.deepEqual(await listInstallDirs(stateDir), []);
});
