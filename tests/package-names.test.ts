import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

test('Pier workspace packages stay product-scoped under AI Pier', async () => {
  const packages = {
    'apps/daemon': 'daemon',
    'apps/web': 'web',
    'packages/core': 'core',
    'packages/hub': 'hub',
    'packages/sdk': 'sdk',
    'packages/react': 'react',
    'packages/vue': 'vue',
    'packages/setup': 'setup',
  };
  for (const [directory, name] of Object.entries(packages)) {
    const manifest = JSON.parse(
      await readFile(new URL(`../${directory}/package.json`, import.meta.url), 'utf8'),
    );
    assert.equal(manifest.name, '@ai-pier/' + name);
    for (const dependency of Object.keys(manifest.dependencies ?? {}))
      if (dependency.startsWith('@ai-pier/'))
        assert.ok(Object.values(packages).includes(dependency.slice('@ai-pier/'.length)));
  }

  const officialPlugins = [
    'matters',
    'terminal',
    'preview',
    'usage',
    'files',
    'git',
    'screen',
    'cron',
    'notify',
    'sync',
    'succession',
    'briefing',
  ];
  for (const id of officialPlugins) {
    const manifest = JSON.parse(
      await readFile(new URL(`../plugins/${id}/package.json`, import.meta.url), 'utf8'),
    );
    assert.equal(manifest.name, '@ai-pier/plugin-' + id);
    assert.equal(manifest.license, 'MIT');
    for (const dependency of Object.keys(manifest.dependencies ?? {})) {
      if (dependency.startsWith('@ai-pier/')) {
        assert.ok(
          ['@ai-pier/core', '@ai-pier/sdk'].includes(dependency),
          `Plugin ${manifest.name} should only depend on public @ai-pier/core or @ai-pier/sdk, found ${dependency}`,
        );
      }
    }
  }
});

// Exercise the exact registration program shipped in the installer, rather than
// a parallel implementation that could drift from the installed entry point.
async function register(
  t: TestContext,
  modules: string[],
  expected = modules.length,
  extraScopes?: string,
) {
  const installer = await readFile(
    new URL('../packages/setup/install.sh', import.meta.url),
    'utf8',
  );
  const program = installer.match(/<<'NODE'\n([\s\S]*?)\nNODE/);
  assert.ok(program);
  const directory = await mkdtemp(join(tmpdir(), 'ai-pier-registration-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const module of modules) {
    const path = join(directory, 'node_modules', module);
    await mkdir(path, { recursive: true });
    await writeFile(join(path, 'index.js'), 'export default {};\n');
  }
  const result = spawnSync(
    process.execPath,
    ['--input-type=module', '-', directory, directory, String(expected)],
    {
      input: program[1],
      encoding: 'utf8',
      env: {
        ...process.env,
        ...(extraScopes ? { PIER_EXTRA_RUNTIME_SCOPES: extraScopes } : {}),
      },
    },
  );
  return { directory, result };
}

test('the installer persists both public and configured custom-scope runtime entry points', async (t) => {
  const modules = ['@ai-pier/runtime-codex', '@ai-pier/runtime-claude', '@acme/runtime-workflow'];
  const { directory, result } = await register(t, modules, modules.length, '@acme');
  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(await readFile(join(directory, 'runtimes.json'), 'utf8'));
  assert.deepEqual(
    config.map(({ module }: { module: string }) => module).sort(),
    modules.map((module) => join(directory, 'node_modules', module, 'index.js')).sort(),
  );
});

test('the installer rejects incomplete or duplicate runtime registrations at their producer', async (t) => {
  const incomplete = await register(t, ['@ai-pier/runtime-codex'], 2);
  assert.notEqual(incomplete.result.status, 0);
  assert.match(incomplete.result.stderr, /运行时安装包数量不符：预期 2，实际 1/);
  const duplicate = await register(
    t,
    ['@ai-pier/runtime-codex', '@acme/runtime-codex'],
    2,
    '@acme',
  );
  assert.notEqual(duplicate.result.status, 0);
  assert.match(duplicate.result.stderr, /同一运行时不能在多个 scope 重复安装/);
});
