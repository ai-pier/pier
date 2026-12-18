import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { PierError, type Adapter, type NativeSession } from '../packages/core/src/index.ts';
import {
  pluginProtocolVersion,
  type PierPlugin,
  type PierPluginServerHost,
} from '../packages/core/src/plugin.ts';
import { createPierHub } from '../packages/hub/src/index.ts';
import type { HubAuthPolicy } from '../apps/daemon/src/hub-policy.ts';
import { createWebhookHubPolicy } from '../apps/daemon/src/hub-webhook-policy.ts';
import { pickCapturedForwardHeaders } from '../apps/daemon/src/server/plugin-requests.ts';

interface ProbeRequest {
  params: { id: string };
}
interface ProbeApi {
  get(path: string, handler: (req: ProbeRequest) => Promise<unknown> | unknown): void;
}
interface AclCall {
  path: string;
  headers: Record<string, string>;
}

function fixtureAdapter(cwd: string): Adapter {
  const session: NativeSession = {
    nativeId: 'ses_1',
    title: 'Lane Fixture Session',
    cwd,
    updatedAt: '2026-12-18T00:00:00.000Z',
    activity: { state: 'idle' },
  };
  return {
    agent: 'codex',
    supportsPierMcp: true,
    async list() {
      return [session];
    },
    async lookup(id) {
      if (id !== session.nativeId) throw new Error('missing ' + id);
      return session;
    },
    async read(id) {
      if (id !== session.nativeId) throw new Error('missing ' + id);
      return { session, access: { mode: 'reply' as const }, messages: [] };
    },
    async send(id) {
      if (id !== session.nativeId) throw new Error('missing ' + id);
      return { nativeId: id };
    },
  };
}

async function waitForCatalogSession(
  hub: Awaited<ReturnType<typeof createPierHub>>,
): Promise<string> {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const res = await hub.app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { authorization: 'Bearer ' + hub.masterToken },
    });
    if (res.statusCode === 200) {
      const body = res.json() as { sessions?: Array<{ id?: string }> };
      const id = body.sessions?.[0]?.id;
      if (typeof id === 'string' && id) return id;
    }
    await delay(50);
  }
  throw new Error('timed out waiting for fixture session in catalog');
}

test('pickCapturedForwardHeaders keeps only normalized allowlisted scalar strings', () => {
  const allow = new Set(['x-routing-env', 'x-trace-id']);
  const picked = pickCapturedForwardHeaders(
    {
      'x-routing-env': 'lane-a',
      'x-trace-id': 'trace-1',
      'x-unlisted': 'nope',
      authorization: 'Bearer secret',
      cookie: 'sid=secret',
      host: 'pier.internal',
      'x-pier-internal-secret': 'forged',
      'x-pier-internal-principal': 'forged-nonce',
      'x-forwarded-for': '203.0.113.1',
      'x-array': ['a', 'b'],
      'x-empty': '   ',
      'x-crlf': 'a\r\nSet-Cookie: x=1',
      'x-number': 42,
    },
    allow,
  );
  assert.deepEqual(picked, { 'x-routing-env': 'lane-a', 'x-trace-id': 'trace-1' });
  assert.deepEqual(pickCapturedForwardHeaders(undefined, allow), {});
  assert.deepEqual(pickCapturedForwardHeaders({ 'x-routing-env': 'x' }, new Set()), {});
});

