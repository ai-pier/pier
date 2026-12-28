import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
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
import { createHubPublicPinResolver } from '../apps/daemon/src/hub-origin-suggest.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ensureLanCertificate } from '../apps/daemon/src/lan-tls-cert.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SessionDirectory } from '../apps/daemon/src/session-directory.ts';
import { createPostgresHubStorage } from '../packages/hub/src/index.ts';

test('classifyDeviceConnectionError maps all structured error codes and redacts secrets/query/paths', () => {
  const pinErr = classifyDeviceConnectionError(
    Object.assign(new Error('Hub certificate pin mismatch'), { code: 'hub_pin_mismatch' }),
    'https://10.0.0.1:4477?token=leaked-query',
    '2026-12-28T00:00:00.000Z',
  );
  assert.equal(pinErr.code, 'hub_pin_mismatch');
  assert.match(pinErr.message, /证书指纹已变更/);
  assert.doesNotMatch(pinErr.message, /leaked-query/);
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
    new Error(
      'Failed https://user:pw@hub.example.com/ws?token=q123 with Authorization: Bearer super-secret-token-123 at /Users/alice/secret',
    ),
  );
  assert.equal(secretLeak.code, 'hub_connect_failed');
  assert.doesNotMatch(secretLeak.message, /super-secret-token-123|q123|user:pw|alice/);
  assert.match(secretLeak.message, /<redacted>/);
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

test('DeviceNode captures connection errors, throttles logs, clears on open, enforces admin projection, and reports uplinkErrors in diagnostic bundle', async (t) => {
  const hubDir = await mkdtemp(join(tmpdir(), 'pier-hub-err-'));
  const nodeDir = await mkdtemp(join(tmpdir(), 'pier-node-err-'));
  t.after(() => rm(hubDir, { recursive: true, force: true }));
  t.after(() => rm(nodeDir, { recursive: true, force: true }));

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
    policy: {
      async resolvePrincipal(req) {
        if (req.headers.authorization === 'Bearer user-tok') return { id: 'u1', role: 'user' };
        return undefined;
      },
    },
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

  const adminHeaders = { authorization: `Bearer ${journal.token}` };
  const userHeaders = { authorization: 'Bearer user-tok' };

  // Admin sees hub.lastError across all endpoints; non-admin user does not.
  const devRes = await app.inject({ method: 'GET', url: '/api/devices', headers: adminHeaders });
  assert.equal(devRes.statusCode, 200);
  assert.equal(
    (devRes.json() as { hub?: { lastError?: { code: string } } }).hub?.lastError?.code,
    'hub_revoked',
  );

  const userDevRes = await app.inject({ method: 'GET', url: '/api/devices', headers: userHeaders });
  assert.equal(userDevRes.statusCode, 200);
  assert.equal((userDevRes.json() as { hub?: { lastError?: unknown } }).hub?.lastError, undefined);

  const statusRes = await app.inject({
    method: 'GET',
    url: '/api/daemon/status',
    headers: adminHeaders,
  });
  assert.equal(
    (statusRes.json() as { hub?: { lastError?: { code: string } } }).hub?.lastError?.code,
    'hub_revoked',
  );

  const userStatusRes = await app.inject({
    method: 'GET',
    url: '/api/daemon/status',
    headers: userHeaders,
  });
  assert.equal(
    (userStatusRes.json() as { hub?: { lastError?: unknown } }).hub?.lastError,
    undefined,
  );

  const diagRes = await app.inject({
    method: 'POST',
    url: '/api/system/diagnostics/bundle',
    headers: { ...adminHeaders, 'content-type': 'application/json' },
    payload: {},
  });
  assert.equal(diagRes.statusCode, 200);
  const diagBody = diagRes.json() as {
    bundle: { environment: { hubLastError?: { code: string } } };
    markdown: string;
  };
  assert.equal(diagBody.bundle.environment.hubLastError?.code, 'hub_revoked');
  assert.match(diagBody.markdown, /中心连接异常/);

  const userDiagRes = await app.inject({
    method: 'POST',
    url: '/api/system/diagnostics/bundle',
    headers: { ...userHeaders, 'content-type': 'application/json' },
    payload: {},
  });
  assert.equal(userDiagRes.statusCode, 200);
  assert.equal(
    (userDiagRes.json() as { bundle: { environment: { hubLastError?: unknown } } }).bundle
      .environment.hubLastError,
    undefined,
  );

  // Reconnect with valid token -> clears lastConnectionError.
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

  await unlink(first.certPath);
  const afterDelete = await ensureLanCertificate(dir, '192.168.1.10');
  assert.equal(afterDelete.regenerated, true);
  assert.equal(afterDelete.pin, first.pin);
  assert.equal(afterDelete.keyPem, first.keyPem);

  const afterIpChange = await ensureLanCertificate(dir, '192.168.1.25');
  assert.equal(afterIpChange.regenerated, true);
  assert.equal(afterIpChange.pin, first.pin);
  assert.equal(afterIpChange.keyPem, first.keyPem);
});

test('P1-1: multi-entry Hub (LAN + PublicCert + Tailscale + HTTP) records per-entry origin/pin accurately across SQLite and Postgres with zero cross-contamination', async (t) => {
  const lanOrigin = 'https://192.168.10.2:4477';
  const pubOrigin = 'https://hub.example.com';
  const tsOrigin = 'https://my-hub.tail1234.ts.net';
  const httpOrigin = 'http://127.0.0.1:4477';

  const LAN1 = Buffer.alloc(32, 11).toString('base64url');
  const LAN2 = Buffer.alloc(32, 12).toString('base64url');
  const PUB1 = Buffer.alloc(32, 21).toString('base64url');
  const PUB2 = Buffer.alloc(32, 22).toString('base64url');

  async function verifyDriver(
    label: string,
    createFresh: () => Promise<{
      store: import('../apps/daemon/src/storage/types.ts').DevicesStorage;
      journal: SendJournal;
      close(): Promise<void>;
    }>,
  ) {
    let currentLanPin = LAN1;
    let currentPubPin = PUB1;

    const makeHub = (store: import('../apps/daemon/src/storage/types.ts').DevicesStorage) =>
      new DeviceHub(
        store,
        createHubPublicPinResolver({
          publicOrigin: pubOrigin,
          staticPublicPin: currentPubPin,
          lanTls: { origin: () => lanOrigin, publicPin: () => currentLanPin },
        }),
      );

    const first = await createFresh();
    const hub = makeHub(first.store);
    const app = buildServer({
      service: new PierService([], () => true),
      journal: first.journal,
      hub,
      publicOrigin: pubOrigin,
    });
    const headers = {
      authorization: `Bearer ${first.journal.token}`,
      'content-type': 'application/json',
    };

    const devLan = randomUUID();
    const devPub = randomUUID();
    const devTs = randomUUID();
    const devHttp = randomUUID();

    // Pair LAN, Public, Tailscale via pair-code -> device-pair; HTTP via device-enroll
    for (const [devId, name, origin] of [
      [devLan, 'LAN-Node', lanOrigin],
      [devPub, 'Pub-Node', pubOrigin],
      [devTs, 'TS-Node', tsOrigin],
    ] as const) {
      const codeRes = await app.inject({
        method: 'POST',
        url: '/api/devices/pair-code',
        headers,
        payload: { origin },
      });
      assert.equal(codeRes.statusCode, 200, `${label} pair-code for ${name}`);
      const { code } = codeRes.json() as { code: string };
      const pairRes = await app.inject({
        method: 'POST',
        url: '/api/device-pair',
        headers: { 'content-type': 'application/json' },
        payload: { code, deviceId: devId, name, token: randomBytes(32).toString('base64url') },
      });
      assert.equal(pairRes.statusCode, 200, `${label} pair for ${name}`);
    }

    const enrollRes = await app.inject({
      method: 'POST',
      url: '/api/device-enroll',
      headers: { ...headers, host: '127.0.0.1:4477' },
      payload: {
        deviceId: devHttp,
        name: 'HTTP-Node',
        token: randomBytes(32).toString('base64url'),
      },
    });
    assert.equal(enrollRes.statusCode, 200, `${label} enroll HTTP`);

    // Verify exact persisted (lastVerifiedOrigin, lastVerifiedPin)
    assert.equal((await first.store.get(devLan))?.lastVerifiedOrigin, lanOrigin);
    assert.equal((await first.store.get(devLan))?.lastVerifiedPin, LAN1);
    assert.equal((await first.store.get(devPub))?.lastVerifiedOrigin, pubOrigin);
    assert.equal((await first.store.get(devPub))?.lastVerifiedPin, PUB1);
    assert.equal((await first.store.get(devTs))?.lastVerifiedOrigin, tsOrigin);
    assert.equal((await first.store.get(devTs))?.lastVerifiedPin, undefined);
    assert.equal((await first.store.get(devHttp))?.lastVerifiedOrigin, httpOrigin);
    assert.equal((await first.store.get(devHttp))?.lastVerifiedPin, undefined);

    await app.close();
    await first.close();

    // Rotate PUB1 -> PUB2 and reopen a brand-new storage instance (restart proof)
    currentPubPin = PUB2;
    const second = await createFresh();
    const hub2 = makeHub(second.store);
    const app2 = buildServer({
      service: new PierService([], () => true),
      journal: second.journal,
      hub: hub2,
      publicOrigin: pubOrigin,
    });
    const resPubRotated = await app2.inject({
      method: 'GET',
      url: '/api/devices',
      headers: { authorization: `Bearer ${second.journal.token}` },
    });
    const mapPub = new Map(
      (
        resPubRotated.json() as {
          devices: Array<{ id: string; pinOutdated?: boolean; lastVerifiedOrigin?: string }>;
        }
      ).devices.map((d) => [d.id, d]),
    );
    assert.equal(mapPub.get(devPub)?.pinOutdated, true, `${label}: Pub must be outdated`);
    assert.equal(mapPub.get(devLan)?.pinOutdated, undefined, `${label}: LAN must NOT be outdated`);
    assert.equal(mapPub.get(devTs)?.pinOutdated, undefined, `${label}: TS must NOT be outdated`);
    assert.equal(
      mapPub.get(devHttp)?.pinOutdated,
      undefined,
      `${label}: HTTP must NOT be outdated`,
    );
    assert.equal(mapPub.get(devPub)?.lastVerifiedOrigin, pubOrigin);

    // Rotate back PUB2 -> PUB1 and rotate LAN1 -> LAN2: ONLY LAN is outdated
    currentPubPin = PUB1;
    currentLanPin = LAN2;
    const hub3 = makeHub(second.store);
    const app3 = buildServer({
      service: new PierService([], () => true),
      journal: second.journal,
      hub: hub3,
      publicOrigin: pubOrigin,
    });
    const resLanRotated = await app3.inject({
      method: 'GET',
      url: '/api/devices',
      headers: { authorization: `Bearer ${second.journal.token}` },
    });
    const mapLan = new Map(
      (
        resLanRotated.json() as { devices: Array<{ id: string; pinOutdated?: boolean }> }
      ).devices.map((d) => [d.id, d]),
    );
    assert.equal(mapLan.get(devLan)?.pinOutdated, true, `${label}: LAN must be outdated`);
    assert.equal(mapLan.get(devPub)?.pinOutdated, undefined, `${label}: Pub must NOT be outdated`);
    assert.equal(mapLan.get(devTs)?.pinOutdated, undefined, `${label}: TS must NOT be outdated`);
    assert.equal(
      mapLan.get(devHttp)?.pinOutdated,
      undefined,
      `${label}: HTTP must NOT be outdated`,
    );

    await app3.close();
    await app2.close();
    await second.close();
  }

  // Run on SQLite
  const sqliteDir = await mkdtemp(join(tmpdir(), 'pier-p1-1-sqlite-'));
  t.after(() => rm(sqliteDir, { recursive: true, force: true }));
  await verifyDriver('SQLite', async () => {
    const raw = new DevicesStore(sqliteDir, 'hub-sqlite');
    const journal = new SendJournal(sqliteDir);
    const { asDevicesStorage } = await import('../apps/daemon/src/storage/sqlite.ts');
    return {
      store: asDevicesStorage(raw),
      journal,
      async close() {
        journal.close();
        raw.close();
      },
    };
  });

  // Run on Postgres (PGlite)
  const pgDir = await mkdtemp(join(tmpdir(), 'pier-p1-1-pg-'));
  t.after(() => rm(pgDir, { recursive: true, force: true }));
  await mkdir(pgDir, { recursive: true });
  const db = new PGlite();
  await db.waitReady;
  const pgServer = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0, maxConnections: 8 });
  await pgServer.start();
  const [host, portRaw] = pgServer.getServerConn().split(':');
  const connStr = `postgres://postgres@${host}:${Number(portRaw)}/postgres`;
  t.after(async () => {
    await pgServer.stop();
    await db.close();
  });

  await verifyDriver('Postgres', async () => {
    const pgStorage = createPostgresHubStorage({ stateDir: pgDir, connectionString: connStr });
    await pgStorage.init();
    const journal = new SendJournal(pgDir);
    return {
      store: pgStorage.devices,
      journal,
      async close() {
        journal.close();
        await pgStorage.close();
      },
    };
  });
});

