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
  type Detail,
  type ExternalSessionOwnershipSnapshot,
  type NativeSession,
  type Session,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { createPostgresHubStorage } from '../packages/hub/src/index.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { NativeObserver } from '../apps/daemon/src/observer.ts';
import { SessionDirectory } from '../apps/daemon/src/session-directory.ts';
import { SqliteSessionOwnershipStore } from '../apps/daemon/src/session-ownership-store.ts';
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
  timeoutMs = 4_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(15);
  }
  assert.ok(await predicate(), message);
}

async function startDualBackends(t: test.TestContext, prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const pgDir = join(dir, 'pg');
  const sqliteDir = join(dir, 'sqlite');
  await Promise.all([
    mkdir(pgDir, { recursive: true, mode: 0o700 }),
    mkdir(sqliteDir, { recursive: true, mode: 0o700 }),
  ]);
  const db = new PGlite();
  await db.waitReady;
  const server = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0, maxConnections: 16 });
  await server.start();
  const [host, portRaw] = server.getServerConn().split(':');
  const connectionString = `postgres://postgres@${host}:${Number(portRaw)}/postgres`;
  const pgStorage = createPostgresHubStorage({ stateDir: pgDir, connectionString, max: 6 });
  const sqliteStore = new EventStore(sqliteDir);
  t.after(async () => {
    sqliteStore.close();
    await pgStorage.close().catch(() => {});
    await server.stop().catch(() => {});
    await db.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  await pgStorage.init();
  return {
    dir,
    sqliteDir,
    pgDir,
    connectionString,
    backends: [
      { name: 'sqlite', store: asEventStorage(sqliteStore) },
      { name: 'postgres', store: pgStorage.events },
    ] as Array<{ name: string; store: EventStorage }>,
  };
}

test('R2-P0: slow collectSession/readObserved cannot resurrect an excluded session after localCatalogScan clears visibilityExcluded (SQLite + PostgreSQL)', async (t) => {
  const { backends } = await startDualBackends(t, 'pier-r2-p0-');

  for (const { name, store } of backends) {
    let dynamicCwd = '/ok/repo';
    const readStarted = deferred<void>();
    const readGate = deferred<void>();
    let holdFirstRead = true;

    const adapter: Adapter = {
      agent: 'codex',
      async list() {
        return [
          {
            nativeId: `slow-${name}`,
            title: 'Slow Session',
            cwd: dynamicCwd,
            updatedAt: '2026-12-29T00:00:01.000Z',
            activity: { state: 'idle' },
          },
        ];
      },
      async lookup(nativeId: string) {
        return {
          nativeId,
          title: 'Slow Session',
          cwd: dynamicCwd,
          updatedAt: '2026-12-29T00:00:01.000Z',
          activity: { state: 'idle' },
        };
      },
      async read(nativeId: string) {
        const capturedCwd = dynamicCwd;
        if (holdFirstRead) {
          holdFirstRead = false;
          readStarted.resolve();
          await readGate.promise;
        }
        return {
          session: {
            nativeId,
            title: 'Slow Session',
            cwd: capturedCwd,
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

    const service = new PierService([{ source: `/codex-r2p0-${name}`, adapter }], ({ cwd }) =>
      cwd.startsWith('/ok/'),
    );
    const id = `${service.runtimeRoots()[0]!.sourcePrefix}.slow-${name}`;
    const observer = new NativeObserver(store, service, silentLog(), 60_000);
    const shutdown = new AbortController();
    const directory = new SessionDirectory(store, service, shutdown.signal);
    try {
      // Trigger collectSession directly while session is in /ok/repo (suspends inside adapter.read).
      const slowCollect = (
        observer as unknown as { collectSession(sid: string, ready: boolean): Promise<void> }
      ).collectSession(id, true);
      await readStarted.promise;

      // Session moves out to forbidden dir and localCatalogScan excludes it + clears visibilityExcluded.
      dynamicCwd = '/forbidden/secret';
      const { list, excludedIds } = await service.localCatalogScan('reconcile');
      assert.equal(excludedIds.has(id), true, `${name}: scan should exclude moved-out session`);
      assert.equal(
        service.hasPendingVisibilityExclusion(id),
        false,
        `${name}: localCatalogScan clears pending visibilityExcluded`,
      );
      await store.catalog(list, (sid, cwd) => service.visibleRecord(sid, cwd), service.agents, {
        mode: 'reconcile',
        request: 1,
        excludedIds,
      });

      // Release slow readObserved returning stale cwd '/ok/repo' -> fence MUST block upsert & detail.
      readGate.resolve();
      await slowCollect;

      assert.equal(
        await store.known(id),
        false,
        `${name}: slow collectSession must not resurrect excluded session into observed`,
      );
      const listed = (await store.catalogAfter(0))?.list.sessions ?? [];
      assert.equal(
        listed.some((s) => s.id === id),
        false,
        `${name}: slow collectSession must not resurrect excluded session into local_catalog`,
      );
      const dirList = await directory.read();
      assert.equal(
        dirList.sessions.some((s) => s.id === id),
        false,
        `${name}: directory.read() must not return excluded session`,
      );
    } finally {
      shutdown.abort();
      await observer.close();
      await service.close();
    }
  }
});

test('R2-P1-1: fresh NativeObserver reusing recently reconciled persistent store forces full reconcile before single-session upserts (SQLite + PostgreSQL)', async (t) => {
  const { dir, backends } = await startDualBackends(t, 'pier-r2-p1-1-');

  for (const { name, store } of backends) {
    // Process 1 wrote a recent (<120s) empty reconcile into the persistent store.
    await store.catalog({ sessions: [], issues: [] }, () => true, ['codex'], {
      mode: 'reconcile',
      request: 1,
    });
    const persistedWork = await store.catalogWork();
    assert.ok(persistedWork.reconciledAt > 0, `${name}: durable reconciledAt must be > 0`);

    // Process 2 starts a brand-new PierService + NativeObserver with 2 native sessions:
    // one unindexed (omitted by 'indexed') and one newly created (hinted).
    const unindexed: NativeSession = {
      nativeId: `unindexed-${name}`,
      title: 'Unindexed Native',
      cwd: dir,
      updatedAt: '2026-12-29T00:00:01.000Z',
      activity: { state: 'idle' },
    };
    const created: NativeSession = {
      nativeId: `created-${name}`,
      title: 'Created Session',
      cwd: dir,
      updatedAt: '2026-12-29T00:00:02.000Z',
      activity: { state: 'running' },
    };
    const scans: CatalogScan[] = [];
    const adapter: Adapter = {
      agent: 'codex',
      async list(_reportIssue, scan?: CatalogScan) {
        if (scan) scans.push(scan);
        if (scan === 'indexed') return [];
        return [unindexed, created];
      },
      async lookup(nativeId: string) {
        if (nativeId === unindexed.nativeId) return unindexed;
        if (nativeId === created.nativeId) return created;
        throw new PierError('session_not_found', 'missing', 404);
      },
      async read(nativeId: string) {
        const s = nativeId === unindexed.nativeId ? unindexed : created;
        return { session: s, access: { mode: 'reply' as const }, messages: [] };
      },
      async send(nativeId: string) {
        return { nativeId };
      },
    };

    const service = new PierService(
      [{ source: `/codex-r2p11-${name}`, adapter }],
      ({ cwd }) => cwd === dir,
    );
    const prefix = service.runtimeRoots()[0]!.sourcePrefix;
    const observer = new NativeObserver(store, service, silentLog(), 60_000);
    try {
      observer.hintSession(`${prefix}.${created.nativeId}`);
      await waitUntil(
        async () => ((await store.catalogAfter(0))?.list.sessions.length ?? 0) === 2,
        `${name}: fresh instance must force reconcile and publish both sessions (not 1/2)`,
      );
      assert.ok(scans.includes('reconcile'), `${name}: must execute reconcile scan`);
    } finally {
      await observer.close();
      await service.close();
    }
  }
});

test('R2-P1-2: stale store.detail() never regresses local_catalog updatedAt/title and Postgres concurrent first-inserts stay monotonic (SQLite + PostgreSQL)', async (t) => {
  const { dir, backends } = await startDualBackends(t, 'pier-r2-p1-2-');

  for (const { name, store } of backends) {
    const id = `codex.detailmono.sess-${name}`;
    const newer: Session = {
      id,
      nativeId: `sess-${name}`,
      agent: 'codex',
      title: 'Newer Title',
      cwd: dir,
      updatedAt: '2026-12-29T00:00:02.000Z',
      activity: { state: 'idle' },
    };
    await store.upsertCatalogSession(newer);
    const snapBefore = await store.catalogAfter(0);
    assert.ok(snapBefore);
    const revBefore = snapBefore.revision;

    // Concurrent slow detail observation arrives with older updatedAt & title.
    const staleDetail: Detail = {
      session: {
        ...newer,
        title: 'Stale Old Title',
        updatedAt: '2026-12-29T00:00:01.000Z',
        activity: { state: 'running' },
      },
      access: { mode: 'reply' },
      acceptsImages: false,
      messages: [{ id: 'm1', turnId: 't1', role: 'assistant', text: 'hello' }],
    };
    await store.detail(staleDetail, { turns: [{ id: 't1', revision: '1' }], readTurns: ['t1'] });

    const snapAfter = await store.catalogAfter(0);
    assert.ok(snapAfter);
    const stored = snapAfter.list.sessions.find((s) => s.id === id);
    assert.ok(stored);
    assert.equal(stored.updatedAt, '2026-12-29T00:00:02.000Z', `${name}: detail must not regress`);
    assert.equal(stored.title, 'Newer Title', `${name}: detail must not overwrite newer title`);
    assert.equal(
      snapAfter.revision,
      revBefore,
      `${name}: stale detail must not advance catalog revision`,
    );
  }

  // Concurrent first-insert race on Postgres: older and newer upserts race on a brand-new ID.
  const pgStore = backends.find((b) => b.name === 'postgres')!.store;
  const raceId = 'codex.race.first-insert';
  const olderRace: Session = {
    id: raceId,
    nativeId: 'first-insert',
    agent: 'codex',
    title: 'Older Race',
    cwd: dir,
    updatedAt: '2026-12-29T00:00:01.000Z',
    activity: { state: 'running' },
  };
  const newerRace: Session = {
    ...olderRace,
    title: 'Newer Race',
    updatedAt: '2026-12-29T00:00:02.000Z',
    activity: { state: 'idle' },
  };
  await Promise.all([
    pgStore.upsertCatalogSession(newerRace),
    pgStore.upsertCatalogSession(olderRace),
  ]);
  const raceStored = (await pgStore.catalogAfter(0))?.list.sessions.find((s) => s.id === raceId);
  assert.ok(raceStored);
  assert.equal(raceStored.updatedAt, '2026-12-29T00:00:02.000Z');
  assert.equal(raceStored.title, 'Newer Race');
});

test('R2-P1-3: createdHint encountering ownership generation shift falls back to reconcile and still publishes (SQLite + PostgreSQL)', async (t) => {
  const { dir, sqliteDir, backends } = await startDualBackends(t, 'pier-r2-p1-3-');

  for (const { name, store } of backends) {
    const ownerDir = name === 'sqlite' ? sqliteDir : join(dir, `owner-${name}`);
    await mkdir(ownerDir, { recursive: true, mode: 0o700 });
    const ownershipStore = new SqliteSessionOwnershipStore(ownerDir);
    const storageRoot = `/isolated/codex-r2p13-${name}`;
    const baseSession: NativeSession = {
      nativeId: `base-${name}`,
      title: 'Base',
      cwd: dir,
      updatedAt: '2026-12-29T00:00:00.000Z',
      activity: { state: 'idle' },
    };
    let createdSession: NativeSession | undefined;
    const lookupStarted = deferred<void>();
    const lookupGate = deferred<void>();
    let holdCreatedLookup = true;
    const scans: CatalogScan[] = [];

    const nativeAdapter: Adapter = {
      agent: 'codex',
      nativeSessionRef: (nativeId) => ({ family: 'codex', storage: storageRoot, nativeId }),
      async list(_reportIssue, scan?: CatalogScan) {
        if (scan) scans.push(scan);
        if (scan === 'indexed') return [baseSession];
        return createdSession ? [baseSession, createdSession] : [baseSession];
      },
      async lookup(nativeId: string) {
        if (nativeId === baseSession.nativeId) return baseSession;
        if (createdSession && nativeId === createdSession.nativeId) {
          if (holdCreatedLookup) {
            holdCreatedLookup = false;
            lookupStarted.resolve();
            await lookupGate.promise;
          }
          return createdSession;
        }
        throw new PierError('session_not_found', 'missing', 404);
      },
      async read(nativeId: string) {
        const s = nativeId === baseSession.nativeId ? baseSession : createdSession!;
        return { session: s, access: { mode: 'reply' as const }, messages: [] };
      },
      async send(nativeId: string) {
        return { nativeId };
      },
    };
    let revCounter = 1;
    const claimantAdapter: Adapter = {
      agent: 'owner',
      async list() {
        return [];
      },
      async lookup() {
        throw new PierError('session_not_found', 'missing', 404);
      },
      async read() {
        throw new PierError('session_not_found', 'missing', 404);
      },
      async send(nativeId: string) {
        return { nativeId };
      },
      async externalSessionOwnership(): Promise<ExternalSessionOwnershipSnapshot> {
        return {
          revision: `rev-${revCounter++}`,
          claims: [],
          reservations: [],
          coverage: [{ scope: { family: 'codex', storage: storageRoot }, state: 'complete' }],
        };
      },
    };

    const service = new PierService(
      [
        { adapter: nativeAdapter, source: storageRoot },
        { adapter: claimantAdapter, source: `/isolated/owner-${name}` },
      ],
      ({ cwd }) => cwd === dir,
      { ownership: ownershipStore },
    );
    const prefix = service.runtimeRoots().find((r) => r.agent === 'codex')!.sourcePrefix;
    const observer = new NativeObserver(store, service, silentLog(), 60_000);
    try {
      await service.initializeOwnership();
      observer.start();
      await waitUntil(
        async () =>
          (await store.catalogAfter(0))?.list.sessions.some(
            (s) => s.id === `${prefix}.${baseSession.nativeId}`,
          ) === true,
        `${name}: initial reconcile should publish base session`,
      );

      // Now catalog is warm (`initialReconcilePublished = true`). Hint newly created session.
      createdSession = {
        nativeId: `gen-shift-${name}`,
        title: 'Gen Shift Created',
        cwd: dir,
        updatedAt: '2026-12-29T00:01:00.000Z',
        activity: { state: 'running' },
      };
      const newId = `${prefix}.${createdSession.nativeId}`;
      const scansBefore = scans.length;
      observer.hintSession(newId);
      await lookupStarted.promise;

      // Advance ownership generation while lookupSessionSummaryStatus is suspended.
      const beforeGen = service.ownershipGeneration;
      await ownershipStore.commit({
        upserts: [],
        releases: [],
        known: ['a'.repeat(64)],
        expectedGeneration: beforeGen,
      });
      await service.authorize(`${prefix}.${baseSession.nativeId}`);
      assert.notEqual(
        service.ownershipGeneration,
        beforeGen,
        `${name}: ownership generation should advance`,
      );

      // Release lookup -> status='stale' -> observer MUST fall back to reconcile and publish newId!
      lookupGate.resolve();
      await waitUntil(
        async () =>
          (await store.known(newId)) &&
          (await store.catalogAfter(0))?.list.sessions.some((s) => s.id === newId) === true,
        `${name}: stale createdHint lookup must trigger reconcile and publish created session`,
      );
      assert.ok(
        scans.slice(scansBefore).includes('reconcile'),
        `${name}: stale createdHint must trigger reconcile fallback`,
      );
    } finally {
      lookupGate.resolve();
      await observer.close();
      await service.close();
      await ownershipStore.close();
    }
  }
});

test('R3-P0: visibility exclusion completing during await store.known(id) blocks both upsertCatalogSession and store.detail (SQLite + PostgreSQL)', async (t) => {
  const { backends } = await startDualBackends(t, 'pier-r3-p0-known-gap-');

  for (const { name, store } of backends) {
    let dynamicCwd = '/ok/repo';
    const knownStarted = deferred<void>();
    const knownGate = deferred<void>();
    let holdNextKnown = true;
    let upsertCalls = 0;
    let detailCalls = 0;

    const adapter: Adapter = {
      agent: 'codex',
      async list() {
        return [
          {
            nativeId: `known-gap-${name}`,
            title: 'Known Gap Session',
            cwd: dynamicCwd,
            updatedAt: '2026-12-29T00:00:01.000Z',
            activity: { state: 'idle' },
          },
        ];
      },
      async lookup(nativeId: string) {
        return {
          nativeId,
          title: 'Known Gap Session',
          cwd: dynamicCwd,
          updatedAt: '2026-12-29T00:00:01.000Z',
          activity: { state: 'idle' },
        };
      },
      async read(nativeId: string) {
        return {
          session: {
            nativeId,
            title: 'Known Gap Session',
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

    const service = new PierService([{ source: `/codex-r3p0-${name}`, adapter }], ({ cwd }) =>
      cwd.startsWith('/ok/'),
    );
    const id = `${service.runtimeRoots()[0]!.sourcePrefix}.known-gap-${name}`;
    const proxiedStore: EventStorage = new Proxy(store, {
      get(target, prop) {
        if (prop === 'known') {
          return async (sessionId: string) => {
            if (sessionId === id && holdNextKnown) {
              holdNextKnown = false;
              knownStarted.resolve();
              await knownGate.promise;
            }
            return target.known(sessionId);
          };
        }
        if (prop === 'upsertCatalogSession') {
          return async (session: Session) => {
            upsertCalls += 1;
            return target.upsertCatalogSession(session);
          };
        }
        if (prop === 'detail') {
          return async (
            detail: Detail,
            history?: Parameters<EventStorage['detail']>[1],
            work?: Parameters<EventStorage['detail']>[2],
          ) => {
            detailCalls += 1;
            return target.detail(detail, history, work);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const observer = new NativeObserver(proxiedStore, service, silentLog(), 60_000);
    try {
      const collecting = (
        observer as unknown as { collectSession(sid: string, ready: boolean): Promise<void> }
      ).collectSession(id, true);
      await knownStarted.promise;

      // Session moves to /excluded and reconcile purges it while collectSession awaits store.known(id).
      dynamicCwd = '/excluded/secret';
      const { list, excludedIds } = await service.localCatalogScan('reconcile');
      assert.equal(excludedIds.has(id), true, `${name}: reconcile must exclude moved session`);
      await store.catalog(list, (sid, cwd) => service.visibleRecord(sid, cwd), service.agents, {
        mode: 'reconcile',
        request: 1,
        excludedIds,
      });

      knownGate.resolve();
      await collecting;

      assert.equal(upsertCalls, 0, `${name}: fenced collectSession must perform 0 upserts`);
      assert.equal(detailCalls, 0, `${name}: fenced collectSession must perform 0 detail writes`);
      assert.equal(await store.known(id), false, `${name}: excluded session must remain unknown`);
      assert.equal(
        (await store.catalogAfter(0))?.list.sessions.some((s) => s.id === id) ?? false,
        false,
        `${name}: excluded session must not exist in local_catalog`,
      );
    } finally {
      knownGate.resolve();
      await observer.close();
      await service.close();
    }
  }
});

test('R3-P1-3: confirmed excluded unknown createdHint triggers 0 extra catalog scans and 1 total lookup (SQLite + PostgreSQL)', async (t) => {
  const { backends } = await startDualBackends(t, 'pier-r3-p1-3-excluded-');

  for (const { name, store } of backends) {
    const baseSession: NativeSession = {
      nativeId: `base-ok-${name}`,
      title: 'Visible Base',
      cwd: '/ok/repo',
      updatedAt: '2026-12-29T00:00:00.000Z',
      activity: { state: 'idle' },
    };
    const excludedSession: NativeSession = {
      nativeId: `secret-new-${name}`,
      title: 'Excluded Secret',
      cwd: '/excluded/secret',
      updatedAt: '2026-12-29T00:01:00.000Z',
      activity: { state: 'running' },
    };
    let listCalls = 0;
    let excludedLookupCalls = 0;

    const adapter: Adapter = {
      agent: 'codex',
      async list() {
        listCalls += 1;
        return [baseSession];
      },
      async lookup(nativeId: string) {
        if (nativeId === baseSession.nativeId) return baseSession;
        if (nativeId === excludedSession.nativeId) {
          excludedLookupCalls += 1;
          return excludedSession;
        }
        throw new PierError('session_not_found', 'missing', 404);
      },
      async read(nativeId: string) {
        if (nativeId === baseSession.nativeId) {
          return { session: baseSession, access: { mode: 'reply' as const }, messages: [] };
        }
        if (nativeId === excludedSession.nativeId) {
          return { session: excludedSession, access: { mode: 'reply' as const }, messages: [] };
        }
        throw new PierError('session_not_found', 'missing', 404);
      },
      async send(nativeId: string) {
        return { nativeId };
      },
    };

    const service = new PierService([{ source: `/codex-r3p13-${name}`, adapter }], ({ cwd }) =>
      cwd.startsWith('/ok/'),
    );
    const prefix = service.runtimeRoots()[0]!.sourcePrefix;
    const baseId = `${prefix}.${baseSession.nativeId}`;
    const excludedId = `${prefix}.${excludedSession.nativeId}`;
    const observer = new NativeObserver(store, service, silentLog(), 60_000);
    try {
      observer.start();
      await waitUntil(
        async () =>
          (await store.catalogAfter(0))?.list.sessions.some((s) => s.id === baseId) === true,
        `${name}: initial reconcile should publish visible base session`,
      );
      const listCallsBefore = listCalls;

      // Hot catalog receives an unknown createdHint for an excluded directory.
      observer.hintSession(excludedId);
      await waitUntil(
        () => excludedLookupCalls === 1,
        `${name}: excluded hint should execute exactly one lookup`,
      );
      await delay(150);

      assert.equal(
        listCalls,
        listCallsBefore,
        `${name}: unknown confirmed-excluded hint must trigger 0 extra catalog scans`,
      );
      assert.equal(
        excludedLookupCalls,
        1,
        `${name}: unknown confirmed-excluded hint must not trigger a 2nd lookup via collectSession`,
      );
      assert.equal(
        await store.known(excludedId),
        false,
        `${name}: excluded session must remain unknown`,
      );
    } finally {
      await observer.close();
      await service.close();
    }
  }
});
