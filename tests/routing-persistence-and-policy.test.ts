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
import { ModelCatalogCache } from '../apps/daemon/src/model-catalog-cache.ts';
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
    const r1Res = await current.set({
      scope: 'workspace',
      scopeId: 'default',
      action: 'forbid',
      provider: 'gw-forbidden',
      note: 'Do not use proxy',
      updatedBy: 'admin:local',
      nowIso: '2026-12-22T02:00:00.000Z',
    });
    const r1 = r1Res.rule;
    assert.equal(r1.version, 1, label);
    assert.equal(r1.previousVersion, null, label);
    assert.equal(
      r1Res.revision,
      await current.revision([{ scope: 'workspace', scopeId: 'default' }]),
      label,
    );

    // True idempotency: setting identical content does not increment version, updatedAt, or revision
    const r1IdempotentRes = await current.set({
      scope: 'workspace',
      scopeId: 'default',
      action: 'forbid',
      provider: 'gw-forbidden',
      note: 'Do not use proxy',
      updatedBy: 'admin:local',
      nowIso: '2026-12-22T02:00:30.000Z',
    });
    const r1Idempotent = r1IdempotentRes.rule;
    assert.equal(r1Idempotent.id, r1.id, label);
    assert.equal(r1Idempotent.version, 1, label);
    assert.equal(r1Idempotent.previousVersion, null, label);
    assert.equal(r1Idempotent.updatedAt, r1.updatedAt, label);
    assert.equal(r1IdempotentRes.revision, r1Res.revision, label);

    // Updating the same matcher with a new note increments version & records previousVersion
    const r1UpdatedRes = await current.set({
      scope: 'workspace',
      scopeId: 'default',
      action: 'forbid',
      provider: 'gw-forbidden',
      note: 'Updated reason',
      updatedBy: 'admin:local',
      nowIso: '2026-12-22T02:01:00.000Z',
    });
    const r1Updated = r1UpdatedRes.rule;
    assert.equal(r1Updated.id, r1.id, label);
    assert.equal(r1Updated.version, 2, label);
    assert.equal(r1Updated.previousVersion, 1, label);
    assert.equal(r1Updated.note, 'Updated reason', label);
    assert.notEqual(r1UpdatedRes.revision, r1Res.revision, label);

    // R3 P1-3 symmetry: writing the SAME matcher with a DIFFERENT explicit id B preserves
    // rule A's id, stays strictly idempotent on identical content, and increments version on change.
    const r1DiffIdSameContent = await current.set({
      id: 'different-explicit-id-b',
      scope: 'workspace',
      scopeId: 'default',
      action: 'forbid',
      provider: 'gw-forbidden',
      note: 'Updated reason',
      updatedBy: 'admin:local',
      nowIso: '2026-12-22T02:01:15.000Z',
    });
    assert.equal(r1DiffIdSameContent.rule.id, r1.id, label);
    assert.equal(r1DiffIdSameContent.rule.version, 2, label);
    assert.equal(r1DiffIdSameContent.rule.updatedAt, r1Updated.updatedAt, label);
    assert.equal(r1DiffIdSameContent.revision, r1UpdatedRes.revision, label);

    const r1DiffIdNewNote = await current.set({
      id: 'different-explicit-id-b',
      scope: 'workspace',
      scopeId: 'default',
      action: 'forbid',
      provider: 'gw-forbidden',
      note: 'Updated via different explicit id',
      updatedBy: 'admin:local',
      nowIso: '2026-12-22T02:01:30.000Z',
    });
    assert.equal(r1DiffIdNewNote.rule.id, r1.id, label);
    assert.equal(r1DiffIdNewNote.rule.version, 3, label);
    assert.equal(r1DiffIdNewNote.rule.previousVersion, 2, label);
    assert.notEqual(r1DiffIdNewNote.revision, r1UpdatedRes.revision, label);

    // Atomic snapshot read returns matching rules and revision from a single snapshot
    const snap = await current.snapshotForScopes([{ scope: 'workspace', scopeId: 'default' }]);
    assert.equal(snap.rules.length, 1, label);
    assert.equal(snap.rules[0]?.id, r1.id, label);
    assert.equal(snap.revision, r1DiffIdNewNote.revision, label);

    // Shared matter-scoped preference rule stays isolated from workspace
    const { rule: r2 } = await current.set({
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
    assert.equal(wsRules[0]?.version, 3, label);

    const matterRules = await current.list({ scope: 'matter', scopeId: 'matter-1' });
    assert.equal(matterRules.length, 1, label);
    assert.equal(matterRules[0]?.model, 'model-beta', label);

    const wsRevAfterRestart = await current.revision([{ scope: 'workspace', scopeId: 'default' }]);
    assert.equal(wsRevAfterRestart, wsRevBeforeRestart, label);

    // Delete single rule advances revision inside the same write transaction
    const deletedRes = await current.delete(r2.id);
    assert.equal(deletedRes?.deleted.id, r2.id, label);
    assert.equal(
      deletedRes?.revision,
      await current.revision([{ scope: 'matter', scopeId: 'matter-1' }]),
      label,
    );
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

  // File-backed PGlite: closes and reopens a truly fresh Postgres instance from disk!
  await runPreferenceStoreContract('postgres-file-restart', async () => {
    const pgDir = await mkdtemp(join(tmpdir(), 'pier-routing-pg-'));
    const schema = 'routing_test';
    const openPg = async () => {
      const db = new PGlite(pgDir);
      await db.waitReady;
      await db.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
      const pluginDb = makeDirectPluginDb(db, schema);
      const store = new PostgresRoutingPreferenceStore(pluginDb);
      await store.init();
      return { db, store };
    };
    let active = await openPg();
    return {
      store: active.store,
      reopen: async () => {
        await active.db.close();
        active = await openPg();
        return active.store;
      },
      cleanup: async () => {
        await active.db.close();
        await rm(pgDir, { recursive: true, force: true });
      },
    };
  });
});

