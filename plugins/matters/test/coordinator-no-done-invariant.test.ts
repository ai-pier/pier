import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { Session } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext, PluginSqlExecutor } from '@ai-pier/core/plugin';
import type { MattersClient } from '../src/client.ts';
import type { MatterDelegation, MatterSessionBinding } from '../src/model.ts';
import { MattersStore } from '../src/store.ts';
import { PostgresMattersStore } from '../src/store-postgres.ts';
import {
  formatMemberWorkStateBadge,
  getMemberNoteWorkStateOptions,
  normalizeMemberWorkState,
} from '../src/web/member-work-state.ts';
import { createSessionActions } from '../src/web/session-actions.ts';
import type { MatterModel } from '../src/web/sidebar-model.ts';

function createPGliteContext(pg: PGlite): PluginPostgresDatabaseContext {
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

test('coordinator invariant: promoting member/done via assignSession, assignSessionIfEligible, and createDelegation resets workState to active in SQLite & Postgres', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-coord-inv-'));
  const pg = new PGlite();
  t.after(async () => {
    await pg.close();
    await rm(dir, { recursive: true, force: true });
  });

  const sqlite = new MattersStore(dir);
  const postgres = new PostgresMattersStore(createPGliteContext(pg));
  await postgres.init();
  t.after(async () => {
    sqlite.close();
    await postgres.close();
  });

  for (const [label, store] of [
    ['sqlite', sqlite],
    ['postgres', postgres],
  ] as const) {
    const m1 = await store.createMatter({ title: `Matter 1 (${label})` });
    const m2 = await store.createMatter({ title: `Matter 2 (${label})` });

    // 1. Same-matter promotion: member/done -> coordinator => active
    const sSame = `same-${label}`;
    await store.assignSession(m1.id, { sessionId: sSame, role: 'member', contextMode: 'organize' });
    await store.updateSessionIndex(sSame, { workState: 'done' });
    const promotedSame = await store.assignSession(m1.id, {
      sessionId: sSame,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    assert.equal(promotedSame.role, 'coordinator');
    assert.equal(promotedSame.workState, 'active');

    // 2. Cross-matter assignment as coordinator: member/done -> coordinator => active
    const sCross = `cross-${label}`;
    await store.assignSession(m1.id, { sessionId: sCross, role: 'member' });
    await store.updateSessionIndex(sCross, { workState: 'done' });
    const promotedCross = await store.assignSession(m2.id, {
      sessionId: sCross,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    assert.equal(promotedCross.matterId, m2.id);
    assert.equal(promotedCross.role, 'coordinator');
    assert.equal(promotedCross.workState, 'active');

    // 3. assignSessionIfEligible reassign to coordinator: member/done -> coordinator => active
    const sEligible = `eligible-${label}`;
    await store.assignSession(m1.id, { sessionId: sEligible, role: 'member' });
    await store.updateSessionIndex(sEligible, { workState: 'done' });
    const eligibleRes = await store.assignSessionIfEligible(m2.id, {
      sessionId: sEligible,
      role: 'coordinator',
      contextMode: 'collaborate',
      reassign: true,
      expectedPreviousMatterId: m1.id,
    });
    assert.equal(eligibleRes.status, 'assigned');
    assert.equal(eligibleRes.binding?.role, 'coordinator');
    assert.equal(eligibleRes.binding?.workState, 'active');

    // 4. createDelegation promoting a member/done supervisor -> coordinator => active
    const sSup = `sup-${label}`;
    await store.assignSession(m1.id, { sessionId: sSup, role: 'member' });
    await store.updateSessionIndex(sSup, { workState: 'done' });
    await store.createDelegation({
      matterId: m1.id,
      supervisorSessionId: sSup,
      childSessionId: `child-${label}`,
      goal: 'Verify supervisor auto-promotion clears done state',
    });
    const supBinding = await store.getBinding(sSup);
    assert.equal(supBinding?.role, 'coordinator');
    assert.equal(supBinding?.workState, 'active');

    // 5. Explicit archived state is preserved when reassigning role
    const sArchived = `archived-${label}`;
    await store.assignSession(m1.id, { sessionId: sArchived, role: 'member' });
    await store.updateSessionIndex(sArchived, { workState: 'archived' });
    const promotedArchived = await store.assignSession(m1.id, {
      sessionId: sArchived,
      role: 'coordinator',
    });
    assert.equal(promotedArchived.role, 'coordinator');
    assert.equal(promotedArchived.workState, 'archived');

    // 6. Explicit updateSessionIndex({ workState: 'done' }) on coordinator rejects 409
    await assert.rejects(async () => await store.updateSessionIndex(sSame, { workState: 'done' }), {
      code: 'coordinator_cannot_mark_done',
      status: 409,
    });
  }
});

test('coordinator invariant: startup migration and metadata updates self-heal legacy (coordinator, done) rows in SQLite & Postgres', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-coord-heal-'));
  const pg = new PGlite();
  t.after(async () => {
    await pg.close();
    await rm(dir, { recursive: true, force: true });
  });

  // --- SQLite startup self-heal ---
  const sqlite1 = new MattersStore(dir);
  const mSq = sqlite1.createMatter({ title: 'SQLite Heal' });
  sqlite1.assignSession(mSq.id, { sessionId: 'sq-coord-dirty', role: 'coordinator' });
  sqlite1.assignSession(mSq.id, { sessionId: 'sq-coord-archived', role: 'coordinator' });
  sqlite1.updateSessionIndex('sq-coord-archived', { workState: 'archived' });
  sqlite1.assignSession(mSq.id, { sessionId: 'sq-member-done', role: 'member' });
  sqlite1.updateSessionIndex('sq-member-done', { workState: 'done' });
  sqlite1.close();

  const rawSq = new DatabaseSync(join(dir, 'matters.sqlite'));
  rawSq
    .prepare("UPDATE matter_sessions SET work_state = 'done' WHERE session_id = ?")
    .run('sq-coord-dirty');
  rawSq.close();

  const sqlite2 = new MattersStore(dir);
  t.after(() => sqlite2.close());
  assert.equal(sqlite2.getBinding('sq-coord-dirty')?.workState, 'active');
  assert.equal(sqlite2.getBinding('sq-coord-archived')?.workState, 'archived');
  assert.equal(sqlite2.getBinding('sq-member-done')?.workState, 'done');

  // --- Postgres startup self-heal + updateSessionIndex self-heal ---
  const dbCtx = createPGliteContext(pg);
  const pgStore1 = new PostgresMattersStore(dbCtx);
  await pgStore1.init();
  const mPg = await pgStore1.createMatter({ title: 'PG Heal' });
  await pgStore1.assignSession(mPg.id, { sessionId: 'pg-coord-dirty', role: 'coordinator' });
  await pgStore1.assignSession(mPg.id, { sessionId: 'pg-coord-archived', role: 'coordinator' });
  await pgStore1.updateSessionIndex('pg-coord-archived', { workState: 'archived' });
  await pgStore1.assignSession(mPg.id, { sessionId: 'pg-member-done', role: 'member' });
  await pgStore1.updateSessionIndex('pg-member-done', { workState: 'done' });
  await pgStore1.close();

  await pg.query(
    `UPDATE "public"."pier_matters_sessions" SET work_state = 'done' WHERE session_id = $1`,
    ['pg-coord-dirty'],
  );

  const pgStore2 = new PostgresMattersStore(dbCtx);
  await pgStore2.init();
  t.after(async () => await pgStore2.close());
  assert.equal((await pgStore2.getBinding('pg-coord-dirty'))?.workState, 'active');
  assert.equal((await pgStore2.getBinding('pg-coord-archived'))?.workState, 'archived');
  assert.equal((await pgStore2.getBinding('pg-member-done'))?.workState, 'done');

  // Inject dirty state again without restart: metadata-only updateSessionIndex self-heals to active.
  await pg.query(
    `UPDATE "public"."pier_matters_sessions" SET work_state = 'done' WHERE session_id = $1`,
    ['pg-coord-dirty'],
  );
  const healedOnNote = await pgStore2.updateSessionIndex('pg-coord-dirty', {
    summary: 'Healed on note',
    indexedSessionUpdatedAt: '2026-12-25T10:00:00.000Z',
  });
  assert.equal(healedOnNote.workState, 'active');
});

test('coordinator UI guard: MemberNote options, badges, and sidebar session menu never offer done for coordinators', () => {
  // 1. MemberNote select options
  const coordOptions = getMemberNoteWorkStateOptions('coordinator');
  assert.deepEqual(
    coordOptions.map((o) => o.value),
    ['active', 'archived'],
  );
  assert.equal(
    coordOptions.some((o) => o.value === 'done' || o.label === '已完成'),
    false,
  );

  const memberOptions = getMemberNoteWorkStateOptions('member');
  assert.deepEqual(
    memberOptions.map((o) => o.value),
    ['active', 'done', 'archived'],
  );

  // 2. WorkState normalization & badges
  assert.equal(normalizeMemberWorkState('coordinator', 'done'), 'active');
  assert.equal(normalizeMemberWorkState('coordinator', 'archived'), 'archived');
  assert.equal(normalizeMemberWorkState('member', 'done'), 'done');

  assert.equal(formatMemberWorkStateBadge('coordinator', 'done'), null);
  assert.equal(formatMemberWorkStateBadge('coordinator', 'archived'), '已归档');
  assert.equal(formatMemberWorkStateBadge('member', 'done'), '已完成');
  assert.equal(formatMemberWorkStateBadge('member', 'active'), null);

  // 3. Sidebar session context menu omits 'mark-done' for coordinators, keeps it for members
  const actions = createSessionActions({
    client: {} as MattersClient,
    getWorkspace: () => undefined,
    refreshWorkspaceNow: async () => {},
    showActionError: () => {},
    clearActionError: () => {},
    isQuickPromoting: () => false,
    quickPromote: async () => {},
    openPromoteModal: () => {},
  });

  const makeSession = (id: string): Session =>
    ({
      id,
      nativeId: id,
      source: 'codex',
      deviceId: 'local',
      title: id,
      cwd: '/tmp',
      updatedAt: '2026-12-25T10:00:00.000Z',
      status: 'idle',
      capabilities: { read: true, send: true, fork: false, create: false },
    }) as unknown as Session;

  const makeBinding = (
    sessionId: string,
    role: 'coordinator' | 'member',
  ): MatterSessionBinding => ({
    sessionId,
    matterId: 'matter-1',
    role,
    contextMode: 'collaborate',
    workState: 'active',
    joinedAt: '2026-12-25T10:00:00.000Z',
    updatedAt: '2026-12-25T10:00:00.000Z',
  });

  const coordBinding = makeBinding('coord-1', 'coordinator');
  const memberBinding = makeBinding('member-1', 'member');

  for (const delegationStatus of [undefined, 'reviewing', 'active', 'paused-by-human'] as const) {
    const delegationByChild = new Map<string, MatterDelegation>();
    if (delegationStatus) {
      const makeDel = (childId: string): MatterDelegation => ({
        id: `del-${childId}`,
        matterId: 'matter-1',
        supervisorSessionId: 'coord-1',
        childSessionId: childId,
        goal: 'Test',
        status: delegationStatus,
        autoRounds: 0,
        maxAutoRounds: 5,
        pendingCallback: false,
        escalationRevision: 0,
        inputRev: 1,
        createdAt: '2026-12-25T10:00:00.000Z',
        updatedAt: '2026-12-25T10:00:00.000Z',
      });
      delegationByChild.set('coord-1', makeDel('coord-1'));
      delegationByChild.set('member-1', makeDel('member-1'));
    }
    const model = {
      activeMatters: [],
      childrenByParent: new Map(),
      bindingBySession: new Map([
        ['coord-1', coordBinding],
        ['member-1', memberBinding],
      ]),
      bindingsByMatter: new Map([['matter-1', [coordBinding, memberBinding]]]),
      delegationByChild,
    } as unknown as MatterModel;

    const coordMenu = actions.buildSessionMenuItems(model, makeSession('coord-1'), { isEn: false });
    assert.equal(
      coordMenu.some((item) => item.id === 'mark-done'),
      false,
      `coordinator menu should not include mark-done when delegation=${String(delegationStatus)}`,
    );
    assert.equal(
      coordMenu.some((item) => item.id === 'archive'),
      true,
    );

    const memberMenu = actions.buildSessionMenuItems(model, makeSession('member-1'), {
      isEn: false,
    });
    assert.equal(
      memberMenu.some((item) => item.id === 'mark-done'),
      true,
      `member menu should include mark-done when delegation=${String(delegationStatus)}`,
    );
  }
});
