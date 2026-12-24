import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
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
import { createPierHub } from '../../../packages/hub/src/index.ts';
import type {
  Matter,
  MatterDelegation,
  MatterSessionBinding,
  MatterWorkspaceSnapshot,
} from '../src/model.ts';
import {
  createMattersPlugin,
  MattersClient,
  MattersStore,
  PostgresMattersStore,
} from '../src/index.ts';
import { matterTools } from '../src/tools.ts';
import {
  applyOptimisticMatterOrder,
  compareMattersFixed,
  computeReorderedSiblingIds,
  computeSameScopeReorderedRootIds,
  pruneCollapsedMap,
} from '../src/web/matter-order.ts';
import { createMatterReorderController } from '../src/web/matter-reorder-controller.ts';
import { isActiveCoordinatorSession, isFocusVisibleSession } from '../src/web/sidebar-model.ts';

function makeMatter(
  id: string,
  title: string,
  createdAt: string,
  opts: {
    parentId?: string | null;
    ownerId?: string;
    sortOrder?: number;
    updatedAt?: string;
  } = {},
): Matter {
  return {
    id,
    parentId: opts.parentId ?? null,
    title,
    summary: '',
    status: 'active',
    ...(opts.ownerId && { ownerId: opts.ownerId }),
    ...(opts.sortOrder !== undefined && { sortOrder: opts.sortOrder }),
    policy: { defaultMaxAutoRounds: 5, autoWakeSupervisors: true },
    createdAt,
    updatedAt: opts.updatedAt ?? createdAt,
  };
}

function makeSession(
  id: string,
  state: Session['activity']['state'] = 'idle',
  updatedAt = '2026-12-24T10:00:00.000Z',
): Session {
  return {
    id,
    nativeId: id,
    agent: 'codex',
    title: id,
    cwd: '/tmp/work',
    updatedAt,
    activity: { state },
  };
}

function makeDelegation(status: MatterDelegation['status']): MatterDelegation {
  const now = '2026-12-24T10:00:00.000Z';
  return {
    id: `del-${status}`,
    matterId: 'm-1',
    supervisorSessionId: 's-1',
    childSessionId: 's-child',
    goal: 'Subtask',
    status,
    autoRounds: 0,
    maxAutoRounds: 5,
    escalationRevision: 0,
    inputRev: 1,
    pendingCallback: false,
    createdAt: now,
    updatedAt: now,
  };
}

