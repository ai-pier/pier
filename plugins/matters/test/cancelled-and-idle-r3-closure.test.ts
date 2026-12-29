import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { Session } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext, PluginSqlExecutor } from '@ai-pier/core/plugin';
import { createMatterAttentionFilter } from '../src/attention-provider.ts';
import type { MattersClient } from '../src/client.ts';
import { MattersStore, PostgresMattersStore } from '../src/index.ts';
import { createSessionActions } from '../src/web/session-actions.ts';
import { computeSubtreeStats, getNeedsHumanForBinding, model } from '../src/web/sidebar-model.ts';

function makePgliteContext(pg: PGlite): PluginPostgresDatabaseContext {
  const makeExecutor = (runner: Pick<PGlite, 'query'>): PluginSqlExecutor => ({
    async query<TRow extends Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
      const res = await runner.query<TRow>(sql, params ? [...params] : undefined);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
  });
  return {
    driver: 'postgres',
    schema: 'public',
    ...makeExecutor(pg),
    async ping() {
      return true;
    },
    async transaction<T>(fn: (tx: PluginSqlExecutor) => Promise<T>): Promise<T> {
      return pg.transaction((tx) => fn(makeExecutor(tx)));
    },
  };
}

function makeSession(id: string, state: Session['activity']['state'], updatedAt: string): Session {
  return {
    id,
    nativeId: id,
    agent: 'codex',
    title: id,
    cwd: '/tmp/work',
    updatedAt,
    activity: { state, since: updatedAt },
  };
}

