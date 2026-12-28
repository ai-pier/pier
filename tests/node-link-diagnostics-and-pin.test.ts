import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, unlink } from 'node:fs/promises';
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { PierService } from '../packages/core/src/service.ts';
import {
  classifyDeviceConnectionError,
  deviceConnectionErrorFromHttpStatus,
} from '../apps/daemon/src/device-connection-error.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DeviceNode } from '../apps/daemon/src/device-node.ts';
import { pinnedAgent } from '../apps/daemon/src/device-tls.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ensureLanCertificate } from '../apps/daemon/src/lan-tls-cert.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SessionDirectory } from '../apps/daemon/src/session-directory.ts';
import { createPostgresHubStorage } from '../packages/hub/src/index.ts';

test('classifyDeviceConnectionError maps all structured error codes and redacts secrets', () => {
  const pinErr = classifyDeviceConnectionError(
    Object.assign(new Error('Hub certificate pin mismatch'), { code: 'hub_pin_mismatch' }),
    'https://10.0.0.1:4477',
    '2026-12-28T00:00:00.000Z',
  );
  assert.equal(pinErr.code, 'hub_pin_mismatch');
  assert.match(pinErr.message, /证书指纹已变更/);
  assert.match(pinErr.hint ?? '', /pier pair-code --command/);

  const tlsErr = classifyDeviceConnectionError(
    Object.assign(new Error('self signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }),
    'https://10.0.0.1:4477',
  );
  assert.equal(tlsErr.code, 'hub_tls_untrusted');
  assert.match(tlsErr.hint ?? '', /--pin/);

  const missingCert = classifyDeviceConnectionError(
    Object.assign(new Error('Missing peer certificate'), { code: 'hub_missing_cert' }),
  );
  assert.equal(missingCert.code, 'hub_tls_untrusted');

  const timeoutErr = classifyDeviceConnectionError(
    new Error('Opening handshake has timed out'),
    'https://hub.example.com',
  );
  assert.equal(timeoutErr.code, 'hub_timeout');

  const dnsErr = classifyDeviceConnectionError(
    Object.assign(new Error('getaddrinfo ENOTFOUND hub.local'), { code: 'ENOTFOUND' }),
  );
  assert.equal(dnsErr.code, 'hub_dns_failed');

  const unreachableErr = classifyDeviceConnectionError(
    Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9999'), { code: 'ECONNREFUSED' }),
  );
  assert.equal(unreachableErr.code, 'hub_unreachable');

  const revoked = deviceConnectionErrorFromHttpStatus(401, 'https://hub.example.com');
  assert.equal(revoked.code, 'hub_revoked');
  assert.equal(revoked.httpStatus, 401);

  const serverErr = deviceConnectionErrorFromHttpStatus(502, 'https://hub.example.com');
  assert.equal(serverErr.code, 'hub_connect_failed');
  assert.equal(serverErr.httpStatus, 502);

  const secretLeak = classifyDeviceConnectionError(
    new Error('Failed with Authorization: Bearer super-secret-token-123 and token=abc456'),
  );
  assert.equal(secretLeak.code, 'hub_connect_failed');
  assert.doesNotMatch(secretLeak.message, /super-secret-token-123/);
  assert.doesNotMatch(secretLeak.message, /abc456/);
  assert.match(secretLeak.message, /\[REDACTED\]/);
});

test('pinnedAgent emits structured hub_pin_mismatch error on SPKI mismatch', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-pin-agent-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const cert = await ensureLanCertificate(dir, '127.0.0.1');
  const server = createHttpsServer({ cert: cert.chainPem, key: cert.keyPem }, (_req, res) => {
    res.writeHead(200);
    res.end('ok');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');

  const wrongPin = Buffer.alloc(32, 7).toString('base64url');
  const agent = pinnedAgent(wrongPin);
  t.after(() => agent.destroy());

  const err = await new Promise<Error & { code?: string }>((resolve, reject) => {
    const req = httpsRequest({ host: '127.0.0.1', port: addr.port, path: '/', agent }, () =>
      reject(new Error('Expected pin mismatch error')),
    );
    req.on('error', (error) => resolve(error as Error & { code?: string }));
    req.end();
  });
  assert.equal(err.code, 'hub_pin_mismatch');
});

test('DeviceNode captures connection errors, throttles duplicate logs, clears on open, and surfaces via APIs', async (t) => {
  const hubDir = await mkdtemp(join(tmpdir(), 'pier-hub-err-'));
  const nodeDir = await mkdtemp(join(tmpdir(), 'pier-node-err-'));
  t.after(() => rm(hubDir, { recursive: true, force: true }));
  t.after(() => rm(nodeDir, { recursive: true, force: true }));

  // Real Hub server so we can test 401 rejection (unregistered/wrong token) and then enroll + reconnect.
  const hubStore = new DevicesStore(hubDir, 'hub-box');
  const hubJournal = new SendJournal(hubDir);
  const hubService = new PierService([], () => true);
  const realHub = new DeviceHub(hubStore);
  const hubApp = buildServer({ service: hubService, journal: hubJournal, hub: realHub });
  const hubOrigin = await hubApp.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await hubApp.close();
    hubJournal.close();
    hubStore.close();
  });

  const store = new DevicesStore(nodeDir, 'node-box');
  const journal = new SendJournal(nodeDir);
  const events = new EventStore(nodeDir);
  const service = new PierService([], () => true);
  const shutdown = new AbortController();
  const directory = new SessionDirectory(events, service, shutdown.signal);
  t.after(() => {
    shutdown.abort();
    events.close();
    journal.close();
    store.close();
  });

  const logs: Array<{ level: string; msg: string; fields?: Record<string, unknown> }> = [];
  store.join({ id: hubStore.id, origin: hubOrigin, token: 'wrong-token-401' });

  const node = new DeviceNode(store, service, journal, undefined, {
    log: (level, msg, fields) => logs.push({ level, msg, fields }),
  });
  node.bindEvents(events, directory);
  t.after(() => node.close());

  const nodeHub = new DeviceHub(store);
  const app = buildServer({
    service,
    journal,
    events,
    hub: nodeHub,
    node,
  });
  await app.ready();
  t.after(() => app.close());

  await node.start();
  for (let i = 0; i < 40 && !node.lastConnectionError(); i += 1) {
    await delay(50);
  }
  const err = node.lastConnectionError();
  assert.ok(err, 'expected lastConnectionError to be recorded');
  assert.equal(err.code, 'hub_revoked');
  assert.equal(err.httpStatus, 401);
  assert.equal(node.status(), 'revoked');
  const connectLogs = logs.filter((entry) => entry.msg === 'pier.node.connect_failed');
  assert.equal(connectLogs.length, 1);
  assert.equal(connectLogs[0]?.fields?.code, 'hub_revoked');

  // Verify HTTP APIs (/api/devices, /api/daemon/status, /api/system/diagnostics/bundle) surface lastError.
  const headers = { authorization: `Bearer ${journal.token}` };

  const devRes = await app.inject({ method: 'GET', url: '/api/devices', headers });
  assert.equal(devRes.statusCode, 200);
  const devBody = devRes.json() as { hub?: { lastError?: { code: string; httpStatus?: number } } };
  assert.equal(devBody.hub?.lastError?.code, 'hub_revoked');
  assert.equal(devBody.hub?.lastError?.httpStatus, 401);

  const statusRes = await app.inject({ method: 'GET', url: '/api/daemon/status', headers });
  assert.equal(statusRes.statusCode, 200);
  const statusBody = statusRes.json() as { hub?: { lastError?: { code: string } } };
  assert.equal(statusBody.hub?.lastError?.code, 'hub_revoked');

  const diagRes = await app.inject({
    method: 'POST',
    url: '/api/system/diagnostics/bundle',
    headers: { ...headers, 'content-type': 'application/json' },
    payload: {},
  });
  assert.equal(diagRes.statusCode, 200);
  const diagBody = diagRes.json() as {
    bundle: { environment: { hubLastError?: { code: string } } };
    markdown: string;
  };
  assert.equal(diagBody.bundle.environment.hubLastError?.code, 'hub_revoked');
  assert.match(diagBody.markdown, /中心连接异常/);

  // Enroll valid token on real Hub and reconnect -> lastConnectionError clears and status becomes connected.
  hubStore.enroll(store.id, 'node-box', 'valid-token-200');
  store.join({ id: hubStore.id, origin: hubOrigin, token: 'valid-token-200' });
  await node.reconnect();
  for (let i = 0; i < 60 && node.status() !== 'connected'; i += 1) {
    await delay(50);
  }
  assert.equal(node.status(), 'connected');
  assert.equal(node.lastConnectionError(), undefined);
});

test('ensureLanCertificate reuses valid tls.key when tls.crt is deleted or bindHost changes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-lan-key-reuse-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const first = await ensureLanCertificate(dir, '192.168.1.10');
  assert.equal(first.regenerated, true);

  // Case 1: tls.crt deleted -> re-signing must keep identical SPKI pin.
  await unlink(first.certPath);
  const afterDelete = await ensureLanCertificate(dir, '192.168.1.10');
  assert.equal(afterDelete.regenerated, true);
  assert.equal(afterDelete.pin, first.pin);
  assert.equal(afterDelete.keyPem, first.keyPem);

  // Case 2: LAN IP changes -> re-signing must still reuse tls.key and keep identical SPKI pin.
  const afterIpChange = await ensureLanCertificate(dir, '192.168.1.25');
  assert.equal(afterIpChange.regenerated, true);
  assert.equal(afterIpChange.pin, first.pin);
  assert.equal(afterIpChange.keyPem, first.keyPem);
});

