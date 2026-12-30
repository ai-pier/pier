import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import {
  isSessionRecordUnread,
  isSessionUnreadByCursor,
  mergeMonotonicReadCursorMaps,
  resolveMaxReadableWatermark,
  resolveReadableSessionWatermark,
  type Adapter,
  type NativeSession,
  type PierEvent,
  type Session,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { createPrincipalStateStore, createSharedEventStream } from '../packages/sdk/src/index.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createPostgresHubStorage } from '../apps/daemon/src/storage/postgres.ts';
import type { SqlExecutor } from '../apps/daemon/src/storage/types.ts';

function openSseReader(url: string, headers: Record<string, string>) {
  const controller = new AbortController();
  let buffer = '';
  const waiters = new Set<() => void>();
  const notify = () => {
    for (const wake of [...waiters]) wake();
  };

  const pump = (async () => {
    try {
      const res = await fetch(url, {
        headers: { Accept: 'text/event-stream', ...headers },
        signal: controller.signal,
      });
      assert.equal(res.status, 200);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          buffer += decoder.decode(value, { stream: true });
          notify();
        }
      }
    } catch {
      // Expected AbortError when close() tears down the SSE stream.
    } finally {
      notify();
    }
  })();

  async function readUntil(
    predicate: (text: string) => boolean,
    timeoutMs = 4_000,
  ): Promise<string> {
    if (predicate(buffer)) return buffer;
    await new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        if (timer) clearTimeout(timer);
        waiters.delete(check);
        resolve();
      };
      const check = () => {
        if (predicate(buffer)) done();
      };
      waiters.add(check);
      timer = setTimeout(done, timeoutMs);
    });
    return buffer;
  }

  return {
    readUntil,
    async close() {
      controller.abort();
      await pump;
    },
  };
}

test('P0-03: Core session-read-state SSOT functions anchor strictly to lastCompletedAt', () => {
  const baseSession: Session = {
    id: 's-1',
    nativeId: 's-1',
    agent: 'codex',
    title: 'Test',
    cwd: '/tmp/work',
    updatedAt: '2026-12-30T10:10:00.000Z',
    recencyAt: '2026-12-30T10:12:00.000Z',
    activity: { state: 'idle' },
  };
  // Without lastCompletedAt, metadata updatedAt/recencyAt never creates a watermark or unread state
  assert.equal(resolveReadableSessionWatermark(baseSession), undefined);
  assert.equal(isSessionRecordUnread(baseSession, {}), false);

  const completed: Session = {
    ...baseSession,
    lastCompletedAt: '2026-12-30T10:05:00.000Z',
  };
  assert.equal(resolveReadableSessionWatermark(completed), '2026-12-30T10:05:00.000Z');
  assert.equal(isSessionRecordUnread(completed, {}), true);
  assert.equal(isSessionRecordUnread(completed, { 's-1': '2026-12-30T10:04:59.000Z' }), true);
  assert.equal(isSessionRecordUnread(completed, { 's-1': '2026-12-30T10:05:00.000Z' }), false);
  assert.equal(
    isSessionUnreadByCursor('2026-12-30T10:06:00.000Z', '2026-12-30T10:05:00.000Z'),
    true,
  );
  assert.equal(
    resolveMaxReadableWatermark('2026-12-30T10:05:00.000Z', '2026-12-30T10:07:00.000Z'),
    '2026-12-30T10:07:00.000Z',
  );

  // Monotonic merge never regresses
  const merged = mergeMonotonicReadCursorMaps(
    { 's-1': '2026-12-30T10:05:00.000Z' },
    { 's-1': '2026-12-30T10:02:00.000Z', 's-2': '2026-12-30T10:03:00.000Z' },
  );
  assert.equal(merged.changed, true);
  assert.equal(merged.cursors['s-1'], '2026-12-30T10:05:00.000Z');
  assert.equal(merged.cursors['s-2'], '2026-12-30T10:03:00.000Z');
});

