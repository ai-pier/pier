import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { catalogSchema, resolveCatalogUrl } from '../apps/daemon/src/plugin-catalog.ts';
import {
  addPluginEntries,
  ensurePluginDataDir,
  loadPluginHost,
  loadPluginsIsolated,
  type PluginManifestEntry,
  type PluginManagementInventory,
} from '../apps/daemon/src/plugins.ts';
import { marketplace, registry } from './fixtures/plugin-marketplace.ts';

const manifestEntries = async (file: string): Promise<PluginManifestEntry[]> =>
  JSON.parse(await readFile(file, 'utf8'));
const find = (inventory: PluginManagementInventory, id = 'contributed') =>
  inventory.plugins.find((p) => p.id === id);

test('catalog v1 validates IDs, npm specifications, URLs and GitHub refs', () => {
  const raw = 'https://raw.githubusercontent.com/acme/extra/';
  assert.equal(resolveCatalogUrl('github:acme/extra'), raw + 'main/catalog.json');
  assert.equal(
    resolveCatalogUrl('github:acme/extra@v1.2.0/folder/list.json'),
    raw + 'v1.2.0/folder/list.json',
  );
  assert.equal(resolveCatalogUrl('github:acme/extra/path.json'), raw + 'main/path.json');
  for (const url of [
    'file:///etc/passwd',
    'http://example.org/catalog.json',
    'ftp://localhost',
    'https://metadata.google.internal./',
    'https://169.254.169.254',
    'https://169.254.2.3/',
    'https://0xa9fea9fe',
    'https://[::ffff:169.254.169.254]/',
    'https://[fd00:ec2::254]/',
    'https://100.100.100.200',
    'https://login:secret@acme.net',
    'github:me/demo@../cat.json',
    'github:me/demo/../../x',
  ]) {
    assert.throws(() => resolveCatalogUrl(url), { status: 400 }, url);
  }
  const plugin = { id: 'ok', name: 'OK', package: '@team/plugin@^1.2.0' };
  const catalog = { catalogVersion: 1, name: 'Extra', plugins: [plugin] };
  assert.ok(catalogSchema.safeParse(catalog).success);
  assert.equal(catalogSchema.safeParse({ ...catalog, plugins: [plugin, plugin] }).success, false);
  for (const invalid of [
    { id: '../evil' },
    { module: '/tmp/x' },
    { package: 'file:/tmp/a' },
    { package: 'local.tgz' },
    { package: 'evil@file:/tmp/a' },
    { package: '../../p' },
    { package: '--registry' },
    { homepage: 'javascript:alert()' },
    { registry: 'http://metadata.google.internal' },
    { registry: 'ftp://repo' },
  ]) {
    assert.equal(
      catalogSchema.safeParse({ ...catalog, plugins: [{ ...plugin, ...invalid }] }).success,
      false,
    );
  }
});

