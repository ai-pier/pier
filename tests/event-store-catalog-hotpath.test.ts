import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { NativeObserver } from '../apps/daemon/src/observer.ts';
import type { Adapter, NativeSession, Session, SessionList } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';

function makeSession(i: number, overrides: Partial<Session> = {}): Session {
  return {
    id: `codex.src.sess${i}`,
    nativeId: `sess${i}`,
    title: `Session ${i}`,
    cwd: `/workspaces/project-${i % 4}`,
    agent: 'codex',
    updatedAt: new Date(Date.now() - i * 1000).toISOString(),
    activity: { state: 'idle' },
    ...overrides,
  } as Session;
}

function listOf(sessions: Session[]): SessionList {
  return { sessions, issues: [] };
}

interface StoreInternals {
  db: DatabaseSync;
}

function withCatalogStore(fn: (store: EventStore, db: DatabaseSync, dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'pier-catalog-hotpath-'));
  const store = new EventStore(dir);
  try {
    const db = (store as unknown as StoreInternals).db;
    db.exec("INSERT OR IGNORE INTO sources(agent) VALUES('codex')");
    fn(store, db, dir);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function revision(db: DatabaseSync): number {
  const row = db.prepare("SELECT value FROM event_settings WHERE key='catalog_revision'").get() as
    | { value: string }
    | undefined;
  return Number(row?.value ?? 0);
}

test('identical steady catalogs neither bump revision nor re-prepare upsert statements', () => {
  withCatalogStore((store, db) => {
    const sessions = [makeSession(0), makeSession(1), makeSession(2)];
    const visible = () => true;

    const origPrepare = db.prepare.bind(db);
    let upsertPrepares = 0;
    db.prepare = ((sql: string) => {
      if (sql.includes('INSERT INTO observed') || sql.includes('INSERT INTO local_catalog'))
        upsertPrepares += 1;
      return origPrepare(sql);
    }) as typeof db.prepare;

    store.catalog(listOf(sessions), visible, ['codex'], { mode: 'indexed', request: 1 });
    const afterFirst = revision(db);
    assert.ok(afterFirst > 0);
    // First scan compiles each cached upsert once.
    assert.equal(upsertPrepares, 2);

    store.catalog(listOf(sessions), visible, ['codex'], { mode: 'indexed', request: 2 });
    assert.equal(upsertPrepares, 2, 'steady scans reuse cached prepared statements');
    assert.equal(revision(db), afterFirst, 'unchanged catalog must not bump catalog_revision');

    store.catalog(listOf(sessions), visible, ['codex'], { mode: 'indexed', request: 3 });
    assert.equal(upsertPrepares, 2);
    assert.equal(revision(db), afterFirst);
  });
});

test('observed upsert guard preserves state, wait signature and pending escalation semantics', () => {
  withCatalogStore((store, db) => {
    const visible = () => true;
    const idle = makeSession(0);
    store.catalog(listOf([idle]), visible, ['codex'], { mode: 'indexed', request: 1 });

    const readRow = () =>
      db
        .prepare('SELECT state,wait_signature,pending,summary FROM observed WHERE id=?')
        .get(idle.id) as {
        state: string;
        wait_signature: string;
        pending: number;
        summary: string;
      };

    // A freshly discovered session is armed for its first history collection;
    // `detail()` then drains the work exactly as the observer loop does.
    assert.equal(readRow().pending, 1);
    db.prepare('UPDATE observed SET seen=1,pending=0,fresh=0 WHERE id=?').run(idle.id);
    const idleRow = readRow();
    assert.equal(idleRow.state, 'idle');
    assert.equal(idleRow.pending, 0);

    // An identical scan is a no-op for the row.
    store.catalog(listOf([{ ...idle }]), visible, ['codex'], {
      mode: 'indexed',
      request: 2,
    });
    assert.deepEqual(readRow(), idleRow);

    // Running state escalates pending to 1 and updates state.
    const working = makeSession(0, { activity: { state: 'running' } });
    store.catalog(listOf([working]), visible, ['codex'], { mode: 'indexed', request: 3 });
    const workingRow = readRow();
    assert.equal(workingRow.state, 'running');
    assert.equal(workingRow.pending, 1);

    // Repeated running scans re-escalate pending even after a drain (max escalation must not be lost).
    db.prepare('UPDATE observed SET pending=0 WHERE id=?').run(idle.id);
    store.catalog(listOf([{ ...working }]), visible, ['codex'], {
      mode: 'indexed',
      request: 4,
    });
    assert.equal(readRow().pending, 1);
    assert.equal(readRow().state, 'running');

    // Returning idle with a changed summary re-arms pending for history collection.
    const settled = makeSession(0, {
      activity: { state: 'idle' },
      updatedAt: new Date(Date.now() + 60_000).toISOString(),
    });
    store.catalog(listOf([settled]), visible, ['codex'], { mode: 'indexed', request: 5 });
    const settledRow = readRow();
    assert.equal(settledRow.state, 'idle');
    assert.equal(settledRow.pending, 1, 'summary change must still mark the session pending');
    assert.notEqual(settledRow.summary, workingRow.summary);
  });
});

test('wait signature changes are persisted even when state stays idle', () => {
  withCatalogStore((store, db) => {
    const visible = () => true;
    const base = makeSession(0);
    store.catalog(listOf([base]), visible, ['codex'], { mode: 'indexed', request: 1 });
    const before = db.prepare('SELECT wait_signature FROM observed WHERE id=?').get(base.id) as {
      wait_signature: string;
    };
    assert.equal(before.wait_signature, '');

    const waiting = makeSession(0, {
      activity: {
        state: 'idle',
        waiting: [{ kind: 'task', id: 'wait-1', since: new Date().toISOString() }],
      },
    });
    store.catalog(listOf([waiting]), visible, ['codex'], { mode: 'indexed', request: 2 });
    const after = db
      .prepare('SELECT wait_signature,pending FROM observed WHERE id=?')
      .get(base.id) as { wait_signature: string; pending: number };
    assert.notEqual(after.wait_signature, '');
    assert.equal(after.pending, 1);
  });
});

test('indexed scan preserves visible sessions omitted from partial index while reconcile removes them', () => {
  withCatalogStore((store, db) => {
    const visible = () => true;
    const s0 = makeSession(0);
    const s1 = makeSession(1);

    // Full reconciliation discovers both sessions and populates marks + history_checkpoints for s1.
    store.catalog(listOf([s0, s1]), visible, ['codex'], { mode: 'reconcile', request: 1 });
    store.detail(
      {
        session: s1,
        access: { mode: 'reply' },
        acceptsImages: false,
        messages: [{ id: 'm-1', turnId: 't-1', role: 'assistant', text: 'kept baseline' }],
      },
      { turns: [{ id: 't-1', revision: '1' }], readTurns: ['t-1'] },
    );

    const revBeforeIndexed = revision(db);
    const cursorBeforeIndexed = store.bounds().last;

    // Partial indexed scan omits s1: s1 is still visible and MUST NOT be removed or lose its baseline.
    store.catalog(listOf([s0]), visible, ['codex'], { mode: 'indexed', request: 1 });

    assert.equal(store.known(s1.id), true, 'indexed scan must not evict visible missing session');
    assert.equal(revision(db), revBeforeIndexed, 'indexed omission must not bump catalog_revision');
    assert.deepEqual(
      store.page(cursorBeforeIndexed).filter((r) => r.event.type === 'session.removed'),
      [],
      'indexed scan must not emit session.removed for visible missing sessions',
    );
    const markCount = db
      .prepare('SELECT COUNT(*) AS cnt FROM marks WHERE session=?')
      .get(s1.id) as {
      cnt: number;
    };
    const cpCount = db
      .prepare('SELECT COUNT(*) AS cnt FROM history_checkpoints WHERE session=?')
      .get(s1.id) as { cnt: number };
    assert.equal(markCount.cnt, 1, 'marks baseline must remain intact across indexed scan');
    assert.equal(cpCount.cnt, 1, 'history_checkpoints must remain intact across indexed scan');
    assert.deepEqual(
      store
        .catalogAfter(0)
        ?.list.sessions.map((s) => s.id)
        .sort(),
      [s0.id, s1.id].sort(),
    );

    // Full reconcile scan omitting s1 DOES remove it and emit session.removed.
    const cursorBeforeReconcile = store.bounds().last;
    store.catalog(listOf([s0]), visible, ['codex'], { mode: 'reconcile', request: 2 });

    assert.equal(store.known(s1.id), false, 'reconcile must remove truly vanished sessions');
    assert.equal(
      store
        .page(cursorBeforeReconcile)
        .some((r) => r.event.type === 'session.removed' && r.event.sessionId === s1.id),
      true,
      'reconcile must emit session.removed',
    );
    const marksAfterReconcile = db
      .prepare('SELECT COUNT(*) AS cnt FROM marks WHERE session=?')
      .get(s1.id) as { cnt: number };
    assert.equal(marksAfterReconcile.cnt, 0);
    assert.deepEqual(
      store.catalogAfter(0)?.list.sessions.map((s) => s.id),
      [s0.id],
    );
  });
});

test('indexed scan still immediately cleans up sessions whose visibility was revoked', () => {
  withCatalogStore((store, db) => {
    const s0 = makeSession(0);
    const s1 = makeSession(1);
    const s2 = makeSession(2);

    store.catalog(listOf([s0, s1, s2]), () => true, ['codex'], { mode: 'reconcile', request: 1 });
    for (const s of [s1, s2]) {
      store.detail(
        {
          session: s,
          access: { mode: 'reply' },
          acceptsImages: false,
          messages: [{ id: `msg-${s.id}`, turnId: 't-1', role: 'assistant', text: 'secret' }],
        },
        { turns: [{ id: 't-1', revision: '1' }], readTurns: ['t-1'] },
      );
    }

    const revBefore = revision(db);
    // Revoke visibility for both s1 (omitted from indexed list) and s2 (present in indexed list).
    store.catalog(listOf([s0, s2]), (id) => id === s0.id, ['codex'], {
      mode: 'indexed',
      request: 1,
    });

    assert.equal(store.known(s0.id), true);
    assert.equal(store.known(s1.id), false, 'revoked omitted session must be purged under indexed');
    assert.equal(store.known(s2.id), false, 'revoked present session must be purged under indexed');
    assert.ok(revision(db) > revBefore, 'visibility cleanup must bump catalog_revision');
    assert.deepEqual(
      store.catalogAfter(0)?.list.sessions.map((s) => s.id),
      [s0.id],
    );
    for (const id of [s1.id, s2.id]) {
      const marks = db.prepare('SELECT COUNT(*) AS cnt FROM marks WHERE session=?').get(id) as {
        cnt: number;
      };
      const cps = db
        .prepare('SELECT COUNT(*) AS cnt FROM history_checkpoints WHERE session=?')
        .get(id) as { cnt: number };
      assert.equal(marks.cnt, 0);
      assert.equal(cps.cnt, 0);
    }
  });
});

test('indexed scan immediately purges sessions whose cwd moved outside allowed directories', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-catalog-cwd-move-'));
  const store = new EventStore(dir);
  try {
    const db = (store as unknown as StoreInternals).db;
    const isAllowed = (cwd: string) => cwd.startsWith('/allowed/');

    // 1. Direct EventStore.catalog path: session arrives with new disallowed cwd while observed still holds old allowed cwd.
    const sDirect = makeSession(0, { cwd: '/allowed/alpha' });
    store.catalog(listOf([sDirect]), (_id, cwd) => isAllowed(cwd), ['codex'], {
      mode: 'reconcile',
      request: 1,
    });
    assert.equal(store.known(sDirect.id), true);

    store.catalog(
      listOf([{ ...sDirect, cwd: '/forbidden/secret' }]),
      (_id, cwd) => isAllowed(cwd),
      ['codex'],
      { mode: 'indexed', request: 1 },
    );
    assert.equal(
      store.known(sDirect.id),
      false,
      'direct indexed catalog with moved disallowed cwd must purge immediately',
    );
    assert.deepEqual(store.catalogAfter(0)?.list.sessions ?? [], []);

    // 2. End-to-end PierService + NativeObserver real collect()/wake() path (ownershipEnabled=false):
    // When catalog scan is due and a session moved outside allowed roots while a turn.started is queued
    // in native_queue, publishCatalog MUST run BEFORE publishNative so turn.started never leaks.
    let dynamicCwd = '/allowed/workspace';
    let listCalls = 0;
    const adapter: Adapter = {
      agent: 'codex',
      async list(): Promise<NativeSession[]> {
        listCalls += 1;
        return [
          {
            nativeId: 'sess-move',
            title: 'Moving Session',
            cwd: dynamicCwd,
            updatedAt: '2026-12-21T00:00:00.000Z',
            activity: { state: 'idle' },
          },
        ];
      },
      async lookup(id: string): Promise<NativeSession> {
        return {
          nativeId: id,
          title: 'Moving Session',
          cwd: dynamicCwd,
          updatedAt: '2026-12-21T00:00:00.000Z',
          activity: { state: 'idle' },
        };
      },
      async read(id: string) {
        return {
          session: {
            nativeId: id,
            title: 'Moving Session',
            cwd: dynamicCwd,
            updatedAt: '2026-12-21T00:00:00.000Z',
            activity: { state: 'idle' },
          },
          access: { mode: 'reply' as const },
          messages: [],
        };
      },
      async send(id: string) {
        return { nativeId: id };
      },
    };
    const service = new PierService([{ adapter, source: '/codex-root' }], ({ cwd }) =>
      isAllowed(cwd),
    );
    assert.equal(service.ownershipEnabled, false);
    const silentLog = {
      debug() {},
      info() {},
      warn() {},
      error() {},
    } as unknown as ConstructorParameters<typeof NativeObserver>[2];
    const observer = new NativeObserver(store, service, silentLog, 60_000);
    const waitUntil = async (pred: () => boolean, msg: string) => {
      const deadline = Date.now() + 4000;
      while (!pred() && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.ok(pred(), msg);
    };
    try {
      // Trigger real observer.start() -> collect() to discover the allowed session.
      store.requestCatalog();
      observer.start();
      await waitUntil(
        () => (store.catalogAfter(0)?.list.sessions.length ?? 0) === 1,
        'initial real collect() should publish the allowed session',
      );
      const published = store.catalogAfter(0)?.list.sessions ?? [];
      const movedId = published[0].id;
      assert.equal(store.known(movedId), true);

      store.detail(
        {
          session: published[0],
          access: { mode: 'reply' },
          acceptsImages: false,
          messages: [{ id: 'm-1', turnId: 't-1', role: 'assistant', text: 'private' }],
        },
        { turns: [{ id: 't-1', revision: '1' }], readTurns: ['t-1'] },
      );

      // Move session outside allowed roots AND enqueue a native turn.started before the due scan.
      dynamicCwd = '/forbidden/outside';
      store.queueNative(movedId, { type: 'turn.started', turnId: 'must-not-leak' });
      const cursorBeforeMove = store.bounds().last;
      const listCallsBeforeMove = listCalls;
      // Make catalog due on the next real collect() pass (even as an indexed pass with fresh reconciledAt).
      const req = store.requestCatalog();
      observer.wake();

      await waitUntil(
        () => store.catalogWork().completed >= req,
        'real wake()/collect() must finish due catalog scan',
      );
      assert.equal(
        store.known(movedId),
        false,
        'NativeObserver real collect() must purge session whose cwd moved outside allowed dirs',
      );
      assert.equal(
        listCalls - listCallsBeforeMove,
        1,
        'due collect() pass must run publishCatalog exactly once instead of twice',
      );
      assert.deepEqual(
        store.page(cursorBeforeMove).filter((r) => r.event.type === 'turn.started'),
        [],
        'queued turn.started must NOT leak before publishCatalog when ownershipEnabled is false',
      );
      assert.deepEqual(store.catalogAfter(0)?.list.sessions ?? [], []);
      const marks = db
        .prepare('SELECT COUNT(*) AS cnt FROM marks WHERE session=?')
        .get(movedId) as {
        cnt: number;
      };
      assert.equal(marks.cnt, 0);
      await assert.rejects(
        service.resolveObservedScope(movedId),
        { code: 'session_not_found' },
        'excluded session must also be evicted from observeScopes cache',
      );
    } finally {
      await observer.close();
      await service.close();
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SQLite publishNative holds invisible transitions without losing cold-start events until verified or catalog-purged', () => {
  withCatalogStore((store, db) => {
    const allowed = makeSession(0, { cwd: '/allowed/a' });
    const unverified = makeSession(1, { cwd: '/allowed/b' });
    let allowSecond = true;
    store.configureSessionPublicationPolicy((id) => (id === unverified.id ? allowSecond : true));
    store.catalog(listOf([allowed, unverified]), () => true, ['codex'], {
      mode: 'reconcile',
      request: 1,
    });

    store.queueNative(allowed.id, { type: 'turn.started', turnId: 't-ok' });
    store.queueNative(unverified.id, { type: 'turn.started', turnId: 't-deferred' });
    allowSecond = false;

    const before = store.bounds().last;
    store.publishNative();
    const published = store.page(before);
    assert.deepEqual(
      published.map((r) => [r.event.sessionId, r.event.turnId]),
      [[allowed.id, 't-ok']],
    );
    const remaining = db.prepare('SELECT COUNT(*) AS cnt FROM native_queue').get() as {
      cnt: number;
    };
    assert.equal(
      remaining.cnt,
      1,
      'unverified observed transitions stay queued instead of being permanently dropped before reconcile',
    );

    // Once visibility is confirmed (e.g. cold-start reconcile verifies ownership), the queued transition publishes.
    allowSecond = true;
    const beforeVerify = store.bounds().last;
    store.publishNative();
    assert.deepEqual(
      store.page(beforeVerify).map((r) => [r.event.sessionId, r.event.turnId]),
      [[unverified.id, 't-deferred']],
    );
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS cnt FROM native_queue').get() as { cnt: number }).cnt,
      0,
    );
  });
});
