import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import {
  isEffectiveAttentionSession,
  PierError,
  type Adapter,
  type NativeSession,
  type Session,
} from '@ai-pier/core';
import type { PluginPostgresDatabaseContext, PluginSqlExecutor } from '@ai-pier/core/plugin';
import { PierService } from '@ai-pier/core/service';
import { PierClient } from '@ai-pier/sdk';
import { SendJournal } from '../../../apps/daemon/src/journal.ts';
import { buildServer } from '../../../apps/daemon/src/server.ts';
import {
  createMattersPlugin,
  MattersClient,
  MattersStore,
  PostgresMattersStore,
} from '../src/index.ts';
import {
  compareDelegationPrecedence,
  isExplicitlySettledMember,
  pickPreferredDelegation,
} from '../src/delegation-precedence.ts';
import type {
  Matter,
  MatterDelegation,
  MatterSessionBinding,
  MatterWorkspaceSnapshot,
} from '../src/model.ts';
import { compactWorkspaceSnapshot } from '../src/workspace-snapshot-cache.ts';
import { computeSubtreeStats, isFocusVisibleSession, model } from '../src/web/sidebar-model.ts';
import { computeNextIdleFoldDelayMs } from '../src/web/useIdleFoldClock.ts';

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

function makeSession(
  id: string,
  opts: { state?: Session['activity']['state']; updatedAt?: string; since?: string } = {},
): Session {
  return {
    id,
    nativeId: id,
    agent: 'codex',
    title: id,
    cwd: '/tmp/work',
    updatedAt: opts.updatedAt ?? '2026-12-29T12:00:00.000Z',
    activity: {
      state: opts.state ?? 'idle',
      ...(opts.since && { since: opts.since }),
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
  return {
    sessionId,
    matterId: opts.matterId ?? 'm-1',
    role: opts.role ?? 'member',
    contextMode: 'collaborate',
    workState: opts.workState ?? 'active',
    joinedAt: '2026-12-20T00:00:00.000Z',
    updatedAt: opts.updatedAt ?? '2026-12-29T10:00:00.000Z',
  };
}

function makeDelegation(
  id: string,
  childSessionId: string,
  status: MatterDelegation['status'],
  opts: {
    matterId?: string;
    supervisorSessionId?: string;
    createdAt?: string;
    updatedAt?: string;
    completedAt?: string;
    worktreeManaged?: boolean;
  } = {},
): MatterDelegation {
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
    createdAt: opts.createdAt ?? '2026-12-29T08:00:00.000Z',
    updatedAt: opts.updatedAt ?? '2026-12-29T10:00:00.000Z',
    ...(opts.completedAt !== undefined && { completedAt: opts.completedAt }),
    ...(opts.worktreeManaged && { worktreeManaged: true }),
  };
}

test('P1-1 & P1-2 SQLite + Postgres (PGlite): matter-scoped atomic settlement on rebind, preserveFocus multi-binding, supervisor unassign batch cancel, and existing lastSummary persistence', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-r1-tx-settlement-'));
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

  for (const [label, store] of [
    ['sqlite', sqlite],
    ['postgres', postgres],
  ] as const) {
    const mA = await store.createMatter({ title: `Matter A ${label}` });
    const mB = await store.createMatter({ title: `Matter B ${label}` });

    // Case 1 (P1-1a): Member moves A -> B, then old delegation in A is cancelled -> B stays active & digest untouched!
    const leadA = `leadA-${label}`;
    const movedChild = `moved-${label}`;
    await store.assignSession(mA.id, { sessionId: leadA, role: 'coordinator' });
    await store.assignSession(mA.id, { sessionId: movedChild, role: 'member' });
    const delA = await store.createDelegation({
      matterId: mA.id,
      supervisorSessionId: leadA,
      childSessionId: movedChild,
      goal: 'Old A task',
    });
    // Move member from A to B while leaving delA open (e.g. legacy/external cancel ordering).
    await store.assignSession(mB.id, {
      sessionId: movedChild,
      role: 'member',
      contextMode: 'collaborate',
    });
    await store.updateSessionIndex(movedChild, { summary: 'Fresh work in B' });
    await store.updateDelegation(delA.id, {
      status: 'cancelled',
      lastSummary: 'Cancelled old A work',
    });
    const bindingInB = await store.getBinding(movedChild, mB.id);
    assert.equal(bindingInB?.workState, 'active', `${label}: B must stay active`);
    assert.equal(bindingInB?.lastDigest ?? '', '', `${label}: B digest must not receive A summary`);

    // Case 2 (P1-1b): Multi-matter binding (focused in A, secondary unfocused binding in B) cancels A without ambiguous_binding; A becomes done, B stays active.
    const multiChild = `multi-${label}`;
    await store.assignSession(mA.id, { sessionId: multiChild, role: 'member' });
    const nowIso = new Date().toISOString();
    if (label === 'sqlite') {
      const rawDb = new DatabaseSync(join(dir, 'matters.sqlite'));
      rawDb
        .prepare(
          `INSERT INTO matter_sessions(session_id, matter_id, role, context_mode, work_state, focused, joined_at, updated_at)
           VALUES(?, ?, 'member', 'collaborate', 'active', 0, ?, ?)`,
        )
        .run(multiChild, mB.id, nowIso, nowIso);
      rawDb.close();
    } else {
      await pg.query(
        `INSERT INTO public.pier_matters_sessions(session_id, matter_id, role, context_mode, work_state, focused, joined_at, updated_at)
         VALUES($1, $2, 'member', 'collaborate', 'active', FALSE, $3, $4)`,
        [multiChild, mB.id, nowIso, nowIso],
      );
    }
    const multiDelA = await store.createDelegation({
      matterId: mA.id,
      supervisorSessionId: leadA,
      childSessionId: multiChild,
      goal: 'Multi-binding task in A',
    });
    await store.updateDelegation(multiDelA.id, {
      status: 'cancelled',
      lastSummary: 'Only A cancelled',
    });
    const multiInA = await store.getBinding(multiChild, mA.id);
    const multiInB = await store.getBinding(multiChild, mB.id);
    assert.equal(multiInA?.workState, 'done', `${label}: multi-binding A should become done`);
    assert.equal(multiInA?.lastDigest, 'Only A cancelled', `${label}: A digest saved`);
    assert.equal(multiInB?.workState, 'active', `${label}: multi-binding B must stay active`);
    assert.equal(multiInB?.lastDigest ?? '', '', `${label}: B digest untouched`);

    // Case 3 (P1-2a): Existing current.lastSummary is written to lastDigest even when cancellation only passes { status: 'cancelled' }.
    const summaryChild = `sum-${label}`;
    await store.assignSession(mA.id, { sessionId: summaryChild, role: 'member' });
    const summaryDel = await store.createDelegation({
      matterId: mA.id,
      supervisorSessionId: leadA,
      childSessionId: summaryChild,
      goal: 'Summary carry-over',
    });
    await store.updateDelegation(summaryDel.id, {
      status: 'reviewing',
      lastSummary: 'Existing progress note before cancel',
    });
    await store.updateDelegation(summaryDel.id, { status: 'cancelled' });
    const sumBinding = await store.getBinding(summaryChild, mA.id);
    assert.equal(sumBinding?.workState, 'done', `${label}: member should become done`);
    assert.equal(
      sumBinding?.lastDigest,
      'Existing progress note before cancel',
      `${label}: existing lastSummary must persist into lastDigest on bare cancel`,
    );

    // Case 4 (P1-2b): Unassigning supervisor batch-cancels delegations and settles member child to workState='done' + digest.
    const supToUnassign = `sup-unassign-${label}`;
    const childSingle = `child-unassign-single-${label}`;
    const childWithOtherLead = `child-unassign-keep-${label}`;
    const otherLead = `other-lead-${label}`;
    await store.assignSession(mB.id, { sessionId: supToUnassign, role: 'coordinator' });
    await store.assignSession(mB.id, { sessionId: otherLead, role: 'coordinator' });
    await store.assignSession(mB.id, { sessionId: childSingle, role: 'member' });
    await store.assignSession(mB.id, { sessionId: childWithOtherLead, role: 'member' });
    const uDel1 = await store.createDelegation({
      matterId: mB.id,
      supervisorSessionId: supToUnassign,
      childSessionId: childSingle,
      goal: 'Task orphaned by supervisor unassign',
    });
    await store.updateDelegation(uDel1.id, { lastSummary: 'Partial report prior to unassign' });
    await store.createDelegation({
      matterId: mB.id,
      supervisorSessionId: supToUnassign,
      childSessionId: childWithOtherLead,
      goal: 'Cancelled when sup leaves',
    });
    await store.createDelegation({
      matterId: mB.id,
      supervisorSessionId: otherLead,
      childSessionId: childWithOtherLead,
      goal: 'Still active under otherLead',
    });

    const unassigned = await store.unassignSessionWithDetails(supToUnassign);
    assert.equal(unassigned.unbound, true, label);
    assert.equal(unassigned.cancelledDelegations.length, 2, label);

    const settledSingle = await store.getBinding(childSingle, mB.id);
    assert.equal(
      settledSingle?.workState,
      'done',
      `${label}: child with no open delegations after supervisor unassign must become done`,
    );
    assert.equal(
      settledSingle?.lastDigest,
      'Partial report prior to unassign',
      `${label}: child digest persisted on supervisor unassign`,
    );
    const keptChild = await store.getBinding(childWithOtherLead, mB.id);
    assert.equal(
      keptChild?.workState,
      'active',
      `${label}: child with another open delegation must stay active`,
    );
  }
});

