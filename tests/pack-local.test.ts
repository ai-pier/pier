import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { bundledPluginDisplay } from '../plugins/catalog.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const script = join(root, 'scripts/build-distributions.mjs');
const localOutput = join(root, 'dist/local-packages');

const officialPluginIds = Object.keys(bundledPluginDisplay);

function cleanCiEnv(extra: Record<string, string | undefined> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.CI;
  delete env.GITHUB_ACTIONS;
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

test('build-distributions --local fails closed under CI=true or GITHUB_ACTIONS=true', () => {
  for (const ciEnv of [
    { CI: 'true', GITHUB_ACTIONS: undefined },
    { CI: '1', GITHUB_ACTIONS: undefined },
    { CI: undefined, GITHUB_ACTIONS: 'true' },
  ]) {
    const result = spawnSync(process.execPath, [script, '--local', '--skip-typecheck'], {
      cwd: root,
      env: cleanCiEnv(ciEnv),
      encoding: 'utf8',
    });
    assert.notEqual(result.status, 0, 'expected --local to fail in CI');
    assert.match(result.stderr, /forbidden in CI\/release environments/);
  }
});

test('release.yml tarball count and PACKAGES stay in sync with plugins/catalog.ts', () => {
  const releaseYml = readFileSync(join(root, '.github/workflows/release.yml'), 'utf8');
  const expectedTotal = 7 + officialPluginIds.length;
  const countMatches = [...releaseYml.matchAll(/test "\$\{count\}" -eq (\d+)/g)].map((m) =>
    Number(m[1]),
  );
  assert.ok(countMatches.length >= 2, 'release.yml must guard exact tarball count');
  for (const n of countMatches) {
    assert.equal(n, expectedTotal, `release.yml tarball count must equal ${expectedTotal}`);
  }
  const packagesMatch = /PACKAGES=\(([^)]+)\)/.exec(releaseYml);
  assert.ok(packagesMatch, 'release.yml must define PACKAGES=(...)');
  const listed = new Set(packagesMatch[1]!.trim().split(/\s+/));
  for (const id of officialPluginIds) {
    assert.ok(listed.has(`plugin-${id}`), `release.yml PACKAGES missing plugin-${id}`);
  }
});

test(
  'build-distributions --local packs only cli + all official plugins into dist/local-packages and clears stale tarballs',
  { timeout: 120_000 },
  async (t) => {
    const version = '0.0.0-local-test.1';
    const staleTarball = join(localOutput, 'ai-pier-core-0.0.0-stale.tgz');
    await mkdir(localOutput, { recursive: true });
    await writeFile(staleTarball, 'stale');
    t.after(async () => {
      await rm(localOutput, { recursive: true, force: true });
    });

    const result = spawnSync(process.execPath, [script, '--local', '--skip-typecheck'], {
      cwd: root,
      env: cleanCiEnv({ PIER_PACKAGE_VERSION: version }),
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);

    assert.equal(existsSync(staleTarball), false, 'stale tarball should be cleared before packing');

    const files = (await readdir(localOutput)).filter((name) => name.endsWith('.tgz')).sort();
    const expected = [
      `ai-pier-cli-${version}.tgz`,
      ...officialPluginIds.map((id) => `ai-pier-plugin-${id}-${version}.tgz`),
    ].sort();
    assert.deepEqual(files, expected);

    // Verify the packed CLI contains daemon, web dist, and every official embedded plugin.
    const cliEntries = execFileSync(
      'tar',
      ['-tzf', join(localOutput, `ai-pier-cli-${version}.tgz`)],
      { encoding: 'utf8' },
    )
      .split('\n')
      .filter(Boolean);
    assert.ok(cliEntries.includes('package/apps/daemon/src/cli.js'));
    assert.ok(cliEntries.includes('package/apps/web/dist/index.html'));
    for (const id of officialPluginIds) {
      assert.ok(
        cliEntries.includes(`package/plugins/${id}/dist/index.js`),
        `missing embedded plugin ${id} in cli tarball`,
      );
      assert.ok(
        cliEntries.includes(`package/plugins/${id}/web/entry.js`),
        `missing embedded web entry for plugin ${id} in cli tarball`,
      );
    }

    // Verify plugin tarballs include runtime entry + web bundle and omit dangling .d.ts exports.
    const mattersTgz = join(localOutput, `ai-pier-plugin-matters-${version}.tgz`);
    const mattersEntries = execFileSync('tar', ['-tzf', mattersTgz], { encoding: 'utf8' })
      .split('\n')
      .filter(Boolean);
    assert.ok(mattersEntries.includes('package/dist/index.js'));
    assert.ok(mattersEntries.some((entry) => entry.startsWith('package/web/')));
    assert.equal(
      mattersEntries.some((entry) => entry.endsWith('.d.ts')),
      false,
      '--local should skip .d.ts generation',
    );
    const mattersPkg = JSON.parse(
      execFileSync('tar', ['-xOzf', mattersTgz, 'package/package.json'], { encoding: 'utf8' }),
    );
    assert.equal(mattersPkg.exports['.'].import, './dist/index.js');
    assert.equal('types' in mattersPkg.exports['.'], false);
  },
);
