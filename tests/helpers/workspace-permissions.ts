import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { Adapter } from '../../packages/core/src/index.ts';
import type { PierPluginServerHost } from '../../packages/core/src/plugin.ts';
import {
  createPierHub,
  type HubDatabaseOptions,
  type PierHubInstance,
} from '../../packages/hub/src/index.ts';
import { PierClient, PierClientError } from '../../packages/sdk/src/index.ts';

// Run only against a disposable database. Two live Hubs must see each change before the next create.
export async function checkWorkspaceDefaults(t: TestContext, database: HubDatabaseOptions) {
  const root = await mkdtemp(join(tmpdir(), 'workspace-permissions-'));
  const hubs: PierHubInstance[] = [];
  const calls: (string | undefined)[] = [];
  const agent = 'fixture';
  const session = (nativeId: string) => ({
    nativeId,
    cwd: root,
    title: 'synthetic',
    updatedAt: new Date().toISOString(),
  });
  const adapter: Adapter = {
    agent,
    supportsPierMcp: true,
    async list() {
      return [];
    },
    async lookup(id) {
      return session(id);
    },
    async read(id) {
      return { session: session(id), access: { mode: 'reply' }, messages: [] };
    },
    async permissionModes() {
      return ['ask-user', 'auto-review', 'full-access', 'read-only'].map((id) => ({
        id,
        label: id,
        description: '',
      }));
    },
    async create(_cwd, _text, _images, settings) {
      calls.push(settings?.permissionMode);
      return { nativeId: randomUUID(), turnId: randomUUID() };
    },
    async send() {
      throw new Error('unexpected send');
    },
  };
  const userToken = randomUUID();
  async function open(name: string, schema: string) {
    const stateDir = join(root, name);
    let plugin: PierPluginServerHost | undefined;
    const hub = await createPierHub({
      stateDir,
      database: { ...database, schema },
      bindings: [{ adapter, source: root }],
      policy: {
        resolvePrincipal(req) {
          if (req.headers.authorization === 'Bearer ' + userToken)
            return { id: 'member', role: 'user' };
        },
      },
      plugins: [
        {
          protocolVersion: 1,
          id: 'fixture',
          name: 'Fixture',
          server(host) {
            plugin = host;
            host.registerDefaultPermissionModeResolver?.(({ pluginData }) =>
              pluginData?.policy === true ? 'auto' : undefined,
            );
          },
        },
      ],
    });
    hubs.push(hub);
    const baseUrl = await hub.listen({ host: '127.0.0.1', port: 0 });
    assert.ok(plugin);
    const client = new PierClient({ baseUrl, token: hub.masterToken });
    const get = async () =>
      (await client.getWorkspacePermissionDefault()).defaultDispatchPermissionMode;
    return { baseUrl, hub, client, plugin, stateDir, get };
  }
  const input = () => ({ agent, cwd: root, text: 'synthetic', requestId: randomUUID() });
  const status = (expected: number) => (error: unknown) =>
    error instanceof PierClientError && error.status === expected;
  try {
    const a = await open('first', 'ws_a');
    const b = await open('second', 'ws_a');
    const other = await open('other', 'ws_b');
    assert.equal(a.hub.hubId, b.hub.hubId);
    assert.notEqual(a.hub.hubId, other.hub.hubId);
    assert.equal(await a.get(), null);
    assert.deepEqual(await a.client.setWorkspacePermissionDefault('ask'), {
      defaultDispatchPermissionMode: 'ask',
    });
    for (const [token, denied] of [
      [undefined, 401],
      [userToken, 403],
    ] as const) {
      const client = new PierClient({ baseUrl: b.baseUrl, token });
      await assert.rejects(client.getWorkspacePermissionDefault(), status(denied));
      await assert.rejects(client.setWorkspacePermissionDefault('full-access'), status(denied));
    }
    await assert.rejects(
      new PierClient({
        baseUrl: other.baseUrl,
        token: a.hub.masterToken,
      }).setWorkspacePermissionDefault('full-access'),
      status(401),
    );
    assert.equal(await b.get(), 'ask');
    assert.equal(await other.get(), null);
    await b.client.create(agent, root, 'ordinary', randomUUID());
    await b.client.createWorkspaceSession({ ...input(), deviceId: b.hub.hubId });
    await b.plugin.createSession(input());
    assert.deepEqual(calls, ['ask-user', 'ask-user', 'ask-user']);
    const pluginData = { policy: true };
    await b.plugin.createSession({ ...input(), pluginData });
    const parent = await b.client.create(agent, root, 'parent', randomUUID(), {
      maxPermissionMode: 'read-only',
    });
    assert.ok(parent.sessionId);
    const callerSessionId = parent.sessionId;
    await a.client.createWorkspaceSession({
      ...input(),
      deviceId: a.hub.hubId,
      callerSessionId,
      pluginData,
    });
    const settings = { permissionMode: 'full-access' };
    await a.client.create(agent, root, 'explicit', randomUUID(), {
      callerSessionId,
      pluginData,
      settings,
    });
    await assert.rejects(
      a.client.create(agent, root, 'locked', randomUUID(), {
        maxPermissionMode: 'read-only',
        settings,
      }),
      (error: unknown) =>
        error instanceof PierClientError &&
        error.status === 403 &&
        error.code === 'permission_locked',
    );
    assert.deepEqual(calls.slice(3), ['auto-review', 'read-only', 'read-only', 'full-access']);
    assert.equal(
      (await a.hub.journal.sessionPermissionLock(callerSessionId))?.maxPermissionMode,
      'read-only',
    );
    t.diagnostic(
      'admin + 401/403, schema isolation, create / workspace / plugin, explicit > caller > plugin > workspace, ceiling checked',
    );

    await b.client.setWorkspacePermissionDefault('auto');
    assert.equal(await a.get(), 'auto');
    await a.client.create(agent, root, 'updated', randomUUID());
    assert.equal(calls.at(-1), 'auto-review');
    await a.client.setWorkspacePermissionDefault('unset');
    assert.equal(await b.get(), null);
    await b.client.create(agent, root, 'native', randomUUID());
    assert.equal(calls.at(-1), undefined);
    for (const { stateDir } of [a, b, other])
      assert.equal(existsSync(join(stateDir, 'workspace-settings.json')), false);
    t.diagnostic(
      'cross-instance ask → auto → unset, adapter ask-user → auto-review → native, no local JSON',
    );

    const db = a.hub.storage.pluginDatabase;
    assert.ok(db);
    const key = 'workspace:default-dispatch-permission-mode';
    const callsBeforeFailure = calls.length;
    await db.query("UPDATE ws_a.pier_journal_settings SET value='invalid' WHERE key=$1", [key]);
    await assert.rejects(b.get(), status(500));
    await assert.rejects(b.client.create(agent, root, 'corrupt', randomUUID()), status(500));
    await assert.rejects(b.plugin.createSession(input()), /Invalid PostgreSQL workspace/);
    assert.equal(calls.length, callsBeforeFailure);
    await b.client.create(agent, root, 'explicit', randomUUID(), { settings });
    assert.equal(calls.at(-1), 'full-access');
    await a.client.setWorkspacePermissionDefault('ask');

    await db.query('ALTER TABLE ws_a.pier_journal_settings RENAME TO unavailable_settings');
    try {
      await assert.rejects(b.get(), status(500));
      await assert.rejects(a.client.setWorkspacePermissionDefault('unset'), status(500));
      await assert.rejects(b.client.create(agent, root, 'unavailable', randomUUID()), status(500));
      assert.equal(calls.length, callsBeforeFailure + 1);
    } finally {
      await db.query('ALTER TABLE ws_a.unavailable_settings RENAME TO pier_journal_settings');
    }
    assert.equal(await b.get(), 'ask');
    t.diagnostic('corrupt row and SQL failure stop creation, failed clear preserves policy');
  } finally {
    for (const hub of hubs.reverse()) await hub.close();
    await rm(root, { recursive: true, force: true });
  }
}
