import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { QueryClient, QueryObserver } from '@tanstack/query-core';
import type { Detail, PierObservation, HistoryPage } from '@ai-pier/core';
import type { Conversation, PierSubscriptionOptions } from '../src/index.ts';
import {
  createPierLifecycle,
  createPierHistoryView,
  visiblePierData,
  type PierReadOutcome,
} from '../src/lifecycle.ts';

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'expected the query to finish');
    await delay(5);
  }
}

function feed() {
  let receiver: (event: PierObservation) => void;
  let settings: PierSubscriptionOptions;
  let stopped = false;
  return {
    subscribe(listener: typeof receiver, options: PierSubscriptionOptions) {
      receiver = listener;
      settings = options;
      return () => {
        stopped = true;
      };
    },
    send(
      sessionId: string,
      type: PierObservation['type'],
      cursor?: number,
      extra?: Partial<PierObservation>,
    ) {
      receiver({ source: 'native', sessionId, type, cursor, ...extra });
    },
    get settings() {
      return settings;
    },
    get stopped() {
      return stopped;
    },
  };
}

test('watch waits for the in-flight snapshot and refreshes the active session once per event batch', async (t) => {
  const cache = new QueryClient();
  const stream = feed();
  let completeFirst!: (value: number) => void;
  const first = new Promise<number>((resolve) => {
    completeFirst = resolve;
  });
  let reads = 0;
  const lifecycle = createPierLifecycle(
    {
      subscribe: stream.subscribe,
      read: async () => (++reads === 1 ? first : reads),
    },
    cache,
    { scope: 'team-a', batchMs: 0 },
  );
  const observer = new QueryObserver(cache, lifecycle.detailOptions('native-a'));
  const stop = lifecycle.watch({ session: 'native-a', after: 50 });
  t.after(() => {
    stop();
    cache.clear();
  });
  t.after(observer.subscribe(() => {}));
  assert.equal(stream.settings.after, 50);
  assert.equal(reads, 1);
  stream.send('native-a', 'tool.completed', 51);
  stream.send('native-a', 'turn.completed', 52);
  await delay(15);
  assert.equal(reads, 1);
  completeFirst(1);
  await until(() => observer.getCurrentResult().data === 2);
  assert.equal(reads, 2);
});

test('resets revalidate scoped data and hooks can filter transient deltas and observe failure', async (t) => {
  const cache = new QueryClient();
  const stream = feed();
  const observations: string[] = [];
  const connection: string[] = [];
  const hookErrors: string[] = [];
  let reads = 0;
  const source = { subscribe: stream.subscribe, read: async () => ++reads };
  const lifecycle = createPierLifecycle(source, cache, {
    scope: 'team-a',
    batchMs: 0,
    onHookError: (name) => {
      hookErrors.push(name);
    },
  });
  const unrelated = createPierLifecycle(source, cache, { scope: 'team-b' });
  const otherOptions = unrelated.detailOptions('native-a');
  await cache.fetchQuery(otherOptions);
  const observer = new QueryObserver(cache, lifecycle.detailOptions('native-a'));
  t.after(() => cache.clear());
  t.after(observer.subscribe(() => {}));
  let changed = false;
  const stop = lifecycle.watch({
    onConnection: (notice) => {
      connection.push(notice.state + ('reset' in notice && notice.reset ? ':reset' : ''));
    },
    onObservation: (event) => {
      observations.push(event.type);
      if (changed) throw new Error('observer failed');
    },
    refreshTransient: () => false,
  });
  t.after(stop);
  await until(() => observer.getCurrentResult().data === 2);
  stream.send('native-a', 'message.delta');
  await delay(15);
  assert.equal(reads, 2);
  changed = true;
  stream.send('native-a', 'message.delta', 3);
  await until(() => observer.getCurrentResult().data === 3);
  stream.settings.onError?.('disconnected', false);
  stream.settings.onReady?.(9, true);
  await until(() => observer.getCurrentResult().data === 4);
  assert.deepEqual(connection, ['connecting', 'reconnecting', 'connected:reset']);
  assert.deepEqual(observations, ['message.delta', 'message.delta']);
  assert.deepEqual(hookErrors, ['onObservation']);
  assert.equal(cache.getQueryData(otherOptions.queryKey), 1);
  assert.equal(cache.getQueryState(otherOptions.queryKey)?.isInvalidated, false);
  stop();
  stream.send('native-a', 'turn.completed', 10);
  await delay(15);
  assert.equal(reads, 4);
  assert.equal(stream.stopped, true);
});

