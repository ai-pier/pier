import assert from 'node:assert/strict';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import {
  POSTGRES_MIGRATIONS,
  runPostgresMigrations,
  type PostgresMigration,
} from '../src/storage/postgres-schema.ts';

const temporary = { version: 9, name: '009_session_permission_revision', statements: () => [] };
const official = { version: 9, name: '009_event_live_input', statements: () => [] };

test('duplicate migration versions fail before starting a transaction, even with identical names', async () => {
  for (const other of [temporary, official]) {
    await assert.rejects(
      runPostgresMigrations(async () => assert.fail('transaction started'), 'public', [
        temporary,
        other,
      ]),
      /Duplicate PostgreSQL migration version 9/,
    );
  }
});

test('011 alone introduces the permission revision on old and empty schemas', async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  const migrate = (schema: string, batch?: readonly PostgresMigration[]) =>
    runPostgresMigrations((fn) => db.transaction(fn), schema, batch);
  const columns = async (schema: string) =>
    (
      await db.query(
        `SELECT data_type, is_nullable, column_default FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'pier_session_permissions' AND column_name = 'revision'`,
        [schema],
      )
    ).rows;
  const before = POSTGRES_MIGRATIONS.filter((m) => m.version < 11);
  const migration011 = POSTGRES_MIGRATIONS.filter((m) => m.version === 11);
  const after011 = POSTGRES_MIGRATIONS.filter((m) => m.version > 11).map((m) => m.version);
  await migrate('old', before);
  assert.deepEqual(await columns('old'), []);
  await db.exec(`INSERT INTO old.pier_session_permissions VALUES ('kept', 'plan', 'then')`);
  assert.deepEqual(await migrate('old', migration011), [11]);
  assert.deepEqual((await db.query('SELECT * FROM old.pier_session_permissions')).rows, [
    { session_id: 'kept', permission_mode: 'plan', updated_at: 'then', revision: 0 },
  ]);
  assert.deepEqual(await migrate('old'), after011);
  await migrate('cold');
  for (const schema of ['old', 'cold']) {
    assert.deepEqual(await columns(schema), [
      { data_type: 'integer', is_nullable: 'NO', column_default: '0' },
    ]);
    assert.deepEqual(await migrate(schema), []);
  }
});

test('a known ledger mismatch stops the whole batch and preserves external versions and timestamps', async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  const migrate = (...batch: PostgresMigration[]) =>
    runPostgresMigrations((fn) => db.transaction(fn), 'public', batch);
  const ledger = async () =>
    (await db.query('SELECT * FROM pier_schema_migrations ORDER BY version')).rows;
  const external = { version: 40, name: 'external', statements: () => [] };
  assert.deepEqual(await migrate(external, temporary), [9, 40]);
  const original = await ledger();
  assert.deepEqual(await migrate(temporary), []);
  assert.deepEqual(await migrate(external), []);
  let started = false;
  const earlier = {
    version: 1,
    name: 'earlier',
    statements() {
      started = true;
      return [];
    },
  };
  await assert.rejects(
    migrate(earlier, official),
    /version 9 mismatch.*009_session_permission_revision.*009_event_live_input/,
  );
  assert.equal(started, false);
  assert.deepEqual(await ledger(), original);

  // A collision after preflight must abort instead of claiming that the version was applied.
  await assert.rejects(
    migrate({
      ...earlier,
      statements: () => [
        "INSERT INTO pier_schema_migrations (version, name) VALUES (1, 'unexpected')",
      ],
    }),
    { code: '23505' },
  );
  assert.deepEqual(await ledger(), original);
});
