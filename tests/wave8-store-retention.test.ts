import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import type { Detail, Message, PierEvent, Session } from '../packages/core/src/index.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { MarkBaselineCache, pruneMarksChunked } from '../apps/daemon/src/mark-baseline-cache.ts';
import { sweepSqliteLiveMessages } from '../apps/daemon/src/storage/observation/live-retention.ts';
import { sweepPostgresLiveMessages } from '../apps/daemon/src/storage/observation/postgres-live-retention.ts';
import { prunePostgresMarks } from '../apps/daemon/src/storage/postgres-events-maintenance.ts';
import { messageSlot } from '../apps/daemon/src/storage/stream-order.ts';
import { createPgliteEventFixture } from './fixtures/wave8-store/store-fixtures.ts';

function makeSession(id = 'codex.source-a.heavy'): Session {
  return {
    id,
    nativeId: id.split('.').at(-1)!,
    agent: 'codex',
    title: 'Heavy Retention Session',
    cwd: '/workspace/source-a',
    updatedAt: '2026-12-25T10:00:00.000Z',
    activity: { state: 'idle' },
  };
}

test('L3/L4-SQLite marks: index plan on 17,085 marks, truncated window emits 0 fake message.removed, and dual row+byte pruning flags marks_resync', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-wave8-marks-sqlite-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store = new EventStore(dir);
  const session = makeSession('codex.source-a.heavy-17k');
  store.catalog({ sessions: [session], issues: [] }, () => true, ['codex'], {
    mode: 'reconcile',
    request: 1,
  });

  // Seed 17,085 marks across 500 turns directly into SQLite.
  const db = new DatabaseSync(join(dir, 'events.sqlite'));
  t.after(() => {
    db.close();
    store.close();
  });

  db.exec('BEGIN IMMEDIATE');
  const insertMark = db.prepare(
    'INSERT INTO marks(session, id, digest, status, turn_id) VALUES(?, ?, ?, ?, ?)',
  );
  const totalMarks = 17_085;
  const totalTurns = 500;
  for (let i = 0; i < totalMarks; i += 1) {
    const turnIdx = i % totalTurns;
    insertMark.run(
      session.id,
      `msg-${String(i).padStart(5, '0')}`,
      `digest-${i}-${'x'.repeat(24)}`,
      'completed',
      `turn-${String(turnIdx).padStart(3, '0')}`,
    );
  }
  db.prepare('UPDATE observed SET seen = 1 WHERE id = ?').run(session.id);
  db.exec('COMMIT');

  // Verify SQLite query planner uses an index (covering marks_session_turn_id for id projection, never full table scan).
  const planRows = db
    .prepare('EXPLAIN QUERY PLAN SELECT id FROM marks WHERE session=? AND turn_id=? ORDER BY id')
    .all(session.id, 'turn-499') as Array<{ detail?: string }>;
  const planText = planRows.map((r) => String(r.detail ?? '')).join(' ');
  assert.ok(
    planText.includes('marks_session_turn_id') && !planText.includes('SCAN marks'),
    `expected marks_session_turn_id covering index usage, got: ${planText}`,
  );

  // Truncated detail window (detail.history.before set) returning only turn-499 MUST emit 0 fake message.removed!
  const emitted: PierEvent[] = [];
  const off = store.subscribe(({ event }) => emitted.push(event));
  const tailMessages: Message[] = [
    {
      id: 'msg-tail-new',
      role: 'assistant',
      turnId: 'turn-499',
      text: 'Latest tail answer',
      at: '2026-12-25T10:01:00.000Z',
    },
  ];
  const truncatedDetail: Detail = {
    session: { ...session, updatedAt: '2026-12-25T10:01:00.000Z' },
    access: { mode: 'read-only', reason: 'test' },
    acceptsImages: false,
    messages: tailMessages,
    history: { before: 'cursor-older-turns' },
  };
  store.detail(truncatedDetail, {
    turns: [{ id: 'turn-499', revision: 'rev-499' }],
    readTurns: ['turn-499'],
  });
  off();

  const fakeRemoved = emitted.filter((e) => e.type === 'message.removed');
  assert.equal(
    fakeRemoved.length,
    0,
    'truncated window must NEVER emit fake message.removed for earlier or sliced boundary turns',
  );
  assert.equal(
    emitted.some((e) => e.type === 'message.added' && e.messageId === 'msg-tail-new'),
    true,
  );

  // Verify MarkBaselineCache enforces dual rows + bytes budget (24 MiB default, configurable here).
  const cache = new MarkBaselineCache({ maxTotalRows: 100_000, maxTotalBytes: 2_048 });
  const bigMapA = new Map(
    Array.from({ length: 15 }, (_, i) => [
      `m-${i}`,
      { id: `m-${i}`, digest: 'd'.repeat(120), status: 'completed', turn_id: 't1' },
    ]),
  );
  const bigMapB = new Map(
    Array.from({ length: 15 }, (_, i) => [
      `n-${i}`,
      { id: `n-${i}`, digest: 'd'.repeat(120), status: 'completed', turn_id: 't2' },
    ]),
  );
  cache.set('sess-a', bigMapA);
  cache.set('sess-b', bigMapB);
  assert.ok(cache.totalBytes <= 2_048, `cache totalBytes=${cache.totalBytes} must stay <= 2048`);
  assert.equal(cache.get('sess-a'), undefined, 'byte-budget LRU eviction must drop oldest entry');

  // Verify chunked byte-cap pruning sets marks_resync=1 and next detail() emits 1 coarse transcript.changed.
  const pruned = await pruneMarksChunked(db, {
    hardCap: 500_000,
    hardCapBytes: 16 * 1024,
    batchRows: 2_000,
  });
  assert.ok(pruned.deletedMarks > 0, 'byte hardCapBytes must prune oversized marks');
  assert.ok(pruned.prunedSessions.includes(session.id));
  const resyncRow = db.prepare('SELECT marks_resync FROM observed WHERE id=?').get(session.id) as {
    marks_resync?: number;
  };
  assert.equal(Number(resyncRow?.marks_resync), 1, 'marks_resync must be flagged after prune');

  const postPruneEvents: PierEvent[] = [];
  const off2 = store.subscribe(({ event }) => postPruneEvents.push(event));
  store.detail({
    session: { ...session, updatedAt: '2026-12-25T10:02:00.000Z' },
    access: { mode: 'read-only', reason: 'test' },
    acceptsImages: false,
    messages: [
      { id: 'rebuilt-1', role: 'assistant', turnId: 'turn-500', text: 'Rebuilt baseline' },
    ],
  });
  off2();
  assert.equal(
    postPruneEvents.filter((e) => e.type === 'transcript.changed').length,
    1,
    'first detail() after marks_resync must emit 1 coarse transcript.changed',
  );
  assert.equal(
    postPruneEvents.filter((e) => e.type === 'message.added').length,
    0,
    'first detail() after marks_resync must emit 0 synthetic message.added',
  );
});