test('P1-3 & P1-4: newer terminal cancelled beats older completed, timezone & worktreeManaged compact parity, and invalid binding.updatedAt never falsely restores', () => {
  const nowMs = Date.parse('2026-12-29T12:30:00.000Z');

  // 1. completed(09:00) + bind(10:00) + cancelled(11:00) + failed(12:00) -> active=0, needsHuman=0!
  const dCompletedOld = makeDelegation('d-comp-09', 's-child', 'completed', {
    updatedAt: '2026-12-29T09:00:00.000Z',
    completedAt: '2026-12-29T09:00:00.000Z',
  });
  const dCancelledNew = makeDelegation('d-canc-11', 's-child', 'cancelled', {
    updatedAt: '2026-12-29T11:00:00.000Z',
    completedAt: '2026-12-29T11:00:00.000Z',
  });
  const winner1 = pickPreferredDelegation(dCompletedOld, dCancelledNew);
  const winner2 = pickPreferredDelegation(dCancelledNew, dCompletedOld);
  assert.equal(winner1.id, 'd-canc-11');
  assert.equal(winner2.id, 'd-canc-11');
  assert.ok(compareDelegationPrecedence(dCancelledNew, dCompletedOld) < 0);

  const failedChild = makeSession('s-child', {
    state: 'failed',
    updatedAt: '2026-12-29T12:00:00.000Z',
    since: '2026-12-29T12:00:00.000Z',
  });
  const snap: MatterWorkspaceSnapshot = {
    enabled: true,
    revision: 1,
    matters: [makeMatter('m-1', 'Alpha')],
    bindings: [
      makeBinding('s-child', {
        workState: 'active',
        updatedAt: '2026-12-29T10:00:00.000Z',
      }),
    ],
    delegations: [dCompletedOld, dCancelledNew],
    memoryCounts: {},
  };

  for (const [label, currentSnap] of [
    ['full', snap],
    ['compact', compactWorkspaceSnapshot(snap)],
  ] as const) {
    const m = model(currentSnap);
    assert.equal(m.delegationByChild.get('s-child')?.id, 'd-canc-11', label);
    const stats = computeSubtreeStats(
      m,
      'm-1',
      new Map([[failedChild.id, failedChild]]),
      undefined,
      '',
      new Set(),
      nowMs,
    );
    assert.equal(stats.active, 0, `${label}: active must be 0`);
    assert.equal(stats.needsHuman, 0, `${label}: needsHuman must be 0`);
  }

  // 2. Timezone offset + same updatedAt / different completedAt + worktreeManaged compact vs full parity.
  //    2026-12-29T18:00:00+08:00 === 2026-12-29T10:00:00Z (OLDER than 2026-12-29T11:00:00Z even though '18' > '11' lexicographically!)
  const dTzOlderWorktree = makeDelegation('d-wt-older', 's-tz', 'completed', {
    updatedAt: '2026-12-29T18:00:00+08:00',
    completedAt: '2026-12-29T18:00:00+08:00',
    worktreeManaged: true,
  });
  const dTzNewerCancel = makeDelegation('d-utc-newer', 's-tz', 'cancelled', {
    updatedAt: '2026-12-29T11:00:00.000Z',
    completedAt: '2026-12-29T11:00:00.000Z',
  });
  // Same updatedAt, different completedAt:
  const dSameUpdOlderComp = makeDelegation('d-su-1', 's-su', 'completed', {
    updatedAt: '2026-12-29T11:30:00.000Z',
    completedAt: '2026-12-29T09:00:00.000Z',
    worktreeManaged: true,
  });
  const dSameUpdNewerComp = makeDelegation('d-su-2', 's-su', 'cancelled', {
    updatedAt: '2026-12-29T11:30:00.000Z',
    completedAt: '2026-12-29T11:00:00.000Z',
  });

  const tzSnap: MatterWorkspaceSnapshot = {
    enabled: true,
    revision: 2,
    matters: [makeMatter('m-1', 'Alpha')],
    bindings: [
      makeBinding('s-tz', { workState: 'active', updatedAt: '2026-12-29T10:30:00.000Z' }),
      makeBinding('s-su', { workState: 'active', updatedAt: '2026-12-29T10:30:00.000Z' }),
    ],
    delegations: [dTzOlderWorktree, dTzNewerCancel, dSameUpdOlderComp, dSameUpdNewerComp],
    memoryCounts: {},
  };
  const tzFull = model(tzSnap);
  const tzCompact = model(compactWorkspaceSnapshot(tzSnap));
  assert.equal(tzFull.delegationByChild.get('s-tz')?.id, 'd-utc-newer');
  assert.equal(tzCompact.delegationByChild.get('s-tz')?.id, 'd-utc-newer');
  assert.equal(tzFull.delegationByChild.get('s-su')?.id, 'd-su-2');
  assert.equal(tzCompact.delegationByChild.get('s-su')?.id, 'd-su-2');

  // Reversed input order must yield identical winner in both full & compact!
  const reversedSnap: MatterWorkspaceSnapshot = {
    ...tzSnap,
    delegations: [...tzSnap.delegations].reverse(),
  };
  assert.equal(model(reversedSnap).delegationByChild.get('s-tz')?.id, 'd-utc-newer');
  assert.equal(
    model(compactWorkspaceSnapshot(reversedSnap)).delegationByChild.get('s-tz')?.id,
    'd-utc-newer',
  );

  // 3. Invalid binding.updatedAt must NEVER falsely trigger restoredAfterCompletion.
  const invalidBinding = makeBinding('s-invalid', {
    workState: 'active',
    updatedAt: 'invalid',
  });
  const cancelledDel = makeDelegation('d-inv', 's-invalid', 'cancelled', {
    updatedAt: '2026-12-29T11:00:00.000Z',
    completedAt: '2026-12-29T11:00:00.000Z',
  });
  assert.equal(isExplicitlySettledMember(invalidBinding, cancelledDel), true);
  assert.equal(
    isFocusVisibleSession(
      makeSession('s-invalid', { state: 'failed', updatedAt: '2026-12-29T12:00:00.000Z' }),
      invalidBinding,
      cancelledDel,
      new Set(),
      undefined,
      nowMs,
    ),
    false,
  );
});

