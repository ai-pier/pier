import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { PierError, type Adapter, type NativeSession } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext, PluginSqlExecutor } from '@ai-pier/core/plugin';
import { PierService } from '@ai-pier/core/service';
import { PierClient } from '@ai-pier/sdk';
import { SendJournal } from '../../../apps/daemon/src/journal.ts';
import { buildServer } from '../../../apps/daemon/src/server.ts';
import { createMatterAttentionFilter } from '../src/attention-provider.ts';
import {
  createMattersPlugin,
  MattersClient,
  MattersStore,
  PostgresMattersStore,
} from '../src/index.ts';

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

test('R5 P1-1: collaborate grant updating Matter A summary only advances Matter A stallWatchdog and never mutates Matter B active delegation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-r5-grant-progress-isolation-'));
  const nowIso = new Date().toISOString();
  const mockSessions = new Map<string, NativeSession>([
    [
      'lead-a',
      {
        nativeId: 'lead-a',
        title: 'Lead A',
        cwd: dir,
        updatedAt: nowIso,
        activity: { state: 'idle' },
      },
    ],
    [
      'lead-b',
      {
        nativeId: 'lead-b',
        title: 'Lead B',
        cwd: dir,
        updatedAt: nowIso,
        activity: { state: 'idle' },
      },
    ],
    [
      'shared-child',
      {
        nativeId: 'shared-child',
        title: 'Shared Worker',
        cwd: dir,
        updatedAt: nowIso,
        activity: { state: 'running' },
      },
    ],
  ]);
  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [...mockSessions.values()];
    },
    async lookup(id) {
      const s = mockSessions.get(id);
      if (!s) throw new PierError('session_not_found', 'missing', 404);
      return s;
    },
    async read(id) {
      return { session: await this.lookup(id), messages: [], turns: [], access: { mode: 'reply' } };
    },
    async send(id) {
      return { nativeId: id, turnId: 't-1' };
    },
  };

  const service = new PierService([{ adapter, source: 'src' }], () => true);
  const journal = new SendJournal(dir);
  const daemon = buildServer({ service, journal, plugins: [createMattersPlugin()] });
  const baseUrl = await daemon.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await daemon.close();
    journal.close();
    await rm(dir, { recursive: true, force: true });
  });

  const adminClient = new PierClient({ baseUrl, token: journal.token });
  const adminMatters = new MattersClient(adminClient);
  const listed = (await adminClient.list()).sessions;
  const byNative = (nid: string) => listed.find((s) => s.nativeId === nid)!.id;
  const leadA = byNative('lead-a');
  const leadB = byNative('lead-b');
  const sharedChild = byNative('shared-child');

  const mA = await adminMatters.createMatter({ title: 'Matter A (granted)' });
  const mB = await adminMatters.createMatter({ title: 'Matter B (ungranted)' });
  await adminMatters.assignSessionMatter(mA.id, { sessionId: leadA, role: 'coordinator' });
  await adminMatters.assignSessionMatter(mB.id, { sessionId: leadB, role: 'coordinator' });
  await adminMatters.assignSessionMatter(mB.id, { sessionId: sharedChild, role: 'member' });

  // Secondary binding for sharedChild in Matter A.
  const rawDb = new DatabaseSync(join(dir, 'matters.sqlite'));
  rawDb
    .prepare(
      `INSERT INTO matter_sessions(session_id, matter_id, role, context_mode, work_state, focused, joined_at, updated_at)
       VALUES(?, ?, 'member', 'collaborate', 'active', 0, ?, ?)`,
    )
    .run(sharedChild, mA.id, nowIso, nowIso);
  rawDb.close();

  const delA = await adminMatters.createDelegation({
    matterId: mA.id,
    supervisorSessionId: leadA,
    childSessionId: sharedChild,
    goal: 'Active task in A',
  });
  const delB = await adminMatters.createDelegation({
    matterId: mB.id,
    supervisorSessionId: leadB,
    childSessionId: sharedChild,
    goal: 'Active task in B',
  });
  assert.equal(delB.stallWatchdog?.lastProgressKind, 'created');
  const delBUpdatedBefore = delB.updatedAt;

  // Issue a collaborate grant scoped ONLY to Matter A.
  const grantA = await adminMatters.issueMatterGrant(mA.id, { mode: 'collaborate' });
  const grantMatters = new MattersClient(new PierClient({ baseUrl, token: grantA.token }));

  await new Promise((r) => setTimeout(r, 25));
  await grantMatters.updateMatterSessionIndex(sharedChild, {
    matterId: mA.id,
    summary: 'Authorized summary update in Matter A',
  });

  // Attempting to touch Matter B with Matter A's grant must be rejected with 403.
  await assert.rejects(
    () =>
      grantMatters.updateMatterSessionIndex(sharedChild, {
        matterId: mB.id,
        summary: 'Unauthorized summary update in Matter B',
      }),
    { status: 403 },
  );

  const wsAfter = await adminMatters.mattersWorkspace();
  const afterA = wsAfter.delegations.find((d) => d.id === delA.id);
  const afterB = wsAfter.delegations.find((d) => d.id === delB.id);
  assert.equal(
    afterA?.stallWatchdog?.lastProgressKind,
    'note',
    'Matter A delegation should record note progress',
  );
  assert.equal(
    afterB?.stallWatchdog?.lastProgressKind,
    'created',
    'Matter B delegation stallWatchdog must remain completely untouched',
  );
  assert.equal(
    afterB?.updatedAt,
    delBUpdatedBefore,
    'Matter B delegation updatedAt must remain completely untouched',
  );
});

