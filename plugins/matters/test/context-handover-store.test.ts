import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { PluginPostgresDatabaseContext, PluginSqlExecutor } from '@ai-pier/core/plugin';
import { fingerprint } from '../src/preset-store.ts';
import { MattersStore, mattersDatabase } from '../src/store.ts';
import { PostgresMattersStore } from '../src/store-postgres.ts';
import type { MattersStoreLike } from '../src/store-types.ts';
import type { DeliveryReceipt } from '../src/delivery-receipt.ts';
import { parseStoredContextPacks } from '../src/context-pack.ts';

function makePgliteContext(db: PGlite, schema: string): PluginPostgresDatabaseContext {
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

async function runSymmetricStoreContract(
  label: string,
  create: () => Promise<{ store: MattersStoreLike; close: () => Promise<void> }>,
) {
  const { store, close } = await create();
  try {
    const expected = fingerprint(
      await store.getExperimentalSettings(),
      await store.getPresetLibrary(),
    );
    const library = {
      custom: [{ id: 'example', name: 'Example', profiles: { work: { agent: 'codex' } } }],
    };
    const settings = await store.updateExperimentalSettings(
      { dispatchProfiles: { coordinator: { agent: 'codex' } } },
      { expected, library },
    );
    await assert.rejects(
      async () =>
        store.updateExperimentalSettings({ enabled: true }, { expected, library: { custom: [] } }),
      { code: 'preset_changed' },
    );
    assert.deepEqual(await store.getPresetLibrary(), library);
    assert.deepEqual(await store.getExperimentalSettings(), settings);

    // 1. Create matter with callbackBatchWindowMs & contextPacks
    const created = await store.createMatter({
      title: `Symmetric (${label})`,
      policy: { callbackBatchWindowMs: 12_000 },
      contextPacks: {
        default: 'Follow strict types and serial tests.',
        review: 'Audit security boundaries and edge cases.',
      },
    });
    assert.equal(created.policy.callbackBatchWindowMs, 12_000);
    assert.deepEqual(created.contextPacks, {
      default: 'Follow strict types and serial tests.',
      review: 'Audit security boundaries and edge cases.',
    });

    // 2. Patch contextPacks (update one, delete one via null) and update batch window
    const updated = await store.updateMatter(created.id, {
      policy: { callbackBatchWindowMs: 25_000 },
      contextPacks: {
        review: null,
        debug: 'Reproduce with minimal failing test first.',
      },
    });
    assert.equal(updated.policy.callbackBatchWindowMs, 25_000);
    assert.deepEqual(updated.contextPacks, {
      default: 'Follow strict types and serial tests.',
      debug: 'Reproduce with minimal failing test first.',
    });

    // 3. Clear callbackBatchWindowMs via 0/null and clear all contextPacks via null
    const cleared = await store.updateMatter(created.id, {
      policy: { callbackBatchWindowMs: null },
      contextPacks: null,
    });
    assert.equal(cleared.policy.callbackBatchWindowMs, undefined);
    assert.equal(cleared.contextPacks, undefined);

    // 4. Schema bounds validation
    await assert.rejects(
      async () => store.updateMatter(created.id, { policy: { callbackBatchWindowMs: 60_001 } }),
      { code: 'invalid_request' },
    );
    await assert.rejects(
      async () => store.updateMatter(created.id, { policy: { callbackBatchWindowMs: -1 } }),
      { code: 'invalid_request' },
    );
    await assert.rejects(
      async () => store.updateMatter(created.id, { contextPacks: { work: 'x'.repeat(2001) } }),
      { code: 'invalid_request' },
    );
    await assert.rejects(
      async () => store.updateMatter(created.id, { contextPacks: { INVALID_ROLE: 'nope' } }),
      { code: 'invalid_request' },
    );

    // 5. Structured delivery receipt on session note mirrors to open delegation, not closed ones
    await store.assignSession(created.id, {
      sessionId: 'lead-1',
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await store.assignSession(created.id, {
      sessionId: 'child-1',
      role: 'member',
      contextMode: 'collaborate',
    });
    const closedDel = await store.createDelegation({
      matterId: created.id,
      supervisorSessionId: 'lead-1',
      childSessionId: 'child-1',
      goal: 'Historical task',
    });
    const historicalReceipt: DeliveryReceipt = {
      outcome: 'ready',
      commitSha: '1111111',
      testStatus: 'passed',
    };
    await store.updateDelegation(closedDel.id, {
      status: 'completed',
      receipt: historicalReceipt,
    });

    const openDel = await store.createDelegation({
      matterId: created.id,
      supervisorSessionId: 'lead-1',
      childSessionId: 'child-1',
      goal: 'Current task',
    });
    const currentReceipt: DeliveryReceipt = {
      outcome: 'ready',
      commitSha: 'abcdef1234567890',
      branch: 'feat/context-handover',
      changedFilesCount: 5,
      testStatus: 'passed',
      testSummary: '18 passed, 0 failed',
      findings: { p0: 0, p1: 0, p2: 1 },
      artifacts: [{ path: 'src/receipt.ts', note: 'schema + formatter' }],
      nextAction: 'Ready to accept and merge',
    };
    const updatedBinding = await store.updateSessionIndex('child-1', {
      summary: 'Implemented feature cleanly',
      receipt: currentReceipt,
      indexedSessionUpdatedAt: '2026-12-22T05:00:00.000Z',
    });
    assert.deepEqual(updatedBinding.receipt, currentReceipt);

    const openAfter = await store.requireDelegation(openDel.id);
    assert.deepEqual(openAfter.receipt, currentReceipt);
    const closedAfter = await store.requireDelegation(closedDel.id);
    assert.deepEqual(closedAfter.receipt, historicalReceipt);

    // 6. Completing delegation inside transaction works cleanly (SQLite SAVEPOINT + Postgres TX)
    const completedOpen = await store.updateDelegation(openDel.id, {
      status: 'completed',
      lastSummary: 'Verified via receipt',
    });
    assert.equal(completedOpen.status, 'completed');
    assert.equal((await store.getBinding('child-1'))?.workState, 'done');

    // 7. Clearing receipt via null
    const clearedBinding = await store.updateSessionIndex('child-1', { receipt: null });
    assert.equal(clearedBinding.receipt, undefined);

    // 8. Concurrent atomic upsertContextPack on distinct roles must never overwrite each other
    await Promise.all([
      store.upsertContextPack(created.id, 'work', 'Work pack v1'),
      store.upsertContextPack(created.id, 'review', 'Review pack v1'),
      store.upsertContextPack(created.id, 'debug', 'Debug pack v1'),
    ]);
    const afterConcurrent = await store.requireMatter(created.id);
    assert.deepEqual(afterConcurrent.contextPacks, {
      work: 'Work pack v1',
      review: 'Review pack v1',
      debug: 'Debug pack v1',
    });
    const delRes = await store.deleteContextPack(created.id, 'review');
    assert.equal(delRes.deleted, true);
    assert.deepEqual(delRes.matter.contextPacks, {
      work: 'Work pack v1',
      debug: 'Debug pack v1',
    });

    // 9. Rebinding a session to a different matter clears stale receipt_json & prevents cross-matter sync
    const matterB = await store.createMatter({ title: `Matter B (${label})` });
    await store.assignSession(created.id, {
      sessionId: 'child-rebind',
      role: 'member',
      contextMode: 'collaborate',
    });
    const delInA = await store.createDelegation({
      matterId: created.id,
      supervisorSessionId: 'lead-1',
      childSessionId: 'child-rebind',
      goal: 'Task in matter A',
    });
    const receiptA: DeliveryReceipt = {
      outcome: 'ready',
      commitSha: 'aaaa1111',
      testStatus: 'passed',
    };
    await store.updateSessionIndex('child-rebind', {
      receipt: receiptA,
      delegationId: delInA.id,
    });
    assert.deepEqual((await store.requireDelegation(delInA.id)).receipt, receiptA);

    // Rebind child-rebind to matterB -> old receipt from matter A MUST be cleared on binding
    const sameMatterAssign = await store.assignSession(created.id, {
      sessionId: 'child-rebind',
      role: 'member',
      contextMode: 'collaborate',
    });
    assert.deepEqual(
      sameMatterAssign.receipt,
      receiptA,
      'same-matter re-assign must preserve existing receipt_json via SQL CASE',
    );
    const rebound = await store.assignSession(matterB.id, {
      sessionId: 'child-rebind',
      role: 'member',
      contextMode: 'collaborate',
    });
    assert.equal(rebound.matterId, matterB.id);
    assert.equal(rebound.receipt, undefined);

    // Passing stale expectedMatterId after rebind must reject with 409 matter_session_changed
    await assert.rejects(
      async () =>
        store.updateSessionIndex('child-rebind', {
          summary: 'Stale write for old matter',
          expectedMatterId: created.id,
        }),
      { code: 'matter_session_changed', status: 409 },
    );

    // Updating receipt in matterB must NOT overwrite delInA (which belongs to matter A)
    const receiptB: DeliveryReceipt = {
      outcome: 'ready',
      commitSha: 'bbbb2222',
      testStatus: 'passed',
    };
    await store.updateSessionIndex('child-rebind', { receipt: receiptB });
    assert.deepEqual((await store.requireDelegation(delInA.id)).receipt, receiptA);

    // Explicitly passing cross-matter delegationId must fail closed with 400
    await assert.rejects(
      async () =>
        store.updateSessionIndex('child-rebind', {
          receipt: receiptB,
          delegationId: delInA.id,
        }),
      { code: 'invalid_request' },
    );

    // 10. Multiple open delegations in same matter: omitting delegationId updates only latest; passing delegationId targets exact row
    const delB1 = await store.createDelegation({
      matterId: matterB.id,
      supervisorSessionId: 'lead-1',
      childSessionId: 'child-rebind',
      goal: 'First in B',
    });
    await new Promise((r) => setTimeout(r, 15));
    const delB2 = await store.createDelegation({
      matterId: matterB.id,
      supervisorSessionId: 'lead-1',
      childSessionId: 'child-rebind',
      goal: 'Second in B',
    });
    const receiptTargeted: DeliveryReceipt = {
      outcome: 'info',
      commitSha: 'cccc3333',
      testStatus: 'passed',
    };
    await store.updateSessionIndex('child-rebind', {
      receipt: receiptTargeted,
      delegationId: delB1.id,
    });
    assert.deepEqual((await store.requireDelegation(delB1.id)).receipt, receiptTargeted);
    assert.equal((await store.requireDelegation(delB2.id)).receipt, undefined);

    // 11. assignSession role/contextMode preservation and cross-matter coordinator guard
    const soloMember = await store.assignSession(created.id, { sessionId: 'solo-zero-pollute' });
    assert.equal(soloMember.role, 'member');
    assert.equal(soloMember.contextMode, 'organize');

    // Same-matter re-assign omitting role/contextMode preserves both role and contextMode
    await store.assignSession(created.id, {
      sessionId: 'solo-zero-pollute',
      role: 'member',
      contextMode: 'collaborate',
    });
    const sameMatterNoop = await store.assignSession(created.id, {
      sessionId: 'solo-zero-pollute',
    });
    assert.equal(sameMatterNoop.role, 'member');
    assert.equal(sameMatterNoop.contextMode, 'collaborate');

    // Cross-matter move of a collaborating member without role resets to member/organize (zero-pollution)
    const movedMember = await store.assignSession(matterB.id, {
      sessionId: 'solo-zero-pollute',
    });
    assert.equal(movedMember.matterId, matterB.id);
    assert.equal(movedMember.role, 'member');
    assert.equal(movedMember.contextMode, 'organize');

    // Existing coordinator in created: same-matter mode toggle without role keeps coordinator
    await store.assignSession(created.id, {
      sessionId: 'coord-guard',
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await store.markSessionIntroduced('coord-guard', `${created.id}:coordinator`, 'req-intro-1');
    const sameMatterModeOnly = await store.assignSession(created.id, {
      sessionId: 'coord-guard',
      contextMode: 'organize',
    });
    assert.equal(sameMatterModeOnly.role, 'coordinator');
    assert.equal(sameMatterModeOnly.contextMode, 'organize');
    // Same-matter re-assign with explicit role applies default contextMode unless overridden
    const restoredCoord = await store.assignSession(created.id, {
      sessionId: 'coord-guard',
      role: 'coordinator',
    });
    assert.equal(restoredCoord.role, 'coordinator');
    assert.equal(restoredCoord.contextMode, 'collaborate');

    // Cross-matter move of a coordinator without explicit role must fail with 409 coordinator_role_required
    for (const badInput of [
      { sessionId: 'coord-guard' },
      { sessionId: 'coord-guard', contextMode: 'collaborate' as const },
    ]) {
      await assert.rejects(async () => store.assignSession(matterB.id, badInput), {
        code: 'coordinator_role_required',
        status: 409,
      });
    }
    const stillInCreated = await store.getBinding('coord-guard');
    assert.equal(stillInCreated?.matterId, created.id);
    assert.equal(stillInCreated?.role, 'coordinator');
    assert.equal(stillInCreated?.contextMode, 'collaborate');

    // Cross-matter move of a coordinator WITH explicit role='coordinator' succeeds and clears introduction
    const movedCoord = await store.assignSession(matterB.id, {
      sessionId: 'coord-guard',
      role: 'coordinator',
    });
    assert.equal(movedCoord.matterId, matterB.id);
    assert.equal(movedCoord.role, 'coordinator');
    assert.equal(movedCoord.contextMode, 'collaborate');
    assert.equal(movedCoord.introducedSignature, undefined);

    // Cross-matter move of a coordinator WITH explicit role='member' explicitly demotes to member/organize
    const demotedCoord = await store.assignSession(created.id, {
      sessionId: 'coord-guard',
      role: 'member',
    });
    assert.equal(demotedCoord.matterId, created.id);
    assert.equal(demotedCoord.role, 'member');
    assert.equal(demotedCoord.contextMode, 'organize');
  } finally {
    await close();
  }
}

test('SQLite store symmetrically persists callbackBatchWindowMs, contextPacks, and delivery receipts', async () => {
  await runSymmetricStoreContract('sqlite', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-matters-sqlite-sym-'));
    const store = new MattersStore(dir);
    return {
      store,
      async close() {
        store.close();
        await rm(dir, { recursive: true, force: true });
      },
    };
  });
});

test('PostgreSQL store symmetrically persists callbackBatchWindowMs, contextPacks, and delivery receipts', async () => {
  await runSymmetricStoreContract('postgres', async () => {
    const pg = new PGlite();
    const db = makePgliteContext(pg, 'matters_sym_test');
    const store = new PostgresMattersStore(db);
    await store.init();
    return {
      store,
      async close() {
        await store.close();
        await pg.close();
      },
    };
  });
});

test('SQLite migrates legacy matters.sqlite safely without losing existing rows', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-matters-legacy-mig-'));
  try {
    // Seed a legacy SQLite database lacking the new columns
    const legacyDb = new DatabaseSync(join(dir, mattersDatabase));
    legacyDb.exec(`
      CREATE TABLE matters (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        default_max_auto_rounds INTEGER NOT NULL DEFAULT 20,
        auto_wake_supervisors INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE matter_sessions (
        session_id TEXT PRIMARY KEY,
        matter_id TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member',
        context_mode TEXT NOT NULL DEFAULT 'organize',
        joined_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE matter_delegations (
        id TEXT PRIMARY KEY,
        matter_id TEXT NOT NULL,
        supervisor_session_id TEXT NOT NULL,
        child_session_id TEXT NOT NULL,
        goal TEXT NOT NULL,
        acceptance_criteria TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        auto_rounds INTEGER NOT NULL DEFAULT 0,
        max_auto_rounds INTEGER NOT NULL DEFAULT 20,
        last_child_activity TEXT,
        last_summary TEXT,
        escalation_json TEXT,
        pending_callback INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      );
      INSERT INTO matters(id, title, created_at, updated_at)
        VALUES('m-legacy', 'Legacy Matter', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
      INSERT INTO matter_sessions(session_id, matter_id, role, context_mode, joined_at, updated_at)
        VALUES('s-legacy', 'm-legacy', 'member', 'collaborate', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
      INSERT INTO matter_delegations(
        id, matter_id, supervisor_session_id, child_session_id, goal, status,
        auto_rounds, max_auto_rounds, pending_callback, created_at, updated_at
      ) VALUES(
        'del-legacy-pending', 'm-legacy', 'sup-legacy', 's-legacy', 'Legacy pending task', 'reviewing',
        1, 20, 1, '2026-12-01T00:00:00.000Z', '2026-12-01T01:23:45.000Z'
      );
    `);
    legacyDb.close();

    const store = new MattersStore(dir);
    try {
      const legacy = store.requireMatter('m-legacy');
      assert.equal(legacy.title, 'Legacy Matter');
      assert.equal(legacy.policy.callbackBatchWindowMs, undefined);
      assert.equal(legacy.contextPacks, undefined);

      // P1-03: historical pending_callback=1 row must have pending_since backfilled to historical updated_at
      const migratedPending = store.requireDelegation('del-legacy-pending');
      assert.equal(migratedPending.pendingCallback, true);
      assert.equal(migratedPending.pendingSince, '2026-12-01T01:23:45.000Z');

      const updated = store.updateMatter('m-legacy', {
        policy: { callbackBatchWindowMs: 5000 },
        contextPacks: { default: 'Migrated rule' },
      });
      assert.equal(updated.policy.callbackBatchWindowMs, 5000);
      assert.deepEqual(updated.contextPacks, { default: 'Migrated rule' });

      const binding = store.updateSessionIndex('s-legacy', {
        receipt: { outcome: 'ready', testStatus: 'passed' },
      });
      assert.equal(binding.receipt?.outcome, 'ready');
      store.updateDelegation('del-legacy-pending', { lastSummary: 'Edited after migration' });

      // Subsequent receipt sync & summary edit must NOT shift the backfilled pending_since deadline!
      const afterEdits = store.requireDelegation('del-legacy-pending');
      assert.equal(afterEdits.pendingSince, '2026-12-01T01:23:45.000Z');
      assert.notEqual(afterEdits.updatedAt, '2026-12-01T01:23:45.000Z');
    } finally {
      store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('parseStoredContextPacks fails closed with warning on corrupted or oversized stored JSON', () => {
  const warnings: string[] = [];
  const warn = (reason: string) => warnings.push(reason);

  assert.equal(parseStoredContextPacks('{not json', warn), undefined);
  assert.equal(parseStoredContextPacks(JSON.stringify({ INVALID: 'x' }), warn), undefined);
  assert.equal(
    parseStoredContextPacks(JSON.stringify({ work: 'x'.repeat(2001) }), warn),
    undefined,
  );
  assert.equal(
    parseStoredContextPacks(
      JSON.stringify(Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`r${i}`, 'ok']))),
      warn,
    ),
    undefined,
  );
  assert.equal(warnings.length, 4);
  assert.deepEqual(parseStoredContextPacks(JSON.stringify({ work: 'valid pack' }), warn), {
    work: 'valid pack',
  });
});
