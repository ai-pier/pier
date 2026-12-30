import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import {
  addPluginEntries,
  loadPluginHost,
  loadServerPlugins,
  removePluginEntry,
} from '../apps/daemon/src/plugins.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { PierService } from '../packages/core/src/service.ts';
import { bundledPluginDisplay } from '../plugins/catalog.ts';

const root = '/api/plugin-management';
const officialIds = Object.keys(bundledPluginDisplay) as Array<keyof typeof bundledPluginDisplay>;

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
  const before = (await request()).json();
  assert.deepEqual(
    before.plugins.map((p: { id: string }) => p.id),
    [...officialIds],
  );
  assert.equal(before.restartRequired, false);
  for (const p of before.plugins) {
    assert.ok(p.official && p.managed && !p.installed && !p.active);
    assert.ok(p.version && p.description && p.display?.icon && p.display?.zh && p.display?.en);
  }
  const results = await Promise.all(officialIds.map((id) => request('/' + id + '/install')));
  for (const result of results) {
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.json().restartRequired, true);
  }
  for (const p of (await request()).json().plugins) {
    assert.equal(p.installed, true);
    assert.equal(p.active, false);
  }
  assert.deepEqual(
    (await loadServerPlugins(state, env)).map((p) => p.id).sort(),
    [...officialIds].sort(),
  );
  assert.equal((await request('/matters/install')).statusCode, 200);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).length, officialIds.length);
  const restarted = await loadPluginHost(state, env);
  const running = await restarted.pluginManagement();
  assert.equal(running.restartRequired, false);
  for (const p of running.plugins) {
    assert.equal(p.installed, true);
    assert.equal(p.active, p.installed);
    assert.ok(p.managed);
  }
  const removed = await restarted.pluginManagement({ id: 'terminal', action: 'remove' });
  const terminal = removed.plugins.find((p) => p.id === 'terminal');
  assert.ok(terminal?.active && !terminal.installed);
  assert.equal(removed.restartRequired, true);
  assert.deepEqual(
    (await loadServerPlugins(state, env)).map((p) => p.id).sort(),
    officialIds.filter((id) => id !== 'terminal').sort(),
  );
});

test('admin may unregister CLI installations including local overrides, but cannot change env plugins', async (t) => {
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
    if (['matters', 'terminal', 'preview'].includes(p.id)) {
      assert.equal(p.active, true, p.id);
      assert.equal(p.managed, p.id !== 'preview', p.id);
      assert.equal(p.installed, p.id !== 'preview', p.id);
    } else {
      assert.equal(p.active, false, p.id);
      assert.equal(p.installed, false, p.id);
      assert.equal(p.managed, true, p.id);
    }
  }
  for (const action of ['install', 'remove', 'enable', 'disable']) {
    assert.equal((await request('/preview/' + action)).statusCode, 409);
  }
  assert.equal((await request('/terminal/install')).statusCode, 409);
  assert.equal(
    res.json().plugins.find((p: { id: string }) => p.id === 'terminal').originKind,
    'local',
  );
  const removed = await request('/matters/remove');
  assert.equal(removed.statusCode, 200, removed.body);
  assert.equal(removed.json().restartRequired, true);
  const remaining = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].options.secret, 'do-not-expose');
  assert.equal(remaining[0].module, custom);
  assert.equal((await request('/terminal/remove')).statusCode, 200);
  assert.match(await readFile(custom, 'utf8'), /Local/);
});

