import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { PierPlugin } from '../packages/core/src/plugin.ts';
import { checkForUpdates } from '../apps/daemon/src/auto-update-checker.ts';
import {
  defaultAutoUpdateState,
  pendingExtensionUpdateSchema,
  writeAutoUpdateState,
} from '../apps/daemon/src/auto-update-config.ts';
import { upgradePendingExtensions } from '../apps/daemon/src/auto-update-extensions.ts';
import {
  reconcileStartupAgentSkills,
  scheduleStartupAgentSkillSync,
  syncAgentSkillsAfterUpgrade,
} from '../apps/daemon/src/auto-update-skill-sync.ts';
import { createAutoUpdateProgram } from '../apps/daemon/src/cli-auto-update.ts';
import { executeRestartHandoffPlan } from '../apps/daemon/src/daemon-restart.ts';
import {
  wireAutoUpdateApplyResultSchema,
  wireAutoUpdateStatusSchema,
} from '../apps/daemon/src/device-auto-update-rpc.ts';
import { addPluginEntries } from '../apps/daemon/src/plugins.ts';
import {
  addProviderExtensionEntries,
  providerExtensionsDir,
  readProviderExtensionEntries,
} from '../apps/daemon/src/provider-extensions.ts';
import { saveUpgrade, type UpgradeState } from '../apps/daemon/src/upgrade-state.ts';

const execFileAsync = promisify(execFile);
const cliEntry = resolve('apps/daemon/src/cli.ts');

async function runCli(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const res = await execFileAsync(process.execPath, [cliEntry, ...args], {
      env: { ...env, PIER_PORT: env.PIER_PORT ?? '1' },
    });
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

async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createNetServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to allocate port')));
        return;
      }
      const { port } = addr;
      srv.close(() => resolvePort(port));
    });
  });
}

async function packModule(
  workDir: string,
  pkgName: string,
  version: string,
  sourceCode: string,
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
      main: './index.js',
      exports: './index.js',
      files: ['index.js'],
    }),
  );
  await writeFile(join(pkgDir, 'index.js'), sourceCode);
  const { stdout } = await execFileAsync('npm', ['pack', '--quiet', '--ignore-scripts'], {
    cwd: pkgDir,
  });
  const tarballName = stdout.trim().split(/\r?\n/).pop()!;
  return await readFile(join(pkgDir, tarballName));
}

