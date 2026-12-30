import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type {
  PluginPostgresDatabaseContext,
  PluginSqlExecutor,
} from '../packages/core/src/plugin.ts';
import { MattersStore } from '../plugins/matters/src/store.ts';
import { PostgresMattersStore } from '../plugins/matters/src/store-postgres.ts';
import type { MattersStoreLike } from '../plugins/matters/src/store-types.ts';
import { createMatterTopologyProvider } from '../plugins/matters/src/topology-provider.ts';

function createPgliteDbContext(pglite: PGlite, schema = 'public'): PluginPostgresDatabaseContext {
  const executor: PluginSqlExecutor = {
    async query<T extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ) {
      const res = await pglite.query<T>(sql, params ? [...params] : undefined);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
  };
  return {
    driver: 'postgres',
    schema,
    async ping() {
      return true;
    },
    query: executor.query,
    async transaction<T>(fn: (tx: PluginSqlExecutor) => Promise<T>): Promise<T> {
      return pglite.transaction(async (tx) =>
        fn({
          async query<R extends Record<string, unknown> = Record<string, unknown>>(
            sql: string,
            params?: readonly unknown[],
          ) {
            const res = await tx.query<R>(sql, params ? [...params] : undefined);
            return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
          },
        }),
      );
    },
  };
}

function makeAuthHost(allowedOwnerByReq: Map<unknown, { id: string; role: 'admin' | 'user' }>) {
  return {
    getRequestPrincipal(request: unknown) {
      return allowedOwnerByReq.get(request);
    },
    async authorizeResource(
      request: unknown,
      _action: 'read' | 'write',
      resource: { type: string; id?: string; ownerId?: string; scopeKey?: string },
    ) {
      const principal = allowedOwnerByReq.get(request);
      if (!principal) return false;
      if (principal.role === 'admin') return true;
      return resource.ownerId === principal.id;
    },
  };
}

function normalizeTopologyMap(map: ReadonlyMap<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of [...map.keys()].sort()) {
    out[key] = map.get(key);
  }
  return out;
}