test('P1-5: PostgreSQL concurrent atomic set on identical matcher never throws unique conflict', async () => {
  const db = new PGlite();
  await db.waitReady;
  try {
    const schema = 'routing_conc';
    await db.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    const store = new PostgresRoutingPreferenceStore(makeDirectPluginDb(db, schema));
    await store.init();
    const results = await Promise.all([
      store.set({
        scope: 'workspace',
        scopeId: 'default',
        action: 'prefer',
        model: 'model-alpha',
        note: 'note-1',
        updatedBy: 'admin:local',
        nowIso: '2026-12-22T02:00:01.000Z',
      }),
      store.set({
        scope: 'workspace',
        scopeId: 'default',
        action: 'prefer',
        model: 'model-alpha',
        note: 'note-2',
        updatedBy: 'admin:local',
        nowIso: '2026-12-22T02:00:02.000Z',
      }),
      store.set({
        scope: 'workspace',
        scopeId: 'default',
        action: 'prefer',
        model: 'model-alpha',
        note: 'note-3',
        updatedBy: 'admin:local',
        nowIso: '2026-12-22T02:00:03.000Z',
      }),
    ]);
    const rows = await store.list({ scope: 'workspace', scopeId: 'default' });
    assert.equal(rows.length, 1);
    assert.ok(results.every((r) => r.rule.id === rows[0]!.id));
    assert.equal(rows[0]!.version, 3);

    // R2 P1-5 & P1-6: Explicit-id concurrent atomic upsert computes monotonic versions in-DB
    // and returns consistent in-transaction revision + single-CTE multi-scope snapshot.
    const explicitId = 'explicit-rule-1';
    const explicitResults = await Promise.all([
      store.set({
        id: explicitId,
        scope: 'workspace',
        scopeId: 'default',
        action: 'capEffort',
        effort: 'medium',
        note: 'cap-v1',
        updatedBy: 'admin:local',
        nowIso: '2026-12-22T02:01:01.000Z',
      }),
      store.set({
        id: explicitId,
        scope: 'workspace',
        scopeId: 'default',
        action: 'capEffort',
        effort: 'medium',
        note: 'cap-v2',
        updatedBy: 'admin:local',
        nowIso: '2026-12-22T02:01:02.000Z',
      }),
      store.set({
        id: explicitId,
        scope: 'workspace',
        scopeId: 'default',
        action: 'capEffort',
        effort: 'medium',
        note: 'cap-v3',
        updatedBy: 'admin:local',
        nowIso: '2026-12-22T02:01:03.000Z',
      }),
    ]);
    assert.ok(explicitResults.every((r) => r.rule.id === explicitId));
    const versions = explicitResults.map((r) => r.rule.version).sort((a, b) => a - b);
    assert.deepEqual(versions, [1, 2, 3]);
    const finalExplicit = await store.get(explicitId);
    assert.equal(finalExplicit?.version, 3);
    assert.equal(finalExplicit?.previousVersion, 2);

    // Identical explicit-id set is truly idempotent (same version & same revision)
    const revBeforeIdempotent = await store.revision([{ scope: 'workspace', scopeId: 'default' }]);
    const idempotent = await store.set({
      id: explicitId,
      scope: 'workspace',
      scopeId: 'default',
      action: 'capEffort',
      effort: 'medium',
      note: finalExplicit?.note,
      updatedBy: 'admin:local',
      nowIso: '2026-12-22T02:01:10.000Z',
    });
    assert.equal(idempotent.rule.version, 3);
    assert.equal(idempotent.revision, revBeforeIdempotent);

    // R3 P1-3: Concurrent writes with DIFFERENT explicit IDs targeting the SAME new matcher
    // must never throw a unique-constraint conflict and must preserve the winning id monotonically.
    const diffIdConc = await Promise.all([
      store.set({
        id: 'conc-explicit-a',
        scope: 'workspace',
        scopeId: 'default',
        action: 'prefer',
        model: 'model-gamma',
        note: 'gamma-a',
        updatedBy: 'admin:local',
        nowIso: '2026-12-22T02:01:20.000Z',
      }),
      store.set({
        id: 'conc-explicit-b',
        scope: 'workspace',
        scopeId: 'default',
        action: 'prefer',
        model: 'model-gamma',
        note: 'gamma-b',
        updatedBy: 'admin:local',
        nowIso: '2026-12-22T02:01:21.000Z',
      }),
    ]);
    assert.equal(diffIdConc[0].rule.id, diffIdConc[1].rule.id);
    const gammaVersions = diffIdConc.map((r) => r.rule.version).sort((a, b) => a - b);
    assert.deepEqual(gammaVersions, [1, 2]);

    // Multi-scope single-CTE snapshot returns rules across scopes with matching revision
    await store.set({
      scope: 'group',
      scopeId: 'g-1',
      action: 'prefer',
      model: 'model-beta',
      updatedBy: 'admin:local',
      nowIso: '2026-12-22T02:02:00.000Z',
    });
    const multiSnap = await store.snapshotForScopes([
      { scope: 'workspace', scopeId: 'default' },
      { scope: 'group', scopeId: 'g-1' },
    ]);
    assert.equal(multiSnap.rules.length, 4);
    assert.equal(
      multiSnap.revision,
      await store.revision([
        { scope: 'workspace', scopeId: 'default' },
        { scope: 'group', scopeId: 'g-1' },
      ]),
    );
  } finally {
    await db.close();
  }
});

