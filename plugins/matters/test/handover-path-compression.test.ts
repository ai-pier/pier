import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { PluginPostgresDatabaseContext, PluginSqlExecutor } from '@ai-pier/core/plugin';
import { resolveSessionTargetChain } from '../../../apps/daemon/src/session-target-redirect.ts';
import { MattersStore } from '../src/store.ts';
import { PostgresMattersStore } from '../src/store-postgres.ts';
import type { MattersStoreLike } from '../src/store-types.ts';

function makeDirectPluginDb(pglite: PGlite, schema = 'public'): PluginPostgresDatabaseContext {
  const exec =
    (target: Pick<PGlite, 'query'>): PluginSqlExecutor['query'] =>
    async <T extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ) => {
      const res = await target.query<T>(sql, params ? [...params] : undefined);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    };
  return {
    driver: 'postgres',
    schema,
    async ping() {
      return true;
    },
    query: exec(pglite),
    async transaction<T>(fn: (tx: PluginSqlExecutor) => Promise<T>): Promise<T> {
      return pglite.transaction(async (tx) => fn({ query: exec(tx) }));
    },
  };
}

async function runPathCompressionContract(
  backend: 'sqlite' | 'postgres',
  factory: () => Promise<{
    store: MattersStoreLike;
    seedLegacyChain: (matterId: string) => Promise<void>;
    close: () => Promise<void>;
  }>,
) {
  const { store, seedLegacyChain, close } = await factory();
  try {
    const resolveTarget = (sessionId: string) =>
      resolveSessionTargetChain(sessionId, [
        {
          pluginId: 'matters',
          item: async (id) => {
            const binding = await store.getBinding(id);
            if (!binding?.handedOverTo) return undefined;
            return { targetSessionId: binding.handedOverTo, reason: 'matter_coordinator_handover' };
          },
        },
      ]);

    // 1. Multi-round chain A -> B -> A' -> C keeps every ancestor 1 hop from active coordinator.
    const matter = await store.createMatter({ title: `Compression Matter (${backend})` });
    await store.assignSession(matter.id, {
      sessionId: 'lead-A',
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await store.handoverCoordinator(matter.id, { fromSessionId: 'lead-A', toSessionId: 'lead-B' });
    await store.handoverCoordinator(matter.id, { fromSessionId: 'lead-B', toSessionId: 'lead-A2' });
    await store.handoverCoordinator(matter.id, { fromSessionId: 'lead-A2', toSessionId: 'lead-C' });

    for (const retiredId of ['lead-A', 'lead-B', 'lead-A2']) {
      const binding = await store.getBinding(retiredId);
      assert.equal(
        binding?.handedOverTo,
        'lead-C',
        `[${backend}] ${retiredId}.handedOverTo must be compressed to lead-C`,
      );
      const resolved = await resolveTarget(retiredId);
      assert.deepEqual(resolved, {
        targetSessionId: 'lead-C',
        reason: 'matter_coordinator_handover',
        hops: 1,
        chain: [retiredId, 'lead-C'],
      });
    }
    assert.equal((await store.getBinding('lead-C'))?.handedOverTo, undefined);
    assert.equal(await resolveTarget('lead-C'), undefined);

    // 2. Return-to-prior-session (C -> A -> B -> A) never introduces self-loop or 2-node cycle.
    await store.handoverCoordinator(matter.id, { fromSessionId: 'lead-C', toSessionId: 'lead-A' });
    assert.equal((await store.getBinding('lead-A'))?.role, 'coordinator');
    assert.equal((await store.getBinding('lead-A'))?.handedOverTo, undefined);
    assert.equal(await resolveTarget('lead-A'), undefined);
    for (const retiredId of ['lead-B', 'lead-A2', 'lead-C']) {
      assert.equal((await store.getBinding(retiredId))?.handedOverTo, 'lead-A');
      const resolved = await resolveTarget(retiredId);
      assert.equal(resolved?.targetSessionId, 'lead-A');
      assert.equal(resolved?.hops, 1);
    }

    // Direct 2-step cycle A -> B -> A:
    await store.handoverCoordinator(matter.id, { fromSessionId: 'lead-A', toSessionId: 'lead-B' });
    await store.handoverCoordinator(matter.id, { fromSessionId: 'lead-B', toSessionId: 'lead-A' });
    assert.equal((await store.getBinding('lead-A'))?.handedOverTo, undefined);
    assert.equal((await store.getBinding('lead-B'))?.handedOverTo, 'lead-A');
    assert.equal((await store.getBinding('lead-A2'))?.handedOverTo, 'lead-A');
    assert.equal((await store.getBinding('lead-C'))?.handedOverTo, 'lead-A');

    // 3. More than 8 consecutive handovers (12 generations) never truncate at MAX_SESSION_REDIRECT_HOPS=8.
    const longMatter = await store.createMatter({ title: `Long Chain (${backend})` });
    await store.assignSession(longMatter.id, {
      sessionId: 'gen-0',
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    for (let i = 0; i < 12; i++) {
      await store.handoverCoordinator(longMatter.id, {
        fromSessionId: `gen-${i}`,
        toSessionId: `gen-${i + 1}`,
      });
    }
    for (let i = 0; i < 12; i++) {
      const binding = await store.getBinding(`gen-${i}`);
      assert.equal(binding?.handedOverTo, 'gen-12', `[${backend}] gen-${i} compressed to gen-12`);
      const resolved = await resolveTarget(`gen-${i}`);
      assert.equal(resolved?.targetSessionId, 'gen-12');
      assert.equal(resolved?.hops, 1);
    }
    assert.equal((await store.getBinding('gen-12'))?.handedOverTo, undefined);

    // 4. Legacy pre-existing multi-hop chain (legacy-1 -> legacy-2 -> legacy-3) is healed to 1 hop on next handover.
    const legacyMatter = await store.createMatter({ title: `Legacy Chain (${backend})` });
    await store.assignSession(legacyMatter.id, {
      sessionId: 'legacy-1',
      role: 'member',
      contextMode: 'organize',
    });
    await store.assignSession(legacyMatter.id, {
      sessionId: 'legacy-2',
      role: 'member',
      contextMode: 'organize',
    });
    await store.assignSession(legacyMatter.id, {
      sessionId: 'legacy-3',
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await seedLegacyChain(legacyMatter.id);

    await store.handoverCoordinator(legacyMatter.id, {
      fromSessionId: 'legacy-3',
      toSessionId: 'legacy-4',
    });
    for (const id of ['legacy-1', 'legacy-2', 'legacy-3']) {
      assert.equal((await store.getBinding(id))?.handedOverTo, 'legacy-4');
      const resolved = await resolveTarget(id);
      assert.equal(resolved?.targetSessionId, 'legacy-4');
      assert.equal(resolved?.hops, 1);
    }
  } finally {
    await close();
  }
}

test('Matters handoverCoordinator 1-hop path compression symmetry (SQLite + PGlite)', async () => {
  await runPathCompressionContract('sqlite', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-handover-compress-sqlite-'));
    const store = new MattersStore(dir);
    return {
      store,
      async seedLegacyChain(matterId: string) {
        const db = (store as unknown as { db: import('node:sqlite').DatabaseSync }).db;
        db.prepare(
          'UPDATE matter_sessions SET handed_over_to = ? WHERE session_id = ? AND matter_id = ?',
        ).run('legacy-2', 'legacy-1', matterId);
        db.prepare(
          'UPDATE matter_sessions SET handed_over_to = ? WHERE session_id = ? AND matter_id = ?',
        ).run('legacy-3', 'legacy-2', matterId);
      },
      async close() {
        store.close();
        await rm(dir, { recursive: true, force: true });
      },
    };
  });

  await runPathCompressionContract('postgres', async () => {
    const pg = new PGlite();
    await pg.waitReady;
    const db = makeDirectPluginDb(pg, 'public');
    const store = new PostgresMattersStore(db);
    await store.init();
    return {
      store,
      async seedLegacyChain(matterId: string) {
        await db.query(
          'UPDATE public.pier_matters_sessions SET handed_over_to = $1 WHERE session_id = $2 AND matter_id = $3',
          ['legacy-2', 'legacy-1', matterId],
        );
        await db.query(
          'UPDATE public.pier_matters_sessions SET handed_over_to = $1 WHERE session_id = $2 AND matter_id = $3',
          ['legacy-3', 'legacy-2', matterId],
        );
      },
      async close() {
        await store.close();
        await pg.close();
      },
    };
  });
});