test('Track 105: readTopologySnapshot matches workspaceSnapshot across SQLite and PGlite including multi-tenant isolation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-matters-topo-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sqliteStore = new MattersStore(dir);
  t.after(() => sqliteStore.close());

  const pglite = new PGlite();
  t.after(() => pglite.close());
  await pglite.query('CREATE SCHEMA IF NOT EXISTS matters_topo_test');
  const pgStore = new PostgresMattersStore(createPgliteDbContext(pglite, 'matters_topo_test'));
  await pgStore.init();
  t.after(() => pgStore.close());

  const adminReq = { tag: 'admin' };
  const userAReq = { tag: 'user-a' };
  const userBReq = { tag: 'user-b' };
  const authHost = makeAuthHost(
    new Map([
      [adminReq, { id: 'admin', role: 'admin' as const }],
      [userAReq, { id: 'user-a', role: 'user' as const }],
      [userBReq, { id: 'user-b', role: 'user' as const }],
    ]),
  );

  for (const [driver, store] of [
    ['sqlite', sqliteStore],
    ['postgres', pgStore],
  ] as const) {
    // 1. Hierarchy: rootA (user-a) -> childA (user-a), plus archivedParent -> childUnderArchived
    const rootA = await store.createMatter({
      title: 'Root A',
      summary: '  Root A   summary with\nnewlines  ',
      ownerId: 'user-a',
    });
    const childA = await store.createMatter({
      title: 'Child A',
      parentId: rootA.id,
      summary: 'Child A summary',
      ownerId: 'user-a',
    });
    const matterB = await store.createMatter({
      title: 'Matter B',
      summary: 'Matter B summary',
      ownerId: 'user-b',
    });
    const archivedParent = await store.createMatter({
      title: 'Archived Parent',
      summary: 'Should not appear',
      ownerId: 'user-a',
    });
    const childUnderArchived = await store.createMatter({
      title: 'Child Under Archived',
      parentId: archivedParent.id,
      summary: 'Active child under archived parent',
      ownerId: 'user-a',
    });
    await store.updateMatter(archivedParent.id, { status: 'archived' });

    // Large memories and session digests that topology snapshot must never need to read
    await store.upsertMemory(rootA.id, {
      key: 'heavy-doc',
      title: 'Heavy Memory',
      content: 'M'.repeat(4096),
      updatedBy: 'user-a',
    });

    // Focused + unfocused bindings: assigning to matterB first then childA leaves matterB unfocused
    await store.assignSession(matterB.id, { sessionId: 'sess-lead-a', role: 'member' });
    await store.assignSession(childA.id, { sessionId: 'sess-lead-a', role: 'coordinator' });
    await store.recordSessionDigest('sess-lead-a', 'D'.repeat(2048));
    await store.assignSession(childUnderArchived.id, {
      sessionId: 'sess-under-archived',
      role: 'member',
    });

    // Multi-tenant delegation precedence edge case:
    // Same child session has:
    // - cancelled delegation in matterB (must be ignored)
    // - older completed delegation in matterB (user-b CAN read)
    // - newer completed delegation in matterB (user-b CAN read, must win for user-b)
    // - active delegation in childA (user-a CAN read, user-b CANNOT read; must win for admin & user-a,
    //   but MUST NOT hide matterB's completed delegation from user-b!)
    const cancelledB = await store.createDelegation({
      matterId: matterB.id,
      supervisorSessionId: 'sup-b',
      childSessionId: 'sess-shared-child',
      goal: 'Cancelled goal B',
    });
    await store.updateDelegation(cancelledB.id, { status: 'cancelled' });

    const oldCompletedB = await store.createDelegation({
      matterId: matterB.id,
      supervisorSessionId: 'sup-b',
      childSessionId: 'sess-shared-child',
      goal: 'Old completed goal B',
    });
    await store.updateDelegation(oldCompletedB.id, { status: 'completed' });

    const newCompletedB = await store.createDelegation({
      matterId: matterB.id,
      supervisorSessionId: 'sup-b',
      childSessionId: 'sess-shared-child',
      goal: 'Newer completed goal B with   whitespace',
    });
    await store.updateDelegation(newCompletedB.id, { status: 'completed' });

    await store.createDelegation({
      matterId: childA.id,
      supervisorSessionId: 'sess-lead-a',
      childSessionId: 'sess-shared-child',
      goal: 'Active goal A in childA',
    });

    const fastProvider = createMatterTopologyProvider(authHost, store);
    const legacyStoreShim = {
      workspaceSnapshot: () => store.workspaceSnapshot(),
    } as unknown as MattersStoreLike;
    const legacyProvider = createMatterTopologyProvider(authHost, legacyStoreShim);

    for (const [label, req] of [
      ['admin', adminReq],
      ['user-a', userAReq],
      ['user-b', userBReq],
    ] as const) {
      const fastTopo = await fastProvider({ request: req });
      const legacyTopo = await legacyProvider({ request: req });
      assert.deepEqual(
        normalizeTopologyMap(fastTopo),
        normalizeTopologyMap(legacyTopo),
        `[${driver}/${label}] readTopologySnapshot topology must match workspaceSnapshot 100%`,
      );
    }

    // Explicit semantic assertions for user-b multi-tenant delegation fallback
    const userBTopo = await fastProvider({ request: userBReq });
    assert.equal(
      userBTopo.get('sess-shared-child')?.groupId,
      matterB.id,
      `[${driver}] user-b must still see authorized matterB delegation despite newer unauthorized active delegation in childA`,
    );
    assert.equal(userBTopo.get('sess-shared-child')?.delegationStatus, 'completed');
    assert.equal(
      userBTopo.get('sess-shared-child')?.goalSummary,
      'Newer completed goal B with whitespace',
    );
    assert.equal(
      userBTopo.has('sess-lead-a'),
      false,
      `[${driver}] unfocused binding in matterB must not expose sess-lead-a`,
    );

    const adminTopo = await fastProvider({ request: adminReq });
    assert.deepEqual(adminTopo.get('sess-lead-a')?.ancestorGroupIds, [rootA.id]);
    assert.equal(adminTopo.get('sess-shared-child')?.groupId, childA.id);
    assert.equal(adminTopo.get('sess-shared-child')?.isManagedChild, true);
    assert.equal(adminTopo.get('sess-under-archived')?.ancestorGroupIds, undefined);
  }
});

