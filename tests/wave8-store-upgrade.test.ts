import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import type { Detail, PierEvent, Session, SessionList } from '../packages/core/src/index.ts';
import type { PierPluginServerHost, PluginRuntimeRoot } from '../packages/core/src/plugin.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { BoundedEventDispatcher } from '../apps/daemon/src/observation-budget/event-dispatcher.ts';
import { ObservationReadBudget } from '../apps/daemon/src/observation-budget/read-budget.ts';
import { TieredPendingBackfill } from '../apps/daemon/src/observation-budget/tiered-backfill.ts';
import { raceWithTimeout } from '../apps/daemon/src/observer-backfill.ts';
import { SessionDirectory } from '../apps/daemon/src/session-directory.ts';
import type {
  EventStorage,
  PublishedCatalogSnapshot,
} from '../apps/daemon/src/storage/event-types.ts';
import { resolveWave8EventBridge } from '../apps/daemon/src/storage/observation/pending-tiers.ts';
import { ensurePostgresWave8EventSchema } from '../apps/daemon/src/storage/observation/postgres-source-health.ts';
import { migratePostgresSummaryFormat } from '../apps/daemon/src/storage/observation/postgres-summary-migration.ts';
import { PostgresEventStorage } from '../apps/daemon/src/storage/postgres-events.ts';
import { createSessionSearchCoordinator } from '../apps/daemon/src/storage/session-search-backfill.ts';
import { SqliteSessionSearchIndex } from '../apps/daemon/src/storage/session-search-index.ts';
import { asEventStorage } from '../apps/daemon/src/storage/sqlite.ts';
import { UsageCollector } from '../plugins/usage/src/collector.ts';
import { UsageScanInventory } from '../plugins/usage/src/inventory/scan-inventory.ts';
import { UsageStore } from '../plugins/usage/src/store.ts';
import {
  createMockDirectoryService,
  createPgliteEventFixture,
  generateCatalogSessions,
  GENERIC_AGENTS,
  seedV01651SqliteDir,
} from './fixtures/wave8-store/store-fixtures.ts';

test('O1-SQLite: 3,000-session v0.16.51 -> current migration produces 0 false session.updated, 0 false pending, and idempotent restart', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-wave8-o1-sqlite-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sessions = generateCatalogSessions(3_000, {
    withDeviceVariants: true,
    withArchivedVariants: true,
  });
  seedV01651SqliteDir(dir, sessions);

  const store = new EventStore(dir);
  try {
    assert.equal(store.summaryMigrationStats.completed, true);
    assert.equal(store.summaryMigrationStats.migrated, 3_000);
    assert.equal(store.summaryMigrationStats.unmatched, 0);
    assert.ok(store.summaryMigrationStats.batches >= 24, 'migration must run in <=128-row batches');

    const emitted: PierEvent[] = [];
    const off = store.subscribe(({ event }) => emitted.push(event));
    const revBefore = store.directoryRevision();
    store.catalog({ sessions, issues: [] }, () => true, [...GENERIC_AGENTS], {
      mode: 'reconcile',
      request: 2,
    });
    off();

    assert.equal(
      emitted.filter((e) => e.type === 'session.updated').length,
      0,
      'first catalog scan after v0.16.51 migration must emit 0 false session.updated events',
    );
    assert.equal(store.pending().length, 0, 'migration must leave 0 false pending=1 rows');
    assert.equal(
      store.directoryRevision(),
      revBefore,
      'unchanged catalog must not bump directory_revision',
    );
  } finally {
    store.close();
  }

  // Second restart must skip migration completely (0 rows migrated).
  const reopened = new EventStore(dir);
  try {
    assert.equal(reopened.summaryMigrationStats.skippedAlreadyCurrent, true);
    assert.equal(reopened.summaryMigrationStats.migrated, 0);
  } finally {
    reopened.close();
  }

  // Unknown future summary_format must fail explicitly on startup.
  const futureDir = await mkdtemp(join(tmpdir(), 'pier-wave8-o1-future-'));
  t.after(() => rm(futureDir, { recursive: true, force: true }));
  seedV01651SqliteDir(futureDir, sessions.slice(0, 5), { summaryFormatOverride: '99' });
  assert.throws(() => new EventStore(futureDir), /Unsupported future summary_format version 99/);
});

