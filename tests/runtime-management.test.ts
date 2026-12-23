import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createRuntimeManagement } from '../apps/daemon/src/runtime-management.ts';
import { BUILTIN_RUNTIME_CATALOG } from '../apps/daemon/src/runtime-catalog.ts';
import { readRuntimePackageMetadata } from '../apps/daemon/src/runtime-package-metadata.ts';
import {
  addRuntimeEntries,
  runtimePackagesDir,
  splitNpmSpec,
  type NpmRunner,
} from '../apps/daemon/src/runtimes.ts';
import { PierService } from '../packages/core/src/service.ts';

function testEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.PIER_RUNTIME_CONFIG;
  return env;
}

function runtimeModuleSource(identity: string, acp: boolean): string {
  const identify = acp
    ? `  identify(options) { return { id: 'acp-' + String((options && options.preset) || 'default'), label: 'ACP ' + String((options && options.preset) || 'default') }; },\n`
    : '';
  return `export default {
  protocolVersion: 1,
  id: '${identity}',
  label: '${identity} Fixture',
${identify}  create() {
    return {
      source: '${identity}',
      adapter: {
        agent: '${identity}',
        async list() { return []; },
        async lookup() { throw new Error('missing'); },
        async read() { throw new Error('missing'); },
        async send() { return { nativeId: 'x' }; },
      },
    };
  },
};\n`;
}

async function materializePackage(prefix: string, spec: string): Promise<string> {
  const clean = spec.replace(/@latest$/, '');
  const { name } = splitNpmSpec(clean);
  const pkgDir = join(prefix, 'node_modules', ...name.split('/'));
  await mkdir(pkgDir, { recursive: true });
  await writeFile(
    join(pkgDir, 'package.json'),
    JSON.stringify({ name, version: '1.4.2', type: 'module', exports: './index.js' }) + '\n',
  );
  const acp = name === '@ai-pier/runtime-acp';
  const identity = acp
    ? 'acp'
    : name.replace('@ai-pier/runtime-', '').replace('@', '').replace('/', '-');
  await writeFile(join(pkgDir, 'index.js'), runtimeModuleSource(identity, acp));
  return name;
}

function fakeNpmRunner(calls: string[][] = [], delayMs = 0): NpmRunner {
  return async (args: string[]) => {
    calls.push(args);
    const prefix = args[args.indexOf('--prefix') + 1];
    const spec = args[args.length - 1];
    await materializePackage(prefix, spec);
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    return { stdout: '', stderr: '' };
  };
}

