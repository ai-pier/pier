import assert from 'node:assert/strict';
import test from 'node:test';
import { QueryClient, QueryObserver } from '@tanstack/query-core';
import type {
  CatalogDeltaResponse,
  CatalogPatchEvent,
  Detail,
  HistoryPage,
  LiveConversation,
  Operation,
  PierObservation,
  Session,
  SessionList,
  ToolBody,
} from '@ai-pier/core';
import type { Conversation } from '../src/index.ts';
import { NormalizedCatalogStore, applyCatalogChangesToSnapshot } from '../src/catalog-store.ts';
import { CatalogActivityTracker } from '../src/catalog-reconcile.ts';
import { createPierLifecycle } from '../src/lifecycle.ts';
import type { PierSubscriptionOptions } from '../src/workspace-types.ts';

function makeSession(index: number, overrides: Partial<Session> = {}): Session {
  const id = `codex:s-${String(index).padStart(4, '0')}`;
  return {
    id,
    nativeId: id,
    agent: 'codex',
    cwd: '/tmp/work',
    title: `Session ${index}`,
    updatedAt: `2026-12-30T10:00:${String(index % 60).padStart(2, '0')}.000Z`,
    activity: { state: 'idle', since: '2026-12-30T10:00:00.000Z' },
    ...overrides,
  };
}

test('applyCatalogChangesToSnapshot preserves 100% object references for 3,414 unchanged sessions', () => {
  const total = 3415;
  const sessions = Array.from({ length: total }, (_, i) => makeSession(i));
  const initial: SessionList = {
    catalog: { revision: 100, refreshState: 'fresh' },
    sessions,
    issues: [],
  };

  const targetId = sessions[1700]!.id;
  const updatedTarget: Session = {
    ...sessions[1700]!,
    title: 'Updated title',
    activity: { state: 'running', since: '2026-12-30T10:05:00.000Z' },
  };
  const patch: CatalogPatchEvent = {
    baseRevision: 100,
    revision: 101,
    changes: [
      {
        revision: 101,
        op: 'upsert',
        sessionId: targetId,
        session: updatedTarget,
        recordedAt: '2026-12-30T10:05:00.000Z',
      },
    ],
  };

  const next = applyCatalogChangesToSnapshot(initial, patch);
  assert.ok(next);
  assert.equal(next.catalog?.revision, 101);
  assert.equal(next.sessions.length, total);

  let unchangedReused = 0;
  let changedFound = false;
  const prevById = new Map(initial.sessions.map((s) => [s.id, s]));
  for (const row of next.sessions) {
    const prev = prevById.get(row.id);
    if (row.id === targetId) {
      assert.notEqual(row, prev);
      assert.equal(row.title, 'Updated title');
      assert.equal(row.activity.state, 'running');
      changedFound = true;
    } else {
      assert.equal(row, prev, `unchanged session ${row.id} must retain exact === reference`);
      unchangedReused += 1;
    }
  }
  assert.equal(changedFound, true);
  assert.equal(unchangedReused, 3414);

  // Idempotent replay of the same revision returns exact same snapshot reference
  const replayed = applyCatalogChangesToSnapshot(next, patch);
  assert.equal(replayed, next);

  // Revision gap returns undefined so caller can recover cleanly
  const gapped = applyCatalogChangesToSnapshot(next, {
    baseRevision: 105,
    revision: 106,
    changes: [],
  });
  assert.equal(gapped, undefined);
});

test('NormalizedCatalogStore notifies only affected session subscribers and respects monotonic activity guard', () => {
  const store = new NormalizedCatalogStore();
  const tracker = new CatalogActivityTracker();
  const sessions = Array.from({ length: 200 }, (_, i) => makeSession(i));
  store.loadSnapshot({ catalog: { revision: 10 }, sessions, issues: [] });

  let notifiedTarget = 0;
  let notifiedOther = 0;
  const targetId = sessions[50]!.id;
  const otherId = sessions[51]!.id;
  store.subscribeSession(targetId, () => {
    notifiedTarget += 1;
  });
  store.subscribeSession(otherId, () => {
    notifiedOther += 1;
  });

  // Record a fresher running activity via SSE watermark
  tracker.recordActivityEvent(
    {
      type: 'session.activity',
      source: 'native',
      sessionId: targetId,
      observedAt: '2026-12-30T10:10:00.000Z',
      activity: { state: 'running', since: '2026-12-30T10:10:00.000Z' },
    },
    sessions[50]!.activity,
    1,
  );

  const prevOtherRef = store.getSession(otherId);
  const applied = store.applyChanges(
    {
      baseRevision: 10,
      revision: 11,
      changes: [
        {
          revision: 11,
          op: 'upsert',
          sessionId: targetId,
          // Older idle timestamp must not roll back fresher running activity
          session: {
            ...sessions[50]!,
            title: 'Renamed while running',
            updatedAt: '2026-12-30T10:02:00.000Z',
            activity: { state: 'idle', since: '2026-12-30T10:02:00.000Z' },
          },
          recordedAt: '2026-12-30T10:10:01.000Z',
        },
      ],
    },
    tracker,
  );

  assert.equal(applied, true);
  assert.equal(notifiedTarget, 1);
  assert.equal(notifiedOther, 0);
  assert.equal(store.getSession(otherId), prevOtherRef);
  assert.equal(store.getSession(targetId)?.title, 'Renamed while running');
  assert.equal(store.getSession(targetId)?.activity.state, 'running');
});