test('P0-04: SharedEventStream delivers batched session.read_cursors.updated and attention.changed to scoped subscribers', () => {
  let listener: ((event: PierEvent) => void) | undefined;
  const stream = createSharedEventStream({
    subscribe(onEvent) {
      listener = onEvent;
      return () => {
        listener = undefined;
      };
    },
  });

  const receivedB: PierEvent[] = [];
  const receivedZ: PierEvent[] = [];
  const stopB = stream.subscribe((event) => receivedB.push(event), { sessionIds: ['s-b'] });
  const stopZ = stream.subscribe((event) => receivedZ.push(event), { sessionIds: ['s-z'] });

  // Batch read-cursor frame where event.sessionId is only 's-a', but payload.cursors includes 's-b'
  listener?.({
    cursor: 0,
    type: 'session.read_cursors.updated',
    sessionId: 's-a',
    agent: 'pier',
    source: 'snapshot',
    observedAt: '2026-12-30T10:00:00.000Z',
    payload: {
      principalId: 'admin',
      cursors: {
        's-a': '2026-12-30T10:00:00.000Z',
        's-b': '2026-12-30T10:00:05.000Z',
        's-c': '2026-12-30T10:00:10.000Z',
      },
    },
  });
  assert.equal(receivedB.length, 1);
  assert.equal(receivedZ.length, 0);

  // Attention restore-all (no sessionIds) reaches all scoped subscribers
  listener?.({
    cursor: 0,
    type: 'attention.changed',
    sessionId: '',
    agent: 'pier',
    source: 'snapshot',
    observedAt: '2026-12-30T10:00:12.000Z',
    payload: {
      principalId: 'admin',
      revision: 3,
      dismissals: {},
      action: 'restore',
    },
  });
  assert.equal(receivedB.length, 2);
  assert.equal(receivedZ.length, 1);

  stopB();
  stopZ();
  stream.close();
});

test('P0-04 & P0-05: PrincipalStateStore enforces monotonic cursors, revision guards, and principal switch reset', async () => {
  let listener: ((event: PierEvent) => void) | undefined;
  const stream = createSharedEventStream({
    subscribe(onEvent) {
      listener = onEvent;
      return () => {
        listener = undefined;
      };
    },
  });

  let remotePrincipal = 'alice';
  let remoteRevision = 2;
  let remoteDismissals: Record<string, string> = { 's-fail': '2026-12-30T10:00:00.000Z' };
  let remoteCursors: Record<string, string> = { 's-1': '2026-12-30T10:00:00.000Z' };

  const store = createPrincipalStateStore({
    eventStream: stream,
    client: {
      async readPrincipalState() {
        return {
          principalId: remotePrincipal,
          readCursors: remoteCursors,
          attentionDismissals: remoteDismissals,
          attentionRevision: remoteRevision,
          serverNow: '2026-12-30T10:01:00.000Z',
        };
      },
    },
  });

  await store.refresh();
  assert.equal(store.getSnapshot().principalId, 'alice');
  assert.equal(store.getSnapshot().attentionRevision, 2);
  assert.equal(store.getSnapshot().readCursors['s-1'], '2026-12-30T10:00:00.000Z');

  // SSE delivers newer revision 3 (restore) and newer cursor
  listener?.({
    cursor: 0,
    type: 'attention.changed',
    sessionId: 's-fail',
    agent: 'pier',
    source: 'snapshot',
    observedAt: '2026-12-30T10:02:00.000Z',
    payload: {
      principalId: 'alice',
      revision: 3,
      dismissals: {},
      sessionIds: ['s-fail'],
      action: 'restore',
    },
  });
  listener?.({
    cursor: 0,
    type: 'session.read_cursors.updated',
    sessionId: 's-1',
    agent: 'pier',
    source: 'snapshot',
    observedAt: '2026-12-30T10:02:00.000Z',
    payload: {
      principalId: 'alice',
      cursors: { 's-1': '2026-12-30T10:02:00.000Z' },
    },
  });

  assert.equal(store.getSnapshot().attentionRevision, 3);
  assert.deepEqual({ ...store.getSnapshot().attentionDismissals }, {});
  assert.equal(store.getSnapshot().readCursors['s-1'], '2026-12-30T10:02:00.000Z');

  // Stale HTTP refresh (revision 2, older cursor) must NOT regress revision 3 or cursor
  await store.refresh();
  assert.equal(store.getSnapshot().attentionRevision, 3);
  assert.deepEqual({ ...store.getSnapshot().attentionDismissals }, {});
  assert.equal(store.getSnapshot().readCursors['s-1'], '2026-12-30T10:02:00.000Z');

  // Switching principal to bob must cleanly reset alice's cursors and dismissals
  remotePrincipal = 'bob';
  remoteRevision = 1;
  remoteDismissals = { 's-bob': '2026-12-30T10:03:00.000Z' };
  remoteCursors = {};
  await store.refresh();
  assert.equal(store.getSnapshot().principalId, 'bob');
  assert.equal(store.getSnapshot().readCursors['s-1'], undefined);
  assert.deepEqual(
    { ...store.getSnapshot().attentionDismissals },
    {
      's-bob': '2026-12-30T10:03:00.000Z',
    },
  );
  assert.equal(store.getSnapshot().attentionRevision, 1);

  store.dispose();
  stream.close();
});

