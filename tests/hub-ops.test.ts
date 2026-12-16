import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PierService } from '../packages/core/src/service.ts';
import { configuration } from '../apps/daemon/src/config.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import {
  createWebhookHubPolicy,
  isForbiddenWebhookForwardHeader,
  normalizeWebhookForwardHeaders,
} from '../apps/daemon/src/hub-webhook-policy.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { loadServerPlugins } from '../apps/daemon/src/plugins.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createPierHub } from '../packages/hub/src/index.ts';

test('normalizeWebhookForwardHeaders enforces case-insensitive allowlist and blocks sensitive headers', () => {
  assert.deepEqual(normalizeWebhookForwardHeaders(undefined), []);
  assert.deepEqual(normalizeWebhookForwardHeaders([]), []);

  const sanitized = normalizeWebhookForwardHeaders([
    ' X-Lane ',
    'X-Trace-Id',
    'x-lane',
    'Traceparent',
    'Authorization',
    'authorization',
    'Proxy-Authorization',
    'Cookie',
    'Host',
    'Content-Length',
    'Content-Type',
    'Transfer-Encoding',
    'Connection',
    'X-Forwarded-For',
    'x-forwarded-user',
    'X-Pier-Signature',
    'x-pier-webhook-signature',
    'x-pier-internal-secret',
    'bad header name',
    '',
  ]);
  assert.deepEqual(sanitized, ['x-lane', 'x-trace-id', 'traceparent']);

  for (const blocked of [
    'authorization',
    'AUTHORIZATION',
    'cookie',
    'host',
    'content-length',
    'transfer-encoding',
    'connection',
    'x-forwarded-for',
    'x-forwarded-proto',
    'x-pier-signature',
    'X-PIER-ADMIN',
  ]) {
    assert.equal(isForbiddenWebhookForwardHeader(blocked), true, `expected ${blocked} blocked`);
  }
  assert.equal(isForbiddenWebhookForwardHeader('x-lane'), false);
  assert.equal(isForbiddenWebhookForwardHeader('x-trace-id'), false);
});

test('healthz and readyz probes reflect liveness, shutdown draining, and storage readiness', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-healthz-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  const journal = new SendJournal(stateDir);
  const devices = new DevicesStore(stateDir);
  const hub = new DeviceHub(devices);
  const service = new PierService([], () => true);
  let draining = false;

  const app = buildServer({
    service,
    journal,
    hub,
    version: '0.9.9-test',
    isShuttingDown: () => draining,
  });
  t.after(() => app.close());

  const healthRes = await app.inject({ method: 'GET', url: '/healthz' });
  assert.equal(healthRes.statusCode, 200);
  assert.deepEqual(healthRes.json(), {
    ok: true,
    status: 'alive',
    version: '0.9.9-test',
  });

  const readyRes = await app.inject({ method: 'GET', url: '/readyz' });
  assert.equal(readyRes.statusCode, 200);
  assert.deepEqual(readyRes.json(), { ok: true, status: 'ready' });

  // Draining immediately flips /readyz to 503 while /healthz stays 200.
  draining = true;
  const drainingReady = await app.inject({ method: 'GET', url: '/readyz' });
  assert.equal(drainingReady.statusCode, 503);
  assert.deepEqual(drainingReady.json(), { ok: false, status: 'shutting_down' });
  assert.equal((await app.inject({ method: 'GET', url: '/healthz' })).statusCode, 200);

  // Storage unavailability flips /readyz to 503 not_ready.
  draining = false;
  devices.close();
  const brokenReady = await app.inject({ method: 'GET', url: '/readyz' });
  assert.equal(brokenReady.statusCode, 503);
  assert.deepEqual(brokenReady.json(), { ok: false, status: 'not_ready' });
});