test('L3/L4-PGlite marks: truncated window emits 0 fake message.removed and dual row+byte pruning flags marks_resync', async (t) => {
  const fixture = await createPgliteEventFixture('pier_wave8_marks_pg');
  t.after(() => fixture.close());

  const storage = await fixture.openStorage();
  t.after(() => storage.close());

  const session = makeSession('codex.source-a.pg-marks');
  await storage.catalog({ sessions: [session], issues: [] }, () => true, ['codex'], {
    mode: 'reconcile',
    request: 1,
  });

  // Seed 400 marks across 40 turns.
  for (let i = 0; i < 400; i += 1) {
    await fixture.runner.query(
      `INSERT INTO ${fixture.tables.marks} (session, id, digest, status, turn_id)
       VALUES ($1, $2, $3, 'completed', $4)`,
      [session.id, `pg-m-${i}`, `digest-${'z'.repeat(40)}-${i}`, `turn-${i % 40}`],
    );
  }

  const emitted: PierEvent[] = [];
  const off = storage.subscribe(({ event }) => emitted.push(event));
  await storage.detail(
    {
      session: { ...session, updatedAt: '2026-12-25T10:01:00.000Z' },
      access: { mode: 'read-only', reason: 'test' },
      acceptsImages: false,
      messages: [{ id: 'pg-tail-new', role: 'assistant', turnId: 'turn-39', text: 'PG tail' }],
      history: { before: 'older-cursor' },
    },
    { turns: [{ id: 'turn-39', revision: 'rev-39' }], readTurns: ['turn-39'] },
  );
  off();
  assert.equal(
    emitted.filter((e) => e.type === 'message.removed').length,
    0,
    'PG truncated window must emit 0 fake message.removed',
  );

  // Byte-capped PG marks prune must set marks_resync = 1 and clear oversized session.
  const pruned = await prunePostgresMarks(fixture.runner, fixture.tables, {
    hardCap: 500_000,
    hardCapBytes: 4 * 1024,
    batchRows: 100,
  });
  assert.ok(pruned.deletedMarks > 0);
  assert.ok(pruned.prunedSessions.includes(session.id));
  const resync = await fixture.runner.query<{ marks_resync: number }>(
    `SELECT marks_resync FROM ${fixture.tables.observed} WHERE id = $1`,
    [session.id],
  );
  assert.equal(Number(resync.rows[0]?.marks_resync), 1);

  const postPrune: PierEvent[] = [];
  storage.subscribe(({ event }) => postPrune.push(event));
  await storage.detail({
    session: { ...session, updatedAt: '2026-12-25T10:02:00.000Z' },
    access: { mode: 'read-only', reason: 'test' },
    acceptsImages: false,
    messages: [{ id: 'pg-rebuilt-1', role: 'assistant', turnId: 'turn-40', text: 'PG rebuilt' }],
  });
  assert.equal(postPrune.filter((e) => e.type === 'transcript.changed').length, 1);
  assert.equal(postPrune.filter((e) => e.type === 'message.added').length, 0);
});