async function startMockRegistry(
  t: test.TestContext,
  packages: Record<string, { versions: Record<string, Buffer>; latest: () => string }>,
): Promise<string> {
  const sha = (buf: Buffer) => createHash('sha1').update(buf).digest('hex');
  const sockets = new Set<import('node:net').Socket>();
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? '/';
    const addr = server.address() as { port: number };
    const origin = `http://127.0.0.1:${addr.port}`;

    for (const [pkgName, spec] of Object.entries(packages)) {
      const encodedLower = pkgName.replace('/', '%2f');
      const encodedUpper = encodeURIComponent(pkgName);
      if (url === `/${encodedLower}/latest` || url === `/${encodedUpper}/latest`) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ name: pkgName, version: spec.latest() }));
        return;
      }
      if (url === `/${encodedLower}` || url === `/${encodedUpper}` || url === `/${pkgName}`) {
        const versionsObj: Record<string, unknown> = {};
        for (const [ver, bytes] of Object.entries(spec.versions)) {
          versionsObj[ver] = {
            name: pkgName,
            version: ver,
            type: 'module',
            main: './index.js',
            exports: './index.js',
            dist: {
              shasum: sha(bytes),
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
      for (const [ver, bytes] of Object.entries(spec.versions)) {
        if (url === `/tarballs/${encodeURIComponent(pkgName)}-${ver}.tgz`) {
          res.writeHead(200, { 'content-type': 'application/octet-stream' });
          res.end(bytes);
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

function makeUpgradeState(phase: UpgradeState['phase']): UpgradeState {
  const now = new Date().toISOString();
  return {
    kind: 'upgrade',
    phase,
    fromVersion: '0.16.17',
    targetVersion: '0.16.18',
    startedAt: now,
    updatedAt: now,
    expectedReturnSec: 180,
    lastError: null,
    rollbackVersion: phase === 'rolled_back' ? '0.16.17' : null,
    activePid: process.pid,
  };
}

test('provider-extension discovery: probes npm entries, prefers disk version with entry.version fallback, skips local paths/dirs, sanitizes registry, and blocks SSRF DNS', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-au-prov-disc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Managed npm provider extension with disk package.json (1.0.0 beats stale entry.version 0.9.0)
  const managedInstall1 = join(providerExtensionsDir(dir), 'install-aaa');
  const gw1PkgDir = join(managedInstall1, 'node_modules', '@example', 'provider-gateway');
  mkdirSync(gw1PkgDir, { recursive: true });
  writeFileSync(
    join(gw1PkgDir, 'package.json'),
    JSON.stringify({ name: '@example/provider-gateway', version: '1.0.0', main: 'index.js' }),
  );
  writeFileSync(join(gw1PkgDir, 'index.js'), 'export default {};\n');

  // 2. Managed npm provider extension WITHOUT disk package.json -> falls back to entry.version ('2.1.0')
  const managedInstall2 = join(providerExtensionsDir(dir), 'install-bbb');
  const gw2PkgDir = join(managedInstall2, 'node_modules', '@example', 'provider-fallback');
  mkdirSync(gw2PkgDir, { recursive: true });
  writeFileSync(join(gw2PkgDir, 'index.js'), 'export default {};\n');

  // 3. Managed npm provider extension with SSRF registry hostname
  const managedInstall3 = join(providerExtensionsDir(dir), 'install-ccc');
  const gw3PkgDir = join(managedInstall3, 'node_modules', '@example', 'provider-ssrf');
  mkdirSync(gw3PkgDir, { recursive: true });
  writeFileSync(
    join(gw3PkgDir, 'package.json'),
    JSON.stringify({ name: '@example/provider-ssrf', version: '1.0.0', main: 'index.js' }),
  );
  writeFileSync(join(gw3PkgDir, 'index.js'), 'export default {};\n');

  // 4. Local file provider extension (must be skipped)
  const localFile = join(dir, 'local-gateway.mjs');
  writeFileSync(localFile, 'export default {};\n');

  // 5. Local directory provider extension WITH `package` field but no `installDir` (must be skipped)
  const localDir = join(dir, 'local-pkg-gateway');
  mkdirSync(localDir, { recursive: true });
  writeFileSync(
    join(localDir, 'package.json'),
    JSON.stringify({ name: '@example/local-dir-gateway', version: '1.0.0', main: 'index.js' }),
  );
  writeFileSync(join(localDir, 'index.js'), 'export default {};\n');

  writeFileSync(
    join(dir, 'provider-extensions.json'),
    JSON.stringify([
      {
        id: 'example-gw',
        module: join(gw1PkgDir, 'index.js'),
        package: '@example/provider-gateway',
        version: '0.9.0',
        registry: 'https://user:secret-token@gw-registry.example.test/',
        installDir: managedInstall1,
        options: { baseUrl: 'https://api.example.test' },
      },
      {
        id: 'fallback-gw',
        module: join(gw2PkgDir, 'index.js'),
        package: '@example/provider-fallback',
        version: '2.1.0',
        registry: 'https://gw-registry.example.test/',
        installDir: managedInstall2,
      },
      {
        id: 'ssrf-gw',
        module: join(gw3PkgDir, 'index.js'),
        package: '@example/provider-ssrf',
        version: '1.0.0',
        registry: 'https://evil-meta.example.test/',
        installDir: managedInstall3,
      },
      {
        id: 'local-file-gw',
        module: localFile,
      },
      {
        id: 'local-dir-gw',
        module: join(localDir, 'index.js'),
        package: '@example/local-dir-gateway',
        version: '1.0.0',
      },
    ]),
  );

  const requestedUrls: string[] = [];
  const lookupImpl = async (host: string) => {
    if (host === 'evil-meta.example.test') {
      return [{ address: '169.254.169.254', family: 4 }];
    }
    return [{ address: '203.0.113.10', family: 4 }];
  };
  const fetchImpl = async (input: string | URL) => {
    const url = String(input);
    requestedUrls.push(url);
    if (url.includes(encodeURIComponent('@ai-pier/cli'))) {
      return { ok: true, status: 200, json: async () => ({ version: '0.16.12' }) };
    }
    if (url.includes(encodeURIComponent('@example/provider-gateway'))) {
      return { ok: true, status: 200, json: async () => ({ version: '1.2.0' }) };
    }
    if (url.includes(encodeURIComponent('@example/provider-fallback'))) {
      return { ok: true, status: 200, json: async () => ({ version: '2.2.0' }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  // First check without skippedVersions: BOTH disk-version gw1 AND entry.version-fallback gw2 are discovered!
  const unskipped = await checkForUpdates({
    stateDir: dir,
    currentVersion: '0.16.12',
    includeExtensions: true,
    cliRegistry: 'https://registry.example.test/',
    lookupImpl,
    fetchImpl,
  });
  assert.equal(unskipped.pendingExtensions.length, 2);
  assert.deepEqual(
    unskipped.pendingExtensions.find((item) => item.packageName === '@example/provider-fallback'),
    {
      kind: 'provider-extension',
      id: 'fallback-gw',
      packageName: '@example/provider-fallback',
      currentVersion: '2.1.0',
      latestVersion: '2.2.0',
      registry: 'https://gw-registry.example.test/',
    },
  );

  // Second check with skippedVersions: gw2 is filtered out, gw1 remains, credentials stripped, SSRF & local blocked
  const result = await checkForUpdates({
    stateDir: dir,
    currentVersion: '0.16.12',
    includeExtensions: true,
    cliRegistry: 'https://registry.example.test/',
    skippedVersions: ['@example/provider-fallback@2.2.0'],
    lookupImpl,
    fetchImpl,
  });

  assert.equal(result.cliUpdateAvailable, false);
  assert.equal(result.pendingExtensions.length, 1);
  assert.deepEqual(result.pendingExtensions[0], {
    kind: 'provider-extension',
    id: 'example-gw',
    packageName: '@example/provider-gateway',
    currentVersion: '1.0.0',
    latestVersion: '1.2.0',
    registry: 'https://gw-registry.example.test/',
  });
  assert.ok(
    !result.pendingExtensions[0].registry?.includes('secret-token'),
    'registry credentials must be stripped',
  );
  assert.ok(
    !requestedUrls.some((u) => u.includes('local-dir-gateway')),
    'local directory provider extension must not be queried against registry',
  );
  assert.ok(
    !requestedUrls.some((u) => u.includes('evil-meta.example.test')),
    'SSRF-blocked registry must not be fetched',
  );
  assert.ok(
    result.errors.some((e) => e.includes('Unsafe registry DNS resolution rejected')),
    'SSRF rejection should be recorded in errors',
  );
});

test('upgradePendingExtensions upgrades provider-extension via real npm registry preserving options & sanitized registry (including legacy credentialed prevEntry.registry fallback) with fault isolation and SSRF guard', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-au-prov-upg-'));
  const stateDir = join(root, 'state');
  const npmCache = join(root, 'npm-cache');
  await mkdir(npmCache, { recursive: true });
  t.after(async () => {
    await chmod(stateDir, 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  const makeGwCode = (label: string) => `export default {
  protocolVersion: 1,
  id: 'example-gateway',
  label: ${JSON.stringify(label)},
  create() { return { providers: [] }; },
};\n`;

  const v1Bytes = await packModule(
    root,
    '@example/provider-gateway',
    '1.0.0',
    makeGwCode('Gateway v1'),
  );
  const v2Bytes = await packModule(
    root,
    '@example/provider-gateway',
    '1.1.0',
    makeGwCode('Gateway v2'),
  );
  const v3Bytes = await packModule(
    root,
    '@example/provider-gateway',
    '1.2.0',
    makeGwCode('Gateway v3'),
  );

  let latestVer = '1.0.0';
  const registryUrl = await startMockRegistry(t, {
    '@example/provider-gateway': {
      versions: { '1.0.0': v1Bytes, '1.1.0': v2Bytes, '1.2.0': v3Bytes },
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

  // Install v1.0.0 with custom options and registry
  await addProviderExtensionEntries(stateDir, ['@example/provider-gateway'], {
    registry: registryUrl,
    options: { baseUrl: 'https://gateway.example.test/v1', region: 'ap-east' },
    env,
  });

  // Also add an entry with an SSRF registry hostname to test SSRF rejection + single-item fault isolation
  const ssrfInstall = join(providerExtensionsDir(stateDir), 'install-ssrf');
  const ssrfPkgDir = join(ssrfInstall, 'node_modules', '@example', 'provider-bad');
  await mkdir(ssrfPkgDir, { recursive: true });
  await writeFile(join(ssrfPkgDir, 'index.js'), 'export default {};\n');
  const manifestBefore = await readProviderExtensionEntries(stateDir, env);
  manifestBefore.entries.push({
    id: 'bad-gw',
    module: join(ssrfPkgDir, 'index.js'),
    package: '@example/provider-bad',
    version: '1.0.0',
    registry: 'https://ssrf-upgrade.example.test/',
    installDir: ssrfInstall,
  });
  await writeFile(manifestBefore.file, JSON.stringify(manifestBefore.entries, null, 2));

  latestVer = '1.1.0';
  const check = await checkForUpdates({
    stateDir,
    currentVersion: '0.16.12',
    includeExtensions: true,
    cliRegistry: registryUrl,
    env,
    lookupImpl: async (host) => {
      if (host === 'ssrf-upgrade.example.test') return [{ address: '169.254.169.254', family: 4 }];
      return [{ address: '127.0.0.1', family: 4 }];
    },
  });
  assert.equal(check.pendingExtensions.length, 1);
  assert.equal(check.pendingExtensions[0].kind, 'provider-extension');
  assert.equal(check.pendingExtensions[0].latestVersion, '1.1.0');

  const results = await upgradePendingExtensions(
    stateDir,
    [
      {
        kind: 'provider-extension',
        id: 'bad-gw',
        packageName: '@example/provider-bad',
        currentVersion: '1.0.0',
        latestVersion: '1.1.0',
        registry: 'https://ssrf-upgrade.example.test/',
      },
      check.pendingExtensions[0],
      {
        kind: 'provider-extension',
        id: 'removed-gw',
        packageName: '@example/provider-removed',
        currentVersion: '1.0.0',
        latestVersion: '1.1.0',
      },
    ],
    {
      env,
      lookupImpl: async (host) => {
        if (host === 'ssrf-upgrade.example.test')
          return [{ address: '169.254.169.254', family: 4 }];
        return [{ address: '203.0.113.10', family: 4 }];
      },
    },
  );

  assert.equal(results.length, 3);
  assert.equal(results[0].upgraded, false);
  assert.match(results[0].error ?? '', /Unsafe registry DNS resolution rejected/);
  assert.equal(results[1].kind, 'provider-extension');
  assert.equal(results[1].upgraded, true);
  assert.equal(results[1].preservedOptions, true);
  assert.equal(results[1].registry, registryUrl);
  assert.equal(results[2].upgraded, false);
  assert.equal(results[2].error, undefined);

  const after = await readProviderExtensionEntries(stateDir, env);
  const upgraded = after.entries.find((e) => e.package === '@example/provider-gateway');
  assert.ok(upgraded);
  assert.equal(upgraded.version, '1.1.0');
  assert.equal(upgraded.label, 'Gateway v2');
  assert.equal(upgraded.registry, registryUrl);
  assert.deepEqual(upgraded.options, {
    baseUrl: 'https://gateway.example.test/v1',
    region: 'ap-east',
  });

  // Verify provider-extensions.ts sanitizes a legacy credentialed prevEntry.registry on upgrade
  const credentialedRegistry = registryUrl.replace('http://', 'http://legacy-user:legacy-secret@');
  const legacyEntries = after.entries.map((entry) =>
    entry.package === '@example/provider-gateway'
      ? { ...entry, registry: credentialedRegistry }
      : entry,
  );
  await writeFile(after.file, JSON.stringify(legacyEntries, null, 2));
  latestVer = '1.2.0';
  await addProviderExtensionEntries(stateDir, ['@example/provider-gateway@1.2.0'], {
    upgrade: true,
    env,
  });
  const afterSanitized = await readProviderExtensionEntries(stateDir, env);
  const sanitizedEntry = afterSanitized.entries.find(
    (e) => e.package === '@example/provider-gateway',
  );
  assert.ok(sanitizedEntry);
  assert.equal(sanitizedEntry.version, '1.2.0');
  assert.equal(sanitizedEntry.registry, registryUrl);
  assert.ok(!sanitizedEntry.registry?.includes('legacy-secret'));
  assert.deepEqual(sanitizedEntry.options, {
    baseUrl: 'https://gateway.example.test/v1',
    region: 'ap-east',
  });
});

test('wire RPC schemas and CLI auto-update surface accept provider-extension kind cleanly', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-au-prov-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const extItem = {
    kind: 'provider-extension' as const,
    id: 'example-gw',
    packageName: '@example/provider-gateway',
    currentVersion: '1.0.0',
    latestVersion: '1.1.0',
    registry: 'https://registry.example.test/',
  };
  assert.equal(pendingExtensionUpdateSchema.safeParse(extItem).success, true);

  const statusPayload = {
    ...defaultAutoUpdateState(),
    pendingExtensions: [extItem],
    phase: 'update_available' as const,
    currentVersion: '0.16.12',
    eligible: true,
    ineligibleReason: null,
    ineligibleMessage: null,
    canSelfRestart: true,
    hasUpdate: true,
    expectedReturnSec: 180,
  };
  assert.equal(wireAutoUpdateStatusSchema.safeParse(statusPayload).success, true);
  assert.equal(
    wireAutoUpdateApplyResultSchema.safeParse({
      updating: true,
      currentVersion: '0.16.12',
      expectedReturnSec: 180,
      targetVersion: null,
      pendingExtensions: [extItem],
    }).success,
    true,
  );

  writeAutoUpdateState(dir, {
    ...defaultAutoUpdateState(),
    pendingExtensions: [extItem],
    phase: 'update_available',
  });
  const outputs: unknown[] = [];
  const program = createAutoUpdateProgram({
    config: { state: dir, port: 1 },
    cliVersion: '0.16.12',
    client: () => ({
      requestJson: async () => {
        throw new Error('offline expected');
      },
    }),
    output: (val) => outputs.push(val),
    isReachable: async () => false,
  });
  await program.parseAsync(['node', 'pier', 'auto-update', 'status']);
  const out = outputs[0] as { hasUpdate: boolean; pendingExtensions: Array<{ kind: string }> };
  assert.equal(out.hasUpdate, true);
  assert.equal(out.pendingExtensions.length, 1);
  assert.equal(out.pendingExtensions[0].kind, 'provider-extension');
});

test('pier skill sync refreshes drifted skills, performs zero-write idempotent no-op when unchanged, preserves hand-written skills, and skips absent hosts', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-skill-sync-cli-'));
  const stateDir = join(root, 'state');
  const homeDir = join(root, 'home');
  const customRoot = join(root, 'custom-skills');
  await mkdir(customRoot, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const agentsCorePath = join(homeDir, '.agents', 'skills', 'ai-pier', 'SKILL.md');
  await mkdir(join(homeDir, '.agents', 'skills', 'ai-pier'), { recursive: true });
  await writeFile(agentsCorePath, '<!-- pier-skill: cli=0.0.1 plugins=none -->\nOLD CORE SKILL\n');
  await mkdir(join(homeDir, '.agents', 'skills', 'user-own'), { recursive: true });
  const userOwnPath = join(homeDir, '.agents', 'skills', 'user-own', 'SKILL.md');
  await writeFile(userOwnPath, '---\nname: user-own\n---\nHand-written\n');
  await mkdir(join(homeDir, '.agents', 'skills', 'conflict-skill'), { recursive: true });
  const conflictPath = join(homeDir, '.agents', 'skills', 'conflict-skill', 'SKILL.md');
  await writeFile(conflictPath, '---\nname: conflict-skill\n---\nDo not clobber\n');

  const pluginPath = join(root, 'demo-skill-plugin.mjs');
  await writeFile(
    pluginPath,
    `export default {
  protocolVersion: 1,
  id: 'demo-guide-plugin',
  name: 'Demo Guide',
  version: '1.2.0',
  skillSummary: '## Demo Guide v1.2.0',
  skills: [
    {
      name: 'demo-guide',
      description: 'Progressive guide for demo plugin',
      body: '# Demo Guide v1.2.0',
      references: { 'doc.md': 'Reference v1.2.0' },
    },
    {
      name: 'conflict-skill',
      description: 'Should skip unmanaged conflict',
      body: '# Must not overwrite',
    },
  ],
};\n`,
  );

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    PIER_STATE_DIR: stateDir,
    PIER_SKILL_ROOTS: customRoot,
  };
  delete env.PIER_PLUGINS_CONFIG;
  delete env.PIER_PLUGINS;

  await addPluginEntries(stateDir, [pluginPath], { env });
  const agentsPluginSkill = join(homeDir, '.agents', 'skills', 'demo-guide', 'SKILL.md');
  assert.equal(existsSync(agentsPluginSkill), false);

  // First sync refreshes drifted core & plugin skills
  const syncRes = await runCli(['skill', 'sync'], env);
  assert.equal(syncRes.exitCode, 0, syncRes.stderr);
  const syncJson = JSON.parse(syncRes.stdout) as {
    refreshed: string[];
    unchanged?: string[];
    skipped?: Array<{ name: string }>;
  };
  assert.ok(syncJson.refreshed.includes(agentsCorePath));
  assert.ok(syncJson.refreshed.includes(agentsPluginSkill));
  assert.ok(syncJson.refreshed.includes(join(customRoot, 'demo-guide', 'SKILL.md')));
  assert.ok(syncJson.skipped?.some((s) => s.name === 'conflict-skill'));

  const coreAfter = await readFile(agentsCorePath, 'utf8');
  assert.match(coreAfter, /## Demo Guide v1\.2\.0/);
  assert.match(coreAfter, /demo-guide-plugin@1\.2\.0/);
  assert.equal(
    await readFile(
      join(homeDir, '.agents', 'skills', 'demo-guide', 'references', 'doc.md'),
      'utf8',
    ),
    'Reference v1.2.0',
  );
  assert.equal(await readFile(userOwnPath, 'utf8'), '---\nname: user-own\n---\nHand-written\n');
  assert.equal(
    await readFile(conflictPath, 'utf8'),
    '---\nname: conflict-skill\n---\nDo not clobber\n',
  );
  assert.equal(existsSync(join(homeDir, '.codex')), false);
  assert.equal(existsSync(join(homeDir, '.claude')), false);

  // Second sync is a true zero-write no-op (mtime untouched)
  const coreMtime1 = (await stat(agentsCorePath)).mtimeMs;
  const pluginMtime1 = (await stat(agentsPluginSkill)).mtimeMs;
  await delay(25);
  const syncRes2 = await runCli(['skill', 'sync'], env);
  assert.equal(syncRes2.exitCode, 0, syncRes2.stderr);
  const syncJson2 = JSON.parse(syncRes2.stdout) as {
    refreshed: string[];
    unchanged?: string[];
  };
  assert.deepEqual(syncJson2.refreshed, []);
  assert.ok(syncJson2.unchanged?.includes(agentsCorePath));
  assert.ok(syncJson2.unchanged?.includes(agentsPluginSkill));
  assert.equal((await stat(agentsCorePath)).mtimeMs, coreMtime1);
  assert.equal((await stat(agentsPluginSkill)).mtimeMs, pluginMtime1);
});

test('syncAgentSkillsAfterUpgrade preserves partial successes on non-zero exit and enforces bounded SIGKILL timeout', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-skill-sync-partial-'));
  const stateDir = join(root, 'state');
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') await chmod(stateDir, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));

  // 1. Partial failure (exitCode=1 with stdout JSON containing refreshed + errors) must preserve refreshed/removed
  const warnings: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const partialOutcome = await syncAgentSkillsAfterUpgrade({
    entryScript: cliEntry,
    stateDir,
    execImpl: async () => {
      const err = new Error('Command failed') as Error & {
        code: number;
        stdout: string;
        stderr: string;
      };
      err.code = 1;
      err.stdout = JSON.stringify({
        refreshed: ['/home/user/.agents/skills/ai-pier/SKILL.md'],
        removed: ['/home/user/.agents/skills/old-skill'],
        errors: [
          {
            target: 'claude',
            path: '/home/user/.claude/skills',
            error: 'EACCES: permission denied',
          },
        ],
      });
      err.stderr = 'Skill 同步失败（/home/user/.claude/skills）：EACCES';
      throw err;
    },
    logWarn: (event, fields) => warnings.push({ event, fields }),
  });
  assert.equal(partialOutcome.ok, false);
  assert.equal(partialOutcome.partial, true);
  assert.deepEqual(partialOutcome.refreshed, ['/home/user/.agents/skills/ai-pier/SKILL.md']);
  assert.deepEqual(partialOutcome.removed, ['/home/user/.agents/skills/old-skill']);
  assert.equal(partialOutcome.errors.length, 1);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].event, 'pier.auto_update.skill_sync_failed');
  assert.equal(warnings[0].fields.partial, true);
  assert.equal(warnings[0].fields.refreshedCount, 1);

  // 2. Bounded timeout + SIGKILL isolation
  const hangScript = join(root, 'hang-cli.js');
  await writeFile(hangScript, 'setTimeout(() => {}, 60_000);\n');
  const timeoutWarnings: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const timeoutOutcome = await syncAgentSkillsAfterUpgrade({
    entryScript: hangScript,
    stateDir,
    timeoutMs: 250,
    logWarn: (event, fields) => timeoutWarnings.push({ event, fields }),
  });
  assert.equal(timeoutOutcome.ok, false);
  assert.equal(timeoutOutcome.partial, false);
  assert.equal(timeoutOutcome.timedOut, true);
  assert.equal(timeoutWarnings.length, 1);
  assert.equal(timeoutWarnings[0].event, 'pier.auto_update.skill_sync_failed');
  assert.equal(timeoutWarnings[0].fields.timedOut, true);
});

test('read-only host directory partial failure preserves writable target refresh via real CLI (skips under root/win32)', async (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) {
    t.skip('POSIX non-root chmod 0o500 permission test skipped on Windows or root');
    return;
  }

  const root = await mkdtemp(join(tmpdir(), 'pier-skill-sync-ro-'));
  const stateDir = join(root, 'state');
  const homeDir = join(root, 'home');
  const customRoot = join(root, 'writable-skills');
  const roSkillsDir = join(homeDir, '.claude', 'skills');
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await chmod(stateDir, 0o700);
  await mkdir(customRoot, { recursive: true });
  await mkdir(roSkillsDir, { recursive: true });
  const writableCore = join(customRoot, 'ai-pier', 'SKILL.md');
  await mkdir(join(customRoot, 'ai-pier'), { recursive: true });
  await writeFile(writableCore, '<!-- pier-skill: cli=0.0.1 plugins=none -->\nSTALE\n');
  t.after(async () => {
    await chmod(roSkillsDir, 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  const pluginPath = join(root, 'ro-plugin.mjs');
  await writeFile(
    pluginPath,
    `export default {
  protocolVersion: 1,
  id: 'ro-test',
  name: 'RO Test',
  version: '1.0.0',
  skills: [{ name: 'ro-guide', description: 'RO guide', body: '# RO Guide' }],
};\n`,
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    PIER_STATE_DIR: stateDir,
    PIER_SKILL_ROOTS: customRoot,
  };
  delete env.PIER_PLUGINS_CONFIG;
  delete env.PIER_PLUGINS;
  await addPluginEntries(stateDir, [pluginPath], { env });

  await chmod(roSkillsDir, 0o500);
  const warnings: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const outcome = await syncAgentSkillsAfterUpgrade({
    entryScript: cliEntry,
    stateDir,
    env,
    logWarn: (event, fields) => warnings.push({ event, fields }),
  });

  assert.equal(outcome.ok, false);
  assert.equal(outcome.partial, true);
  assert.ok(outcome.refreshed.includes(writableCore));
  assert.ok(outcome.refreshed.includes(join(customRoot, 'ro-guide', 'SKILL.md')));
  assert.ok(outcome.errors.some((e) => e.target === 'claude'));
  assert.equal(warnings[0]?.event, 'pier.auto_update.skill_sync_failed');
  assert.equal(warnings[0]?.fields.partial, true);
});

test('startup Agent Skills reconciliation: closes first-hop bootstrap gap, enforces zero-write idempotency, never pollutes on rollback, and isolates errors', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-startup-skill-sync-'));
  const homeDir = join(root, 'home');
  const stateDir = join(homeDir, '.local', 'state', 'ai-pier');
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') await chmod(stateDir, 0o700);
  await mkdir(join(homeDir, '.agents', 'skills', 'ai-pier'), { recursive: true });
  await mkdir(join(homeDir, '.agents', 'skills', 'hand-written'), { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const corePath = join(homeDir, '.agents', 'skills', 'ai-pier', 'SKILL.md');
  const handWrittenPath = join(homeDir, '.agents', 'skills', 'hand-written', 'SKILL.md');
  const staleCoreBody = '<!-- pier-skill: cli=0.16.17 plugins=none -->\nOLD v0.16.17\n';
  await writeFile(corePath, staleCoreBody);
  await writeFile(handWrittenPath, '---\nname: hand-written\n---\nKeep me\n');

  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevXdgState = process.env.XDG_STATE_HOME;
  const prevPierState = process.env.PIER_STATE_DIR;
  const prevDisableAutoSync = process.env.PIER_DISABLE_AUTO_SKILL_SYNC;
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  delete process.env.XDG_STATE_HOME;
  delete process.env.PIER_STATE_DIR;
  delete process.env.PIER_DISABLE_AUTO_SKILL_SYNC;
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    if (prevXdgState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevXdgState;
    if (prevPierState === undefined) delete process.env.PIER_STATE_DIR;
    else process.env.PIER_STATE_DIR = prevPierState;
    if (prevDisableAutoSync === undefined) delete process.env.PIER_DISABLE_AUTO_SKILL_SYNC;
    else process.env.PIER_DISABLE_AUTO_SKILL_SYNC = prevDisableAutoSync;
  });

  const samplePluginV2: PierPlugin = {
    protocolVersion: 1,
    id: 'demo-startup-plugin',
    name: 'Demo Startup Plugin',
    version: '1.1.0',
    skillSummary: '## Demo Startup Plugin v1.1.0',
    skills: [
      {
        name: 'startup-playbook',
        description: 'Startup playbook v1.1.0',
        body: '# Startup Playbook v1.1.0',
        references: { 'guide.md': 'Guide v1.1.0' },
      },
    ],
  };

  // 0. Early synchronous cancel() before setImmediate fires must settle `done` to null cleanly
  const earlyCancelHandle = scheduleStartupAgentSkillSync({
    stateDir,
    cliVersion: '0.16.18',
    plugins: [samplePluginV2],
  });
  earlyCancelHandle.cancel();
  assert.equal(await earlyCancelHandle.done, null);
  assert.equal(await readFile(corePath, 'utf8'), staleCoreBody);

  // 1. Rollback safety: booting during `verifying` then shutting down (or rolling back) NEVER writes disk skills!
  saveUpgrade(stateDir, makeUpgradeState('verifying'));
  let shuttingDown = false;
  const rollbackHandle = scheduleStartupAgentSkillSync({
    stateDir,
    cliVersion: '0.16.18',
    plugins: [samplePluginV2],
    isShuttingDown: () => shuttingDown,
    verifyPollIntervalMs: 30,
    maxVerifyPolls: 20,
  });
  await delay(50);
  // Still verifying -> must NOT have written yet!
  assert.equal(await readFile(corePath, 'utf8'), staleCoreBody);
  assert.equal(existsSync(join(homeDir, '.agents', 'skills', 'startup-playbook')), false);
  // Rollback triggers shutdown before completion
  saveUpgrade(stateDir, makeUpgradeState('rolling_back'));
  shuttingDown = true;
  rollbackHandle.cancel();
  assert.equal(await rollbackHandle.done, null);
  assert.equal(await readFile(corePath, 'utf8'), staleCoreBody);
  assert.equal(existsSync(join(homeDir, '.agents', 'skills', 'startup-playbook')), false);

  // Also aborts immediately when pluginLoadFailureCount > 0 during verifying
  saveUpgrade(stateDir, makeUpgradeState('verifying'));
  const pluginFailHandle = scheduleStartupAgentSkillSync({
    stateDir,
    cliVersion: '0.16.18',
    plugins: [samplePluginV2],
    pluginLoadFailureCount: 1,
    verifyPollIntervalMs: 20,
    maxVerifyPolls: 5,
  });
  assert.equal(await pluginFailHandle.done, null);
  assert.equal(await readFile(corePath, 'utf8'), staleCoreBody);

  // 2. First-hop success: booting during `verifying` -> transitions to `completed` -> automatically refreshes skills!
  saveUpgrade(stateDir, makeUpgradeState('verifying'));
  const infoLogs: string[] = [];
  const firstHopHandle = scheduleStartupAgentSkillSync({
    stateDir,
    cliVersion: '0.16.18',
    plugins: [samplePluginV2],
    verifyPollIntervalMs: 30,
    maxVerifyPolls: 20,
    log: {
      info: (_fields, msg) => infoLogs.push(msg),
    },
  });
  await delay(45);
  assert.equal(await readFile(corePath, 'utf8'), staleCoreBody);
  saveUpgrade(stateDir, makeUpgradeState('completed'));
  const firstHopRes = await firstHopHandle.done;
  assert.ok(firstHopRes);
  assert.equal(firstHopRes.ok, true);
  assert.ok(firstHopRes.refreshed.includes(corePath));
  assert.ok(
    firstHopRes.refreshed.includes(
      join(homeDir, '.agents', 'skills', 'startup-playbook', 'SKILL.md'),
    ),
  );
  assert.ok(infoLogs.includes('pier.startup.skill_sync_completed'));
  assert.match(await readFile(corePath, 'utf8'), /<!-- pier-skill: cli=0\.16\.18 /);
  assert.match(await readFile(corePath, 'utf8'), /## Demo Startup Plugin v1\.1\.0/);
  assert.equal(await readFile(handWrittenPath, 'utf8'), '---\nname: hand-written\n---\nKeep me\n');
  assert.equal(existsSync(join(homeDir, '.claude')), false);
  assert.equal(existsSync(join(homeDir, '.codex')), false);

  // 3. Second startup with identical version + plugins: TRUE ZERO-WRITE NO-OP (mtime unchanged!)
  const pluginSkillPath = join(homeDir, '.agents', 'skills', 'startup-playbook', 'SKILL.md');
  const coreMtimeBefore = (await stat(corePath)).mtimeMs;
  const pluginMtimeBefore = (await stat(pluginSkillPath)).mtimeMs;
  await delay(25);
  const secondRun = await reconcileStartupAgentSkills({
    cliVersion: '0.16.18',
    plugins: [samplePluginV2],
  });
  assert.equal(secondRun.ok, true);
  assert.deepEqual(secondRun.refreshed, []);
  assert.deepEqual(secondRun.removed, []);
  assert.ok(secondRun.unchanged.includes(corePath));
  assert.ok(secondRun.unchanged.includes(pluginSkillPath));
  assert.equal((await stat(corePath)).mtimeMs, coreMtimeBefore);
  assert.equal((await stat(pluginSkillPath)).mtimeMs, pluginMtimeBefore);

  // 4. Error isolation: throwing env/path logs pier.startup.skill_sync_failed without throwing
  const warnLogs: string[] = [];
  const errOutcome = await reconcileStartupAgentSkills({
    cliVersion: '0.16.18',
    plugins: [],
    env: { ...process.env, PIER_SKILL_ROOTS: 'relative/invalid/path' },
    log: {
      warn: (_fields, msg) => warnLogs.push(msg),
    },
  });
  assert.equal(errOutcome.ok, false);
  assert.ok(warnLogs.includes('pier.startup.skill_sync_failed'));
});

test('E2E real pier serve startup reconciles stale Agent Skills asynchronously after listen without blocking handoff', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-serve-skill-e2e-'));
  const homeDir = join(root, 'home');
  const stateDir = join(homeDir, '.local', 'state', 'ai-pier');
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') await chmod(stateDir, 0o700);
  await mkdir(join(homeDir, '.agents', 'skills', 'ai-pier'), { recursive: true });
  await mkdir(join(homeDir, '.agents', 'skills', 'user-handwritten'), { recursive: true });
  const corePath = join(homeDir, '.agents', 'skills', 'ai-pier', 'SKILL.md');
  const userPath = join(homeDir, '.agents', 'skills', 'user-handwritten', 'SKILL.md');
  await writeFile(corePath, '<!-- pier-skill: cli=0.0.1 plugins=none -->\nSTALE FIRST HOP\n');
  await writeFile(userPath, '---\nname: user-handwritten\n---\nUntouched\n');

  const port = await freePort();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    PIER_PORT: String(port),
    PIER_HOST: '127.0.0.1',
  };
  delete env.PIER_STATE_DIR;
  delete env.XDG_STATE_HOME;
  delete env.PIER_DISABLE_AUTO_SKILL_SYNC;
  delete env.PIER_PLUGINS_CONFIG;
  delete env.PIER_PLUGINS;
  delete env.PIER_RUNTIME_CONFIG;
  delete env.PIER_PROVIDER_EXTENSIONS;
  delete env.PIER_DATABASE_URL;

  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const child = spawn(process.execPath, [cliEntry, 'serve'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (chunk: Buffer) => stdoutChunks.push(chunk.toString('utf8')));
  child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk.toString('utf8')));
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise<void>((resolveExit) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolveExit();
        }, 5000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolveExit();
        });
      });
    }
    await rm(root, { recursive: true, force: true });
  });

  // Wait for daemon HTTP health check
  const deadline = Date.now() + 15_000;
  let healthy = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `pier serve exited early (${child.exitCode}):\nSTDOUT:\n${stdoutChunks.join('')}\nSTDERR:\n${stderrChunks.join('')}`,
      );
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/access/password/status`);
      if (res.ok) {
        healthy = true;
        break;
      }
    } catch {
      /* starting */
    }
    await delay(100);
  }
  assert.equal(
    healthy,
    true,
    `pier serve must become healthy\nSTDOUT:\n${stdoutChunks.join('')}\nSTDERR:\n${stderrChunks.join('')}`,
  );

  // Wait for non-blocking startup reconciliation to refresh stale ai-pier/SKILL.md
  const syncDeadline = Date.now() + 10_000;
  let refreshedBody = '';
  while (Date.now() < syncDeadline) {
    refreshedBody = await readFile(corePath, 'utf8');
    if (!refreshedBody.includes('STALE FIRST HOP')) break;
    await delay(100);
  }
  assert.ok(!refreshedBody.includes('STALE FIRST HOP'), 'stale skill must be refreshed on startup');
  assert.match(refreshedBody, /<!-- pier-skill: cli=\S+ plugins=none -->/);
  assert.equal(await readFile(userPath, 'utf8'), '---\nname: user-handwritten\n---\nUntouched\n');
  assert.equal(existsSync(join(homeDir, '.claude')), false);
  assert.equal(existsSync(join(homeDir, '.codex')), false);

  // Confirm executeRestartHandoffPlan delegates directly to runGuardedUpgrade with zero extra blocking
  const handoffResult = await executeRestartHandoffPlan(
    cliEntry,
    { stateDir, port, host: '127.0.0.1' },
    '0.16.17',
    { entry: cliEntry, version: '0.16.18' },
    {
      runGuardedUpgradeFn: async (plan) => {
        const installed = await plan.install!(async () => {});
        assert.equal(installed.version, '0.16.18');
        return { pid: 7777 };
      },
    },
  );
  assert.deepEqual(handoffResult, { pid: 7777 });
});