test('compact reads reuse the same window revision and re-authorize after access denial', async (t) => {
  const cache = new QueryClient();
  t.after(() => cache.clear());
  const calls: Array<[number, string | undefined]> = [];
  const outcomes: PierReadOutcome['outcome'][] = [];
  let denied = false;
  const conversation: Conversation = {
    session: {
      id: 'native-a',
      nativeId: 'native-a',
      title: 'Example',
      cwd: '/project',
      agent: 'codex',
      updatedAt: '',
      activity: { state: 'idle' },
    },
    access: { mode: 'reply' },
    exchanges: [],
    hasEarlier: false,
  };
  const source = {
    read: async () => conversation,
    async readConversation(
      _id: string,
      { turns, ifRevision }: { turns: number; ifRevision?: string },
    ) {
      calls.push([turns, ifRevision]);
      if (denied) throw Object.assign(new Error('denied'), { status: 403 });
      const revision = 'rev-' + turns;
      return ifRevision === revision
        ? { changed: false as const, revision }
        : { changed: true as const, revision, conversation };
    },
  };
  const lifecycle = createPierLifecycle(source, cache, {
    scope: 'team-a',
    onRead: ({ outcome }) => {
      outcomes.push(outcome);
    },
  });
  const window = lifecycle.conversationOptions('native-a');
  const read = () => cache.fetchQuery({ ...window, staleTime: 0 });
  await read();
  await read();
  await cache.fetchQuery(lifecycle.conversationOptions('native-a', 3));
  denied = true;
  await assert.rejects(read, { status: 403 });
  const cached = cache.getQueryState(window.queryKey);
  assert.equal(visiblePierData(cached?.data, cached?.error), undefined);
  denied = false;
  await read();
  assert.deepEqual(calls, [
    [2, undefined],
    [2, 'rev-2'],
    [3, undefined],
    [2, 'rev-2'],
    [2, undefined],
  ]);
  assert.deepEqual(outcomes, ['updated', 'unchanged', 'updated', 'error', 'updated']);
});

test('a slow catalog refresh cannot block subsequent session updates', async (t) => {
  const cache = new QueryClient();
  const stream = feed();
  let releaseCatalog!: () => void;
  const blockedCatalog = new Promise<void>((resolve) => {
    releaseCatalog = resolve;
  });
  let catalogReads = 0;
  let sessionReads = 0;
  const lifecycle = createPierLifecycle(
    {
      subscribe: stream.subscribe,
      list: async () => {
        if (++catalogReads > 1) await blockedCatalog;
        return { sessions: [], issues: [] };
      },
      read: async () => ++sessionReads,
    },
    cache,
    { scope: 'priority', batchMs: 0 },
  );
  const catalog = new QueryObserver(cache, lifecycle.catalogOptions());
  const detail = new QueryObserver(cache, lifecycle.detailOptions('one'));
  const stopCatalog = catalog.subscribe(() => {});
  const stopDetail = detail.subscribe(() => {});
  const stop = lifecycle.watch();
  t.after(() => {
    releaseCatalog();
    stop();
    stopCatalog();
    stopDetail();
    cache.clear();
  });
  await until(() => catalog.getCurrentResult().isSuccess && detail.getCurrentResult().data === 1);
  stream.send('one', 'session.updated', 1);
  await until(() => catalogReads === 2 && detail.getCurrentResult().data === 2);
  stream.send('one', 'message.updated', 2);
  await until(() => detail.getCurrentResult().data === 3);
  assert.equal(catalogReads, 2, 'catalog is still held while the active conversation advances');
  releaseCatalog();
});