test('L4-SQLite live_messages: bounded <=256/round CAS sweep reclaims covered/terminal/orphan/expired rows with 0 false deletes of active & unconfirmed interrupted', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-wave8-live-sqlite-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store = new EventStore(dir);
  const idleSession = makeSession('codex.source-a.live-idle');
  const activeSession: Session = {
    ...makeSession('codex.source-a.live-active'),
    activity: { state: 'running' },
  };
  store.catalog({ sessions: [idleSession, activeSession], issues: [] }, () => true, ['codex'], {
    mode: 'reconcile',
    request: 1,
  });

  const db = new DatabaseSync(join(dir, 'events.sqlite'));
  t.after(() => {
    db.close();
    store.close();
  });

  const nowMs = Date.UTC(2026, 11, 30, 12, 0, 0);
  const isoAgo = (msAgo: number) => new Date(nowMs - msAgo).toISOString();
  const DAY = 24 * 60 * 60 * 1000;

  db.exec('BEGIN IMMEDIATE');
  const insLive = db.prepare(
    `INSERT INTO live_messages(session, request, message, text, source, at, interrupted)
     VALUES(?, ?, ?, ?, ?, ?, ?)`,
  );
  const insMark = db.prepare(
    'INSERT INTO marks(session, id, digest, status, turn_id) VALUES(?, ?, ?, ?, ?)',
  );
  const insEnd = db.prepare(
    'INSERT INTO stream_ends(session, request, slot, outcome) VALUES(?, ?, ?, ?)',
  );

  // 1. 280 proven-covered rows (matching `marks`) -> MUST be reclaimed across >=2 bounded rounds.
  for (let i = 0; i < 280; i += 1) {
    const src = `mark-cov-${i}`;
    insMark.run(idleSession.id, src, 'dig', 'completed', 't1');
    insLive.run(idleSession.id, `req-cov-${i}`, 'assistant', 'done', src, isoAgo(60_000), 0);
  }
  // 2. 20 terminal stream_ends (`completed` / `failed`) -> reclaimed.
  for (let i = 0; i < 20; i += 1) {
    insEnd.run(
      idleSession.id,
      `req-end-${i}`,
      messageSlot('assistant'),
      i % 2 === 0 ? 'completed' : 'failed',
    );
    insLive.run(idleSession.id, `req-end-${i}`, 'assistant', 'done', null, isoAgo(60_000), 0);
  }
  // 3. 20 orphan deleted session rows past 10m grace -> reclaimed.
  for (let i = 0; i < 20; i += 1) {
    insLive.run(
      'codex.source-a.orphan-deleted',
      `req-orph-${i}`,
      'assistant',
      'orph',
      null,
      isoAgo(30 * 60_000),
      0,
    );
  }
  // 4. 10 active streaming rows (`source=null, interrupted=0`) -> ZERO false deletes!
  for (let i = 0; i < 10; i += 1) {
    insLive.run(
      activeSession.id,
      `req-act-${i}`,
      'assistant',
      'streaming...',
      null,
      isoAgo(5_000),
      0,
    );
  }
  // 5. 10 unconfirmed interrupted rows within 14d (5 older than 24h -> dangling diagnostics) -> ZERO false deletes!
  for (let i = 0; i < 10; i += 1) {
    insLive.run(
      idleSession.id,
      `req-int-${i}`,
      'assistant',
      'partial interrupted',
      null,
      i < 5 ? isoAgo(2 * DAY) : isoAgo(2 * 60_000),
      1,
    );
  }
  // 6. 10 expired >14d interrupted rows on idle session -> reclaimed with stream_ends='interrupted'.
  for (let i = 0; i < 10; i += 1) {
    insLive.run(
      idleSession.id,
      `req-exp-int-${i}`,
      'assistant',
      'old int',
      null,
      isoAgo(20 * DAY),
      1,
    );
  }
  // 7. 10 expired >14d completed source rows on idle session -> reclaimed with stream_ends='completed'.
  for (let i = 0; i < 10; i += 1) {
    insLive.run(
      idleSession.id,
      `req-exp-done-${i}`,
      'assistant',
      'old done',
      `src-old-${i}`,
      isoAgo(20 * DAY),
      0,
    );
  }
  db.exec('COMMIT');

  // Sweep in bounded rounds (<= 256 rows/round, <= 5ms).
  let rounds = 0;
  let totalDeleted = 0;
  let totalDangling = 0;
  let hasMore = true;
  while (hasMore && rounds < 20) {
    const res = sweepSqliteLiveMessages(db, { nowMs, maxRowsPerRound: 256, maxBudgetMs: 5 });
    assert.ok(res.examined <= 256, `round ${rounds}: examined=${res.examined} must be <= 256`);
    totalDeleted += res.deleted;
    totalDangling += res.dangling.length;
    hasMore = res.hasMore;
    rounds += 1;
  }
  assert.ok(rounds >= 2, `360 rows must take >= 2 bounded rounds (took ${rounds})`);
  assert.equal(totalDeleted, 340, 'must reclaim exactly 280+20+20+10+10 = 340 reclaimable rows');
  assert.ok(
    totalDangling >= 5,
    'must report >24h unconfirmed interrupted rows in dangling diagnostics',
  );

  const remaining = db
    .prepare('SELECT session, request, interrupted FROM live_messages ORDER BY session, request')
    .all() as Array<{ session: string; request: string; interrupted: number }>;
  assert.equal(remaining.length, 20, 'exactly 10 active + 10 unconfirmed interrupted must survive');
  assert.equal(
    remaining.filter((r) => r.session === activeSession.id).length,
    10,
    'active streaming rows: 0 false deletes',
  );
  assert.equal(
    remaining.filter((r) => r.session === idleSession.id && r.interrupted === 1).length,
    10,
    'unconfirmed interrupted rows within 14d: 0 false deletes',
  );

  // Verify stream_ends and live_versions were atomically updated.
  const versionRow = db
    .prepare('SELECT sequence FROM live_versions WHERE session = ?')
    .get(idleSession.id) as { sequence?: number } | undefined;
  assert.ok(Number(versionRow?.sequence ?? 0) >= 1, 'live_versions must advance on reclaim');
  const endRow = db
    .prepare("SELECT outcome FROM stream_ends WHERE session = ? AND request = 'req-exp-int-0'")
    .get(idleSession.id) as { outcome?: string } | undefined;
  assert.equal(endRow?.outcome, 'interrupted');

  // Verify detail() immediately reconciles `live_messages` when native transcript covers `source`.
  db.prepare(
    `INSERT INTO live_messages(session, request, message, text, source, at, interrupted)
     VALUES(?, 'req-reconcile', 'assistant', 'streamed', 'native-msg-1', ?, 0)`,
  ).run(idleSession.id, isoAgo(1_000));
  store.detail({
    session: idleSession,
    access: { mode: 'read-only', reason: 'test' },
    acceptsImages: false,
    messages: [{ id: 'native-msg-1', role: 'assistant', turnId: 't-rec', text: 'streamed' }],
  });
  const stillLive = db
    .prepare("SELECT 1 FROM live_messages WHERE session = ? AND request = 'req-reconcile'")
    .get(idleSession.id);
  assert.equal(stillLive, undefined, 'detail() must immediately reconcile covered live_messages');
});

