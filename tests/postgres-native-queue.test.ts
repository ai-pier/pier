import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { Session } from '../packages/core/src/index.ts';
import type { StoredEventRow } from '../apps/daemon/src/storage/event-types.ts';
import { postgresEventTables } from '../apps/daemon/src/storage/postgres-events-schema.ts';
import { createPostgresHubStorage } from '../apps/daemon/src/storage/postgres.ts';
import type { SqlExecutor } from '../apps/daemon/src/storage/types.ts';

const tables = postgresEventTables('native_test');
const known = 'codex.known';
const pending = 'codex.pending';

async function fixture(t: TestContext) {
  const db = new PGlite();
  const stateDir = await mkdtemp(join(tmpdir(), 'native-queue-'));
  let afterInsert: (() => Promise<void>) | undefined;
  let afterCandidateLock: (() => Promise<void>) | undefined;
  const seenSqls: string[] = [];
  const executor: SqlExecutor = {
    async query<Row extends Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
      seenSqls.push(sql);
      const result = await db.query<Row>(sql, params?.slice());
      if (afterCandidateLock && sql.includes('FOR SHARE OF s')) {
        const run = afterCandidateLock;
        afterCandidateLock = undefined;
        await run();
      }
      // Inject a write at the statement boundary, even when no events were inserted.
      if (afterInsert && sql.includes(`INSERT INTO ${tables.events}`)) {
        const run = afterInsert;
        afterInsert = undefined;
        await run();
      }
      return result;
    },
  };
  const storage = createPostgresHubStorage({
    name: 'native-test',
    stateDir,
    schema: tables.schema,
    executor,
  });
  t.after(async () => {
    await storage.close();
    await db.close();
    await rm(stateDir, { recursive: true, force: true });
  });
  await storage.init();
  const events = storage.events;
  const seen: StoredEventRow[] = [];
  events.subscribe((row) => seen.push(row));
  async function observe(id: string) {
    await db.query(
      `INSERT INTO ${tables.observed} (id, cwd, agent, summary, state)
       VALUES ($1, $2, 'codex', '', 'idle')`,
      [id, stateDir],
    );
  }
  await observe(known);
  return {
    db,
    events,
    seen,
    seenSqls,
    observe,
    queue: (id: string, turnId: string) =>
      events.queueNative(id, { type: 'turn.completed', turnId }),
    async queued() {
      const result = await db.query<{ turn: string }>(
        `SELECT payload::jsonb->>'turnId' AS turn FROM ${tables.nativeQueue} ORDER BY seq`,
      );
      return result.rows.map((row) => row.turn);
    },
    async publishWithWrite(write: () => Promise<void>) {
      afterInsert = write;
      await events.publishNative();
      assert.equal(afterInsert, undefined, 'the interleaved write must have run');
    },
    async publishWithCandidateDrift(write: () => Promise<void>) {
      afterCandidateLock = write;
      await events.publishNative();
      assert.equal(afterCandidateLock, undefined, 'the candidate-drift write must have run');
    },
  };
}

test('native publish leaves later arrivals and newly observed sessions for the next batch', async (t) => {
  const { events, seen, queue, queued, observe, publishWithWrite } = await fixture(t);
  await queue(known, 'control');
  await events.publishNative();
  const { last } = await events.bounds();
  await queue(pending, 'waiting');
  await publishWithWrite(async () => {
    assert.deepEqual(
      seen.map(({ event }) => event.turnId),
      ['control'],
    );
    await observe(pending);
    await queue(known, 'between');
  });
  assert.deepEqual(await queued(), ['waiting', 'between']);
  assert.deepEqual(await events.page(last), []);
  assert.equal((await events.bounds()).last, last);
  assert.equal(seen.length, 1);

  await queue(known, 'between');
  await events.publishNative();
  const rows = await events.page(last);
  assert.deepEqual(
    rows.map(({ event }) => [event.sessionId, event.turnId]),
    [
      [pending, 'waiting'],
      [known, 'between'],
    ],
  );
  const head = rows[1].event.cursor;
  assert.ok(last < rows[0].event.cursor && rows[0].event.cursor < head);
  assert.deepEqual(await events.replay(last), { head, reset: undefined, rows });
  assert.deepEqual(await queued(), []);

  await queue(known, 'between');
  await events.publishNative();
  assert.deepEqual(await queued(), []);
  assert.equal((await events.bounds()).last, head);
  assert.deepEqual(await events.page(last), rows);
  assert.deepEqual(seen, await events.page(0));
});

