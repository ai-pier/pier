import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { Session } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext, PluginSqlExecutor } from '@ai-pier/core/plugin';
import type {
  Matter,
  MatterDelegation,
  MatterSessionBinding,
  MatterWorkspaceSnapshot,
} from '../src/model.ts';
import { MattersStore, PostgresMattersStore } from '../src/index.ts';
import { compactWorkspaceSnapshot } from '../src/workspace-snapshot-cache.ts';
import {
  computeSubtreeStats,
  isFocusVisibleSession,
  isMatterSessionAttention,
  model,
} from '../src/web/sidebar-model.ts';

const NOW_ISO = '2026-12-29T12:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);

function hoursBefore(h: number): string {
  return new Date(NOW_MS - h * 60 * 60 * 1000).toISOString();
}

function makeMatter(id: string, title = id): Matter {
  return {
    id,
    parentId: null,
    title,
    summary: '',
    status: 'active',
    policy: { defaultMaxAutoRounds: 5, autoWakeSupervisors: true },
    createdAt: hoursBefore(240),
    updatedAt: hoursBefore(240),
  };
}

function makeSession(
  id: string,
  opts: {
    state?: Session['activity']['state'];
    updatedAt?: string;
    waiting?: Session['activity']['waiting'];
    since?: string;
  } = {},
): Session {
  return {
    id,
    nativeId: id,
    agent: 'codex',
    title: id,
    cwd: '/tmp/work',
    updatedAt: opts.updatedAt ?? hoursBefore(1),
    activity: {
      state: opts.state ?? 'idle',
      ...(opts.since && { since: opts.since }),
      ...(opts.waiting && { waiting: opts.waiting }),
    },
  };
}

function makeBinding(
  sessionId: string,
  opts: {
    matterId?: string;
    role?: MatterSessionBinding['role'];
    workState?: MatterSessionBinding['workState'];
    updatedAt?: string;
  } = {},
): MatterSessionBinding {
  const updatedAt = opts.updatedAt ?? hoursBefore(1);
  return {
    sessionId,
    matterId: opts.matterId ?? 'm-1',
    role: opts.role ?? 'member',
    contextMode: 'collaborate',
    workState: opts.workState ?? 'active',
    joinedAt: hoursBefore(240),
    updatedAt,
  };
}

function makeDelegation(
  id: string,
  childSessionId: string,
  status: MatterDelegation['status'],
  opts: {
    matterId?: string;
    supervisorSessionId?: string;
    updatedAt?: string;
    completedAt?: string;
  } = {},
): MatterDelegation {
  const updatedAt = opts.updatedAt ?? hoursBefore(2);
  return {
    id,
    matterId: opts.matterId ?? 'm-1',
    supervisorSessionId: opts.supervisorSessionId ?? 's-lead',
    childSessionId,
    goal: `Goal ${id}`,
    status,
    autoRounds: 0,
    maxAutoRounds: 5,
    escalationRevision: 0,
    inputRev: 1,
    pendingCallback: false,
    createdAt: hoursBefore(10),
    updatedAt,
    ...(opts.completedAt && { completedAt: opts.completedAt }),
  };
}

