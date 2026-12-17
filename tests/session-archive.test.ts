import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  PierError,
  type Activity,
  type Adapter,
  type DetailReadOptions,
} from '../packages/core/src/index.ts';
import { canArchiveSession, isAttentionSession, PierClient } from '../packages/sdk/src/index.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DeviceNode } from '../apps/daemon/src/device-node.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import type { HubAuthPolicy } from '../apps/daemon/src/hub-policy.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

const archivable = {
  idle: true,
  running: false,
  failed: true,
  'waiting-approval': false,
  interrupted: true,
  'waiting-input': false,
  unknown: false,
} satisfies Record<Activity['state'], boolean>;
const states = Object.keys(archivable) as Activity['state'][];

test('only stopped sessions can be archived, and new prompts still need attention', () => {
  const updatedAt = new Date().toISOString();
  for (const state of states) {
    const session = { id: state, activity: { state }, updatedAt };
    assert.equal(canArchiveSession(session), archivable[state], state);
    const waiting = state === 'waiting-approval' || state === 'waiting-input';
    assert.equal(isAttentionSession(session), waiting || state === 'failed', state);
    assert.equal(isAttentionSession({ ...session, archived: true }), waiting, state);
  }
});

async function start(
  directory: string,
  activities: Activity['state'][] = ['idle'],
  authorizeSession?: HubAuthPolicy['authorizeSession'],
) {
  const now = Date.now();
  const records = activities.map((state, i) => ({
    session: {
      nativeId: state,
      title: 'Native ' + state,
      cwd: directory,
      updatedAt: new Date(now - i * 1000).toISOString(),
      activity: { state },
    },
    messages: [{ id: 'first', role: 'user' as const, text: 'Original message' }],
  }));
  function record(id: string) {
    const found = records.find(({ session }) => session.nativeId === id);
    if (!found) throw new PierError('session_not_found', '会话不存在。', 404);
    return found;
  }
  const reads: DetailReadOptions[] = [];
  const adapter: Adapter = {
    agent: 'codex',
    list: async () => records.map(({ session }) => session),
    lookup: async (id) => record(id).session,
    async read(id, options) {
      if (options) reads.push(options);
      return { ...record(id), access: { mode: 'reply' } };
    },
    async send(nativeId, text) {
      const turnId = randomUUID();
      record(nativeId).messages.push({ id: turnId, role: 'user', text });
      return { nativeId, turnId };
    },
  };
  const journal = new SendJournal(directory);
  const store = new DevicesStore(directory);
  const hub = new DeviceHub(store);
  const service = new FederatedService([{ adapter, source: directory }], () => true, hub, journal);
  const node = new DeviceNode(store, service, journal);
  const server = buildServer({
    service,
    journal,
    hub,
    node,
    policy: {
      authorizeSession,
      resolvePrincipal(req) {
        const id = req.headers.authorization?.slice(7);
        if (id === 'alice' || id === 'bob') return { id, role: 'user' };
        if (id === 'user-named-admin') return { id: 'admin', role: 'user' };
        if (id === 'boss') return { id, role: 'admin' };
      },
    },
  });
  const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: journal.token });
  return { server, hub, journal, client, records, reads };
}

test('archives persist without changing native records or catalog order', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-archive-'));
  let host = await start(root, states);
  t.after(async () => {
    await host.server.close();
    await rm(root, { recursive: true, force: true });
  });
  const { client, records } = host;
  const original = structuredClone(records);
  const { sessions: initial, catalog } = await client.list();
  assert.deepEqual(
    initial.map((s) => s.activity.state),
    states,
  );
  const failed = initial.find((s) => s.activity.state === 'failed')!;
  assert.equal((await client.attention({ sessionIds: [failed.id] })).total, 1);
  for (const { id, activity } of initial) {
    if (!archivable[activity.state]) {
      await assert.rejects(client.setSessionArchived(id, true), {
        status: 409,
        code: 'session_active',
      });
      continue;
    }
    assert.deepEqual(await client.setSessionArchived(id, true), { sessionId: id, archived: true });
    assert.equal((await client.read(id)).session.archived, true);
  }
  const expected = initial.map((s) =>
    archivable[s.activity.state] ? { ...s, archived: true } : s,
  );
  const archived = await client.list();
  assert.ok(archived.catalog!.revision > catalog!.revision);
  assert.deepEqual(archived.sessions, expected);
  assert.deepEqual((await client.refreshCatalog()).sessions, expected);
  assert.deepEqual(
    (await client.sessionStatuses(initial.map((s) => s.id))).map((s) => [s.sessionId, s.archived]),
    expected.map((s) => [s.id, s.archived]),
  );
  assert.equal((await client.attention({ sessionIds: [failed.id] })).total, 0);
  assert.deepEqual(records, original);

  await host.server.close();
  host = await start(root, states);
  assert.equal((await host.client.read(failed.id)).session.archived, true);
  const native = host.records.find(({ session }) => session.nativeId === failed.nativeId)!;
  native.session.activity = { state: 'waiting-input' };
  await host.client.refreshCatalog();
  assert.equal((await host.client.attention({ sessionIds: [failed.id] })).total, 1);
  assert.deepEqual(await host.client.setSessionArchived(failed.id, false), {
    sessionId: failed.id,
    archived: false,
  });
  assert.equal((await host.client.read(failed.id)).session.archived, undefined);
  await host.server.close();
  host = await start(root, states);
  assert.equal((await host.client.read(failed.id)).session.archived, undefined);
  assert.equal((await host.client.read(initial[0].id)).session.archived, true);
});