test('O1-PG: PGlite v0.16.51 migration crash-resumes monotonically, blocks incomplete publication, and rejects unknown future version', async (t) => {
  const fixture = await createPgliteEventFixture('pier_wave8_o1');
  t.after(() => fixture.close());

  const sessions = generateCatalogSessions(320, {
    withDeviceVariants: true,
    withArchivedVariants: true,
  });
  await fixture.seedV01651(sessions);
  await ensurePostgresWave8EventSchema(fixture.runner, fixture.tables);

  // Simulate crash after 2 batches of 64 rows (128 rows migrated, cursor persisted).
  const partial = await migratePostgresSummaryFormat(fixture.runner, fixture.tables, {
    batchSize: 64,
    maxBatches: 2,
  });
  assert.equal(partial.completed, false);
  assert.equal(partial.migrated, 128);
  assert.equal(partial.batches, 2);

  // Attempting to publish catalog before migration completes MUST fail closed.
  const unready = new PostgresEventStorage(fixture.runner, fixture.tables);
  await assert.rejects(
    unready.catalog({ sessions, issues: [] }, () => true, [...GENERIC_AGENTS], {
      mode: 'reconcile',
      request: 2,
    }),
    /summary_format migration is incomplete/,
  );

  // Restart / init() resumes cleanly from saved cursor and finishes remaining 192 rows.
  const storage = await fixture.openStorage();
  try {
    assert.equal(storage.summaryMigrationStats?.completed, true);
    assert.equal(storage.summaryMigrationStats?.migrated, 320);

    const emitted: PierEvent[] = [];
    storage.subscribe(({ event }) => emitted.push(event));
    await storage.catalog({ sessions, issues: [] }, () => true, [...GENERIC_AGENTS], {
      mode: 'reconcile',
      request: 2,
    });
    assert.equal(emitted.filter((e) => e.type === 'session.updated').length, 0);
    assert.equal((await storage.pending()).length, 0);
  } finally {
    await storage.close();
  }

  // Unknown future version fails explicitly on PG init().
  await fixture.runner.query(
    `INSERT INTO ${fixture.tables.settings} (key, value) VALUES ('summary_format', '99')
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
  );
  await assert.rejects(fixture.openStorage(), /Unsupported future summary_format version 99/);
});

test('O2: real downtime diffs, archive-only single emission with deterministic boolean, and bounded microbatch dispatcher', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-wave8-o2-diffs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const initial = generateCatalogSessions(3_000, { withDeviceVariants: true });
  seedV01651SqliteDir(dir, initial);
  const store = new EventStore(dir);
  t.after(() => store.close());

  // Build mutated catalog: 30 title edits, 10 archive-only toggles, 5 removals, 5 additions.
  const nextSessions: Session[] = initial.slice(0, 2_995).map((s, idx) => {
    if (idx < 30) {
      return { ...s, title: `${s.title} [edited]`, updatedAt: '2026-12-25T10:00:00.000Z' };
    }
    if (idx >= 30 && idx < 40) {
      return { ...s, archived: true };
    }
    return s;
  });
  for (let i = 0; i < 5; i += 1) {
    nextSessions.push({
      id: `codex.source-a.added-${i}`,
      nativeId: `added-${i}`,
      agent: 'codex',
      title: `Added ${i}`,
      cwd: '/workspace/source-a',
      updatedAt: '2026-12-25T10:05:00.000Z',
      activity: { state: 'idle' },
    });
  }

  const emitted: PierEvent[] = [];
  const off = store.subscribe(({ event }) => emitted.push(event));
  store.catalog({ sessions: nextSessions, issues: [] }, () => true, [...GENERIC_AGENTS], {
    mode: 'reconcile',
    request: 2,
  });

  const updated = emitted.filter((e) => e.type === 'session.updated');
  const discovered = emitted.filter((e) => e.type === 'session.discovered');
  const removed = emitted.filter((e) => e.type === 'session.removed');

  assert.equal(updated.length, 40, 'must emit exactly 30 title updates + 10 archive-only updates');
  assert.equal(discovered.length, 5);
  assert.equal(removed.length, 5);

  const archiveOnlyIds = new Set(initial.slice(30, 40).map((s) => s.id));
  for (const ev of updated) {
    const payload = ev.payload as { archived?: unknown } | undefined;
    if (archiveOnlyIds.has(ev.sessionId)) {
      assert.equal(
        payload?.archived,
        true,
        'archive-only change must carry deterministic archived=true',
      );
    } else {
      assert.equal(
        payload?.archived,
        undefined,
        'unknown archived state must never be forged as false',
      );
    }
  }

  // Second identical catalog pass must emit 0 duplicate updates (archive-only emitted once and only once).
  emitted.length = 0;
  store.catalog({ sessions: nextSessions, issues: [] }, () => true, [...GENERIC_AGENTS], {
    mode: 'reconcile',
    request: 3,
  });
  off();
  assert.equal(emitted.filter((e) => e.type === 'session.updated').length, 0);

  // Verify BoundedEventDispatcher microbatching (<=64 items/slice) and zero terminal drops over 3,000 bursts.
  const delivered: PierEvent[] = [];
  let activeDeliveries = 0;
  let peakDeliveries = 0;
  const dispatcher = new BoundedEventDispatcher({
    maxItemsPerSlice: 64,
    maxSliceMs: 4,
    coalesceWatermark: 5_000,
    deliver: (row) => {
      activeDeliveries += 1;
      peakDeliveries = Math.max(peakDeliveries, activeDeliveries);
      delivered.push(row.event);
      activeDeliveries -= 1;
    },
  });
  for (let i = 0; i < 3_000; i += 1) {
    dispatcher.enqueue({
      cwd: '/workspace/source-a',
      event: {
        cursor: i + 1,
        sessionId: `codex.source-a.s-${i}`,
        agent: 'codex',
        observedAt: '2026-12-25T10:10:00.000Z',
        source: 'snapshot',
        type: 'session.updated',
      },
    });
  }
  for (let i = 0; i < 5; i += 1) {
    dispatcher.enqueue({
      cwd: '/workspace/source-a',
      event: {
        cursor: 3_001 + i,
        sessionId: `codex.source-a.term-${i}`,
        agent: 'codex',
        observedAt: '2026-12-25T10:10:01.000Z',
        source: 'native',
        type: 'turn.completed',
        turnId: `t-${i}`,
      },
    });
  }
  await dispatcher.drain();
  const stats = dispatcher.stats();
  assert.equal(delivered.length, 3_005);
  assert.equal(delivered.filter((e) => e.type === 'turn.completed').length, 5);
  assert.ok(
    stats.slices >= 47,
    `expected >= 47 bounded slices for 3,005 events, got ${stats.slices}`,
  );
  assert.equal(peakDeliveries, 1);
  dispatcher.close();
});

test('O2-SessionDirectory: 12 / 100 / 3,000 concurrent reads perform <=1 full catalogAfter materialization with isolation & monotonic guards', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-wave8-o2-dir-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sessions = generateCatalogSessions(3_000);
  seedV01651SqliteDir(dir, sessions);
  const store = new EventStore(dir);
  t.after(() => store.close());

  const baseStorage = asEventStorage(store);
  let fullMaterializations = 0;
  let injectedDelayMs = 5;
  const spiedEvents: EventStorage = {
    ...baseStorage,
    async catalogAfter(revision: number): Promise<PublishedCatalogSnapshot | undefined> {
      if (injectedDelayMs > 0) await delay(injectedDelayMs);
      const snap = await baseStorage.catalogAfter(revision);
      if (snap) fullMaterializations += 1;
      return snap;
    },
  };

  for (const concurrency of [12, 100, 3_000]) {
    fullMaterializations = 0;
    const service = createMockDirectoryService();
    const directory = new SessionDirectory(
      spiedEvents,
      service,
      new AbortController().signal,
      undefined,
      { readyTimeoutMs: 5_000, pollIntervalMs: 10 },
    );

    const results = await Promise.all(Array.from({ length: concurrency }, () => directory.read(0)));
    assert.equal(
      fullMaterializations,
      1,
      `concurrency=${concurrency}: underlying catalogAfter must materialize <= 1 time`,
    );
    assert.equal(results.length, concurrency);
    assert.equal(results[0]!.sessions.length, 3_000);

    // Mutating one caller's returned array must NEVER affect sibling callers or internal cache.
    results[0]!.sessions.pop();
    assert.equal(results[1]!.sessions.length, 3_000);
  }

  // Higher minimumRequest MUST NOT be satisfied by an in-flight read(0) at completed=1.
  injectedDelayMs = 0;
  const service = createMockDirectoryService();
  const directory = new SessionDirectory(
    spiedEvents,
    service,
    new AbortController().signal,
    undefined,
    { readyTimeoutMs: 80, pollIntervalMs: 15 },
  );
  const [fresh0, stale99] = await Promise.all([directory.read(0), directory.read(99)]);
  assert.equal(fresh0.catalog.refreshState, undefined);
  assert.equal(stale99.catalog.refreshState, 'stale');
});

test('O3: 2,602 legacy pending rows prioritize foreground without wiping unknowns, CAS protects generation, and search/observer budgets cap memory & concurrency', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-wave8-o3-pending-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sessions = generateCatalogSessions(2_608);
  const legacyPendingIds = new Set(sessions.slice(0, 2_602).map((s) => s.id));
  seedV01651SqliteDir(dir, sessions, { pendingIds: legacyPendingIds });

  const store = new EventStore(dir);
  t.after(() => store.close());

  // Mark 3 sessions as active (running) and 3 as explicit_mutation (history_work).
  const activeSessions = sessions.slice(2_602, 2_605).map((s) => ({
    ...s,
    activity: { state: 'running' as const },
  }));
  const explicitIds = sessions.slice(2_605, 2_608).map((s) => s.id);
  for (const s of activeSessions) {
    store.upsertCatalogSession(s);
  }
  for (const id of explicitIds) {
    store.queueHistory(id, 'turn-explicit');
  }

  const summaryBefore = store.pendingSummary();
  assert.equal(summaryBefore.active, 3);
  assert.equal(summaryBefore.explicitMutation, 3);
  assert.equal(
    summaryBefore.backgroundHistory,
    2_602,
    'legacy unknown pending rows must NOT be wiped',
  );

  const bridge = resolveWave8EventBridge(asEventStorage(store));
  assert.ok(bridge, 'SQLite Wave 8 bridge must resolve through asEventStorage');

  const tiered = new TieredPendingBackfill();
  const visitedPass1: string[] = [];
  const res1 = await tiered.runPass({
    bridge,
    excluded: new Set(),
    maxPerPass: 6,
    maxBudgetMs: 1_500,
    isClosed: () => false,
    hasUrgentWork: () => false,
    isRemote: () => false,
    collectOne: async (id) => {
      visitedPass1.push(id);
      const s = sessions.find((item) => item.id === id)!;
      const work = store.historyWork(id);
      store.detail(
        {
          session: { ...s, activity: { state: 'idle' } },
          access: { mode: 'read-only', reason: 'test' },
          acceptsImages: false,
          messages: [],
        },
        undefined,
        work,
      );
      return true;
    },
    flushNativeIfPending: async () => {},
  });
  assert.equal(res1.processedByTier.active, 3, 'all 3 active sessions must run first');
  assert.equal(
    res1.processedByTier.explicit_mutation,
    3,
    'all 3 explicit mutations must run before background',
  );
  assert.equal(res1.processedByTier.background_history, 0);
  assert.deepEqual(new Set(visitedPass1.slice(0, 3)), new Set(activeSessions.map((s) => s.id)));

  // Next pass runs background_history in round-robin order across all 3 agents.
  const visitedBgAgents: string[] = [];
  const res2 = await tiered.runPass({
    bridge,
    excluded: new Set(),
    maxPerPass: 6,
    maxBudgetMs: 1_500,
    isClosed: () => false,
    hasUrgentWork: () => false,
    isRemote: () => false,
    collectOne: async (id) => {
      visitedBgAgents.push(id.split('.')[0]!);
      return true;
    },
    flushNativeIfPending: async () => {},
  });
  assert.equal(res2.processedByTier.background_history, 6);
  assert.equal(
    new Set(visitedBgAgents).size,
    3,
    'background round-robin must serve all 3 sources fairly instead of starving behind one source',
  );

  // CAS pending_generation: stale work MUST NOT clear a newer pending task.
  const casId = sessions[0]!.id;
  store.queueHistory(casId, 'turn-1');
  const staleWork = store.historyWork(casId);
  store.queueHistory(casId, 'turn-2');
  store.detail(
    {
      session: sessions[0]!,
      access: { mode: 'read-only', reason: 'test' },
      acceptsImages: false,
      messages: [],
    },
    undefined,
    staleWork,
  );
  assert.ok(
    store.pending().includes(casId),
    'stale detail() must NOT clear newer pending_generation',
  );
  const freshWork = store.historyWork(casId);
  store.detail(
    {
      session: sessions[0]!,
      access: { mode: 'read-only', reason: 'test' },
      acceptsImages: false,
      messages: [],
    },
    undefined,
    freshWork,
  );
  assert.ok(
    !store.pending().includes(casId),
    'matching pending_generation detail() clears pending',
  );

  // Search queue cap <= 128 under 3,000 event burst + shared ObservationReadBudget <= 2 (search <= 1).
  const searchDir = await mkdtemp(join(tmpdir(), 'pier-wave8-o3-search-'));
  t.after(() => rm(searchDir, { recursive: true, force: true }));
  const searchStorage = new SqliteSessionSearchIndex(searchDir);
  const service = createMockDirectoryService({
    readBoundedLocal: async (id): Promise<Detail> => ({
      session: sessions.find((s) => s.id === id) ?? sessions[0]!,
      access: { mode: 'read-only', reason: 'test' },
      acceptsImages: false,
      messages: [],
    }),
  });
  const directory = new SessionDirectory(store, service, new AbortController().signal);
  const coordinator = createSessionSearchCoordinator({
    storage: searchStorage,
    ownsStorage: true,
    service,
    directory,
    events: asEventStorage(store),
    initialDelayMs: null,
    debounceMs: 60_000,
    runningDebounceMs: 60_000,
  });
  t.after(() => coordinator.close());
  coordinator.start();
  for (let i = 0; i < 3_000; i += 1) {
    coordinator.notifySessionActivity(`codex.source-a.burst-${i}`);
  }
  const qStats = coordinator.getQueueStats?.();
  assert.ok(qStats);
  assert.ok(
    qStats.peakQueuedIds <= 128 && qStats.queuedIds <= 128,
    `resident search queue must stay <= 128 under 3k burst (peak=${qStats.peakQueuedIds})`,
  );
  assert.equal(qStats.overflowPending, true, 'overflow beyond 128 must set durable catch-up flag');

  // ObservationReadBudget enforces combined <= 2, search <= 1, and timeout never frees slot early.
  const budget = new ObservationReadBudget();
  let releaseSlow!: () => void;
  const slowRead = budget.run(
    'observer',
    () =>
      new Promise<string>((resolve) => {
        releaseSlow = () => resolve('late-done');
      }),
  );
  await assert.rejects(
    raceWithTimeout(slowRead, 20, () => new Error('timeout')),
    /timeout/,
  );
  assert.equal(
    budget.stats().activeTotal,
    1,
    'timed-out read must hold its concurrency slot until real I/O settles',
  );
  const jobs = [
    ...Array.from({ length: 6 }, () =>
      budget.run('search', async () => {
        await delay(5);
        return 's';
      }),
    ),
    ...Array.from({ length: 6 }, () =>
      budget.run('observer', async () => {
        await delay(5);
        return 'o';
      }),
    ),
  ];
  await delay(25);
  releaseSlow();
  await Promise.all([slowRead, ...jobs]);
  assert.ok(budget.stats().peakTotal <= 2, `peakTotal=${budget.stats().peakTotal} must be <= 2`);
  assert.ok(budget.stats().peakSearch <= 1, `peakSearch=${budget.stats().peakSearch} must be <= 1`);
});

test('O5-A3: detail() writes unified upsert changelog (no floor jump), source_health requires 2 complete healthy scans (SQLite + PGlite), and usage incremental scan avoids full walks', async (t) => {
  // Part A: SQLite + PGlite detail() unified changelog & source_health 2-scan hysteresis.
  const dir = await mkdtemp(join(tmpdir(), 'pier-wave8-a3-sqlite-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pgFixture = await createPgliteEventFixture('pier_wave8_a3');
  t.after(() => pgFixture.close());

  const codexSession: Session = {
    id: 'codex.source-a.s1',
    nativeId: 's1',
    agent: 'codex',
    title: 'Original Title',
    cwd: '/workspace/source-a',
    updatedAt: '2026-12-25T09:00:00.000Z',
    activity: { state: 'idle' },
  };
  const claudeSession: Session = {
    id: 'claude.source-b.s2',
    nativeId: 's2',
    agent: 'claude',
    title: 'Claude Session',
    cwd: '/workspace/source-b',
    updatedAt: '2026-12-25T09:00:00.000Z',
    activity: { state: 'idle' },
  };

  async function assertBackendA3(
    label: string,
    store: Required<
      Pick<
        EventStorage,
        'catalog' | 'detail' | 'directoryRevision' | 'catalogChangesSince' | 'sourceHealth'
      >
    >,
  ) {
    await store.catalog(
      { sessions: [codexSession, claudeSession], issues: [] },
      () => true,
      ['codex', 'claude'],
      { mode: 'reconcile', request: 1 },
    );
    const rev1 = await store.directoryRevision();

    // detail() with updated summary MUST commit an incremental upsert row (NOT bump floor!).
    const detailUpdated: Detail = {
      session: { ...codexSession, title: 'Updated via Detail' },
      access: { mode: 'read-only', reason: 'test' },
      acceptsImages: false,
      messages: [],
    };
    await store.detail(detailUpdated);
    const rev2 = await store.directoryRevision();
    assert.ok(rev2 > rev1, `${label}: detail() summary change must advance directory_revision`);
    const patch = await store.catalogChangesSince(rev1);
    assert.equal(
      patch.fullSyncRequired,
      false,
      `${label}: detail() must NOT break catalog.patch floor`,
    );
    assert.equal(patch.changes.length, 1);
    assert.equal(patch.changes[0]!.op, 'upsert');
    assert.equal(patch.changes[0]!.sessionId, codexSession.id);

    // Identical detail() must NOT bump directory_revision.
    await store.detail(detailUpdated);
    assert.equal(
      await store.directoryRevision(),
      rev2,
      `${label}: unchanged detail() must not bump directory_revision`,
    );

    // Single-source failure on claude immediately marks degraded.
    const claudeFailIssue = {
      agent: 'claude' as const,
      code: 'source_timeout',
      severity: 'error' as const,
      message: 'source timed out',
    };
    await store.catalog(
      { sessions: [detailUpdated.session], issues: [claudeFailIssue] },
      () => true,
      ['codex', 'claude'],
      { mode: 'reconcile', request: 2 },
    );
    const revAfterFail = await store.directoryRevision();
    const healthAfterFail = (await store.sourceHealth!()).find((h) => h.sourceKey === 'claude');
    assert.equal(
      healthAfterFail?.status,
      'degraded',
      `${label}: first failure marks degraded immediately`,
    );

    // v1 reader sees fullSyncRequired=true on source.status; v2 reader gets sourceStatuses incrementally!
    const v1Delta = await store.catalogChangesSince(rev2);
    assert.equal(
      v1Delta.fullSyncRequired,
      true,
      `${label}: v1 reader must not swallow source.status`,
    );
    const v2Delta = await store.catalogChangesSince(rev2, undefined, { includeSourceStatus: true });
    assert.equal(
      v2Delta.fullSyncRequired,
      false,
      `${label}: v2 reader consumes source.status incrementally`,
    );
    assert.equal(v2Delta.sourceStatuses?.length, 1);
    assert.equal(v2Delta.sourceStatuses?.[0]?.status.status, 'degraded');

    // Flap sequence: 1 ok -> fail -> 1 ok -> partial(indexed) -> must stay degraded with 0 floor jumps for healthy codex upserts!
    await store.catalog(
      {
        sessions: [{ ...detailUpdated.session, title: 'Codex Healthy Update 1' }, claudeSession],
        issues: [],
      },
      () => true,
      ['codex', 'claude'],
      { mode: 'reconcile', request: 3 },
    );
    const revAfterFlapOk1 = await store.directoryRevision();
    assert.equal(
      (await store.sourceHealth!()).find((h) => h.sourceKey === 'claude')?.status,
      'degraded',
      `${label}: single healthy scan must NOT recover degraded source`,
    );
    const healthyPatch = await store.catalogChangesSince(revAfterFail, undefined, {
      includeSourceStatus: true,
    });
    assert.equal(
      healthyPatch.fullSyncRequired,
      false,
      `${label}: healthy source upsert during degraded peer must keep catalog.patch unbroken`,
    );
    assert.equal(
      healthyPatch.changes.some((c) => c.sessionId === codexSession.id),
      true,
    );

    // Fail again -> still degraded (failureCount increments, no false recovery).
    await store.catalog(
      {
        sessions: [{ ...detailUpdated.session, title: 'Codex Healthy Update 1' }],
        issues: [claudeFailIssue],
      },
      () => true,
      ['codex', 'claude'],
      { mode: 'reconcile', request: 4 },
    );
    // 1st complete healthy scan -> still degraded.
    await store.catalog(
      {
        sessions: [{ ...detailUpdated.session, title: 'Codex Healthy Update 1' }, claudeSession],
        issues: [],
      },
      () => true,
      ['codex', 'claude'],
      { mode: 'reconcile', request: 5 },
    );
    // Partial (indexed) scan does NOT count as 2nd complete scan!
    await store.catalog(
      {
        sessions: [{ ...detailUpdated.session, title: 'Codex Healthy Update 1' }, claudeSession],
        issues: [],
      },
      () => true,
      ['codex', 'claude'],
      { mode: 'indexed', request: 6 },
    );
    assert.equal(
      (await store.sourceHealth!()).find((h) => h.sourceKey === 'claude')?.status,
      'degraded',
      `${label}: partial indexed scan must not complete recovery`,
    );

    // Out-of-order older scanSeq (request: 3 < 6) is ignored.
    await store.catalog(
      {
        sessions: [{ ...detailUpdated.session, title: 'Codex Healthy Update 1' }, claudeSession],
        issues: [],
      },
      () => true,
      ['codex', 'claude'],
      { mode: 'reconcile', request: 3 },
    );
    assert.equal(
      (await store.sourceHealth!()).find((h) => h.sourceKey === 'claude')?.status,
      'degraded',
      `${label}: out-of-order scanSeq must not recover degraded source`,
    );

    // 2nd consecutive independent complete healthy scan (request: 7) confirms recovery!
    const revBeforeRecover = await store.directoryRevision();
    await store.catalog(
      {
        sessions: [{ ...detailUpdated.session, title: 'Codex Healthy Update 1' }, claudeSession],
        issues: [],
      },
      () => true,
      ['codex', 'claude'],
      { mode: 'reconcile', request: 7 },
    );
    assert.equal(
      (await store.sourceHealth!()).find((h) => h.sourceKey === 'claude')?.status,
      'healthy',
      `${label}: 2nd consecutive complete healthy scan must confirm recovery`,
    );
    const recoverDelta = await store.catalogChangesSince(revBeforeRecover, undefined, {
      includeSourceStatus: true,
    });
    assert.equal(recoverDelta.fullSyncRequired, false);
    assert.equal(recoverDelta.sourceStatuses?.[0]?.status.status, 'healthy');
    assert.ok(revAfterFlapOk1 > revAfterFail);
  }

  const sqliteStore = new EventStore(dir);
  try {
    const sqliteStorage = asEventStorage(sqliteStore);
    const sqliteBridge = resolveWave8EventBridge(sqliteStorage);
    assert.ok(sqliteBridge, 'SQLite Wave 8 bridge must resolve for A3 checks');
    await assertBackendA3('SQLite', {
      catalog: (...args) => sqliteStorage.catalog(...args),
      detail: (...args) => sqliteStorage.detail(...args),
      directoryRevision: () => sqliteStorage.directoryRevision(),
      catalogChangesSince: (since, limit, opts) =>
        sqliteBridge.catalogChangesSince(since, limit, opts),
      sourceHealth: () => sqliteBridge.sourceHealth(),
    });
    // Verify recovered source_health persists across SQLite restart.
    const persisted = sqliteStore.sourceHealth().find((h) => h.sourceKey === 'claude');
    assert.equal(persisted?.status, 'healthy');
  } finally {
    sqliteStore.close();
  }
  const sqliteReopened = new EventStore(dir);
  try {
    assert.equal(
      sqliteReopened.sourceHealth().find((h) => h.sourceKey === 'claude')?.status,
      'healthy',
    );
  } finally {
    sqliteReopened.close();
  }

  const pgStorage = await pgFixture.openStorage();
  try {
    await assertBackendA3('PGlite', pgStorage);
  } finally {
    await pgStorage.close();
  }

  // Part B: Usage incremental dirty-file scan avoids full-root readdir and redundant listSessions().
  const usageDir = await mkdtemp(join(tmpdir(), 'pier-wave8-usage-inc-'));
  t.after(() => rm(usageDir, { recursive: true, force: true }));
  const claudeRoot = join(usageDir, 'claude-root');
  const projDir = join(claudeRoot, 'projects', 'demo');
  await mkdir(projDir, { recursive: true });
  for (let i = 0; i < 20; i += 1) {
    await writeFile(
      join(projDir, `sess-${i}.jsonl`),
      JSON.stringify({
        type: 'assistant',
        sessionId: `sess-${i}`,
        cwd: usageDir,
        timestamp: '2026-12-25T08:00:00.000Z',
        message: {
          id: `msg-${i}-1`,
          model: 'claude-sonnet-4-5-20250929',
          usage: { input_tokens: 100, output_tokens: 50 },
        },
      }) + '\n',
    );
  }

  const usageStore = new UsageStore(usageDir);
  t.after(() => usageStore.close());
  let listSessionsCalls = 0;
  const listeners = new Set<(event: PierEvent, meta: { cwd: string }) => void>();
  const root: PluginRuntimeRoot = {
    agent: 'claude',
    label: 'Claude',
    sourcePrefix: 'claude.source-a',
    rootDir: claudeRoot,
    identityNamespace: 'claude',
  };
  const mockHost = {
    stateDir: usageDir,
    listDevices: async () => [
      {
        id: 'local',
        name: 'Local',
        role: 'hub',
        local: true,
        online: true,
        plugins: [],
        capabilities: {},
      },
    ],
    listProviders: () => [],
    listRuntimeRoots: () => [root],
    listSessions: async () => {
      listSessionsCalls += 1;
      return { sessions: [], issues: [] };
    },
    onEvent: (fn: (event: PierEvent, meta: { cwd: string }) => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    log: () => {},
  } as unknown as PierPluginServerHost;

  const collector = new UsageCollector(mockHost, usageStore, {
    debounceMs: 10,
    minEventRescanIntervalMs: 10,
    pollIntervalMs: 0,
    disableStartupScan: true,
  });
  t.after(() => collector.close());
  collector.start();

  // Initial discovery pass scans all 20 files and warms inventory + provider cache.
  const first = await collector.scan();
  assert.equal(first.scannedFiles, 20);
  assert.equal(listSessionsCalls, 1);
  assert.ok((collector.getLastScanMetrics()?.dirWalkCount ?? 0) > 0);

  // Append 1 new call to sess-5.jsonl and fire a local turn.completed event.
  await appendFile(
    join(projDir, 'sess-5.jsonl'),
    JSON.stringify({
      type: 'assistant',
      sessionId: 'sess-5',
      cwd: usageDir,
      timestamp: '2026-12-25T08:05:00.000Z',
      message: {
        id: 'msg-5-2',
        model: 'claude-sonnet-4-5-20250929',
        usage: { input_tokens: 200, output_tokens: 90 },
      },
    }) + '\n',
  );
  for (const fn of listeners) {
    fn(
      {
        cursor: 99,
        sessionId: 'claude.source-a.sess-5',
        agent: 'claude',
        observedAt: '2026-12-25T08:05:01.000Z',
        source: 'native',
        type: 'turn.completed',
        turnId: 't-2',
      },
      { cwd: usageDir },
    );
  }
  const second = await collector.scan();
  const secondMetrics = collector.getLastScanMetrics();
  assert.equal(second.callsUpserted, 1, 'targeted incremental scan must ingest the appended call');
  assert.equal(secondMetrics?.mode, 'targeted', 'dirty local event must run targeted scan');
  assert.equal(secondMetrics?.dirWalkCount, 0, 'targeted scan must perform 0 directory walks');
  assert.equal(secondMetrics?.statCount, 1, 'targeted scan must stat only the 1 dirty file');
  assert.equal(
    listSessionsCalls,
    1,
    'warm provider cache must avoid redundant host.listSessions()',
  );
  assert.equal(
    usageStore.getDeviceSyncState('local')?.filesTracked,
    20,
    'targeted partial scan must preserve full filesTracked count and never infer deletions',
  );
});

test('P0-4: truncated tail window detail() reuses stored marks as before (0 duplicate events, 0 historical removals) on SQLite + PGlite', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-r1-p04-sqlite-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pgFixture = await createPgliteEventFixture('pier_r1_p04');
  t.after(() => pgFixture.close());

  const session: Session = {
    id: 'codex.source-a.long-sess',
    nativeId: 'long-sess',
    agent: 'codex',
    title: 'Long Session',
    cwd: '/workspace/source-a',
    updatedAt: '2026-12-25T10:00:00.000Z',
    activity: { state: 'idle' },
  };
  const historicalMessages = [
    {
      id: 'm1',
      turnId: 't1',
      role: 'user' as const,
      text: 'old-1',
      at: '2026-12-25T09:00:00.000Z',
    },
    {
      id: 'm2',
      turnId: 't1',
      role: 'assistant' as const,
      text: 'ans-1',
      at: '2026-12-25T09:01:00.000Z',
    },
  ];
  const tailMessages = [
    {
      id: 'm3',
      turnId: 't2',
      role: 'user' as const,
      text: 'tail-u',
      at: '2026-12-25T09:50:00.000Z',
    },
    {
      id: 'm4',
      turnId: 't2',
      role: 'assistant' as const,
      text: 'tail-tool',
      at: '2026-12-25T09:51:00.000Z',
      presentation: {
        kind: 'tool' as const,
        name: 'bash',
        callId: 'c1',
        status: 'completed' as const,
      },
    },
  ];

  async function verifyTruncatedWindow(
    label: string,
    store: Pick<EventStorage, 'catalog' | 'detail' | 'subscribe'>,
    countMarks: () => Promise<number>,
  ) {
    await store.catalog({ sessions: [session], issues: [] }, () => true, ['codex'], {
      mode: 'reconcile',
      request: 1,
    });
    // Initial full observation populates marks for both historical (t1) and tail (t2) turns.
    await store.detail({
      session,
      access: { mode: 'reply' },
      acceptsImages: false,
      turns: [
        { id: 't1', status: 'completed' },
        { id: 't2', status: 'completed' },
      ],
      messages: [...historicalMessages, ...tailMessages],
    });
    assert.equal(await countMarks(), 4, `${label}: initial full detail seeds 4 marks`);

    // Repeated truncated tail observation with identical tail messages must emit ZERO message/tool/removal events.
    const emitted: PierEvent[] = [];
    const off = store.subscribe(({ event }) => emitted.push(event));
    await store.detail({
      session,
      access: { mode: 'reply' },
      acceptsImages: false,
      history: { before: 'cursor-t1' },
      turns: [{ id: 't2', status: 'completed' }],
      messages: tailMessages,
    });
    assert.equal(
      emitted.filter(
        (e) =>
          e.type === 'message.added' ||
          e.type === 'message.updated' ||
          e.type === 'message.removed' ||
          e.type.startsWith('tool.') ||
          e.type === 'context.compacted',
      ).length,
      0,
      `${label}: unchanged truncated window must emit 0 message/tool/compaction events`,
    );
    assert.equal(await countMarks(), 4, `${label}: historical marks outside window must survive`);

    // Updating 1 tail message in truncated window emits message.updated (NOT message.added).
    emitted.length = 0;
    await store.detail({
      session,
      access: { mode: 'reply' },
      acceptsImages: false,
      history: { before: 'cursor-t1' },
      turns: [{ id: 't2', status: 'completed' }],
      messages: [{ ...tailMessages[0]!, text: 'tail-u-edited' }, tailMessages[1]!],
    });
    off();
    assert.deepEqual(
      emitted.map((e) => e.type),
      ['message.updated'],
      `${label}: edited tail message must emit message.updated using stored before baseline`,
    );
    assert.equal(await countMarks(), 4);
  }

  const sqliteStore = new EventStore(dir);
  try {
    const rawSqlite = new DatabaseSync(join(dir, 'events.sqlite'));
    t.after(() => rawSqlite.close());
    await verifyTruncatedWindow('SQLite', asEventStorage(sqliteStore), async () =>
      Number((rawSqlite.prepare('SELECT COUNT(*) AS cnt FROM marks').get() as { cnt: number }).cnt),
    );
  } finally {
    sqliteStore.close();
  }

  const pgStorage = await pgFixture.openStorage();
  try {
    await verifyTruncatedWindow('PGlite', pgStorage, async () => {
      const res = await pgFixture.runner.query<{ cnt: string | number }>(
        `SELECT COUNT(*) AS cnt FROM ${pgFixture.tables.marks}`,
      );
      return Number(res.rows[0]?.cnt ?? 0);
    });
  } finally {
    await pgStorage.close();
  }
});

test('P0-5: cold-upgrade NULL pending_reason + history_work is never dropped by SQL three-valued logic (SQLite + PGlite)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-r1-p05-sqlite-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pgFixture = await createPgliteEventFixture('pier_r1_p05');
  t.after(() => pgFixture.close());

  const legacySession: Session = {
    id: 'codex.source-a.legacy-hw',
    nativeId: 'legacy-hw',
    agent: 'codex',
    title: 'Legacy History Work Session',
    cwd: '/workspace/source-a',
    updatedAt: '2026-12-25T10:00:00.000Z',
    activity: { state: 'idle' },
  };

  async function verifyColdUpgradeHistoryWork(
    label: string,
    store: Required<
      Pick<
        EventStorage,
        | 'epoch'
        | 'pendingPage'
        | 'pendingSummary'
        | 'pendingBackgroundSources'
        | 'sourceHealth'
        | 'catalogChangesSince'
        | 'historyWork'
        | 'detail'
      >
    >,
  ) {
    const summary = await store.pendingSummary();
    assert.equal(summary.explicitMutation, 1, `${label}: summary counts legacy history_work row`);
    assert.equal(summary.total, 1);

    const tier2 = await store.pendingPage({ tier: 'explicit_mutation', limit: 16 });
    assert.deepEqual(
      tier2.map((entry) => entry.id),
      [legacySession.id],
      `${label}: Tier 2 must return pending=1, pending_reason=NULL row with history_work`,
    );

    const bridge = resolveWave8EventBridge(store);
    assert.ok(bridge);
    const tiered = new TieredPendingBackfill();
    const res = await tiered.runPass({
      bridge,
      excluded: new Set(),
      maxPerPass: 4,
      maxBudgetMs: 1_000,
      isClosed: () => false,
      hasUrgentWork: () => false,
      isRemote: () => false,
      collectOne: async (id) => {
        const work = await store.historyWork(id);
        await store.detail(
          {
            session: legacySession,
            access: { mode: 'reply' },
            acceptsImages: false,
            messages: [],
          },
          undefined,
          work,
        );
        return true;
      },
      flushNativeIfPending: async () => {},
    });
    assert.equal(res.processedByTier.explicit_mutation, 1);
    assert.equal(res.hasRemaining, false, `${label}: must drain cleanly without 250ms spin`);
    assert.equal((await store.pendingSummary()).total, 0);
  }

  // SQLite cold upgrade: pending=1, pending_reason=NULL, fresh=0, state='idle', history_work row exists.
  seedV01651SqliteDir(dir, [legacySession], { pendingIds: new Set([legacySession.id]) });
  const rawSqlite = new DatabaseSync(join(dir, 'events.sqlite'));
  rawSqlite
    .prepare('INSERT INTO history_work(session, turn_id, revision) VALUES(?, ?, 1)')
    .run(legacySession.id, 'turn-legacy');
  rawSqlite.close();
  const sqliteStore = new EventStore(dir);
  try {
    const wrapped = asEventStorage(sqliteStore);
    await verifyColdUpgradeHistoryWork('SQLite', wrapped as Required<typeof wrapped>);
  } finally {
    sqliteStore.close();
  }

  // PGlite cold upgrade: pending=TRUE, pending_reason=NULL, fresh=FALSE, state='idle', history_work row exists.
  await pgFixture.seedV01651([legacySession], { pendingIds: new Set([legacySession.id]) });
  await pgFixture.runner.query(
    `INSERT INTO ${pgFixture.tables.historyWork} (session, turn_id, revision) VALUES ($1, $2, 1)`,
    [legacySession.id, 'turn-legacy'],
  );
  const pgStorage = await pgFixture.openStorage();
  try {
    await verifyColdUpgradeHistoryWork('PGlite', pgStorage);
  } finally {
    await pgStorage.close();
  }
});

test('P1-9: BoundedEventDispatcher preserves cursor order on coalescing, asEventStorage forwards incremental event methods/options, and PG observed upsert skips unchanged writes', async (t) => {
  // 1. BoundedEventDispatcher coalescing must preserve monotonic cursor & causal ordering.
  const delivered: PierEvent[] = [];
  const dispatcher = new BoundedEventDispatcher({
    maxItemsPerSlice: 64,
    maxSliceMs: 10,
    coalesceWatermark: 64,
    deliver: (row) => {
      delivered.push(row.event);
    },
  });
  dispatcher.enqueue({
    cwd: '/w',
    event: {
      cursor: 1,
      sessionId: 'codex.s1',
      agent: 'codex',
      observedAt: '2026-12-25T10:00:00.000Z',
      source: 'snapshot',
      type: 'session.updated',
    },
  });
  for (let c = 2; c <= 65; c += 1) {
    dispatcher.enqueue({
      cwd: '/w',
      event:
        c === 30
          ? {
              cursor: c,
              sessionId: 'codex.s1',
              agent: 'codex',
              observedAt: '2026-12-25T10:00:01.000Z',
              source: 'native',
              type: 'turn.completed',
              turnId: 't-30',
            }
          : {
              cursor: c,
              sessionId: `codex.other-${c}`,
              agent: 'codex',
              observedAt: '2026-12-25T10:00:01.000Z',
              source: 'snapshot',
              type: 'session.updated',
            },
    });
  }
  // Enqueue newer session.updated for codex.s1 above watermark -> supersedes cursor 1 and appends at tail (cursor 66).
  dispatcher.enqueue({
    cwd: '/w',
    event: {
      cursor: 66,
      sessionId: 'codex.s1',
      agent: 'codex',
      observedAt: '2026-12-25T10:00:02.000Z',
      source: 'snapshot',
      type: 'session.updated',
    },
  });
  await dispatcher.drain();
  assert.equal(dispatcher.stats().coalesced, 1);
  assert.equal(delivered.length, 65);
  for (let i = 1; i < delivered.length; i += 1) {
    assert.ok(
      delivered[i]!.cursor > delivered[i - 1]!.cursor,
      `cursors must remain strictly monotonic (${delivered[i - 1]!.cursor} -> ${delivered[i]!.cursor})`,
    );
  }
  const s1Events = delivered.filter((e) => e.sessionId === 'codex.s1');
  assert.deepEqual(
    s1Events.map((e) => [e.cursor, e.type]),
    [
      [30, 'turn.completed'],
      [66, 'session.updated'],
    ],
  );
  dispatcher.close();

  // 2. asEventStorage delegates incremental event methods and forwards catalogChangesSince options directly.
  const dir = await mkdtemp(join(tmpdir(), 'pier-r1-p19-sqlite-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sqliteStore = new EventStore(dir);
  t.after(() => sqliteStore.close());
  const wrapped = asEventStorage(sqliteStore);
  const s1: Session = {
    id: 'codex.source-a.s1',
    nativeId: 's1',
    agent: 'codex',
    title: 'Direct Delegation',
    cwd: '/w',
    updatedAt: '2026-12-25T10:00:00.000Z',
    activity: { state: 'idle' },
  };
  await wrapped.catalog({ sessions: [s1], issues: [] }, () => true, ['codex', 'claude'], {
    mode: 'reconcile',
    request: 1,
  });
  const revBeforeFail = await wrapped.directoryRevision();
  await wrapped.catalog(
    {
      sessions: [s1],
      issues: [{ agent: 'claude', code: 'source_timeout', severity: 'error', message: 'timeout' }],
    },
    () => true,
    ['codex', 'claude'],
    { mode: 'reconcile', request: 2 },
  );
  assert.equal(typeof wrapped.sourceHealth, 'function');
  assert.equal(typeof wrapped.pendingPage, 'function');
  assert.equal(typeof wrapped.pendingSummary, 'function');
  assert.equal(typeof wrapped.pendingBackgroundSources, 'function');
  assert.equal(
    (await wrapped.sourceHealth!()).find((h) => h.sourceKey === 'claude')?.status,
    'degraded',
  );
  const deltaWithStatus = await wrapped.catalogChangesSince!(revBeforeFail, undefined, {
    includeSourceStatus: true,
  });
  assert.equal(deltaWithStatus.fullSyncRequired, false);
  assert.equal(deltaWithStatus.sourceStatuses?.[0]?.status.status, 'degraded');

  // 3. PG observed upsert WHERE ... IS DISTINCT FROM guard must not bump pending_generation on unchanged scans.
  const pgFixture = await createPgliteEventFixture('pier_r1_p19');
  t.after(() => pgFixture.close());
  const pgStorage = await pgFixture.openStorage();
  t.after(() => pgStorage.close());
  const runningSession: Session = { ...s1, activity: { state: 'running' } };
  await pgStorage.catalog({ sessions: [runningSession], issues: [] }, () => true, ['codex'], {
    mode: 'reconcile',
    request: 1,
  });
  const gen1 = (await pgStorage.historyWork(runningSession.id)).observedGeneration;
  // Unchanged re-scan via catalog() and upsertCatalogSession() must leave pending_generation untouched!
  await pgStorage.catalog({ sessions: [runningSession], issues: [] }, () => true, ['codex'], {
    mode: 'reconcile',
    request: 2,
  });
  assert.equal(
    (await pgStorage.historyWork(runningSession.id)).observedGeneration,
    gen1,
    'PG catalog() unchanged re-scan must not bump pending_generation',
  );
  await pgStorage.upsertCatalogSession(runningSession);
  assert.equal(
    (await pgStorage.historyWork(runningSession.id)).observedGeneration,
    gen1,
    'PG upsertCatalogSession() unchanged re-scan must not bump pending_generation',
  );
});

test('P1-10: Tier 3 skips backed-off sessions before perSourceQuota (no starvation/spin) and UsageScanInventory shares batch fairly across roots', async () => {
  // 1. Tier 3 backoff fairness & zero hot spin.
  const entries = [
    { id: 'codex.s.01-fail', agent: 'codex' as const },
    { id: 'codex.s.02-fail', agent: 'codex' as const },
    { id: 'codex.s.03-ok', agent: 'codex' as const },
    { id: 'codex.s.04-ok', agent: 'codex' as const },
  ];
  const pendingSet = new Set(entries.map((e) => e.id));
  const bridge = {
    isOpen: () => true,
    pendingPage: async (req: { tier: string; afterId?: string; agent?: string; limit: number }) => {
      if (req.tier !== 'background_history') return [];
      return entries
        .filter(
          (e) =>
            pendingSet.has(e.id) &&
            (!req.agent || e.agent === req.agent) &&
            e.id > (req.afterId ?? ''),
        )
        .slice(0, req.limit)
        .map((e) => ({
          id: e.id,
          agent: e.agent,
          tier: 'background_history' as const,
          reason: 'history_backfill' as const,
          generation: 1,
          updatedAtMs: 0,
        }));
    },
    pendingSummary: async () => {
      const bySource: Record<string, number> =
        pendingSet.size > 0 ? { codex: pendingSet.size } : {};
      return {
        total: pendingSet.size,
        active: 0,
        explicitMutation: 0,
        backgroundHistory: pendingSet.size,
        bySource,
      };
    },
    pendingBackgroundSources: async () => (pendingSet.size > 0 ? ['codex'] : []),
    sourceHealth: async () => [],
    catalogChangesSince: async () => ({
      baseRevision: 0,
      revision: 0,
      fullSyncRequired: false,
      changes: [],
    }),
  };

  const tiered = new TieredPendingBackfill();
  const attemptedPass1: string[] = [];
  const pass1 = await tiered.runPass({
    bridge,
    excluded: new Set(),
    maxPerPass: 2,
    maxBudgetMs: 1_000,
    isClosed: () => false,
    hasUrgentWork: () => false,
    isRemote: () => false,
    collectOne: async (id) => {
      attemptedPass1.push(id);
      if (id.includes('fail')) return false;
      pendingSet.delete(id);
      return true;
    },
    flushNativeIfPending: async () => {},
  });
  assert.deepEqual(attemptedPass1, ['codex.s.01-fail', 'codex.s.02-fail']);
  assert.equal(pass1.hasRemaining, true, 'healthy peers codex.s.03-ok/04-ok remain eligible');

  // Pass 2 must skip backed-off 01-fail & 02-fail BEFORE quota and process both healthy sessions!
  const attemptedPass2: string[] = [];
  const pass2 = await tiered.runPass({
    bridge,
    excluded: new Set(),
    maxPerPass: 2,
    maxBudgetMs: 1_000,
    isClosed: () => false,
    hasUrgentWork: () => false,
    isRemote: () => false,
    collectOne: async (id) => {
      attemptedPass2.push(id);
      if (id.includes('fail')) return false;
      pendingSet.delete(id);
      return true;
    },
    flushNativeIfPending: async () => {},
  });
  assert.deepEqual(attemptedPass2, ['codex.s.03-ok', 'codex.s.04-ok']);
  assert.equal(pass2.hasRemaining, false, 'only backed-off sessions remain -> no hot spin');
  assert.ok(
    pass2.nextRetryAt && pass2.nextRetryAt > Date.now(),
    'nextRetryAt scheduled for backoff',
  );

  // Pass 3 while only backed-off sessions remain must process 0 and keep hasRemaining=false!
  const attemptedPass3: string[] = [];
  const pass3 = await tiered.runPass({
    bridge,
    excluded: new Set(),
    maxPerPass: 2,
    maxBudgetMs: 1_000,
    isClosed: () => false,
    hasUrgentWork: () => false,
    isRemote: () => false,
    collectOne: async (id) => {
      attemptedPass3.push(id);
      return false;
    },
    flushNativeIfPending: async () => {},
  });
  assert.deepEqual(attemptedPass3, []);
  assert.equal(pass3.hasRemaining, false);
  assert.ok(pass3.nextRetryAt && pass3.nextRetryAt > Date.now());

  // 2. UsageScanInventory multi-root batching never starves later roots behind a large roots[0].
  const inventory = new UsageScanInventory({ batchSize: 128 });
  const roots: PluginRuntimeRoot[] = [
    {
      agent: 'claude',
      label: 'Claude',
      sourcePrefix: 'claude.s',
      rootDir: '/r/claude',
      identityNamespace: 'claude',
    },
    {
      agent: 'codex',
      label: 'Codex',
      sourcePrefix: 'codex.s',
      rootDir: '/r/codex',
      identityNamespace: 'codex',
    },
    {
      agent: 'agy',
      label: 'Agy',
      sourcePrefix: 'agy.s',
      rootDir: '/r/agy',
      identityNamespace: 'agy',
    },
  ];
  const mockStore = {};
  const now = 1_700_000_000_000;
  await inventory.planScan(roots, mockStore, { nowMs: now });
  inventory.recordDiscoveredFiles(
    'claude:/r/claude',
    Array.from({ length: 200 }, (_, i) => ({ filePath: `/r/claude/f-${i}.jsonl` })),
  );
  inventory.recordDiscoveredFiles(
    'codex:/r/codex',
    Array.from({ length: 15 }, (_, i) => ({ filePath: `/r/codex/f-${i}.jsonl` })),
  );
  inventory.recordDiscoveredFiles(
    'agy:/r/agy',
    Array.from({ length: 15 }, (_, i) => ({ filePath: `/r/agy/f-${i}.jsonl` })),
  );

  const batched = await inventory.planScan(roots, mockStore, { nowMs: now + 1_000 });
  assert.equal(batched.mode, 'batched');
  const claudeBatch = batched.targetFilesByRoot?.get('claude:/r/claude') ?? [];
  const codexBatch = batched.targetFilesByRoot?.get('codex:/r/codex') ?? [];
  const agyBatch = batched.targetFilesByRoot?.get('agy:/r/agy') ?? [];
  assert.equal(claudeBatch.length + codexBatch.length + agyBatch.length, 128);
  assert.equal(codexBatch.length, 15, 'second root must not be starved behind 200-file first root');
  assert.equal(agyBatch.length, 15, 'third root must not be starved behind 200-file first root');
  assert.equal(claudeBatch.length, 98);

  // Even when batchSize < roots.length, rotation visits all 3 roots across passes.
  const tinyInv = new UsageScanInventory({ batchSize: 2 });
  await tinyInv.planScan(roots, mockStore, { nowMs: now });
  tinyInv.recordDiscoveredFiles('claude:/r/claude', [{ filePath: '/r/claude/a.jsonl' }]);
  tinyInv.recordDiscoveredFiles('codex:/r/codex', [{ filePath: '/r/codex/a.jsonl' }]);
  tinyInv.recordDiscoveredFiles('agy:/r/agy', [{ filePath: '/r/agy/a.jsonl' }]);
  const seenAgents = new Set<string>();
  for (let i = 0; i < 2; i += 1) {
    const plan = await tinyInv.planScan(roots, mockStore, { nowMs: now + 1_000 + i * 1_000 });
    for (const r of plan.roots) seenAgents.add(r.agent);
  }
  assert.deepEqual(seenAgents, new Set(['claude', 'codex', 'agy']));
});

test('P0-3: appendDeviceEvents sanitizes unsafe lastFailure links and credentials on both SQLite and PGlite', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-r1-p03-events-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pgFixture = await createPgliteEventFixture('pier_r1_p03_events');
  t.after(() => pgFixture.close());

  const maliciousRow = {
    cwd: '/w',
    event: {
      cursor: 1,
      sessionId: 'codex.source-a.s1',
      agent: 'codex' as const,
      observedAt: '2026-12-30T00:00:00.000Z',
      type: 'session.activity' as const,
      source: 'snapshot' as const,
      lastFailure: {
        kind: 'auth_required' as const,
        detail:
          'Check https://bob:pass123@auth.example.com/v?code=oauth777#sk-proj-1234567890abcdef',
        links: [
          { url: 'javascript:alert(1)', label: 'XSS' },
          {
            url: 'https://bob:pass123@auth.example.com/v?ok=1&X-Amz-Signature=deadbeef#access_token%3Dleak',
            label: 'Safe',
          },
        ],
        retryable: false,
      },
      payload: {
        lastFailure: {
          kind: 'auth_required' as const,
          detail: 'Check https://bob:pass123@auth.example.com/v?sig=bad',
          links: [{ url: 'javascript:alert(2)' }],
          retryable: false,
        },
      },
    },
  };

  const sqliteStore = new EventStore(dir);
  t.after(() => sqliteStore.close());
  const pgStorage = await pgFixture.openStorage();
  t.after(() => pgStorage.close());

  for (const [label, store] of [
    ['SQLite', asEventStorage(sqliteStore)],
    ['PGlite', pgStorage],
  ] as const) {
    const received: PierEvent[] = [];
    const off = store.subscribe(({ event }) => received.push(event));
    await store.appendDeviceEvents('dev-1', 'epoch-1', [maliciousRow]);
    off();
    assert.equal(received.length, 1, `${label}: event appended`);
    const ev = received[0]!;
    assert.ok(ev.lastFailure);
    assert.ok(!ev.lastFailure.detail.includes('pass123'), `${label}: userinfo redacted`);
    assert.ok(!ev.lastFailure.detail.includes('oauth777'), `${label}: code query redacted`);
    assert.ok(
      !ev.lastFailure.detail.includes('sk-proj-1234567890abcdef'),
      `${label}: frag redacted`,
    );
    assert.equal(
      ev.lastFailure.links?.some((l) => l.url.startsWith('javascript:')),
      false,
      `${label}: javascript: links stripped`,
    );
    assert.ok(
      ev.lastFailure.links?.some((l) => l.url === 'https://auth.example.com/v?ok=1'),
      `${label}: sanitized https link preserved`,
    );
    const payloadFailure = (ev.payload as { lastFailure?: { links?: Array<{ url: string }> } })
      ?.lastFailure;
    assert.equal(
      payloadFailure?.links?.some((l) => l.url.startsWith('javascript:')),
      false,
      `${label}: payload.lastFailure javascript: links stripped`,
    );
  }
});