test('captureSubject/requestAs replay configured webhook forward headers on the internal sub-request', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-forward-headers-'));
  const stateDir = join(root, 'hub');
  const cwd = join(root, 'work');
  const aclCalls: AclCall[] = [];

  const fetchImpl: typeof fetch = async (input, init) => {
    const url =
      input instanceof URL ? input : new URL(typeof input === 'string' ? input : input.url);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    if (url.pathname === '/auth/resolve') {
      return new Response(JSON.stringify({ principal: { id: 'alice', role: 'user' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.pathname === '/auth/session-acl') {
      aclCalls.push({ path: url.pathname, headers });
      // Simulate a lane-routed ACL that only authorizes the matching lane.
      const allowed = headers['x-routing-env'] === 'lane-a';
      return new Response(JSON.stringify({ allowed }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('not found', { status: 404 });
  };

  const policy = createWebhookHubPolicy({
    authResolveUrl: 'http://webhook.test/auth/resolve',
    sessionAclUrl: 'http://webhook.test/auth/session-acl',
    webhookForwardHeaders: ['x-routing-env', 'x-trace-id'],
    fetch: fetchImpl,
  });

  let hostRef: PierPluginServerHost | undefined;
  const probePlugin: PierPlugin = {
    protocolVersion: pluginProtocolVersion,
    id: 'forward-probe',
    name: 'Forward Header Probe',
    server(host) {
      hostRef = host;
      host.registerRoutes(
        (rawApi) => {
          const api = rawApi as ProbeApi;
          // Mirrors plugins/usage quota-routes.ts: authorize first, then capture + requestAs.
          api.get('/forward-probe/usage-like/:id', async (req) => {
            if (!(await host.authorizeSession(req, 'read', req.params.id))) {
              throw new PierError('forbidden', 'denied', 403);
            }
            const subject = host.captureSubject(req);
            if (!subject) throw new PierError('forbidden', 'no subject', 403);
            return host.requestAs(subject, {
              origin: 'human',
              method: 'GET',
              url: '/api/sessions/' + encodeURIComponent(req.params.id),
            });
          });
          // Mirrors plugins/matters resolve.ts: capture then automation requestAs.
          api.get('/forward-probe/matters-like/:id', async (req) => {
            const subject = host.captureSubject(req);
            if (!subject) throw new PierError('forbidden', 'no subject', 403);
            return host.requestAs(subject, {
              origin: 'automation',
              method: 'GET',
              url: '/api/sessions/' + encodeURIComponent(req.params.id),
            });
          });
        },
        { allowUserPrincipals: true },
      );
    },
  };

  const hub = await createPierHub({
    stateDir,
    name: 'ForwardHub',
    bindings: [{ adapter: fixtureAdapter(cwd), source: cwd }],
    plugins: [probePlugin],
    policy,
  });
  t.after(() => hub.close());
  t.after(() => rm(root, { recursive: true, force: true }));
  await hub.app.ready();

  const sessionId = await waitForCatalogSession(hub);
  const aliceHeaders = { authorization: 'Bearer alice-token' };

  // 1. Routed external request through the usage-shaped chain must reach 200 and both the
  //    external and internal ACL webhook calls must carry the allowlisted headers.
  aclCalls.length = 0;
  const usageRes = await hub.app.inject({
    method: 'GET',
    url: `/api/forward-probe/usage-like/${encodeURIComponent(sessionId)}`,
    headers: {
      ...aliceHeaders,
      'x-routing-env': 'lane-a',
      'x-trace-id': 'trace-123',
      'x-unlisted': 'must-not-leak',
      cookie: 'sid=super-secret',
      // Forged internal headers must never be captured or override the real scoped headers.
      'x-pier-internal-secret': 'forged-secret',
      'x-pier-internal-principal': 'forged-nonce',
    },
  });
  assert.equal(usageRes.statusCode, 200, `usage-like expected 200 but got ${usageRes.statusCode}`);
  assert.ok(aclCalls.length >= 2, 'expected external + internal ACL calls');
  for (const call of aclCalls) {
    assert.equal(call.headers['x-routing-env'], 'lane-a');
    assert.equal(call.headers['x-trace-id'], 'trace-123');
    assert.equal(call.headers['x-unlisted'], undefined);
    assert.equal(call.headers['cookie'], undefined);
    assert.equal(call.headers['authorization'], undefined);
    assert.equal(call.headers['x-pier-internal-secret'], undefined);
    assert.equal(call.headers['x-pier-internal-principal'], undefined);
  }

  // 2. The matters-shaped automation chain replays the same headers and succeeds.
  aclCalls.length = 0;
  const mattersRes = await hub.app.inject({
    method: 'GET',
    url: `/api/forward-probe/matters-like/${encodeURIComponent(sessionId)}`,
    headers: { ...aliceHeaders, 'x-routing-env': 'lane-a', 'x-trace-id': 'trace-456' },
  });
  assert.equal(
    mattersRes.statusCode,
    200,
    `matters-like expected 200 but got ${mattersRes.statusCode}: ${mattersRes.body}`,
  );
  assert.ok(aclCalls.some((call) => call.headers['x-routing-env'] === 'lane-a'));
  assert.ok(aclCalls.every((call) => call.headers['x-trace-id'] === 'trace-456'));

  // 3. Without the routing header the internal sub-request fails the lane ACL closed (403),
  //    and the internal ACL call must not contain any forwarded routing header.
  aclCalls.length = 0;
  const noLaneRes = await hub.app.inject({
    method: 'GET',
    url: `/api/forward-probe/matters-like/${encodeURIComponent(sessionId)}`,
    headers: { ...aliceHeaders, 'x-trace-id': 'trace-no-lane' },
  });
  assert.equal(noLaneRes.statusCode, 403);
  assert.ok(aclCalls.length >= 1);
  for (const call of aclCalls) {
    // Lane is absent so the lane ACL fails closed; the other allowlisted header still travels.
    assert.equal(call.headers['x-routing-env'], undefined);
    assert.equal(call.headers['x-trace-id'], 'trace-no-lane');
  }

  // 4. A direct host.requestAs with a subject that was never captured carries no caller headers.
  assert.ok(hostRef);
  await assert.rejects(
    hostRef!.requestAs(
      { id: 'alice', role: 'user' },
      {
        origin: 'automation',
        method: 'GET',
        url: `/api/sessions/${encodeURIComponent(sessionId)}`,
      },
    ),
    (err: unknown) => err instanceof PierError && err.status === 403,
  );
});

test('custom HubAuthPolicy with mixed-case webhookForwardHeaders forwards accurately through host.requestAs', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-custom-policy-forward-'));
  const stateDir = join(root, 'hub');
  const cwd = join(root, 'work');
  const seenInternalHeaders: Array<Record<string, unknown>> = [];

  const customPolicy: HubAuthPolicy = {
    webhookForwardHeaders: [' X-Custom-Lane ', 'Authorization', 'X-Pier-Internal-Secret'],
    resolvePrincipal(req) {
      return req.headers.authorization === 'Bearer bob-token'
        ? { id: 'bob', role: 'user' }
        : undefined;
    },
    authorizeSession(_principal, _action, context) {
      const headers = context.request?.headers ?? {};
      seenInternalHeaders.push({ ...headers });
      return headers['x-custom-lane'] === 'canary-b';
    },
  };

  const probePlugin: PierPlugin = {
    protocolVersion: pluginProtocolVersion,
    id: 'custom-forward-probe',
    name: 'Custom Forward Header Probe',
    server(host) {
      host.registerRoutes(
        (rawApi) => {
          const api = rawApi as ProbeApi;
          api.get('/custom-forward-probe/:id', async (req) => {
            const subject = host.captureSubject(req);
            if (!subject) throw new PierError('forbidden', 'no subject', 403);
            return host.requestAs(subject, {
              origin: 'automation',
              method: 'GET',
              url: '/api/sessions/' + encodeURIComponent(req.params.id),
            });
          });
        },
        { allowUserPrincipals: true },
      );
    },
  };

  const hub = await createPierHub({
    stateDir,
    name: 'CustomForwardHub',
    bindings: [{ adapter: fixtureAdapter(cwd), source: cwd }],
    plugins: [probePlugin],
    policy: customPolicy,
  });
  t.after(() => hub.close());
  t.after(() => rm(root, { recursive: true, force: true }));
  await hub.app.ready();

  const sessionId = await waitForCatalogSession(hub);
  const res = await hub.app.inject({
    method: 'GET',
    url: `/api/custom-forward-probe/${encodeURIComponent(sessionId)}`,
    headers: {
      authorization: 'Bearer bob-token',
      'x-custom-lane': 'canary-b',
      'x-unlisted': 'must-not-forward',
      'x-pier-internal-secret': 'forged-secret',
    },
  });
  assert.equal(res.statusCode, 200, `expected 200 but got ${res.statusCode}: ${res.body}`);
  assert.equal(seenInternalHeaders.length, 1);
  assert.equal(seenInternalHeaders[0]['x-custom-lane'], 'canary-b');
  assert.equal(seenInternalHeaders[0]['x-unlisted'], undefined);
  assert.notEqual(seenInternalHeaders[0]['authorization'], 'Bearer bob-token');
  assert.notEqual(seenInternalHeaders[0]['x-pier-internal-secret'], 'forged-secret');

  seenInternalHeaders.length = 0;
  const denied = await hub.app.inject({
    method: 'GET',
    url: `/api/custom-forward-probe/${encodeURIComponent(sessionId)}`,
    headers: { authorization: 'Bearer bob-token' },
  });
  assert.equal(denied.statusCode, 403);
  assert.equal(seenInternalHeaders.length, 1);
  assert.equal(seenInternalHeaders[0]['x-custom-lane'], undefined);
});
