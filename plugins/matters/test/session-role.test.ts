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

test('POST /api/matters/:matterId/sessions and MCP matter_assign enforce user session ACL and block MatterGrant', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-matters-assign-acl-'));
  const aliceSession = 'codex.src.alice-solo';
  const bobSession = 'codex.src.bob-solo';
  const hub = await createPierHub({
    stateDir,
    plugins: [createMattersPlugin()],
    policy: {
      async resolvePrincipal(req) {
        const auth = req.headers.authorization;
        if (auth === 'Bearer alice-tok') return { id: 'alice', role: 'user' };
        if (auth === 'Bearer bob-tok') return { id: 'bob', role: 'user' };
        return undefined;
      },
      async authorizeSession(principal, _action, ctx) {
        if (principal.role === 'admin') return true;
        return (
          (principal.id === 'alice' && ctx.sessionId === aliceSession) ||
          (principal.id === 'bob' && ctx.sessionId === bobSession)
        );
      },
    },
  });
  t.after(async () => {
    await hub.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  const injectJson = (token: string, method: 'GET' | 'POST', url: string, payload?: object) =>
    hub.app.inject({
      method,
      url,
      headers: { authorization: 'Bearer ' + token },
      ...(payload !== undefined && { payload }),
    });

  const aliceMatterRes = await injectJson('alice-tok', 'POST', '/api/matters', {
    title: 'Alice Matter',
  });
  assert.equal(aliceMatterRes.statusCode, 200);
  const aliceMatterId = aliceMatterRes.json().id as string;

  const bobMatterRes = await injectJson('bob-tok', 'POST', '/api/matters', {
    title: 'Bob Matter',
  });
  assert.equal(bobMatterRes.statusCode, 200);
  const bobMatterId = bobMatterRes.json().id as string;

  // 1. Bob cannot assign Alice's standalone session via HTTP or MCP matter_assign
  const httpHijack = await injectJson('bob-tok', 'POST', `/api/matters/${bobMatterId}/sessions`, {
    sessionId: aliceSession,
    role: 'coordinator',
  });
  assert.equal(httpHijack.statusCode, 403);
  assert.equal(httpHijack.json().error.code, 'session_access_denied');

  const mcpHijack = await injectJson('bob-tok', 'POST', '/api/agent/tools/matter_assign', {
    matterId: bobMatterId,
    sessionId: aliceSession,
    role: 'coordinator',
  });
  assert.equal(mcpHijack.statusCode, 403);
  assert.equal(mcpHijack.json().error.code, 'session_access_denied');

  // 2. Collaborate MatterGrant cannot assign sessions or promote coordinators
  const grantRes = await injectJson('alice-tok', 'POST', `/api/matters/${aliceMatterId}/grants`, {
    mode: 'collaborate',
  });
  assert.equal(grantRes.statusCode, 200);
  const collabToken = grantRes.json().token as string;
  const grantAssign = await injectJson(
    collabToken,
    'POST',
    `/api/matters/${aliceMatterId}/sessions`,
    { sessionId: bobSession, role: 'coordinator' },
  );
  assert.equal(grantAssign.statusCode, 403);
  assert.equal(grantAssign.json().error.code, 'matter_grant_denied');

  // 3. Alice CAN promote her own session via HTTP and MCP matter_assign
  const ownMcpAssign = await injectJson('alice-tok', 'POST', '/api/agent/tools/matter_assign', {
    matterId: aliceMatterId,
    sessionId: aliceSession,
    role: 'coordinator',
  });
  assert.equal(ownMcpAssign.statusCode, 200);
  assert.equal(ownMcpAssign.json().role, 'coordinator');
  assert.equal(ownMcpAssign.json().contextMode, 'collaborate');
  assert.match(String(ownMcpAssign.json().coordinatorHint ?? ''), /Alice Matter/);
  assert.match(String(ownMcpAssign.json().instruction ?? ''), /<pier-matter>/);
  assert.match(String(ownMcpAssign.json().instruction ?? ''), /role=coordinator/);
});
