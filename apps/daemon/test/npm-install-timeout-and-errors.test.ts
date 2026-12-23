import assert from 'node:assert/strict';
import type { ExecFileOptions } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PierError } from '@ai-pier/core';
import {
  AUTO_UPDATE_EXTENSION_INSTALL_TIMEOUT_MS,
  upgradePendingExtensions,
} from '../src/auto-update-extensions.ts';
import {
  DEFAULT_NPM_INSTALL_TIMEOUT_MS,
  formatNpmInstallError,
  redactSecrets,
  resolveNpmInstallTimeoutMs,
  summarizeNpmStderr,
  type NpmRunner,
} from '../src/npm-command.ts';
import { addPluginEntries } from '../src/plugins.ts';
import { addProviderExtensionEntries } from '../src/provider-extensions.ts';
import { createRuntimeManagement } from '../src/runtime-management.ts';
import {
  readRuntimePackageMetadata,
  runtimePackageMetadataFile,
  upsertRuntimePackage,
} from '../src/runtime-package-metadata.ts';
import { addRuntimeEntries } from '../src/runtimes.ts';

test('install timeout defaults to 300s (5 min) across runtimes, plugins, provider extensions, and auto-update', () => {
  assert.equal(DEFAULT_NPM_INSTALL_TIMEOUT_MS, 300_000);
  assert.equal(AUTO_UPDATE_EXTENSION_INSTALL_TIMEOUT_MS, 300_000);
  assert.equal(resolveNpmInstallTimeoutMs({}), 300_000);
  assert.equal(resolveNpmInstallTimeoutMs({ timeoutMs: 45_000 }), 45_000);
  // Explicit function parameter takes precedence over env override
  assert.equal(
    resolveNpmInstallTimeoutMs({
      timeoutMs: 12_000,
      env: { PIER_RUNTIME_INSTALL_TIMEOUT_MS: '800' },
      envKeys: ['PIER_RUNTIME_INSTALL_TIMEOUT_MS'],
    }),
    12_000,
  );
  // Invalid values fall back cleanly to 300s
  assert.equal(resolveNpmInstallTimeoutMs({ timeoutMs: 10 }), 300_000);
  assert.equal(
    resolveNpmInstallTimeoutMs({
      env: { PIER_RUNTIME_INSTALL_TIMEOUT_MS: 'not-a-number' },
      envKeys: ['PIER_RUNTIME_INSTALL_TIMEOUT_MS'],
    }),
    300_000,
  );
});

