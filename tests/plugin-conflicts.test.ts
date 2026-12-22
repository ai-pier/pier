import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import {
  addPluginEntries,
  loadPluginsIsolated,
  loadPluginHost,
  loadServerPluginsIsolated,
  type PluginManagementEntry,
} from '../apps/daemon/src/plugins.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { PierError, type Adapter } from '../packages/core/src/index.ts';
import type {
  HumanSendLifecycleEvent,
  PierPlugin,
  PierPluginServerHost,
  PluginWorkspaceInfo,
} from '../packages/core/src/plugin.ts';
import { PierService } from '../packages/core/src/service.ts';
import { createPierHub } from '../packages/hub/src/index.ts';
import mattersPlugin from '../plugins/matters/src/index.ts';
import mattersNextPlugin from '../plugins/matters-next/src/index.ts';

async function temporaryState(t: TestContext) {
  const state = await mkdtemp(join(tmpdir(), 'pier-plugin-conflicts-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  return state;
}

test('workspace reports the active grouping plugin to earlier subscribers after registration', async (t) => {
  const failed: PierPlugin = {
    protocolVersion: 1,
    id: 'failed-grouping',
    name: 'Failed grouping',
    exclusiveCapabilities: ['session-grouping'],
    server() {
      throw new Error('initialization failed');
    },
  };
  const failedRoutes: PierPlugin = {
    ...failed,
    server(host) {
      host.registerRoutes(() => {
        throw new Error('route registration failed');
      });
    },
  };
  const legacyMatters: PierPlugin = {
    protocolVersion: 1,
    id: 'matters',
    name: 'Legacy Matters',
    server() {},
  };
  for (const [plugins, expected] of [
    [[], undefined],
    [[failedRoutes], undefined],
    [[legacyMatters], 'matters'],
    [[failed, mattersPlugin], 'matters'],
    [[mattersNextPlugin, mattersPlugin], 'matters-next'],
  ] as const) {
    let observer!: PierPluginServerHost;
    const changes: PluginWorkspaceInfo[] = [];
    const probe: PierPlugin = {
      protocolVersion: 1,
      id: 'observer',
      name: 'Observer',
      server(host) {
        observer = host;
        return { close: host.onWorkspaceChange((ws) => changes.push(ws)) };
      },
    };
    const hub = await createPierHub({
      stateDir: await temporaryState(t),
      plugins: [probe, ...plugins],
    });
    try {
      await hub.app.ready();
      const workspace = observer.workspace();
      assert.equal(workspace.sessionGroupingPluginId, expected);
      assert.deepEqual(changes, expected ? [workspace] : []);
    } finally {
      await hub.close();
    }
  }
});

test('loader rejects the later plugin for either declaration direction and shared exclusive capabilities', async (t) => {
  const state = await temporaryState(t);
  const paths = new Map([
    ['matters', resolve('plugins/matters')],
    ['matters-next', resolve('plugins/matters-next')],
    ['other', join(state, 'other.mjs')],
  ]);
  await writeFile(
    paths.get('other')!,
    `export default {
    protocolVersion: 1, id: 'other', name: 'Other',
    exclusiveCapabilities: ['independent', 'session-grouping']
  }`,
  );
  for (const peer of ['matters', 'other']) {
    for (const [first, second] of [
      [peer, 'matters-next'],
      ['matters-next', peer],
    ]) {
      const result = await loadServerPluginsIsolated(state, {
        PIER_PLUGINS: [paths.get(first), paths.get(second)].join(','),
      });
      assert.deepEqual(
        result.plugins.map((plugin) => plugin.id),
        [first],
      );
      assert.equal(result.failures.length, 1);
      const [failure] = result.failures;
      assert.equal(failure.id, second);
      assert.equal(failure.stage, 'load');
      assert.ok(failure.error.includes(first));
      assert.ok(failure.hint?.includes('pier plugin remove ' + second));
    }
  }
});

test('CLI and management honor new declarations while installation is pending restart', async (t) => {
  const state = await temporaryState(t);
  const { pluginManagement } = await loadPluginHost(state, {});
  const module = join(state, 'custom.mjs');
  await writeFile(
    module,
    `export default {
    protocolVersion: 1, id: 'custom', name: 'Custom', exclusiveCapabilities: ['session-grouping'],
    cli({program}) { program.command('custom') }
  }`,
  );
  await addPluginEntries(state, [module], { env: {} });
  await assert.rejects(pluginManagement({ id: 'matters-next', action: 'install' }), {
    code: 'plugin_conflict',
    status: 409,
  });
  await addPluginEntries(state, [resolve('plugins/matters-next')], { env: {} });
  const loaded = await loadPluginsIsolated(state, {}, { command: 'matter' });
  assert.deepEqual(
    loaded.plugins.map((p) => p.id),
    ['custom'],
  );
  assert.equal(loaded.failures[0]?.id, 'matters-next');
});

test('strict management requests atomically switch plugins at restart without sharing databases', async (t) => {
  const state = await temporaryState(t);
  const manifest = join(state, 'plugins.json');
  const legacyDb = join(state, 'matters.sqlite');
  const nextDb = join(state, 'matters-next.sqlite');
  const boot = async () => {
    const journal = new SendJournal(state);
    const server = buildServer({
      service: new PierService([], () => true),
      journal,
      ...(await loadPluginHost(state, {})),
    });
    const request = async (path: string, payload?: object, expected = 200) => {
      const result = await server.inject({
        url: '/api/' + path,
        method: payload || /\/(install|remove)(?:\?|$)/.test(path) ? 'POST' : 'GET',
        headers: { authorization: 'Bearer ' + journal.token },
        payload,
      });
      assert.equal(result.statusCode, expected, result.body);
      return result.json();
    };
    return { request, close: () => server.close() };
  };
  const install = 'plugin-management/matters-next/install';
  const legacyInstall = 'plugin-management/matters/install';
  const initial = await boot();
  try {
    assert.deepEqual(await initial.request('plugins'), []);
    for (const options of [
      { replaceConflicts: 'true' },
      { replaceConflicts: 1 },
      { force: true },
      [],
    ]) {
      await initial.request(install, options, 400);
    }
    await initial.request(install + '?replaceConflicts=true', undefined, 400);
    await initial.request('plugin-management/matters/remove', {}, 400);
    assert.equal(existsSync(manifest), false);
    await initial.request(legacyInstall, {});
    const before = await readFile(manifest, 'utf8');
    const rejected = await initial.request(install, undefined, 409);
    assert.equal(rejected.error.code, 'plugin_conflict');
    assert.match(rejected.error.message, /\bmatters\b/);
    assert.equal(await readFile(manifest, 'utf8'), before);
  } finally {
    await initial.close();
  }
  const legacy = await boot();
  try {
    await legacy.request('matters', { title: 'legacy item' });
    const inventory: PluginManagementEntry[] = (await legacy.request('plugin-management')).plugins;
    const replacement = inventory.find((plugin) => plugin.id === 'matters-next');
    assert.deepEqual(replacement?.conflicts, ['matters']);
    assert.deepEqual(replacement?.exclusiveCapabilities, ['session-grouping']);
    assert.deepEqual(replacement?.conflictingInstalledIds, ['matters']);
    assert.equal(existsSync(nextDb), false);
    await legacy.request(install, { replaceConflicts: false }, 409);
    const switched = await legacy.request(install, { replaceConflicts: true });
    assert.equal(switched.restartRequired, true);
    const old = switched.plugins.find((p: PluginManagementEntry) => p.id === 'matters');
    const next = switched.plugins.find((p: PluginManagementEntry) => p.id === 'matters-next');
    assert.ok(
      old.active && old.installed && !old.enabled && !next.active && next.installed && next.enabled,
    );
    assert.deepEqual(old.conflictingInstalledIds, ['matters-next']);
    assert.equal(next.conflictingInstalledIds, undefined);
    assert.deepEqual(
      JSON.parse(await readFile(manifest, 'utf8')).map((p: { id: string }) => p.id),
      ['matters', 'matters-next'],
    );
    await legacy.request('matters-next/matters', undefined, 404);
  } finally {
    await legacy.close();
  }
  const original = await readFile(legacyDb);
  const next = await boot();
  try {
    await next.request('matters', undefined, 404);
    assert.deepEqual((await next.request('matters-next/matters')).matters, []);
    await next.request('matters-next/matters', { title: 'new item' });
    assert.equal((await next.request('matters-next/matters')).matters[0].title, 'new item');
    await next.request(legacyInstall, undefined, 409);
    await next.request(legacyInstall, { replaceConflicts: true });
  } finally {
    await next.close();
  }
  assert.ok(existsSync(nextDb));
  assert.deepEqual(await readFile(legacyDb), original);
  const restored = await boot();
  try {
    const { matters } = await restored.request('matters');
    assert.deepEqual(
      matters.map((item: { title: string }) => item.title),
      ['legacy item'],
    );
  } finally {
    await restored.close();
  }
});

test('replaceConflicts refuses to overwrite unmanaged conflicting plugins and allows installing after managed removal', async (t) => {
  // 1. Switching away from a registered third-party plugin preserves its options.
  const state = await temporaryState(t);
  const manifest = join(state, 'plugins.json');
  const customModule = join(state, 'custom-grouping.mjs');
  await writeFile(
    customModule,
    `export default {
      protocolVersion: 1,
      id: 'custom-grouping',
      name: 'Custom Grouping',
      exclusiveCapabilities: ['session-grouping'],
      cli({ program }) { program.command('custom-grouping'); },
    };`,
  );
  await addPluginEntries(state, [customModule], { env: {} });
  const rawEntries = JSON.parse(await readFile(manifest, 'utf8'));
  rawEntries[0].options = { customFlag: 'keep-me' };
  await writeFile(manifest, JSON.stringify(rawEntries, null, 2));
  const { pluginManagement } = await loadPluginHost(state, {});
  await pluginManagement({ id: 'matters-next', action: 'install', replaceConflicts: true });
  const saved = JSON.parse(await readFile(manifest, 'utf8'));
  assert.deepEqual(saved[0], { ...rawEntries[0], enabled: false });
  const restored = await pluginManagement({
    id: 'custom-grouping',
    action: 'enable',
    replaceConflicts: true,
  });
  assert.equal(restored.plugins.find((p) => p.id === 'matters-next')?.enabled, false);

  // 2. Plugin loaded externally via PIER_PLUGINS is reported as conflicting and cannot be replaced.
  const envState = await temporaryState(t);
  const envHost = await loadPluginHost(envState, { PIER_PLUGINS: resolve('plugins/matters') });
  const envInventory = await envHost.pluginManagement();
  const nextEntry = envInventory.plugins.find((p) => p.id === 'matters-next');
  assert.deepEqual(nextEntry?.conflictingInstalledIds, ['matters']);
  await assert.rejects(
    envHost.pluginManagement({ id: 'matters-next', action: 'install', replaceConflicts: true }),
    { code: 'plugin_unavailable', status: 409 },
  );

  // 3. Managed plugin already uninstalled (still active until restart) does not block installing its replacement.
  const managedState = await temporaryState(t);
  await addPluginEntries(managedState, [resolve('plugins/matters')], { env: {} });
  const managedHost = await loadPluginHost(managedState, {});
  await managedHost.pluginManagement({ id: 'matters', action: 'remove' });
  const afterInstall = await managedHost.pluginManagement({
    id: 'matters-next',
    action: 'install',
  });
  assert.equal(afterInstall.plugins.find((p) => p.id === 'matters-next')?.installed, true);
});

test('human lifecycle wraps native delivery and exposes durable operation outcomes without agent callbacks', async (t) => {
  const state = await temporaryState(t);
  const native = {
    nativeId: randomUUID(),
    title: 'Native',
    cwd: state,
    updatedAt: new Date().toISOString(),
  };
  const observed: HumanSendLifecycleEvent[] = [];
  const order: string[] = [];
  const adapter: Adapter = {
    agent: 'codex',
    supportsTurnDelivery: true,
    async list() {
      return [native];
    },
    async lookup() {
      return native;
    },
    async read() {
      return { session: native, access: { mode: 'reply' }, messages: [] };
    },
    async send(nativeId, text, _images, _settings, options) {
      order.push('send');
      if (text === 'reject') throw new PierError('queue_unavailable', 'Unavailable', 409);
      if (text === 'unknown') throw new Error('Missing response');
      return { nativeId, queuedId: 'queued', clientMessageId: options?.requestId };
    },
  };
  const service = new PierService([{ source: state, adapter }], () => true);
  const journal = new SendJournal(state);
  let host!: PierPluginServerHost;
  const server = buildServer({
    service,
    journal,
    plugins: [
      {
        protocolVersion: 1,
        id: 'observer',
        name: 'Observer',
        server(value) {
          host = value;
          host.onHumanSend(() => order.push('legacy'));
          host.onHumanSendLifecycle((event) => {
            observed.push(event);
            order.push(event.phase);
          });
        },
      },
    ],
  });
  try {
    await server.ready();
    const sessionId = service.runtimeRoots()[0].sourcePrefix + '.' + native.nativeId;
    const send = (requestId: string, text: string, actor?: 'agent') =>
      server.inject({
        method: 'POST',
        url: '/api/sessions/' + sessionId + '/messages',
        headers: { authorization: 'Bearer ' + journal.token },
        payload: { requestId, text, actor, delivery: { mode: 'queue', turnId: 'running' } },
      });
    const requestId = randomUUID();
    assert.equal(await host.readOperation(requestId), undefined);
    const result = await send(requestId, 'queue');
    assert.equal(result.statusCode, 200, result.body);
    assert.deepEqual(order, ['legacy', 'dispatching', 'send', 'delivered']);
    assert.deepEqual(observed, [
      { phase: 'dispatching', sessionId, requestId, delivery: 'queue', textPreview: 'queue' },
      { phase: 'delivered', sessionId, requestId, delivery: 'queue', receipt: result.json() },
    ]);
    assert.deepEqual(await host.readOperation(requestId), {
      requestId,
      sessionId,
      state: 'completed',
      receipt: result.json(),
    });
    assert.deepEqual((await send(requestId, 'queue')).json(), result.json());
    assert.equal(observed.length, 2);
    for (const [text, code, status] of [
      ['reject', 'queue_unavailable', 409],
      ['unknown', 'delivery_unknown', 502],
    ] as const) {
      const id = randomUUID();
      assert.equal((await send(id, text)).statusCode, status);
      assert.deepEqual(observed.at(-1), {
        phase: 'failed',
        sessionId,
        requestId: id,
        code,
        deliveryUnknown: text === 'unknown',
      });
      assert.equal((await host.readOperation(id))?.error?.code, code);
    }
    const count = observed.length;
    assert.equal((await send(randomUUID(), 'agent', 'agent')).statusCode, 200);
    const callbackId = randomUUID();
    await host.sendSystemMessage(sessionId, 'system', callbackId);
    assert.equal((await host.readOperation(callbackId))?.sessionId, sessionId);
    assert.equal(observed.length, count);
  } finally {
    await server.close();
  }
});

test('async creation hooks chain text and format local and workspace mentions with effective MCP access', async (t) => {
  const state = await temporaryState(t);
  const created: { text: string; access?: string }[] = [];
  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    async permissionModes() {
      return [{ id: 'read-only', label: 'Read', description: 'Read' }];
    },
    async list() {
      return [];
    },
    async lookup() {
      throw new Error('No session lookup requested');
    },
    async read() {
      throw new Error('No summary requested');
    },
    async send() {
      throw new Error('No messages expected');
    },
    async create(_dir, text, _images, _settings, options) {
      created.push({ text, access: options?.pierMcp });
      return { nativeId: randomUUID() };
    },
  };
  const service = new PierService([{ source: state, adapter }], () => true);
  const journal = new SendJournal(state);
  const server = buildServer({
    service,
    journal,
    plugins: [
      {
        id: 'prepare',
        name: 'Prepare',
        protocolVersion: 1,
        server(host) {
          host.registerSessionCreationHook!(
            async ({ text, supportsPierMcp, pierMcp, settings, pluginData }) => {
              await new Promise<void>((resolve) => setImmediate(resolve));
              if (pluginData?.restricted) return { text, restrictedMcp: true };
              return {
                text: [text, supportsPierMcp, pierMcp ?? 'unset', settings?.permissionMode].join(
                  '/',
                ),
                pierMcp: 'read-write',
              };
            },
          );
          host.registerSessionCreationHook!(({ text }) => ({ text: text + '/next' }));
        },
      },
    ],
  });
  t.after(() => server.close());
  const create = (workspace: boolean, extra: Record<string, unknown> = {}) =>
    server.inject({
      method: 'POST',
      url: workspace ? '/api/workspace/sessions' : '/api/sessions',
      headers: { authorization: 'Bearer ' + journal.token },
      payload: {
        agent: 'codex',
        text: 'test',
        requestId: randomUUID(),
        cwd: state,
        pluginData: { prepare: true },
        ...(workspace && { deviceId: hostname() }),
        mentions: [{ sessionId: 'peer', mode: 'reference' }],
        ...extra,
      },
    });
  for (const workspace of [false, true]) {
    const res = await create(workspace, { settings: { permissionMode: 'read-only' } });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(created.at(-1)?.access, 'read');
    assert.match(created.at(-1)!.text, /^test\/true\/unset\/read-only\/next/);
    assert.match(created.at(-1)!.text, /session_read/);
  }
  assert.equal((await create(false)).statusCode, 200);
  assert.equal(created.at(-1)?.access, 'read-write');
  assert.equal((await create(false, { pierMcp: 'read' })).statusCode, 200);
  assert.equal(created.at(-1)?.access, 'read');
  assert.match(created.at(-1)!.text, /^test\/true\/read/);
  const conflict = await create(false, { pierMcp: 'read', pluginData: { restricted: true } });
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.json().error.code, 'plugin_conflict');
  Object.assign(adapter, { supportsPierMcp: false });
  assert.equal((await create(true)).statusCode, 200);
  assert.equal(created.at(-1)?.access, undefined);
  assert.match(created.at(-1)!.text, /^test\/false/);
  assert.doesNotMatch(created.at(-1)!.text, /session_read/);
  assert.equal((await create(false, { pluginData: { restricted: true } })).statusCode, 409);
});