test('session.activity patches the cached catalog without a full refetch', async (t) => {
  const cache = new QueryClient();
  const stream = feed();
  let catalogReads = 0;
  const list = async () => {
    catalogReads += 1;
    return {
      sessions: [{ id: 'one', title: 'One', activity: { state: 'idle' } }],
      issues: [],
    };
  };
  const lifecycle = createPierLifecycle(
    { subscribe: stream.subscribe, list, read: async () => 1 },
    cache,
    { scope: 'activity-patch', batchMs: 0 },
  );
  const catalog = new QueryObserver(cache, lifecycle.catalogOptions());
  const stopCatalog = catalog.subscribe(() => {});
  const stop = lifecycle.watch();
  t.after(() => {
    stop();
    stopCatalog();
    cache.clear();
  });
  await until(() => catalog.getCurrentResult().isSuccess);
  assert.equal(catalogReads, 1);

  stream.send('one', 'session.activity', 2, { activity: { state: 'running' } });
  await delay(15);
  assert.equal(catalogReads, 1, 'activity must patch the cache instead of refetching the catalog');
  const data = cache.getQueryData<{ sessions: Array<{ id: string; activity: { state: string } }> }>(
    lifecycle.keys.catalog,
  );
  assert.equal(data?.sessions[0]?.activity.state, 'running');

  // A structural/title event still forces one full catalog refetch.
  stream.send('one', 'session.updated', 3);
  await until(() => catalogReads === 2);
});

test('session.activity for an unknown row falls back to a catalog refetch', async (t) => {
  const cache = new QueryClient();
  const stream = feed();
  let catalogReads = 0;
  const lifecycle = createPierLifecycle(
    {
      subscribe: stream.subscribe,
      list: async () => {
        catalogReads += 1;
        return { sessions: [], issues: [] };
      },
      read: async () => 1,
    },
    cache,
    { scope: 'activity-fallback', batchMs: 0 },
  );
  const catalog = new QueryObserver(cache, lifecycle.catalogOptions());
  const stopCatalog = catalog.subscribe(() => {});
  const stop = lifecycle.watch();
  t.after(() => {
    stop();
    stopCatalog();
    cache.clear();
  });
  await until(() => catalog.getCurrentResult().isSuccess);
  stream.send('ghost', 'session.activity', 2, { activity: { state: 'running' } });
  await until(() => catalogReads === 2);
});

test('a streamed delta updates the live query while a canonical history read is still pending', async (t) => {
  const cache = new QueryClient();
  const source = feed();
  let releaseHistory!: () => void;
  const blocked = new Promise<void>((resolve) => {
    releaseHistory = resolve;
  });
  let historyReads = 0,
    liveVersion = 1;
  const lifecycle = createPierLifecycle(
    {
      subscribe: source.subscribe,
      async read() {
        const read = ++historyReads;
        if (read === 2) await blocked;
        return read;
      },
      async readLive(sessionId) {
        return { sessionId, version: { epoch: 'device', sequence: liveVersion }, messages: [] };
      },
    },
    cache,
    { scope: 'live-only', batchMs: 0 },
  );
  const history = new QueryObserver(cache, lifecycle.detailOptions('one'));
  const live = new QueryObserver(cache, lifecycle.liveOptions('one'));
  const stopHistory = history.subscribe(() => {}),
    stopLive = live.subscribe(() => {});
  const stop = lifecycle.watch();
  t.after(() => {
    releaseHistory();
    stop();
    stopHistory();
    stopLive();
    cache.clear();
  });
  await until(() => history.getCurrentResult().data === 1 && live.getCurrentResult().isSuccess);
  source.send('one', 'turn.started', 1);
  await until(() => historyReads === 2);
  liveVersion = 2;
  source.send('one', 'message.delta', 2);
  await until(() => live.getCurrentResult().data?.version.sequence === 2);
  assert.equal(historyReads, 2);
  assert.equal(history.getCurrentResult().data, 1);
  releaseHistory();
  await until(() => history.getCurrentResult().data === 2);
  source.send('one', 'turn.completed', 3);
  await until(() => history.getCurrentResult().data === 3);
});

