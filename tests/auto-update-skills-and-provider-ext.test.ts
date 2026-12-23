import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { checkForUpdates } from '../apps/daemon/src/auto-update-checker.ts';
import {
  pendingExtensionUpdateSchema,
  writeAutoUpdateState,
  defaultAutoUpdateState,
} from '../apps/daemon/src/auto-update-config.ts';
import { upgradePendingExtensions } from '../apps/daemon/src/auto-update-extensions.ts';
import {
  shouldSyncSkillsAfterAutoUpdate,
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

test('provider-extension discovery: probes npm entries, prefers disk version with manifest fallback, skips local paths/dirs, sanitizes registry, and blocks SSRF DNS', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-au-prov-disc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Managed npm provider extension with disk package.json (1.0.0, newer than stale entry.version 0.9.0)
  const managedInstall1 = join(providerExtensionsDir(dir), 'install-aaa');
  const gw1PkgDir = join(managedInstall1, 'node_modules', '@example', 'provider-gateway');
  mkdirSync(gw1PkgDir, { recursive: true });
  writeFileSync(
    join(gw1PkgDir, 'package.json'),
    JSON.stringify({ name: '@example/provider-gateway', version: '1.0.0', main: 'index.js' }),
  );
  writeFileSync(join(gw1PkgDir, 'index.js'), 'export default {};\n');

  // 2. Managed npm provider extension without disk package.json -> falls back to entry.version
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
  const result = await checkForUpdates({
    stateDir: dir,
    currentVersion: '0.16.12',
    includeExtensions: true,
    cliRegistry: 'https://registry.example.test/',
    skippedVersions: ['@example/provider-fallback@2.2.0'],
    lookupImpl: async (host) => {
      if (host === 'evil-meta.example.test') {
        return [{ address: '169.254.169.254', family: 4 }];
      }
      return [{ address: '203.0.113.10', family: 4 }];
    },
    fetchImpl: async (input) => {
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
    },
  });

  // Only @example/provider-gateway qualifies (fallback was skipped, ssrf blocked, local entries ignored)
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

test('upgradePendingExtensions upgrades provider-extension via real npm registry preserving options & sanitized registry with fault isolation and SSRF guard', async (t) => {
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

  let latestVer = '1.0.0';
  const registryUrl = await startMockRegistry(t, {
    '@example/provider-gateway': {
      versions: { '1.0.0': v1Bytes, '1.1.0': v2Bytes },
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
  // 1. SSRF entry failed cleanly without aborting remaining items
  assert.equal(results[0].upgraded, false);
  assert.match(results[0].error ?? '', /Unsafe registry DNS resolution rejected/);
  // 2. Real npm provider-extension upgraded cleanly with options & registry preserved
  assert.equal(results[1].kind, 'provider-extension');
  assert.equal(results[1].upgraded, true);
  assert.equal(results[1].preservedOptions, true);
  assert.equal(results[1].registry, registryUrl);
  // 3. Missing entry skipped cleanly without error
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

test('pier skill sync refreshes existing core & plugin skills, preserves hand-written skills, skips absent hosts, and isolates read-only target errors', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-skill-sync-cli-'));
  const stateDir = join(root, 'state');
  const homeDir = join(root, 'home');
  const customRoot = join(root, 'custom-skills');
  await mkdir(customRoot, { recursive: true });
  t.after(async () => {
    await chmod(join(homeDir, '.claude', 'skills'), 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  // Pre-seed ~/.agents with old ai-pier/SKILL.md + user hand-written skill + conflicting unmanaged skill.
  // Leave ~/.codex absent to prove we never create absent host directories.
  await mkdir(join(homeDir, '.agents', 'skills', 'ai-pier'), { recursive: true });
  await writeFile(
    join(homeDir, '.agents', 'skills', 'ai-pier', 'SKILL.md'),
    '<!-- pier-skill: cli=0.0.1 plugins=none -->\nOLD CORE SKILL\n',
  );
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

  // Register plugin directly via addPluginEntries (simulating auto-update which does NOT invoke CLI reportChange)
  await addPluginEntries(stateDir, [pluginPath], { env });
  assert.equal(existsSync(join(homeDir, '.agents', 'skills', 'demo-guide', 'SKILL.md')), false);

  // Run `pier skill sync`
  const syncRes = await runCli(['skill', 'sync'], env);
  assert.equal(syncRes.exitCode, 0, syncRes.stderr);
  const syncJson = JSON.parse(syncRes.stdout) as {
    refreshed: string[];
    skipped?: Array<{ name: string }>;
  };
  assert.ok(syncJson.refreshed.includes(join(homeDir, '.agents', 'skills', 'ai-pier', 'SKILL.md')));
  assert.ok(
    syncJson.refreshed.includes(join(homeDir, '.agents', 'skills', 'demo-guide', 'SKILL.md')),
  );
  assert.ok(syncJson.refreshed.includes(join(customRoot, 'demo-guide', 'SKILL.md')));
  assert.ok(syncJson.skipped?.some((s) => s.name === 'conflict-skill'));

  const coreAfter = await readFile(
    join(homeDir, '.agents', 'skills', 'ai-pier', 'SKILL.md'),
    'utf8',
  );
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

  // Read-only target directory: fails gracefully, emits pier.auto_update.skill_sync_failed, never throws
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const claudeSkillsDir = join(homeDir, '.claude', 'skills');
    await mkdir(claudeSkillsDir, { recursive: true });
    await chmod(claudeSkillsDir, 0o500);
    const warnings: Array<{ event: string; fields: Record<string, unknown> }> = [];
    const syncOutcome = await syncAgentSkillsAfterUpgrade({
      entryScript: cliEntry,
      stateDir,
      env,
      logWarn: (event, fields) => warnings.push({ event, fields }),
    });
    assert.equal(syncOutcome.ok, false);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].event, 'pier.auto_update.skill_sync_failed');
  }
});

test('executeRestartHandoffPlan runs skill sync strictly AFTER healthy switch with targetEntry, skips rollback and runtime-only updates, and isolates sync failure/timeout', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-au-handoff-sync-'));
  const stateDir = join(root, 'state');
  const homeDir = join(root, 'home');
  await mkdir(stateDir, { recursive: true });
  await mkdir(homeDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const oldEntry = join(root, 'old-cli.js');
  const newEntry = join(root, 'new-cli.js');
  await writeFile(oldEntry, '// old\n');
  await writeFile(newEntry, '// new\n');

  // 1. CLI upgrade: skill sync runs strictly AFTER runGuardedUpgrade completes (outside 503 freeze), using NEW targetEntry
  const events: string[] = [];
  let syncedEntry = '';
  const cliResult = await executeRestartHandoffPlan(
    oldEntry,
    { stateDir, port: 4477, host: '127.0.0.1' },
    '0.16.12',
    { entry: newEntry, version: '0.16.13' },
    {
      runGuardedUpgradeFn: async (plan) => {
        events.push('upgrade:start');
        const installed = await plan.install!(async () => {});
        assert.equal(installed.entry, newEntry);
        events.push('upgrade:restarting_503_window');
        events.push('upgrade:completed_healthy');
        return { pid: 4242 };
      },
      syncSkillsFn: async (opts) => {
        events.push('skill_sync:start');
        syncedEntry = opts.entryScript;
        return {
          ok: true,
          entryScript: opts.entryScript,
          refreshed: [],
          removed: [],
          skippedCount: 0,
        };
      },
    },
  );
  assert.deepEqual(cliResult, { pid: 4242 });
  assert.equal(syncedEntry, newEntry);
  assert.deepEqual(events, [
    'upgrade:start',
    'upgrade:restarting_503_window',
    'upgrade:completed_healthy',
    'skill_sync:start',
  ]);

  // 2. Rollback: runGuardedUpgrade throws -> skill sync MUST NEVER run!
  let rollbackSyncCalled = false;
  await assert.rejects(
    () =>
      executeRestartHandoffPlan(
        oldEntry,
        { stateDir, port: 4477, host: '127.0.0.1' },
        '0.16.12',
        { entry: newEntry, version: '0.16.13' },
        {
          runGuardedUpgradeFn: async (plan) => {
            await plan.install!(async () => {});
            throw new Error('health probe failed，已自动回退至 0.16.12');
          },
          syncSkillsFn: async (opts) => {
            rollbackSyncCalled = true;
            return {
              ok: true,
              entryScript: opts.entryScript,
              refreshed: [],
              removed: [],
              skippedCount: 0,
            };
          },
        },
      ),
    /已自动回退/,
  );
  assert.equal(rollbackSyncCalled, false, 'skill sync must never run when upgrade rolls back');

  // 3. Pure runtime + provider-extension update -> skip skill sync!
  let nonPluginSyncCalled = false;
  await executeRestartHandoffPlan(
    oldEntry,
    { stateDir, port: 4477, host: '127.0.0.1' },
    '0.16.12',
    {
      extensions: [
        {
          kind: 'runtime',
          id: '@example/rt',
          packageName: '@example/rt',
          currentVersion: '1.0.0',
          latestVersion: '1.1.0',
        },
        {
          kind: 'provider-extension',
          id: 'example-gw',
          packageName: '@example/provider-gateway',
          currentVersion: '1.0.0',
          latestVersion: '1.1.0',
        },
      ],
    },
    {
      upgradeExtensionsFn: async (_dir, pending) =>
        pending.map((item) => ({
          kind: item.kind,
          id: item.id,
          packageName: item.packageName,
          targetVersion: item.latestVersion,
          preservedOptions: false,
          upgraded: true,
        })),
      runGuardedUpgradeFn: async (plan) => {
        await plan.install!(async () => {});
        return { pid: 4343 };
      },
      syncSkillsFn: async (opts) => {
        nonPluginSyncCalled = true;
        return {
          ok: true,
          entryScript: opts.entryScript,
          refreshed: [],
          removed: [],
          skippedCount: 0,
        };
      },
    },
  );
  assert.equal(nonPluginSyncCalled, false);
  assert.equal(
    shouldSyncSkillsAfterAutoUpdate({
      cliUpgraded: false,
      extensionResults: [
        { kind: 'runtime', upgraded: true },
        { kind: 'provider-extension', upgraded: true },
      ],
    }),
    false,
  );

  // 4. Skill sync failure or hang/timeout MUST NOT fail the upgrade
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
  assert.equal(timeoutOutcome.timedOut, true);
  assert.equal(timeoutWarnings.length, 1);
  assert.equal(timeoutWarnings[0].event, 'pier.auto_update.skill_sync_failed');
  assert.equal(timeoutWarnings[0].fields.timedOut, true);

  const okDespiteSyncThrow = await executeRestartHandoffPlan(
    oldEntry,
    { stateDir, port: 4477, host: '127.0.0.1' },
    '0.16.12',
    { entry: newEntry, version: '0.16.13' },
    {
      runGuardedUpgradeFn: async (plan) => {
        await plan.install!(async () => {});
        return { pid: 5151 };
      },
      syncSkillsFn: async () => {
        throw new Error('simulated unexpected sync error');
      },
    },
  );
  assert.deepEqual(okDespiteSyncThrow, { pid: 5151 });
});

test('E2E plugin auto-update syncs updated progressive skills via CLI entry after healthy switch while preserving hand-written skills', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-au-e2e-skill-'));
  const stateDir = join(root, 'state');
  const homeDir = join(root, 'home');
  const npmCache = join(root, 'npm-cache');
  await mkdir(stateDir, { recursive: true });
  await mkdir(npmCache, { recursive: true });
  await mkdir(join(homeDir, '.agents', 'skills', 'ai-pier'), { recursive: true });
  await mkdir(join(homeDir, '.agents', 'skills', 'hand-written'), { recursive: true });
  const handWrittenPath = join(homeDir, '.agents', 'skills', 'hand-written', 'SKILL.md');
  await writeFile(handWrittenPath, '---\nname: hand-written\n---\nKeep intact\n');
  await writeFile(
    join(homeDir, '.agents', 'skills', 'ai-pier', 'SKILL.md'),
    '<!-- pier-skill: cli=0.0.1 plugins=none -->\nOLD\n',
  );
  t.after(async () => {
    await chmod(stateDir, 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  const makePluginCode = (ver: string) => `export default {
  protocolVersion: 1,
  id: 'e2e-guide',
  name: 'E2E Guide',
  version: ${JSON.stringify(ver)},
  skillSummary: '## E2E Guide v${ver}',
  skills: [
    {
      name: 'e2e-playbook',
      description: 'Playbook version ${ver}',
      body: '# E2E Playbook v${ver}',
      references: { 'steps.md': 'Steps for v${ver}' },
    },
  ],
};\n`;

  const v1Bytes = await packModule(
    root,
    '@example/plugin-e2e-guide',
    '1.0.0',
    makePluginCode('1.0.0'),
  );
  const v2Bytes = await packModule(
    root,
    '@example/plugin-e2e-guide',
    '1.1.0',
    makePluginCode('1.1.0'),
  );
  let latestVer = '1.0.0';
  const registryUrl = await startMockRegistry(t, {
    '@example/plugin-e2e-guide': {
      versions: { '1.0.0': v1Bytes, '1.1.0': v2Bytes },
      latest: () => latestVer,
    },
  });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    PIER_STATE_DIR: stateDir,
    npm_config_cache: npmCache,
    npm_config_fetch_retries: '0',
  };
  delete env.PIER_PLUGINS_CONFIG;
  delete env.PIER_PLUGINS;

  // Install v1.0.0 plugin and sync v1 skills
  await addPluginEntries(stateDir, ['@example/plugin-e2e-guide'], { registry: registryUrl, env });
  const initialSync = await runCli(['skill', 'sync'], env);
  assert.equal(initialSync.exitCode, 0, initialSync.stderr);
  assert.match(
    await readFile(join(homeDir, '.agents', 'skills', 'e2e-playbook', 'SKILL.md'), 'utf8'),
    /# E2E Playbook v1\.0\.0/,
  );

  // Publish v1.1.0 and run executeRestartHandoffPlan (plugin upgrade -> healthy switch -> post-switch skill sync)
  latestVer = '1.1.0';
  const res = await executeRestartHandoffPlan(
    cliEntry,
    { stateDir, port: 4477, host: '127.0.0.1' },
    '0.16.12',
    {
      extensions: [
        {
          kind: 'plugin',
          id: 'e2e-guide',
          packageName: '@example/plugin-e2e-guide',
          currentVersion: '1.0.0',
          latestVersion: '1.1.0',
          registry: registryUrl,
        },
      ],
    },
    {
      env,
      runGuardedUpgradeFn: async (plan) => {
        await plan.install!(async () => {});
        // During install/switch, disk skill must STILL be v1.0.0 (not modified inside 503 window!)
        assert.match(
          await readFile(join(homeDir, '.agents', 'skills', 'e2e-playbook', 'SKILL.md'), 'utf8'),
          /# E2E Playbook v1\.0\.0/,
        );
        return { pid: 6161 };
      },
    },
  );
  assert.deepEqual(res, { pid: 6161 });

  // After healthy switch completes, disk skills are updated to v1.1.0!
  assert.match(
    await readFile(join(homeDir, '.agents', 'skills', 'e2e-playbook', 'SKILL.md'), 'utf8'),
    /# E2E Playbook v1\.1\.0/,
  );
  assert.equal(
    await readFile(
      join(homeDir, '.agents', 'skills', 'e2e-playbook', 'references', 'steps.md'),
      'utf8',
    ),
    'Steps for v1.1.0',
  );
  assert.match(
    await readFile(join(homeDir, '.agents', 'skills', 'ai-pier', 'SKILL.md'), 'utf8'),
    /## E2E Guide v1\.1\.0/,
  );
  assert.equal(
    await readFile(handWrittenPath, 'utf8'),
    '---\nname: hand-written\n---\nKeep intact\n',
  );
  assert.equal(existsSync(join(homeDir, '.claude')), false);
  assert.equal(existsSync(join(homeDir, '.codex')), false);
});
