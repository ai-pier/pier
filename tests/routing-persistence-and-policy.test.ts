import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type {
  PluginPostgresDatabaseContext,
  PluginSqlExecutor,
} from '../packages/core/src/plugin.ts';
import {
  loadRoutingPolicyPack,
  routingPolicyDir,
} from '../apps/daemon/src/routing/policy-loader.ts';
import { SqliteRoutingPreferenceStore } from '../apps/daemon/src/routing/preference-store.ts';
import { PostgresRoutingPreferenceStore } from '../apps/daemon/src/routing/preference-store-postgres.ts';
import type { RoutingPreferenceStoreLike } from '../apps/daemon/src/routing/preference-store-types.ts';

function makeDirectPluginDb(db: PGlite, schema: string): PluginPostgresDatabaseContext {
  const exec: PluginSqlExecutor = {
    async query<TRow extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ) {
      const res = await db.query<TRow>(sql, params ? [...params] : undefined);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
  };
  return {
    driver: 'postgres',
    schema,
    query: exec.query.bind(exec),
    transaction<T>(fn: (tx: PluginSqlExecutor) => Promise<T>): Promise<T> {
      return db.transaction((pgTx) =>
        fn({
          async query<TRow extends Record<string, unknown> = Record<string, unknown>>(
            sql: string,
            params?: readonly unknown[],
          ) {
            const res = await pgTx.query<TRow>(sql, params ? [...params] : undefined);
            return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
          },
        }),
      );
    },
    async ping() {
      await db.query('SELECT 1');
      return true;
    },
  };
}

