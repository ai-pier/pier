import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import {
  MARK_TOTAL_HARD_CAP,
  MarkBaselineCache,
  markInHistoryScope,
  pruneMarks,
  pruneMarksChunked,
} from '../apps/daemon/src/mark-baseline-cache.ts';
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

test('mark hard-cap watermark is calibrated for active long sessions', () => {
  assert.equal(MARK_TOTAL_HARD_CAP, 250_000);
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

function createPruneDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE marks (session TEXT, id TEXT, digest TEXT, status TEXT, turn_id TEXT);
    CREATE TABLE local_catalog (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
    CREATE TABLE observed (id TEXT PRIMARY KEY, marks_resync INTEGER NOT NULL DEFAULT 0);
  `);
  return db;
}

function seedMark(db: DatabaseSync, session: string, id: string): void {
  db.prepare('INSERT INTO marks(session,id,digest,status,turn_id) VALUES(?,?,?,?,?)').run(
    session,
    id,
    `d-${id}`,
    null,
    null,
  );
}

test('pruneMarks reaps TTL-expired sessions and flags a one-shot resync', () => {
  const db = createPruneDb();
  const now = Date.parse('2026-12-19T00:00:00Z');
  const old = new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString();
  const fresh = new Date(now - 1 * 24 * 60 * 60 * 1000).toISOString();
  db.prepare('INSERT INTO local_catalog(id,payload) VALUES(?,?)').run(
    'old-s',
    JSON.stringify({ updatedAt: old }),
  );
  db.prepare('INSERT INTO local_catalog(id,payload) VALUES(?,?)').run(
    'fresh-s',
    JSON.stringify({ updatedAt: fresh }),
  );
  db.prepare('INSERT INTO observed(id) VALUES(?)').run('old-s');
  db.prepare('INSERT INTO observed(id) VALUES(?)').run('fresh-s');
  seedMark(db, 'old-s', 'a');
  seedMark(db, 'old-s', 'b');
  seedMark(db, 'fresh-s', 'c');

  const result = pruneMarks(db, { now, retentionMs: 14 * 24 * 60 * 60 * 1000 });
  assert.equal(result.deletedMarks, 2);
  assert.deepEqual(result.prunedSessions.sort(), ['old-s']);
  assert.equal(result.orphanSessions, 0);
  assert.equal(Number((db.prepare('SELECT COUNT(*) AS c FROM marks').get() as { c: number }).c), 1);
  assert.equal(
    Number(
      (
        db.prepare('SELECT marks_resync AS r FROM observed WHERE id=?').get('old-s') as {
          r: number;
        }
      ).r,
    ),
    1,
    'reaped session is flagged for coarse resync',
  );
  assert.equal(
    Number(
      (
        db.prepare('SELECT marks_resync AS r FROM observed WHERE id=?').get('fresh-s') as {
          r: number;
        }
      ).r,
    ),
    0,
  );
  db.close();
});

test('pruneMarks removes orphan sessions without an observed row', () => {
  const db = createPruneDb();
  seedMark(db, 'ghost', 'g1');
  seedMark(db, 'ghost', 'g2');
  seedMark(db, 'live', 'l1');
  db.prepare('INSERT INTO observed(id) VALUES(?)').run('live');

  const result = pruneMarks(db, { now: Date.now() });
  assert.equal(result.orphanSessions, 1);
  assert.equal(result.deletedMarks, 2);
  const sessions = db.prepare('SELECT DISTINCT session AS s FROM marks ORDER BY s').all() as {
    s: string;
  }[];
  assert.deepEqual(
    sessions.map((r) => r.s),
    ['live'],
  );
  db.close();
});

test('pruneMarks hard cap reaps oldest catalog activity first', () => {
  const db = createPruneDb();
  const now = Date.parse('2026-12-19T00:00:00Z');
  // Five fresh (within TTL), observed sessions with distinct ages.
  for (let i = 0; i < 5; i += 1) {
    const id = `s${i}`;
    const updatedAt = new Date(now - (5 - i) * 60 * 60 * 1000).toISOString();
    db.prepare('INSERT INTO local_catalog(id,payload) VALUES(?,?)').run(
      id,
      JSON.stringify({ updatedAt }),
    );
    db.prepare('INSERT INTO observed(id) VALUES(?)').run(id);
    seedMark(db, id, `m-${i}`);
  }

  const result = pruneMarks(db, { now, hardCap: 2 });
  assert.equal(result.deletedMarks, 3);
  const remaining = (
    db.prepare('SELECT DISTINCT session AS s FROM marks ORDER BY s').all() as { s: string }[]
  ).map((r) => r.s);
  // s0 oldest, s1, s2 reaped; s3/s4 newest retained.
  assert.deepEqual(remaining, ['s3', 's4']);
  db.close();
});

test('pruneMarks hard cap does not double-count an expired orphan', () => {
  const db = createPruneDb();
  const now = Date.parse('2026-12-19T00:00:00Z');
  const old = new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString();
  const fresh = new Date(now - 1 * 24 * 60 * 60 * 1000).toISOString();
  db.prepare('INSERT INTO local_catalog(id,payload) VALUES(?,?)').run(
    'expired-orphan',
    JSON.stringify({ updatedAt: old }),
  );
  db.prepare('INSERT INTO local_catalog(id,payload) VALUES(?,?)').run(
    'fresh-ghost',
    JSON.stringify({ updatedAt: fresh }),
  );
  db.prepare('INSERT INTO local_catalog(id,payload) VALUES(?,?)').run(
    'fresh-live',
    JSON.stringify({ updatedAt: fresh }),
  );
  db.prepare('INSERT INTO observed(id) VALUES(?)').run('fresh-live');
  for (let i = 0; i < 6; i += 1) seedMark(db, 'expired-orphan', `e${i}`);
  for (let i = 0; i < 2; i += 1) seedMark(db, 'fresh-ghost', `g${i}`);
  for (let i = 0; i < 4; i += 1) seedMark(db, 'fresh-live', `l${i}`);

  const result = pruneMarks(db, { now, hardCap: 3 });

  assert.equal(result.deletedMarks, 12);
  assert.equal(result.orphanSessions, 1);
  assert.deepEqual(
    new Set(result.prunedSessions),
    new Set(['expired-orphan', 'fresh-ghost', 'fresh-live']),
  );
  assert.equal(Number((db.prepare('SELECT COUNT(*) AS c FROM marks').get() as { c: number }).c), 0);
  db.close();
});

test('pruneMarksChunked deletes in bounded batches, yields and reports per session', async () => {
  const db = createPruneDb();
  const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  for (const id of ['big', 'small']) {
    db.prepare('INSERT INTO local_catalog(id,payload) VALUES(?,?)').run(
      id,
      JSON.stringify({ updatedAt: old }),
    );
    db.prepare('INSERT INTO observed(id) VALUES(?)').run(id);
  }
  for (let i = 0; i < 7; i += 1) seedMark(db, 'big', `b${i}`);
  seedMark(db, 'small', 's0');

  const pruned: string[] = [];
  let yields = 0;
  const result = await pruneMarksChunked(db, {
    batchRows: 3,
    yieldToEventLoop: async () => {
      yields += 1;
    },
    onSessionPruned: (session) => pruned.push(session),
  });

  assert.equal(result.deletedMarks, 8);
  assert.deepEqual(pruned, ['big', 'big', 'small', 'small']);
  assert.deepEqual(result.prunedSessions.sort(), ['big', 'small']);
  // big: batches of 3/3/1 -> two inter-batch yields + one per session yield,
  // small: one per-session yield.
  assert.ok(yields >= 4, `expected multiple yields, got ${yields}`);
  assert.equal(Number((db.prepare('SELECT COUNT(*) AS c FROM marks').get() as { c: number }).c), 0);
  for (const id of ['big', 'small']) {
    assert.equal(
      Number(
        (
          db.prepare('SELECT marks_resync AS r FROM observed WHERE id=?').get(id) as {
            r: number;
          }
        ).r,
      ),
      1,
    );
  }
  db.close();
});

test('pruneMarksChunked flags resync before the first delete batch and restores it afterward', async () => {
  const db = createPruneDb();
  const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  db.prepare('INSERT INTO local_catalog(id,payload) VALUES(?,?)').run(
    'race-s',
    JSON.stringify({ updatedAt: old }),
  );
  db.prepare('INSERT INTO observed(id) VALUES(?)').run('race-s');
  for (let i = 0; i < 5; i += 1) seedMark(db, 'race-s', `r${i}`);

  const notifications: Array<{ phase: 'start' | 'end'; remaining: number; flag: number }> = [];
  let firstYieldObservation: { remaining: number; flag: number } | undefined;
  await pruneMarksChunked(db, {
    batchRows: 2,
    yieldToEventLoop: async () => {
      if (!firstYieldObservation) {
        firstYieldObservation = {
          remaining: Number(
            (
              db.prepare('SELECT COUNT(*) AS c FROM marks WHERE session=?').get('race-s') as {
                c: number;
              }
            ).c,
          ),
          flag: Number(
            (
              db.prepare('SELECT marks_resync AS r FROM observed WHERE id=?').get('race-s') as {
                r: number;
              }
            ).r,
          ),
        };
      }
    },
    onSessionPruned: (session) => {
      const calls = notifications.filter((entry) => entry.phase === 'start').length;
      notifications.push({
        phase: calls === 0 ? 'start' : 'end',
        remaining: Number(
          (
            db.prepare('SELECT COUNT(*) AS c FROM marks WHERE session=?').get(session) as {
              c: number;
            }
          ).c,
        ),
        flag: Number(
          (
            db.prepare('SELECT marks_resync AS r FROM observed WHERE id=?').get(session) as {
              r: number;
            }
          ).r,
        ),
      });
    },
  });

  assert.deepEqual(notifications, [
    { phase: 'start', remaining: 5, flag: 1 },
    { phase: 'end', remaining: 0, flag: 1 },
  ]);
  assert.deepEqual(firstYieldObservation, { remaining: 3, flag: 1 });
  db.close();
});

test('pruneMarksChunked stops promptly after a yield when shutdown is requested', async () => {
  const db = createPruneDb();
  const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  db.prepare('INSERT INTO local_catalog(id,payload) VALUES(?,?)').run(
    'stop-s',
    JSON.stringify({ updatedAt: old }),
  );
  db.prepare('INSERT INTO observed(id) VALUES(?)').run('stop-s');
  for (let i = 0; i < 7; i += 1) seedMark(db, 'stop-s', `s${i}`);

  const result = await pruneMarksChunked(db, {
    batchRows: 3,
    yieldToEventLoop: async () => {},
    shouldStop: () => true,
  });

  assert.equal(result.deletedMarks, 3);
  assert.deepEqual(result.prunedSessions, []);
  assert.equal(Number((db.prepare('SELECT COUNT(*) AS c FROM marks').get() as { c: number }).c), 4);
  assert.equal(
    Number(
      (
        db.prepare('SELECT marks_resync AS r FROM observed WHERE id=?').get('stop-s') as {
          r: number;
        }
      ).r,
    ),
    1,
  );
  db.close();
});

test('pruneMarksChunked hard cap reaps oldest catalog activity first', async () => {
  const db = createPruneDb();
  const now = Date.parse('2026-12-19T00:00:00Z');
  for (let i = 0; i < 5; i += 1) {
    const id = `s${i}`;
    const updatedAt = new Date(now - (5 - i) * 60 * 60 * 1000).toISOString();
    db.prepare('INSERT INTO local_catalog(id,payload) VALUES(?,?)').run(
      id,
      JSON.stringify({ updatedAt }),
    );
    db.prepare('INSERT INTO observed(id) VALUES(?)').run(id);
    seedMark(db, id, `m-${i}`);
  }

  const result = await pruneMarksChunked(db, {
    now,
    hardCap: 2,
    batchRows: 1,
    yieldToEventLoop: async () => {},
  });
  assert.equal(result.deletedMarks, 3);
  const remaining = (
    db.prepare('SELECT DISTINCT session AS s FROM marks ORDER BY s').all() as { s: string }[]
  ).map((r) => r.s);
  assert.deepEqual(remaining, ['s3', 's4']);
  db.close();
});

test('pruneMarksChunked matches the atomic plan across TTL, orphan and overlap cases', async () => {
  const now = Date.parse('2026-12-19T00:00:00Z');
  const old = new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString();
  const fresh = new Date(now - 1 * 24 * 60 * 60 * 1000).toISOString();

  const seed = (db: DatabaseSync): void => {
    const catalog = (id: string, updatedAt: string) =>
      db
        .prepare('INSERT INTO local_catalog(id,payload) VALUES(?,?)')
        .run(id, JSON.stringify({ updatedAt }));
    // Expired + observed: TTL reap.
    catalog('old-live', old);
    db.prepare('INSERT INTO observed(id) VALUES(?)').run('old-live');
    seedMark(db, 'old-live', 'a1');
    seedMark(db, 'old-live', 'a2');
    // Expired AND orphan: TTL precedence, must not count as orphan.
    catalog('old-ghost', old);
    seedMark(db, 'old-ghost', 'g1');
    // Fresh catalog but no observed row: orphan reap.
    catalog('fresh-ghost', fresh);
    seedMark(db, 'fresh-ghost', 'h1');
    seedMark(db, 'fresh-ghost', 'h2');
    seedMark(db, 'fresh-ghost', 'h3');
    // No catalog, no observed: orphan reap.
    seedMark(db, 'bare-ghost', 'b1');
    // Fresh and live: retained.
    catalog('fresh-live', fresh);
    db.prepare('INSERT INTO observed(id) VALUES(?)').run('fresh-live');
    seedMark(db, 'fresh-live', 'k1');
    seedMark(db, 'fresh-live', 'k2');
  };

  const atomicDb = createPruneDb();
  seed(atomicDb);
  const atomic = pruneMarks(atomicDb, { now });

  const chunkDb = createPruneDb();
  seed(chunkDb);
  const chunked = await pruneMarksChunked(chunkDb, {
    now,
    batchRows: 2,
    yieldToEventLoop: async () => {},
  });

  assert.equal(chunked.deletedMarks, atomic.deletedMarks);
  assert.equal(chunked.orphanSessions, atomic.orphanSessions);
  assert.deepEqual([...chunked.prunedSessions].sort(), [...atomic.prunedSessions].sort());

  const sessionsOf = (db: DatabaseSync) =>
    (db.prepare('SELECT DISTINCT session AS s FROM marks ORDER BY s').all() as { s: string }[]).map(
      (r) => r.s,
    );
  assert.deepEqual(sessionsOf(chunkDb), sessionsOf(atomicDb));

  const flagged = (db: DatabaseSync) =>
    (
      db.prepare('SELECT id AS id FROM observed WHERE marks_resync=1 ORDER BY id').all() as {
        id: string;
      }[]
    ).map((r) => r.id);
  assert.deepEqual(flagged(chunkDb), flagged(atomicDb));
  atomicDb.close();
  chunkDb.close();
});

test('marks_resync makes the next detail emit one coarse transcript.changed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-mark-resync-'));
  const store = new EventStore(dir);
  try {
    const session = sessionFor('resync-main', dir);
    seedKnownAgent(dir);
    store.catalog({ sessions: [session], issues: [] }, () => true, ['codex']);
    const m1 = message('r1', 't1');
    const m2 = message('r2', 't1');
    store.detail({ session, messages: [m1, m2], access: { mode: 'reply' }, acceptsImages: false });

    // Age the catalog row beyond retention, then run the real maintenance sweep.
    const conn = new DatabaseSync(join(dir, 'events.sqlite'));
    try {
      const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
      conn
        .prepare('UPDATE local_catalog SET payload=? WHERE id=?')
        .run(JSON.stringify({ updatedAt: old }), 'resync-main');
    } finally {
      conn.close();
    }
    const pruned = await store.maintainMarks();
    assert.ok(pruned);
    assert.equal(pruned!.deletedMarks, 2);

    const events: string[] = [];
    store.subscribe((row) => events.push(row.event.type));
    // The baseline is gone and the flag is set: all messages look new but must
    // be suppressed into a single coarse reload event.
    store.detail({ session, messages: [m1, m2], access: { mode: 'reply' }, acceptsImages: false });
    assert.deepEqual(
      events.filter((t) => t === 'message.added' || t === 'message.updated'),
      [],
      'granular diff events are suppressed during resync',
    );
    assert.equal(
      events.filter((t) => t === 'transcript.changed').length,
      1,
      'exactly one coarse transcript.changed is emitted',
    );

    const db = new DatabaseSync(join(dir, 'events.sqlite'));
    try {
      const flag = db
        .prepare('SELECT marks_resync AS r FROM observed WHERE id=?')
        .get('resync-main') as { r: number };
      assert.equal(Number(flag.r), 0, 'flag is cleared after the resync detail');
      const count = db.prepare('SELECT COUNT(*) AS c FROM marks').get() as { c: number };
      assert.equal(Number(count.c), 2, 'baseline is rebuilt after the coarse reload');
    } finally {
      db.close();
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('maintainMarks is non-reentrant and stops promptly when the store closes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-mark-maintain-guard-'));
  const store = new EventStore(dir);
  try {
    seedKnownAgent(dir);
    const session = sessionFor('maintain-guard', dir);
    store.catalog({ sessions: [session], issues: [] }, () => true, ['codex']);

    const conn = new DatabaseSync(join(dir, 'events.sqlite'));
    try {
      const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
      conn
        .prepare('UPDATE local_catalog SET payload=? WHERE id=?')
        .run(JSON.stringify({ updatedAt: old }), 'maintain-guard');
      conn.exec('BEGIN');
      const insert = conn.prepare(
        'INSERT INTO marks(session,id,digest,status,turn_id) VALUES(?,?,?,?,?)',
      );
      for (let i = 0; i < 5000; i += 1) {
        insert.run('maintain-guard', `m${i}`, `d${i}`, null, null);
      }
      conn.exec('COMMIT');
    } finally {
      conn.close();
    }

    const first = store.maintainMarks();
    const second = store.maintainMarks();
    assert.equal(await second, undefined, 'a second sweep cannot overlap the active sweep');

    store.close();
    const result = await first;
    assert.ok(result, 'the active sweep returns its partial result instead of failing');
    assert.equal(result?.deletedMarks, 4000, 'it stops after the first yielded batch');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('compaction is observed only for new adapter-confirmed boundaries on the current turn', () => {
  withStore((store, dir) => {
    const session = sessionFor('compact', dir);
    seedKnownAgent(dir);
    store.catalog({ sessions: [session], issues: [] }, () => true, ['codex']);
    const observed: string[] = [];
    store.subscribe(({ event }) => {
      if (event.type === 'context.compacted') observed.push(event.messageId!);
    });
    const messages: Message[] = [{ ...message('baseline', 't1'), contextCompacted: true }];
    const read = () =>
      store.detail({ session, messages, access: { mode: 'reply' }, acceptsImages: false });
    read();
    messages.unshift({ ...message('old', 't0'), contextCompacted: true });
    messages.push(message('plain', 't2', '上下文已压缩'));
    read();
    messages.push({ ...message('new', 't2'), contextCompacted: true });
    read();
    read();
    assert.deepEqual(observed, ['new']);
  });
});