test('P1-8: ModelCatalogCache preserves effortKinds, defaultSource, and quotaGroupRef across cache & restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-catalog-meta-'));
  try {
    const sampleCatalog = {
      controls: { model: true, effort: true },
      models: [
        {
          id: 'model-alpha',
          name: 'Model Alpha',
          defaultEffort: 'medium',
          defaultSource: 'native' as const,
          quotaGroupRef: 'group-primary',
          acceptsImages: true,
          efforts: [
            { id: 'medium', description: 'Medium' },
            { id: 'auto-runner', description: 'Auto delegate' },
          ],
          effortKinds: {
            medium: 'standard' as const,
            'auto-runner': 'auto-delegate' as const,
          },
        },
      ],
    };
    const cache1 = new ModelCatalogCache(dir, () => {});
    const cold = await cache1.read(['create', 'runtime-a'], async () => sampleCatalog);
    assert.deepEqual(cold.models[0]?.effortKinds, sampleCatalog.models[0]!.effortKinds);
    assert.equal(cold.models[0]?.defaultSource, 'native');
    assert.equal(cold.models[0]?.quotaGroupRef, 'group-primary');

    const hot = await cache1.read(['create', 'runtime-a'], async () => {
      throw new Error('should serve from cache');
    });
    assert.deepEqual(hot.models[0]?.effortKinds, sampleCatalog.models[0]!.effortKinds);
    assert.equal(hot.models[0]?.defaultSource, 'native');
    assert.equal(hot.models[0]?.quotaGroupRef, 'group-primary');

    await new Promise((r) => setTimeout(r, 150));
    cache1.close();

    // Fresh ModelCatalogCache instance reading persisted disk snapshot
    const cache2 = new ModelCatalogCache(dir, () => {});
    const restarted = await cache2.read(['create', 'runtime-a'], async () => {
      throw new Error('should load persisted snapshot');
    });
    assert.deepEqual(restarted.models[0]?.effortKinds, sampleCatalog.models[0]!.effortKinds);
    assert.equal(restarted.models[0]?.defaultSource, 'native');
    assert.equal(restarted.models[0]?.quotaGroupRef, 'group-primary');
    cache2.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