test('native expiry is strict and only drops unobserved transitions', async (t) => {
  const { db, events, seen, queue, queued, observe } = await fixture(t);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const cutoff = now - 3_600_000;
  for (const [turn, offset] of [
    ['expired', -1],
    ['boundary', 0],
    ['fresh', 1],
    ['known', -1],
  ] as const) {
    await queue(turn === 'known' ? known : pending, turn);
    await db.query(
      `UPDATE ${tables.nativeQueue} SET at = $1 WHERE payload::jsonb->>'turnId' = $2`,
      [new Date(cutoff + offset).toISOString(), turn],
    );
  }
  await events.publishNative();
  assert.deepEqual(await queued(), ['boundary', 'fresh']);
  assert.deepEqual(
    seen.map(({ event }) => event.turnId),
    ['known'],
  );
  assert.equal(seen[0].event.observedAt, new Date(cutoff - 1).toISOString());
  await observe(pending);
  await events.publishNative();
  assert.deepEqual(await queued(), []);
  assert.deepEqual(
    seen.map(({ event }) => event.turnId),
    ['known', 'boundary', 'fresh'],
  );
  assert.deepEqual(await events.page(0), seen);
});

test('a failed native cursor write rolls back dequeue and events without notifying', async (t) => {
  const { db, events, seen, queue, queued } = await fixture(t);
  await queue(known, 'first');
  await events.publishNative();
  const before = await events.bounds();
  await queue(known, 'second');
  await db.query(`ALTER TABLE ${tables.settings}
    ADD CONSTRAINT reject_head CHECK (key <> 'events_last_id') NOT VALID`);
  await assert.rejects(events.publishNative(), /reject_head/);
  assert.deepEqual(await queued(), ['second']);
  assert.deepEqual(await events.bounds(), before);
  assert.deepEqual(await events.page(before.last), []);
  assert.deepEqual(
    seen.map(({ event }) => event.turnId),
    ['first'],
  );

  await db.query(`ALTER TABLE ${tables.settings} DROP CONSTRAINT reject_head`);
  await events.publishNative();
  assert.deepEqual(await queued(), []);
  assert.deepEqual(
    seen.map(({ event }) => event.turnId),
    ['first', 'second'],
  );
  assert.deepEqual(await events.page(0), seen);
  assert.equal((await events.bounds()).last, seen[1].event.cursor);
});