test('subscriptions persist across CLI and daemon, TTL and forced discovery, cached errors and revocation', async (t) => {
  const { state, env, start, cli } = await marketplace(t);
  const { url, plugin, mock } = await registry(t, state, env);
  const { request } = await start();
  const list = await cli('plugin', 'source', 'add', url, '--name', 'Team', '--kind', 'internal');
  const source = list.sources[0];
  assert.equal(source.kind, 'internal');
  assert.equal(source.name, 'Team');
  assert.ok(source.lastRefreshedAt);
  assert.equal((await cli('plugin', 'source', 'list')).sources[0].id, source.id);
  const file = join(state, 'plugin-sources.json');
  const cacheFile = join(state, 'plugin-catalog-cache.json');
  for (const path of [file, cacheFile]) assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(find((await request()).json())?.originKind, 'internal');
  assert.equal((await request('/sources', { url })).statusCode, 409);
  mock.plugins.push({ ...plugin, id: 'new-id', package: 'pier-new' });
  assert.equal(find((await request()).json(), 'new-id'), undefined);
  assert.equal(mock.hits, 1);
  await cli('plugin', 'source', 'refresh');
  assert.ok(find((await request()).json(), 'new-id'));
  assert.equal(mock.hits, 2);
  const cached = JSON.parse(await readFile(cacheFile, 'utf8'));
  cached[0].checkedAt = new Date(Date.now() - 901000).toISOString();
  await writeFile(cacheFile, JSON.stringify(cached));
  mock.plugins.pop();
  assert.equal(find((await request()).json(), 'new-id'), undefined);
  assert.equal(mock.hits, 3);
  for (const [status, raw, reason] of [
    [302, '', '302'],
    [503, '', '503'],
    [200, 'x'.repeat(512 * 1024 + 1), '512 KiB'],
    [
      200,
      JSON.stringify({
        catalogVersion: 1,
        name: 'Bad',
        plugins: [{ ...plugin, package: 'file:bad' }],
      }),
      'package',
    ],
  ] as const) {
    mock.status = status;
    mock.raw = raw;
    const refresh = await request('/sources/refresh');
    assert.equal(refresh.statusCode, 200, refresh.body);
    const data = refresh.json();
    assert.ok(data.sources[0].lastError.includes(reason));
    assert.equal(find(data)?.managed, false);
    assert.equal((await request('/contributed/install')).statusCode, 409);
  }
  assert.equal(mock.downloads, 0);
  mock.raw = '';
  const refreshed = await request('/sources/refresh');
  assert.equal(refreshed.json().sources[0].lastError, undefined);
  const subs = JSON.parse(await readFile(file, 'utf8'));
  subs[0].enabled = false;
  await writeFile(file, JSON.stringify(subs));
  assert.equal(find((await request()).json()), undefined);
  assert.equal((await request('/contributed/install', { sourceId: source.id })).statusCode, 404);
  assert.deepEqual((await cli('plugin', 'source', 'remove', url)).sources, []);
  assert.equal(find((await request()).json()), undefined);
});

test('admin-only source and toggle endpoints reject unlisted packages, paths, stale confirmations and mismatched IDs', async (t) => {
  const { state, env, start, manifest } = await marketplace(t);
  const { url, plugin, mock } = await registry(t, state, env);
  const { request } = await start();
  for (const path of [
    '/sources',
    '/sources/refresh',
    '/sources/unknown',
    '/contributed/install',
    '/contributed/enable',
    '/contributed/disable',
    '/contributed/remove',
  ]) {
    assert.equal((await request(path, undefined, 'member')).statusCode, 403, path);
  }
  for (const url of [
    'file:///tmp/catalog.json',
    'https://metadata.google.internal',
    'http://169.254.169.254/',
  ]) {
    assert.equal((await request('/sources', { url })).statusCode, 400);
  }
  for (const path of [
    '/not-subscribed/install',
    '/pier-contributor/install',
    '/%2Ftmp%2Fx/install',
  ])
    assert.equal((await request(path)).statusCode, 404);
  for (const body of [
    { package: plugin.package },
    { registry: plugin.registry },
    { module: '/tmp/x' },
    { options: {} },
  ]) {
    assert.equal((await request('/contributed/install', body)).statusCode, 400);
  }
  assert.equal((await request('/contributed/enable', { sourceId: 'forbidden' })).statusCode, 400);
  assert.equal((await request('/contributed/disable', {})).statusCode, 400);
  const initial = (await request('/sources', { url })).json();
  const revision = find(initial)?.revision;
  const sourceId = initial.sources[0].id;
  assert.ok(revision);
  mock.plugins = [
    { ...plugin, package: 'unconfirmed' },
    { ...plugin, id: 'wrong' },
    { ...plugin, id: 'matters' },
  ];
  await request('/sources/refresh');
  assert.equal(
    (await request('/contributed/install', { sourceId }, undefined, revision)).statusCode,
    409,
  );
  assert.equal((await request('/matters/install', { sourceId })).statusCode, 404);
  assert.equal((await request('/contributed/install', { sourceId: 'unknown' })).statusCode, 404);
  await request('/sources', { url: url + '?another' });
  assert.equal((await request('/contributed/install')).statusCode, 409);
  assert.equal(mock.downloads, 0);
  const mismatch = await request('/wrong/install', { sourceId });
  assert.equal(mismatch.statusCode, 409);
  assert.equal(mismatch.json().error.code, 'plugin_identity_mismatch');
  assert.ok(mock.downloads > 0);
  assert.deepEqual(await readdir(join(state, 'plugin-packages')), []);
  assert.equal(existsSync(manifest), false);
});