test('explicitly authorized attention outside the catalog respects private archives', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-archive-policy-'));
  const { server, client, journal } = await start(root, ['failed'], (p) => p.id === 'alice');
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  const [{ id }] = (await client.list()).sessions;
  const alice = new PierClient({ baseUrl: client.baseUrl, token: 'alice' });
  const query = { sessionIds: [id] };
  assert.equal((await alice.list()).sessions.length, 0);
  assert.equal((await alice.attention(query)).total, 1);
  await alice.setSessionArchived(id, true);
  assert.equal((await alice.attention(query)).total, 0);
  assert.equal((await client.attention(query)).total, 1);

  journal.setSessionIsolation(id, { visibility: 'hidden' });
  await client.setSessionArchived(id, true);
  assert.equal((await client.list()).sessions.length, 0);
  const [hidden] = (await client.list({ includeHidden: true })).sessions;
  assert.equal(hidden.visibility, 'hidden');
  assert.equal(hidden.archived, true);
});

test('PATCH validates live state and input, and only owner delivery restores', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-archive-share-'));
  const { server, client, journal, records, reads } = await start(root);
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  const [{ id }] = (await client.list()).sessions;
  records[0].session.activity = { state: 'running' };
  await assert.rejects(client.setSessionArchived(id, true), {
    status: 409,
    code: 'session_active',
  });
  assert.deepEqual(reads.at(-1), { recentTurns: 1, toolBodies: 'on-demand' });
  records[0].session.activity = { state: 'idle' };
  for (const archived of [true, false]) {
    await assert.rejects(client.setSessionArchived(id.replace(/\.idle$/, '.missing'), archived), {
      status: 404,
    });
  }
  for (const payload of [{}, { title: 'mixed', archived: true }, { archived: 'true' }]) {
    const res = await server.inject({
      method: 'PATCH',
      url: '/api/sessions/' + encodeURIComponent(id),
      headers: { authorization: 'Bearer ' + journal.token },
      payload,
    });
    assert.equal(res.statusCode, 400);
  }

  await client.setSessionArchived(id, true);
  const password = 'test-share-password';
  const share = await client.createSessionShare(id, { password, mode: 'reply' });
  const login = await client.loginShare(share.id, password);
  const grant = await client.issueSessionGrant(id, { mode: 'read-only', ttlSeconds: 600 });
  for (const { token } of [login, grant]) {
    const guest = new PierClient({ baseUrl: client.baseUrl, token });
    await assert.rejects(guest.setSessionArchived(id, true), {
      status: 403,
      code: 'share_scope_denied',
    });
    assert.ok(!('archived' in (await guest.read(id)).session));
    if (token === login.token) await guest.send(id, 'Shared reply', randomUUID());
  }
  assert.equal((await client.read(id)).session.archived, true);
  await assert.rejects(
    client.send(id, 'Rejected', randomUUID(), { settings: { model: 'unsupported' } }),
    { code: 'reply_settings_unavailable' },
  );
  assert.equal((await client.read(id)).session.archived, true);
  const beforeSend = await client.list();
  await client.send(id, 'Continue', randomUUID());
  const restored = await client.list();
  assert.ok(restored.catalog!.revision > beforeSend.catalog!.revision);
  assert.equal(restored.sessions[0].archived, undefined);
  assert.equal((await client.read(id)).session.archived, undefined);
});

