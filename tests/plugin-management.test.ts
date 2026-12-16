import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { addPluginEntries, loadPluginHost, loadServerPlugins } from '../apps/daemon/src/plugins.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { PierService } from '../packages/core/src/service.ts';

const root = '/api/plugin-management';
async function fixture(t: TestContext) {
  const state = await mkdtemp(join(tmpdir(), 'pier-plugin-management-'));
  const file = join(state, 'plugins.json');
  const env: NodeJS.ProcessEnv = {};
  const journal = new SendJournal(state);
  const start = async (embedded = false) => {
    const server = buildServer({
      service: new PierService([], () => true),
      journal,
      ...(embedded ? {} : await loadPluginHost(state, env)),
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
    return (suffix = '', token = journal.token, payload?: object) =>
      server.inject({
        url: root + suffix,
        method: suffix ? 'POST' : 'GET',
        headers: { authorization: 'Bearer ' + token },
        payload,
      });
  };
  return { state, file, env, journal, start };
}

test('official plugins install offline, serialize changes and take effect only at restart', async (t) => {
  const { state, file, env, start } = await fixture(t);
  const request = await start();
  const ids = ['matters', 'terminal', 'preview'];
  const before = (await request()).json();
  assert.deepEqual(
    before.plugins.map((p: { id: string }) => p.id),
    ids,
  );
  assert.equal(before.restartRequired, false);
  for (const p of before.plugins) {
    assert.ok(p.official && p.managed && !p.installed && !p.active);
    assert.ok(p.version && p.description);
  }
  const results = await Promise.all(ids.map((id) => request('/' + id + '/install')));
  for (const result of results) {
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.json().restartRequired, true);
  }
  for (const p of (await request()).json().plugins) assert.ok(p.installed && !p.active);
  assert.deepEqual((await loadServerPlugins(state, env)).map((p) => p.id).sort(), [...ids].sort());
  assert.equal((await request('/matters/install')).statusCode, 200);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).length, 3);
  const restarted = await loadPluginHost(state, env);
  const running = await restarted.pluginManagement();
  assert.equal(running.restartRequired, false);
  for (const p of running.plugins) assert.ok(p.installed && p.active && p.managed);
  const removed = await restarted.pluginManagement({ id: 'terminal', action: 'remove' });
  const terminal = removed.plugins.find((p) => p.id === 'terminal');
  assert.ok(terminal?.active && !terminal.installed);
  assert.equal(removed.restartRequired, true);
  assert.deepEqual((await loadServerPlugins(state, env)).map((p) => p.id).sort(), [
    'matters',
    'preview',
  ]);
});

test('admin may unregister official CLI installations but cannot change env or custom plugins', async (t) => {
  const { state, file, env, start } = await fixture(t);
  const custom = join(state, 'custom.mjs');
  await writeFile(custom, "export default { protocolVersion: 1, id: 'terminal', name: 'Local' }");
  await addPluginEntries(state, [custom], { options: { secret: 'do-not-expose' }, env });
  await addPluginEntries(state, [resolve('plugins/matters/src/index.ts')], { env });
  env.PIER_PLUGINS = resolve('plugins/preview/src/index.ts');
  const request = await start();
  const res = await request();
  assert.equal(res.statusCode, 200);
  assert.ok(!res.body.includes(state) && !res.body.includes('do-not-expose'));
  assert.equal(res.json().restartRequired, false);
  for (const p of res.json().plugins) {
    assert.equal(p.active, true);
    assert.equal(p.managed, p.id === 'matters');
    assert.equal(p.installed, p.id !== 'preview');
  }
  for (const id of ['terminal', 'preview']) {
    for (const action of ['install', 'remove']) {
      assert.equal((await request('/' + id + '/' + action)).statusCode, 409);
    }
  }
  const removed = await request('/matters/remove');
  assert.equal(removed.statusCode, 200, removed.body);
  assert.equal(removed.json().restartRequired, true);
  const remaining = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].options.secret, 'do-not-expose');
  assert.equal(remaining[0].module, custom);
});

test('plugin management rejects non-admins, session grants, package names and install parameters', async (t) => {
  const { journal, file, start } = await fixture(t);
  const request = await start();
  const grant = journal.issueSessionGrant('session', 'reply');
  for (const suffix of ['', '/matters/install', '/matters/remove']) {
    assert.equal((await request(suffix, 'invalid')).statusCode, 401);
    assert.equal((await request(suffix, 'member')).statusCode, 403);
    assert.equal((await request(suffix, grant.token)).statusCode, 403);
  }
  for (const id of ['constructor', '__proto__', 'other', 'matters@latest', '%2Ftmp%2Fx.js']) {
    assert.equal((await request('/' + id + '/install')).statusCode, 404);
  }
  assert.equal((await request('/preview/install', journal.token, { source: 'x' })).statusCode, 400);
  assert.equal((await request('/preview/install?registry=x')).statusCode, 400);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
});

test('embedded servers never edit the host plugin configuration', async (t) => {
  const { file, start } = await fixture(t);
  const request = await start(true);
  assert.equal((await request('/matters/install')).statusCode, 404);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
});