test('lifecycle handles transcript.changed surgically without invalidating history, tool-body, or operation queries', async () => {
  const cache = new QueryClient();
  let detailFetches = 0;
  let historyFetches = 0;
  let toolBodyFetches = 0;
  let operationFetches = 0;
  let liveFetches = 0;
  let catalogFetches = 0;

  let emitEvent: ((event: PierObservation) => void) | undefined;
  let subOptions: PierSubscriptionOptions | undefined;

  const sessionId = 'codex:active-1';
  const baseSession = makeSession(1, { id: sessionId, nativeId: sessionId });
  const otherSession = makeSession(2, { id: 'codex:other-2', nativeId: 'codex:other-2' });

  const lifecycle = createPierLifecycle<Detail, SessionList>(
    {
      async list() {
        catalogFetches += 1;
        return {
          catalog: { revision: 20 },
          sessions: [baseSession, otherSession],
          issues: [],
        };
      },
      async read(id) {
        detailFetches += 1;
        return {
          session: { ...baseSession, id },
          access: { mode: 'reply' },
          acceptsImages: false,
          messages: [{ id: 'm1', role: 'assistant', text: `detail-${detailFetches}` }],
          liveVersion: { epoch: 'e1', sequence: 1 },
        };
      },
      async readHistory(): Promise<HistoryPage> {
        historyFetches += 1;
        return { sessionId, messages: [{ id: 'h1', role: 'user', text: 'earlier' }] };
      },
      async readToolBody(): Promise<ToolBody> {
        toolBodyFetches += 1;
        return { output: 'tool-output' };
      },
      async readLive(id): Promise<LiveConversation> {
        liveFetches += 1;
        return {
          sessionId: id,
          version: { epoch: 'e1', sequence: liveFetches },
          messages: [],
        };
      },
      async operation(reqId): Promise<Operation> {
        operationFetches += 1;
        return {
          requestId: reqId,
          sessionId,
          cwd: '/tmp/work',
          kind: 'message',
          recordedAt: '2026-12-30T10:00:00.000Z',
          state: 'completed',
        };
      },
      subscribe(listener, options) {
        emitEvent = listener;
        subOptions = options;
        return () => {};
      },
    },
    cache,
    { scope: 'surgical-test', batchMs: 10 },
  );

  // Mount active observers on catalog, detail, history, tool-body, live, and operation
  await cache.fetchQuery(lifecycle.catalogOptions());
  const detailOpts = lifecycle.detailOptions(sessionId, {
    recentTurns: 4,
    toolBodies: 'on-demand',
  });
  const historyOpts = lifecycle.historyOptions(sessionId, { before: 'c1', turns: 4 });
  const toolBodyOpts = lifecycle.toolBodyOptions(sessionId, {
    turnId: 't1',
    itemId: 'i1',
    revision: 'a'.repeat(64),
  });
  const liveOpts = lifecycle.liveOptions(sessionId);
  const opOpts = lifecycle.operationOptions(sessionId, 'req-1');

  await Promise.all([
    cache.fetchQuery(detailOpts),
    cache.fetchQuery(historyOpts),
    cache.fetchQuery(toolBodyOpts),
    cache.fetchQuery(liveOpts),
    cache.fetchQuery(opOpts),
  ]);

  const unsubs = [
    cache.getQueryCache().find({ queryKey: detailOpts.queryKey })!,
    cache.getQueryCache().find({ queryKey: historyOpts.queryKey })!,
    cache.getQueryCache().find({ queryKey: toolBodyOpts.queryKey })!,
    cache.getQueryCache().find({ queryKey: liveOpts.queryKey })!,
    cache.getQueryCache().find({ queryKey: opOpts.queryKey })!,
  ];
  assert.equal(unsubs.length, 5);

  const stop = lifecycle.watch();
  try {
    // 1. Apply SSE catalog.patch -> zero full catalog refetch, unchanged session keeps === ref
    const beforeCatalog = cache.getQueryData<SessionList>(lifecycle.keys.catalog)!;
    const prevOtherRef = beforeCatalog.sessions.find((s) => s.id === 'codex:other-2');
    subOptions!.onCatalogPatch!({
      baseRevision: 20,
      revision: 21,
      changes: [
        {
          revision: 21,
          op: 'upsert',
          sessionId,
          session: { ...baseSession, title: 'Patched in-place' },
          recordedAt: '2026-12-30T10:02:00.000Z',
        },
      ],
    });
    // Trailing catalog event for same revision 21 should be ignored
    subOptions!.onCatalog!(21);
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(catalogFetches, 1, 'catalog.patch must not trigger full /api/sessions refetch');
    const afterCatalog = cache.getQueryData<SessionList>(lifecycle.keys.catalog)!;
    assert.equal(afterCatalog.catalog?.revision, 21);
    assert.equal(afterCatalog.sessions.find((s) => s.id === sessionId)?.title, 'Patched in-place');
    assert.equal(
      afterCatalog.sessions.find((s) => s.id === 'codex:other-2'),
      prevOtherRef,
    );

    // 2. Emit burst of transcript.changed & tool.updated -> must NOT invalidate history/tool-body/operation
    const historyQuery = cache.getQueryCache().find({ queryKey: historyOpts.queryKey })!;
    const toolBodyQuery = cache.getQueryCache().find({ queryKey: toolBodyOpts.queryKey })!;
    const opQuery = cache.getQueryCache().find({ queryKey: opOpts.queryKey })!;
    const detailQuery = cache.getQueryCache().find({ queryKey: detailOpts.queryKey })!;

    assert.equal(historyQuery.state.isInvalidated, false);
    assert.equal(toolBodyQuery.state.isInvalidated, false);
    assert.equal(opQuery.state.isInvalidated, false);

    emitEvent!({
      type: 'transcript.changed',
      source: 'native',
      sessionId,
      observedAt: '2026-12-30T10:03:00.000Z',
    });
    emitEvent!({
      type: 'tool.updated',
      source: 'native',
      sessionId,
      observedAt: '2026-12-30T10:03:01.000Z',
    });
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(detailQuery.state.isInvalidated, true, 'detail query should be invalidated');
    assert.equal(
      historyQuery.state.isInvalidated,
      false,
      'history query must NOT be invalidated by transcript.changed',
    );
    assert.equal(
      toolBodyQuery.state.isInvalidated,
      false,
      'tool-body query must NOT be invalidated by transcript.changed',
    );
    assert.equal(
      opQuery.state.isInvalidated,
      false,
      'operation query must NOT be invalidated by transcript.changed',
    );
    assert.equal(historyFetches, 1);
    assert.equal(toolBodyFetches, 1);
    assert.equal(operationFetches, 1);
  } finally {
    stop();
    cache.clear();
  }
});

test('[P1-3] SDK refuses revision-advancing empty catalog.patch so revoked sessions trigger full sync', async () => {
  const sKeep = makeSession(1, { id: 'codex:keep', nativeId: 'keep' });
  const sRevoked = makeSession(2, { id: 'codex:revoked', nativeId: 'revoked' });
  const initial: SessionList = {
    catalog: { revision: 10 },
    sessions: [sKeep, sRevoked],
    issues: [],
  };

  // Pure helper fail-closed check
  const emptyAdvancingPatch: CatalogPatchEvent = {
    baseRevision: 10,
    revision: 11,
    changes: [],
  };
  assert.equal(applyCatalogChangesToSnapshot(initial, emptyAdvancingPatch), undefined);

  const norm = new NormalizedCatalogStore();
  norm.loadSnapshot(initial);
  assert.equal(norm.applyChanges(emptyAdvancingPatch), false);
  assert.equal(norm.getSnapshot().revision, 10);

  // End-to-end lifecycle: empty patch at rev 11 must NOT advance cache rev, so trailing
  // onCatalog(11) triggers full list() and removes the revoked session.
  const cache = new QueryClient();
  let listCalls = 0;
  let subOptions: PierSubscriptionOptions | undefined;
  const lifecycle = createPierLifecycle<Detail, SessionList>(
    {
      async list() {
        listCalls += 1;
        return listCalls === 1
          ? initial
          : { catalog: { revision: 11 }, sessions: [sKeep], issues: [] };
      },
      async read(id) {
        return {
          session: makeSession(1, { id, nativeId: id }),
          access: { mode: 'reply' },
          acceptsImages: false,
          messages: [],
        };
      },
      subscribe(_listener, opts) {
        subOptions = opts;
        return () => {};
      },
    },
    cache,
    { scope: 'p1-3-empty-patch', batchMs: 5 },
  );

  const observer = new QueryObserver(cache, lifecycle.catalogOptions());
  const unsub = observer.subscribe(() => {});
  const stop = lifecycle.watch();
  try {
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(listCalls, 1);
    assert.equal(cache.getQueryData<SessionList>(lifecycle.keys.catalog)?.sessions.length, 2);

    subOptions!.onCatalogPatch!(emptyAdvancingPatch);
    subOptions!.onCatalog!(11);
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(listCalls, 2, 'must fall back to authoritative full catalog fetch');
    const finalCatalog = cache.getQueryData<SessionList>(lifecycle.keys.catalog)!;
    assert.equal(finalCatalog.catalog?.revision, 11);
    assert.deepEqual(
      finalCatalog.sessions.map((s) => s.id),
      ['codex:keep'],
    );
  } finally {
    stop();
    unsub();
    cache.clear();
  }
});

