import assert from 'node:assert/strict';
import test from 'node:test';
import { QueryClient } from '@tanstack/query-core';
import type {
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
