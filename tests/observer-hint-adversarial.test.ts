import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import {
  PierError,
  type Adapter,
  type CatalogScan,
  type NativeSession,
  type Session,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { createPostgresHubStorage } from '../packages/hub/src/index.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { NativeObserver } from '../apps/daemon/src/observer.ts';
import { SessionDirectory } from '../apps/daemon/src/session-directory.ts';
import type { EventStorage } from '../apps/daemon/src/storage/event-types.ts';
import { asEventStorage } from '../apps/daemon/src/storage/sqlite.ts';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function silentLog() {
  return {
    debug() {},
    info() {},
    warn() {},
    error() {},
    fatal() {},
    trace() {},
    child() {
      return this;
    },
  } as unknown as ConstructorParameters<typeof NativeObserver>[2];
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  message: string,
  timeoutMs = 3_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(15);
  }
  assert.ok(await predicate(), message);
}

async function startEmbeddedPostgres() {
  const db = new PGlite();
  await db.waitReady;
  const server = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0, maxConnections: 16 });
  await server.start();
  const [host, portRaw] = server.getServerConn().split(':');
  return {
    connectionString: `postgres://postgres@${host}:${Number(portRaw)}/postgres`,
    async close() {
      await server.stop();
      await db.close();
    },
  };
}

test('P0: stale in-flight lookupSessionSummary cannot resurrect a session excluded by localCatalogScan', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-p0-stale-lookup-'));
  const store = new EventStore(dir);
  let dynamicCwd = '/allowed/repo';
  const lookupGate = deferred<void>();
  let holdFirstLookup = true;

  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [
        {
          nativeId: 'sess-move',
          title: 'Moving Session',
          cwd: dynamicCwd,
          updatedAt: '2026-12-29T00:00:01.000Z',
          activity: { state: 'idle' },
        },
      ];
    },
    async lookup(nativeId: string) {
      const capturedCwd = dynamicCwd;
      if (holdFirstLookup) {
        holdFirstLookup = false;
        await lookupGate.promise;
      }
      return {
        nativeId,
        title: 'Moving Session',
        cwd: capturedCwd,
        updatedAt: '2026-12-29T00:00:01.000Z',
        activity: { state: 'idle' },
      };
    },
    async read(nativeId: string) {
      return {
        session: {
          nativeId,
          title: 'Moving Session',
          cwd: dynamicCwd,
          updatedAt: '2026-12-29T00:00:01.000Z',
          activity: { state: 'idle' },
        },
        access: { mode: 'reply' as const },
        messages: [],
      };
    },
    async send(nativeId: string) {
      return { nativeId };
    },
  };

  const service = new PierService([{ source: '/codex-p0', adapter }], ({ cwd }) =>
    cwd.startsWith('/allowed/'),
  );
  const shutdown = new AbortController();
  const directory = new SessionDirectory(store, service, shutdown.signal);
  const id = `${service.runtimeRoots()[0]!.sourcePrefix}.sess-move`;
  t.after(async () => {
    shutdown.abort();
    await service.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  // 1. Start lookupSessionSummary while cwd is still '/allowed/repo' (suspends in adapter.lookup).
  const staleLookup = service.lookupSessionSummary(id);
  await delay(15);

  // 2. Session moves to forbidden directory and localCatalogScan excludes + forgets it.
  dynamicCwd = '/forbidden/secret';
  const { list, excludedIds } = await service.localCatalogScan('reconcile');
  assert.equal(list.sessions.length, 0);
  assert.equal(excludedIds.has(id), true);
  store.catalog(list, (sid, cwd) => service.visibleRecord(sid, cwd), service.agents, {
    mode: 'reconcile',
    request: 1,
    excludedIds,
  });

  // 3. Release stale lookup holding old '/allowed/repo' -> must return undefined and never repopulate.
  lookupGate.resolve();
  const staleResult = await staleLookup;
  assert.equal(
    staleResult,
    undefined,
    'stale concurrent lookupSessionSummary must be fenced and return undefined',
  );
  assert.equal(store.known(id), false, 'excluded session must remain unknown in observed');
  const dirList = await directory.read();
  assert.equal(
    dirList.sessions.some((s) => s.id === id),
    false,
    'directory.read() must never leak excluded session',
  );
});