test('R5 P1-2: whitespace-padded ISO timestamps and 9,999 equal-UTC rows + 1 calendar-overflow row stay < 15ms with exact parity on SQLite & PGlite', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-r5-trim-equal-epoch-'));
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
  const TRIM_CHILD = 'trim-space-child';
  const EQUAL_CHILD = 'equal-9999-child';
  const paddedTs = ' 2026-01-01T12:00:00Z ';
  const eqUtc = '2026-01-01T12:00:00.000Z';
  const eqMinus5 = '2026-01-01T07:00:00-05:00';
  const eqPlus8Padded = ' 2026-01-01T20:00:00+08:00 ';
  const overflowTs = '2026-02-30T00:00:00Z';
  const bindBefore = '2026-01-01T11:00:00.000Z';
  const bindAfter = '2026-01-01T13:00:00.000Z';

  // --- SQLite ---
  const sqMatter = sqlite.createMatter({ title: 'SQLite R5 Trim & Equal' });
  sqlite.assignSession(sqMatter.id, { sessionId: TRIM_CHILD, role: 'member' });
  sqlite.assignSession(sqMatter.id, { sessionId: EQUAL_CHILD, role: 'member' });
  const rawDb = new DatabaseSync(join(dir, 'matters.sqlite'));
  rawDb.exec('BEGIN IMMEDIATE');
  rawDb
    .prepare(
      "UPDATE matter_sessions SET work_state = 'active', updated_at = ? WHERE session_id IN (?, ?)",
    )
    .run(bindBefore, TRIM_CHILD, EQUAL_CHILD);
  const insSq = rawDb.prepare(
    `INSERT INTO matter_delegations(id, matter_id, supervisor_session_id, child_session_id, goal, status, auto_rounds, max_auto_rounds, created_at, updated_at, completed_at)
     VALUES(?, ?, 'sup-r5', ?, 'Hist', ?, 0, 5, ?, ?, ?)`,
  );
  // 1) Whitespace-padded single child.
  insSq.run('sq-trim-1', sqMatter.id, TRIM_CHILD, 'cancelled', paddedTs, paddedTs, paddedTs);
  // 2) 9,999 equal-UTC rows + 1 calendar-overflow row on EQUAL_CHILD.
  for (let i = 0; i < 9_997; i++) {
    insSq.run(`sq-eq-${i}`, sqMatter.id, EQUAL_CHILD, 'completed', eqUtc, eqUtc, eqUtc);
  }
  insSq.run('sq-eq-minus5', sqMatter.id, EQUAL_CHILD, 'cancelled', eqMinus5, eqMinus5, eqMinus5);
  insSq.run(
    'sq-eq-plus8-pad',
    sqMatter.id,
    EQUAL_CHILD,
    'cancelled',
    eqPlus8Padded,
    eqPlus8Padded,
    eqPlus8Padded,
  );
  insSq.run(
    'sq-eq-overflow',
    sqMatter.id,
    EQUAL_CHILD,
    'cancelled',
    overflowTs,
    overflowTs,
    overflowTs,
  );
  rawDb.exec('COMMIT');

  const sqFilter = createMatterAttentionFilter(filterHost, sqlite);
  // Leading/trailing space parity: targeted === full === [TRIM_CHILD]
  assert.deepEqual(
    [...((await sqFilter({ sessionIds: [TRIM_CHILD] })).suppressedFailureSessionIds ?? [])],
    [TRIM_CHILD],
  );
  const sqFull = new Set((await sqFilter({})).suppressedFailureSessionIds ?? []);
  assert.equal(sqFull.has(TRIM_CHILD), true);
  assert.equal(sqFull.has(EQUAL_CHILD), true);

  // 9,999 equal-UTC + 1 overflow timing (< 15ms) & exact parity!
  await sqFilter({ sessionIds: [EQUAL_CHILD] }); // warmup
  const sqEqRuns: number[] = [];
  for (let r = 0; r < 5; r++) {
    const t0 = performance.now();
    const res = await sqFilter({ sessionIds: [EQUAL_CHILD] });
    sqEqRuns.push(performance.now() - t0);
    assert.deepEqual([...(res.suppressedFailureSessionIds ?? [])], [EQUAL_CHILD]);
  }
  assert.ok(
    Math.max(...sqEqRuns) < 15,
    `SQLite 9999-equal+overflow max=${Math.max(...sqEqRuns).toFixed(2)}ms`,
  );

  // Binding updated at 13:00Z (after 12:00Z, before rolled 2026-03-02!) -> restored, NOT suppressed!
  rawDb
    .prepare(
      "UPDATE matter_sessions SET work_state = 'active', updated_at = ? WHERE session_id = ?",
    )
    .run(bindAfter, EQUAL_CHILD);
  assert.deepEqual(
    [...((await sqFilter({ sessionIds: [EQUAL_CHILD] })).suppressedFailureSessionIds ?? [])],
    [],
  );
  rawDb.close();

  // --- PGlite ---
  const pgMatter = await postgres.createMatter({ title: 'PGlite R5 Trim & Equal' });
  await postgres.assignSession(pgMatter.id, { sessionId: TRIM_CHILD, role: 'member' });
  await postgres.assignSession(pgMatter.id, { sessionId: EQUAL_CHILD, role: 'member' });
  await pg.query(
    "UPDATE public.pier_matters_sessions SET work_state = 'active', updated_at = $1 WHERE session_id = ANY($2::text[])",
    [bindBefore, [TRIM_CHILD, EQUAL_CHILD]],
  );
  await pg.query(
    `INSERT INTO public.pier_matters_delegations
       (id, matter_id, supervisor_session_id, child_session_id, goal, status, auto_rounds, max_auto_rounds, created_at, updated_at, completed_at)
     VALUES ('pg-trim-1', $1, 'sup-r5', $2, 'Hist', 'cancelled', 0, 5, $3, $3, $3)`,
    [pgMatter.id, TRIM_CHILD, paddedTs],
  );
  await pg.query(
    `INSERT INTO public.pier_matters_delegations
       (id, matter_id, supervisor_session_id, child_session_id, goal, status, auto_rounds, max_auto_rounds, created_at, updated_at, completed_at)
     SELECT 'pg-eq-' || g, $1, 'sup-r5', $2, 'Hist', 'completed', 0, 5, $3, $3, $3
     FROM generate_series(0, 9996) AS g`,
    [pgMatter.id, EQUAL_CHILD, eqUtc],
  );
  await pg.query(
    `INSERT INTO public.pier_matters_delegations
       (id, matter_id, supervisor_session_id, child_session_id, goal, status, auto_rounds, max_auto_rounds, created_at, updated_at, completed_at)
     VALUES
       ('pg-eq-minus5', $1, 'sup-r5', $2, 'Hist', 'cancelled', 0, 5, $3, $3, $3),
       ('pg-eq-plus8-pad', $1, 'sup-r5', $2, 'Hist', 'cancelled', 0, 5, $4, $4, $4),
       ('pg-eq-overflow', $1, 'sup-r5', $2, 'Hist', 'cancelled', 0, 5, $5, $5, $5)`,
    [pgMatter.id, EQUAL_CHILD, eqMinus5, eqPlus8Padded, overflowTs],
  );
  await pg.query('ANALYZE public.pier_matters_delegations');

  const pgFilter = createMatterAttentionFilter(filterHost, postgres);
  assert.deepEqual(
    [...((await pgFilter({ sessionIds: [TRIM_CHILD] })).suppressedFailureSessionIds ?? [])],
    [TRIM_CHILD],
  );
  const pgFull = new Set((await pgFilter({})).suppressedFailureSessionIds ?? []);
  assert.equal(pgFull.has(TRIM_CHILD), true);
  assert.equal(pgFull.has(EQUAL_CHILD), true);

  await pgFilter({ sessionIds: [EQUAL_CHILD] }); // warmup
  const pgEqRuns: number[] = [];
  for (let r = 0; r < 5; r++) {
    const t0 = performance.now();
    const res = await pgFilter({ sessionIds: [EQUAL_CHILD] });
    pgEqRuns.push(performance.now() - t0);
    assert.deepEqual([...(res.suppressedFailureSessionIds ?? [])], [EQUAL_CHILD]);
  }
  assert.ok(
    Math.max(...pgEqRuns) < 15,
    `PGlite 9999-equal+overflow max=${Math.max(...pgEqRuns).toFixed(2)}ms`,
  );

  await pg.query(
    "UPDATE public.pier_matters_sessions SET work_state = 'active', updated_at = $1 WHERE session_id = $2",
    [bindAfter, EQUAL_CHILD],
  );
  assert.deepEqual(
    [...((await pgFilter({ sessionIds: [EQUAL_CHILD] })).suppressedFailureSessionIds ?? [])],
    [],
  );

  console.log(
    `[matters-r5-9999-equal-overflow] sqlite max=${Math.max(...sqEqRuns).toFixed(2)}ms | pglite max=${Math.max(...pgEqRuns).toFixed(2)}ms`,
  );
});

