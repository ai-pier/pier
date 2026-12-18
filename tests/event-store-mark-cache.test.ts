import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { MarkBaselineCache, markInHistoryScope } from '../apps/daemon/src/mark-baseline-cache.ts';
import type { Message, Session } from '../packages/core/src/index.ts';

function sessionFor(id: string, dir: string): Session {
  return {
    id,
    nativeId: id,
    cwd: dir,
    agent: 'codex',
    title: id,
    updatedAt: '2026-05-01T00:00:00Z',
    activity: { state: 'idle' },
  } as Session;
}

function message(id: string, turnId: string, text = id): Message {
  return { id, turnId, role: 'assistant', text };
}

function withStore(fn: (store: EventStore, dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'pier-mark-cache-'));
  const store = new EventStore(dir);
  try {
    fn(store, dir);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function seedKnownAgent(dir: string, agent = 'codex'): void {
  const db = new DatabaseSync(join(dir, 'events.sqlite'));
  try {
    db.prepare('INSERT OR IGNORE INTO sources(agent) VALUES(?)').run(agent);
  } finally {
    db.close();
  }
}

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('markInHistoryScope matches the SQL history-subset predicate over random rows', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE marks (id TEXT, turn_id TEXT)');
  const turns = ['t1', 't2', 't3', 't4', 't5'];
  const rand = mulberry32(20261218);
  const rows: { id: string; turn_id: string | null }[] = [];
  for (let i = 0; i < 120; i++) {
    const turnId = rand() < 0.15 ? null : turns[Math.floor(rand() * turns.length)];
    rows.push({ id: `m${i}`, turn_id: turnId });
    db.prepare('INSERT INTO marks VALUES(?,?)').run(`m${i}`, turnId);
  }
  const query = db.prepare(
    `SELECT id FROM marks WHERE (
      turn_id IS NULL
      OR turn_id IN (SELECT value FROM json_each(?))
      OR turn_id NOT IN (SELECT value FROM json_each(?)))`,
  );
  for (let iteration = 0; iteration < 300; iteration++) {
    const readTurns = turns.filter(() => rand() < 0.6);
    const coverage = turns.filter(() => rand() < 0.6);
    const sqlIds = new Set(
      (query.all(JSON.stringify(readTurns), JSON.stringify(coverage)) as { id: string }[]).map(
        (r) => r.id,
      ),
    );
    const readSet = new Set(readTurns);
    const coverageSet = new Set(coverage);
    for (const row of rows) {
      const inMemory = markInHistoryScope(
        { id: row.id, digest: 'd', status: null, turn_id: row.turn_id },
        readSet,
        coverageSet,
      );
      assert.equal(
        inMemory,
        sqlIds.has(row.id),
        `predicate mismatch for ${row.id} turn=${row.turn_id} read=${readTurns} coverage=${coverage}`,
      );
    }
  }
  db.close();
});

test('MarkBaselineCache bounds session maps with LRU eviction', () => {
  const cache = new MarkBaselineCache();
  for (let i = 0; i < 40; i++) {
    cache.set(`s${i}`, new Map([['m', { id: 'm', digest: 'd', status: null, turn_id: null }]]));
  }
  assert.equal(cache.get('s0'), undefined, 'oldest session must be evicted at max 32');
  assert.ok(cache.get('s39'));
  cache.clear();
  assert.equal(cache.get('s39'), undefined);
});

