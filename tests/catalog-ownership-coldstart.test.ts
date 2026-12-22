import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  Adapter,
  CatalogScan,
  ExternalSessionOwnershipSnapshot,
  NativeChange,
  NativeSession,
} from '../packages/core/src/index.ts';
import { ObserveScopeCache } from '../packages/core/src/observe-scope-cache.ts';
import { PierService } from '../packages/core/src/service.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { NativeObserver } from '../apps/daemon/src/observer.ts';
import { SqliteSessionOwnershipStore } from '../apps/daemon/src/session-ownership-store.ts';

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

async function waitUntil(pred: () => boolean, msg: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred() && Date.now() < deadline) {
    await delay(10);
  }
  assert.ok(pred(), msg);
}

test('ObserveScopeCache.forget() blocks stale in-flight resolve() and dispatchChange() from repopulating or leaking', async () => {
  const cache = new ObserveScopeCache();
  const id = 'codex.src.sess-race';

  // 1. resolve(): forget(id) during an in-flight authorize prevents caching or returning stale cwd.
  const firstAuth = deferred<{ id: string; cwd: string; agent: 'codex' }>();
  let authAttempt = 0;
  const resolvePromise = cache.resolve(
    id,
    () => 1,
    async () => {
      authAttempt += 1;
      if (authAttempt === 1) return firstAuth.promise;
      throw Object.assign(new Error('forbidden'), { code: 'session_not_found' });
    },
  );

  // Forget runs while attempt #1 is still in flight.
  cache.forget(id);
  firstAuth.resolve({ id, cwd: '/allowed/stale', agent: 'codex' });

  await assert.rejects(resolvePromise, { code: 'session_not_found' });
  assert.equal(
    authAttempt,
    2,
    'invalidated in-flight resolve must re-authorize instead of returning stale scope',
  );
  assert.equal(
    cache.lookup(id, 1),
    undefined,
    'stale in-flight scope must NOT be written back to cache',
  );

  // 2. dispatchChange(): forget(id) during in-flight authorize blocks stale delta release and cache writeback.
  const secondAuth = deferred<{ id: string; cwd: string; agent: 'codex' }>();
  let dispatchAttempt = 0;
  const leaked: NativeChange[] = [];
  const errors: unknown[] = [];

  cache.dispatchChange({
    id,
    change: {
      nativeId: 'sess-race',
      scope: 'messages',
      liveText: {
        turnId: 't1',
        itemId: 'i1',
        observerId: 'obs1',
        fromStart: true,
        text: 'must-not-leak',
      },
    },
    generation: () => 1,
    isVisible: (scope) => scope.cwd.startsWith('/allowed/'),
    authorize: async () => {
      dispatchAttempt += 1;
      if (dispatchAttempt === 1) return secondAuth.promise;
      throw Object.assign(new Error('forbidden'), { code: 'session_not_found' });
    },
    onVisible: (_sessionId, change) => leaked.push(change),
    onError: (err) => errors.push(err),
  });

  cache.forget(id);
  secondAuth.resolve({ id, cwd: '/allowed/stale', agent: 'codex' });
  await delay(20);

  assert.deepEqual(leaked, [], 'stale in-flight dispatchChange must never release message.delta');
  assert.equal(
    cache.lookup(id, 1)?.ok,
    false,
    'stale scope must not repopulate cache; only the fresh rejection backoff may be cached',
  );
  assert.equal(dispatchAttempt, 2);
  assert.equal(errors.length, 1);
});

