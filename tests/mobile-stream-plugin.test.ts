import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { PierService } from '../packages/core/src/service.ts';
import { createPierWebPluginHost, PierClient } from '../packages/sdk/src/index.ts';

const web = { entryUrl: '/api/plugins/cache/web/entry.js' };

test('plugin module identity uses the encoded discovery version, not a cached canonical URL', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-plugin-version-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const assetDir = join(dir, 'api/plugins/cache/web');
  await mkdir(assetDir, { recursive: true });
  for (const version of ['0.1.1', '0.2.0 +/?#', undefined]) {
    await writeFile(
      join(assetDir, 'entry.js'),
      `export function register(host) {
      host.registerCommand({id:'version', title:import.meta.url, run(){}});
    }`,
    );
    const client = new PierClient({
      baseUrl: pathToFileURL(dir).href,
      fetch: async () => Response.json([{ id: 'cache', version, web }]),
    });
    const host = createPierWebPluginHost(client);
    await host.ready;
    assert.deepEqual(host.failures, []);
    const title = host.commands[0].title;
    assert.equal(
      title,
      pathToFileURL(join(assetDir, 'entry.js')).href +
        (version === undefined ? '' : '?v=' + encodeURIComponent(version)),
    );
    host.dispose();
  }
});

test('versioning never relaxes the canonical entry/style allowlist', async () => {
  for (const badWeb of [
    { entryUrl: web.entryUrl + '?v=trusted' },
    { entryUrl: web.entryUrl + '#fragment' },
    { entryUrl: 'https://evil.test' + web.entryUrl },
    { entryUrl: '/api/plugins/other/web/entry.js' },
    { entryUrl: '/api/plugins/cache/web/../entry.js' },
    { entryUrl: web.entryUrl, cssUrl: '/api/plugins/cache/web/style.css?v=trusted' },
    { entryUrl: web.entryUrl, cssUrl: '/api/plugins/other/web/style.css' },
  ]) {
    const host = createPierWebPluginHost(
      new PierClient({
        fetch: async () => Response.json([{ id: 'cache', version: '0.2.0', web: badWeb }]),
      }),
    );
    await host.ready;
    assert.deepEqual(
      host.failures.map(({ pluginId, phase }) => [pluginId, phase]),
      [['cache', 'import']],
    );
    assert.equal(host.commands.length, 0);
    host.dispose();
  }
});

test('daemon plugin routes match pathname with version query and retain asset authentication', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-plugin-route-'));
  const entryFile = join(dir, 'entry.js');
  const cssFile = join(dir, 'style.css');
  await writeFile(entryFile, 'export function register() {}');
  await writeFile(cssFile, '.cache { color: red; }');
  const journal = new SendJournal(dir);
  const server = buildServer({
    service: new PierService([], () => true),
    journal,
    plugins: [
      {
        id: 'cache',
        name: 'Cache',
        protocolVersion: 1,
        version: '0.2.0',
        web: { entryFile, cssFile },
      },
    ],
  });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const auth = { authorization: 'Bearer ' + journal.token };
  const discovered = await server.inject({ url: '/api/plugins', headers: auth });
  assert.equal(discovered.statusCode, 200);
  const cookie = String(discovered.headers['set-cookie']).split(';', 1)[0];
  for (const file of ['entry.js', 'style.css']) {
    const url = '/api/plugins/cache/web/' + file + '?v=0.2.0%20%2B%2F%3F%23';
    assert.equal((await server.inject({ url })).statusCode, 401);
    for (const headers of [auth, { cookie }]) {
      const response = await server.inject({ url, headers });
      assert.equal(response.statusCode, 200);
      assert.match(
        String(response.headers['content-type']),
        file === 'entry.js' ? /^text\/javascript/ : /^text\/css/,
      );
      assert.equal(response.headers['cache-control'], 'no-store');
    }
  }
  assert.equal(
    (await server.inject({ url: '/api/plugins/cache/web/other.js?v=0.2.0', headers: auth }))
      .statusCode,
    404,
  );
});

test(
  'named daemon heartbeats reach the SDK without altering replay cursor or business callbacks',
  { timeout: 10_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-stream-heartbeat-'));
    const journal = new SendJournal(dir);
    const server = buildServer({ service: new PierService([], () => true), journal });
    const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
    let offset = 0;
    const realNow = Date.now;
    t.mock.method(Date, 'now', () => realNow() + offset);
    let eventCount = 0;
    let readyCount = 0;
    let stop: (() => void) | undefined;
    t.after(async () => {
      stop?.();
      await server.close();
      await rm(dir, { recursive: true, force: true });
    });
    await new Promise<void>((resolve, reject) => {
      stop = new PierClient({ baseUrl, token: journal.token }).subscribe(() => eventCount++, {
        onReady(cursor) {
          assert.equal(cursor, 0);
          readyCount++;
          offset = 15_001;
        },
        onHeartbeat: resolve,
        onError: (message) => reject(new Error(message)),
      });
    });
    assert.equal(readyCount, 1);
    assert.equal(eventCount, 0);
  },
);