test('pure CLI plugins report active CLI/Skill state immediately without restart', async (t) => {
  const { state, env, start } = await fixture(t);
  const cliPlugin = join(state, 'cli-only-plugin.mjs');
  await writeFile(
    cliPlugin,
    `export default {
      protocolVersion: 1,
      id: 'ext-cli-tool',
      name: 'External CLI Tool',
      version: '1.2.0',
      description: 'CLI and Skill helper without server or web UI.',
      cli({ program }) {
        program.command('ext-cli').description('Run external CLI tool');
      },
      skillSummary: 'Use pier ext-cli for external operations.',
    };`,
  );

  // Start server first, then install pure-CLI plugin without restarting daemon.
  const request = await start();
  const addResult = await addPluginEntries(state, [cliPlugin], { env });
  assert.equal(addResult.restartRequired, false);

  const afterAdd = (await request()).json();
  assert.equal(afterAdd.restartRequired, false);
  const cliEntry = afterAdd.plugins.find((p: { id: string }) => p.id === 'ext-cli-tool');
  assert.ok(cliEntry, 'pure CLI plugin should appear in inventory');
  assert.equal(cliEntry.installed, true);
  assert.equal(cliEntry.active, true);
  assert.equal(cliEntry.cliOnly, true);
  assert.equal(cliEntry.hasServer, false);
  assert.equal(cliEntry.hasWeb, false);
  assert.deepEqual(cliEntry.commands, ['ext-cli']);

  // Also verify after restart (loaded into active).
  const restarted = await loadPluginHost(state, env);
  const afterRestart = await restarted.pluginManagement();
  assert.equal(afterRestart.restartRequired, false);
  const loadedCliEntry = afterRestart.plugins.find((p) => p.id === 'ext-cli-tool');
  assert.ok(loadedCliEntry);
  assert.equal(loadedCliEntry.name, 'External CLI Tool');
  assert.equal(loadedCliEntry.version, '1.2.0');
  assert.equal(loadedCliEntry.active, true);
  assert.equal(loadedCliEntry.cliOnly, true);

  // Removing a pure-CLI plugin also needs no restart and removes it cleanly from inventory.
  const rmResult = await removePluginEntry(state, 'ext-cli-tool', env);
  assert.equal(rmResult.restartRequired, false);
  const afterRemove = await restarted.pluginManagement();
  assert.equal(afterRemove.restartRequired, false);
  assert.equal(
    afterRemove.plugins.find((p) => p.id === 'ext-cli-tool'),
    undefined,
  );
});

test('single-plugin load and server startup failures are isolated and surfaced as issues', async (t) => {
  const { state, file, env, start } = await fixture(t);
  const crashingServer = join(state, 'crashing-server.mjs');
  await writeFile(
    crashingServer,
    `export default {
      protocolVersion: 1,
      id: 'crashing-plugin',
      name: 'Crashing Server Plugin',
      server() {
        throw new Error('boom with Bearer secret_token_12345');
      },
    };`,
  );
  await addPluginEntries(state, [crashingServer], { env });
  const missingModule = join(state, 'missing-plugin.mjs');
  const currentEntries = JSON.parse(await readFile(file, 'utf8'));
  currentEntries.push({
    id: 'broken-missing',
    module: missingModule,
    hasServer: true,
    hasWeb: false,
  });
  await writeFile(file, JSON.stringify(currentEntries, null, 2));

  const request = await start();
  const res = await request();
  assert.equal(res.statusCode, 200, res.body);
  assert.ok(
    !res.body.includes('secret_token_12345'),
    'secrets must be redacted from plugin issues',
  );
  const body = res.json();

  const crashed = body.plugins.find((p: { id: string }) => p.id === 'crashing-plugin');
  assert.ok(crashed);
  assert.equal(crashed.installed, true);
  assert.equal(crashed.active, false);
  assert.equal(crashed.issue?.stage, 'server');
  assert.match(crashed.issue?.error ?? '', /<redacted>/);
  assert.match(crashed.issue?.hint ?? '', /pier plugin remove crashing-plugin/);

  const missing = body.plugins.find((p: { id: string }) => p.id === 'broken-missing');
  assert.ok(missing);
  assert.equal(missing.installed, true);
  assert.equal(missing.active, false);
  assert.equal(missing.issue?.stage, 'load');
  assert.match(missing.issue?.hint ?? '', /pier plugin remove broken-missing/);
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

test('optional briefing plugin is listed in the official catalog as opt-in (off by default) and installs/removes cleanly', async (t) => {
  const { state, env, start } = await fixture(t);
  const freshRequest = await start();
  const freshBody = (await freshRequest()).json();
  const freshBriefing = freshBody.plugins.find((p: { id: string }) => p.id === 'briefing');
  assert.ok(freshBriefing, 'briefing should appear in the official optional plugin catalog');
  assert.equal(freshBriefing.official, true);
  assert.equal(freshBriefing.installed, false);
  assert.equal(freshBriefing.enabled, false);
  assert.equal(freshBriefing.active, false);

  // User explicitly opts in by installing briefing
  await addPluginEntries(state, [resolve('plugins/briefing')], { env });
  const installedRequest = await start();
  const installedRes = await installedRequest();
  assert.equal(installedRes.statusCode, 200, installedRes.body);
  const installedBody = installedRes.json();
  assert.equal(installedBody.issues, undefined);

  const briefing = installedBody.plugins.find((p: { id: string }) => p.id === 'briefing');
  assert.ok(briefing, 'installed briefing plugin should appear active for management');
  assert.equal(briefing.installed, true);
  assert.equal(briefing.active, true);
  assert.equal(briefing.official, true);
  assert.equal(briefing.managed, true);
  assert.equal(briefing.issue, undefined);

  // User can cleanly remove it by id
  const removed = await removePluginEntry(state, 'briefing', env);
  assert.equal(removed.id, 'briefing');
});