test('webhook header forwarding is off by default and strictly filters allowlisted headers across auth, enroll, and session ACL', async (t) => {
  const webhookSecret = 'test-webhook-hmac-secret';
  const calls: Array<{
    path: string;
    headers: Record<string, string | string[] | undefined>;
    body: Record<string, unknown>;
    rawBody: string;
  }> = [];

  const mockWebhook = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const body = JSON.parse(rawBody) as Record<string, unknown>;
      const path = (req.url ?? '/').split('?', 1)[0];
      calls.push({ path, headers: { ...req.headers }, body, rawBody });
      res.setHeader('Content-Type', 'application/json');
      if (path === '/auth') {
        res.end(JSON.stringify({ principal: { id: 'alice', role: 'user' } }));
        return;
      }
      if (path === '/enroll') {
        res.end(JSON.stringify({ ownerId: 'alice', name: 'devbox-a' }));
        return;
      }
      if (path === '/acl') {
        res.end(JSON.stringify({ allowed: false }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  mockWebhook.listen(0, '127.0.0.1');
  await once(mockWebhook, 'listening');
  t.after(() => new Promise<void>((resolve) => mockWebhook.close(() => resolve())));
  const addr = mockWebhook.address();
  assert.ok(addr && typeof addr !== 'string');
  const webhookBase = `http://127.0.0.1:${addr.port}`;

  // Case 1: Default (no webhookForwardHeaders) forwards NO custom headers.
  const stateDefault = await mkdtemp(join(tmpdir(), 'pier-wh-default-'));
  t.after(() => rm(stateDefault, { recursive: true, force: true }));
  const hubDefault = await createPierHub({
    stateDir: stateDefault,
    policy: createWebhookHubPolicy({
      authResolveUrl: `${webhookBase}/auth`,
      enrollAuthUrl: `${webhookBase}/enroll`,
      sessionAclUrl: `${webhookBase}/acl`,
      webhookSecret,
    }),
  });
  t.after(() => hubDefault.close());

  const resDefault = await hubDefault.app.inject({
    method: 'GET',
    url: '/api/devices',
    headers: {
      authorization: 'Bearer user-session-token',
      'x-lane': 'canary-1',
      'x-trace-id': 'trace-default',
    },
  });
  assert.equal(resDefault.statusCode, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers['x-lane'], undefined);
  assert.equal(calls[0].headers['x-trace-id'], undefined);

  // Case 2: Allowlist configured (including misconfigured forbidden headers that must be stripped).
  calls.length = 0;
  const stateAllow = await mkdtemp(join(tmpdir(), 'pier-wh-allow-'));
  t.after(() => rm(stateAllow, { recursive: true, force: true }));
  const hubAllow = await createPierHub({
    stateDir: stateAllow,
    policy: createWebhookHubPolicy({
      authResolveUrl: `${webhookBase}/auth`,
      enrollAuthUrl: `${webhookBase}/enroll`,
      sessionAclUrl: `${webhookBase}/acl`,
      webhookSecret,
      webhookForwardHeaders: [
        'X-Lane',
        'x-trace-id',
        'authorization',
        'Cookie',
        'Host',
        'Content-Length',
        'Transfer-Encoding',
        'Connection',
        'X-Forwarded-For',
        'X-Pier-Signature',
        'x-pier-webhook-signature',
      ],
    }),
  });
  t.after(() => hubAllow.close());

  const inboundHeaders = {
    authorization: 'Bearer alice-secret-token',
    cookie: 'sid=super-secret-cookie',
    'x-lane': 'canary-v2',
    'x-trace-id': 'trace-98765',
    'x-forwarded-for': '203.0.113.10',
    'x-pier-signature': 'forged-sig',
    'x-pier-webhook-signature': 'sha256=forged',
    'x-unlisted': 'should-not-forward',
  };

  // Trigger authResolveUrl + sessionAclUrl via session read for a non-owned session.
  const aclRes = await hubAllow.app.inject({
    method: 'GET',
    url: '/api/sessions/device.11111111-1111-1111-1111-111111111111.codex.aaaaaaaaaaaaaaaaaaaaaaaa.sess1',
    headers: inboundHeaders,
  });
  assert.equal(aclRes.statusCode, 403);

  // Trigger enrollAuthUrl via POST /api/device-enroll.
  const enrollRes = await hubAllow.app.inject({
    method: 'POST',
    url: '/api/device-enroll',
    headers: { ...inboundHeaders, 'content-type': 'application/json' },
    payload: {
      deviceId: '22222222-2222-2222-2222-222222222222',
      name: 'laptop',
      token: 'd'.repeat(43),
    },
  });
  assert.equal(enrollRes.statusCode, 200);

  const authCall = calls.find((c) => c.path === '/auth');
  const aclCall = calls.find((c) => c.path === '/acl');
  const enrollCall = calls.find((c) => c.path === '/enroll');
  assert.ok(authCall, 'expected /auth webhook call');
  assert.ok(aclCall, 'expected /acl webhook call');
  assert.ok(enrollCall, 'expected /enroll webhook call');

  for (const call of [authCall, aclCall, enrollCall]) {
    assert.equal(call.headers['x-lane'], 'canary-v2', `${call.path} should receive x-lane`);
    assert.equal(
      call.headers['x-trace-id'],
      'trace-98765',
      `${call.path} should receive x-trace-id`,
    );
    assert.equal(call.headers['authorization'], undefined, `${call.path} must block authorization`);
    assert.equal(call.headers['cookie'], undefined, `${call.path} must block cookie`);
    assert.equal(
      call.headers['x-forwarded-for'],
      undefined,
      `${call.path} must block x-forwarded-for`,
    );
    assert.equal(
      call.headers['x-pier-signature'],
      undefined,
      `${call.path} must block x-pier-signature`,
    );
    assert.equal(call.headers['x-unlisted'], undefined, `${call.path} must not forward unlisted`);
    // Genuine HMAC signature must be intact and never overwritten by caller's forged header.
    const expectedSig =
      'sha256=' + createHmac('sha256', webhookSecret).update(call.rawBody).digest('hex');
    assert.equal(call.headers['x-pier-webhook-signature'], expectedSig);
  }
  assert.equal('request' in aclCall.body, false, '/acl JSON body must not leak FastifyRequest');
});

test('PIER_PLUGINS config loads PierPlugin v1 from env and SQLite stores checkpoint WAL on close', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-ops-plugins-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const cfg = configuration({
    PIER_STATE_DIR: dir,
    PIER_PLUGINS: 'matters, /opt/custom-plugin.mjs',
    PIER_WEBHOOK_FORWARD_HEADERS: 'X-Lane, X-Trace-Id',
  });
  assert.deepEqual(cfg.plugins, ['matters', '/opt/custom-plugin.mjs']);
  assert.deepEqual(cfg.webhooks.webhookForwardHeaders, ['X-Lane', 'X-Trace-Id']);

  // Default 0 plugins when PIER_PLUGINS is empty.
  const none = await loadServerPlugins(dir, {});
  assert.deepEqual(none, []);

  // Load a valid PierPlugin v1 purely via PIER_PLUGINS env var (no plugins.json needed).
  const pluginFile = join(dir, 'sample-plugin.mjs');
  await writeFile(
    pluginFile,
    `export default {
      protocolVersion: 1,
      id: 'sample-ops',
      name: 'Sample Ops Plugin',
      version: '1.0.0',
    };\n`,
  );
  const loaded = await loadServerPlugins(dir, { PIER_PLUGINS: pluginFile });
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].id, 'sample-ops');

  // Verify SQLite WAL checkpoint & idempotent close on DevicesStore, SendJournal, EventStore.
  const devices = new DevicesStore(dir);
  const journal = new SendJournal(dir);
  const events = new EventStore(dir);
  assert.equal(devices.ping(), true);
  assert.equal(journal.ping(), true);
  assert.equal(events.ping(), true);

  devices.issueInvitation('alice');
  devices.close();
  devices.close(); // idempotent
  journal.close();
  journal.close();
  events.close();
  events.close();

  assert.equal(devices.ping(), false);
  assert.equal(journal.ping(), false);
  assert.equal(events.ping(), false);

  // After TRUNCATE checkpoint + close, WAL files are removed or truncated to 0 bytes.
  for (const name of ['devices.sqlite-wal', 'journal.sqlite-wal', 'events.sqlite-wal']) {
    const walStat = await stat(join(dir, name)).catch(() => null);
    if (walStat) assert.equal(walStat.size, 0, `${name} should be truncated after close`);
  }
});
