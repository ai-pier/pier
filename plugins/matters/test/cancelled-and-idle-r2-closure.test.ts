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
import {
  isExplicitlySettledMember,
  parseValidMatterTimestampMs,
} from '../src/delegation-precedence.ts';
import { MattersStore, PostgresMattersStore } from '../src/index.ts';
import type {
  Matter,
  MatterDelegation,
  MatterSessionBinding,
  MatterWorkspaceSnapshot,
} from '../src/model.ts';
import { compactWorkspaceSnapshot } from '../src/workspace-snapshot-cache.ts';
import {
  computeSubtreeStats,
  getDelegationForBinding,
  isFocusVisibleSession,
  model,
} from '../src/web/sidebar-model.ts';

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

function makeMatter(id: string, title = id): Matter {
  return {
    id,
    parentId: null,
    title,
    summary: '',
    status: 'active',
    policy: { defaultMaxAutoRounds: 5, autoWakeSupervisors: true },
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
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

function makeBinding(
  sessionId: string,
  matterId: string,
  updatedAt: string,
  workState: MatterSessionBinding['workState'] = 'active',
): MatterSessionBinding {
  return {
    sessionId,
    matterId,
    role: 'member',
    contextMode: 'collaborate',
    workState,
    joinedAt: '2026-12-20T00:00:00.000Z',
    updatedAt,
  };
}

function makeDelegation(
  id: string,
  matterId: string,
  supervisorSessionId: string,
  childSessionId: string,
  status: MatterDelegation['status'],
  at: string,
): MatterDelegation {
  return {
    id,
    matterId,
    supervisorSessionId,
    childSessionId,
    goal: `Goal ${id}`,
    status,
    autoRounds: 0,
    maxAutoRounds: 5,
    escalationRevision: 0,
    inputRev: 1,
    pendingCallback: false,
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: at,
    ...(status === 'completed' || status === 'cancelled' ? { completedAt: at } : {}),
  };
}

test('R2 P1-1: matter-scoped delegation resolution prevents another matter newer delegation from masking current matter terminal state (full & compact parity)', () => {
  const nowMs = Date.parse('2026-12-29T12:30:00.000Z');
  // Session `s-cross` currently lives in Matter B with a cancelled delegation at 11:00 and
  // legacy workState='active', while Matter A has a NEWER delegation at 11:30 under the SAME supervisor!
  const bindingB = makeBinding('s-cross', 'm-B', '2026-12-29T10:00:00.000Z', 'active');
  const delB = makeDelegation(
    'del-B-cancel',
    'm-B',
    's-sup',
    's-cross',
    'cancelled',
    '2026-12-29T11:00:00.000Z',
  );
  const delANewer = makeDelegation(
    'del-A-newer',
    'm-A',
    's-sup',
    's-cross',
    'completed',
    '2026-12-29T11:30:00.000Z',
  );
  const snap: MatterWorkspaceSnapshot = {
    enabled: true,
    revision: 1,
    matters: [makeMatter('m-A', 'Matter A'), makeMatter('m-B', 'Matter B')],
    bindings: [bindingB],
    delegations: [delB, delANewer],
    memoryCounts: {},
  };
  const failedSession = makeSession('s-cross', 'failed', '2026-12-29T12:00:00.000Z');
  const sessionMap = new Map<string, Session>([[failedSession.id, failedSession]]);

  for (const [label, currentSnap] of [
    ['full', snap],
    ['compact', compactWorkspaceSnapshot(snap)],
  ] as const) {
    const m = model(currentSnap);
    const resolvedForB = getDelegationForBinding(m, bindingB);
    assert.equal(resolvedForB?.id, 'del-B-cancel', `${label}: must resolve Matter B delegation`);
    assert.equal(resolvedForB?.matterId, 'm-B', label);
    assert.equal(isExplicitlySettledMember(bindingB, resolvedForB), true, label);
    assert.equal(
      isFocusVisibleSession(failedSession, bindingB, resolvedForB, new Set(), undefined, nowMs),
      false,
      label,
    );
    const statsB = computeSubtreeStats(m, 'm-B', sessionMap, undefined, '', new Set(), nowMs);
    assert.equal(statsB.active, 0, `${label}: Matter B active must be 0`);
    assert.equal(statsB.needsHuman, 0, `${label}: Matter B needsHuman must be 0`);
  }
});

test('R2 P1-2: parseValidMatterTimestampMs rejects calendar overflows like 2026-02-30 and prevents false restoration', () => {
  // Invalid calendar overflows must return NaN.
  assert.ok(Number.isNaN(parseValidMatterTimestampMs('2026-02-30T00:00:00Z')));
  assert.ok(Number.isNaN(parseValidMatterTimestampMs('2026-04-31T00:00:00+08:00')));
  assert.ok(Number.isNaN(parseValidMatterTimestampMs('2025-02-29T00:00:00Z')));
  assert.ok(Number.isNaN(parseValidMatterTimestampMs('2026-02-30')));
  assert.ok(Number.isNaN(parseValidMatterTimestampMs('2026-13-01T00:00:00Z')));
  assert.ok(Number.isNaN(parseValidMatterTimestampMs('2026-02-28T25:00:00Z')));
  assert.ok(Number.isNaN(parseValidMatterTimestampMs('2026-02-28T10:00:00+25:00')));

  // Valid leap day, 0–99 year range, & timezone offsets parse accurately.
  assert.equal(parseValidMatterTimestampMs('2024-02-29T00:00:00Z'), Date.UTC(2024, 1, 29, 0, 0, 0));
  assert.equal(
    parseValidMatterTimestampMs('0099-01-01T00:00:00Z'),
    Date.parse('0099-01-01T00:00:00Z'),
  );
  assert.ok(Number.isNaN(parseValidMatterTimestampMs('0099-02-29T00:00:00Z')));
  assert.equal(
    parseValidMatterTimestampMs('2026-12-29T18:00:00+08:00'),
    Date.UTC(2026, 11, 29, 10, 0, 0),
  );
  assert.equal(
    parseValidMatterTimestampMs('2026-12-29T05:00:00-05:00'),
    Date.UTC(2026, 11, 29, 10, 0, 0),
  );

  // Business invariant: a member cancelled on Feb 28 with overflowed binding.updatedAt='2026-02-30T00:00:00Z'
  // must stay settled and NOT be falsely restored to active.
  const delFeb28 = makeDelegation(
    'del-feb28',
    'm-1',
    's-lead',
    's-overflow',
    'cancelled',
    '2026-02-28T12:00:00.000Z',
  );
  for (const overflowTs of ['2026-02-30T00:00:00Z', '2025-02-29T00:00:00Z']) {
    const binding = makeBinding('s-overflow', 'm-1', overflowTs, 'active');
    assert.equal(isExplicitlySettledMember(binding, delFeb28), true, overflowTs);
    assert.equal(
      isFocusVisibleSession(
        makeSession('s-overflow', 'failed', '2026-02-28T13:00:00.000Z'),
        binding,
        delFeb28,
        new Set(),
        undefined,
        Date.parse('2026-02-28T14:00:00.000Z'),
      ),
      false,
      overflowTs,
    );
  }
});

test('R2 P2: createMatterAttentionFilter runs in O(k) (< 15ms on 10,000 SQLite history rows) and enforces tenant & matter isolation across SQLite and PGlite', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-r2-filter-perf-'));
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

  // Seed 10,000 historical bindings & 10,000 historical delegations in SQLite.
  const bulkMatter = sqlite.createMatter({ title: 'Bulk History Matter', ownerId: 'alice' });
  const otherTenantMatter = sqlite.createMatter({ title: 'Bob Private Matter', ownerId: 'bob' });
  const rawDb = new DatabaseSync(join(dir, 'matters.sqlite'));
  const nowIso = '2026-12-29T10:00:00.000Z';
  rawDb.exec('BEGIN IMMEDIATE');
  const insSession = rawDb.prepare(
    `INSERT INTO matter_sessions(session_id, matter_id, role, context_mode, work_state, focused, joined_at, updated_at)
     VALUES(?, ?, 'member', 'collaborate', 'done', 1, ?, ?)`,
  );
  const insDel = rawDb.prepare(
    `INSERT INTO matter_delegations(id, matter_id, supervisor_session_id, child_session_id, goal, status, auto_rounds, max_auto_rounds, created_at, updated_at, completed_at)
     VALUES(?, ?, 'sup-bulk', ?, 'Historical task', 'completed', 0, 5, ?, ?, ?)`,
  );
  for (let i = 0; i < 10_000; i++) {
    const sid = `hist-s-${i}`;
    insSession.run(sid, bulkMatter.id, nowIso, nowIso);
    insDel.run(`hist-d-${i}`, bulkMatter.id, sid, nowIso, nowIso, nowIso);
  }
  rawDb.exec('COMMIT');
  rawDb.close();

  // Add one Bob settled member to verify tenant authorization on targeted path.
  sqlite.assignSession(otherTenantMatter.id, { sessionId: 'bob-settled', role: 'member' });
  sqlite.updateSessionIndex('bob-settled', { workState: 'done' });

  const filterHost = {
    authorizeResource: async () => true,
  };
  const sqliteFilter = createMatterAttentionFilter(filterHost, sqlite);

  // Empty candidate list short-circuits immediately.
  const emptyRes = await sqliteFilter({ sessionIds: [] });
  assert.equal([...(emptyRes.suppressedFailureSessionIds ?? [])].length, 0);

  // Querying 1 unrelated failed session ID over 10,000 rows must stay strictly under 15ms.
  // Warm up once, then measure 5 runs and assert max < 15ms.
  await sqliteFilter({ sessionIds: ['unrelated-warmup'] });
  const timingsMs: number[] = [];
  for (let run = 0; run < 5; run++) {
    const t0 = performance.now();
    const res = await sqliteFilter({ sessionIds: [`unrelated-failed-${run}`] });
    timingsMs.push(performance.now() - t0);
    assert.equal([...(res.suppressedFailureSessionIds ?? [])].length, 0);
  }
  const maxMs = Math.max(...timingsMs);
  assert.ok(
    maxMs < 15,
    `Expected targeted O(k) filter over 10k rows to take < 15ms, got max=${maxMs.toFixed(2)}ms (${timingsMs.map((v) => v.toFixed(2)).join(', ')})`,
  );
  console.log(
    `[matters-r2-bench] 10k-row targeted attention filter: max=${maxMs.toFixed(2)}ms, runs=[${timingsMs.map((v) => v.toFixed(2)).join(', ')}]ms`,
  );

  // Verify tenant isolation: Alice cannot suppress Bob's private matter session.
  const aliceFilterRes = await sqliteFilter({
    principal: { id: 'alice', role: 'user' },
    sessionIds: ['hist-s-42', 'bob-settled'],
  });
  const aliceSuppressed = new Set(aliceFilterRes.suppressedFailureSessionIds ?? []);
  assert.equal(aliceSuppressed.has('hist-s-42'), true);
  assert.equal(aliceSuppressed.has('bob-settled'), false);

  // Verify PGlite parity for loadSettlementInputsForSessions + filter.
  const pgMatterA = await postgres.createMatter({ title: 'PG Matter A', ownerId: 'alice' });
  const pgMatterB = await postgres.createMatter({ title: 'PG Matter B', ownerId: 'alice' });
  await postgres.assignSession(pgMatterA.id, { sessionId: 'pg-lead', role: 'coordinator' });
  await postgres.assignSession(pgMatterA.id, { sessionId: 'pg-cross', role: 'member' });
  const pgDelA = await postgres.createDelegation({
    matterId: pgMatterA.id,
    supervisorSessionId: 'pg-lead',
    childSessionId: 'pg-cross',
    goal: 'Old PG A task',
  });
  await postgres.assignSession(pgMatterB.id, { sessionId: 'pg-cross', role: 'member' });
  const pgDelB = await postgres.createDelegation({
    matterId: pgMatterB.id,
    supervisorSessionId: 'pg-lead',
    childSessionId: 'pg-cross',
    goal: 'PG B cancelled task',
  });
  await postgres.updateDelegation(pgDelB.id, { status: 'cancelled' });
  // Cancel old A later (newer timestamp) — B must still be recognized as settled.
  await postgres.updateDelegation(pgDelA.id, { status: 'completed' });

  const pgFilter = createMatterAttentionFilter(filterHost, postgres);
  const pgRes = await pgFilter({ sessionIds: ['pg-cross', 'pg-unrelated'] });
  assert.deepEqual([...(pgRes.suppressedFailureSessionIds ?? [])], ['pg-cross']);
  assert.deepEqual(
    [...((await pgFilter({ sessionIds: [] })).suppressedFailureSessionIds ?? [])],
    [],
  );
});
