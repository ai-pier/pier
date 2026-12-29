import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { PierError, type Adapter, type NativeSession, type Session } from '@ai-pier/core';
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
import { createSessionActions } from '../src/web/session-actions.ts';
import { resolveSessionRowControls } from '../src/web/session-row-model.ts';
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

test('R4 P1-1 & P1-2: real HTTP PATCH /index + real SQLite/PGlite + real sidebar row/menu binding propagation when Matter B is focused and user acts on Matter A', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-r4-real-cross-matter-'));
  const pg = new PGlite();
  const nowIso = new Date().toISOString();
  const mockSessions = new Map<string, NativeSession>([
    [
      'sup-a',
      {
        nativeId: 'sup-a',
        title: 'Lead A',
        cwd: dir,
        updatedAt: nowIso,
        activity: { state: 'idle' },
      },
    ],
    [
      'sup-b',
      {
        nativeId: 'sup-b',
        title: 'Lead B',
        cwd: dir,
        updatedAt: nowIso,
        activity: { state: 'idle' },
      },
    ],
    [
      'shared-s',
      {
        nativeId: 'shared-s',
        title: 'Shared Member',
        cwd: dir,
        updatedAt: nowIso,
        activity: { state: 'failed', since: nowIso },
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
  const postgres = new PostgresMattersStore(makePgliteContext(pg));
  await postgres.init();
  t.after(async () => {
    await daemon.close();
    journal.close();
    await postgres.close();
    await pg.close();
    await rm(dir, { recursive: true, force: true });
  });

  const pierClient = new PierClient({ baseUrl, token: journal.token });
  const matters = new MattersClient(pierClient);
  const listed = (await pierClient.list()).sessions;
  const byNative = (nid: string) => listed.find((s) => s.nativeId === nid)!;
  const supA = byNative('sup-a');
  const supB = byNative('sup-b');
  const shared = byNative('shared-s');

  const mA = await matters.createMatter({ title: 'Matter A (unfocused row)' });
  const mB = await matters.createMatter({ title: 'Matter B (focused binding)' });
  await matters.assignSessionMatter(mA.id, { sessionId: supA.id, role: 'coordinator' });
  await matters.assignSessionMatter(mB.id, { sessionId: supB.id, role: 'coordinator' });
  // Focus binding lives in Matter B; add secondary non-focused binding in Matter A.
  await matters.assignSessionMatter(mB.id, { sessionId: shared.id, role: 'member' });
  const rawDb = new DatabaseSync(join(dir, 'matters.sqlite'));
  rawDb
    .prepare(
      `INSERT INTO matter_sessions(session_id, matter_id, role, context_mode, work_state, focused, joined_at, updated_at)
       VALUES(?, ?, 'member', 'collaborate', 'active', 0, ?, ?)`,
    )
    .run(shared.id, mA.id, nowIso, nowIso);
  rawDb.close();

  const delA = await matters.createDelegation({
    matterId: mA.id,
    supervisorSessionId: supA.id,
    childSessionId: shared.id,
    goal: 'Active task in Matter A',
  });
  const delB = await matters.createDelegation({
    matterId: mB.id,
    supervisorSessionId: supB.id,
    childSessionId: shared.id,
    goal: 'Needs-human task in Matter B',
  });
  await matters.escalateDelegation(delB.id, { reason: 'Decision needed in B' });

  // 1. Real HTTP PATCH without matterId on multi-binding session must preserve 409 ambiguous_binding.
  await assert.rejects(
    () => matters.updateMatterSessionIndex(shared.id, { workState: 'archived' }),
    {
      code: 'ambiguous_binding',
      status: 409,
    },
  );

  // 2. Real sidebar menu constructed for Matter A's row (while Matter B is focused!) clicks Archive ->
  //    goes through REAL HTTP PATCH with matterId=mA.id: cancels ONLY delA, archives ONLY A, leaves B untouched!
  let workspace = await matters.mattersWorkspace();
  const actionErrors: unknown[] = [];
  const actions = createSessionActions({
    client: matters,
    getWorkspace: () => workspace,
    refreshWorkspaceNow: async () => {
      workspace = await matters.mattersWorkspace();
    },
    clearActionError: () => {},
    showActionError: (err) => actionErrors.push(err),
    openPromoteModal: () => {},
    quickPromote: async () => {},
    isQuickPromoting: () => false,
  });

  const m1 = model(workspace);
  const bindingA = m1.bindingsByMatter.get(mA.id)?.find((b) => b.sessionId === shared.id);
  const bindingB = m1.bindingsByMatter.get(mB.id)?.find((b) => b.sessionId === shared.id);
  assert.ok(bindingA && bindingB);
  assert.equal(m1.bindingBySession.get(shared.id)?.matterId, mB.id, 'Matter B is focused');

  const menuItemsForA = actions.buildSessionMenuItems(m1, shared, {
    isEn: false,
    isMuted: false,
    binding: bindingA,
  });
  const archiveItem = menuItemsForA.find((item) => item.id === 'archive');
  assert.ok(archiveItem?.onSelect);
  await archiveItem.onSelect();
  // Wait for async settleAndSetWorkState chain triggered by onSelect.
  await new Promise((r) => setTimeout(r, 150));
  workspace = await matters.mattersWorkspace();

  assert.deepEqual(actionErrors, [], 'No HTTP/action errors should occur on multi-binding archive');
  assert.equal(workspace.delegations.find((d) => d.id === delA.id)?.status, 'cancelled');
  assert.equal(
    workspace.bindings.find((b) => b.sessionId === shared.id && b.matterId === mA.id)?.workState,
    'archived',
    'Matter A binding must persist as workState=archived',
  );
  assert.equal(workspace.delegations.find((d) => d.id === delB.id)?.status, 'needs-human');
  assert.equal(
    workspace.bindings.find((b) => b.sessionId === shared.id && b.matterId === mB.id)?.workState,
    'active',
    'Focused Matter B binding must remain untouched',
  );

  // 3. Matter-scoped needsHuman stats isolation: B's needs-human must NOT leak into A!
  const m2 = model(workspace);
  const sessionMap = new Map<string, Session>([[shared.id, shared]]);
  const statsA = computeSubtreeStats(m2, mA.id, sessionMap);
  const statsB = computeSubtreeStats(m2, mB.id, sessionMap);
  assert.equal(statsA.active, 0);
  assert.equal(statsA.needsHuman, 0);
  assert.equal(statsB.active, 1);
  assert.equal(statsB.needsHuman, 1);
  assert.deepEqual(
    getNeedsHumanForBinding(
      m2,
      m2.bindingsByMatter.get(mA.id)?.find((b) => b.sessionId === shared.id),
    ),
    [],
  );
  assert.deepEqual(
    getNeedsHumanForBinding(
      m2,
      m2.bindingsByMatter.get(mB.id)?.find((b) => b.sessionId === shared.id),
    ).map((d) => d.id),
    [delB.id],
  );

  // 4. Real row control resolver (used directly by SidebarSessions): raise needs-human in A while B is ALSO needs-human & focused;
  //    clicking clear-decision action on Matter A's row must pause ONLY A's escalation, NOT B's!
  const delANh = await matters.createDelegation({
    matterId: mA.id,
    supervisorSessionId: supA.id,
    childSessionId: shared.id,
    goal: 'Second escalated task in A',
  });
  await matters.escalateDelegation(delANh.id, { reason: 'Decision needed in A' });
  workspace = await matters.mattersWorkspace();
  const m3 = model(workspace);
  const bindingA3 = m3.bindingsByMatter.get(mA.id)?.find((b) => b.sessionId === shared.id)!;
  const controlsA = resolveSessionRowControls({
    matterModel: m3,
    session: shared,
    binding: bindingA3,
    isEn: false,
    dismissible: new Set<string>(),
    actions,
  });
  assert.equal(controlsA.binding?.matterId, mA.id);
  assert.ok(controlsA.action?.onClick, 'Matter A row must expose clear-decision action');
  controlsA.action.onClick();
  await new Promise((r) => setTimeout(r, 150));
  workspace = await matters.mattersWorkspace();
  assert.equal(workspace.delegations.find((d) => d.id === delANh.id)?.status, 'paused-by-human');
  assert.equal(
    workspace.delegations.find((d) => d.id === delB.id)?.status,
    'needs-human',
    'Clearing needs-human on Matter A row must NEVER pause focused Matter B escalation',
  );

  // 5. PGlite parity for updateSessionIndex with and without explicit matterId on multi-binding session.
  const pgA = await postgres.createMatter({ title: 'PG Matter A' });
  const pgB = await postgres.createMatter({ title: 'PG Matter B' });
  await postgres.assignSession(pgB.id, { sessionId: 'pg-multi', role: 'member' });
  await pg.query(
    `INSERT INTO public.pier_matters_sessions(session_id, matter_id, role, context_mode, work_state, focused, joined_at, updated_at)
     VALUES('pg-multi', $1, 'member', 'collaborate', 'active', FALSE, $2, $2)`,
    [pgA.id, nowIso],
  );
  await assert.rejects(() => postgres.updateSessionIndex('pg-multi', { workState: 'archived' }), {
    code: 'ambiguous_binding',
    status: 409,
  });
  const archivedPgA = await postgres.updateSessionIndex('pg-multi', {
    matterId: pgA.id,
    workState: 'archived',
  });
  assert.equal(archivedPgA.matterId, pgA.id);
  assert.equal(archivedPgA.workState, 'archived');
  assert.equal((await postgres.getBinding('pg-multi', pgB.id))?.workState, 'active');
});

test('R4 P1-3: UTC-epoch expression indexes on SQLite & PGlite rank equivalent timezone offsets accurately across 10,000 concentrated rows (< 15ms)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-r4-10k-epoch-tz-'));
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
  // 9,998 rows: 2026-01-01T00:00:00.000Z .. 2026-01-01T02:46:37.000Z
  const baseMs = Date.parse('2026-01-01T00:00:00.000Z');
  // Row 9,999: +08:00 offset that sorts lexicographically AFTER 02:46:37Z ('10:00' > '02:46')
  // yet represents an EARLIER UTC instant (02:00:00Z).
  const plus8EarlierTs = '2026-01-01T10:00:00+08:00';
  // Row 10,000 (TRUE LATEST): -05:00 offset that crosses backward into 2025 ('2025-12-31T21:47:39-05:00'
  // === '2026-01-01T02:47:39Z'), so lexicographical text sort would bury it at rank #10,000!
  const minus5LatestTs = '2025-12-31T21:47:39-05:00';
  // Binding updated at 02:47:00Z: strictly NEWER than all 9,999 older rows, strictly OLDER than minus5LatestTs (02:47:39Z)!
  const bindBetweenTs = '2026-01-01T02:47:00.000Z';
  const bindAfterLatestTs = '2026-01-01T02:48:00.000Z';

  // --- SQLite 10,000 rows ---
  const sqMatter = sqlite.createMatter({ title: 'SQLite Epoch TZ 10k' });
  sqlite.assignSession(sqMatter.id, { sessionId: HOT_CHILD, role: 'member' });
  const rawDb = new DatabaseSync(join(dir, 'matters.sqlite'));
  rawDb.exec('BEGIN IMMEDIATE');
  const insSq = rawDb.prepare(
    `INSERT INTO matter_delegations(id, matter_id, supervisor_session_id, child_session_id, goal, status, auto_rounds, max_auto_rounds, created_at, updated_at, completed_at)
     VALUES(?, ?, 'sup-hot', ?, 'Hist', ?, 0, 5, ?, ?, ?)`,
  );
  for (let i = 0; i < ROW_COUNT - 2; i++) {
    const ts = new Date(baseMs + i * 1000).toISOString();
    insSq.run(`sq-h-${i}`, sqMatter.id, HOT_CHILD, 'completed', ts, ts, ts);
  }
  insSq.run(
    'sq-h-plus8',
    sqMatter.id,
    HOT_CHILD,
    'completed',
    plus8EarlierTs,
    plus8EarlierTs,
    plus8EarlierTs,
  );
  insSq.run(
    'sq-h-minus5-latest',
    sqMatter.id,
    HOT_CHILD,
    'cancelled',
    minus5LatestTs,
    minus5LatestTs,
    minus5LatestTs,
  );
  rawDb.exec('COMMIT');

  const sqFilter = createMatterAttentionFilter(filterHost, sqlite);
  rawDb
    .prepare(
      "UPDATE matter_sessions SET work_state = 'active', updated_at = ? WHERE session_id = ?",
    )
    .run(bindBetweenTs, HOT_CHILD);
  await sqFilter({ sessionIds: [HOT_CHILD] }); // warmup
  const sqActiveRuns: number[] = [];
  for (let r = 0; r < 5; r++) {
    const t0 = performance.now();
    const res = await sqFilter({ sessionIds: [HOT_CHILD] });
    sqActiveRuns.push(performance.now() - t0);
    assert.deepEqual(
      [...(res.suppressedFailureSessionIds ?? [])],
      [HOT_CHILD],
      'SQLite epoch index must surface 2025-12-31T21:47:39-05:00 as true latest',
    );
  }
  // Full-scan parity check:
  const sqFullRes = await sqFilter({});
  assert.deepEqual([...(sqFullRes.suppressedFailureSessionIds ?? [])], [HOT_CHILD]);
  assert.ok(
    Math.max(...sqActiveRuns) < 15,
    `SQLite active max=${Math.max(...sqActiveRuns).toFixed(2)}ms`,
  );

  // workState='done' check:
  rawDb
    .prepare("UPDATE matter_sessions SET work_state = 'done', updated_at = ? WHERE session_id = ?")
    .run(bindBetweenTs, HOT_CHILD);
  const sqDoneRuns: number[] = [];
  for (let r = 0; r < 5; r++) {
    const t0 = performance.now();
    const res = await sqFilter({ sessionIds: [HOT_CHILD] });
    sqDoneRuns.push(performance.now() - t0);
    assert.deepEqual([...(res.suppressedFailureSessionIds ?? [])], [HOT_CHILD]);
  }
  assert.ok(
    Math.max(...sqDoneRuns) < 15,
    `SQLite done max=${Math.max(...sqDoneRuns).toFixed(2)}ms`,
  );

  // Restored after latest (-05:00) -> NOT suppressed!
  rawDb
    .prepare(
      "UPDATE matter_sessions SET work_state = 'active', updated_at = ? WHERE session_id = ?",
    )
    .run(bindAfterLatestTs, HOT_CHILD);
  assert.deepEqual(
    [...((await sqFilter({ sessionIds: [HOT_CHILD] })).suppressedFailureSessionIds ?? [])],
    [],
  );
  rawDb.close();

  // --- PGlite 10,000 rows ---
  const pgMatter = await postgres.createMatter({ title: 'PGlite Epoch TZ 10k' });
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
    [pgMatter.id, HOT_CHILD, baseMs, ROW_COUNT - 3],
  );
  await pg.query(
    `INSERT INTO public.pier_matters_delegations
       (id, matter_id, supervisor_session_id, child_session_id, goal, status, auto_rounds, max_auto_rounds, created_at, updated_at, completed_at)
     VALUES
       ('pg-h-plus8', $1, 'sup-hot', $2, 'Hist', 'completed', 0, 5, $3, $3, $3),
       ('pg-h-minus5-latest', $1, 'sup-hot', $2, 'Hist', 'cancelled', 0, 5, $4, $4, $4)`,
    [pgMatter.id, HOT_CHILD, plus8EarlierTs, minus5LatestTs],
  );
  await pg.query('ANALYZE public.pier_matters_delegations');

  const pgFilter = createMatterAttentionFilter(filterHost, postgres);
  await pg.query(
    "UPDATE public.pier_matters_sessions SET work_state = 'active', updated_at = $1 WHERE session_id = $2",
    [bindBetweenTs, HOT_CHILD],
  );
  await pgFilter({ sessionIds: [HOT_CHILD] }); // warmup
  const pgActiveRuns: number[] = [];
  for (let r = 0; r < 5; r++) {
    const t0 = performance.now();
    const res = await pgFilter({ sessionIds: [HOT_CHILD] });
    pgActiveRuns.push(performance.now() - t0);
    assert.deepEqual(
      [...(res.suppressedFailureSessionIds ?? [])],
      [HOT_CHILD],
      'PGlite epoch index must surface 2025-12-31T21:47:39-05:00 as true latest',
    );
  }
  const pgFullRes = await pgFilter({});
  assert.deepEqual([...(pgFullRes.suppressedFailureSessionIds ?? [])], [HOT_CHILD]);
  assert.ok(
    Math.max(...pgActiveRuns) < 15,
    `PGlite active max=${Math.max(...pgActiveRuns).toFixed(2)}ms`,
  );

  await pg.query(
    "UPDATE public.pier_matters_sessions SET work_state = 'done', updated_at = $1 WHERE session_id = $2",
    [bindBetweenTs, HOT_CHILD],
  );
  const pgDoneRuns: number[] = [];
  for (let r = 0; r < 5; r++) {
    const t0 = performance.now();
    const res = await pgFilter({ sessionIds: [HOT_CHILD] });
    pgDoneRuns.push(performance.now() - t0);
    assert.deepEqual([...(res.suppressedFailureSessionIds ?? [])], [HOT_CHILD]);
  }
  assert.ok(
    Math.max(...pgDoneRuns) < 15,
    `PGlite done max=${Math.max(...pgDoneRuns).toFixed(2)}ms`,
  );

  await pg.query(
    "UPDATE public.pier_matters_sessions SET work_state = 'active', updated_at = $1 WHERE session_id = $2",
    [bindAfterLatestTs, HOT_CHILD],
  );
  assert.deepEqual(
    [...((await pgFilter({ sessionIds: [HOT_CHILD] })).suppressedFailureSessionIds ?? [])],
    [],
  );

  console.log(
    `[matters-r4-10k-epoch-tz] sqlite(done max=${Math.max(...sqDoneRuns).toFixed(2)}ms, active max=${Math.max(...sqActiveRuns).toFixed(2)}ms) | pglite(done max=${Math.max(...pgDoneRuns).toFixed(2)}ms, active max=${Math.max(...pgActiveRuns).toFixed(2)}ms)`,
  );
});
