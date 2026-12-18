import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import type { Session, SessionList } from '../packages/core/src/index.ts';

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