test('matter-order pure helpers: fixed compare, same-scope root reorder, collapsed pruning & optimistic update', () => {
  const m1 = makeMatter('m-1', 'Alpha', '2026-12-20T01:00:00.000Z', {
    updatedAt: '2026-12-20T01:00:00.000Z',
  });
  const m2 = makeMatter('m-2', 'Beta', '2026-12-21T01:00:00.000Z', {
    updatedAt: '2026-12-24T23:00:00.000Z',
  });
  const m3 = makeMatter('m-3', 'Gamma', '2026-12-22T01:00:00.000Z', {
    sortOrder: 0,
  });
  const m4 = makeMatter('m-4', 'Delta', '2026-12-19T01:00:00.000Z', {
    sortOrder: 1,
  });

  const sorted = [m2, m1, m4, m3].sort(compareMattersFixed);
  assert.deepEqual(
    sorted.map((m) => m.id),
    ['m-3', 'm-4', 'm-1', 'm-2'],
  );

  // Moving visible items in a list with hidden siblings preserves relative placement of hidden siblings.
  const all = [
    makeMatter('m-1', 'M1', '2026-12-20T01:00:00.000Z'),
    makeMatter('m-2', 'M2-hidden', '2026-12-20T02:00:00.000Z'),
    makeMatter('m-3', 'M3', '2026-12-20T03:00:00.000Z'),
    makeMatter('m-4', 'M4-hidden', '2026-12-20T04:00:00.000Z'),
    makeMatter('m-5', 'M5', '2026-12-20T05:00:00.000Z'),
  ];
  assert.deepEqual(computeReorderedSiblingIds(all, 'm-5', 'm-1'), [
    'm-5',
    'm-1',
    'm-2',
    'm-3',
    'm-4',
  ]);
  assert.deepEqual(computeReorderedSiblingIds(all, 'm-1', 'm-3'), [
    'm-2',
    'm-3',
    'm-1',
    'm-4',
    'm-5',
  ]);
  assert.equal(computeReorderedSiblingIds(all, 'm-1', 'm-1'), null);

  // Same-scope root reorder excludes promoted sub-matters (archived parent) & cross-owner matters.
  const aliceRoot1 = makeMatter('a-1', 'A1', '2026-12-20T01:00:00.000Z', { ownerId: 'alice' });
  const aliceRoot2 = makeMatter('a-2', 'A2', '2026-12-20T02:00:00.000Z', { ownerId: 'alice' });
  const promotedChild = makeMatter('a-sub', 'Promoted Sub', '2026-12-20T03:00:00.000Z', {
    parentId: 'archived-parent',
    ownerId: 'alice',
  });
  const bobRoot = makeMatter('b-1', 'B1', '2026-12-20T04:00:00.000Z', { ownerId: 'bob' });
  const mixedRoots = [aliceRoot1, aliceRoot2, promotedChild, bobRoot];
  assert.deepEqual(computeSameScopeReorderedRootIds(mixedRoots, aliceRoot2, aliceRoot1), [
    'a-2',
    'a-1',
  ]);
  assert.equal(computeSameScopeReorderedRootIds(mixedRoots, promotedChild, aliceRoot1), null);
  assert.equal(computeSameScopeReorderedRootIds(mixedRoots, aliceRoot1, promotedChild), null);
  assert.equal(computeSameScopeReorderedRootIds(mixedRoots, aliceRoot1, bobRoot), null);

  // pruneCollapsedMap removes falsy flags and stale/archived matter IDs.
  assert.deepEqual(
    pruneCollapsedMap({ 'm-1': true, 'm-2': false, 'm-stale': true }, new Set(['m-1', 'm-2'])),
    { 'm-1': true },
  );

  // Optimistic update sets dense sortOrder without mutating source snapshot or updatedAt.
  const snap: MatterWorkspaceSnapshot = {
    enabled: true,
    revision: 1,
    matters: [m1, m2],
    bindings: [],
    delegations: [],
    memoryCounts: {},
  };
  const nextSnap = applyOptimisticMatterOrder(snap, ['m-2', 'm-1']);
  assert.equal(m1.sortOrder, undefined);
  assert.equal(nextSnap.matters.find((m) => m.id === 'm-2')?.sortOrder, 0);
  assert.equal(nextSnap.matters.find((m) => m.id === 'm-1')?.sortOrder, 1);
  assert.equal(nextSnap.matters.find((m) => m.id === 'm-2')?.updatedAt, m2.updatedAt);
});

test('coordinator-never-auto-history: unarchived coordinators stay unconditionally focus-visible & active', () => {
  const makeBinding = (
    role: MatterSessionBinding['role'],
    workState: MatterSessionBinding['workState'],
  ): MatterSessionBinding => ({
    sessionId: 's-1',
    matterId: 'm-1',
    role,
    contextMode: 'collaborate',
    workState,
    joinedAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
  });
  const idle = makeSession('s-1', 'idle');
  const running = makeSession('s-1', 'running');
  const emptyNeedsHuman = new Set<string>();
  const completedDel = makeDelegation('completed');
  const cancelledDel = makeDelegation('cancelled');

  // Unarchived coordinator is ALWAYS focus-visible & active, even with legacy workState='done'
  // or a historical completed/cancelled delegation.
  assert.equal(
    isFocusVisibleSession(idle, makeBinding('coordinator', 'active'), undefined, emptyNeedsHuman),
    true,
  );
  assert.equal(
    isFocusVisibleSession(idle, makeBinding('coordinator', 'done'), undefined, emptyNeedsHuman),
    true,
  );
  assert.equal(
    isFocusVisibleSession(
      idle,
      makeBinding('coordinator', 'active'),
      completedDel,
      emptyNeedsHuman,
    ),
    true,
  );
  assert.equal(
    isFocusVisibleSession(idle, makeBinding('coordinator', 'done'), cancelledDel, emptyNeedsHuman),
    true,
  );
  assert.equal(isActiveCoordinatorSession(makeBinding('coordinator', 'active')), true);
  assert.equal(isActiveCoordinatorSession(makeBinding('coordinator', 'done')), true);

  // Explicitly archived coordinator or member is excluded from active leads.
  assert.equal(isActiveCoordinatorSession(makeBinding('coordinator', 'archived')), false);
  assert.equal(isActiveCoordinatorSession(makeBinding('member', 'active')), false);
  assert.equal(
    isFocusVisibleSession(idle, makeBinding('coordinator', 'archived'), undefined, emptyNeedsHuman),
    false,
  );
  // Members marked done still fold into Completed & History when idle (and surface if running).
  assert.equal(
    isFocusVisibleSession(idle, makeBinding('member', 'done'), undefined, emptyNeedsHuman),
    false,
  );
  assert.equal(
    isFocusVisibleSession(running, makeBinding('member', 'done'), undefined, emptyNeedsHuman),
    true,
  );
});