test('formatNpmInstallError reports timeout duration/package/registry and extracts redacted stderr without bare Command failed', () => {
  // 1. Wall-clock timeout with credentialed registry URL
  const timeoutMsg = formatNpmInstallError({
    kind: 'runtime',
    source: '@ai-pier/runtime-claude',
    registry: 'https://alice:TopSecretPass99@registry.example.test/',
    timeoutMs: 300_000,
    error: Object.assign(new Error('Command failed: npm install @ai-pier/runtime-claude'), {
      killed: true,
      signal: 'SIGKILL',
      stderr: '',
      stdout: '',
    }),
  });
  assert.match(timeoutMsg, /Runtime install failed for @ai-pier\/runtime-claude/);
  assert.match(timeoutMsg, /registry https:\/\/registry\.example\.test\//);
  assert.match(timeoutMsg, /timeout after 300s/i);
  assert.doesNotMatch(timeoutMsg, /TopSecretPass99|alice/);
  assert.doesNotMatch(timeoutMsg, /Command failed:/);

  // 2. Non-zero exit with auth failure + sensitive headers in stderr
  const authStderr = [
    'npm warn deprecated demo@0.0.1',
    'npm error code E403',
    'npm error 403 Forbidden - GET https://registry.example.test/@acme/pkg',
    'npm error Authorization: Bearer super-secret-bearer-token-9999',
    'npm error _authToken=npm_secretToken1234567890 x-api-key=sk-secretKey9876543210',
    'npm error A complete log of this run can be found in: /tmp/npm-debug.log',
  ].join('\n');
  const authMsg = formatNpmInstallError({
    kind: 'plugin',
    source: '@acme/pkg',
    registry: 'https://registry.example.test/',
    timeoutMs: 300_000,
    error: Object.assign(new Error('Command failed: npm install @acme/pkg'), {
      code: 1,
      stderr: authStderr,
    }),
  });
  assert.match(authMsg, /401\/403|authentication failed/i);
  assert.match(authMsg, /npm error code E403/);
  assert.match(authMsg, /403 Forbidden/);
  assert.doesNotMatch(
    authMsg,
    /super-secret-bearer-token-9999|npm_secretToken1234567890|sk-secretKey9876543210|Command failed:/,
  );

  // 3. Non-zero exit with generic npm ETARGET error preserves real stderr line and drops Command failed
  const genericMsg = formatNpmInstallError({
    kind: 'provider-extension',
    source: '@acme/provider-demo@9.9.9',
    registry: 'https://registry.example.test/',
    timeoutMs: 300_000,
    error: Object.assign(new Error('Command failed: npm install @acme/provider-demo@9.9.9'), {
      code: 1,
      stderr:
        'npm error code ETARGET\nnpm error notarget No matching version found for @acme/provider-demo@9.9.9',
    }),
  });
  assert.match(genericMsg, /ETARGET/);
  assert.match(genericMsg, /No matching version found/);
  assert.match(genericMsg, /exit code 1/);
  assert.doesNotMatch(genericMsg, /Command failed:/);

  // 4. summarizeNpmStderr strips boilerplate and redacts tokens
  const summary = summarizeNpmStderr(
    'Command failed: npm install foo\nnpm notice New major version\nnpm error ETIMEDOUT https://user:secret@reg.example/foo?token=abc123\n',
  );
  assert.match(summary, /ETIMEDOUT/);
  assert.doesNotMatch(summary, /Command failed:|npm notice|secret|abc123/);

  assert.doesNotMatch(
    redactSecrets('Authorization: RawSecretToken123 x-auth-token: HiddenToken456'),
    /RawSecretToken123|HiddenToken456/,
  );

  // 5. JSON-quoted authorization (Basic/Bearer) and header values are redacted cleanly
  const jsonRedacted = redactSecrets(
    '{"headers":{"authorization":"Basic dXNlcjpwYXNzMTIz","x-api-key":"json-secret-key-999"},"ok":false}',
  );
  assert.doesNotMatch(jsonRedacted, /dXNlcjpwYXNzMTIz|json-secret-key-999/);
  assert.match(jsonRedacted, /"authorization":"Basic <redacted>"/);
  assert.match(jsonRedacted, /"x-api-key":"<redacted>"/);
});

test('addRuntimeEntries, addPluginEntries, and addProviderExtensionEntries forward --registry, use 300s default timeout, and surface detailed redacted errors', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-npm-install-'));
  const stateDir = join(root, 'state');
  await mkdir(stateDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const env: NodeJS.ProcessEnv = { ...process.env, PIER_STATE_DIR: stateDir };
  delete env.PIER_RUNTIME_CONFIG;
  delete env.PIER_PLUGINS_CONFIG;
  delete env.PIER_PROVIDER_EXTENSIONS;
  delete env.PIER_RUNTIME_INSTALL_TIMEOUT_MS;
  delete env.PIER_PLUGIN_INSTALL_TIMEOUT_MS;
  delete env.PIER_PROVIDER_EXTENSION_INSTALL_TIMEOUT_MS;

  const customRegistry = 'https://mirror.example.test/npm/';
  const credRegistry = 'https://bob:SecretRegistryPass88@mirror.example.test/npm/';

  // 1. Runtime install: verify default 300s timeout, SIGKILL, --registry passthrough, and timeout error message
  const runtimeCalls: Array<{ args: string[]; opts: ExecFileOptions }> = [];
  const timeoutRunner: NpmRunner = async (args, opts) => {
    runtimeCalls.push({ args, opts });
    throw Object.assign(new Error('Command failed: npm ' + args.join(' ')), {
      killed: true,
      signal: 'SIGKILL',
      stderr: '',
      stdout: '',
    });
  };
  await assert.rejects(
    () =>
      addRuntimeEntries(stateDir, ['@acme/runtime-heavy'], {
        registry: credRegistry,
        env,
        npmRunner: timeoutRunner,
      }),
    (err: unknown) => {
      assert.ok(err instanceof PierError && err.code === 'runtime_install_failed');
      assert.match(err.message, /timeout after 300s/i);
      assert.match(err.message, /@acme\/runtime-heavy/);
      assert.match(err.message, /https:\/\/mirror\.example\.test\/npm\//);
      assert.doesNotMatch(err.message, /SecretRegistryPass88|bob|Command failed:/);
      return true;
    },
  );
  assert.equal(runtimeCalls.length, 1);
  assert.equal(runtimeCalls[0].opts.timeout, 300_000);
  assert.equal(runtimeCalls[0].opts.killSignal, 'SIGKILL');
  const rtRegIdx = runtimeCalls[0].args.indexOf('--registry');
  assert.ok(rtRegIdx >= 0);
  assert.equal(runtimeCalls[0].args[rtRegIdx + 1], credRegistry);

  // Runtime install: explicit installTimeoutMs override + invalid registry rejected with 400
  let capturedOverrideTimeout: number | undefined;
  await assert.rejects(
    () =>
      addRuntimeEntries(stateDir, ['@acme/runtime-heavy'], {
        registry: customRegistry,
        installTimeoutMs: 15_000,
        env,
        npmRunner: async (_args, opts) => {
          capturedOverrideTimeout = opts.timeout;
          throw Object.assign(new Error('Command failed: npm install'), {
            code: 1,
            stderr:
              'npm error code ETIMEDOUT\nnpm error network request failed: Bearer secret-bearer-9999999',
          });
        },
      }),
    (err: unknown) => {
      assert.ok(err instanceof PierError);
      assert.match(err.message, /ETIMEDOUT/);
      assert.match(err.message, /15s/);
      assert.doesNotMatch(err.message, /secret-bearer-9999999|Command failed:/);
      return true;
    },
  );
  assert.equal(capturedOverrideTimeout, 15_000);

  await assert.rejects(
    () =>
      addRuntimeEntries(stateDir, ['@acme/runtime-heavy'], { registry: 'ftp://bad.example/', env }),
    (err: unknown) => err instanceof PierError && err.status === 400,
  );

  // Runtime install success strips embedded credentials before saving metadata
  const successRuntimeRunner: NpmRunner = async (args) => {
    const prefixIdx = args.indexOf('--prefix');
    const installDir = args[prefixIdx + 1];
    const pkgDir = join(installDir, 'node_modules', '@acme', 'runtime-ok');
    await mkdir(pkgDir, { recursive: true });
    await writeFile(
      join(pkgDir, 'package.json'),
      JSON.stringify({
        name: '@acme/runtime-ok',
        version: '1.0.0',
        type: 'module',
        exports: './index.js',
      }),
    );
    await writeFile(
      join(pkgDir, 'index.js'),
      `export default { protocolVersion: 1, id: 'acme-rt', label: 'Acme RT', create() { return { source: 's', adapter: { agent: 'acme-rt', list: async () => [], lookup: async () => { throw new Error('x'); }, read: async () => { throw new Error('x'); }, send: async () => ({ nativeId: '1' }) } }; } };\n`,
    );
    return { stdout: '', stderr: '' };
  };
  await addRuntimeEntries(stateDir, ['@acme/runtime-ok'], {
    registry: credRegistry,
    env,
    npmRunner: successRuntimeRunner,
  });
  const savedRtMeta = await readRuntimePackageMetadata(stateDir);
  assert.equal(savedRtMeta['@acme/runtime-ok']?.registry, customRegistry);

  // 2. Plugin install: verify default 300s timeout, SIGKILL, --registry passthrough, and timeout formatting
  const pluginCalls: Array<{ args: string[]; opts: ExecFileOptions }> = [];
  await assert.rejects(
    () =>
      addPluginEntries(stateDir, ['@acme/plugin-heavy'], {
        registry: customRegistry,
        env,
        npmRunner: async (args, opts) => {
          pluginCalls.push({ args, opts });
          throw Object.assign(new Error('Command failed: npm install'), {
            killed: true,
            signal: 'SIGKILL',
            stderr: '',
          });
        },
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Plugin install failed for @acme\/plugin-heavy/);
      assert.match(err.message, /timeout after 300s/i);
      assert.match(err.message, /https:\/\/mirror\.example\.test\/npm\//);
      assert.doesNotMatch(err.message, /Command failed:/);
      return true;
    },
  );
  assert.equal(pluginCalls.length, 1);
  assert.equal(pluginCalls[0].opts.timeout, 300_000);
  assert.equal(pluginCalls[0].opts.killSignal, 'SIGKILL');
  const plugRegIdx = pluginCalls[0].args.indexOf('--registry');
  assert.ok(plugRegIdx >= 0);
  assert.equal(pluginCalls[0].args[plugRegIdx + 1], customRegistry);

  // 3. Provider extension install: verify default 300s timeout, SIGKILL, --registry passthrough, and stderr extraction
  const extCalls: Array<{ args: string[]; opts: ExecFileOptions }> = [];
  await assert.rejects(
    () =>
      addProviderExtensionEntries(stateDir, ['@acme/provider-heavy'], {
        registry: credRegistry,
        env,
        npmRunner: async (args, opts) => {
          extCalls.push({ args, opts });
          throw Object.assign(new Error('Command failed: npm install'), {
            code: 1,
            stderr:
              'npm error code E404\nnpm error 404 Not Found - GET https://mirror.example.test/npm/@acme%2fprovider-heavy\n_authToken=npm_hiddenSecret999999',
          });
        },
      }),
    (err: unknown) => {
      assert.ok(err instanceof PierError && err.code === 'extension_install_failed');
      assert.match(err.message, /package not found \(404\)/i);
      assert.match(err.message, /https:\/\/mirror\.example\.test\/npm\//);
      assert.match(err.message, /npm error code E404/);
      assert.doesNotMatch(
        err.message,
        /SecretRegistryPass88|npm_hiddenSecret999999|Command failed:/,
      );
      return true;
    },
  );
  assert.equal(extCalls.length, 1);
  assert.equal(extCalls[0].opts.timeout, 300_000);
  assert.equal(extCalls[0].opts.killSignal, 'SIGKILL');
  const extRegIdx = extCalls[0].args.indexOf('--registry');
  assert.ok(extRegIdx >= 0);
  assert.equal(extCalls[0].args[extRegIdx + 1], credRegistry);
});

test('upgradePendingExtensions propagates 300s default installTimeoutMs via function options without injecting env vars', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-au-timeout-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const pluginModule = join(
    dir,
    'plugin-packages',
    'install-1',
    'node_modules',
    '@acme',
    'p1',
    'index.js',
  );
  const rtModule = join(dir, 'runtime-packages', 'node_modules', '@acme', 'rt1', 'index.js');
  await mkdir(join(dir, 'plugin-packages', 'install-1', 'node_modules', '@acme', 'p1'), {
    recursive: true,
  });
  await mkdir(join(dir, 'runtime-packages', 'node_modules', '@acme', 'rt1'), { recursive: true });
  await writeFile(pluginModule, 'export default {};\n');
  await writeFile(rtModule, 'export default {};\n');
  await writeFile(
    join(dir, 'plugins.json'),
    JSON.stringify([
      { id: 'p1', module: pluginModule, source: '@acme/p1', registry: 'https://reg.example.test/' },
    ]),
  );
  await writeFile(join(dir, 'runtimes.json'), JSON.stringify([{ module: rtModule }]));
  await upsertRuntimePackage(dir, '@acme/rt1', 'https://reg.example.test/');

  const seenPluginOpts: Array<Record<string, unknown>> = [];
  const seenRuntimeOpts: Array<Record<string, unknown>> = [];
  const cleanEnv: NodeJS.ProcessEnv = { PATH: process.env.PATH };

  await upgradePendingExtensions(
    dir,
    [
      {
        kind: 'plugin',
        id: 'p1',
        packageName: '@acme/p1',
        currentVersion: '1.0.0',
        latestVersion: '1.1.0',
      },
      {
        kind: 'runtime',
        id: '@acme/rt1',
        packageName: '@acme/rt1',
        currentVersion: '1.0.0',
        latestVersion: '1.1.0',
      },
    ],
    {
      env: cleanEnv,
      resolveDns: false,
      addPlugins: async (_s, _t, opts) => {
        seenPluginOpts.push((opts ?? {}) as Record<string, unknown>);
        return { file: join(dir, 'plugins.json'), added: [], restartRequired: true };
      },
      addRuntimes: async (_s, _t, opts) => {
        seenRuntimeOpts.push((opts ?? {}) as Record<string, unknown>);
        return { file: join(dir, 'runtimes.json'), added: [], restartRequired: true };
      },
    },
  );

  assert.equal(seenPluginOpts.length, 1);
  assert.equal(seenPluginOpts[0].installTimeoutMs, 300_000);
  assert.equal(
    (seenPluginOpts[0].env as NodeJS.ProcessEnv)?.PIER_PLUGIN_INSTALL_TIMEOUT_MS,
    undefined,
  );

  assert.equal(seenRuntimeOpts.length, 1);
  assert.equal(seenRuntimeOpts[0].installTimeoutMs, 300_000);
  assert.equal(
    (seenRuntimeOpts[0].env as NodeJS.ProcessEnv)?.PIER_RUNTIME_INSTALL_TIMEOUT_MS,
    undefined,
  );
});

test('runtime-management install and upsertRuntimePackage always strip registry credentials before persisting metadata.json', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-rt-meta-redact-'));
  const stateDir = join(root, 'state');
  await mkdir(stateDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const env: NodeJS.ProcessEnv = { ...process.env, PIER_STATE_DIR: stateDir };
  delete env.PIER_RUNTIME_CONFIG;

  const credRegistry = 'https://bob:Secret123@mirror.example.com/';
  const seenArgs: string[][] = [];
  const runner: NpmRunner = async (args) => {
    seenArgs.push(args);
    const installDir = args[args.indexOf('--prefix') + 1];
    const pkgDir = join(installDir, 'node_modules', '@acme', 'runtime-mgmt-priv');
    await mkdir(pkgDir, { recursive: true });
    await writeFile(
      join(pkgDir, 'package.json'),
      JSON.stringify({
        name: '@acme/runtime-mgmt-priv',
        version: '1.0.0',
        type: 'module',
        exports: './index.js',
      }),
    );
    await writeFile(
      join(pkgDir, 'index.js'),
      `export default { protocolVersion: 1, id: 'acme-priv', label: 'Acme Priv', create() { return { source: 's', adapter: { agent: 'acme-priv', list: async () => [], lookup: async () => { throw new Error('x'); }, read: async () => { throw new Error('x'); }, send: async () => ({ nativeId: '1' }) } }; } };\n`,
    );
    return { stdout: '', stderr: '' };
  };

  const manage = await createRuntimeManagement({
    state: stateDir,
    env,
    npmRunner: runner,
    active: () => [],
  });
  await manage({ action: 'install', package: '@acme/runtime-mgmt-priv', registry: credRegistry });

  assert.equal(seenArgs.length, 1);
  assert.equal(seenArgs[0][seenArgs[0].indexOf('--registry') + 1], credRegistry);

  const rawMetadata = await readFile(runtimePackageMetadataFile(stateDir), 'utf8');
  assert.doesNotMatch(rawMetadata, /bob|Secret123/);
  const parsed = await readRuntimePackageMetadata(stateDir);
  assert.equal(parsed['@acme/runtime-mgmt-priv']?.registry, 'https://mirror.example.com/');

  // Direct write through upsertRuntimePackage also strips credentials at the single write boundary
  await upsertRuntimePackage(
    stateDir,
    '@acme/direct-pkg',
    'https://alice:Pass456@reg.example.com/',
  );
  const rawAfterDirect = await readFile(runtimePackageMetadataFile(stateDir), 'utf8');
  assert.doesNotMatch(rawAfterDirect, /alice|Pass456/);
  const parsedAfterDirect = await readRuntimePackageMetadata(stateDir);
  assert.equal(parsedAfterDirect['@acme/direct-pkg']?.registry, 'https://reg.example.com/');
});