test('[P1-6] slow in-flight full catalog response cannot overwrite newer SSE patch, while explicit reset can', async () => {
  const s1 = makeSession(1, { id: 'codex:s1', nativeId: 's1' });
  const sNew = makeSession(2, { id: 'codex:s-new', nativeId: 's-new' });

  // 1. NormalizedCatalogStore monotonic revision guard + explicit reset escape hatch
  const norm = new NormalizedCatalogStore();
  assert.equal(
    norm.loadSnapshot({ catalog: { revision: 11 }, sessions: [s1, sNew], issues: [] }),
    true,
  );
  assert.equal(norm.loadSnapshot({ catalog: { revision: 10 }, sessions: [s1], issues: [] }), false);
  assert.equal(norm.getSnapshot().revision, 11);
  assert.equal(norm.getSession('codex:s-new')?.id, 'codex:s-new');
  assert.equal(
    norm.loadSnapshot(
      { catalog: { revision: 1 }, sessions: [s1], issues: [] },
      { allowRevisionReset: true },
    ),
    true,
  );
  assert.equal(norm.getSnapshot().revision, 1);

  // 2. Lifecycle race: slow list() returning rev 10 lands AFTER SSE applied rev 11 with s-new
  const cache = new QueryClient();
  let listCalls = 0;
  let releaseSlowFetch!: () => void;
  const slowFetchGate = new Promise<void>((resolve) => {
    releaseSlowFetch = resolve;
  });
  let subOptions: PierSubscriptionOptions | undefined;

  const lifecycle = createPierLifecycle<Detail, SessionList>(
    {
      async list() {
        listCalls += 1;
        if (listCalls === 1) {
          return { catalog: { revision: 10 }, sessions: [s1], issues: [] };
        }
        if (listCalls === 2) {
          await slowFetchGate;
          return { catalog: { revision: 10 }, sessions: [s1], issues: [] };
        }
        return { catalog: { revision: 1 }, sessions: [s1], issues: [] };
      },
      async read(id) {
        return {
          session: makeSession(1, { id, nativeId: id }),
          access: { mode: 'reply' },
          acceptsImages: false,
          messages: [],
        };
      },
      subscribe(_listener, opts) {
        subOptions = opts;
        return () => {};
      },
    },
    cache,
    { scope: 'p1-6-monotonic-catalog', batchMs: 5 },
  );

  const observer = new QueryObserver(cache, lifecycle.catalogOptions());
  const unsub = observer.subscribe(() => {});
  const stop = lifecycle.watch();
  try {
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(listCalls, 1);
    assert.equal(cache.getQueryData<SessionList>(lifecycle.keys.catalog)?.catalog?.revision, 10);

    // Kick off a slow full catalog refetch (will return stale rev 10 when released).
    const slowRefetch = cache.refetchQueries({ queryKey: lifecycle.keys.catalog });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(listCalls, 2);

    // While slow full fetch is in flight, SSE delivers rev 11 inserting s-new + trailing catalog(11).
    subOptions!.onCatalogPatch!({
      baseRevision: 10,
      revision: 11,
      changes: [
        {
          revision: 11,
          op: 'upsert',
          sessionId: sNew.id,
          session: sNew,
          recordedAt: '2026-12-30T10:05:00.000Z',
        },
      ],
    });
    subOptions!.onCatalog!(11);
    assert.equal(cache.getQueryData<SessionList>(lifecycle.keys.catalog)?.catalog?.revision, 11);
    assert.ok(
      cache
        .getQueryData<SessionList>(lifecycle.keys.catalog)
        ?.sessions.some((s) => s.id === sNew.id),
    );

    // Now the slow rev 10 response finishes -> MUST NOT overwrite rev 11 or wipe s-new!
    releaseSlowFetch();
    await slowRefetch;
    await new Promise((r) => setTimeout(r, 25));

    const afterSlow = cache.getQueryData<SessionList>(lifecycle.keys.catalog)!;
    assert.equal(afterSlow.catalog?.revision, 11, 'slow rev 10 response must not regress rev 11');
    assert.ok(
      afterSlow.sessions.some((s) => s.id === sNew.id),
      'newly patched session s-new must survive slow full response',
    );

    // Explicit SSE reset=true starts a new catalog generation and accepts rev 1.
    subOptions!.onReady!(0, true, { catalogRevision: 1 });
    await new Promise((r) => setTimeout(r, 40));
    const afterReset = cache.getQueryData<SessionList>(lifecycle.keys.catalog)!;
    assert.equal(afterReset.catalog?.revision, 1);
    assert.deepEqual(
      afterReset.sessions.map((s) => s.id),
      [s1.id],
    );
  } finally {
    releaseSlowFetch();
    stop();
    unsub();
    cache.clear();
  }
});