test('history loading follows the retained boundary and ignores a reply from a discarded reading view', async () => {
  function page(sessionId: string, ids: string[], before?: string): HistoryPage {
    return {
      sessionId,
      history: { before },
      turns: ids.map((id) => ({ id, status: 'completed' })),
      messages: ids.map((id) => ({ id, turnId: id, role: 'user', text: id })),
    };
  }
  const detail = (id: string, ids: string[], before?: string): Detail => ({
    ...page(id, ids, before),
    session: {
      id,
      nativeId: id,
      title: id,
      agent: 'codex',
      cwd: '/project',
      updatedAt: '',
      activity: { state: 'idle' },
    },
    access: { mode: 'reply' },
    acceptsImages: false,
  });
  const pending: ((value: HistoryPage) => void)[] = [];
  const view = createPierHistoryView(() => new Promise((resolve) => pending.push(resolve)));
  const ids = () => view.getSnapshot().page?.messages.map(({ id }) => id);
  view.replaceHead(detail('one', ['c', 'd'], 'c'));
  const first = view.loadEarlier();
  view.replaceHead(detail('one', ['d', 'e'], 'd'));
  assert.equal(view.getSnapshot().loadingEarlier, true);
  pending[0](page('one', ['a', 'b']));
  await first;
  assert.deepEqual(ids(), ['a', 'b', 'c', 'd', 'e']);

  view.replaceHead(detail('one', ['x', 'y'], 'x'));
  const disappeared = view.loadEarlier();
  view.replaceHead(undefined);
  assert.equal(view.getSnapshot().page, undefined);
  view.replaceHead(detail('one', ['x', 'y'], 'x'));
  const current = view.loadEarlier();
  pending[1](page('one', ['discarded']));
  await disappeared;
  assert.deepEqual(ids(), ['x', 'y']);
  assert.equal(view.getSnapshot().loadingEarlier, true);
  pending[2](page('one', ['z']));
  await current;
  assert.deepEqual(ids(), ['z', 'x', 'y']);
});

test('the first input-bound delta invalidates a pre-steer snapshot without rereading history per token', async (t) => {
  const cache = new QueryClient(),
    source = feed();
  let reads = 0;
  let sequence = 0;
  const lifecycle = createPierLifecycle(
    {
      subscribe: source.subscribe,
      async read() {
        reads++;
        return {
          messages: reads === 1 ? [] : [{ role: 'user', sourceMessageId: 'input', turnId: 'turn' }],
        };
      },
      async readLive(sessionId) {
        return { sessionId, version: { epoch: 'epoch', sequence: ++sequence }, messages: [] };
      },
    },
    cache,
    { scope: 'order', batchMs: 0 },
  );
  const history = new QueryObserver(cache, lifecycle.detailOptions('one', 4));
  const live = new QueryObserver(cache, lifecycle.liveOptions('one'));
  const stopHistory = history.subscribe(() => {}),
    stopLive = live.subscribe(() => {}),
    stop = lifecycle.watch();
  t.after(() => {
    stop();
    stopHistory();
    stopLive();
    cache.clear();
  });
  await until(() => history.getCurrentResult().isSuccess && live.getCurrentResult().isSuccess);
  const anchor = { turnId: 'turn', inputId: 'input' };
  source.send('one', 'message.delta', 1, anchor);
  await until(() => live.getCurrentResult().data?.version.sequence === 2);
  assert.deepEqual(
    history.getCurrentResult().data?.messages.map((m) => m.sourceMessageId),
    ['input'],
  );
  source.send('one', 'message.delta', 2, anchor);
  await until(() => live.getCurrentResult().data?.version.sequence === 3);
  assert.equal(reads, 2);
});

