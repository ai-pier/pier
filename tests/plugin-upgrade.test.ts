import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { readEntries } from '../apps/daemon/src/plugin-manifest.ts';
import { addPluginEntries, loadServerPlugins } from '../apps/daemon/src/plugins.ts';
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
