import assert from 'node:assert/strict';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { prunePostgresMarks } from '../apps/daemon/src/storage/postgres-events-maintenance.ts';
import { postgresEventTables } from '../apps/daemon/src/storage/postgres-events-schema.ts';
import type { PgRunner } from '../apps/daemon/src/storage/postgres.ts';
import type { SqlExecutor } from '../apps/daemon/src/storage/types.ts';

const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);
const DAY = 24 * 60 * 60 * 1000;

function iso(daysAgo: number): string {
  return new Date(NOW - daysAgo * DAY).toISOString();
}

async function createRunner(): Promise<{
  db: PGlite;
  runner: PgRunner;
  close: () => Promise<void>;
}> {
  const db = new PGlite();
  const executor: SqlExecutor = {
    query: (sql, params) => db.query(sql, params as never[] | undefined),
  };
  const runner: PgRunner = {
    query: executor.query,
    async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
      await db.query('BEGIN');
      try {
        const value = await fn(executor);
        await db.query('COMMIT');
        return value;
      } catch (error) {
        await db.query('ROLLBACK');
        throw error;
      }
    },
    async withAdvisoryLock<T>(_key: string, fn: () => Promise<T>) {
      return { acquired: true as const, value: await fn() };
    },
    async ping() {
      return true;
    },
    async close() {
      await db.close();
    },
  };
  return {
    db,
    runner,
    close: async () => db.close(),
  };
}

async function seedSchema(db: PGlite, schema: string) {
  const t = postgresEventTables(schema);
  await db.query(`CREATE SCHEMA ${t.schema}`);
  await db.query(`CREATE TABLE ${t.marks} (session TEXT NOT NULL, id TEXT NOT NULL)`);
  await db.query(
    `CREATE TABLE ${t.observed} (id TEXT PRIMARY KEY, marks_resync INTEGER NOT NULL DEFAULT 0)`,
  );
  await db.query(`CREATE TABLE ${t.localCatalog} (id TEXT PRIMARY KEY, payload JSONB NOT NULL)`);
  return t;
}

async function addSession(
  db: PGlite,
  t: ReturnType<typeof postgresEventTables>,
  session: string,
  marks: number,
  options: { observed?: boolean; updatedAt?: string | null } = {},
) {
  for (let i = 0; i < marks; i += 1) {
    await db.query(`INSERT INTO ${t.marks} (session, id) VALUES ($1, $2)`, [
      session,
      `${session}-m${i}`,
    ]);
  }
  if (options.observed) {
    await db.query(`INSERT INTO ${t.observed} (id) VALUES ($1)`, [session]);
  }
  if (options.updatedAt !== undefined) {
    await db.query(`INSERT INTO ${t.localCatalog} (id, payload) VALUES ($1, $2::jsonb)`, [
      session,
      JSON.stringify({ updatedAt: options.updatedAt }),
    ]);
  }
}

async function markCount(db: PGlite, table: string, session: string): Promise<number> {
  const row = await db.query<{ c: number }>(
    `SELECT COUNT(*)::int AS c FROM ${table} WHERE session = $1`,
    [session],
  );
  return Number(row.rows[0]?.c ?? 0);
}

async function resyncFlag(db: PGlite, table: string, session: string): Promise<number | null> {
  const row = await db.query<{ marks_resync: number }>(
    `SELECT marks_resync FROM ${table} WHERE id = $1`,
    [session],
  );
  return row.rows[0]?.marks_resync ?? null;
}

test('prunePostgresMarks applies TTL, orphan and resync semantics like the SQLite sweep', async () => {
  const { db, runner, close } = await createRunner();
  try {
    const t = await seedSchema(db, 'pg_marks_parity');
    await addSession(db, t, 'old-live', 3, { observed: true, updatedAt: iso(30) });
    await addSession(db, t, 'old-ghost', 2, { observed: false, updatedAt: iso(30) });
    await addSession(db, t, 'fresh-ghost', 2, { observed: false, updatedAt: iso(1) });
    await addSession(db, t, 'bare-ghost', 1, { observed: false });
    await addSession(db, t, 'fresh-live', 2, { observed: true, updatedAt: iso(1) });

    const result = await prunePostgresMarks(runner, t, { now: NOW });

    assert.equal(result.deletedMarks, 8);
    assert.equal(result.orphanSessions, 2);
    assert.deepEqual(
      new Set(result.prunedSessions),
      new Set(['old-live', 'old-ghost', 'fresh-ghost', 'bare-ghost']),
    );
    assert.equal(await markCount(db, t.marks, 'fresh-live'), 2);
    assert.equal(await markCount(db, t.marks, 'old-live'), 0);
    assert.equal(await resyncFlag(db, t.observed, 'old-live'), 1);
    assert.equal(await resyncFlag(db, t.observed, 'fresh-live'), 0);
    assert.equal(await resyncFlag(db, t.observed, 'fresh-ghost'), null);
  } finally {
    await close();
  }
});