test('catalogBatchMs coalesces catalog bursts without delaying single-session reads or onReady resync', async (t) => {
  const cache = new QueryClient();
  const stream = feed();
  let catalogReads = 0;
  let sessionReads = 0;
  const lifecycle = createPierLifecycle(
    {
      subscribe: stream.subscribe,
      list: async () => {
        catalogReads += 1;
        return { sessions: [], issues: [] };
      },
      read: async () => ++sessionReads,
    },
    cache,
    { scope: 'catalog-batch', batchMs: 0, catalogBatchMs: 80 },
  );
  const catalog = new QueryObserver(cache, lifecycle.catalogOptions());
  const detail = new QueryObserver(cache, lifecycle.detailOptions('one'));
  const stopCatalog = catalog.subscribe(() => {});
  const stopDetail = detail.subscribe(() => {});
  const stop = lifecycle.watch();
  t.after(() => {
    stop();
    stopCatalog();
    stopDetail();
    cache.clear();
  });

  await until(() => catalogReads === 1 && detail.getCurrentResult().data === 1);

  // Burst of onCatalog + session.updated coalesces into a single catalog refetch after catalogBatchMs,
  // while the active session detail refreshes immediately at batchMs (0ms).
  stream.settings.onCatalog?.(10);
  stream.send('one', 'session.updated', 11);
  stream.settings.onCatalog?.(12);
  stream.send('one', 'session.updated', 13);

  await until(() => detail.getCurrentResult().data === 2);
  assert.equal(
    catalogReads,
    1,
    'catalog must stay coalesced during catalogBatchMs while detail refreshes immediately',
  );

  await until(() => catalogReads === 2);
  await delay(100);
  assert.equal(catalogReads, 2, 'burst must trigger only one coalesced catalog refetch');

  // Reconnect / onReady resync must bypass catalogBatchMs and refresh immediately.
  const longCatalogCache = new QueryClient();
  const longStream = feed();
  let readyCatalogReads = 0;
  const longLifecycle = createPierLifecycle(
    {
      subscribe: longStream.subscribe,
      list: async () => {
        readyCatalogReads += 1;
        return { sessions: [], issues: [] };
      },
      read: async () => 1,
    },
    longCatalogCache,
    { scope: 'catalog-ready-bypass', batchMs: 0, catalogBatchMs: 5_000 },
  );
  const longCatalog = new QueryObserver(longCatalogCache, longLifecycle.catalogOptions());
  const stopLongCatalog = longCatalog.subscribe(() => {});
  const stopLongWatch = longLifecycle.watch();
  t.after(() => {
    stopLongWatch();
    stopLongCatalog();
    longCatalogCache.clear();
  });

  await until(() => readyCatalogReads === 1);
  longStream.settings.onCatalog?.(20);
  await delay(20);
  assert.equal(readyCatalogReads, 1, 'passive onCatalog waits for 5000ms catalogBatchMs');

  const beforeReady = Date.now();
  longStream.settings.onReady?.(21, false);
  await until(() => readyCatalogReads === 2);
  assert.ok(
    Date.now() - beforeReady < 500,
    'onReady resync must bypass catalogBatchMs and refresh immediately',
  );
});

test('omitting batchMs enables the default 1200ms catalogBatchMs while explicit batchMs stays compact', async (t) => {
  const defaultCache = new QueryClient();
  const defaultStream = feed();
  let defaultCatalogReads = 0;
  const defaultLifecycle = createPierLifecycle(
    {
      subscribe: defaultStream.subscribe,
      list: async () => {
        defaultCatalogReads += 1;
        return { sessions: [], issues: [] };
      },
      read: async () => 1,
    },
    defaultCache,
    { scope: 'catalog-default-window' },
  );
  const defaultObs = new QueryObserver(defaultCache, defaultLifecycle.catalogOptions());
  const stopDefaultObs = defaultObs.subscribe(() => {});
  const stopDefaultWatch = defaultLifecycle.watch();
  t.after(() => {
    stopDefaultWatch();
    stopDefaultObs();
    defaultCache.clear();
  });

  await until(() => defaultCatalogReads === 1);
  defaultStream.settings.onCatalog?.(1);
  defaultStream.settings.onCatalog?.(2);
  await delay(120);
  assert.equal(
    defaultCatalogReads,
    1,
    'default catalogBatchMs (1200ms) must coalesce bursts beyond the 50ms session batch window',
  );

  // Explicit batchMs without catalogBatchMs preserves compact interval for existing callers/tests.
  const compactCache = new QueryClient();
  const compactStream = feed();
  let compactCatalogReads = 0;
  const compactLifecycle = createPierLifecycle(
    {
      subscribe: compactStream.subscribe,
      list: async () => {
        compactCatalogReads += 1;
        return { sessions: [], issues: [] };
      },
      read: async () => 1,
    },
    compactCache,
    { scope: 'catalog-explicit-batch', batchMs: 10 },
  );
  const compactObs = new QueryObserver(compactCache, compactLifecycle.catalogOptions());
  const stopCompactObs = compactObs.subscribe(() => {});
  const stopCompactWatch = compactLifecycle.watch();
  t.after(() => {
    stopCompactWatch();
    stopCompactObs();
    compactCache.clear();
  });

  await until(() => compactCatalogReads === 1);
  compactStream.settings.onCatalog?.(1);
  await until(() => compactCatalogReads === 2);
});