test('PostgreSQL publishNative blocks invisible transitions without dropping cold-start queue entries until verified', async (t) => {
  const { db, events, seen, queue, queued, observe } = await fixture(t);
  const blocked = 'codex.blocked';
  await observe(blocked);

  let allowBlocked = true;
  events.configureSessionPublicationPolicy?.((id) => (id === blocked ? allowBlocked : true));

  await queue(known, 'visible-turn');
  await queue(blocked, 'deferred-turn');
  allowBlocked = false;

  const before = (await events.bounds()).last;
  await events.publishNative();

  const published = await events.page(before);
  assert.deepEqual(
    published.map(({ event }) => [event.sessionId, event.turnId]),
    [[known, 'visible-turn']],
    'PostgreSQL publishNative must not publish transitions for invisible sessions',
  );
  assert.deepEqual(
    seen.map(({ event }) => [event.sessionId, event.turnId]),
    [[known, 'visible-turn']],
  );
  assert.deepEqual(
    await queued(),
    ['deferred-turn'],
    'unverified observed queue entries must stay queued like SQLite instead of being lost',
  );

  // Also ensure a still-unobserved session stays queued until observed.
  await queue(pending, 'unobserved-turn');
  await events.publishNative();
  assert.deepEqual(await queued(), ['deferred-turn', 'unobserved-turn']);

  // Verify no hidden event leaked into pier_events directly in PostgreSQL.
  const leaked = await db.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM ${tables.events} WHERE session = $1`,
    [blocked],
  );
  assert.equal(Number(leaked.rows[0]?.count ?? 0), 0);

  // Once visibility is confirmed, the deferred transition publishes cleanly and drains.
  allowBlocked = true;
  const beforeVerify = (await events.bounds()).last;
  await events.publishNative();
  assert.deepEqual(
    (await events.page(beforeVerify)).map(({ event }) => [event.sessionId, event.turnId]),
    [[blocked, 'deferred-turn']],
  );
  assert.deepEqual(await queued(), ['unobserved-turn']);
});

test('PostgreSQL indexed catalog immediately purges sessions with moved disallowed cwd or excludedIds', async (t) => {
  const { db, events } = await fixture(t);
  const makeSession = (id: string, cwd: string): Session => ({
    id,
    nativeId: id.replace(/^codex\./, ''),
    agent: 'codex',
    title: `Session ${id}`,
    cwd,
    updatedAt: '2026-12-21T00:00:00.000Z',
    activity: { state: 'idle' },
  });

  const sKeep = makeSession('codex.pg-keep', '/allowed/keep');
  const sMovedDirect = makeSession('codex.pg-moved-direct', '/allowed/direct');
  const sMovedExcluded = makeSession('codex.pg-moved-excluded', '/allowed/excluded');
  const isAllowed = (_id: string, cwd: string) => cwd.startsWith('/allowed/');

  await events.catalog(
    { sessions: [sKeep, sMovedDirect, sMovedExcluded], issues: [] },
    isAllowed,
    ['codex'],
    { mode: 'reconcile', request: 1 },
  );
  for (const s of [sMovedDirect, sMovedExcluded]) {
    await events.detail(
      {
        session: s,
        access: { mode: 'reply' },
        acceptsImages: false,
        messages: [{ id: `m-${s.id}`, turnId: 't-1', role: 'assistant', text: 'secret' }],
      },
      { turns: [{ id: 't-1', revision: '1' }], readTurns: ['t-1'] },
    );
  }

  // Indexed scan: sMovedDirect arrives with a disallowed new cwd; sMovedExcluded is omitted but listed in excludedIds.
  await events.catalog(
    {
      sessions: [sKeep, { ...sMovedDirect, cwd: '/forbidden/direct' }],
      issues: [],
    },
    isAllowed,
    ['codex'],
    { mode: 'indexed', request: 1, excludedIds: new Set([sMovedExcluded.id]) },
  );

  assert.equal(await events.known(sKeep.id), true);
  assert.equal(
    await events.known(sMovedDirect.id),
    false,
    'PG indexed catalog must immediately purge present session whose cwd moved outside allowed dirs',
  );
  assert.equal(
    await events.known(sMovedExcluded.id),
    false,
    'PG indexed catalog must immediately purge omitted session listed in excludedIds',
  );
  assert.deepEqual(
    (await events.catalogAfter(0))?.list.sessions.map((s) => s.id),
    [sKeep.id],
  );
  for (const purgedId of [sMovedDirect.id, sMovedExcluded.id]) {
    const marks = await db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM ${tables.marks} WHERE session = $1`,
      [purgedId],
    );
    assert.equal(Number(marks.rows[0].count), 0);
  }
});

