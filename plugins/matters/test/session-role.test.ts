import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pluginProtocolVersion, type PierPluginServerHost } from '@ai-pier/core/runtime';
import { createPierHub } from '../../../packages/hub/src/index.ts';
import { createMattersPlugin } from '../src/index.ts';

test('session role honors matter ownership through requestAs and scopes matter grants', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-matters-role-'));
  let caller!: PierPluginServerHost;
  const hub = await createPierHub({
    stateDir,
    plugins: [
      {
        protocolVersion: pluginProtocolVersion,
        id: 'role-probe',
        name: 'Role probe',
        server(host) {
          caller = host;
        },
      },
      createMattersPlugin(),
    ],
  });
  t.after(async () => {
    await hub.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  async function post(url: string, payload: object) {
    const res = await hub.app.inject({
      method: 'POST',
      url,
      headers: { authorization: 'Bearer ' + hub.masterToken },
      payload,
    });
    assert.equal(res.statusCode, 200);
    return res.json();
  }
  const matter = await post('/api/matters', { title: 'Private matter', ownerId: 'alice' });
  const path = (sessionId: string) => `/api/matters/sessions/${sessionId}/role`;
  const roleAs = (id: string, sessionId: string) =>
    caller.requestAs(
      { id, role: 'user' },
      { method: 'GET', origin: 'automation', url: path(sessionId) },
    );

  for (const role of ['coordinator', 'member']) {
    const sessionId = 'codex.src.' + role;
    await post(`/api/matters/${matter.id}/sessions`, { sessionId, role });
    assert.deepEqual(await roleAs('alice', sessionId), { role });
    await assert.rejects(roleAs('bob', sessionId), { status: 403, code: 'matter_access_denied' });
  }
  assert.deepEqual(await roleAs('alice', 'codex.src.unbound'), { role: 'standalone' });

  const grant = await post(`/api/matters/${matter.id}/grants`, { mode: 'read-only' });
  const headers = { authorization: 'Bearer ' + grant.token };
  const bound = await hub.app.inject({ method: 'GET', url: path('codex.src.member'), headers });
  assert.deepEqual(bound.json(), { role: 'member' });
  const unbound = await hub.app.inject({ method: 'GET', url: path('codex.src.unbound'), headers });
  assert.equal(unbound.statusCode, 403);
  assert.equal(unbound.json().error.code, 'matter_grant_denied');

  const listed = (await caller.requestAs(
    { id: 'admin', role: 'admin' },
    { method: 'GET', origin: 'human', url: '/api/matters' },
  )) as { matters: Array<{ id: string; title: string }> };
  assert.ok(listed.matters.some((m) => m.id === matter.id && m.title === 'Private matter'));

  const detail = (await caller.requestAs(
    { id: 'admin', role: 'admin' },
    { method: 'GET', origin: 'automation', url: `/api/matters/${matter.id}` },
  )) as { matter: { id: string }; members: Array<{ sessionId: string; role: string }> };
  assert.equal(detail.matter.id, matter.id);
  assert.ok(
    detail.members.some((m) => m.sessionId === 'codex.src.coordinator' && m.role === 'coordinator'),
  );
  await assert.rejects(
    caller.requestAs(
      { id: 'bob', role: 'user' },
      { method: 'GET', origin: 'automation', url: `/api/matters/${matter.id}` },
    ),
    { status: 403, code: 'matter_access_denied' },
  );
  await assert.rejects(
    caller.requestAs(
      { id: 'admin', role: 'admin' },
      { method: 'POST', origin: 'automation', url: '/api/matters', payload: { title: 'Blocked' } },
    ),
    { status: 403 },
  );
});