test('R6 ASCII whitespace isomorphism: JS, SQLite, and PGlite treat [ \\t\\r\\n] identically and uniformly reject \\u00a0 under competing records (< 15ms)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-r6-ascii-ws-iso-'));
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
  const oldTs = '2026-01-01T10:00:00.000Z';
  const bindAt11 = '2026-01-01T11:00:00.000Z';

  // Each case has a competing 10:00 completed row, an 11:00 active binding (restored past 10:00),
  // and a 12:00 cancelled row padded with the tested whitespace character(s).
  // ASCII [ \t\r\n] must parse as 12:00 -> settled (suppressed=true);
  // Unicode NBSP \u00a0 must be rejected as invalid in all 3 layers -> 10:00 wins -> restored (suppressed=false).
  const cases = [
    { id: 'ws-space', ts: ' 2026-01-01T12:00:00Z ', expectedSuppressed: true },
    { id: 'ws-tab', ts: '\t2026-01-01T12:00:00Z\t', expectedSuppressed: true },
    { id: 'ws-lf', ts: '\n2026-01-01T12:00:00Z\n', expectedSuppressed: true },
    { id: 'ws-crlf', ts: '\r\n2026-01-01T12:00:00Z\r\n', expectedSuppressed: true },
    { id: 'ws-nbsp', ts: '\u00a02026-01-01T12:00:00Z', expectedSuppressed: false },
  ] as const;

  const sqMatter = sqlite.createMatter({ title: 'SQLite R6 WS' });
  const pgMatter = await postgres.createMatter({ title: 'PGlite R6 WS' });
  const rawDb = new DatabaseSync(join(dir, 'matters.sqlite'));

  for (const c of cases) {
    sqlite.assignSession(sqMatter.id, { sessionId: c.id, role: 'member' });
    rawDb
      .prepare(
        "UPDATE matter_sessions SET work_state = 'active', updated_at = ? WHERE session_id = ?",
      )
      .run(bindAt11, c.id);
    rawDb
      .prepare(
        `INSERT INTO matter_delegations(id, matter_id, supervisor_session_id, child_session_id, goal, status, auto_rounds, max_auto_rounds, created_at, updated_at, completed_at)
         VALUES(?, ?, 'sup-r6', ?, 'Old 10:00', 'completed', 0, 5, ?, ?, ?),
               (?, ?, 'sup-r6', ?, 'New 12:00 padded', 'cancelled', 0, 5, ?, ?, ?)`,
      )
      .run(
        `sq-old-${c.id}`,
        sqMatter.id,
        c.id,
        oldTs,
        oldTs,
        oldTs,
        `sq-new-${c.id}`,
        sqMatter.id,
        c.id,
        c.ts,
        c.ts,
        c.ts,
      );

    await postgres.assignSession(pgMatter.id, { sessionId: c.id, role: 'member' });
    await pg.query(
      "UPDATE public.pier_matters_sessions SET work_state = 'active', updated_at = $1 WHERE session_id = $2",
      [bindAt11, c.id],
    );
    await pg.query(
      `INSERT INTO public.pier_matters_delegations
         (id, matter_id, supervisor_session_id, child_session_id, goal, status, auto_rounds, max_auto_rounds, created_at, updated_at, completed_at)
       VALUES
         ($1, $2, 'sup-r6', $3, 'Old 10:00', 'completed', 0, 5, $4, $4, $4),
         ($5, $2, 'sup-r6', $3, 'New 12:00 padded', 'cancelled', 0, 5, $6, $6, $6)`,
      [`pg-old-${c.id}`, pgMatter.id, c.id, oldTs, `pg-new-${c.id}`, c.ts],
    );
  }
  rawDb.close();

  const sqFilter = createMatterAttentionFilter(filterHost, sqlite);
  const pgFilter = createMatterAttentionFilter(filterHost, postgres);
  const sqFull = new Set((await sqFilter({})).suppressedFailureSessionIds ?? []);
  const pgFull = new Set((await pgFilter({})).suppressedFailureSessionIds ?? []);

  for (const c of cases) {
    const tSq0 = performance.now();
    const sqTargeted = new Set(
      (await sqFilter({ sessionIds: [c.id] })).suppressedFailureSessionIds ?? [],
    );
    const sqMs = performance.now() - tSq0;

    const tPg0 = performance.now();
    const pgTargeted = new Set(
      (await pgFilter({ sessionIds: [c.id] })).suppressedFailureSessionIds ?? [],
    );
    const pgMs = performance.now() - tPg0;

    assert.equal(
      sqTargeted.has(c.id),
      c.expectedSuppressed,
      `SQLite targeted mismatch for ${c.id}`,
    );
    assert.equal(sqFull.has(c.id), c.expectedSuppressed, `SQLite full mismatch for ${c.id}`);
    assert.equal(
      pgTargeted.has(c.id),
      c.expectedSuppressed,
      `PGlite targeted mismatch for ${c.id}`,
    );
    assert.equal(pgFull.has(c.id), c.expectedSuppressed, `PGlite full mismatch for ${c.id}`);
    assert.ok(sqMs < 15, `SQLite ${c.id} took ${sqMs.toFixed(2)}ms`);
    assert.ok(pgMs < 15, `PGlite ${c.id} took ${pgMs.toFixed(2)}ms`);
  }
});