test('SQLite & Postgres (PGlite) parity: cancelling delegation marks member done only when no open delegations remain and never marks coordinator done', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-cancelled-done-'));
  const pg = new PGlite();
  t.after(async () => {
    await pg.close();
    await rm(dir, { recursive: true, force: true });
  });

  const makeExecutor = (runner: Pick<PGlite, 'query'>): PluginSqlExecutor => ({
    async query<TRow extends Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
      const res = await runner.query<TRow>(sql, params ? [...params] : undefined);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
  });
  const dbCtx: PluginPostgresDatabaseContext = {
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

  const sqlite = new MattersStore(dir);
  const postgres = new PostgresMattersStore(dbCtx);
  await postgres.init();
  t.after(async () => {
    sqlite.close();
    await postgres.close();
  });

  for (const [label, store] of [
    ['sqlite', sqlite],
    ['postgres', postgres],
  ] as const) {
    const m = await store.createMatter({ title: `Cancel Parity ${label}` });
    const leadId = `lead-${label}`;
    const singleMemberId = `single-member-${label}`;
    const multiMemberId = `multi-member-${label}`;
    const coLeadId = `co-lead-${label}`;

    await store.assignSession(m.id, {
      sessionId: leadId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await store.assignSession(m.id, {
      sessionId: singleMemberId,
      role: 'member',
      contextMode: 'collaborate',
    });
    await store.assignSession(m.id, {
      sessionId: multiMemberId,
      role: 'member',
      contextMode: 'collaborate',
    });
    await store.assignSession(m.id, {
      sessionId: coLeadId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });

    // 1. Member with single delegation -> cancelling sets workState='done' and records summary digest.
    const singleDel = await store.createDelegation({
      matterId: m.id,
      supervisorSessionId: leadId,
      childSessionId: singleMemberId,
      goal: 'Single subtask',
    });
    await store.updateDelegation(singleDel.id, {
      status: 'cancelled',
      lastSummary: 'Cancelled single subtask',
    });
    const singleBinding = await store.getBinding(singleMemberId);
    assert.equal(singleBinding?.workState, 'done', `${label}: single member should become done`);
    assert.match(singleBinding?.lastDigest ?? '', /Cancelled single subtask/);

    // 2. Member with two open delegations -> cancelling first keeps 'active', cancelling second sets 'done'.
    const delA = await store.createDelegation({
      matterId: m.id,
      supervisorSessionId: leadId,
      childSessionId: multiMemberId,
      goal: 'Subtask A',
    });
    const delB = await store.createDelegation({
      matterId: m.id,
      supervisorSessionId: leadId,
      childSessionId: multiMemberId,
      goal: 'Subtask B',
    });
    await store.updateDelegation(delA.id, { status: 'cancelled' });
    assert.equal(
      (await store.getBinding(multiMemberId))?.workState,
      'active',
      `${label}: member with remaining open delegation must stay active`,
    );
    await store.updateDelegation(delB.id, { status: 'cancelled' });
    assert.equal(
      (await store.getBinding(multiMemberId))?.workState,
      'done',
      `${label}: member should become done once last open delegation is cancelled`,
    );

    // 3. Coordinator as delegation child -> cancelling NEVER marks coordinator 'done'.
    const coordDel = await store.createDelegation({
      matterId: m.id,
      supervisorSessionId: leadId,
      childSessionId: coLeadId,
      goal: 'Co-lead task',
    });
    await store.updateDelegation(coordDel.id, { status: 'cancelled' });
    assert.equal(
      (await store.getBinding(coLeadId))?.workState,
      'active',
      `${label}: coordinator must remain active after delegation cancellation`,
    );
  }
});

test('sidebar-model & compactWorkspaceSnapshot: cancelled delegations populate delegationByChild without polluting supervisor/needsHuman maps', () => {
  const matter = makeMatter('m-1', 'Alpha');
  const snapshot: MatterWorkspaceSnapshot = {
    enabled: true,
    revision: 1,
    matters: [matter],
    bindings: [
      makeBinding('s-lead', { role: 'coordinator' }),
      makeBinding('s-cancelled-legacy', { role: 'member', workState: 'active' }),
      makeBinding('s-cancelled-then-active', { role: 'member', workState: 'active' }),
      makeBinding('s-cancelled-and-completed', { role: 'member', workState: 'done' }),
    ],
    delegations: [
      makeDelegation('d-old-cancel', 's-cancelled-legacy', 'cancelled', {
        updatedAt: hoursBefore(5),
        completedAt: hoursBefore(5),
      }),
      makeDelegation('d-new-cancel', 's-cancelled-legacy', 'cancelled', {
        updatedAt: hoursBefore(2),
        completedAt: hoursBefore(2),
      }),
      makeDelegation('d-c2', 's-cancelled-then-active', 'cancelled', {
        updatedAt: hoursBefore(4),
      }),
      makeDelegation('d-a2', 's-cancelled-then-active', 'active', {
        updatedAt: hoursBefore(1),
      }),
      makeDelegation('d-c3', 's-cancelled-and-completed', 'cancelled', {
        updatedAt: hoursBefore(1),
      }),
      makeDelegation('d-done3', 's-cancelled-and-completed', 'completed', {
        updatedAt: hoursBefore(3),
      }),
    ],
    memoryCounts: {},
  };

  const fullModel = model(snapshot);
  const compactModel = model(compactWorkspaceSnapshot(snapshot));

  for (const [label, m] of [
    ['full', fullModel],
    ['compact', compactModel],
  ] as const) {
    assert.equal(m.delegationByChild.get('s-cancelled-legacy')?.id, 'd-new-cancel', label);
    assert.equal(m.delegationByChild.get('s-cancelled-legacy')?.status, 'cancelled', label);
    assert.equal(m.delegationByChild.get('s-cancelled-then-active')?.status, 'active', label);
    // Terminal completed & cancelled share the terminal tier; newer terminal timestamp (1h ago) wins over older (3h ago).
    assert.equal(m.delegationByChild.get('s-cancelled-and-completed')?.id, 'd-c3', label);
    assert.equal(m.delegationByChild.get('s-cancelled-and-completed')?.status, 'cancelled', label);

    // Cancelled delegations must not pollute supervisor lists or needs-human sets.
    const supList = m.delegationsBySupervisor.get('s-lead') ?? [];
    assert.equal(
      supList.some((d) => d.status === 'cancelled'),
      false,
      `${label}: delegationsBySupervisor must exclude cancelled`,
    );
    assert.equal(m.needsHumanSessionIds.size, 0, label);
  }
});

test('isFocusVisibleSession & computeSubtreeStats: cancelled/done failed remnants stay in history and >24h idle members auto-fold', () => {
  const emptyNeedsHuman = new Set<string>();

  // 1. Legacy cancelled member (workState still 'active') -> folds to history.
  const cancelledIdle = makeSession('s-cancel-idle', { state: 'idle', updatedAt: hoursBefore(2) });
  const cancelledBinding = makeBinding('s-cancel-idle', {
    workState: 'active',
    updatedAt: hoursBefore(5),
  });
  const cancelledDel = makeDelegation('d-cancel', 's-cancel-idle', 'cancelled', {
    updatedAt: hoursBefore(2),
    completedAt: hoursBefore(2),
  });
  assert.equal(
    isFocusVisibleSession(
      cancelledIdle,
      cancelledBinding,
      cancelledDel,
      emptyNeedsHuman,
      undefined,
      NOW_MS,
    ),
    false,
  );

  // 2. Settled (cancelled / done) member with recent native 'failed' state -> NOT pinned to main list, NOT counted as needsHuman.
  const failedCancelledSession = makeSession('s-cancel-failed', {
    state: 'failed',
    updatedAt: hoursBefore(1),
    since: hoursBefore(1),
  });
  const failedDoneSession = makeSession('s-done-failed', {
    state: 'failed',
    updatedAt: hoursBefore(1),
    since: hoursBefore(1),
  });
  const failedActiveSession = makeSession('s-active-failed', {
    state: 'failed',
    updatedAt: hoursBefore(1),
    since: hoursBefore(1),
  });
  const cancelledFailedDel = makeDelegation('d-cf', 's-cancel-failed', 'cancelled', {
    updatedAt: hoursBefore(1),
    completedAt: hoursBefore(1),
  });
  const cancelledFailedBinding = makeBinding('s-cancel-failed', {
    workState: 'active',
    updatedAt: hoursBefore(3),
  });
  const doneFailedBinding = makeBinding('s-done-failed', {
    workState: 'done',
    updatedAt: hoursBefore(1),
  });
  const activeFailedBinding = makeBinding('s-active-failed', {
    workState: 'active',
    updatedAt: hoursBefore(1),
  });

  assert.equal(
    isFocusVisibleSession(
      failedCancelledSession,
      cancelledFailedBinding,
      cancelledFailedDel,
      emptyNeedsHuman,
      undefined,
      NOW_MS,
    ),
    false,
  );
  assert.equal(
    isMatterSessionAttention(
      failedCancelledSession,
      cancelledFailedBinding,
      cancelledFailedDel,
      emptyNeedsHuman,
      undefined,
      NOW_MS,
    ),
    false,
  );
  assert.equal(
    isFocusVisibleSession(
      failedDoneSession,
      doneFailedBinding,
      undefined,
      emptyNeedsHuman,
      undefined,
      NOW_MS,
    ),
    false,
  );
  assert.equal(
    isMatterSessionAttention(
      failedDoneSession,
      doneFailedBinding,
      undefined,
      emptyNeedsHuman,
      undefined,
      NOW_MS,
    ),
    false,
  );
  // Active (unsettled) member with failed state MUST stay visible and raise attention.
  assert.equal(
    isFocusVisibleSession(
      failedActiveSession,
      activeFailedBinding,
      undefined,
      emptyNeedsHuman,
      undefined,
      NOW_MS,
    ),
    true,
  );
  assert.equal(
    isMatterSessionAttention(
      failedActiveSession,
      activeFailedBinding,
      undefined,
      emptyNeedsHuman,
      undefined,
      NOW_MS,
    ),
    true,
  );

  // 3. Settled member that is actually running / waiting-approval / waiting[] / needs-human stays visible.
  const waitingApprovalDone = makeSession('s-done-approval', {
    state: 'waiting-approval',
    updatedAt: hoursBefore(48),
  });
  const waitingListDone = makeSession('s-done-waiting', {
    state: 'idle',
    updatedAt: hoursBefore(48),
    waiting: [{ id: 'w1', kind: 'subagent', label: 'Waiting' }],
  });
  const needsHumanDone = makeSession('s-done-nh', { state: 'idle', updatedAt: hoursBefore(48) });
  assert.equal(
    isFocusVisibleSession(
      waitingApprovalDone,
      makeBinding('s-done-approval', { workState: 'done', updatedAt: hoursBefore(48) }),
      undefined,
      emptyNeedsHuman,
      undefined,
      NOW_MS,
    ),
    true,
  );
  assert.equal(
    isFocusVisibleSession(
      waitingListDone,
      makeBinding('s-done-waiting', { workState: 'done', updatedAt: hoursBefore(48) }),
      undefined,
      emptyNeedsHuman,
      undefined,
      NOW_MS,
    ),
    true,
  );
  assert.equal(
    isFocusVisibleSession(
      needsHumanDone,
      makeBinding('s-done-nh', { workState: 'done', updatedAt: hoursBefore(48) }),
      undefined,
      new Set(['s-done-nh']),
      undefined,
      NOW_MS,
    ),
    true,
  );

  // 4. >24h idle ordinary member auto-folds; <24h stays; recently restored (binding.updatedAt=now, s.updatedAt=72h ago) stays.
  const staleIdle = makeSession('s-stale', { state: 'idle', updatedAt: hoursBefore(30) });
  const staleUnknown = makeSession('s-stale-unk', { state: 'unknown', updatedAt: hoursBefore(25) });
  const freshIdle = makeSession('s-fresh', { state: 'idle', updatedAt: hoursBefore(23) });
  const restoredOld = makeSession('s-restored', { state: 'idle', updatedAt: hoursBefore(72) });
  const staleLead = makeSession('s-lead-old', { state: 'idle', updatedAt: hoursBefore(240) });
  const staleRunning = makeSession('s-stale-run', { state: 'running', updatedAt: hoursBefore(72) });
  const staleDelegated = makeSession('s-stale-del', { state: 'idle', updatedAt: hoursBefore(72) });

  assert.equal(
    isFocusVisibleSession(
      staleIdle,
      makeBinding('s-stale', { updatedAt: hoursBefore(30) }),
      undefined,
      emptyNeedsHuman,
      undefined,
      NOW_MS,
    ),
    false,
  );
  assert.equal(
    isFocusVisibleSession(
      staleUnknown,
      makeBinding('s-stale-unk', { updatedAt: hoursBefore(25) }),
      undefined,
      emptyNeedsHuman,
      undefined,
      NOW_MS,
    ),
    false,
  );
  assert.equal(
    isFocusVisibleSession(
      freshIdle,
      makeBinding('s-fresh', { updatedAt: hoursBefore(48) }),
      undefined,
      emptyNeedsHuman,
      undefined,
      NOW_MS,
    ),
    true,
  );
  assert.equal(
    isFocusVisibleSession(
      restoredOld,
      makeBinding('s-restored', { workState: 'active', updatedAt: hoursBefore(0.1) }),
      undefined,
      emptyNeedsHuman,
      undefined,
      NOW_MS,
    ),
    true,
  );
  // Restored after a cancelled delegation stays visible too.
  assert.equal(
    isFocusVisibleSession(
      restoredOld,
      makeBinding('s-restored', { workState: 'active', updatedAt: hoursBefore(0.1) }),
      makeDelegation('d-old-cancel', 's-restored', 'cancelled', {
        updatedAt: hoursBefore(5),
        completedAt: hoursBefore(5),
      }),
      emptyNeedsHuman,
      undefined,
      NOW_MS,
    ),
    true,
  );
  // Unarchived coordinator idle for 10 days NEVER folds.
  assert.equal(
    isFocusVisibleSession(
      staleLead,
      makeBinding('s-lead-old', { role: 'coordinator', updatedAt: hoursBefore(240) }),
      undefined,
      emptyNeedsHuman,
      undefined,
      NOW_MS,
    ),
    true,
  );
  // Running or live-delegated member idle >24h NEVER folds.
  assert.equal(
    isFocusVisibleSession(
      staleRunning,
      makeBinding('s-stale-run', { updatedAt: hoursBefore(72) }),
      undefined,
      emptyNeedsHuman,
      undefined,
      NOW_MS,
    ),
    true,
  );
  assert.equal(
    isFocusVisibleSession(
      staleDelegated,
      makeBinding('s-stale-del', { updatedAt: hoursBefore(72) }),
      makeDelegation('d-live', 's-stale-del', 'active', { updatedAt: hoursBefore(72) }),
      emptyNeedsHuman,
      undefined,
      NOW_MS,
    ),
    true,
  );

  // 5. computeSubtreeStats must exclude settled failed sessions from needsHuman and exclude >24h idle members from active.
  const snap: MatterWorkspaceSnapshot = {
    enabled: true,
    revision: 1,
    matters: [makeMatter('m-1', 'Alpha')],
    bindings: [
      makeBinding('s-lead-old', { role: 'coordinator', updatedAt: hoursBefore(240) }),
      cancelledFailedBinding,
      doneFailedBinding,
      makeBinding('s-stale', { updatedAt: hoursBefore(30) }),
    ],
    delegations: [cancelledFailedDel],
    memoryCounts: {},
  };
  const m = model(snap);
  const sessionMap = new Map<string, Session>([
    [staleLead.id, staleLead],
    [failedCancelledSession.id, failedCancelledSession],
    [failedDoneSession.id, failedDoneSession],
    [staleIdle.id, staleIdle],
  ]);
  const stats = computeSubtreeStats(m, 'm-1', sessionMap, undefined, '', new Set(), NOW_MS);
  assert.equal(stats.sessions, 4);
  assert.equal(stats.active, 1, 'only the unarchived coordinator should count as focus-visible');
  assert.equal(stats.needsHuman, 0, 'settled failed sessions must not inflate matter alert badge');
});
