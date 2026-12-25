import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { readEntries } from '../apps/daemon/src/plugin-manifest.ts';
import {
  addPluginEntries,
  loadPluginHost,
  loadServerPlugins,
  removePluginEntry,
} from '../apps/daemon/src/plugins.ts';
import { resolveBundledOfficialPluginEntry } from '../apps/daemon/src/bundled-plugins.ts';
import { marketplace } from './fixtures/plugin-marketplace.ts';

test('unversioned plugin upgrades release a saved npm pin and install latest', async (t) => {
  const { state, env, cli } = await marketplace(t);
  const name = '@ai-pier/plugin-matters';
  const old = '0.13.2';
  const latest = '0.14.1';
  const archives = new Map<string, Buffer>();
  const versions: Record<string, unknown> = {};
  const server = createServer((req, res) => {
    const path = decodeURIComponent(req.url ?? '');
    if (path === '/' + name) {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ name, 'dist-tags': { latest }, versions }));
    } else if (archives.has(path)) res.end(archives.get(path));
    else res.writeHead(404).end();
  });
  await new Promise<void>((accept) => server.listen(0, '127.0.0.1', accept));
  t.after(() => new Promise<void>((accept) => server.close(() => accept())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const registry = 'http://127.0.0.1:' + address.port + '/';

  for (const version of [old, latest]) {
    const cwd = join(state, version);
    await mkdir(cwd);
    const pkg = { name, version, type: 'module', main: 'index.js' };
    await writeFile(join(cwd, 'package.json'), JSON.stringify(pkg));
    await writeFile(
      join(cwd, 'index.js'),
      `export default {protocolVersion:1,id:'matters',name:'Matters',version:'${version}'}`,
    );
    const { stdout } = await promisify(execFile)('npm', ['pack', '--quiet', '--ignore-scripts'], {
      cwd,
      env,
    });
    const bytes = await readFile(join(cwd, stdout.trim()));
    archives.set('/' + stdout.trim(), bytes);
    versions[version] = {
      ...pkg,
      dist: {
        tarball: registry + stdout.trim(),
        shasum: createHash('sha1').update(bytes).digest('hex'),
      },
    };
  }

  async function check(version: string, source: string) {
    const loaded = await loadServerPlugins(state, env);
    assert.deepEqual(
      loaded.map((plugin) => [plugin.id, plugin.version]),
      [['matters', version]],
    );
    const { entries: saved } = await readEntries(state, env);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].source, source);
    assert.equal(saved[0].details?.version, version);
    assert.equal(saved[0].registry, registry);
    assert.deepEqual(saved[0].options, { coalesceMs: 250 });
  }

  const pinned = name + '@' + old;
  await addPluginEntries(state, [pinned], { registry, options: { coalesceMs: 250 }, env });
  await check(old, pinned);
  await addPluginEntries(state, ['matters'], { env });
  await check(old, pinned);
  await addPluginEntries(state, ['matters'], { upgrade: true, env });
  await check(latest, name);

  await cli('plugin', 'add', 'matters@' + old, '--upgrade');
  await check(old, pinned);
  await cli('plugin', 'add', name, '--upgrade');
  await check(latest, name);
});

test('CLI official plugin add resolves bundled plugins offline in parity with Web plugin-management', async (t) => {
  const { state, env } = await marketplace(t);
  const offlineEnv: NodeJS.ProcessEnv = {
    ...env,
    npm_config_registry: 'http://127.0.0.1:1/',
    npm_config_offline: 'true',
  };

  // Both short alias (`succession`) and full official package name (`@ai-pier/plugin-matters`)
  // install offline from the bundled official plugin source without touching npm.
  const added = await addPluginEntries(state, ['succession', '@ai-pier/plugin-matters'], {
    env: offlineEnv,
  });
  assert.deepEqual(added.added.map((item) => item.id).sort(), ['matters', 'succession']);

  const expectedSuccession = await resolveBundledOfficialPluginEntry('succession');
  const expectedMatters = await resolveBundledOfficialPluginEntry('matters');
  const { entries } = await readEntries(state, offlineEnv);
  const successionEntry = entries.find((entry) => entry.id === 'succession');
  const mattersEntry = entries.find((entry) => entry.id === 'matters');
  assert.equal(successionEntry?.module, expectedSuccession.module);
  assert.equal(successionEntry?.source, expectedSuccession.source);
  assert.equal(successionEntry?.registry, undefined);
  assert.equal(mattersEntry?.module, expectedMatters.module);
  assert.equal(mattersEntry?.source, expectedMatters.source);

  // Web plugin-management recognizes CLI-installed bundled entries as official & installed.
  const host = await loadPluginHost(state, offlineEnv);
  assert.deepEqual(host.pluginFailures, []);
  const inventory = await host.pluginManagement();
  for (const id of ['succession', 'matters']) {
    const item = inventory.plugins.find((entry) => entry.id === id);
    assert.equal(item?.official, true, `${id} should be recognized as official`);
    assert.equal(item?.installed, true, `${id} should be installed`);
    assert.equal(item?.enabled, true, `${id} should be enabled`);
  }

  // Re-running `--upgrade` on an already-bundled official plugin without `--registry` stays offline.
  const refreshed = await addPluginEntries(state, ['succession'], {
    upgrade: true,
    env: offlineEnv,
  });
  assert.equal(refreshed.added[0]?.module, expectedSuccession.module);

  // Symmetric removal by official package name works even when source is the bundled path.
  const removed = await removePluginEntry(state, '@ai-pier/plugin-matters', offlineEnv);
  assert.equal(removed.id, 'matters');
  assert.equal(removed.remaining, 1);
});