test('prunePostgresMarks hard cap reaps oldest catalog activity first', async () => {
  const { db, runner, close } = await createRunner();
  try {
    const t = await seedSchema(db, 'pg_marks_cap');
    await addSession(db, t, 's-old', 4, { observed: true, updatedAt: iso(10) });
    await addSession(db, t, 's-mid', 4, { observed: true, updatedAt: iso(5) });
    await addSession(db, t, 's-new', 4, { observed: true, updatedAt: iso(1) });
    await addSession(db, t, 's-newest', 2, { observed: true, updatedAt: iso(0) });

    const result = await prunePostgresMarks(runner, t, {
      now: NOW,
      retentionMs: 100 * 365 * 24 * 60 * 60 * 1000,
      hardCap: 6,
    });

    assert.equal(result.deletedMarks, 8);
    assert.deepEqual(new Set(result.prunedSessions), new Set(['s-old', 's-mid']));
    assert.equal(await markCount(db, t.marks, 's-new'), 4);
    assert.equal(await markCount(db, t.marks, 's-newest'), 2);
    assert.equal(await resyncFlag(db, t.observed, 's-old'), 1);
    assert.equal(await resyncFlag(db, t.observed, 's-new'), 0);
  } finally {
    await close();
  }
});

test('prunePostgresMarks counts an expired orphan only once before the hard cap', async () => {
  const { db, runner, close } = await createRunner();
  try {
    const t = await seedSchema(db, 'pg_marks_overlap_cap');
    await addSession(db, t, 'expired-orphan', 6, { observed: false, updatedAt: iso(30) });
    await addSession(db, t, 'fresh-ghost', 2, { observed: false, updatedAt: iso(1) });
    await addSession(db, t, 'fresh-live', 4, { observed: true, updatedAt: iso(1) });

    const result = await prunePostgresMarks(runner, t, { now: NOW, hardCap: 3 });

    assert.equal(result.deletedMarks, 12);
    assert.equal(result.orphanSessions, 1);
    assert.deepEqual(
      new Set(result.prunedSessions),
      new Set(['expired-orphan', 'fresh-ghost', 'fresh-live']),
    );
    assert.equal(await markCount(db, t.marks, 'fresh-live'), 0);
    assert.equal(await resyncFlag(db, t.observed, 'fresh-live'), 1);
  } finally {
    await close();
  }
});

test('prunePostgresMarks sets the resync flag before deleting a session in the same transaction', async () => {
  const { db, runner, close } = await createRunner();
  try {
    const t = await seedSchema(db, 'pg_marks_order');
    await addSession(db, t, 'old-live', 2, { observed: true, updatedAt: iso(30) });
    const queries: string[] = [];
    const orderingRunner: PgRunner = {
      ...runner,
      async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
        return runner.transaction(async (tx) => {
          const tracingTx: SqlExecutor = {
            query: async (sql, params) => {
              queries.push(sql);
              return tx.query(sql, params);
            },
          };
          return fn(tracingTx);
        });
      },
    };

    const result = await prunePostgresMarks(orderingRunner, t, { now: NOW });

    assert.equal(result.deletedMarks, 2);
    const flagIndex = queries.findIndex((sql) => sql.includes('SET marks_resync = 1'));
    const deleteIndex = queries.findIndex((sql) => sql.includes(`DELETE FROM ${t.marks}`));
    assert.ok(flagIndex >= 0);
    assert.ok(deleteIndex >= 0);
    assert.ok(flagIndex < deleteIndex, 'flag is written before marks are removed');
    assert.equal(await resyncFlag(db, t.observed, 'old-live'), 1);
  } finally {
    await close();
  }
});

test('prunePostgresMarks keeps sessions whose catalog age is unparseable', async () => {
  const { db, runner, close } = await createRunner();
  try {
    const t = await seedSchema(db, 'pg_marks_badage');
    await addSession(db, t, 'bad-age', 3, { observed: true, updatedAt: 'not-a-timestamp' });

    const result = await prunePostgresMarks(runner, t, { now: NOW });

    assert.equal(result.deletedMarks, 0);
    assert.deepEqual(result.prunedSessions, []);
    assert.equal(await markCount(db, t.marks, 'bad-age'), 3);
    assert.equal(await resyncFlag(db, t.observed, 'bad-age'), 0);
  } finally {
    await close();
  }
});