test('warm mark baseline preserves history-subset removals and write-through updates', () => {
  withStore((store, dir) => {
    const session = sessionFor('warm-main', dir);
    seedKnownAgent(dir);
    store.catalog({ sessions: [session], issues: [] }, () => true, ['codex']);
    const events: { type: string; messageId?: string }[] = [];
    store.subscribe((row) => events.push({ type: row.event.type, messageId: row.event.messageId }));

    const m1 = message('m1', 't1');
    const m2 = message('m2', 't2');
    const m3 = message('m3', 't3');
    const allTurns = [
      { id: 't1', revision: '1' },
      { id: 't2', revision: '1' },
      { id: 't3', revision: '1' },
    ];
    store.detail(
      { session, messages: [m1, m2, m3], access: { mode: 'reply' }, acceptsImages: false },
      {
        turns: allTurns,
        readTurns: ['t1', 't2', 't3'],
      },
    );
    assert.deepEqual(
      events.filter((e) => e.type === 'message.added').map((e) => e.messageId),
      ['m1', 'm2', 'm3'],
    );

    // Warm cache path: only t1 is read and the native inventory only knows t1,
    // so t2/t3 are absent-from-inventory turns eligible for removal.
    events.length = 0;
    store.detail(
      { session, messages: [m1], access: { mode: 'reply' }, acceptsImages: false },
      { turns: [{ id: 't1', revision: '1' }], readTurns: ['t1'] },
    );
    assert.deepEqual(
      events.filter((e) => e.type === 'message.removed').map((e) => e.messageId),
      ['m2', 'm3'],
    );

    const db = new DatabaseSync(join(dir, 'events.sqlite'));
    try {
      const remaining = db
        .prepare('SELECT id FROM marks WHERE session=? ORDER BY id')
        .all('warm-main');
      assert.deepEqual(
        remaining.map((r) => r.id),
        ['m1'],
      );
    } finally {
      db.close();
    }

    // A write through the cached baseline is visible to the next scoped diff.
    const m4 = message('m4', 't1');
    store.detail({ session, messages: [m1, m4], access: { mode: 'reply' }, acceptsImages: false });
    events.length = 0;
    store.detail(
      { session, messages: [m1], access: { mode: 'reply' }, acceptsImages: false },
      { turns: [{ id: 't1', revision: '1' }], readTurns: ['t1'] },
    );
    assert.deepEqual(
      events.filter((e) => e.type === 'message.removed').map((e) => e.messageId),
      ['m4'],
      'write-through mark must be eligible in the next history scope',
    );

    // Changed content on a cache hit emits an update and refreshes the digest.
    const changed = message('m1', 't1', 'changed text');
    events.length = 0;
    store.detail({ session, messages: [changed], access: { mode: 'reply' }, acceptsImages: false });
    assert.deepEqual(
      events.filter((e) => e.type === 'message.updated').map((e) => e.messageId),
      ['m1'],
    );
  });
});

test('duplicate message ids in one observation keep first-seen diff semantics', () => {
  withStore((store, dir) => {
    const session = sessionFor('dup-main', dir);
    seedKnownAgent(dir);
    store.catalog({ sessions: [session], issues: [] }, () => true, ['codex']);
    const events: string[] = [];
    store.subscribe((row) => events.push(row.event.type));
    const m = message('dup', 't1');
    store.detail({ session, messages: [m, m], access: { mode: 'reply' }, acceptsImages: false });
    assert.deepEqual(
      events.filter((t) => t === 'message.added'),
      ['message.added', 'message.added'],
    );
  });
});

test('LRU eviction transparently reloads the baseline from SQLite', () => {
  withStore((store, dir) => {
    const sessions: Session[] = [];
    for (let i = 0; i < 34; i++) sessions.push(sessionFor(`evict-${i}`, dir));
    store.catalog({ sessions, issues: [] }, () => true, ['codex']);
    for (const s of sessions) {
      store.detail({
        session: s,
        messages: [message(`m-${s.id}`, 't1')],
        access: { mode: 'reply' },
        acceptsImages: false,
      });
    }
    const events: { type: string; messageId?: string }[] = [];
    store.subscribe((row) => events.push({ type: row.event.type, messageId: row.event.messageId }));
    // Session 0 was evicted after 32 newer sessions; its next diff must cold-load.
    const first = sessions[0]!;
    store.detail({
      session: first,
      messages: [message('m-evict-0', 't1', 'updated after eviction')],
      access: { mode: 'reply' },
      acceptsImages: false,
    });
    assert.deepEqual(
      events.filter((e) => e.type === 'message.updated').map((e) => e.messageId),
      ['m-evict-0'],
    );
  });
});

test('catalog removal evicts the mark baseline and deletes rows', () => {
  withStore((store, dir) => {
    const session = sessionFor('removed-main', dir);
    store.catalog({ sessions: [session], issues: [] }, () => true, ['codex']);
    store.detail({
      session,
      messages: [message('m1', 't1')],
      access: { mode: 'reply' },
      acceptsImages: false,
    });
    store.catalog({ sessions: [], issues: [] }, () => true, ['codex']);
    const db = new DatabaseSync(join(dir, 'events.sqlite'));
    try {
      const count = db
        .prepare('SELECT COUNT(*) AS n FROM marks WHERE session=?')
        .get('removed-main');
      assert.equal(Number((count as { n: number }).n), 0);
    } finally {
      db.close();
    }
  });
});