test('Policy pack loader handles missing, active, managed fallback, corrupt, schema-invalid, and expired states', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-routing-policy-'));
  try {
    const nowMs = Date.parse('2026-12-22T02:00:00.000Z');
    // 1. Missing -> default neutral fallback
    const missing = loadRoutingPolicyPack(stateDir, nowMs);
    assert.equal(missing.status, 'default');
    assert.equal(missing.revision, 'default');

    // 2. Valid managed-policy.json fallback
    const dir = routingPolicyDir(stateDir);
    await mkdir(dir, { recursive: true });
    const managedPath = join(dir, 'managed-policy.json');
    await writeFile(
      managedPath,
      JSON.stringify({
        schemaVersion: 1,
        packId: 'sample-pack',
        packVersion: '2026.12.1',
        minProtocolVersion: 1,
        expiresAt: '2027-01-01T00:00:00.000Z',
        defaults: { weeklyReservePercent: 20 },
        roles: {
          work: [{ agent: 'runtime-a', model: 'model-alpha', effort: 'medium' }],
        },
        rateGroups: [{ id: 'rg-1', agents: ['runtime-a'], rpmLimit: 120 }],
      }),
    );
    const managed = loadRoutingPolicyPack(stateDir, nowMs);
    assert.equal(managed.status, 'active');
    assert.equal(managed.policy.packVersion, '2026.12.1');
    assert.ok(managed.revision.startsWith('sample-pack@2026.12.1:'));

    // 3. active.json takes precedence; corrupted JSON reports explicit invalid status (never silent)
    const activePath = join(dir, 'active.json');
    await writeFile(activePath, '{corrupted json');
    const corrupt = loadRoutingPolicyPack(stateDir, nowMs);
    assert.equal(corrupt.status, 'invalid');
    assert.match(corrupt.error, /Malformed JSON/);

    // 4. Schema mismatch (unknown field or future protocol) reports explicit invalid status
    await writeFile(
      activePath,
      JSON.stringify({
        schemaVersion: 1,
        packVersion: '2.0.0',
        minProtocolVersion: 99,
        roles: {},
      }),
    );
    const futureProto = loadRoutingPolicyPack(stateDir, nowMs);
    assert.equal(futureProto.status, 'invalid');
    assert.match(futureProto.error, /protocol v99/);

    // 5. Expired policy reports explicit expired status
    await writeFile(
      activePath,
      JSON.stringify({
        schemaVersion: 1,
        packVersion: '1.0.0',
        minProtocolVersion: 1,
        expiresAt: '2026-12-21T00:00:00.000Z',
        roles: {},
      }),
    );
    const expired = loadRoutingPolicyPack(stateDir, nowMs);
    assert.equal(expired.status, 'expired');
    assert.match(expired.error, /expired/);
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

async function runPreferenceStoreContract(
  label: string,
  factory: () => Promise<{
    store: RoutingPreferenceStoreLike;
    reopen: () => Promise<RoutingPreferenceStoreLike>;
    cleanup: () => Promise<void>;
  }>,
) {
  const { store, reopen, cleanup } = await factory();
  let current = store;
  try {
    const emptyRev = await current.revision([{ scope: 'workspace', scopeId: 'default' }]);
    assert.equal(emptyRev, 'pref:0', label);

    // Create personal workspace forbid rule
    const r1 = await current.set({
      scope: 'workspace',
      scopeId: 'default',
      action: 'forbid',
      provider: 'gw-forbidden',
      note: 'Do not use proxy',
      updatedBy: 'admin:local',
      nowIso: '2026-12-22T02:00:00.000Z',
    });
    assert.equal(r1.version, 1, label);
    assert.equal(r1.previousVersion, null, label);

    // Updating the same matcher increments version & records previousVersion
    const r1Updated = await current.set({
      scope: 'workspace',
      scopeId: 'default',
      action: 'forbid',
      provider: 'gw-forbidden',
      note: 'Updated reason',
      updatedBy: 'admin:local',
      nowIso: '2026-12-22T02:01:00.000Z',
    });
    assert.equal(r1Updated.id, r1.id, label);
    assert.equal(r1Updated.version, 2, label);
    assert.equal(r1Updated.previousVersion, 1, label);
    assert.equal(r1Updated.note, 'Updated reason', label);

    // Shared matter-scoped preference rule stays isolated from workspace
    const r2 = await current.set({
      scope: 'matter',
      scopeId: 'matter-1',
      action: 'prefer',
      role: 'review',
      agent: 'runtime-b',
      model: 'model-beta',
      effort: 'high',
      updatedBy: 'admin:local',
      nowIso: '2026-12-22T02:02:00.000Z',
    });
    assert.equal(r2.scope, 'matter', label);
    assert.equal(r2.scopeId, 'matter-1', label);

    const wsRevBeforeRestart = await current.revision([{ scope: 'workspace', scopeId: 'default' }]);
    assert.notEqual(wsRevBeforeRestart, emptyRev, label);

    // Reopen fresh instance (simulates daemon restart)
    await current.close();
    current = await reopen();

    const wsRules = await current.list({ scope: 'workspace', scopeId: 'default' });
    assert.equal(wsRules.length, 1, label);
    assert.equal(wsRules[0]?.id, r1.id, label);
    assert.equal(wsRules[0]?.version, 2, label);

    const matterRules = await current.list({ scope: 'matter', scopeId: 'matter-1' });
    assert.equal(matterRules.length, 1, label);
    assert.equal(matterRules[0]?.model, 'model-beta', label);

    const wsRevAfterRestart = await current.revision([{ scope: 'workspace', scopeId: 'default' }]);
    assert.equal(wsRevAfterRestart, wsRevBeforeRestart, label);

    // Delete single rule advances revision
    const deleted = await current.delete(r2.id);
    assert.equal(deleted?.id, r2.id, label);
    assert.equal((await current.list({ scope: 'matter', scopeId: 'matter-1' })).length, 0, label);

    // Reset workspace clears workspace rules and advances revision without touching other scopes
    await current.set({
      scope: 'matter',
      scopeId: 'matter-2',
      action: 'prefer',
      model: 'model-gamma',
      updatedBy: 'admin:local',
      nowIso: '2026-12-22T02:03:00.000Z',
    });
    const resetRes = await current.reset({
      scope: 'workspace',
      scopeId: 'default',
      updatedBy: 'admin:local',
      nowIso: '2026-12-22T02:04:00.000Z',
    });
    assert.equal(resetRes.deletedCount, 1, label);
    assert.notEqual(resetRes.revision, wsRevAfterRestart, label);
    assert.equal((await current.list({ scope: 'workspace', scopeId: 'default' })).length, 0, label);
    assert.equal((await current.list({ scope: 'matter', scopeId: 'matter-2' })).length, 1, label);
  } finally {
    await current.close();
    await cleanup();
  }
}

test('Routing preference store contract: SQLite and PostgreSQL strict symmetry', async () => {
  await runPreferenceStoreContract('sqlite', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-routing-sqlite-'));
    return {
      store: new SqliteRoutingPreferenceStore(dir),
      reopen: async () => new SqliteRoutingPreferenceStore(dir),
      cleanup: () => rm(dir, { recursive: true, force: true }),
    };
  });

  await runPreferenceStoreContract('postgres', async () => {
    const db = new PGlite();
    await db.waitReady;
    const schema = 'routing_test';
    await db.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    const pluginDb = makeDirectPluginDb(db, schema);
    const store = new PostgresRoutingPreferenceStore(pluginDb);
    await store.init();
    return {
      store,
      reopen: async () => {
        const reopened = new PostgresRoutingPreferenceStore(pluginDb);
        await reopened.init();
        return reopened;
      },
      cleanup: () => db.close(),
    };
  });
});