test('L4-PGlite live_messages: symmetric bounded CAS sweep & detail() reconciliation with 0 false deletes', async (t) => {
  const fixture = await createPgliteEventFixture('pier_wave8_live_pg');
  t.after(() => fixture.close());

  const storage = await fixture.openStorage();
  t.after(() => storage.close());

  const idleSession = makeSession('codex.source-a.pg-live-idle');
  const activeSession: Session = {
    ...makeSession('codex.source-a.pg-live-active'),
    activity: { state: 'running' },
  };
  await storage.catalog(
    { sessions: [idleSession, activeSession], issues: [] },
    () => true,
    ['codex'],
    {
      mode: 'reconcile',
      request: 1,
    },
  );

  const nowMs = Date.UTC(2026, 11, 30, 12, 0, 0);
  const isoAgo = (msAgo: number) => new Date(nowMs - msAgo).toISOString();
  const DAY = 24 * 60 * 60 * 1000;

  // Seed mixed rows: 40 proven-covered, 10 terminal stream_ends, 10 orphan, 5 active, 5 unconfirmed interrupted, 5 expired >14d.
  for (let i = 0; i < 40; i += 1) {
    const src = `pg-cov-${i}`;
    await fixture.runner.query(
      `INSERT INTO ${fixture.tables.marks} (session, id, digest, status, turn_id) VALUES ($1, $2, 'd', 'completed', 't1')`,
      [idleSession.id, src],
    );
    await fixture.runner.query(
      `INSERT INTO ${fixture.tables.liveMessages} (session, request, message, text, source, at, interrupted)
       VALUES ($1, $2, 'assistant', 'done', $3, $4, FALSE)`,
      [idleSession.id, `pg-req-cov-${i}`, src, isoAgo(60_000)],
    );
  }
  for (let i = 0; i < 10; i += 1) {
    await fixture.runner.query(
      `INSERT INTO ${fixture.tables.streamEnds} (session, request, slot, outcome) VALUES ($1, $2, $3, 'completed')`,
      [idleSession.id, `pg-req-end-${i}`, messageSlot('assistant')],
    );
    await fixture.runner.query(
      `INSERT INTO ${fixture.tables.liveMessages} (session, request, message, text, source, at, interrupted)
       VALUES ($1, $2, 'assistant', 'done', NULL, $3, FALSE)`,
      [idleSession.id, `pg-req-end-${i}`, isoAgo(60_000)],
    );
  }
  for (let i = 0; i < 10; i += 1) {
    await fixture.runner.query(
      `INSERT INTO ${fixture.tables.liveMessages} (session, request, message, text, source, at, interrupted)
       VALUES ('codex.source-a.pg-orphan', $1, 'assistant', 'orph', NULL, $2, FALSE)`,
      [`pg-req-orph-${i}`, isoAgo(30 * 60_000)],
    );
  }
  for (let i = 0; i < 5; i += 1) {
    await fixture.runner.query(
      `INSERT INTO ${fixture.tables.liveMessages} (session, request, message, text, source, at, interrupted)
       VALUES ($1, $2, 'assistant', 'streaming', NULL, $3, FALSE)`,
      [activeSession.id, `pg-req-act-${i}`, isoAgo(5_000)],
    );
    await fixture.runner.query(
      `INSERT INTO ${fixture.tables.liveMessages} (session, request, message, text, source, at, interrupted)
       VALUES ($1, $2, 'assistant', 'interrupted', NULL, $3, TRUE)`,
      [idleSession.id, `pg-req-int-${i}`, isoAgo(2 * DAY)],
    );
    await fixture.runner.query(
      `INSERT INTO ${fixture.tables.liveMessages} (session, request, message, text, source, at, interrupted)
       VALUES ($1, $2, 'assistant', 'old-int', NULL, $3, TRUE)`,
      [idleSession.id, `pg-req-exp-${i}`, isoAgo(20 * DAY)],
    );
  }

  let rounds = 0;
  let totalDeleted = 0;
  let hasMore = true;
  while (hasMore && rounds < 50) {
    const res = await sweepPostgresLiveMessages(fixture.runner, fixture.tables, {
      nowMs,
      maxRowsPerRound: 32,
      maxBudgetMs: 5,
    });
    assert.ok(res.examined <= 32);
    totalDeleted += res.deleted;
    hasMore = res.hasMore;
    rounds += 1;
  }
  assert.equal(totalDeleted, 65, 'PG must reclaim exactly 40+10+10+5 = 65 reclaimable rows');

  const remaining = await fixture.runner.query<{ session: string; interrupted: boolean }>(
    `SELECT session, interrupted FROM ${fixture.tables.liveMessages}`,
  );
  assert.equal(remaining.rows.length, 10, 'PG must preserve 5 active + 5 unconfirmed interrupted');
  assert.equal(remaining.rows.filter((r) => r.session === activeSession.id).length, 5);
  assert.equal(remaining.rows.filter((r) => r.interrupted).length, 5);

  const verRes = await fixture.runner.query<{ sequence: number }>(
    `SELECT sequence FROM ${fixture.tables.liveVersions} WHERE session = $1`,
    [idleSession.id],
  );
  assert.ok(Number(verRes.rows[0]?.sequence ?? 0) >= 1);

  // Verify PG detail() immediately reconciles covered live_messages.
  await fixture.runner.query(
    `INSERT INTO ${fixture.tables.liveMessages} (session, request, message, text, source, at, interrupted)
     VALUES ($1, 'pg-req-rec', 'assistant', 'streamed', 'pg-native-1', $2, FALSE)`,
    [idleSession.id, isoAgo(1_000)],
  );
  await storage.detail({
    session: idleSession,
    access: { mode: 'read-only', reason: 'test' },
    acceptsImages: false,
    messages: [{ id: 'pg-native-1', role: 'assistant', turnId: 't-rec', text: 'streamed' }],
  });
  const stillLive = await fixture.runner.query(
    `SELECT 1 FROM ${fixture.tables.liveMessages} WHERE session = $1 AND request = 'pg-req-rec'`,
    [idleSession.id],
  );
  assert.equal(
    stillLive.rows.length,
    0,
    'PG detail() must immediately reconcile covered live_messages',
  );
});