test('catalog package installs only on request, skips lifecycle scripts and survives unsubscribe, CLI toggles and a new daemon', async (t) => {
  const { state, env, manifest, cli, start } = await marketplace(t);
  const { url, plugin, mock } = await registry(t, state, env);
  const { request } = await start();
  const data = (await request('/sources', { url, kind: 'internal' })).json();
  const offer = find(data)!;
  const sourceId = offer.catalogSource!.id;
  assert.equal(offer.catalogSource?.name, 'Team catalog');
  assert.equal(mock.downloads, 0);
  assert.ok(!existsSync(join(state, 'plugin-packages')));
  const result = await request('/contributed/install', { sourceId }, undefined, offer.revision);
  assert.equal(result.statusCode, 200, result.body);
  assert.ok(mock.downloads >= 2);
  assert.equal(result.json().restartRequired, false);
  const entry = find(result.json())!;
  assert.ok(entry.managed && entry.installed && entry.enabled && entry.cliOnly && entry.active);
  const [installed] = await manifestEntries(manifest);
  assert.equal(installed.registry, plugin.registry);
  assert.equal(installed.source, plugin.package);
  assert.equal(installed.catalogSource?.id, sourceId);
  assert.ok(existsSync(installed.module));
  assert.deepEqual(await cli('contributed'), { ok: true });
  const unsubscribed = (await request('/sources/' + sourceId)).json();
  assert.deepEqual(unsubscribed.sources, []);
  assert.equal(find(unsubscribed)?.originKind, 'internal');
  assert.equal((await request('/contributed/install', { sourceId })).statusCode, 404);
  assert.equal((await cli('plugin', 'disable', 'contributed')).restartRequired, false);
  assert.deepEqual((await manifestEntries(manifest))[0], { ...installed, enabled: false });
  assert.ok(existsSync(installed.module));
  assert.equal((await cli('plugin', 'list')).entries[0].enabled, false);
  await assert.rejects(cli('contributed'), /unknown command/);
  const fresh = await loadPluginHost(state, env);
  assert.deepEqual(fresh.plugins, []);
  const off = find(await fresh.pluginManagement())!;
  assert.ok(off.managed && off.installed && !off.active && !off.enabled);
  const on = await request('/contributed/enable');
  assert.equal(on.json().restartRequired, false);
  assert.equal(find(on.json())?.active, true);
  assert.deepEqual(await cli('contributed'), { ok: true });
  assert.equal((await request('/contributed/remove')).statusCode, 200);
  assert.deepEqual(await readdir(join(state, 'plugin-packages')), []);
  assert.deepEqual(await manifestEntries(manifest), []);
});