test('Track 105: benchmark readTopologySnapshot vs workspaceSnapshot on 500 matters and 5,000 delegations', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-matters-bench-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store = new MattersStore(dir);
  t.after(() => store.close());

  const matterIds: string[] = [];
  const bigDigest = 'X'.repeat(4000);
  const bigMemory = 'M'.repeat(4000);
  const bigAcceptance = 'A'.repeat(2000);

  for (let i = 0; i < 500; i += 1) {
    const m = store.createMatter({
      title: `Matter ${i}`,
      summary: `Summary for matter ${i}`,
    });
    matterIds.push(m.id);
    store.upsertMemory(m.id, {
      key: 'spec',
      title: 'Spec',
      content: bigMemory,
      updatedBy: 'admin',
    });
    store.assignSession(m.id, { sessionId: `lead-${i}`, role: 'coordinator' });
    store.recordSessionDigest(`lead-${i}`, bigDigest);
    if (i >= 450) {
      store.updateMatter(m.id, { status: 'archived' });
    }
  }

  for (let j = 0; j < 5000; j += 1) {
    const mIdx = j % 500;
    const childIdx = j % 400;
    const d = store.createDelegation({
      matterId: matterIds[mIdx]!,
      supervisorSessionId: `lead-${mIdx}`,
      childSessionId: `child-${childIdx}`,
      goal: `Delegation goal #${j}`,
      acceptanceCriteria: bigAcceptance,
    });
    if (j % 5 === 0) {
      store.updateDelegation(d.id, { status: 'cancelled' });
    } else if (j < 4500) {
      store.updateDelegation(d.id, { status: 'completed', lastSummary: bigAcceptance });
    }
  }

  const host = makeAuthHost(new Map([['admin-req', { id: 'admin', role: 'admin' as const }]]));
  const fastProvider = createMatterTopologyProvider(host, store);
  const legacyProvider = createMatterTopologyProvider(host, {
    workspaceSnapshot: () => store.workspaceSnapshot(),
  } as unknown as MattersStoreLike);

  // Verify semantic equivalence first
  const [fastRes, legacyRes] = await Promise.all([
    fastProvider({ request: 'admin-req' }),
    legacyProvider({ request: 'admin-req' }),
  ]);
  assert.deepEqual(normalizeTopologyMap(fastRes), normalizeTopologyMap(legacyRes));

  // Measure 3 iterations each
  const legacyStart = performance.now();
  for (let k = 0; k < 3; k += 1) {
    store.workspaceSnapshot();
  }
  const legacyMs = (performance.now() - legacyStart) / 3;

  const fastStart = performance.now();
  for (let k = 0; k < 3; k += 1) {
    store.readTopologySnapshot();
  }
  const fastMs = (performance.now() - fastStart) / 3;

  console.info(
    `[Track 105 Bench] 500 matters / 5,000 delegations: workspaceSnapshot=${legacyMs.toFixed(2)}ms vs readTopologySnapshot=${fastMs.toFixed(2)}ms (speedup=${(legacyMs / Math.max(fastMs, 0.01)).toFixed(1)}x)`,
  );

  assert.ok(
    fastMs < legacyMs,
    `Expected readTopologySnapshot (${fastMs.toFixed(2)}ms) to be faster than workspaceSnapshot (${legacyMs.toFixed(2)}ms)`,
  );
});