test('PierService.authorize() in flight cannot repopulate observeScopes after localCatalogScan() forgets excluded session', async () => {
  let dynamicCwd = '/allowed/repo';
  const lookupGate = deferred<void>();
  let blockFirstLookup = true;

  const adapter: Adapter = {
    agent: 'codex',
    async list(): Promise<NativeSession[]> {
      return [
        {
          nativeId: 'sess-flight',
          title: 'In-flight Session',
          cwd: dynamicCwd,
          updatedAt: '2026-12-21T00:00:00.000Z',
          activity: { state: 'idle' },
        },
      ];
    },
    async lookup(nativeId: string): Promise<NativeSession> {
      const capturedCwd = dynamicCwd;
      if (blockFirstLookup) {
        blockFirstLookup = false;
        await lookupGate.promise;
      }
      return {
        nativeId,
        title: 'In-flight Session',
        cwd: capturedCwd,
        updatedAt: '2026-12-21T00:00:00.000Z',
        activity: { state: 'idle' },
      };
    },
    async read(nativeId: string) {
      return {
        session: {
          nativeId,
          title: 'In-flight Session',
          cwd: dynamicCwd,
          updatedAt: '2026-12-21T00:00:00.000Z',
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

  const service = new PierService([{ adapter, source: '/codex-root' }], ({ cwd }) =>
    cwd.startsWith('/allowed/'),
  );
  const id = `${service.runtimeRoots()[0]!.sourcePrefix}.sess-flight`;

  // Start resolveObservedScope while session is still in /allowed/repo (suspended inside lookup).
  const inFlightResolve = service.resolveObservedScope(id);
  await delay(10);

  // Move session outside allowed roots and run localCatalogScan -> calls observeScopes.forget(id).
  dynamicCwd = '/forbidden/secret';
  const { list, excludedIds } = await service.localCatalogScan('indexed');
  assert.equal(list.sessions.length, 0);
  assert.equal(excludedIds.has(id), true);

  // Release the stale lookup holding old '/allowed/repo'; resolve must NOT return or cache it.
  lookupGate.resolve();
  await assert.rejects(inFlightResolve, { code: 'session_not_found' });
  await assert.rejects(service.resolveObservedScope(id), { code: 'session_not_found' });
  await service.close();
});

test('SQLite catalog purges native_queue and live_items for excluded sessions never inserted into observed', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-sqlite-excluded-queue-'));
  const store = new EventStore(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const db = (store as unknown as { db: DatabaseSync }).db;
  const hiddenExcludedId = 'codex.src.never-observed-excluded';
  const hiddenDirectId = 'codex.src.never-observed-direct';

  store.queueNative(hiddenExcludedId, { type: 'turn.started', turnId: 'stale-excluded' });
  store.queueNative(hiddenDirectId, { type: 'turn.started', turnId: 'stale-direct' });
  db.prepare(
    `INSERT INTO live_items(session,turn,item,observer,from_start,text,at) VALUES(?,?,?,?,?,?,?)`,
  ).run(hiddenExcludedId, 't1', 'i1', 'obs', 1, 'secret', new Date().toISOString());

  store.catalog(
    {
      sessions: [
        {
          id: hiddenDirectId,
          nativeId: 'never-observed-direct',
          agent: 'codex',
          title: 'Forbidden',
          cwd: '/forbidden/dir',
          updatedAt: '2026-12-21T00:00:00.000Z',
          activity: { state: 'idle' },
        },
      ],
      issues: [],
    },
    (_id, cwd) => cwd.startsWith('/allowed/'),
    ['codex'],
    { mode: 'indexed', request: 1, excludedIds: new Set([hiddenExcludedId]) },
  );

  const queuedCount = db.prepare('SELECT COUNT(*) AS cnt FROM native_queue').get() as {
    cnt: number;
  };
  const liveCount = db.prepare('SELECT COUNT(*) AS cnt FROM live_items').get() as { cnt: number };
  assert.equal(
    queuedCount.cnt,
    0,
    'native_queue must be purged for never-observed excluded sessions',
  );
  assert.equal(liveCount.cnt, 0, 'live_items must be purged for never-observed excluded sessions');

  // If the session later becomes visible, no stale transition replays.
  const before = store.bounds().last;
  store.catalog(
    {
      sessions: [
        {
          id: hiddenExcludedId,
          nativeId: 'never-observed-excluded',
          agent: 'codex',
          title: 'Reborn',
          cwd: '/allowed/dir',
          updatedAt: '2026-12-21T00:01:00.000Z',
          activity: { state: 'idle' },
        },
      ],
      issues: [],
    },
    (_id, cwd) => cwd.startsWith('/allowed/'),
    ['codex'],
    { mode: 'reconcile', request: 2 },
  );
  store.publishNative();
  assert.deepEqual(
    store.page(before).filter((r) => r.event.type === 'turn.started'),
    [],
  );
});

test('cold-start indexed scan under ownershipEnabled preserves omitted durable sessions without deleting marks/history', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-ownership-cold-indexed-'));
  const storageRoot = '/isolated/codex-cold';
  const s1: NativeSession = {
    nativeId: 'native-1',
    title: 'Indexed Session',
    cwd: '/allowed/p1',
    updatedAt: '2026-12-21T00:00:00.000Z',
    activity: { state: 'idle' },
  };
  const s2: NativeSession = {
    nativeId: 'native-2',
    title: 'Older Omitted Session',
    cwd: '/allowed/p2',
    updatedAt: '2026-12-20T00:00:00.000Z',
    activity: { state: 'idle' },
  };
  const s3Revoked: NativeSession = {
    nativeId: 'native-3',
    title: 'Forbidden After Restart',
    cwd: '/allowed/p3',
    updatedAt: '2026-12-20T00:00:00.000Z',
    activity: { state: 'idle' },
  };

  let allowP3 = true;
  const makeAdapters = () => {
    const nativeAdapter: Adapter = {
      agent: 'codex',
      nativeSessionRef: (nativeId) => ({ family: 'codex', storage: storageRoot, nativeId }),
      async list(_reportIssue, scan?: CatalogScan) {
        // Indexed scans only surface s1 (omitting s2 and s3Revoked); reconcile returns all three.
        return scan === 'indexed' ? [s1] : [s1, s2, s3Revoked];
      },
      async lookup(id) {
        const match = [s1, s2, s3Revoked].find((s) => s.nativeId === id);
        if (!match) throw new Error('missing');
        return match;
      },
      async read(id) {
        const match = [s1, s2, s3Revoked].find((s) => s.nativeId === id)!;
        return { session: match, access: { mode: 'reply' as const }, messages: [] };
      },
      async send(id) {
        return { nativeId: id };
      },
    };
    const claimantAdapter: Adapter = {
      agent: 'owner',
      async list() {
        return [];
      },
      async lookup() {
        throw new Error('missing');
      },
      async read() {
        throw new Error('missing');
      },
      async send(id) {
        return { nativeId: id };
      },
      async externalSessionOwnership(): Promise<ExternalSessionOwnershipSnapshot> {
        return {
          revision: 'rev-1',
          claims: [],
          reservations: [],
          coverage: [{ scope: { family: 'codex', storage: storageRoot }, state: 'complete' }],
        };
      },
    };
    return [
      { adapter: nativeAdapter, source: storageRoot },
      { adapter: claimantAdapter, source: '/isolated/owner' },
    ];
  };

  // Phase 1: warm daemon runs full reconcile and persists s1, s2, s3Revoked + marks & checkpoints.
  const store1 = new SqliteSessionOwnershipStore(dir);
  const events1 = new EventStore(dir);
  const service1 = new PierService(makeAdapters(), ({ cwd }) => cwd.startsWith('/allowed/'), {
    ownership: store1,
  });
  const observer1 = new NativeObserver(events1, service1, silentLog(), 60_000);
  try {
    await service1.initializeOwnership();
    events1.requestCatalog();
    observer1.start();
    await waitUntil(
      () => (events1.catalogAfter(0)?.list.sessions.length ?? 0) === 3,
      'phase 1 reconcile should publish all 3 sessions',
    );
    const published = events1.catalogAfter(0)!.list.sessions;
    const s2Pub = published.find((s) => s.nativeId === 'native-2')!;
    const s3Pub = published.find((s) => s.nativeId === 'native-3')!;
    for (const s of [s2Pub, s3Pub]) {
      events1.detail(
        {
          session: s,
          access: { mode: 'reply' },
          acceptsImages: false,
          messages: [
            { id: `msg-${s.nativeId}`, turnId: 't-1', role: 'assistant', text: 'history' },
          ],
        },
        { turns: [{ id: 't-1', revision: '1' }], readTurns: ['t-1'] },
      );
    }
    await observer1.close();
    await service1.close();
    events1.close();
    await store1.close();

    // Phase 2: cold restart (< 120s since reconcile, so initial observer pass runs mode='indexed').
    // Allowlist now excludes /allowed/p3 (revoking s3), while s2 is simply omitted by indexed scan.
    allowP3 = false;
    const store2 = new SqliteSessionOwnershipStore(dir);
    const events2 = new EventStore(dir);
    const service2 = new PierService(
      makeAdapters(),
      ({ cwd }) => cwd.startsWith('/allowed/') && (allowP3 || cwd !== '/allowed/p3'),
      { ownership: store2 },
    );
    const observer2 = new NativeObserver(events2, service2, silentLog(), 60_000);
    t.after(async () => {
      await observer2.close();
      await service2.close();
      events2.close();
      await store2.close();
      await rm(dir, { recursive: true, force: true });
    });

    await service2.initializeOwnership();
    // Note: s2 was omitted by initializeOwnership('indexed'), so it has no in-memory candidate yet!
    assert.equal(service2.visibleRecord(s2Pub.id, s2Pub.cwd), false);
    assert.equal(service2.revokedRecord(s2Pub.id, s2Pub.cwd), false);
    assert.equal(service2.revokedRecord(s3Pub.id, s3Pub.cwd), true);

    observer2.start();
    await waitUntil(
      () => !events2.known(s3Pub.id),
      'cold indexed scan must still immediately purge directory-revoked s3',
    );

    // s2 MUST NOT be deleted from observed, local_catalog, marks, or history_checkpoints!
    assert.equal(
      events2.known(s2Pub.id),
      true,
      'cold indexed scan must preserve omitted session s2 in observed',
    );
    const db2 = (events2 as unknown as { db: DatabaseSync }).db;
    const s2Marks = db2
      .prepare('SELECT COUNT(*) AS cnt FROM marks WHERE session=?')
      .get(s2Pub.id) as { cnt: number };
    const s2Cp = db2
      .prepare('SELECT COUNT(*) AS cnt FROM history_checkpoints WHERE session=?')
      .get(s2Pub.id) as { cnt: number };
    assert.equal(s2Marks.cnt, 1, 's2 marks baseline must survive cold indexed scan');
    assert.equal(s2Cp.cnt, 1, 's2 history_checkpoints must survive cold indexed scan');
    assert.ok(
      events2.catalogAfter(0)?.list.sessions.some((s) => s.id === s2Pub.id),
      's2 durable catalog entry must survive cold indexed scan',
    );
  } catch (error) {
    await observer1.close();
    await service1.close();
    events1.close();
    await store1.close();
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
});