test('P1-1: cold-start hintSession waits for initial full publishCatalog instead of publishing a 1-session partial catalog', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-p1-1-coldstart-'));
  const store = new EventStore(dir);
  const listGate = deferred<void>();
  let holdFirstList = true;

  const existing: NativeSession = {
    nativeId: 'existing-1',
    title: 'Existing Session',
    cwd: dir,
    updatedAt: '2026-12-29T00:00:00.000Z',
    activity: { state: 'idle' },
  };
  const created: NativeSession = {
    nativeId: 'created-1',
    title: 'Newly Created',
    cwd: dir,
    updatedAt: '2026-12-29T00:00:05.000Z',
    activity: { state: 'running' },
  };

  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      if (holdFirstList) {
        holdFirstList = false;
        await listGate.promise;
      }
      return [existing, created];
    },
    async lookup(nativeId: string) {
      if (nativeId === existing.nativeId) return existing;
      if (nativeId === created.nativeId) return created;
      throw new PierError('session_not_found', 'missing', 404);
    },
    async read(nativeId: string) {
      const s = nativeId === existing.nativeId ? existing : created;
      return { session: s, access: { mode: 'reply' as const }, messages: [] };
    },
    async send(nativeId: string) {
      return { nativeId };
    },
  };

  // ownershipEnabled is false (no ownership store) and initial list() is blocked.
  const service = new PierService([{ source: '/codex-cold', adapter }], ({ cwd }) => cwd === dir);
  const publicCreatedId = `${service.runtimeRoots()[0]!.sourcePrefix}.${created.nativeId}`;
  const observer = new NativeObserver(store, service, silentLog(), 60_000);
  t.after(async () => {
    listGate.resolve();
    await observer.close();
    await service.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  // Hint arrives on cold start before initial full reconcile completes.
  observer.hintSession(publicCreatedId);
  await delay(60);

  // Catalog must NOT have published a partial 1-session snapshot without reconciledAt.
  assert.equal(
    store.catalogAfter(0),
    undefined,
    'cold start must not publish a partial 1-session catalog before initial reconcile completes',
  );

  // Once the initial full scan completes, both existing and created sessions appear together with reconciledAt.
  listGate.resolve();
  await waitUntil(
    () => (store.catalogAfter(0)?.list.sessions.length ?? 0) === 2,
    'initial full reconcile should publish complete catalog with both sessions',
  );
  const snapshot = store.catalogAfter(0)!;
  assert.ok(snapshot.reconciledAt, 'reconciledAt must be recorded on initial full publish');
  assert.deepEqual(snapshot.list.sessions.map((s) => s.nativeId).sort(), [
    'created-1',
    'existing-1',
  ]);
});