test('P0-05: SQLite and PGlite symmetric attention revisions + PG concurrent first-write safety', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-principal-sync-journal-'));
  const pg = new PGlite();
  try {
    // 1. SQLite
    const sqliteJournal = new SendJournal(dir);
    try {
      assert.deepEqual(sqliteJournal.attentionDismissalState('alice'), {
        dismissals: {},
        revision: 0,
      });
      const s1 = sqliteJournal.dismissAttentionState(
        [{ sessionId: 's-a', updatedAt: '2026-12-30T10:00:00.000Z' }],
        'alice',
      );
      assert.equal(s1.revision, 1);
      assert.equal(s1.dismissals['s-a'], '2026-12-30T10:00:00.000Z');
      const s2 = sqliteJournal.restoreAttentionState(['s-a'], 'alice');
      assert.equal(s2.revision, 2);
      assert.deepEqual(s2.dismissals, {});
    } finally {
      sqliteJournal.close();
    }

    // 2. PGlite + concurrent first-write for brand-new principal
    const executor: SqlExecutor = {
      query: (sql, params) => pg.query(sql, params as never[] | undefined),
    };
    const pgStorage = createPostgresHubStorage({
      executor,
      schema: 'pier_principal_sync_test',
      stateDir: dir,
    });
    await pgStorage.init();
    const pgJournal = pgStorage.journal;

    assert.deepEqual(await pgJournal.attentionDismissalState!('concurrent-user'), {
      dismissals: {},
      revision: 0,
    });
    const [r1, r2] = await Promise.all([
      pgJournal.dismissAttentionState!(
        [{ sessionId: 's-a', updatedAt: '2026-12-30T10:00:00.000Z' }],
        'concurrent-user',
      ),
      pgJournal.dismissAttentionState!(
        [{ sessionId: 's-b', updatedAt: '2026-12-30T10:01:00.000Z' }],
        'concurrent-user',
      ),
    ]);
    assert.ok(r1.revision >= 1 && r2.revision >= 1);
    const finalPg = await pgJournal.attentionDismissalState!('concurrent-user');
    assert.equal(finalPg.revision, 2);
    assert.equal(finalPg.dismissals['s-a'], '2026-12-30T10:00:00.000Z');
    assert.equal(finalPg.dismissals['s-b'], '2026-12-30T10:01:00.000Z');
    const restoredPg = await pgJournal.restoreAttentionState!(['s-a'], 'concurrent-user');
    assert.equal(restoredPg.revision, 3);
    assert.deepEqual(restoredPg.dismissals, { 's-b': '2026-12-30T10:01:00.000Z' });
    await pgStorage.close();
  } finally {
    await pg.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('P0-04 & P0-05: Real Hub broadcasts attention.changed SSE with principal isolation and survives fresh daemon restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-principal-sync-hub-'));
  const nativeIdA = '11111111-1111-4111-8111-111111111111';
  const sessionA = `codex.S.${nativeIdA}`;
  const nativeA: NativeSession & { lastCompletedAt?: string } = {
    nativeId: nativeIdA,
    title: 'Alpha Session',
    cwd: '/tmp/work',
    updatedAt: '2026-12-30T10:00:00.000Z',
    lastCompletedAt: '2026-12-30T10:00:00.000Z',
    activity: { state: 'failed', since: '2026-12-30T10:00:00.000Z' },
  };

  const startHub = async () => {
    const journal = new SendJournal(dir);
    const events = new EventStore(dir);
    const adapter: Adapter = {
      agent: 'codex',
      async list() {
        return [nativeA];
      },
      async lookup() {
        return nativeA;
      },
      async read() {
        return {
          session: nativeA,
          messages: [{ id: 'm1', role: 'user', text: 'hello' }],
          access: { mode: 'reply' },
          acceptsImages: false,
        };
      },
      async send() {
        return { nativeId: nativeIdA };
      },
    };
    const service = new PierService([{ adapter, source: 'S' }], () => true);
    const app = buildServer({
      service,
      journal,
      events,
      policy: {
        resolvePrincipal(req) {
          const user = req.headers['x-test-user'];
          if (typeof user === 'string' && user) return { id: user, role: 'user' as const };
          return undefined;
        },
        authorizeSession() {
          return true;
        },
      },
    });
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    return { app, journal, events, baseUrl };
  };

  try {
    const hub1 = await startHub();
    try {
      const aliceSse = openSseReader(`${hub1.baseUrl}/api/events`, { 'x-test-user': 'alice' });
      const bobSse = openSseReader(`${hub1.baseUrl}/api/events`, { 'x-test-user': 'bob' });
      try {
        await aliceSse.readUntil((t) => t.includes('event: ready'));
        await bobSse.readUntil((t) => t.includes('event: ready'));

        // Alice marks sessionA read + dismisses failed attention
        const readRes = await hub1.app.inject({
          method: 'POST',
          url: '/api/sessions/read-cursors',
          headers: { 'x-test-user': 'alice' },
          payload: { sessionIds: [sessionA], seenThrough: '2026-12-30T10:00:00.000Z' },
        });
        assert.equal(readRes.statusCode, 200);

        const dismissRes = await hub1.app.inject({
          method: 'POST',
          url: '/api/attention/dismiss',
          headers: { 'x-test-user': 'alice' },
          payload: { items: [{ sessionId: sessionA, updatedAt: '2026-12-30T10:00:00.000Z' }] },
        });
        assert.equal(dismissRes.statusCode, 200);
        assert.equal(dismissRes.json().revision, 1);

        // Alice receives attention.changed SSE; Bob receives nothing
        const aliceBuf = await aliceSse.readUntil(
          (t) => t.includes('"type":"attention.changed"') && t.includes('"revision":1'),
        );
        assert.ok(aliceBuf.includes('"principalId":"alice"'));
        const bobBuf = await bobSse.readUntil(() => false, 250);
        assert.ok(!bobBuf.includes('attention.changed'));
        assert.ok(!bobBuf.includes('session.read_cursors.updated'));

        // Alice restores -> revision 2 broadcast to Alice only
        const restoreRes = await hub1.app.inject({
          method: 'POST',
          url: '/api/attention/restore',
          headers: { 'x-test-user': 'alice' },
          payload: { sessionIds: [sessionA] },
        });
        assert.equal(restoreRes.statusCode, 200);
        assert.equal(restoreRes.json().revision, 2);
        const aliceRestoreBuf = await aliceSse.readUntil((t) => t.includes('"revision":2'));
        assert.ok(aliceRestoreBuf.includes('"action":"restore"'));

        // Re-dismiss before restart so restart verifies both cursors & dismissals persist
        const dismissAgain = await hub1.app.inject({
          method: 'POST',
          url: '/api/attention/dismiss',
          headers: { 'x-test-user': 'alice' },
          payload: { items: [{ sessionId: sessionA, updatedAt: '2026-12-30T10:00:00.000Z' }] },
        });
        assert.equal(dismissAgain.json().revision, 3);
      } finally {
        await Promise.all([aliceSse.close(), bobSse.close()]);
      }
    } finally {
      await hub1.app.close();
      hub1.events.close();
      hub1.journal.close();
    }

    // Fresh Daemon instance on the same SQLite dir: immediately query /api/principal/state WITHOUT list/open
    const hub2 = await startHub();
    try {
      const stateRes = await hub2.app.inject({
        method: 'GET',
        url: '/api/principal/state',
        headers: { 'x-test-user': 'alice' },
      });
      assert.equal(stateRes.statusCode, 200);
      const body = stateRes.json();
      assert.equal(body.principalId, 'alice');
      assert.equal(body.readCursors[sessionA], '2026-12-30T10:00:00.000Z');
      assert.equal(body.attentionDismissals[sessionA], '2026-12-30T10:00:00.000Z');
      assert.equal(body.attentionRevision, 3);

      // Bob remains completely isolated after restart
      const bobState = await hub2.app.inject({
        method: 'GET',
        url: '/api/principal/state',
        headers: { 'x-test-user': 'bob' },
      });
      assert.equal(bobState.statusCode, 200);
      assert.deepEqual(bobState.json().readCursors, {});
      assert.deepEqual(bobState.json().attentionDismissals, {});
      assert.equal(bobState.json().attentionRevision, 0);
    } finally {
      await hub2.app.close();
      hub2.events.close();
      hub2.journal.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