test('coordinator_cannot_mark_done: SQLite, Postgres (PGlite), HTTP PATCH & MCP matter_session_note reject marking coordinator done while preserving legacy compatibility', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-coord-no-done-'));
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
    const m = await store.createMatter({ title: `Guard ${label}` });
    await store.assignSession(m.id, {
      sessionId: `coord-${label}`,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await store.assignSession(m.id, {
      sessionId: `member-${label}`,
      role: 'member',
      contextMode: 'collaborate',
    });

    // Rejects marking coordinator as done with 409 coordinator_cannot_mark_done.
    await assert.rejects(
      async () => await store.updateSessionIndex(`coord-${label}`, { workState: 'done' }),
      { code: 'coordinator_cannot_mark_done', status: 409 },
    );
    assert.equal((await store.getBinding(`coord-${label}`))?.workState, 'active');

    // Member can still be marked done normally.
    const doneMember = await store.updateSessionIndex(`member-${label}`, { workState: 'done' });
    assert.equal(doneMember.workState, 'done');

    // Coordinator can still write summary/tags, toggle archived/active, and demote cleanly via handover.
    const noted = await store.updateSessionIndex(`coord-${label}`, {
      summary: 'Active coordinator progress',
      tags: ['lead'],
      indexedSessionUpdatedAt: '2026-12-24T12:00:00.000Z',
    });
    assert.equal(noted.summary, 'Active coordinator progress');
    assert.equal(noted.workState, 'active');

    const archived = await store.updateSessionIndex(`coord-${label}`, { workState: 'archived' });
    assert.equal(archived.workState, 'archived');
    const restored = await store.updateSessionIndex(`coord-${label}`, { workState: 'active' });
    assert.equal(restored.workState, 'active');

    // Handover still demotes old coordinator to role='member', workState='done'.
    await store.handoverCoordinator(m.id, {
      fromSessionId: `coord-${label}`,
      toSessionId: `coord-next-${label}`,
    });
    const handedOver = await store.getBinding(`coord-${label}`);
    assert.equal(handedOver?.role, 'member');
    assert.equal(handedOver?.workState, 'done');
  }

  // Legacy DB row already having role='coordinator' AND work_state='done' remains compatible:
  // summary/tags, restoring active, and archiving succeed; explicitly passing workState='done' still rejects 409.
  const legacyMatter = sqlite.createMatter({ title: 'Legacy Done Coord' });
  sqlite.assignSession(legacyMatter.id, {
    sessionId: 'coord-legacy-done',
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  const rawDb = new DatabaseSync(join(dir, 'matters.sqlite'));
  rawDb
    .prepare("UPDATE matter_sessions SET work_state = 'done' WHERE session_id = ?")
    .run('coord-legacy-done');
  rawDb.close();

  const updatedSummary = sqlite.updateSessionIndex('coord-legacy-done', {
    summary: 'Legacy note still writable',
    tags: ['legacy'],
    indexedSessionUpdatedAt: '2026-12-24T13:00:00.000Z',
  });
  assert.equal(updatedSummary.summary, 'Legacy note still writable');
  assert.equal(updatedSummary.workState, 'done');
  assert.throws(() => sqlite.updateSessionIndex('coord-legacy-done', { workState: 'done' }), {
    code: 'coordinator_cannot_mark_done',
    status: 409,
  });
  assert.equal(
    sqlite.updateSessionIndex('coord-legacy-done', { workState: 'active' }).workState,
    'active',
  );

  // HTTP PATCH /api/matters/sessions/:id/index & MCP matter_session_note return 409 coordinator_cannot_mark_done.
  const httpDir = join(dir, 'http-guard');
  const now = new Date().toISOString();
  const mockSessions = new Map<string, NativeSession>([
    [
      'http-coord',
      {
        nativeId: 'http-coord',
        title: 'HTTP Lead',
        cwd: httpDir,
        updatedAt: now,
        activity: { state: 'idle' },
      },
    ],
    [
      'http-member',
      {
        nativeId: 'http-member',
        title: 'HTTP Worker',
        cwd: httpDir,
        updatedAt: now,
        activity: { state: 'idle' },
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
  const journal = new SendJournal(httpDir);
  const daemon = buildServer({ service, journal, plugins: [createMattersPlugin()] });
  const baseUrl = await daemon.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await daemon.close();
    journal.close();
  });

  const pierClient = new PierClient({ baseUrl, token: journal.token });
  const matters = new MattersClient(pierClient);
  const listed = (await service.list()).sessions;
  const coordId = listed.find((s) => s.nativeId === 'http-coord')!.id;
  const memberId = listed.find((s) => s.nativeId === 'http-member')!.id;
  const httpMatter = await matters.createMatter({ title: 'HTTP Guard Matter' });
  await matters.assignSessionMatter(httpMatter.id, {
    sessionId: coordId,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  await matters.assignSessionMatter(httpMatter.id, {
    sessionId: memberId,
    role: 'member',
    contextMode: 'collaborate',
  });

  await assert.rejects(() => matters.updateMatterSessionIndex(coordId, { workState: 'done' }), {
    code: 'coordinator_cannot_mark_done',
    status: 409,
  });

  const noteTool = matterTools.find((tool) => tool.name === 'matter_session_note');
  assert.ok(noteTool);
  await assert.rejects(
    async () =>
      await noteTool.handler(
        { sessionId: coordId, workState: 'done' },
        {
          access: 'read-write',
          request: ({ method, url, payload }) =>
            pierClient.requestJson(url, {
              method,
              ...(payload !== undefined && {
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
              }),
            }),
        },
      ),
    { code: 'coordinator_cannot_mark_done', status: 409 },
  );
  // Member succeeds via MCP matter_session_note.
  const memberRes = (await noteTool.handler(
    { sessionId: memberId, workState: 'done', summary: 'Member done' },
    {
      access: 'read-write',
      request: ({ method, url, payload }) =>
        pierClient.requestJson(url, {
          method,
          ...(payload !== undefined && {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          }),
        }),
    },
  )) as { binding: MatterSessionBinding };
  assert.equal(memberRes.binding.workState, 'done');
});

test('createMatterReorderController: single-flight coalescing & failure refetch without stale prev clobber', async () => {
  const m1 = makeMatter('m-1', 'Alpha', '2026-12-20T01:00:00.000Z');
  const m2 = makeMatter('m-2', 'Beta', '2026-12-20T02:00:00.000Z');
  const m3 = makeMatter('m-3', 'Gamma', '2026-12-20T03:00:00.000Z');
  let liveWorkspace: MatterWorkspaceSnapshot = {
    enabled: true,
    revision: 1,
    matters: [m1, m2, m3],
    bindings: [],
    delegations: [],
    memoryCounts: {},
  };

  // 1. Rapid back-to-back drags coalesce into in-flight + latest pending (skipping middle stale order).
  const submitted: string[][] = [];
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let refetchCount = 0;
  const errors: unknown[] = [];

  const ctrl = createMatterReorderController({
    getWorkspace: () => liveWorkspace,
    setWorkspace: (next) => {
      liveWorkspace = next;
    },
    submit: async (ids) => {
      submitted.push([...ids]);
      if (submitted.length === 1) await firstGate;
    },
    refetchWorkspace: async () => {
      refetchCount += 1;
    },
    onError: (err) => errors.push(err),
  });

  const p1 = ctrl.reorder(['m-2', 'm-1', 'm-3']);
  const p2 = ctrl.reorder(['m-3', 'm-1', 'm-2']); // superseded while p1 is in flight
  const p3 = ctrl.reorder(['m-3', 'm-2', 'm-1']); // latest coalesced target
  assert.equal(liveWorkspace.matters.find((m) => m.id === 'm-3')?.sortOrder, 0);
  releaseFirst();
  await Promise.all([p1, p2, p3]);
  assert.deepEqual(submitted, [
    ['m-2', 'm-1', 'm-3'],
    ['m-3', 'm-2', 'm-1'],
  ]);
  assert.equal(refetchCount, 1);
  assert.equal(errors.length, 0);

  // 2. Failure must NOT clobber concurrent SSE workspace mutations with a stale `prev`;
  //    it surfaces the error and triggers refetchWorkspace() to align with server truth.
  const serverTruth = {
    ...liveWorkspace,
    revision: 99,
    matters: [
      { ...m1, sortOrder: 0 },
      { ...m2, sortOrder: 1 },
      { ...m3, sortOrder: 2 },
    ],
    memoryCounts: { 'm-1': 7 },
  };
  let releaseFail!: () => void;
  const failGate = new Promise<void>((resolve) => {
    releaseFail = resolve;
  });
  let failRefetches = 0;
  const failErrors: unknown[] = [];

  const failingCtrl = createMatterReorderController({
    getWorkspace: () => liveWorkspace,
    setWorkspace: (next) => {
      liveWorkspace = next;
    },
    submit: async () => {
      await failGate;
      throw new PierError('internal_error', '模拟排序保存失败', 500);
    },
    refetchWorkspace: async () => {
      failRefetches += 1;
      liveWorkspace = serverTruth;
    },
    onError: (err) => failErrors.push(err),
  });

  const failPromise = failingCtrl.reorder(['m-3', 'm-1', 'm-2']);
  // Concurrent SSE update arrives while reorder request is in flight.
  liveWorkspace = { ...liveWorkspace, revision: 50, memoryCounts: { 'm-1': 7 } };
  releaseFail();
  await failPromise;

  assert.equal(failErrors.length, 1);
  assert.equal(failRefetches, 1);
  assert.equal(liveWorkspace.revision, 99);
  assert.equal(liveWorkspace.memoryCounts['m-1'], 7);
  assert.equal(liveWorkspace.matters.find((m) => m.id === 'm-1')?.sortOrder, 0);
});

test('Matter sortOrder: SQLite and PostgreSQL (PGlite) v17 migration, owner isolation, reparent reset & concurrent reorder parity', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-matter-order-store-'));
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

  for (const store of [sqlite, postgres] as const) {
    const a = await store.createMatter({ title: 'First Created' });
    await new Promise((r) => setTimeout(r, 15));
    const b = await store.createMatter({ title: 'Second Created' });
    await new Promise((r) => setTimeout(r, 15));
    const c = await store.createMatter({ title: 'Third Created' });

    // Bumping updatedAt on `c` must NOT change fixed default order (createdAt ASC).
    await new Promise((r) => setTimeout(r, 15));
    await store.updateMatter(c.id, { summary: 'Fresh activity' });
    const listedBefore = await store.listMatters({ parentId: null });
    assert.deepEqual(
      listedBefore.map((m) => m.id),
      [a.id, b.id, c.id],
    );

    const updatedAtBefore = new Map(listedBefore.map((m) => [m.id, m.updatedAt]));

    // Batch reorder sets dense sortOrder without mutating updatedAt.
    const reordered = await store.reorderMatters([c.id, a.id, b.id]);
    assert.deepEqual(
      reordered.map((m) => [m.id, m.sortOrder]),
      [
        [c.id, 0],
        [a.id, 1],
        [b.id, 2],
      ],
    );
    for (const m of reordered) {
      assert.equal(m.updatedAt, updatedAtBefore.get(m.id));
    }

    // Partial reorder re-indexes remaining already-ordered siblings without sortOrder collision.
    await store.reorderMatters([b.id, a.id]);
    const afterPartial = await store.listMatters({ parentId: null });
    assert.deepEqual(
      afterPartial.map((m) => [m.id, m.sortOrder]),
      [
        [b.id, 0],
        [a.id, 1],
        [c.id, 2],
      ],
    );

    // Newly created matter stays unordered (sortOrder undefined) and appends stably at the end.
    await new Promise((r) => setTimeout(r, 15));
    const d = await store.createMatter({ title: 'Fourth Created' });
    assert.equal(d.sortOrder, undefined);
    const withNew = await store.listMatters({ parentId: null });
    assert.deepEqual(
      withNew.map((m) => m.id),
      [b.id, a.id, c.id, d.id],
    );

    // Multi-tenant owner_id isolation: mixing different owner_ids throws 400 and leaves ALL tenants untouched!
    const alice1 = await store.createMatter({ title: 'Alice 1', ownerId: 'alice' });
    const alice2 = await store.createMatter({ title: 'Alice 2', ownerId: 'alice' });
    const bob1 = await store.createMatter({ title: 'Bob 1', ownerId: 'bob' });
    const bob2 = await store.createMatter({ title: 'Bob 2', ownerId: 'bob' });
    await store.reorderMatters([alice2.id, alice1.id]);
    await store.reorderMatters([bob2.id, bob1.id]);

    await assert.rejects(async () => await store.reorderMatters([alice1.id, bob1.id]), {
      code: 'invalid_request',
      status: 400,
    });
    await assert.rejects(async () => await store.reorderMatters([a.id, alice1.id]), {
      code: 'invalid_request',
      status: 400,
    });
    // Bob's and Alice's sortOrders remain completely intact.
    assert.equal((await store.requireMatter(bob2.id)).sortOrder, 0);
    assert.equal((await store.requireMatter(bob1.id)).sortOrder, 1);
    assert.equal((await store.requireMatter(alice2.id)).sortOrder, 0);
    assert.equal((await store.requireMatter(alice1.id)).sortOrder, 1);

    // Reparenting via updateMatter resets sortOrder = undefined; title-only update preserves sortOrder.
    const keptOrder = await store.updateMatter(alice2.id, { title: 'Alice 2 Renamed' });
    assert.equal(keptOrder.sortOrder, 0);
    const reparented = await store.updateMatter(alice2.id, { parentId: alice1.id });
    assert.equal(reparented.sortOrder, undefined);

    // Deleting a parent promotes its children and resets their sortOrder = undefined.
    const sub1 = await store.createMatter({ title: 'Sub 1', parentId: a.id });
    const sub2 = await store.createMatter({ title: 'Sub 2', parentId: a.id });
    await store.reorderMatters([sub2.id, sub1.id]);
    assert.equal((await store.requireMatter(sub2.id)).sortOrder, 0);
    const parentToDelete = await store.createMatter({ title: 'Temp Parent' });
    const childOfTemp = await store.createMatter({
      title: 'Child of Temp',
      parentId: parentToDelete.id,
    });
    await store.reorderMatters([childOfTemp.id]);
    assert.equal((await store.requireMatter(childOfTemp.id)).sortOrder, 0);
    await store.deleteMatter(parentToDelete.id);
    const promoted = await store.requireMatter(childOfTemp.id);
    assert.equal(promoted.parentId, null);
    assert.equal(promoted.sortOrder, undefined);

    // Rejects cross-parent mix, duplicates, empty array, and unknown IDs.
    await assert.rejects(async () => await store.reorderMatters([a.id, sub1.id]), {
      code: 'invalid_request',
      status: 400,
    });
    await assert.rejects(async () => await store.reorderMatters([a.id, a.id]), {
      code: 'invalid_request',
      status: 400,
    });
    await assert.rejects(async () => await store.reorderMatters([]), {
      code: 'invalid_request',
      status: 400,
    });
    await assert.rejects(async () => await store.reorderMatters(['missing-matter-id']), {
      code: 'matter_not_found',
      status: 404,
    });
  }

  // Postgres concurrent partial reorders must serialize cleanly with zero duplicate sortOrder values.
  const pgM1 = await postgres.createMatter({ title: 'PG C1', ownerId: 'pg-race' });
  const pgM2 = await postgres.createMatter({ title: 'PG C2', ownerId: 'pg-race' });
  const pgM3 = await postgres.createMatter({ title: 'PG C3', ownerId: 'pg-race' });
  await postgres.reorderMatters([pgM1.id, pgM2.id, pgM3.id]);
  await Promise.all([
    postgres.reorderMatters([pgM3.id, pgM1.id]),
    postgres.reorderMatters([pgM2.id, pgM3.id]),
    postgres.reorderMatters([pgM1.id, pgM2.id]),
  ]);
  const pgFinal = (await postgres.listMatters({ parentId: null })).filter(
    (m) => m.ownerId === 'pg-race',
  );
  const pgOrders = pgFinal.map((m) => m.sortOrder);
  assert.equal(new Set(pgOrders).size, 3, `Expected 3 unique sortOrder values, got ${pgOrders}`);
  assert.deepEqual(
    [...pgOrders].sort((x, y) => (x ?? 99) - (y ?? 99)),
    [0, 1, 2],
  );

  // Reopen a brand-new MattersStore instance on the same SQLite file to verify durable persistence.
  const reopened = new MattersStore(dir);
  t.after(() => reopened.close());
  const persisted = reopened
    .listMatters({ parentId: null })
    .filter(
      (m) =>
        !m.ownerId &&
        ['First Created', 'Second Created', 'Third Created', 'Fourth Created'].includes(m.title),
    );
  assert.deepEqual(
    persisted.map((m) => [m.title, m.sortOrder]),
    [
      ['Second Created', 0],
      ['First Created', 1],
      ['Third Created', 2],
      ['Fourth Created', undefined],
    ],
  );
});

test('HTTP PUT /api/matters/order: Share guest 403, MatterGrant 403, cross-tenant 403, cross-owner 400 & boundary checks', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-matter-order-http-'));
  const hubDir = join(dir, 'hub');
  const daemonDir = join(dir, 'daemon');
  t.after(async () => rm(dir, { recursive: true, force: true }));

  // Part A: Multi-tenant Hub (admin, Alice, Bob, MatterGrant read-only & collaborate)
  const hub = await createPierHub({
    stateDir: hubDir,
    policy: {
      async resolvePrincipal(req) {
        const auth = String(req.headers.authorization ?? '');
        if (auth === 'Bearer alice-tok') return { id: 'alice', role: 'user' };
        if (auth === 'Bearer bob-tok') return { id: 'bob', role: 'user' };
        return undefined;
      },
      async authorizeResource() {
        return false;
      },
    },
    plugins: [createMattersPlugin()],
  });
  const hubUrl = await hub.listen();
  t.after(() => hub.close());

  const adminMatters = new MattersClient(
    new PierClient({ baseUrl: hubUrl, token: hub.masterToken }),
  );
  const aliceMatters = new MattersClient(new PierClient({ baseUrl: hubUrl, token: 'alice-tok' }));
  const bobMatters = new MattersClient(new PierClient({ baseUrl: hubUrl, token: 'bob-tok' }));

  const alice1 = await aliceMatters.createMatter({ title: 'Alice 1' });
  const alice2 = await aliceMatters.createMatter({ title: 'Alice 2' });
  const aliceSub = await aliceMatters.createMatter({ title: 'Alice Sub', parentId: alice1.id });
  const bob1 = await bobMatters.createMatter({ title: 'Bob 1' });
  const bob2 = await bobMatters.createMatter({ title: 'Bob 2' });

  // Legitimate tenant reorder succeeds.
  const aliceReordered = await aliceMatters.reorderMatters([alice2.id, alice1.id]);
  assert.deepEqual(
    aliceReordered.map((m) => [m.id, m.sortOrder]),
    [
      [alice2.id, 0],
      [alice1.id, 1],
    ],
  );
  await bobMatters.reorderMatters([bob2.id, bob1.id]);

  // Cross-tenant user reorder is strictly rejected with 403.
  await assert.rejects(() => bobMatters.reorderMatters([alice1.id, alice2.id]), { status: 403 });
  await assert.rejects(() => bobMatters.reorderMatters([bob1.id, alice1.id]), { status: 403 });

  // Admin mixing different owner_ids is rejected with 400 and leaves both tenants' sortOrder intact.
  await assert.rejects(() => adminMatters.reorderMatters([alice1.id, bob1.id]), { status: 400 });
  assert.deepEqual(
    (await bobMatters.listMatters({ parentId: null })).map((m) => [m.id, m.sortOrder]),
    [
      [bob2.id, 0],
      [bob1.id, 1],
    ],
  );

  // MatterGrant (both read-only and collaborate) is rejected with 403.
  const roGrant = await aliceMatters.issueMatterGrant(alice1.id, {
    mode: 'read-only',
    ttlSeconds: 300,
  });
  const collabGrant = await aliceMatters.issueMatterGrant(alice1.id, {
    mode: 'collaborate',
    ttlSeconds: 300,
  });
  const roMatters = new MattersClient(new PierClient({ baseUrl: hubUrl, token: roGrant.token }));
  const collabMatters = new MattersClient(
    new PierClient({ baseUrl: hubUrl, token: collabGrant.token }),
  );
  await assert.rejects(() => roMatters.reorderMatters([alice1.id]), { status: 403 });
  await assert.rejects(() => collabMatters.reorderMatters([alice1.id]), { status: 403 });

  // Boundary validation: empty array, >500 items, duplicate IDs, cross-parent mix -> 400.
  await assert.rejects(() => aliceMatters.reorderMatters([]), { status: 400 });
  await assert.rejects(
    () => aliceMatters.reorderMatters(Array.from({ length: 501 }, () => randomUUID())),
    { status: 400 },
  );
  await assert.rejects(() => aliceMatters.reorderMatters([alice1.id, alice1.id]), { status: 400 });
  await assert.rejects(() => aliceMatters.reorderMatters([alice1.id, aliceSub.id]), {
    status: 400,
  });

  // Part B: Share guest tokens (read-only & reply) -> 403 on PUT /api/matters/order
  const now = new Date().toISOString();
  const nativeSession: NativeSession = {
    nativeId: 's-share-1',
    title: 'Shared Session',
    cwd: daemonDir,
    updatedAt: now,
    activity: { state: 'idle' },
  };
  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [nativeSession];
    },
    async lookup(id) {
      if (id !== nativeSession.nativeId) throw new PierError('session_not_found', 'missing', 404);
      return nativeSession;
    },
    async read(id) {
      return {
        session: await this.lookup(id),
        messages: [],
        turns: [],
        access: { mode: 'reply' },
      };
    },
    async send(id) {
      return { nativeId: id, turnId: 't-1' };
    },
  };
  const service = new PierService([{ adapter, source: 'src' }], () => true);
  const journal = new SendJournal(daemonDir);
  const daemon = buildServer({
    service,
    journal,
    plugins: [createMattersPlugin()],
  });
  const daemonUrl = await daemon.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await daemon.close();
    journal.close();
  });

  const ownerClient = new PierClient({ baseUrl: daemonUrl, token: journal.token });
  const ownerMatters = new MattersClient(ownerClient);
  const anonClient = new PierClient({ baseUrl: daemonUrl, token: '' });
  const sessId = (await service.list()).sessions[0]!.id;
  const localM1 = await ownerMatters.createMatter({ title: 'Local M1' });
  const localM2 = await ownerMatters.createMatter({ title: 'Local M2' });

  for (const mode of ['read-only', 'reply'] as const) {
    const share = await ownerClient.createSessionShare(sessId, {
      password: `pw-${mode}-123`,
      mode,
      ttlHours: 1,
    });
    const guestAuth = await anonClient.loginShare(share.id, `pw-${mode}-123`);
    const guestMatters = new MattersClient(
      new PierClient({ baseUrl: daemonUrl, token: guestAuth.token }),
    );
    await assert.rejects(() => guestMatters.reorderMatters([localM2.id, localM1.id]), {
      status: 403,
    });
  }
});