test('P1-5 Daemon GET /api/attention & Core isEffectiveAttentionSession: suppress historical failed for settled members while preserving waiting-approval, active failed, and needs-human', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-r1-attention-suppress-'));
  const now = new Date().toISOString();
  const mockSessions = new Map<string, NativeSession>([
    [
      'lead-1',
      {
        nativeId: 'lead-1',
        title: 'Lead',
        cwd: dir,
        updatedAt: now,
        activity: { state: 'idle' },
      },
    ],
    [
      'settled-cancelled-failed',
      {
        nativeId: 'settled-cancelled-failed',
        title: 'Cancelled Failed Member',
        cwd: dir,
        updatedAt: now,
        activity: { state: 'failed', since: now },
      },
    ],
    [
      'settled-done-approval',
      {
        nativeId: 'settled-done-approval',
        title: 'Done But Waiting Approval',
        cwd: dir,
        updatedAt: now,
        activity: { state: 'waiting-approval', since: now },
      },
    ],
    [
      'active-member-failed',
      {
        nativeId: 'active-member-failed',
        title: 'Active Failed Member',
        cwd: dir,
        updatedAt: now,
        activity: { state: 'failed', since: now },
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

  const client = new PierClient({ baseUrl, token: journal.token });
  const matters = new MattersClient(client);
  const listed = (await client.list()).sessions;
  const byNative = (nid: string) => listed.find((s) => s.nativeId === nid)!.id;

  const leadId = byNative('lead-1');
  const cancelledFailedId = byNative('settled-cancelled-failed');
  const doneApprovalId = byNative('settled-done-approval');
  const activeFailedId = byNative('active-member-failed');

  const matter = await matters.createMatter({ title: 'Attention Suppression Matter' });
  await matters.assignSessionMatter(matter.id, { sessionId: leadId, role: 'coordinator' });
  await matters.assignSessionMatter(matter.id, { sessionId: cancelledFailedId, role: 'member' });
  await matters.assignSessionMatter(matter.id, { sessionId: doneApprovalId, role: 'member' });
  await matters.assignSessionMatter(matter.id, { sessionId: activeFailedId, role: 'member' });

  const del = await matters.createDelegation({
    matterId: matter.id,
    supervisorSessionId: leadId,
    childSessionId: cancelledFailedId,
    goal: 'Cancelled task with failed native session',
  });
  await matters.updateDelegation(del.id, { status: 'cancelled' });
  await matters.updateMatterSessionIndex(doneApprovalId, { workState: 'done' });

  const attn = await client.attention();
  const ids = attn.items.map((item) => item.sessionId);
  assert.equal(
    ids.includes(cancelledFailedId),
    false,
    'settled cancelled+failed member must be suppressed from GET /api/attention',
  );
  assert.equal(
    ids.includes(doneApprovalId),
    true,
    'waiting-approval must NEVER be suppressed even when workState=done',
  );
  assert.equal(
    ids.includes(activeFailedId),
    true,
    'active unsettled failed member must remain in GET /api/attention',
  );
  assert.equal(attn.total, 2);

  // Also verify Core pure helper matches the exact same contract.
  const suppressed = new Set([cancelledFailedId, doneApprovalId]);
  assert.equal(
    isEffectiveAttentionSession(listed.find((s) => s.id === cancelledFailedId)!, {
      suppressedFailureIds: suppressed,
    }),
    false,
  );
  assert.equal(
    isEffectiveAttentionSession(listed.find((s) => s.id === doneApprovalId)!, {
      suppressedFailureIds: suppressed,
    }),
    true,
  );
  assert.equal(
    isEffectiveAttentionSession(listed.find((s) => s.id === activeFailedId)!, {
      suppressedFailureIds: suppressed,
    }),
    true,
  );
});

test('P2-2 computeNextIdleFoldDelayMs: schedules exact single-shot timer for nearest ordinary member crossing 24h while skipping leads, live delegations, and already-folded sessions', () => {
  const nowMs = Date.parse('2026-12-29T12:00:00.000Z');
  const isoAgo = (msAgo: number) => new Date(nowMs - msAgo).toISOString();
  const H24 = 24 * 60 * 60 * 1000;

  const snap: MatterWorkspaceSnapshot = {
    enabled: true,
    revision: 1,
    matters: [makeMatter('m-1', 'Clock Matter')],
    bindings: [
      makeBinding('s-lead', { role: 'coordinator', updatedAt: isoAgo(H24 - 100) }),
      makeBinding('s-already-old', { updatedAt: isoAgo(H24 + 5000) }),
      makeBinding('s-soon', { updatedAt: isoAgo(H24 - 400) }),
      makeBinding('s-later', { updatedAt: isoAgo(H24 - 10_000) }),
      makeBinding('s-delegated', { updatedAt: isoAgo(H24 - 100) }),
    ],
    delegations: [
      makeDelegation('d-live', 's-delegated', 'active', { updatedAt: isoAgo(H24 - 100) }),
    ],
    memoryCounts: {},
  };
  const m = model(snap);
  const allById = new Map<string, Session>([
    ['s-lead', makeSession('s-lead', { updatedAt: isoAgo(H24 - 100) })],
    ['s-already-old', makeSession('s-already-old', { updatedAt: isoAgo(H24 + 5000) })],
    ['s-soon', makeSession('s-soon', { updatedAt: isoAgo(H24 - 400) })],
    ['s-later', makeSession('s-later', { updatedAt: isoAgo(H24 - 10_000) })],
    ['s-delegated', makeSession('s-delegated', { updatedAt: isoAgo(H24 - 100) })],
  ]);

  // Nearest eligible ordinary member is s-soon (400ms left + 50ms epsilon = 450ms).
  assert.equal(computeNextIdleFoldDelayMs(m, allById, nowMs), 450);

  // After 500ms, s-soon has folded; next timer shifts to s-later (~9500ms + 50ms).
  assert.equal(computeNextIdleFoldDelayMs(m, allById, nowMs + 500), 9550);

  // After 20s, all eligible ordinary members have folded -> returns null (no polling!).
  assert.equal(computeNextIdleFoldDelayMs(m, allById, nowMs + 20_000), null);
});