test('initial SSE ready skips redundant catalog resync only with deterministic server revision alignment', async (t) => {
  // 1. Settled prefetch matching ready catalogRevision (no dirty mark) -> 0 duplicate refetch, even if snapshot is old.
  {
    const cache = new QueryClient();
    const stream = feed();
    let reads = 0;
    const lifecycle = createPierLifecycle(
      {
        subscribe: stream.subscribe,
        list: async () => {
          reads += 1;
          return { catalog: { revision: 7 }, sessions: [], issues: [] };
        },
        read: async () => 1,
      },
      cache,
      { scope: 'ready-rev-match', batchMs: 0, catalogBatchMs: 5_000 },
    );
    const obs = new QueryObserver(cache, lifecycle.catalogOptions());
    const stopObs = obs.subscribe(() => {});
    const stopWatch = lifecycle.watch();
    t.after(() => {
      stopWatch();
      stopObs();
      cache.clear();
    });

    await until(() => reads === 1);
    // Simulate an arbitrarily old dataUpdatedAt (>> 1500ms) to prove no wall-clock heuristic is involved.
    const query = cache.getQueryCache().find({ queryKey: lifecycle.keys.catalog, exact: true })!;
    query.state.dataUpdatedAt = Date.now() - 60_000;

    stream.settings.onReady?.(100, false, { catalogRevision: 7 });
    await delay(50);
    assert.equal(reads, 1, 'matching server catalogRevision on initial ready skips resync');

    // Subsequent reconnect ready ALWAYS resyncs even if catalogRevision still equals 7.
    stream.settings.onReady?.(100, false, { catalogRevision: 7 });
    await until(() => reads === 2);
  }

  // 2. Settled prefetch with older catalogRevision than ready baseline -> must resync immediately.
  {
    const cache = new QueryClient();
    const stream = feed();
    let reads = 0;
    const lifecycle = createPierLifecycle(
      {
        subscribe: stream.subscribe,
        list: async () => {
          reads += 1;
          return { catalog: { revision: reads === 1 ? 7 : 8 }, sessions: [], issues: [] };
        },
        read: async () => 1,
      },
      cache,
      { scope: 'ready-rev-stale', batchMs: 0, catalogBatchMs: 5_000 },
    );
    const obs = new QueryObserver(cache, lifecycle.catalogOptions());
    const stopObs = obs.subscribe(() => {});
    const stopWatch = lifecycle.watch();
    t.after(() => {
      stopWatch();
      stopObs();
      cache.clear();
    });

    await until(() => reads === 1);
    stream.settings.onReady?.(101, false, { catalogRevision: 8 });
    await until(() => reads === 2);
  }

  // 3. In-flight prefetch when initial ready arrives: aligned revision -> 0 extra read; older revision -> immediate resync.
  for (const [label, firstRevision, expectedReads] of [
    ['inflight-aligned', 9, 1],
    ['inflight-older', 8, 2],
  ] as const) {
    const cache = new QueryClient();
    const stream = feed();
    let reads = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const lifecycle = createPierLifecycle(
      {
        subscribe: stream.subscribe,
        list: async () => {
          reads += 1;
          if (reads === 1) {
            await firstGate;
            return { catalog: { revision: firstRevision }, sessions: [], issues: [] };
          }
          return { catalog: { revision: 9 }, sessions: [], issues: [] };
        },
        read: async () => 1,
      },
      cache,
      { scope: `ready-${label}`, batchMs: 0, catalogBatchMs: 5_000 },
    );
    const obs = new QueryObserver(cache, lifecycle.catalogOptions());
    const stopObs = obs.subscribe(() => {});
    const stopWatch = lifecycle.watch();
    t.after(() => {
      stopWatch();
      stopObs();
      cache.clear();
    });

    await until(() => reads === 1);
    stream.settings.onReady?.(102, false, { catalogRevision: 9 });
    await delay(20);
    assert.equal(
      reads,
      1,
      `${label}: must not start a duplicate request while prefetch is in-flight`,
    );
    releaseFirst();
    if (expectedReads === 2) {
      await until(() => reads === 2);
    } else {
      await delay(60);
      assert.equal(reads, 1, `${label}: aligned in-flight settlement must skip redundant resync`);
    }
  }

  // 4. Dirty onCatalog before initial ready -> must bypass catalogBatchMs and resync even if revisions match.
  {
    const cache = new QueryClient();
    const stream = feed();
    let reads = 0;
    const lifecycle = createPierLifecycle(
      {
        subscribe: stream.subscribe,
        list: async () => {
          reads += 1;
          return { catalog: { revision: 12 }, sessions: [], issues: [] };
        },
        read: async () => 1,
      },
      cache,
      { scope: 'ready-dirty-before-initial', batchMs: 0, catalogBatchMs: 5_000 },
    );
    const obs = new QueryObserver(cache, lifecycle.catalogOptions());
    const stopObs = obs.subscribe(() => {});
    const stopWatch = lifecycle.watch();
    t.after(() => {
      stopWatch();
      stopObs();
      cache.clear();
    });

    await until(() => reads === 1);
    stream.settings.onCatalog?.(13);
    await delay(20);
    assert.equal(reads, 1, 'passive onCatalog waits for catalogBatchMs');
    const before = Date.now();
    stream.settings.onReady?.(103, false, { catalogRevision: 12 });
    await until(() => reads === 2);
    assert.ok(
      Date.now() - before < 500,
      'dirty catalog before initial ready must resync immediately',
    );
  }
});