async function withState<T>(fn: (state: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'pier-runtime-mgmt-'));
  const state = join(root, 'state');
  await mkdir(state, { recursive: true });
  try {
    return await fn(state);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('built-in catalog covers the supported open-source runtimes bilingually', () => {
  assert.equal(BUILTIN_RUNTIME_CATALOG.length, 8);
  const ids = BUILTIN_RUNTIME_CATALOG.map((item) => item.id);
  for (const id of ['codex', 'claude', 'agy-app', 'agy', 'pi', 'zcode', 'gemini', 'opencode']) {
    assert.ok(ids.includes(id), 'missing catalog id ' + id);
  }
  for (const item of BUILTIN_RUNTIME_CATALOG) {
    assert.match(item.package, /^@ai-pier\/runtime-/);
    assert.ok(item.label.zh && item.label.en);
    assert.ok(item.description.zh && item.description.en);
  }
  const gemini = BUILTIN_RUNTIME_CATALOG.find((item) => item.id === 'gemini');
  assert.equal(gemini?.identityId, 'acp-gemini');
  assert.deepEqual(gemini?.installOptions, { preset: 'gemini' });
});

test('install built-in runtime offline, report version/provenance and restart state', async () => {
  await withState(async (state) => {
    const env = testEnv();
    const calls: string[][] = [];
    const manage = await createRuntimeManagement({
      state,
      env,
      npmRunner: fakeNpmRunner(calls),
      active: () => [],
    });

    const before = await manage();
    assert.equal(before.restartRequired, false);
    const codexAvailable = before.entries.find((entry) => entry.id === 'codex');
    assert.ok(codexAvailable && !codexAvailable.installed && codexAvailable.builtin);

    const installed = await manage({ action: 'install', id: 'codex' });
    assert.equal(installed.restartRequired, true);
    const codex = installed.entries.find((entry) => entry.id === 'codex');
    assert.ok(codex);
    assert.equal(codex?.installed, true);
    assert.equal(codex?.builtin, true);
    assert.equal(codex?.sourceKind, 'npm');
    assert.equal(codex?.packageSpec, '@ai-pier/runtime-codex');
    assert.equal(codex?.version, '1.4.2');
    assert.equal(codex?.canReinstall, true);
    assert.ok(codex?.module?.includes(join('runtime-packages', 'node_modules')));

    const metadata = await readRuntimePackageMetadata(state);
    assert.ok(metadata['@ai-pier/runtime-codex']);
    assert.equal(metadata['@ai-pier/runtime-codex'].package, '@ai-pier/runtime-codex');

    // A fresh manager after restart sees the persisted config as its baseline.
    const restarted = await createRuntimeManagement({ state, env, npmRunner: fakeNpmRunner() });
    assert.equal((await restarted()).restartRequired, false);
  });
});

test('custom npm install validates spec/registry and records registry provenance', async () => {
  await withState(async (state) => {
    const env = testEnv();
    const calls: string[][] = [];
    const manage = await createRuntimeManagement({
      state,
      env,
      npmRunner: fakeNpmRunner(calls),
    });

    await assert.rejects(
      () => manage({ action: 'install', package: 'not a package!' }),
      /npm 包名/,
    );
    await assert.rejects(
      () => manage({ action: 'install', package: '@scope/demo-rt', registry: 'ftp://x/y' }),
      /Registry/,
    );

    const result = await manage({
      action: 'install',
      package: '@scope/demo-rt',
      registry: 'https://registry.example.com/',
    });
    assert.ok(calls[0].includes('--registry'));
    assert.ok(calls[0].includes('https://registry.example.com/'));
    const entry = result.entries.find((item) => item.packageSpec === '@scope/demo-rt');
    assert.ok(entry);
    assert.equal(entry?.sourceKind, 'npm');
    assert.equal(entry?.registry, 'https://registry.example.com/');
    assert.equal(entry?.version, '1.4.2');
    assert.equal(entry?.builtin, false);

    const metadata = await readRuntimePackageMetadata(state);
    assert.equal(metadata['@scope/demo-rt']?.registry, 'https://registry.example.com/');
  });
});

test('reinstall preserves ACP preset options and recorded registry', async () => {
  await withState(async (state) => {
    const env = testEnv();
    const calls: string[][] = [];
    const manage = await createRuntimeManagement({
      state,
      env,
      npmRunner: fakeNpmRunner(calls),
    });

    await manage({ action: 'install', id: 'gemini', registry: 'https://reg.example.com' });
    const afterInstall = await manage();
    const gemini = afterInstall.entries.find((entry) => entry.id === 'acp-gemini');
    assert.ok(gemini, 'gemini preset identity must resolve to acp-gemini');
    assert.equal(gemini?.packageSpec, '@ai-pier/runtime-acp');
    assert.equal(gemini?.registry, 'https://reg.example.com/');

    calls.length = 0;
    const reinstalled = await manage({ action: 'reinstall', id: 'acp-gemini' });
    const reinstallCall = calls.at(-1);
    assert.ok(reinstallCall, 'reinstall must invoke npm');
    assert.ok(reinstallCall?.includes('@ai-pier/runtime-acp@latest'));
    assert.ok(reinstallCall?.includes('--registry'));
    assert.ok(reinstallCall?.includes('https://reg.example.com/'));
    const geminiAfter = reinstalled.entries.find((entry) => entry.id === 'acp-gemini');
    assert.ok(geminiAfter?.canReinstall);

    const config = JSON.parse(await readFile(join(state, 'runtimes.json'), 'utf8')) as Array<{
      module: string;
      options?: Record<string, unknown>;
    }>;
    assert.equal(config.length, 1);
    assert.equal(config[0].options?.preset, 'gemini');
    assert.ok(config[0].module.includes('@ai-pier/runtime-acp'));
  });
});

test('local-path runtimes cannot be reinstalled but can be removed', async () => {
  await withState(async (state) => {
    const env = testEnv();
    const localMod = join(state, 'local-runtime.mjs');
    await writeFile(localMod, runtimeModuleSource('local-demo', false));
    await addRuntimeEntries(state, [localMod], { env });

    const manage = await createRuntimeManagement({ state, env });
    const inventory = await manage();
    const local = inventory.entries.find((entry) => entry.id === 'local-demo');
    assert.ok(local);
    assert.equal(local?.sourceKind, 'local');
    assert.equal(local?.canReinstall, false);
    assert.equal(local?.reinstallReason, 'local-path');

    await assert.rejects(
      () => manage({ action: 'reinstall', id: 'local-demo' }),
      /无法按 npm 包重新安装/,
    );

    const removed = await manage({ action: 'remove', id: 'local-demo' });
    assert.equal(removed.restartRequired, true);
    assert.ok(!removed.entries.some((entry) => entry.id === 'local-demo' && entry.installed));
  });
});

test('runtime failures attach to matching entries and surface globally', async () => {
  await withState(async (state) => {
    const env = testEnv();
    const manage = await createRuntimeManagement({ state, env, npmRunner: fakeNpmRunner() });
    await manage({ action: 'install', id: 'codex' });

    const withMatch = await manage(undefined, [{ id: 'codex', error: 'boom', hint: 'fix it' }]);
    const codex = withMatch.entries.find((entry) => entry.id === 'codex');
    assert.equal(codex?.issue?.error, 'boom');
    assert.equal(codex?.issue?.hint, 'fix it');
    assert.equal(withMatch.issues?.length, 1);

    const withUnknown = await manage(undefined, [{ error: 'orphan failure' }]);
    assert.equal(withUnknown.issues?.length, 1);
    assert.ok(withUnknown.entries.some((entry) => entry.issue?.error === 'orphan failure'));
  });
});

test('concurrent management calls serialize through the single-flight chain', async () => {
  await withState(async (state) => {
    const env = testEnv();
    const manage = await createRuntimeManagement({
      state,
      env,
      npmRunner: fakeNpmRunner([], 20),
    });
    const [a, b] = await Promise.all([
      manage({ action: 'install', id: 'codex' }),
      manage({ action: 'install', id: 'claude' }),
    ]);
    const ids = new Set(
      [...a.entries, ...b.entries].filter((entry) => entry.installed).map((entry) => entry.id),
    );
    assert.ok(ids.has('codex'));
    assert.ok(ids.has('claude'));
    const config = JSON.parse(await readFile(join(state, 'runtimes.json'), 'utf8')) as unknown[];
    assert.equal(config.length, 2);
  });
});

test('runtime-management routes enforce admin and validate payloads', async (t) => {
  const state = await mkdtemp(join(tmpdir(), 'pier-runtime-routes-'));
  const env = testEnv();
  const journal = new SendJournal(state);
  const manage = await createRuntimeManagement({
    state,
    env,
    npmRunner: fakeNpmRunner(),
  });
  const server = buildServer({
    service: new PierService([], () => true),
    journal,
    runtimeManagement: manage,
    policy: {
      resolvePrincipal: (request) =>
        request.headers.authorization === 'Bearer member'
          ? { role: 'user', id: 'member' }
          : undefined,
    },
  });
  t.after(async () => {
    await server.close();
    await rm(state, { recursive: true, force: true });
  });

  const inject = (suffix: string, token: string, payload?: object) =>
    server.inject({
      url: '/api/runtime-management' + suffix,
      method: suffix ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + token },
      payload,
    });

  assert.equal((await inject('', 'member')).statusCode, 403);
  assert.equal((await inject('/install', 'member', { id: 'codex' })).statusCode, 403);

  const badBody = await inject('/install', journal.token, { id: 'codex', unknown: 1 });
  assert.equal(badBody.statusCode, 400, badBody.body);

  const badSpec = await inject('/install', journal.token, { package: 'bad spec!' });
  assert.equal(badSpec.statusCode, 400, badSpec.body);

  const ok = await inject('/install', journal.token, { id: 'codex' });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().restartRequired, true);

  const list = await inject('', journal.token);
  assert.equal(list.statusCode, 200);
  assert.ok(list.json().entries.some((entry: { id: string }) => entry.id === 'codex'));

  const reinstall = await inject('/codex/reinstall', journal.token);
  assert.equal(reinstall.statusCode, 200, reinstall.body);

  const remove = await inject('/codex/remove', journal.token);
  assert.equal(remove.statusCode, 200, remove.body);
});

test('runtime package dir helper stays under the state directory', () => {
  assert.ok(runtimePackagesDir('/tmp/pier-state').endsWith(join('pier-state', 'runtime-packages')));
});