test('disabled plugin is never imported and has no CLI, server, web, node or MCP contribution on a fresh host', async (t) => {
  const { state, env, manifest, start, cli } = await marketplace(t);
  const module = join(state, 'full.mjs');
  const marker = join(state, 'loaded');
  const data = join(ensurePluginDataDir(state, 'full'), 'user-data');
  await writeFile(data, 'kept');
  await writeFile(
    module,
    `
    import {writeFileSync} from 'node:fs';
    writeFileSync(${JSON.stringify(marker)},'loaded');
    export default {
      id:'full',name:'Full',protocolVersion:1,web:{entryFile:import.meta.filename},
      server(host){host.registerAgentTool({name:'full_ping',title:'Ping',description:'Ping',access:'read',inputSchema:{type:'object',properties:{}},handler:()=>({ok:true})});},
      node(host){host.registerMethod('ping',()=>true);},
      cli({program,options,output}){program.command('full').action(()=>output(options.value));},
    }`,
  );
  await addPluginEntries(state, [module], { env, options: { value: 23 } });
  const [before] = await manifestEntries(manifest);
  const { request } = await start();
  const changed = (await request('/full/disable')).json();
  assert.equal(changed.restartRequired, true);
  assert.equal(find(changed, 'full')?.active, true);
  assert.deepEqual((await manifestEntries(manifest))[0], { ...before, enabled: false });
  await writeFile(marker, '');
  assert.deepEqual((await loadPluginsIsolated(state, env, { command: 'full' })).plugins, []);
  const fresh = await start();
  const get = async (url: string) =>
    (
      await fresh.server.inject({ url, headers: { authorization: 'Bearer ' + fresh.token } })
    ).json();
  assert.deepEqual(await get('/api/plugins'), []);
  assert.doesNotMatch(JSON.stringify(await get('/api/agent/tools?access=read')), /full_ping/);
  assert.equal((await fresh.request()).json().restartRequired, false);
  assert.equal((await cli('plugin', 'list')).entries[0].enabled, false);
  await assert.rejects(cli('full'), /unknown command/);
  assert.equal(await readFile(marker, 'utf8'), '');
  assert.equal((await cli('plugin', 'enable', 'full')).restartRequired, true);
  assert.equal((await cli('plugin', 'list')).entries[0].enabled, true);
  assert.equal(await cli('full'), 23);
  const resumed = await start();
  const restored = await resumed.server.inject({
    url: '/api/agent/tools?access=read',
    headers: { authorization: 'Bearer ' + resumed.token },
  });
  assert.match(restored.body, /full_ping/);
  assert.equal(await readFile(data, 'utf8'), 'kept');
  assert.equal((await resumed.request('/full/remove')).statusCode, 200);
  assert.ok(existsSync(module));
  assert.ok(existsSync(data));
});

test('CLI and HTTP switch only enabled peers, keep disabled registrations and reject PIER_PLUGINS', async (t) => {
  const { state, env, start, cli, manifest } = await marketplace(t);
  const first = join(state, 'first.mjs');
  const second = join(state, 'second.mjs');
  for (const [id, path] of [
    ['first', first],
    ['second', second],
  ]) {
    await writeFile(
      path,
      `export default {id:'${id}',protocolVersion:1,name:'${id}',exclusiveCapabilities:['demo'],cli({program}){program.command('${id}')}}`,
    );
  }
  await addPluginEntries(state, [first], { env, options: { secret: 'kept' } });
  const { request } = await start();
  await request('/first/disable');
  await addPluginEntries(state, [second], { env });
  assert.equal((await request('/first/enable')).statusCode, 409);
  assert.equal(
    (await cli('plugin', 'enable', 'first', '--replace-conflicts')).restartRequired,
    false,
  );
  let entries = await manifestEntries(manifest);
  assert.equal(entries[0].enabled, true);
  assert.equal(entries[1].enabled, false);
  const switched = await request('/second/enable', { replaceConflicts: true });
  assert.equal(switched.statusCode, 200);
  assert.equal(switched.json().restartRequired, false);
  entries = await manifestEntries(manifest);
  assert.equal(entries[0].enabled, false);
  assert.equal(entries[0].options?.secret, 'kept');
  assert.equal(entries[1].enabled, true);
  env.PIER_PLUGINS = second;
  const external = await start();
  for (const action of ['enable', 'disable', 'remove'])
    assert.equal((await external.request('/second/' + action)).statusCode, 409);
});

test('legacy module-only registrations retain identity and CLI-only status across a restart', async (t) => {
  const { state, env, manifest } = await marketplace(t);
  const module = join(state, 'legacy.mjs');
  await writeFile(
    module,
    "export default {id:'legacy',name:'Legacy',protocolVersion:1,cli(){},conflicts:['matters']}",
  );
  await writeFile(manifest, JSON.stringify([{ module }]));
  const first = await loadPluginHost(state, env);
  const disabled = await first.pluginManagement({ action: 'disable', id: 'legacy' });
  assert.equal(disabled.restartRequired, false);
  const fresh = await loadPluginHost(state, env);
  const saved = find(await fresh.pluginManagement(), 'legacy');
  assert.equal(saved?.enabled, false);
  assert.equal(saved?.cliOnly, true);
  assert.deepEqual(saved?.conflicts, ['matters']);
  const enabled = await fresh.pluginManagement({ action: 'enable', id: 'legacy' });
  assert.equal(enabled.restartRequired, false);
  assert.equal(find(enabled, 'legacy')?.active, true);
});
