import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { Session } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext, PluginSqlExecutor } from '@ai-pier/core/plugin';
import type { Matter, MatterSessionBinding, MatterWorkspaceSnapshot } from '../src/model.ts';
import { MattersStore, PostgresMattersStore } from '../src/index.ts';
import {
  applyOptimisticMatterOrder,
  compareMattersFixed,
  computeReorderedSiblingIds,
} from '../src/web/matter-order.ts';
import { isActiveCoordinatorSession } from '../src/web/sidebar-model.ts';

function makeMatter(
  id: string,
  title: string,
  createdAt: string,
  opts: { sortOrder?: number; updatedAt?: string } = {},
): Matter {
  return {
    id,
    parentId: null,
    title,
    summary: '',
    status: 'active',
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

test('matter-order pure helpers: compareMattersFixed, computeReorderedSiblingIds, applyOptimisticMatterOrder', () => {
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

  // Explicit sortOrder comes first ascending; unordered items follow by createdAt ascending (ignoring updatedAt!).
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

test('isActiveCoordinatorSession excludes idle workState=done & archived coordinators while surfacing live ones', () => {
  const baseBinding = (workState: MatterSessionBinding['workState']): MatterSessionBinding => ({
    sessionId: 's-1',
    matterId: 'm-1',
    role: 'coordinator',
    contextMode: 'collaborate',
    workState,
    joinedAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
  });
  const idle = makeSession('s-1', 'idle');
  const running = makeSession('s-1', 'running');
  const attention = makeSession('s-1', 'waiting-approval');
  const emptyNeedsHuman = new Set<string>();

  assert.equal(
    isActiveCoordinatorSession(idle, baseBinding('active'), undefined, emptyNeedsHuman),
    true,
  );
  assert.equal(
    isActiveCoordinatorSession(idle, baseBinding('done'), undefined, emptyNeedsHuman),
    false,
  );
  assert.equal(
    isActiveCoordinatorSession(idle, baseBinding('archived'), undefined, emptyNeedsHuman),
    false,
  );
  // A done coordinator that resumes running or enters attention surfaces back into active leads.
  assert.equal(
    isActiveCoordinatorSession(running, baseBinding('done'), undefined, emptyNeedsHuman),
    true,
  );
  assert.equal(
    isActiveCoordinatorSession(attention, baseBinding('done'), undefined, emptyNeedsHuman),
    true,
  );
  // Archived coordinator stays excluded even if session activity changes.
  assert.equal(
    isActiveCoordinatorSession(running, baseBinding('archived'), undefined, emptyNeedsHuman),
    false,
  );
});

test('Matter sortOrder: SQLite and PostgreSQL (PGlite) migration v17 & reorderMatters parity', async (t) => {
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

    const listedAfter = await store.listMatters({ parentId: null });
    assert.deepEqual(
      listedAfter.map((m) => m.id),
      [c.id, a.id, b.id],
    );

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

    // Rejects cross-parent mix, duplicates, empty array, and unknown IDs.
    const sub = await store.createMatter({ title: 'Child of A', parentId: a.id });
    await assert.rejects(async () => await store.reorderMatters([a.id, sub.id]), {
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

  // Reopen a brand-new MattersStore instance on the same SQLite file to verify durable persistence.
  const reopened = new MattersStore(dir);
  t.after(() => reopened.close());
  const persisted = reopened.listMatters({ parentId: null });
  assert.equal(persisted[0]?.title, 'Second Created');
  assert.equal(persisted[0]?.sortOrder, 0);
  assert.equal(persisted[1]?.title, 'First Created');
  assert.equal(persisted[1]?.sortOrder, 1);
  assert.equal(persisted[2]?.title, 'Third Created');
  assert.equal(persisted[2]?.sortOrder, 2);
  assert.equal(persisted[3]?.title, 'Fourth Created');
  assert.equal(persisted[3]?.sortOrder, undefined);
});

test('SQLite migration adds sort_order column cleanly to legacy matters.sqlite databases', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-matter-order-legacy-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));

  // Seed a minimal legacy `matters` table without `sort_order`.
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