test('remote archive isolation and offline restoration', { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-archive-devices-'));
  const { server, hub, client: admin } = await start(join(root, 'hub'));
  const remote = await start(join(root, 'node'));
  t.after(async () => {
    await remote.server.close();
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  const baseUrl = admin.baseUrl;
  const alice = new PierClient({ baseUrl, token: 'alice' });
  const bob = new PierClient({ baseUrl, token: 'bob' });
  const connected = new Promise<void>((resolve) => {
    hub.onDeviceStatusChange(({ online }) => {
      if (online) resolve();
    });
  });
  const invitation = await alice.deviceInvitation(baseUrl);
  await remote.client.registerDevice(invitation.link);
  await connected;
  const [{ id, nativeId }] = (await alice.list()).sessions;
  const local = (await admin.list()).sessions.find((s) => !s.device)!;
  assert.equal(local.nativeId, nativeId);
  assert.notEqual(local.id, id);
  await assert.rejects(bob.setSessionArchived(id, true), {
    status: 403,
    code: 'session_access_denied',
  });
  await alice.setSessionArchived(id, true);
  assert.equal((await alice.list()).sessions[0].archived, true);
  assert.equal((await admin.read(id)).session.archived, undefined);
  assert.equal((await admin.sessionStatuses([id]))[0].archived, undefined);
  await admin.setSessionArchived(id, true);
  assert.equal((await admin.read(local.id)).session.archived, undefined);
  assert.equal((await remote.client.list()).sessions[0].archived, undefined);
  await admin.setSessionArchived(id, false);
  assert.equal((await admin.read(id)).session.archived, undefined);
  assert.equal((await alice.sessionStatuses([id]))[0].archived, true);
  await admin.setSessionArchived(id, true);
  await alice.send(id, 'Remote reply', randomUUID());
  assert.equal((await alice.read(id)).session.archived, undefined);
  assert.equal((await admin.read(id)).session.archived, true);

  const disconnected = new Promise<void>((resolve) => {
    hub.onDeviceDisconnect(() => resolve());
  });
  await remote.client.leaveDevice({ force: true });
  await disconnected;
  await assert.rejects(alice.setSessionArchived(id, true), { status: 503, code: 'device_offline' });
  assert.deepEqual(await admin.setSessionArchived(id, false), { sessionId: id, archived: false });
  assert.equal((await admin.sessionStatuses([id]))[0].archived, undefined);
});

test('named admin agent-tool calls preserve principal archive scope and never clear default admin archive', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-archive-named-admin-'));
  const { server, client: defaultAdmin } = await start(root, ['idle']);
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  const [{ id }] = (await defaultAdmin.list()).sessions;
  const boss = new PierClient({ baseUrl: defaultAdmin.baseUrl, token: 'boss' });

  // Both default admin and named admin "boss" archive the same stopped session.
  await boss.setSessionArchived(id, true);
  assert.equal((await defaultAdmin.read(id)).session.archived, undefined);
  assert.equal((await boss.read(id)).session.archived, true);

  // Named admin searching via workspace agent tools uses boss's own archive scope (not default admin's).
  const foundByBoss = (await boss.callAgentTool('sessions_find', {})) as {
    sessions: Array<{ id: string; archived?: boolean }>;
  };
  assert.equal(foundByBoss.sessions.find((s) => s.id === id)?.archived, true);
  const foundByAdmin = (await defaultAdmin.callAgentTool('sessions_find', {})) as {
    sessions: Array<{ id: string; archived?: boolean }>;
  };
  assert.equal(foundByAdmin.sessions.find((s) => s.id === id)?.archived, undefined);

  // Now default admin also archives it; boss replying via session_send restores ONLY boss's archive.
  await defaultAdmin.setSessionArchived(id, true);
  await boss.callAgentTool('session_send', {
    sessionId: id,
    text: 'Boss follow-up via workspace tool',
    requestId: randomUUID(),
  });
  assert.equal((await boss.read(id)).session.archived, undefined);
  assert.equal((await defaultAdmin.read(id)).session.archived, true);
});

test('external user named "admin" does not collide with built-in admin archive or attention', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-archive-admin-collision-'));
  const { server, client: builtInAdmin } = await start(
    root,
    ['failed'],
    (principal) => principal.role === 'user' && principal.id === 'admin',
  );
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  const [{ id }] = (await builtInAdmin.list()).sessions;
  const userNamedAdmin = new PierClient({
    baseUrl: builtInAdmin.baseUrl,
    token: 'user-named-admin',
  });

  // External user with id='admin' archives the failed session -> built-in admin MUST stay unarchived & keep attention=1.
  await userNamedAdmin.setSessionArchived(id, true);
  assert.equal((await userNamedAdmin.read(id)).session.archived, true);
  assert.equal((await userNamedAdmin.attention({ sessionIds: [id] })).total, 0);
  assert.equal((await builtInAdmin.read(id)).session.archived, undefined);
  assert.equal((await builtInAdmin.list()).sessions[0].archived, undefined);
  assert.equal((await builtInAdmin.sessionStatuses([id]))[0].archived, undefined);
  assert.equal((await builtInAdmin.attention({ sessionIds: [id] })).total, 1);

  // Reverse direction: built-in admin archives the session, then user named "admin" sends a reply ->
  // ONLY user:admin's archive clears; built-in admin's archive MUST remain intact.
  await builtInAdmin.setSessionArchived(id, true);
  await userNamedAdmin.send(id, 'User named admin reply', randomUUID());
  assert.equal((await userNamedAdmin.read(id)).session.archived, undefined);
  assert.equal((await builtInAdmin.read(id)).session.archived, true);
});