test('P1-2 & P1-3: SQLite and PostgreSQL enforce monotonic upsertCatalogSession and recover transient lookup failures', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-p1-2-3-dual-'));
  const pgDir = join(dir, 'pg-state');
  const sqliteDir = join(dir, 'sqlite-state');
  await Promise.all([
    mkdir(pgDir, { recursive: true, mode: 0o700 }),
    mkdir(sqliteDir, { recursive: true, mode: 0o700 }),
  ]);
  const pg = await startEmbeddedPostgres();
  const pgStorage = createPostgresHubStorage({
    stateDir: pgDir,
    connectionString: pg.connectionString,
    max: 4,
  });
  const sqliteStore = new EventStore(sqliteDir);
  t.after(async () => {
    sqliteStore.close();
    await pgStorage.close().catch(() => {});
    await pg.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  await pgStorage.init();
  const sqliteEvents = asEventStorage(sqliteStore);

  const backends: Array<{ name: string; store: EventStorage }> = [
    { name: 'sqlite', store: sqliteEvents },
    { name: 'postgres', store: pgStorage.events },
  ];

  // P1-2: monotonic updatedAt guard on both SQLite and Postgres.
  for (const { name, store } of backends) {
    const newer: Session = {
      id: `codex.mono.sess-${name}`,
      nativeId: `sess-${name}`,
      agent: 'codex',
      title: 'Newer Title',
      cwd: dir,
      updatedAt: '2026-12-29T00:00:02.000Z',
      activity: { state: 'idle' },
    };
    const stale: Session = {
      ...newer,
      title: 'Stale Older Title',
      updatedAt: '2026-12-29T00:00:01.000Z',
      activity: { state: 'running' },
    };

    await store.upsertCatalogSession(newer);
    const afterNewer = await store.catalogAfter(0);
    assert.ok(afterNewer);
    const revAfterNewer = afterNewer.revision;

    // Stale older upsert must be rejected without regressing updatedAt/title or bumping revision.
    await store.upsertCatalogSession(stale);
    const afterStale = await store.catalogAfter(0);
    assert.ok(afterStale);
    const stored = afterStale.list.sessions.find((s) => s.id === newer.id);
    assert.ok(stored, `${name}: session must still exist`);
    assert.equal(
      stored.updatedAt,
      '2026-12-29T00:00:02.000Z',
      `${name}: updatedAt must not regress`,
    );
    assert.equal(stored.title, 'Newer Title', `${name}: stale title must not overwrite newer`);
    assert.equal(
      afterStale.revision,
      revAfterNewer,
      `${name}: rejected stale upsert must not bump catalog revision`,
    );
  }

  // P1-3: transient lookup failure + indexed list omission still publishes via reconcile/collectSession on both DBs.
  for (const { name, store } of backends) {
    const existing: NativeSession = {
      nativeId: `base-${name}`,
      title: 'Base',
      cwd: dir,
      updatedAt: '2026-12-29T00:00:00.000Z',
      activity: { state: 'idle' },
    };
    let created: NativeSession | undefined;
    let failLookupOnce = true;
    const scanModes: CatalogScan[] = [];

    const adapter: Adapter = {
      agent: 'codex',
      async list(_reportIssue, scan?: CatalogScan) {
        if (scan) scanModes.push(scan);
        // Indexed scan omits newly created session; reconcile includes it.
        if (scan === 'indexed') return [existing];
        return created ? [existing, created] : [existing];
      },
      async lookup(nativeId: string) {
        if (nativeId === existing.nativeId) return existing;
        if (created && nativeId === created.nativeId) {
          if (failLookupOnce) {
            failLookupOnce = false;
            throw new PierError('session_not_found', 'transient lag', 404);
          }
          return created;
        }
        throw new PierError('session_not_found', 'missing', 404);
      },
      async read(nativeId: string) {
        const s =
          nativeId === existing.nativeId
            ? existing
            : created && nativeId === created.nativeId
              ? created
              : undefined;
        if (!s) throw new PierError('session_not_found', 'missing', 404);
        return { session: s, access: { mode: 'reply' as const }, messages: [] };
      },
      async send(nativeId: string) {
        return { nativeId };
      },
    };

    const service = new PierService(
      [{ source: `/codex-p1-3-${name}`, adapter }],
      ({ cwd }) => cwd === dir,
    );
    const prefix = service.runtimeRoots()[0]!.sourcePrefix;
    const observer = new NativeObserver(store, service, silentLog(), 60_000);
    try {
      observer.start();
      await waitUntil(
        async () =>
          (await store.catalogAfter(0))?.list.sessions.some(
            (s) => s.id === `${prefix}.${existing.nativeId}`,
          ) === true,
        `${name}: initial scan should publish base session`,
      );

      created = {
        nativeId: `transient-${name}`,
        title: 'Transient New',
        cwd: dir,
        updatedAt: '2026-12-29T00:01:00.000Z',
        activity: { state: 'running' },
      };
      const newId = `${prefix}.${created.nativeId}`;
      const scansBefore = scanModes.length;
      observer.hintSession(newId);

      await waitUntil(
        async () =>
          (await store.known(newId)) &&
          (await store.catalogAfter(0))?.list.sessions.some((s) => s.id === newId) === true,
        `${name}: transient lookup failure must still publish new session as known & listed`,
      );
      assert.ok(
        scanModes.slice(scansBefore).includes('reconcile'),
        `${name}: fallback publishCatalog after created-hint lookup failure must force reconcile`,
      );
    } finally {
      await observer.close();
      await service.close();
    }
  }
});

test('P1-4: collector lock contention backs off cleanly without 0ms spinning and preserves pending hint', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-p1-4-lock-'));
  const holder = new EventStore(dir);
  const contender = new EventStore(dir);

  const created: NativeSession = {
    nativeId: 'contended-1',
    title: 'After Contention',
    cwd: dir,
    updatedAt: '2026-12-29T00:02:00.000Z',
    activity: { state: 'running' },
  };
  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [created];
    },
    async lookup(nativeId: string) {
      if (nativeId === created.nativeId) return created;
      throw new PierError('session_not_found', 'missing', 404);
    },
    async read(nativeId: string) {
      assert.equal(nativeId, created.nativeId);
      return { session: created, access: { mode: 'reply' as const }, messages: [] };
    },
    async send(nativeId: string) {
      return { nativeId };
    },
  };

  let lockAttempts = 0;
  const wrappedContender = asEventStorage(contender);
  const origWithLock = wrappedContender.withCollectorLock.bind(wrappedContender);
  const countedStore: EventStorage = {
    ...wrappedContender,
    withCollectorLock(fn) {
      lockAttempts += 1;
      return origWithLock(fn);
    },
  };

  const service = new PierService([{ source: '/codex-lock', adapter }], ({ cwd }) => cwd === dir);
  const publicId = `${service.runtimeRoots()[0]!.sourcePrefix}.${created.nativeId}`;
  const observer = new NativeObserver(countedStore, service, silentLog(), 60_000);
  t.after(async () => {
    await observer.close();
    await service.close();
    contender.close();
    holder.close();
    await rm(dir, { recursive: true, force: true });
  });

  // Hold the cross-connection SQLite collector lock for 500ms while contender hints a session.
  const holdLock = holder.withCollectorLock(async () => {
    observer.hintSession(publicId);
    await delay(500);
  });
  await holdLock;

  assert.ok(
    lockAttempts <= 10,
    `collector lock contention must back off cleanly (got ${lockAttempts} attempts in 500ms)`,
  );

  // Once the lock is released, the preserved hint must still publish the session promptly.
  await waitUntil(
    () => contender.catalogAfter(0)?.list.sessions.some((s) => s.id === publicId) === true,
    'hint must not be lost after collector lock contention ends',
    2_000,
  );
});
