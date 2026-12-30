import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import type {
  Adapter,
  Detail,
  NativeSession,
  PierEvent,
  Session,
  SessionList,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { SessionDirectory } from '../apps/daemon/src/session-directory.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import type { DevicesStorage } from '../apps/daemon/src/storage/types.ts';
import type { EventStorage } from '../apps/daemon/src/storage/event-types.ts';
import { asDevicesStorage, asEventStorage } from '../apps/daemon/src/storage/sqlite.ts';
import { createSessionSearchCoordinator } from '../apps/daemon/src/storage/session-search-backfill.ts';
import { extractSearchableMessages } from '../apps/daemon/src/storage/session-search-text.ts';
import { SqliteSessionSearchIndex } from '../apps/daemon/src/storage/session-search-index.ts';
import { sessionSummaryHash } from '../apps/daemon/src/storage/event-logic.ts';
import { createPostgresHubStorage } from '../packages/hub/src/index.ts';

const SRC_HASH = 'a1b2c3d4e5f6a1b2c3d4e5f6';

function makeRemoteSessions(deviceId: string, idleCount: number, online: boolean): Session[] {
  const out: Session[] = [];
  for (let i = 0; i < idleCount; i += 1) {
    out.push({
      id: `codex.${SRC_HASH}.hist-${i}`,
      nativeId: `hist-${i}`,
      agent: 'codex',
      title: `Historical session ${i}`,
      cwd: `/Users/dev/project-${i % 10}`,
      updatedAt: '2026-06-01T10:00:00.000Z',
      activity: { state: 'idle' },
      device: { id: deviceId, name: 'Remote Mac', online },
    });
  }
  out.push({
    id: `codex.${SRC_HASH}.active-0`,
    nativeId: 'active-0',
    agent: 'codex',
    title: 'Active session',
    cwd: '/Users/dev/active',
    updatedAt: '2026-12-30T10:00:00.000Z',
    activity: { state: 'running', since: '2026-12-30T09:59:00.000Z' },
    device: { id: deviceId, name: 'Remote Mac', online },
  });
  return out;
}

async function runReconnectStormSuite(
  label: string,
  events: EventStorage,
  devices: DevicesStorage,
  journal: SendJournal,
): Promise<void> {
  const deviceId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const onlineSessions = makeRemoteSessions(deviceId, 624, true);
  const offlineSessions = makeRemoteSessions(deviceId, 624, false);

  await devices.enroll(deviceId, 'Remote Mac', 'test-device-token');
  await devices.snapshot(deviceId, onlineSessions, []);

  // 1. Seed initial remote catalog.
  await events.deviceCatalog(deviceId, [], onlineSessions, { directoryChanged: true });
  const beforeFlap = await events.catalogMeta?.();

  const captured: PierEvent[] = [];
  const unsubscribe = events.subscribe(({ event }: { event: PierEvent }) => captured.push(event));
  try {
    // 2. Disconnect + reconnect link flap with directoryChanged: true (non-force).
    await events.deviceCatalog(deviceId, onlineSessions, offlineSessions, {
      directoryChanged: true,
    });
    await events.deviceCatalog(deviceId, offlineSessions, onlineSessions, {
      directoryChanged: true,
    });

    const updatedEvents = captured.filter((e) => e.type === 'session.updated');
    assert.equal(
      updatedEvents.length,
      2,
      `${label}: disconnect+reconnect must only emit session.updated for the 1 active session (got ${updatedEvents.length})`,
    );
    assert.ok(
      updatedEvents.every((e) => e.sessionId === `device.${deviceId}.codex.${SRC_HASH}.active-0`),
      `${label}: 624 idle historical sessions must emit 0 session.updated events on link flap`,
    );

    const afterFlap = await events.catalogMeta?.();
    if (beforeFlap && afterFlap) {
      assert.equal(
        afterFlap.directoryRevision,
        beforeFlap.directoryRevision + 2,
        `${label}: directoryRevision must advance once per link state transition`,
      );
    }

    // 3. Explicit force (replay-gap invalidation) still emits full refresh when required.
    const countBeforeForce = captured.length;
    await events.deviceCatalog(deviceId, onlineSessions, onlineSessions, { force: true });
    const forceUpdated = captured
      .slice(countBeforeForce)
      .filter((e) => e.type === 'session.updated');
    assert.equal(
      forceUpdated.length,
      625,
      `${label}: explicit force replay-gap sync must still invalidate all sessions`,
    );

    // 4. Verify O(1) hasSessionRecord and lightweight listMeta without full devices.get().
    assert.equal(
      await devices.hasSessionRecord?.(
        deviceId,
        `codex.${SRC_HASH}.hist-500`,
        '/Users/dev/project-0',
      ),
      true,
      `${label}: hasSessionRecord must find existing remote session`,
    );
    assert.equal(
      await devices.hasSessionRecord?.(
        deviceId,
        `codex.${SRC_HASH}.nonexistent`,
        '/Users/dev/project-0',
      ),
      false,
      `${label}: hasSessionRecord must reject unknown remote session`,
    );
    const metaList = await devices.listMeta?.();
    assert.ok(metaList && metaList.length === 1, `${label}: listMeta must return device metadata`);
    assert.equal(metaList[0].sessionCount, 625, `${label}: listMeta must report sessionCount=625`);

    // 5. FederatedService.visibleRecordAsync must use hasSessionRecord (0 devices.get() calls).
    let deviceGetCalls = 0;
    const spiedDevices: DevicesStorage = new Proxy(devices, {
      get(target, prop, receiver) {
        if (prop === 'get') {
          return async (id: string) => {
            deviceGetCalls += 1;
            return target.get(id);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const hub = new DeviceHub(spiedDevices, () => undefined);
    const federated = new FederatedService([], () => true, hub, journal);
    for (let i = 0; i < 624; i += 1) {
      const ok = await federated.visibleRecordAsync(
        `device.${deviceId}.codex.${SRC_HASH}.hist-${i}`,
        `/Users/dev/project-${i % 10}`,
      );
      assert.equal(ok, true);
    }
    assert.equal(
      deviceGetCalls,
      0,
      `${label}: visibleRecordAsync over 624 remote events must make 0 devices.get() calls`,
    );
  } finally {
    unsubscribe();
  }
}

test('SQLite storage suppresses 624-session reconnect storm and uses O(1) remote visibility', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-perf-sqlite-'));
  const events = new EventStore(dir);
  const devices = new DevicesStore(dir, 'sqlite-hub');
  const journal = new SendJournal(dir);
  try {
    await runReconnectStormSuite(
      'sqlite',
      asEventStorage(events),
      asDevicesStorage(devices),
      journal,
    );
  } finally {
    events.close();
    devices.close();
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PostgreSQL (PGlite) storage symmetrically suppresses 624-session reconnect storm and uses O(1) visibility', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-perf-pg-'));
  const db = new PGlite();
  await db.waitReady;
  const server = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0, maxConnections: 16 });
  await server.start();
  const [host, portRaw] = server.getServerConn().split(':');
  const connectionString = `postgres://postgres@${host}:${portRaw}/postgres`;
  const journal = new SendJournal(dir);
  const storage = createPostgresHubStorage({
    connectionString,
    schema: 'pier_perf_reconnect_test',
    stateDir: dir,
    name: 'pg-perf-hub',
  });
  try {
    await storage.init();
    await runReconnectStormSuite('postgres', storage.events, storage.devices, journal);
  } finally {
    await storage.close();
    journal.close();
    await server.stop();
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sessionSummaryHash ignores transient device online/maintenance flags while preserving session content changes', () => {
  const base: Session = {
    id: 'remote.dev1.codex.local.s1',
    nativeId: 's1',
    agent: 'codex',
    title: 'Original title',
    cwd: '/repo',
    updatedAt: '2026-12-30T10:00:00.000Z',
    activity: { state: 'idle' },
    device: { id: 'dev1', name: 'Remote Mac', online: true },
  };
  const offline: Session = { ...base, device: { ...base.device!, online: false } };
  const maintenance: Session = {
    ...base,
    device: {
      ...base.device!,
      maintenance: {
        state: 'restarting',
        fromVersion: '1.0.0',
        targetVersion: '1.0.1',
        expectedReturnSec: 15,
        at: '2026-12-30T10:01:00.000Z',
      },
    },
  };
  const renamed: Session = { ...base, title: 'Renamed title' };

  assert.equal(sessionSummaryHash(base), sessionSummaryHash(offline));
  assert.equal(sessionSummaryHash(base), sessionSummaryHash(maintenance));
  assert.notEqual(sessionSummaryHash(base), sessionSummaryHash(renamed));
});

test('AdminCatalogCache serves pre-read hits, single-flight dedup, pre-compressed br/gzip, and zero-alloc 304', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-perf-catalog-cache-'));
  const journal = new SendJournal(dir);
  const rawEvents = new EventStore(dir);
  const baseEvents = asEventStorage(rawEvents);
  const rawDevices = new DevicesStore(dir, 'cache-hub');
  const baseDevices = asDevicesStorage(rawDevices);

  const sessions: NativeSession[] = [];
  for (let i = 0; i < 400; i += 1) {
    sessions.push({
      nativeId: `sess-${i}`,
      title: `Session ${i}`,
      cwd: `/workspace/repo-${i % 8}`,
      updatedAt: '2026-12-30T10:00:00.000Z',
      activity: { state: 'idle' },
    });
  }
  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return sessions;
    },
    async lookup(id) {
      return sessions.find((s) => s.nativeId === id) ?? sessions[0];
    },
    async read(id) {
      const session = sessions.find((s) => s.nativeId === id) ?? sessions[0];
      return { session, access: { mode: 'reply' }, messages: [] };
    },
    async send(id) {
      return { nativeId: id };
    },
  };

  let deviceListCalls = 0;
  const spiedDevices: DevicesStorage = {
    ...baseDevices,
    async list(ownerId) {
      deviceListCalls += 1;
      return baseDevices.list(ownerId);
    },
  };
  let catalogAfterCalls = 0;
  const spiedEvents: EventStorage = {
    ...baseEvents,
    async catalogAfter(revision) {
      catalogAfterCalls += 1;
      return baseEvents.catalogAfter(revision);
    },
  };

  const hub = new DeviceHub(spiedDevices, () => undefined);
  const service = new FederatedService([{ source: 'local', adapter }], () => true, hub, journal);
  await spiedEvents.catalog(await service.list(), () => true, ['codex'], {
    mode: 'reconcile',
    request: 1,
  });

  const server = buildServer({
    service,
    journal,
    events: spiedEvents,
    hub,
  });

  try {
    await server.ready();
    const authHeader = { authorization: `Bearer ${journal.token}` };

    // 1. 5 concurrent cold requests -> single-flight must invoke catalogAfter() only once.
    const coldBefore = catalogAfterCalls;
    const coldResponses = await Promise.all(
      Array.from({ length: 5 }, () =>
        server.inject({
          method: 'GET',
          url: '/api/sessions',
          headers: { ...authHeader, 'accept-encoding': 'br, gzip' },
        }),
      ),
    );
    assert.equal(
      catalogAfterCalls - coldBefore,
      1,
      '5 concurrent cold requests must coalesce into 1 directory read',
    );
    const etagHeader = coldResponses[0].headers.etag;
    assert.ok(typeof etagHeader === 'string' && etagHeader.length > 0);
    const etag: string = etagHeader;
    for (const res of coldResponses) {
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers['content-encoding'], 'br');
      assert.equal(res.headers.etag, etag);
    }

    // 2. Unchanged indexed scan updates observedAt only -> pre-read cache must stay warm.
    await spiedEvents.catalog(await service.list(), () => true, ['codex'], {
      mode: 'indexed',
      request: 2,
    });

    const readsBeforeWarm = catalogAfterCalls;
    const listBeforeWarm = deviceListCalls;
    for (let i = 0; i < 5; i += 1) {
      const warmRes = await server.inject({
        method: 'GET',
        url: '/api/sessions',
        headers: { ...authHeader, 'accept-encoding': 'br' },
      });
      assert.equal(warmRes.statusCode, 200);
      assert.equal(warmRes.headers['content-encoding'], 'br');
      assert.equal(warmRes.headers.etag, etag);
    }
    assert.equal(
      catalogAfterCalls,
      readsBeforeWarm,
      'warm GET /api/sessions must hit pre-read cache with 0 catalogAfter() calls',
    );
    assert.equal(
      deviceListCalls,
      listBeforeWarm,
      'warm GET /api/sessions must use lightweight listMeta with 0 devices.list() calls',
    );

    // 3. Conditional 304 responses must avoid directory reads and return empty body.
    for (let i = 0; i < 5; i += 1) {
      const notModRes: Awaited<ReturnType<typeof server.inject>> = await server.inject({
        method: 'GET',
        url: '/api/sessions',
        headers: { ...authHeader, 'if-none-match': etag, 'accept-encoding': 'br' },
      });
      assert.equal(notModRes.statusCode, 304);
      assert.equal(notModRes.body, '');
    }
    assert.equal(catalogAfterCalls, readsBeforeWarm);
    assert.equal(deviceListCalls, listBeforeWarm);
  } finally {
    await server.close();
    rawEvents.close();
    rawDevices.close();
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('session-search observeDetail extracts lightweight message snippets synchronously without retaining multi-MB tool bodies', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-perf-search-extract-'));
  const bigOutput = 'X'.repeat(2 * 1024 * 1024);
  const detail: Detail = {
    session: {
      id: 'codex.local.big-1',
      nativeId: 'big-1',
      agent: 'codex',
      title: 'Huge tool output session',
      cwd: dir,
      updatedAt: '2026-12-30T10:00:00.000Z',
      activity: { state: 'idle' },
    },
    access: { mode: 'reply' },
    acceptsImages: false,
    messages: [
      { id: 'u1', role: 'user', text: 'Run diagnostic build', at: '2026-12-30T09:59:00.000Z' },
      {
        id: 't1',
        role: 'tool',
        text: 'bash',
        at: '2026-12-30T09:59:10.000Z',
        presentation: {
          kind: 'tool',
          name: 'bash',
          status: 'completed',
          output: bigOutput,
        },
      },
      {
        id: 'a1',
        role: 'assistant',
        text: 'Diagnostic build succeeded cleanly.',
        at: '2026-12-30T09:59:20.000Z',
      },
    ],
  };

  const extracted = extractSearchableMessages(detail);
  assert.equal(
    extracted.length,
    2,
    'only user/assistant messages are retained for search indexing',
  );
  const retainedBytes = extracted.reduce((sum, m) => sum + m.content.length, 0);
  assert.ok(
    retainedBytes < 256,
    `extracted searchable messages must drop 2MB tool output (retained ${retainedBytes} bytes)`,
  );

  // Verify coordinator indexes extracted messages cleanly end-to-end.
  const index = new SqliteSessionSearchIndex(dir);
  const rawEvents = new EventStore(dir);
  const service = new PierService([], () => true);
  const shutdown = new AbortController();
  const directory = new SessionDirectory(asEventStorage(rawEvents), service, shutdown.signal);
  const coordinator = createSessionSearchCoordinator({
    storage: index,
    ownsStorage: false,
    events: asEventStorage(rawEvents),
    service,
    directory,
  });
  try {
    coordinator.observeDetail(detail);
    await new Promise((r) => setTimeout(r, 80));
    const result = await index.search({
      query: 'Diagnostic build',
      visibleSessionIds: new Set(['codex.local.big-1']),
      limit: 5,
    });
    assert.equal(result.hits.length, 1);
    assert.equal(result.hits[0].sessionId, 'codex.local.big-1');
  } finally {
    await coordinator.close();
    shutdown.abort();
    rawEvents.close();
    await index.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('EventStore enforces fastpath over 3500 unchanged sessions with bounded heap growth', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-perf-scale-'));
  const store = new EventStore(dir);
  try {
    const list: SessionList = {
      sessions: Array.from({ length: 3500 }, (_, i) => ({
        id: `codex.local.scale-${i}`,
        nativeId: `scale-${i}`,
        agent: 'codex',
        title: `Scale session ${i}`,
        cwd: `/workspace/project-${i % 20}`,
        updatedAt: '2026-12-30T08:00:00.000Z',
        activity: { state: 'idle' },
      })),
      issues: [],
    };
    const visible = () => true;
    store.catalog(list, visible, ['codex'], { mode: 'reconcile', request: 1 });
    const metaBefore = store.catalogMeta();
    assert.ok(metaBefore, 'catalogMeta must be populated after initial catalog');
    const revBefore = metaBefore.revision;

    const heapBefore = process.memoryUsage().heapUsed;
    for (let round = 2; round <= 6; round += 1) {
      store.catalog(list, visible, ['codex'], { mode: 'indexed', request: round });
      assert.equal(
        store.catalogMeta()?.revision,
        revBefore,
        `round ${round} unchanged 3500-session scan must not bump catalog revision`,
      );
    }
    const heapAfter = process.memoryUsage().heapUsed;
    const heapGrowthMb = (heapAfter - heapBefore) / (1024 * 1024);
    assert.ok(
      heapGrowthMb < 64,
      `5 repeated 3500-session scans must keep heap growth bounded (got ${heapGrowthMb.toFixed(1)} MB)`,
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