test('SQLite and Postgres symmetrically persist last_verified_pin and compute pinOutdated', async (t) => {
  // 1. SQLite store + /api/devices pinOutdated
  const sqliteDir = await mkdtemp(join(tmpdir(), 'pier-sqlite-pin-'));
  t.after(() => rm(sqliteDir, { recursive: true, force: true }));

  const sqliteStore = new DevicesStore(sqliteDir, 'hub-sqlite');
  const journal = new SendJournal(sqliteDir);
  t.after(() => {
    journal.close();
    sqliteStore.close();
  });

  const devOutdated = randomUUID();
  const devCurrent = randomUUID();
  const devLegacy = randomUUID();
  sqliteStore.enroll(devOutdated, 'Outdated Box', 'tok-1');
  sqliteStore.enroll(devCurrent, 'Current Box', 'tok-2');
  sqliteStore.enroll(devLegacy, 'Legacy Box', 'tok-3');

  const oldPin = Buffer.alloc(32, 1).toString('base64url');
  const newPin = Buffer.alloc(32, 2).toString('base64url');
  sqliteStore.setLastVerifiedPin(devOutdated, oldPin);
  sqliteStore.setLastVerifiedPin(devCurrent, newPin);

  assert.equal(sqliteStore.get(devOutdated)?.lastVerifiedPin, oldPin);
  assert.equal(sqliteStore.get(devCurrent)?.lastVerifiedPin, newPin);
  assert.equal(sqliteStore.get(devLegacy)?.lastVerifiedPin, undefined);

  const hub = new DeviceHub(sqliteStore, newPin);
  const app = buildServer({
    service: new PierService([], () => true),
    journal,
    hub,
  });
  t.after(() => app.close());

  const res = await app.inject({
    method: 'GET',
    url: '/api/devices',
    headers: { authorization: `Bearer ${journal.token}` },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json() as {
    devices: Array<{ id: string; pinOutdated?: boolean }>;
  };
  const byId = new Map(body.devices.map((d) => [d.id, d]));
  assert.equal(byId.get(devOutdated)?.pinOutdated, true);
  assert.equal(byId.get(devCurrent)?.pinOutdated, undefined);
  assert.equal(byId.get(devLegacy)?.pinOutdated, undefined);

  // 2. Postgres (PGlite) store symmetry
  const pgDir = await mkdtemp(join(tmpdir(), 'pier-pg-pin-'));
  t.after(() => rm(pgDir, { recursive: true, force: true }));
  await mkdir(pgDir, { recursive: true });

  const db = new PGlite();
  await db.waitReady;
  const pgServer = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0, maxConnections: 8 });
  await pgServer.start();
  const [host, portRaw] = pgServer.getServerConn().split(':');
  const pgStorage = createPostgresHubStorage({
    stateDir: pgDir,
    connectionString: `postgres://postgres@${host}:${Number(portRaw)}/postgres`,
  });
  await pgStorage.init();
  t.after(async () => {
    await pgStorage.close();
    await pgServer.stop();
    await db.close();
  });

  const pgDev = randomUUID();
  await pgStorage.devices.enroll(pgDev, 'PG Box', 'tok-pg');
  await pgStorage.devices.setLastVerifiedPin?.(pgDev, oldPin);
  const fetched = await pgStorage.devices.get(pgDev);
  assert.equal(fetched?.lastVerifiedPin, oldPin);
  const listed = await pgStorage.devices.list();
  assert.equal(listed.find((d) => d.id === pgDev)?.lastVerifiedPin, oldPin);
});