test('PostgreSQL catalog purges native_queue and live_items even for excluded sessions never in observed', async (t) => {
  const { db, events, queue, queued } = await fixture(t);
  const neverObservedExcluded = 'codex.never-observed-excluded';
  const neverObservedDirect = 'codex.never-observed-direct';

  await queue(neverObservedExcluded, 'hidden-excluded-turn');
  await queue(neverObservedDirect, 'hidden-direct-turn');
  await db.query(
    `INSERT INTO ${tables.liveItems} (session, turn, item, observer, from_start, text, at)
     VALUES ($1, 't1', 'i1', 'obs', TRUE, 'secret', $2)`,
    [neverObservedExcluded, new Date().toISOString()],
  );
  assert.deepEqual(await queued(), ['hidden-excluded-turn', 'hidden-direct-turn']);

  const directSession: Session = {
    id: neverObservedDirect,
    nativeId: 'never-observed-direct',
    agent: 'codex',
    title: 'Forbidden',
    cwd: '/forbidden/dir',
    updatedAt: '2026-12-21T00:00:00.000Z',
    activity: { state: 'idle' },
  };
  await events.catalog(
    { sessions: [directSession], issues: [] },
    (_id, cwd) => cwd.startsWith('/allowed/'),
    ['codex'],
    { mode: 'indexed', request: 1, excludedIds: new Set([neverObservedExcluded]) },
  );

  assert.deepEqual(
    await queued(),
    [],
    'excluded sessions never present in observed must still have native_queue purged',
  );
  const remainingLive = await db.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM ${tables.liveItems} WHERE session = $1`,
    [neverObservedExcluded],
  );
  assert.equal(Number(remainingLive.rows[0].count), 0);

  // Even if the session later becomes visible, no stale transition from the excluded period replays.
  const reborn: Session = {
    id: neverObservedExcluded,
    nativeId: 'never-observed-excluded',
    agent: 'codex',
    title: 'Reborn',
    cwd: '/allowed/dir',
    updatedAt: '2026-12-21T00:01:00.000Z',
    activity: { state: 'idle' },
  };
  const beforeReborn = (await events.bounds()).last;
  await events.catalog(
    { sessions: [reborn], issues: [] },
    (_id, cwd) => cwd.startsWith('/allowed/'),
    ['codex'],
    { mode: 'reconcile', request: 2 },
  );
  await events.publishNative();
  assert.deepEqual(
    (await events.page(beforeReborn)).filter((r) => r.event.type === 'turn.completed'),
    [],
  );
});

test('PostgreSQL writeStream rejects invisible sessions before writing live_messages, live_versions, or events', async (t) => {
  const { db, events } = await fixture(t);
  const hiddenScope = { id: 'codex.hidden-stream', agent: 'codex' as const, cwd: '/forbidden/dir' };
  events.configureSessionPublicationPolicy?.((_id, cwd) => cwd.startsWith('/allowed/'));

  const before = (await events.bounds()).last;
  await events.stream(hiddenScope, 'req-1', {
    type: 'start',
    messageId: 'm-1',
    text: 'confidential',
  });
  const applied = await events.applyBrokerStream('broker-epoch-1', 1, hiddenScope, 'req-2', {
    type: 'start',
    messageId: 'm-2',
    text: 'confidential-broker',
  });
  assert.equal(applied, false);

  const liveMsgCount = await db.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM ${tables.liveMessages} WHERE session = $1`,
    [hiddenScope.id],
  );
  const liveVerCount = await db.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM ${tables.liveVersions} WHERE session = $1`,
    [hiddenScope.id],
  );
  assert.equal(
    Number(liveMsgCount.rows[0].count),
    0,
    'blocked writeStream must write 0 live_messages',
  );
  assert.equal(
    Number(liveVerCount.rows[0].count),
    0,
    'blocked writeStream must write 0 live_versions',
  );
  assert.equal((await events.readLive(hiddenScope.id)).version.sequence, 0);
  assert.deepEqual(await events.page(before), []);
});

test('PostgreSQL publishNative locks observed rows FOR SHARE and never drops queued events on cwd drift', async (t) => {
  const { db, events, seenSqls, queue, queued, publishWithCandidateDrift } = await fixture(t);
  events.configureSessionPublicationPolicy?.((_id, cwd) => cwd !== '/forbidden/dir');

  await queue(known, 'drift-turn');
  const before = (await events.bounds()).last;

  // Simulate cwd changing between the locked candidate SELECT and the dequeue+insert CTE.
  await publishWithCandidateDrift(async () => {
    await db.query(`UPDATE ${tables.observed} SET cwd = $1 WHERE id = $2`, ['/allowed/v2', known]);
  });

  assert.ok(
    seenSqls.some((sql) => sql.includes('FOR SHARE OF s')),
    'publishNative must lock candidate observed rows with FOR SHARE',
  );
  assert.deepEqual(
    await queued(),
    ['drift-turn'],
    'if observed.cwd drifted before dequeue, transition must remain queued instead of being deleted without insert',
  );
  assert.deepEqual(await events.page(before), []);

  // Next publishNative observes the updated allowed cwd and publishes without losing the event.
  await events.publishNative();
  assert.deepEqual(await queued(), []);
  const published = await events.page(before);
  assert.equal(published.length, 1);
  assert.equal(published[0].cwd, '/allowed/v2');
  assert.equal(published[0].event.turnId, 'drift-turn');
});