test('SQLite migration adds sort_order column cleanly to legacy matters.sqlite databases', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-matter-order-legacy-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));

  const dbPath = join(dir, 'matters.sqlite');
  const legacyDb = new DatabaseSync(dbPath);
  legacyDb.exec(`CREATE TABLE matters (
    id TEXT PRIMARY KEY,
    parent_id TEXT,
    title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    default_max_auto_rounds INTEGER NOT NULL DEFAULT 20,
    auto_wake_supervisors INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
  legacyDb
    .prepare(
      `INSERT INTO matters(id, parent_id, title, summary, status, default_max_auto_rounds, auto_wake_supervisors, created_at, updated_at)
       VALUES (?, NULL, ?, '', 'active', 20, 1, ?, ?)`,
    )
    .run('legacy-a', 'Legacy Alpha', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
  legacyDb
    .prepare(
      `INSERT INTO matters(id, parent_id, title, summary, status, default_max_auto_rounds, auto_wake_supervisors, created_at, updated_at)
       VALUES (?, NULL, ?, '', 'active', 20, 1, ?, ?)`,
    )
    .run('legacy-b', 'Legacy Beta', '2026-12-02T00:00:00.000Z', '2026-12-05T00:00:00.000Z');
  legacyDb.close();

  const migrated = new MattersStore(dir);
  t.after(() => migrated.close());
  assert.deepEqual(
    migrated.listMatters({ parentId: null }).map((m) => m.id),
    ['legacy-a', 'legacy-b'],
  );
  migrated.reorderMatters(['legacy-b', 'legacy-a']);
  assert.deepEqual(
    migrated.listMatters({ parentId: null }).map((m) => [m.id, m.sortOrder]),
    [
      ['legacy-b', 0],
      ['legacy-a', 1],
    ],
  );
});