test('R3 P1: cross-matter session-actions settlement and matter-scoped needsHuman isolation (real SQLite + sidebar-model)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-r3-cross-matter-p1-'));
  const sqlite = new MattersStore(dir);
  t.after(async () => {
    sqlite.close();
    await rm(dir, { recursive: true, force: true });
  });

  const mA = sqlite.createMatter({ title: 'Matter A' });
  const mB = sqlite.createMatter({ title: 'Matter B' });
  sqlite.assignSession(mA.id, { sessionId: 'sup-a', role: 'coordinator' });
  sqlite.assignSession(mB.id, { sessionId: 'sup-b', role: 'coordinator' });
  sqlite.assignSession(mA.id, { sessionId: 'shared-s', role: 'member' });

  // Add secondary binding in Matter B for the same session.
  const tBind = '2026-12-29T09:00:00.000Z';
  const rawDb = new DatabaseSync(join(dir, 'matters.sqlite'));
  rawDb
    .prepare(
      `INSERT INTO matter_sessions(session_id, matter_id, role, context_mode, work_state, focused, joined_at, updated_at)
       VALUES(?, ?, 'member', 'collaborate', 'active', 0, ?, ?)`,
    )
    .run('shared-s', mB.id, tBind, tBind);
  rawDb.close();

  const delA = sqlite.createDelegation({
    matterId: mA.id,
    supervisorSessionId: 'sup-a',
    childSessionId: 'shared-s',
    goal: 'Task in A',
  });
  const delB = sqlite.createDelegation({
    matterId: mB.id,
    supervisorSessionId: 'sup-b',
    childSessionId: 'shared-s',
    goal: 'Task in B',
  });
  sqlite.updateDelegation(delB.id, {
    status: 'needs-human',
    escalation: {
      reason: 'Need decision in B',
      options: ['Proceed'],
      raisedBy: 'shared-s',
      raisedAt: '2026-12-29T10:30:00.000Z',
    },
  });

  // 1. Archiving Matter A via session-actions must ONLY cancel delA and NEVER touch delB!
  const updatedDelegations: Array<{ id: string; status?: string }> = [];
  const updatedIndexes: Array<{ sessionId: string; workState?: string }> = [];
  const stubClient = {
    async updateDelegation(id: string, patch: { status?: string }) {
      updatedDelegations.push({ id, status: patch.status });
      return sqlite.updateDelegation(id, patch as Parameters<MattersStore['updateDelegation']>[1]);
    },
    async updateMatterSessionIndex(sessionId: string, patch: { workState?: string }) {
      updatedIndexes.push({ sessionId, workState: patch.workState });
      return sqlite.getBinding(sessionId, mA.id)!;
    },
  } as unknown as MattersClient;

  const actions = createSessionActions({
    client: stubClient,
    getWorkspace: () => sqlite.workspaceSnapshot(),
    refreshWorkspaceNow: async () => {},
    clearActionError: () => {},
    showActionError: () => {},
    openPromoteModal: () => {},
    quickPromote: async () => {},
    isQuickPromoting: () => false,
  });

  await actions.settleAndSetWorkState('shared-s', 'archived', 'cancel', mA.id);
  assert.deepEqual(updatedDelegations, [{ id: delA.id, status: 'cancelled' }]);
  assert.equal(sqlite.getDelegation(delA.id)?.status, 'cancelled');
  assert.equal(sqlite.getDelegation(delB.id)?.status, 'needs-human');
  assert.deepEqual(updatedIndexes, [{ sessionId: 'shared-s', workState: 'archived' }]);

  // Also verify resolveNeedsHumanInSidebar scoped to Matter A does NOT touch Matter B's needs-human!
  await actions.resolveNeedsHumanInSidebar(
    makeSession('shared-s', 'idle', '2026-12-29T12:00:00.000Z'),
    undefined,
    mA.id,
  );
  assert.equal(sqlite.getDelegation(delB.id)?.status, 'needs-human');

  // 2. Now A has cancelled delegation (even with legacy work_state='active') and B has needs-human:
  //    B's needs-human must NOT leak into A's computeSubtreeStats or A's escalatedList!
  const rawDb2 = new DatabaseSync(join(dir, 'matters.sqlite'));
  rawDb2
    .prepare(
      "UPDATE matter_sessions SET work_state = 'active', updated_at = ? WHERE session_id = ? AND matter_id = ?",
    )
    .run('2026-12-29T09:00:00.000Z', 'shared-s', mA.id);
  rawDb2.close();

  const m = model(sqlite.workspaceSnapshot());
  const failedShared = makeSession('shared-s', 'failed', '2026-12-29T12:00:00.000Z');
  const sessionMap = new Map<string, Session>([[failedShared.id, failedShared]]);
  const nowMs = Date.parse('2026-12-29T12:30:00.000Z');

  const statsA = computeSubtreeStats(m, mA.id, sessionMap, undefined, '', new Set(), nowMs);
  assert.equal(statsA.active, 0, 'Matter A must have active=0 despite Matter B needs-human');
  assert.equal(
    statsA.needsHuman,
    0,
    'Matter A must have needsHuman=0 despite Matter B needs-human',
  );

  const statsB = computeSubtreeStats(m, mB.id, sessionMap, undefined, '', new Set(), nowMs);
  assert.equal(statsB.active, 1, 'Matter B must have active=1 for its own needs-human');
  assert.equal(statsB.needsHuman, 1, 'Matter B must have needsHuman=1 for its own needs-human');

  const bindingA = m.bindingsByMatter.get(mA.id)?.find((b) => b.sessionId === 'shared-s');
  const bindingB = m.bindingsByMatter.get(mB.id)?.find((b) => b.sessionId === 'shared-s');
  assert.deepEqual(getNeedsHumanForBinding(m, bindingA), []);
  assert.deepEqual(
    getNeedsHumanForBinding(m, bindingB).map((d) => d.id),
    [delB.id],
  );
});

