import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { createPierHub } from '../packages/hub/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { WorkspacePermissionSettingsStore } from '../apps/daemon/src/permission-defaults.ts';
import { resolveWorkspacePermissionSettings } from '../apps/daemon/src/server/permission-chain.ts';
import {
  POSTGRES_MIGRATIONS,
  postgresTables,
  runPostgresMigrations,
} from '../apps/daemon/src/storage/postgres-schema.ts';
import { PostgresWorkspacePermissionSettings } from '../apps/daemon/src/storage/postgres-workspace-permissions.ts';
import { checkWorkspaceDefaults } from './helpers/workspace-permissions.ts';

test('PostgreSQL workspace permissions apply to live dispatch across replicas', async (t) => {
  const db = new PGlite();
  try {
    await db.waitReady;
    await checkWorkspaceDefaults(t, { executor: db });
  } finally {
    await db.close();
  }
});

test('PG upgrade never imports a node policy, including after a shared clear', async () => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-upgrade-'));
  const db = new PGlite();
  const path = join(root, 'workspace-settings.json');
  const legacy = JSON.stringify({ version: 1, defaultDispatchPermissionMode: 'full-access' });
  const database = { executor: db, schema: 'upgrade' };
  const open = (stateDir: string) => createPierHub({ stateDir, database });
  try {
    await db.waitReady;
    await writeFile(path, '[]');
    await assert.rejects(open(root), /workspace-settings\.json 格式无效/);
    await writeFile(path, legacy);
    await assert.rejects(open(root), /Unconfirmed workspace-settings\.json/);
    const rows = await db.query('SELECT key FROM upgrade.pier_journal_settings WHERE key=$1', [
      'workspace:default-dispatch-permission-mode',
    ]);
    assert.deepEqual(rows.rows, []);
    const clean = await open(join(root, 'clean'));
    try {
      const baseUrl = await clean.listen({ host: '127.0.0.1', port: 0 });
      const admin = new PierClient({ baseUrl, token: clean.masterToken });
      for (const mode of ['ask', 'unset'] as const) {
        await admin.setWorkspacePermissionDefault(mode);
        const reopened = await open(root);
        try {
          const url = await reopened.listen({ host: '127.0.0.1', port: 0 });
          const client = new PierClient({ baseUrl: url, token: reopened.masterToken });
          assert.equal(
            (await client.getWorkspacePermissionDefault()).defaultDispatchPermissionMode,
            mode === 'unset' ? null : mode,
          );
          assert.equal(await readFile(path, 'utf8'), legacy);
        } finally {
          await reopened.close();
        }
      }
    } finally {
      await clean.close();
    }
    await db.query("UPDATE upgrade.pier_journal_settings SET value='bad' WHERE key=$1", [
      'workspace:default-dispatch-permission-mode',
    ]);
    await assert.rejects(open(join(root, 'empty')), /Invalid PostgreSQL workspace/);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('a PostgreSQL journal without a shared settings dependency cannot use the local file', () => {
  assert.throws(
    () => resolveWorkspacePermissionSettings({ directory: tmpdir() }, 'postgres'),
    /Missing or invalid journal\.workspacePermissionSettings/,
  );
});

test('local Hub reopens the existing JSON and keeps clears local across restarts', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workspace-local-'));
  const file = join(stateDir, 'workspace-settings.json');
  try {
    await writeFile(file, JSON.stringify({ version: 1, defaultDispatchPermissionMode: 'ask' }));
    for (const expected of ['ask', 'read-only', null] as const) {
      const hub = await createPierHub({ stateDir, env: {} });
      try {
        assert.equal(hub.storage.driver, 'sqlite');
        const baseUrl = await hub.listen({ host: '127.0.0.1', port: 0 });
        const admin = new PierClient({ baseUrl, token: hub.masterToken });
        assert.equal(
          (await admin.getWorkspacePermissionDefault()).defaultDispatchPermissionMode,
          expected,
        );
        if (expected !== null) {
          const next = expected === 'ask' ? 'read-only' : null;
          assert.deepEqual(await admin.setWorkspacePermissionDefault(next ?? 'unset'), {
            defaultDispatchPermissionMode: next,
          });
          assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {
            version: 1,
            defaultDispatchPermissionMode: next,
          });
        }
      } finally {
        await hub.close();
      }
    }
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('P1-16: PG cold upgrade permission-default revision strictly matches local store (1 -> 2 on first write)', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-p116-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const db = new PGlite();
  await db.waitReady;
  t.after(() => db.close());

  const runTx = <T>(
    fn: (tx: {
      query: <R extends Record<string, unknown> = Record<string, unknown>>(
        sql: string,
        params?: readonly unknown[],
      ) => Promise<{ rows: R[]; rowCount: number }>;
    }) => Promise<T>,
  ) =>
    db.transaction(async (tx) =>
      fn({
        query: async <R extends Record<string, unknown> = Record<string, unknown>>(
          sql: string,
          params?: readonly unknown[],
        ) => {
          const res = await tx.query<R>(sql, params ? [...params] : undefined);
          return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
        },
      }),
    );

  // 1. Seed pre-v24 PG schema with an existing permission-default row and NO :revision row.
  const pre24 = POSTGRES_MIGRATIONS.filter((m) => m.version < 24);
  await runPostgresMigrations(runTx, 'p116_migrated', pre24);
  const migratedTables = postgresTables('p116_migrated');
  await db.query(
    `INSERT INTO ${migratedTables.journalSettings} (key, value)
     VALUES ('workspace:default-dispatch-permission-mode', 'auto')`,
  );
  // Apply v24+ migrations -> v24 backfills revision baseline '1'.
  const newlyApplied = await runPostgresMigrations(runTx, 'p116_migrated', POSTGRES_MIGRATIONS);
  assert.deepEqual(newlyApplied, [24, 25, 26, 27, 28]);
  const migratedPg = new PostgresWorkspacePermissionSettings(
    {
      query: async <R extends Record<string, unknown> = Record<string, unknown>>(
        sql: string,
        params?: readonly unknown[],
      ) => {
        const res = await db.query<R>(sql, params ? [...params] : undefined);
        return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
      },
    },
    migratedTables,
  );

  // 2. Also verify unmigrated legacy PG table without :revision row directly matches local JSON cold upgrade.
  await db.exec('CREATE SCHEMA IF NOT EXISTS p116_direct');
  await db.exec(
    'CREATE TABLE IF NOT EXISTS p116_direct.pier_journal_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  );
  await db.query(
    `INSERT INTO p116_direct.pier_journal_settings (key, value)
     VALUES ('workspace:default-dispatch-permission-mode', 'auto')`,
  );
  const directPg = new PostgresWorkspacePermissionSettings(
    {
      query: async <R extends Record<string, unknown> = Record<string, unknown>>(
        sql: string,
        params?: readonly unknown[],
      ) => {
        const res = await db.query<R>(sql, params ? [...params] : undefined);
        return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
      },
    },
    postgresTables('p116_direct'),
  );

  await writeFile(
    join(root, 'workspace-settings.json'),
    JSON.stringify({ version: 1, defaultDispatchPermissionMode: 'auto' }) + '\n',
  );
  const localStore = new WorkspacePermissionSettingsStore(root);

  for (const [label, store] of [
    ['local', localStore],
    ['pg-migrated', migratedPg],
    ['pg-direct', directPg],
  ] as const) {
    assert.deepEqual(
      await store.getDefaultDispatchPermissionState(),
      { mode: 'auto', revision: 1 },
      `${label}: initial cold-upgrade read returns revision 1`,
    );
    assert.deepEqual(
      await store.setDefaultDispatchPermissionModeWithRevision('auto'),
      { mode: 'auto', revision: 1, changed: false },
      `${label}: unchanged write preserves revision 1`,
    );
    assert.deepEqual(
      await store.setDefaultDispatchPermissionModeWithRevision('read-only'),
      { mode: 'read-only', revision: 2, changed: true },
      `${label}: first real write advances revision 1 -> 2`,
    );
  }
});