test('deferred catalogBatchMs skips redundant refetch when an explicit catalog read already satisfied revision and discovered session', async (t) => {
  const cache = new QueryClient();
  const stream = feed();
  let reads = 0;
  let serverRevision = 1;
  let serverSessions: Array<{ id: string }> = [{ id: 'sess-1' }];
  const lifecycle = createPierLifecycle(
    {
      subscribe: stream.subscribe,
      list: async () => {
        reads += 1;
        return { catalog: { revision: serverRevision }, sessions: [...serverSessions], issues: [] };
      },
      read: async () => 1,
    },
    cache,
    { scope: 'catalog-already-satisfied', batchMs: 0, catalogBatchMs: 80 },
  );
  const obs = new QueryObserver(cache, lifecycle.catalogOptions());
  const stopObs = obs.subscribe(() => {});
  const stopWatch = lifecycle.watch();
  t.after(() => {
    stopWatch();
    stopObs();
    cache.clear();
  });

  await until(() => reads === 1);
  // Simulate pull-to-refresh discovering a new session: daemon emits session.discovered + catalog(2),
  // while the pull-to-refresh invalidation immediately fetches revision 2 containing sess-2.
  serverRevision = 2;
  serverSessions = [{ id: 'sess-2' }, { id: 'sess-1' }];
  stream.send('sess-2', 'session.discovered');
  stream.settings.onCatalog?.(2);
  await cache.invalidateQueries({ queryKey: lifecycle.keys.catalog });
  await until(() => reads === 2);

  // Wait beyond catalogBatchMs (80ms) — deferred drain must NOT issue a redundant 3rd fetch.
  await delay(140);
  assert.equal(reads, 2, 'satisfied deferred catalog timer must not trigger duplicate fetch');

  // A genuinely newer catalog revision without an explicit fetch must still refetch after catalogBatchMs.
  serverRevision = 3;
  serverSessions = [{ id: 'sess-3' }, { id: 'sess-2' }, { id: 'sess-1' }];
  stream.send('sess-3', 'session.discovered');
  stream.settings.onCatalog?.(3);
  await until(() => reads === 3);
});