test('R3 P2: 10,000 historical delegations concentrated on ONE failed candidate session stay < 15ms on both SQLite and PGlite with exact parity', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-r3-10k-single-child-'));
  const pg = new PGlite();
  t.after(async () => {
    await pg.close();
    await rm(dir, { recursive: true, force: true });
  });

  const sqlite = new MattersStore(dir);
  const postgres = new PostgresMattersStore(makePgliteContext(pg));
  await postgres.init();
  t.after(async () => {
    sqlite.close();
    await postgres.close();
  });

  const filterHost = { authorizeResource: async () => true };
  const HOT_CHILD = 'hot-single-child';
  const ROW_COUNT = 10_000;
  const baseMs = Date.parse('2026-01-01T00:00:00.000Z');
  const latestCancelAt = new Date(baseMs + (ROW_COUNT + 60) * 1000).toISOString();
  const bindBeforeCancel = new Date(baseMs + ROW_COUNT * 1000).toISOString();
  const bindAfterCancel = new Date(baseMs + (ROW_COUNT + 120) * 1000).toISOString();

  // --- SQLite 10,000 rows concentrated on HOT_CHILD ---
  const sqMatter = sqlite.createMatter({ title: 'SQLite Hot Single Child' });
  sqlite.assignSession(sqMatter.id, { sessionId: HOT_CHILD, role: 'member' });
  const rawDb = new DatabaseSync(join(dir, 'matters.sqlite'));
  rawDb.exec('BEGIN IMMEDIATE');
  const insSq = rawDb.prepare(
    `INSERT INTO matter_delegations(id, matter_id, supervisor_session_id, child_session_id, goal, status, auto_rounds, max_auto_rounds, created_at, updated_at, completed_at)
     VALUES(?, ?, 'sup-hot', ?, 'Hist', ?, 0, 5, ?, ?, ?)`,
  );
  for (let i = 0; i < ROW_COUNT - 1; i++) {
    const ts = new Date(baseMs + i * 1000).toISOString();
    insSq.run(`sq-h-${i}`, sqMatter.id, HOT_CHILD, 'completed', ts, ts, ts);
  }
  insSq.run(
    'sq-h-latest',
    sqMatter.id,
    HOT_CHILD,
    'cancelled',
    latestCancelAt,
    latestCancelAt,
    latestCancelAt,
  );
  rawDb.exec('COMMIT');

  const sqFilter = createMatterAttentionFilter(filterHost, sqlite);
  // 1a. workState='done'
  rawDb
    .prepare("UPDATE matter_sessions SET work_state = 'done', updated_at = ? WHERE session_id = ?")
    .run(bindBeforeCancel, HOT_CHILD);
  await sqFilter({ sessionIds: [HOT_CHILD] }); // warmup
  const sqDoneRuns: number[] = [];
  for (let r = 0; r < 5; r++) {
    const t0 = performance.now();
    const res = await sqFilter({ sessionIds: [HOT_CHILD] });
    sqDoneRuns.push(performance.now() - t0);
    assert.deepEqual([...(res.suppressedFailureSessionIds ?? [])], [HOT_CHILD]);
  }
  assert.ok(
    Math.max(...sqDoneRuns) < 15,
    `SQLite 10k single-child done max=${Math.max(...sqDoneRuns).toFixed(2)}ms`,
  );

  // 1b. workState='active' (settled via latest cancelled delegation)
  rawDb
    .prepare(
      "UPDATE matter_sessions SET work_state = 'active', updated_at = ? WHERE session_id = ?",
    )
    .run(bindBeforeCancel, HOT_CHILD);
  const sqActiveRuns: number[] = [];
  for (let r = 0; r < 5; r++) {
    const t0 = performance.now();
    const res = await sqFilter({ sessionIds: [HOT_CHILD] });
    sqActiveRuns.push(performance.now() - t0);
    assert.deepEqual([...(res.suppressedFailureSessionIds ?? [])], [HOT_CHILD]);
  }
  assert.ok(
    Math.max(...sqActiveRuns) < 15,
    `SQLite 10k single-child active max=${Math.max(...sqActiveRuns).toFixed(2)}ms`,
  );

  // 1c. workState='active' with binding.updatedAt AFTER latest cancelled -> restored, NOT suppressed!
  rawDb
    .prepare(
      "UPDATE matter_sessions SET work_state = 'active', updated_at = ? WHERE session_id = ?",
    )
    .run(bindAfterCancel, HOT_CHILD);
  assert.deepEqual(
    [...((await sqFilter({ sessionIds: [HOT_CHILD] })).suppressedFailureSessionIds ?? [])],
    [],
  );

  // 1d. Open delegation present -> NOT suppressed even when workState='done'!
  rawDb
    .prepare("UPDATE matter_sessions SET work_state = 'done', updated_at = ? WHERE session_id = ?")
    .run(bindBeforeCancel, HOT_CHILD);
  sqlite.createDelegation({
    matterId: sqMatter.id,
    supervisorSessionId: 'sup-hot',
    childSessionId: HOT_CHILD,
    goal: 'Live open task',
  });
  assert.deepEqual(
    [...((await sqFilter({ sessionIds: [HOT_CHILD] })).suppressedFailureSessionIds ?? [])],
    [],
  );
  rawDb.close();

  // --- PGlite 10,000 rows concentrated on HOT_CHILD ---
  const pgMatter = await postgres.createMatter({ title: 'PGlite Hot Single Child' });
  await postgres.assignSession(pgMatter.id, { sessionId: HOT_CHILD, role: 'member' });
  await pg.query(
    `INSERT INTO public.pier_matters_delegations
       (id, matter_id, supervisor_session_id, child_session_id, goal, status, auto_rounds, max_auto_rounds, created_at, updated_at, completed_at)
     SELECT
       'pg-h-' || g,
       $1,
       'sup-hot',
       $2,
       'Hist',
       'completed',
       0,
       5,
       to_char(to_timestamp($3::double precision / 1000.0 + g) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
       to_char(to_timestamp($3::double precision / 1000.0 + g) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
       to_char(to_timestamp($3::double precision / 1000.0 + g) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
     FROM generate_series(0, $4::int) AS g`,
    [pgMatter.id, HOT_CHILD, baseMs, ROW_COUNT - 2],
  );
  await pg.query(
    `INSERT INTO public.pier_matters_delegations
       (id, matter_id, supervisor_session_id, child_session_id, goal, status, auto_rounds, max_auto_rounds, created_at, updated_at, completed_at)
     VALUES ('pg-h-latest', $1, 'sup-hot', $2, 'Hist', 'cancelled', 0, 5, $3, $3, $3)`,
    [pgMatter.id, HOT_CHILD, latestCancelAt],
  );
  await pg.query('ANALYZE public.pier_matters_delegations');

  const pgFilter = createMatterAttentionFilter(filterHost, postgres);
  // 2a. workState='done'
  await pg.query(
    "UPDATE public.pier_matters_sessions SET work_state = 'done', updated_at = $1 WHERE session_id = $2",
    [bindBeforeCancel, HOT_CHILD],
  );
  await pgFilter({ sessionIds: [HOT_CHILD] }); // warmup
  const pgDoneRuns: number[] = [];
  for (let r = 0; r < 5; r++) {
    const t0 = performance.now();
    const res = await pgFilter({ sessionIds: [HOT_CHILD] });
    pgDoneRuns.push(performance.now() - t0);
    assert.deepEqual([...(res.suppressedFailureSessionIds ?? [])], [HOT_CHILD]);
  }
  assert.ok(
    Math.max(...pgDoneRuns) < 15,
    `PGlite 10k single-child done max=${Math.max(...pgDoneRuns).toFixed(2)}ms`,
  );

  // 2b. workState='active' (settled via latest cancelled delegation)
  await pg.query(
    "UPDATE public.pier_matters_sessions SET work_state = 'active', updated_at = $1 WHERE session_id = $2",
    [bindBeforeCancel, HOT_CHILD],
  );
  const pgActiveRuns: number[] = [];
  for (let r = 0; r < 5; r++) {
    const t0 = performance.now();
    const res = await pgFilter({ sessionIds: [HOT_CHILD] });
    pgActiveRuns.push(performance.now() - t0);
    assert.deepEqual([...(res.suppressedFailureSessionIds ?? [])], [HOT_CHILD]);
  }
  assert.ok(
    Math.max(...pgActiveRuns) < 15,
    `PGlite 10k single-child active max=${Math.max(...pgActiveRuns).toFixed(2)}ms`,
  );

  // 2c. Restored after cancellation -> NOT suppressed!
  await pg.query(
    "UPDATE public.pier_matters_sessions SET work_state = 'active', updated_at = $1 WHERE session_id = $2",
    [bindAfterCancel, HOT_CHILD],
  );
  assert.deepEqual(
    [...((await pgFilter({ sessionIds: [HOT_CHILD] })).suppressedFailureSessionIds ?? [])],
    [],
  );

  // 2d. Open delegation present -> NOT suppressed!
  await pg.query(
    "UPDATE public.pier_matters_sessions SET work_state = 'done', updated_at = $1 WHERE session_id = $2",
    [bindBeforeCancel, HOT_CHILD],
  );
  await postgres.createDelegation({
    matterId: pgMatter.id,
    supervisorSessionId: 'sup-hot',
    childSessionId: HOT_CHILD,
    goal: 'Live PG open task',
  });
  assert.deepEqual(
    [...((await pgFilter({ sessionIds: [HOT_CHILD] })).suppressedFailureSessionIds ?? [])],
    [],
  );

  console.log(
    `[matters-r3-10k-single-child] sqlite(done max=${Math.max(...sqDoneRuns).toFixed(2)}ms, active max=${Math.max(...sqActiveRuns).toFixed(2)}ms) | pglite(done max=${Math.max(...pgDoneRuns).toFixed(2)}ms, active max=${Math.max(...pgActiveRuns).toFixed(2)}ms)`,
  );
});