test('P1-2: redeem writes device + endpoint atomically in one transaction (SQLite + Postgres fault injection rolls back invitation cleanly)', async (t) => {
  const origin = 'https://192.168.10.2:4477';
  const pin = Buffer.alloc(32, 33).toString('base64url');

  // 1. SQLite transaction rollback test via trigger fault injection
  const sqliteDir = await mkdtemp(join(tmpdir(), 'pier-p1-2-sqlite-'));
  t.after(() => rm(sqliteDir, { recursive: true, force: true }));
  const store = new DevicesStore(sqliteDir, 'hub-tx-sqlite');
  t.after(() => store.close());

  const code = store.issueInvitation(undefined, undefined, { origin, pin });
  const devId = randomUUID();
  const rawDb = (store as unknown as { db: import('node:sqlite').DatabaseSync }).db;
  rawDb.exec(
    `CREATE TRIGGER fail_device_insert BEFORE INSERT ON devices BEGIN SELECT RAISE(ABORT, 'injected_write_failure'); END;`,
  );
  assert.throws(() => store.redeem(code, devId, 'Tx-Node', 'tok-tx'), /injected_write_failure/);
  assert.equal(store.get(devId), undefined, 'SQLite: no partial device left after rollback');

  // Drop fault trigger -> same invitation code is still unconsumed and redeems cleanly!
  rawDb.exec('DROP TRIGGER fail_device_insert;');
  const redeemed = store.redeem(code, devId, 'Tx-Node', 'tok-tx');
  assert.equal(redeemed.hubId, store.id);
  assert.equal(store.get(devId)?.lastVerifiedOrigin, origin);
  assert.equal(store.get(devId)?.lastVerifiedPin, pin);

  // 2. Postgres transaction rollback test via trigger fault injection
  const pgDir = await mkdtemp(join(tmpdir(), 'pier-p1-2-pg-'));
  t.after(() => rm(pgDir, { recursive: true, force: true }));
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

  const pgCode = await pgStorage.devices.issueInvitation(undefined, undefined, { origin, pin });
  const pgDevId = randomUUID();
  await db.exec(`
    CREATE OR REPLACE FUNCTION fail_pier_device_insert() RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION 'injected_pg_write_failure';
    END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER fail_pier_device_insert_trg
      BEFORE INSERT ON public.pier_devices
      FOR EACH ROW EXECUTE FUNCTION fail_pier_device_insert();
  `);
  await assert.rejects(
    () => pgStorage.devices.redeem(pgCode, pgDevId, 'PG-Tx-Node', 'tok-pg-tx'),
    /injected_pg_write_failure/,
  );
  assert.equal(await pgStorage.devices.get(pgDevId), undefined, 'PG: no partial device left');

  await db.exec(`DROP TRIGGER fail_pier_device_insert_trg ON public.pier_devices;`);
  const pgRedeemed = await pgStorage.devices.redeem(pgCode, pgDevId, 'PG-Tx-Node', 'tok-pg-tx');
  assert.equal(pgRedeemed.hubId, pgStorage.devices.id);
  assert.equal((await pgStorage.devices.get(pgDevId))?.lastVerifiedOrigin, origin);
  assert.equal((await pgStorage.devices.get(pgDevId))?.lastVerifiedPin, pin);
});