test('[P1-7] surgical invalidation refreshes parameterized compact conversation queries while preserving history/tool-body/operation', async () => {
  const cache = new QueryClient();
  const sessionId = 'codex:conv-1';
  const baseSession = makeSession(1, { id: sessionId, nativeId: sessionId });
  let convVersion = 1;
  let convReads = 0;
  let historyReads = 0;
  let toolBodyReads = 0;
  let opReads = 0;
  let liveReads = 0;
  let emitEvent: ((event: PierObservation) => void) | undefined;

  const makeConv = (v: number): Conversation => ({
    session: {
      id: sessionId,
      nativeId: sessionId,
      agent: 'codex',
      cwd: '/tmp/work',
      title: `Conv v${v}`,
      updatedAt: '2026-12-30T10:00:00.000Z',
      activity: { state: 'idle' },
    },
    access: { mode: 'reply' },
    exchanges: [],
    hasEarlier: false,
  });

  const lifecycle = createPierLifecycle<Detail, SessionList>(
    {
      async read(id) {
        return {
          session: { ...baseSession, id },
          access: { mode: 'reply' },
          acceptsImages: false,
          messages: [{ id: 'm1', role: 'assistant', text: `v${convVersion}` }],
        };
      },
      async readConversation(_id, { turns, ifRevision }) {
        convReads += 1;
        assert.equal(turns, 3);
        const rev = `rev-${convVersion}`;
        if (ifRevision === rev) return { changed: false as const, revision: rev };
        return { changed: true as const, revision: rev, conversation: makeConv(convVersion) };
      },
      async readHistory(): Promise<HistoryPage> {
        historyReads += 1;
        return { sessionId, messages: [{ id: 'h1', role: 'user', text: 'earlier' }] };
      },
      async readToolBody(): Promise<ToolBody> {
        toolBodyReads += 1;
        return { output: 'tool-out' };
      },
      async operation(requestId): Promise<Operation> {
        opReads += 1;
        return {
          requestId,
          sessionId,
          cwd: '/tmp/work',
          kind: 'message',
          recordedAt: '2026-12-30T10:00:00.000Z',
          state: 'completed',
        };
      },
      async readLive(id): Promise<LiveConversation> {
        liveReads += 1;
        return { sessionId: id, version: { epoch: 'e1', sequence: liveReads }, messages: [] };
      },
      subscribe(listener) {
        emitEvent = listener;
        return () => {};
      },
    },
    cache,
    { scope: 'p1-7-conversation-invalidation', batchMs: 5 },
  );

  // Mount active observers on conversation(sessionId, 3), live, history, tool-body, and operation.
  const convObserver = new QueryObserver(cache, lifecycle.conversationOptions(sessionId, 3));
  const liveObserver = new QueryObserver(cache, lifecycle.liveOptions(sessionId));
  const historyOpts = lifecycle.historyOptions(sessionId, { before: 'c1', turns: 4 });
  const toolBodyOpts = lifecycle.toolBodyOptions(sessionId, {
    turnId: 't1',
    itemId: 'i1',
    revision: 'b'.repeat(64),
  });
  const opOpts = lifecycle.operationOptions(sessionId, 'req-conv-1');

  const unsubConv = convObserver.subscribe(() => {});
  const unsubLive = liveObserver.subscribe(() => {});
  await Promise.all([
    cache.fetchQuery(historyOpts),
    cache.fetchQuery(toolBodyOpts),
    cache.fetchQuery(opOpts),
  ]);
  await new Promise((r) => setTimeout(r, 30));

  const stop = lifecycle.watch();
  try {
    assert.equal(convReads, 1);
    assert.equal(convObserver.getCurrentResult().data?.revision, 'rev-1');

    // 1. transcript.changed -> must refresh parameterized conversation(sessionId, 3)
    convVersion = 2;
    emitEvent!({
      type: 'transcript.changed',
      source: 'native',
      sessionId,
      observedAt: '2026-12-30T10:01:00.000Z',
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(convReads, 2, 'transcript.changed must refetch conversation(id, 3)');
    assert.equal(convObserver.getCurrentResult().data?.revision, 'rev-2');

    // 2. turn.completed -> must refresh parameterized conversation(sessionId, 3)
    convVersion = 3;
    emitEvent!({
      type: 'turn.completed',
      source: 'native',
      sessionId,
      observedAt: '2026-12-30T10:02:00.000Z',
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(convReads, 3, 'turn.completed must refetch conversation(id, 3)');
    assert.equal(convObserver.getCurrentResult().data?.revision, 'rev-3');

    // 3. message.delta with active live -> must refresh BOTH live AND active conversation(id, 3)
    convVersion = 4;
    emitEvent!({
      type: 'message.delta',
      source: 'native',
      sessionId,
      observedAt: '2026-12-30T10:03:00.000Z',
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      convReads,
      4,
      'live delta must prefix-match and refetch active conversation(id, 3)',
    );
    assert.equal(convObserver.getCurrentResult().data?.revision, 'rev-4');
    assert.ok(liveReads >= 2);

    // 4. Surgical guarantee: history, tool-body, and operation remain untouched!
    assert.equal(
      cache.getQueryCache().find({ queryKey: historyOpts.queryKey })!.state.isInvalidated,
      false,
    );
    assert.equal(
      cache.getQueryCache().find({ queryKey: toolBodyOpts.queryKey })!.state.isInvalidated,
      false,
    );
    assert.equal(
      cache.getQueryCache().find({ queryKey: opOpts.queryKey })!.state.isInvalidated,
      false,
    );
    assert.equal(historyReads, 1);
    assert.equal(toolBodyReads, 1);
    assert.equal(opReads, 1);
  } finally {
    stop();
    unsubConv();
    unsubLive();
    cache.clear();
  }
});

test('[R2-P1-6] slow full catalog never rolls back newer same-generation SSE patch while reset waits for authoritative baseline', async () => {
  const s1 = makeSession(1, { id: 'codex:s1', nativeId: 's1' });
  const sNew = makeSession(2, { id: 'codex:s-new-after-reset', nativeId: 's-new-after-reset' });
  const sSameGen = makeSession(3, { id: 'codex:s-same-gen', nativeId: 's-same-gen' });
  const sPostDbReset = makeSession(4, { id: 'codex:s-post-db-reset', nativeId: 's-post-db-reset' });

  const cache = new QueryClient();
  let listCalls = 0;
  let releaseResetBaselineFetch!: () => void;
  const resetBaselineGate = new Promise<void>((resolve) => {
    releaseResetBaselineFetch = resolve;
  });
  let releaseSameGenSlowFetch!: () => void;
  const sameGenSlowFetchGate = new Promise<void>((resolve) => {
    releaseSameGenSlowFetch = resolve;
  });
  let releaseDbResetFetch!: () => void;
  const dbResetFetchGate = new Promise<void>((resolve) => {
    releaseDbResetFetch = resolve;
  });
  let subOptions: PierSubscriptionOptions | undefined;

  const lifecycle = createPierLifecycle<Detail, SessionList>(
    {
      async list() {
        listCalls += 1;
        if (listCalls === 1) {
          return { catalog: { revision: 10 }, sessions: [s1], issues: [] };
        }
        if (listCalls === 2) {
          // Reset baseline fetch reading rev 10 before patch 10->11 lands.
          await resetBaselineGate;
          return { catalog: { revision: 10 }, sessions: [s1], issues: [] };
        }
        if (listCalls === 3) {
          // Follow-up sync converging post-reset dirty rev 11.
          return { catalog: { revision: 11 }, sessions: [s1, sNew], issues: [] };
        }
        if (listCalls === 4) {
          // Slow full fetch within the established generation (rev 11 while patch 11->12 lands).
          await sameGenSlowFetchGate;
          return { catalog: { revision: 11 }, sessions: [s1, sNew], issues: [] };
        }
        if (listCalls === 5) {
          // True DB revision reset (12 -> 1), held in flight while patch 1->2 lands.
          await dbResetFetchGate;
          return { catalog: { revision: 1 }, sessions: [s1], issues: [] };
        }
        return { catalog: { revision: 2 }, sessions: [s1, sPostDbReset], issues: [] };
      },
      async read(id) {
        return {
          session: makeSession(1, { id, nativeId: id }),
          access: { mode: 'reply' },
          acceptsImages: false,
          messages: [],
        };
      },
      subscribe(_listener, opts) {
        subOptions = opts;
        return () => {};
      },
    },
    cache,
    { scope: 'r2-p1-6-reset-window-race', batchMs: 5 },
  );

  const observer = new QueryObserver(cache, lifecycle.catalogOptions());
  const unsub = observer.subscribe(() => {});
  const stop = lifecycle.watch();
  try {
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(listCalls, 1);
    assert.equal(cache.getQueryData<SessionList>(lifecycle.keys.catalog)?.catalog?.revision, 10);

    // 1. SSE reset enters awaiting-reset-baseline state and kicks off baseline list() #2.
    subOptions!.onReady!(500, true, { catalogRevision: 10 });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(listCalls, 2, 'reset must trigger full catalog resync');

    // 2. While awaiting reset baseline, catalog.patch MUST NOT merge onto the invalidated pre-reset cache.
    subOptions!.onCatalogPatch!({
      baseRevision: 10,
      revision: 11,
      changes: [
        {
          revision: 11,
          op: 'upsert',
          sessionId: sNew.id,
          session: sNew,
          recordedAt: '2026-12-30T11:00:00.000Z',
        },
      ],
    });
    subOptions!.onCatalog!(11);
    assert.equal(
      cache.getQueryData<SessionList>(lifecycle.keys.catalog)?.catalog?.revision,
      10,
      'patch must stay blocked until authoritative reset baseline commits',
    );

    // 3. Releasing baseline fetch #2 establishes rev 10 and dirty tracking converges to rev 11.
    releaseResetBaselineFetch();
    await new Promise((r) => setTimeout(r, 50));
    const afterBaselineConverged = cache.getQueryData<SessionList>(lifecycle.keys.catalog)!;
    assert.equal(afterBaselineConverged.catalog?.revision, 11);
    assert.ok(afterBaselineConverged.sessions.some((s) => s.id === sNew.id));

    // 4. Within the established generation, a slow full fetch (rev 11) MUST NOT roll back patch (rev 12).
    const slowSameGen = cache.refetchQueries({ queryKey: lifecycle.keys.catalog });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(listCalls, 4);
    subOptions!.onCatalogPatch!({
      baseRevision: 11,
      revision: 12,
      changes: [
        {
          revision: 12,
          op: 'upsert',
          sessionId: sSameGen.id,
          session: sSameGen,
          recordedAt: '2026-12-30T11:00:30.000Z',
        },
      ],
    });
    assert.equal(cache.getQueryData<SessionList>(lifecycle.keys.catalog)?.catalog?.revision, 12);
    releaseSameGenSlowFetch();
    await slowSameGen;
    const afterSlowSameGen = cache.getQueryData<SessionList>(lifecycle.keys.catalog)!;
    assert.equal(
      afterSlowSameGen.catalog?.revision,
      12,
      'slow full response (rev 11) must NOT roll back newer same-generation patch (rev 12)',
    );
    assert.ok(afterSlowSameGen.sessions.some((s) => s.id === sSameGen.id));

    // 5. Genuine DB revision reset (12 -> 1) with in-flight patch (1 -> 2) converges cleanly to rev 2.
    subOptions!.onReady!(0, true, { catalogRevision: 1 });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(listCalls, 5);
    subOptions!.onCatalogPatch!({
      baseRevision: 1,
      revision: 2,
      changes: [
        {
          revision: 2,
          op: 'upsert',
          sessionId: sPostDbReset.id,
          session: sPostDbReset,
          recordedAt: '2026-12-30T11:01:00.000Z',
        },
      ],
    });
    subOptions!.onCatalog!(2);
    releaseDbResetFetch();
    await new Promise((r) => setTimeout(r, 60));

    const afterTrueDbReset = cache.getQueryData<SessionList>(lifecycle.keys.catalog)!;
    assert.equal(afterTrueDbReset.catalog?.revision, 2);
    assert.deepEqual(
      afterTrueDbReset.sessions.map((s) => s.id),
      [s1.id, sPostDbReset.id],
    );
  } finally {
    releaseResetBaselineFetch();
    releaseSameGenSlowFetch();
    releaseDbResetFetch();
    stop();
    unsub();
    cache.clear();
  }
});

test('[R3-P1-6] DB reset from rev 2 to rev 1 blocks coalesced 1->3 patch until rev 1 baseline commits, purging stale sessions without mixing generations', async () => {
  const sOld1 = makeSession(1, { id: 'codex:old-gen-1', nativeId: 'old-gen-1' });
  const sOld2 = makeSession(2, { id: 'codex:old-gen-2', nativeId: 'old-gen-2' });
  const sNewBase = makeSession(3, { id: 'codex:new-gen-base', nativeId: 'new-gen-base' });
  const sNew3 = makeSession(4, { id: 'codex:new-gen-rev3', nativeId: 'new-gen-rev3' });
  const sNew6 = makeSession(5, { id: 'codex:new-gen-rev6', nativeId: 'new-gen-rev6' });

  // 1. Direct catalog-store guard rejects mismatched baseRevision (1->3 onto rev 2).
  const rev2Snapshot: SessionList = {
    catalog: { revision: 2 },
    sessions: [sOld1, sOld2],
    issues: [],
  };
  const coalesced1to3: CatalogPatchEvent = {
    baseRevision: 1,
    revision: 3,
    changes: [
      {
        revision: 3,
        op: 'upsert',
        sessionId: sNew3.id,
        session: sNew3,
        recordedAt: '2026-12-31T01:00:00.000Z',
      },
    ],
  };
  assert.equal(
    applyCatalogChangesToSnapshot(rev2Snapshot, coalesced1to3),
    undefined,
    'applyCatalogChangesToSnapshot must reject baseRevision=1 patch against rev 2 snapshot',
  );
  const norm = new NormalizedCatalogStore();
  norm.loadSnapshot(rev2Snapshot);
  assert.equal(norm.applyChanges(coalesced1to3), false);
  assert.equal(norm.getSnapshot().revision, 2);

  // 2. End-to-end lifecycle: cache rev 2 -> reset to rev 1 -> in-flight 1->3 patch -> rev 1 baseline -> rev 3 convergence.
  const cache = new QueryClient();
  let listCalls = 0;
  let releaseRev1Baseline!: () => void;
  const rev1BaselineGate = new Promise<void>((resolve) => {
    releaseRev1Baseline = resolve;
  });
  let releaseRev3FollowUp!: () => void;
  const rev3FollowUpGate = new Promise<void>((resolve) => {
    releaseRev3FollowUp = resolve;
  });
  let releaseSilentRegressBaseline!: () => void;
  const silentRegressGate = new Promise<void>((resolve) => {
    releaseSilentRegressBaseline = resolve;
  });
  let subOptions: PierSubscriptionOptions | undefined;

  const lifecycle = createPierLifecycle<Detail, SessionList>(
    {
      async list() {
        listCalls += 1;
        if (listCalls === 1) {
          return rev2Snapshot;
        }
        if (listCalls === 2) {
          // Authoritative full response for rev 1 after DB reset.
          await rev1BaselineGate;
          return { catalog: { revision: 1 }, sessions: [sNewBase], issues: [] };
        }
        if (listCalls === 3) {
          // Follow-up sync converging rev 3 after rev 1 baseline is committed.
          await rev3FollowUpGate;
          return { catalog: { revision: 3 }, sessions: [sNewBase, sNew3], issues: [] };
        }
        if (listCalls === 4) {
          // Authoritative readyCatalogRevision < cachedRevision reset (even when reset=false).
          await silentRegressGate;
          return { catalog: { revision: 1 }, sessions: [sNewBase], issues: [] };
        }
        return { catalog: { revision: 6 }, sessions: [sNewBase, sNew6], issues: [] };
      },
      async read(id) {
        return {
          session: makeSession(1, { id, nativeId: id }),
          access: { mode: 'reply' },
          acceptsImages: false,
          messages: [],
        };
      },
      subscribe(_listener, opts) {
        subOptions = opts;
        return () => {};
      },
    },
    cache,
    { scope: 'r3-p1-6-reset-coalesced-patch', batchMs: 5 },
  );

  const observer = new QueryObserver(cache, lifecycle.catalogOptions());
  const unsub = observer.subscribe(() => {});
  const stop = lifecycle.watch();
  try {
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(listCalls, 1);
    assert.equal(cache.getQueryData<SessionList>(lifecycle.keys.catalog)?.catalog?.revision, 2);

    // DB resets from rev 2 -> rev 1; full list() #2 is in flight.
    subOptions!.onReady!(0, true, { catalogRevision: 1 });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(listCalls, 2);

    // While rev 1 full fetch is in flight, coalesced post-reset patch 1->3 (3 > cached 2) arrives!
    // MUST NOT merge onto old rev 2 cache and MUST NOT clear reset baseline lock!
    subOptions!.onCatalogPatch!(coalesced1to3);
    subOptions!.onCatalog!(3);
    const duringInFlight = cache.getQueryData<SessionList>(lifecycle.keys.catalog)!;
    assert.equal(
      duringInFlight.catalog?.revision,
      2,
      'coalesced 1->3 patch must NOT merge onto pre-reset rev 2 cache',
    );
    assert.equal(
      duringInFlight.sessions.some((s) => s.id === sNew3.id),
      false,
      'post-reset session must NOT be mixed into pre-reset rev 2 snapshot',
    );

    // Release authoritative rev 1 full response -> MUST be accepted (purging sOld1 & sOld2 and installing sNewBase).
    releaseRev1Baseline();
    await new Promise((r) => setTimeout(r, 30));
    const afterRev1Baseline = cache.getQueryData<SessionList>(lifecycle.keys.catalog)!;
    assert.equal(
      afterRev1Baseline.catalog?.revision,
      1,
      'authoritative rev 1 full response must be accepted and establish new generation baseline',
    );
    assert.deepEqual(
      afterRev1Baseline.sessions.map((s) => s.id),
      [sNewBase.id],
      'all old pre-reset sessions must be purged once rev 1 baseline lands',
    );

    // Dirty follow-up sync converges cleanly to rev 3 with both sNewBase and sNew3 (zero stale sessions).
    releaseRev3FollowUp();
    await new Promise((r) => setTimeout(r, 40));
    const afterRev3Sync = cache.getQueryData<SessionList>(lifecycle.keys.catalog)!;
    assert.equal(afterRev3Sync.catalog?.revision, 3);
    assert.deepEqual(
      afterRev3Sync.sessions.map((s) => s.id),
      [sNewBase.id, sNew3.id],
    );

    // 3. Authoritative readyCatalogRevision < cachedRevision (even with reset=false) also locks baseline!
    subOptions!.onReady!(10, false, { catalogRevision: 1 });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(listCalls, 4);
    subOptions!.onCatalogPatch!({
      baseRevision: 1,
      revision: 6,
      changes: [
        {
          revision: 6,
          op: 'upsert',
          sessionId: sNew6.id,
          session: sNew6,
          recordedAt: '2026-12-31T01:05:00.000Z',
        },
      ],
    });
    assert.equal(
      cache.getQueryData<SessionList>(lifecycle.keys.catalog)?.catalog?.revision,
      3,
      'patch 1->6 must stay blocked during authoritative readyCatalogRevision < cachedRevision reset',
    );
    releaseSilentRegressBaseline();
    await new Promise((r) => setTimeout(r, 60));
    const afterSilentReset = cache.getQueryData<SessionList>(lifecycle.keys.catalog)!;
    assert.equal(afterSilentReset.catalog?.revision, 6);
    assert.deepEqual(
      afterSilentReset.sessions.map((s) => s.id),
      [sNewBase.id, sNew6.id],
    );
  } finally {
    releaseRev1Baseline();
    releaseRev3FollowUp();
    releaseSilentRegressBaseline();
    stop();
    unsub();
    cache.clear();
  }
});

test('[R4-7] reset ignores stale full snapshots, rebuilds CatalogActivityTracker on authoritative rev 1 idle baseline, and rejects late pre-reset detail writes', async () => {
  const sessionId = 'codex:s-r4-7';
  const sRunningRev100 = makeSession(1, {
    id: sessionId,
    nativeId: 's-r4-7',
    updatedAt: '2026-12-31T02:00:00.000Z',
    activity: {
      state: 'running',
      since: '2026-12-31T02:00:00.000Z',
      activeTool: 'bash',
      queuedCount: 3,
    },
  });
  const sIdleRev1 = makeSession(1, {
    id: sessionId,
    nativeId: 's-r4-7',
    updatedAt: '2026-12-31T01:30:00.000Z',
    activity: {
      state: 'idle',
      since: '2026-12-31T01:30:00.000Z',
    },
  });
  const sNewPostReset = makeSession(2, {
    id: 'codex:s-r4-7-post',
    nativeId: 's-r4-7-post',
    updatedAt: '2026-12-31T01:32:00.000Z',
    activity: { state: 'idle', since: '2026-12-31T01:32:00.000Z' },
  });

  const cache = new QueryClient();
  let listCalls = 0;
  let readCalls = 0;
  let emitEvent: ((event: PierObservation) => void) | undefined;
  let subOptions: PierSubscriptionOptions | undefined;

  let releaseStaleList!: () => void;
  const staleListGate = new Promise<void>((resolve) => {
    releaseStaleList = resolve;
  });
  let releaseAuthoritativeRev1!: () => void;
  const authoritativeRev1Gate = new Promise<void>((resolve) => {
    releaseAuthoritativeRev1 = resolve;
  });
  let releasePreResetDetail!: () => void;
  const preResetDetailGate = new Promise<void>((resolve) => {
    releasePreResetDetail = resolve;
  });
  let releaseMidResetDetail!: () => void;
  const midResetDetailGate = new Promise<void>((resolve) => {
    releaseMidResetDetail = resolve;
  });

  const lifecycle = createPierLifecycle<Detail, SessionList>(
    {
      async list() {
        listCalls += 1;
        if (listCalls === 1) {
          return {
            catalog: { revision: 100, refreshState: 'fresh' },
            sessions: [sRunningRev100],
            issues: [],
          };
        }
        if (listCalls === 2) {
          // Post-reset stale full snapshot MUST NOT consume pendingReset!
          await staleListGate;
          return {
            catalog: { revision: 1, refreshState: 'stale' },
            sessions: [sRunningRev100],
            issues: [],
          };
        }
        if (listCalls === 3) {
          // Authoritative non-stale rev 1 baseline with session S now idle (lower rev & older timestamp).
          await authoritativeRev1Gate;
          return {
            catalog: { revision: 1, refreshState: 'fresh' },
            sessions: [sIdleRev1],
            issues: [],
          };
        }
        return {
          catalog: { revision: 2, refreshState: 'fresh' },
          sessions: [sIdleRev1, sNewPostReset],
          issues: [],
        };
      },
      async read(id, opts) {
        readCalls += 1;
        if (readCalls === 1) {
          // Initiated BEFORE reset; resolves late AFTER authoritative rev 1 idle baseline commits.
          await preResetDetailGate;
          return {
            session: makeSession(1, {
              id,
              nativeId: 's-r4-7',
              updatedAt: '2026-12-31T02:05:00.000Z',
              activity: {
                state: 'running',
                since: '2026-12-31T02:05:00.000Z',
                activeTool: 'stale-pre-reset-tool',
              },
            }),
            access: { mode: 'reply' },
            acceptsImages: false,
            messages: [],
          };
        }
        if (opts.recentTurns === 9) {
          // Initiated DURING awaiting-baseline window (before epoch 1 committed).
          await midResetDetailGate;
          return {
            session: makeSession(1, {
              id,
              nativeId: 's-r4-7',
              updatedAt: '2026-12-31T02:06:00.000Z',
              activity: { state: 'running', since: '2026-12-31T02:06:00.000Z' },
            }),
            access: { mode: 'reply' },
            acceptsImages: false,
            messages: [],
          };
        }
        // Fresh post-reset detail read initiated AFTER epoch 1 committed.
        return {
          session: makeSession(1, {
            id,
            nativeId: 's-r4-7',
            updatedAt: '2026-12-31T01:40:00.000Z',
            activity: { state: 'waiting-input', since: '2026-12-31T01:40:00.000Z' },
          }),
          access: { mode: 'reply' },
          acceptsImages: false,
          messages: [],
        };
      },
      subscribe(listener, opts) {
        emitEvent = listener;
        subOptions = opts;
        return () => {};
      },
    },
    cache,
    { scope: 'r4-7-reset-activity-and-stale-guard', batchMs: 5 },
  );

  const observer = new QueryObserver(cache, lifecycle.catalogOptions());
  const unsub = observer.subscribe(() => {});
  const stop = lifecycle.watch();
  try {
    // 1. Establish old generation rev 100 running state + high SSE cursor 900 in activityTracker.
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(listCalls, 1);
    assert.equal(cache.getQueryData<SessionList>(lifecycle.keys.catalog)?.catalog?.revision, 100);
    emitEvent!({
      type: 'session.activity',
      source: 'native',
      sessionId,
      cursor: 900,
      observedAt: '2026-12-31T02:01:00.000Z',
      activity: {
        state: 'running',
        since: '2026-12-31T02:01:00.000Z',
        activeTool: 'bash',
        queuedCount: 3,
      },
    });
    assert.equal(
      cache.getQueryData<SessionList>(lifecycle.keys.catalog)?.sessions[0]?.activity.state,
      'running',
    );

    // 2. Start a slow detail read BEFORE reset (held in flight until after rev 1 commits).
    const preResetDetailPromise = cache.fetchQuery(lifecycle.detailOptions(sessionId, 5));
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(readCalls, 1);

    // 3. Trigger catalog reset (rev 100 -> rev 1). Baseline fetch #2 starts and returns refreshState: 'stale'.
    subOptions!.onReady!(0, true, { catalogRevision: 1 });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(listCalls, 2);

    // Also start a detail read while awaiting baseline (before rev 1 commits).
    const midResetDetailPromise = cache.fetchQuery(lifecycle.detailOptions(sessionId, 9));
    await new Promise((r) => setTimeout(r, 10));

    releaseStaleList();
    await new Promise((r) => setTimeout(r, 30));

    // Verify stale full response did NOT overwrite rev 100 cache and did NOT consume pendingReset!
    const afterStale = cache.getQueryData<SessionList>(lifecycle.keys.catalog)!;
    assert.equal(
      afterStale.catalog?.revision,
      100,
      'stale full response must be rejected and preserve cached revision until authoritative sync',
    );
    // Prove pendingReset is STILL active: a post-reset catalog.patch (1->2) must still be blocked!
    subOptions!.onCatalogPatch!({
      baseRevision: 1,
      revision: 2,
      changes: [
        {
          revision: 2,
          op: 'upsert',
          sessionId: sNewPostReset.id,
          session: sNewPostReset,
          recordedAt: '2026-12-31T01:32:00.000Z',
        },
      ],
    });
    assert.equal(
      cache
        .getQueryData<SessionList>(lifecycle.keys.catalog)
        ?.sessions.some((s) => s.id === sNewPostReset.id),
      false,
      'pendingReset must remain active after refreshState=stale so incremental patches stay blocked',
    );

    // 4. Authoritative non-stale rev 1 response arrives with session S now idle!
    // (Triggered by the blocked patch scheduling a catalog sync -> listCalls === 3.)
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(listCalls, 3);
    releaseAuthoritativeRev1();
    await new Promise((r) => setTimeout(r, 30));

    // Wait for list #3 (rev 1) to commit, note dirty follow-up list #4 (rev 2) may also converge cleanly.
    const afterAuthoritative = cache.getQueryData<SessionList>(lifecycle.keys.catalog)!;
    const revAfterCommit = afterAuthoritative.catalog?.revision;
    assert.ok(
      revAfterCommit === 1 || revAfterCommit === 2,
      `expected post-reset revision 1 or converged 2, got ${String(revAfterCommit)}`,
    );
    const sessionAfterReset = afterAuthoritative.sessions.find((s) => s.id === sessionId);
    assert.ok(sessionAfterReset, 'session S must exist in new generation catalog');
    assert.equal(
      sessionAfterReset.activity.state,
      'idle',
      'rebuilt CatalogActivityTracker must accept rev 1 idle state instead of keeping old rev 100 running state',
    );
    assert.equal(
      sessionAfterReset.activity.queuedCount,
      undefined,
      'old-generation auxiliary activity fields must not bleed into reset baseline',
    );

    // 5. Release BOTH late pre-reset detail AND mid-reset detail (both carrying newer running timestamps!).
    releasePreResetDetail();
    releaseMidResetDetail();
    await Promise.all([preResetDetailPromise, midResetDetailPromise]);

    const afterLateDetails = cache.getQueryData<SessionList>(lifecycle.keys.catalog)!;
    assert.equal(
      afterLateDetails.sessions.find((s) => s.id === sessionId)?.activity.state,
      'idle',
      'late pre-reset and mid-reset detail responses MUST NOT write back into new catalog baseline',
    );

    // 6. Prove activityTracker itself was NOT poisoned by old cursor 900 or late detail (02:05):
    // a new-generation low-cursor SSE (cursor: 2, 01:35) MUST be accepted immediately!
    emitEvent!({
      type: 'session.activity',
      source: 'native',
      sessionId,
      cursor: 2,
      observedAt: '2026-12-31T01:35:00.000Z',
      activity: { state: 'waiting-approval', since: '2026-12-31T01:35:00.000Z' },
    });
    assert.equal(
      cache
        .getQueryData<SessionList>(lifecycle.keys.catalog)
        ?.sessions.find((s) => s.id === sessionId)?.activity.state,
      'waiting-approval',
      'new-generation low-cursor SSE must be accepted once old tracker state is cleared and unpoisoned',
    );

    // 7. A fresh post-reset detail read initiated AFTER baseline commit CAN update the catalog normally.
    await cache.fetchQuery(lifecycle.detailOptions(sessionId, 12));
    assert.equal(
      cache
        .getQueryData<SessionList>(lifecycle.keys.catalog)
        ?.sessions.find((s) => s.id === sessionId)?.activity.state,
      'waiting-input',
      'fresh post-reset detail read must patch the new generation catalog normally',
    );
  } finally {
    releaseStaleList();
    releaseAuthoritativeRev1();
    releasePreResetDetail();
    releaseMidResetDetail();
    stop();
    unsub();
    cache.clear();
  }
});

test('R1 P1-15: runCatalogQueryRead rejects dirty listDelta commit across revision_reset and preserves in-flight activity/queue/patch mutations', async () => {
  // Part A: listDelta in flight when SSE delivers `catalog.patch { fullSyncRequired: true, reason: 'revision_reset' }`
  const sOld1 = makeSession(1, { id: 'codex:old-1', nativeId: 'old-1', title: 'Old 1' });
  const sOld2 = makeSession(2, { id: 'codex:old-2', nativeId: 'old-2', title: 'Old 2' });
  const sNewBase = makeSession(3, {
    id: 'codex:new-base',
    nativeId: 'new-base',
    title: 'New Base',
  });

  const cacheA = new QueryClient();
  let listCallsA = 0;
  let deltaCallsA = 0;
  let subOptionsA: PierSubscriptionOptions | undefined;
  let releaseDeltaA!: () => void;
  const deltaGateA = new Promise<void>((resolve) => {
    releaseDeltaA = resolve;
  });

  const lifecycleA = createPierLifecycle<Detail, SessionList>(
    {
      async list() {
        listCallsA += 1;
        if (listCallsA === 1) {
          return { catalog: { revision: 10 }, sessions: [sOld1, sOld2], issues: [] };
        }
        return { catalog: { revision: 1 }, sessions: [sNewBase], issues: [] };
      },
      async listDelta(sinceRevision): Promise<CatalogDeltaResponse> {
        deltaCallsA += 1;
        await deltaGateA;
        return {
          mode: 'delta',
          baseRevision: sinceRevision,
          revision: sinceRevision + 1,
          hasMore: false,
          changes: [
            {
              revision: sinceRevision + 1,
              op: 'upsert',
              sessionId: sOld1.id,
              session: { ...sOld1, title: 'Dirty Pre-Reset Delta Update' },
              recordedAt: '2026-12-31T02:00:00.000Z',
            },
          ],
        };
      },
      async read(id) {
        return {
          session: makeSession(1, { id, nativeId: id }),
          access: { mode: 'reply' },
          acceptsImages: false,
          messages: [],
        };
      },
      subscribe(_listener, opts) {
        subOptionsA = opts;
        return () => {};
      },
    },
    cacheA,
    { scope: 'r1-p1-15-delta-reset', batchMs: 5, catalogBatchMs: 5 },
  );

  const obsA = new QueryObserver(cacheA, lifecycleA.catalogOptions());
  const unsubA = obsA.subscribe(() => {});
  const stopA = lifecycleA.watch();
  try {
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(listCallsA, 1);
    assert.equal(cacheA.getQueryData<SessionList>(lifecycleA.keys.catalog)?.catalog?.revision, 10);

    // Trigger a delta sync via catalog gap/revision notification -> listDelta(10) starts and blocks on deltaGateA.
    subOptionsA!.onCatalog!(11);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(deltaCallsA, 1);

    // While listDelta(10) is in flight, SSE pushes revision_reset!
    subOptionsA!.onCatalogPatch!({
      baseRevision: 0,
      revision: 1,
      changes: [],
      fullSyncRequired: true,
      reason: 'revision_reset',
    });

    // Release the pre-reset listDelta(10) -> 11 response; it MUST be rejected so it never overwrites
    // the reset state or blocks the authoritative rev 1 full sync.
    releaseDeltaA();
    await new Promise((r) => setTimeout(r, 50));

    const converged = cacheA.getQueryData<SessionList>(lifecycleA.keys.catalog)!;
    assert.equal(
      converged.catalog?.revision,
      1,
      'stale pre-reset delta rev 11 must be rejected and replaced by authoritative rev 1 baseline',
    );
    assert.deepEqual(
      converged.sessions.map((s) => s.id),
      [sNewBase.id],
      'all pre-reset sessions must be purged cleanly after revision_reset',
    );
    assert.ok(listCallsA >= 2, 'full list() must execute to establish post-reset baseline');
  } finally {
    releaseDeltaA();
    stopA();
    unsubA();
    cacheA.clear();
  }

  // Part B: listDelta in flight while SSE pushes session.activity, session.queue.changed, and catalog.patch
  const s1 = makeSession(1, {
    id: 'codex:s1',
    nativeId: 's1',
    title: 'S1',
    updatedAt: '2026-12-31T03:00:00.000Z',
    activity: { state: 'idle', since: '2026-12-31T03:00:00.000Z' },
  });
  const s2 = makeSession(2, {
    id: 'codex:s2',
    nativeId: 's2',
    title: 'S2',
    updatedAt: '2026-12-31T03:00:01.000Z',
    activity: { state: 'idle', since: '2026-12-31T03:00:01.000Z' },
  });
  const s3 = makeSession(3, {
    id: 'codex:s3',
    nativeId: 's3',
    title: 'S3',
    updatedAt: '2026-12-31T03:00:02.000Z',
    activity: { state: 'idle', since: '2026-12-31T03:00:02.000Z' },
  });

  const cacheB = new QueryClient();
  let emitEventB: ((ev: PierObservation) => void) | undefined;
  let subOptionsB: PierSubscriptionOptions | undefined;
  let deltaCallsB = 0;
  let releaseDeltaB1!: () => void;
  const deltaGateB1 = new Promise<void>((resolve) => {
    releaseDeltaB1 = resolve;
  });
  let releaseDeltaB2!: () => void;
  const deltaGateB2 = new Promise<void>((resolve) => {
    releaseDeltaB2 = resolve;
  });

  const lifecycleB = createPierLifecycle<Detail, SessionList>(
    {
      async list() {
        return { catalog: { revision: 10 }, sessions: [s1, s2, s3], issues: [] };
      },
      async listDelta(sinceRevision): Promise<CatalogDeltaResponse> {
        deltaCallsB += 1;
        if (deltaCallsB === 1) {
          await deltaGateB1;
          return {
            mode: 'delta',
            baseRevision: sinceRevision,
            revision: 11,
            hasMore: false,
            changes: [
              {
                revision: 11,
                op: 'upsert',
                sessionId: s3.id,
                // Server delta updates s3 title without carrying ephemeral live queuedCount
                session: { ...s3, title: 'S3 Delta Title' },
                recordedAt: '2026-12-31T03:00:10.000Z',
              },
            ],
          };
        }
        await deltaGateB2;
        // Coalesced delta 11 -> 13 while SSE already applied patch 11 -> 12
        return {
          mode: 'delta',
          baseRevision: sinceRevision,
          revision: 13,
          hasMore: false,
          changes: [
            {
              revision: 12,
              op: 'upsert',
              sessionId: s1.id,
              session: { ...s1, title: 'S1 Patch 12' },
              recordedAt: '2026-12-31T03:01:00.000Z',
            },
            {
              revision: 13,
              op: 'upsert',
              sessionId: s2.id,
              session: { ...s2, title: 'S2 Delta 13' },
              recordedAt: '2026-12-31T03:01:05.000Z',
            },
          ],
        };
      },
      async read(id) {
        return {
          session: makeSession(1, { id, nativeId: id }),
          access: { mode: 'reply' },
          acceptsImages: false,
          messages: [],
        };
      },
      subscribe(listener, opts) {
        emitEventB = listener;
        subOptionsB = opts;
        return () => {};
      },
    },
    cacheB,
    { scope: 'r1-p1-15-delta-inflight-mutations', batchMs: 5, catalogBatchMs: 5 },
  );

  const obsB = new QueryObserver(cacheB, lifecycleB.catalogOptions());
  const unsubB = obsB.subscribe(() => {});
  const stopB = lifecycleB.watch();
  try {
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(cacheB.getQueryData<SessionList>(lifecycleB.keys.catalog)?.catalog?.revision, 10);

    // 1. Kick off delta 10 -> 11; while in flight, apply live session.activity + session.queue.changed at rev 10.
    subOptionsB!.onCatalog!(11);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(deltaCallsB, 1);

    emitEventB!({
      type: 'session.activity',
      source: 'native',
      sessionId: s1.id,
      cursor: 42,
      observedAt: '2026-12-31T03:05:00.000Z',
      activity: { state: 'running', since: '2026-12-31T03:05:00.000Z', activeTool: 'bash' },
    });
    emitEventB!({
      type: 'session.queue.changed',
      source: 'native',
      sessionId: s2.id,
      payload: { queuedCount: 2 },
    });
    emitEventB!({
      type: 'session.queue.changed',
      source: 'native',
      sessionId: s3.id,
      payload: { queuedCount: 3 },
    });

    releaseDeltaB1();
    await new Promise((r) => setTimeout(r, 35));

    const afterDelta1 = cacheB.getQueryData<SessionList>(lifecycleB.keys.catalog)!;
    assert.equal(afterDelta1.catalog?.revision, 11);
    assert.equal(
      afterDelta1.sessions.find((s) => s.id === s1.id)?.activity.state,
      'running',
      'in-flight session.activity on untouched session must NOT be rolled back by delta commit',
    );
    assert.equal(
      afterDelta1.sessions.find((s) => s.id === s2.id)?.activity.queuedCount,
      2,
      'in-flight session.queue.changed on untouched session must NOT be rolled back by delta commit',
    );
    const s3After1 = afterDelta1.sessions.find((s) => s.id === s3.id)!;
    assert.equal(s3After1.title, 'S3 Delta Title');
    assert.equal(
      s3After1.activity.queuedCount,
      3,
      'in-flight session.queue.changed on delta-upserted session must be preserved',
    );

    // 2. Kick off delta 11 -> 13; while in flight, SSE catalog.patch advances cache 11 -> 12 (bumping mutationToken)
    //    AND a live session.activity sets s1 to waiting-approval! Replaying only (12, 13] onto latestCached must
    //    NOT replay s1@12 (idle) and must preserve s1 waiting-approval + s2 queuedCount + s2 title.
    subOptionsB!.onCatalog!(13);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(deltaCallsB, 2);

    subOptionsB!.onCatalogPatch!({
      baseRevision: 11,
      revision: 12,
      changes: [
        {
          revision: 12,
          op: 'upsert',
          sessionId: s1.id,
          session: {
            ...s1,
            title: 'S1 Patch 12',
            activity: { state: 'running', since: '2026-12-31T03:05:00.000Z', activeTool: 'bash' },
          },
          recordedAt: '2026-12-31T03:05:01.000Z',
        },
      ],
    });
    assert.equal(cacheB.getQueryData<SessionList>(lifecycleB.keys.catalog)?.catalog?.revision, 12);
    emitEventB!({
      type: 'session.activity',
      source: 'native',
      sessionId: s1.id,
      cursor: 43,
      observedAt: '2026-12-31T03:06:00.000Z',
      activity: { state: 'waiting-approval', since: '2026-12-31T03:06:00.000Z' },
    });

    releaseDeltaB2();
    await new Promise((r) => setTimeout(r, 35));

    const afterDelta2 = cacheB.getQueryData<SessionList>(lifecycleB.keys.catalog)!;
    assert.equal(afterDelta2.catalog?.revision, 13);
    assert.equal(afterDelta2.sessions.find((s) => s.id === s1.id)?.title, 'S1 Patch 12');
    assert.equal(
      afterDelta2.sessions.find((s) => s.id === s1.id)?.activity.state,
      'waiting-approval',
      'in-flight activity state must remain preserved across coalesced delta + concurrent catalog.patch',
    );
    const s2After2 = afterDelta2.sessions.find((s) => s.id === s2.id)!;
    assert.equal(s2After2.title, 'S2 Delta 13');
    assert.equal(s2After2.activity.queuedCount, 2);
  } finally {
    releaseDeltaB1();
    releaseDeltaB2();
    stopB();
    unsubB();
    cacheB.clear();
  }
});
