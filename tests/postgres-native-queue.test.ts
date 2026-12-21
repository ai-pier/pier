import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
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
  const executor: SqlExecutor = {
    async query<Row extends Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
      const result = await db.query<Row>(sql, params?.slice());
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
