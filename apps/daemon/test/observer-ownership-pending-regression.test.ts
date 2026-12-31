import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { Adapter, NativeDetail, NativeSession, PierEvent } from '@ai-pier/core';
import { PierService } from '@ai-pier/core/service';
import { PierError, type ExternalSessionOwnershipSnapshot } from '@ai-pier/core';
import { drainPrioritizedHints } from '../src/observer-backfill.ts';
import type { LiveHintDispatcher } from '../src/observer-catalog-cadence.ts';
import { NativeObserver } from '../src/observer.ts';
import { SessionDirectory } from '../src/session-directory.ts';
import { SqliteSessionOwnershipStore } from '../src/session-ownership-store.ts';
import { createPostgresHubStorage } from '../src/storage/postgres.ts';
import { createSessionSearchCoordinator } from '../src/storage/session-search-backfill.ts';
import { isIndexedTimestampCurrent } from '../src/storage/session-search-flight.ts';
import { createSqliteHubStorage } from '../src/storage/sqlite.ts';

function silentLog() {
  return {
    debug() {},
    info() {},
    warn() {},
    error() {},
  } as unknown as ConstructorParameters<typeof NativeObserver>[2];
}

function makeNativeSession(
  nativeId: string,
  updatedAt = '2026-12-29T10:04:10.693Z',
): NativeSession {
  return {
    nativeId,
    title: `Session ${nativeId}`,
    cwd: '/workspace',
    updatedAt,
  };
}

function makeNativeDetail(session: NativeSession): NativeDetail {
  return {
    session,
    access: { mode: 'reply' },
    messages: [
      {
        id: `m-${session.nativeId}-1`,
        role: 'user',
        text: `hello from ${session.nativeId}`,
        at: session.updatedAt,
        turnId: 'turn-0',
      },
    ],
  };
}

test('NativeObserver with SqliteSessionOwnershipStore clears pending without self-sabotaging generation fence', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-own-pending-'));
  const hub = createSqliteHubStorage({ stateDir });
  await hub.init();
  const ownership = new SqliteSessionOwnershipStore(stateDir);

  let loadSnapshotCalls = 0;
  let commitCalls = 0;
  const origLoadSnapshot = ownership.loadSnapshot.bind(ownership);
  const origCommit = ownership.commit.bind(ownership);
  ownership.loadSnapshot = async () => {
    loadSnapshotCalls += 1;
    return origLoadSnapshot();
  };
  ownership.commit = async (input) => {
    commitCalls += 1;
    return origCommit(input);
  };

  const sessions = Array.from({ length: 6 }, (_, i) => makeNativeSession(`sess-${i}`));
  const adapter = {
    agent: 'sample',
    nativeSessionRef: async (nativeId: string) => ({
      family: 'sample',
      storage: '/sample',
      nativeId,
    }),
    async list() {
      return sessions;
    },
    async lookup(nativeId: string) {
      const found = sessions.find((s) => s.nativeId === nativeId);
      if (!found) throw new Error(`missing ${nativeId}`);
      return found;
    },
    async read(nativeId: string) {
      const found = sessions.find((s) => s.nativeId === nativeId);
      if (!found) throw new Error(`missing ${nativeId}`);
      return makeNativeDetail(found);
    },
  } as unknown as Adapter;

  const service = new PierService([{ source: '/sample', adapter }], () => true, { ownership });
  await service.loadOwnershipLedger();
  const observer = new NativeObserver(hub.events, service, silentLog(), 60_000, {
    maxPendingPerPass: 8,
    maxPendingBudgetMs: 5_000,
  });

  t.after(async () => {
    await observer.close();
    await service.close();
    await ownership.close();
    await hub.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  const collect = () => (observer as unknown as { collect: () => Promise<void> }).collect();

  // Pass 1: discovers all 6 sessions (markPublished commits once for the 6 new known keys),
  // then collects their details without bumping ownership generation during authorize().
  await collect();
  const genAfterPass1 = service.ownershipGeneration;
  const commitsAfterPass1 = commitCalls;
  assert.equal((await hub.events.pending()).length, 0);

  // Pass 2 & 3: idempotent steady state — zero new commits, zero generation bumps,
  // and refreshOwnershipLedger uses the lightweight generation probe instead of loadSnapshot().
  const snapshotsBeforeSteady = loadSnapshotCalls;
  await collect();
  await collect();
  for (let i = 0; i < 20; i += 1) {
    await service.refreshOwnershipLedger();
  }
  assert.equal(service.ownershipGeneration, genAfterPass1);
  assert.equal(commitCalls, commitsAfterPass1);
  assert.equal(loadSnapshotCalls, snapshotsBeforeSteady);
});

for (const backend of ['sqlite', 'postgres'] as const) {
  test(`${backend}: catalog preserves sub-second updatedAt against integer-second indexed truncation`, async (t) => {
    const stateDir = await mkdtemp(join(tmpdir(), `pier-subsec-${backend}-`));
    const executor = backend === 'postgres' ? new PGlite(join(stateDir, 'pg')) : undefined;
    const hub = executor
      ? createPostgresHubStorage({ stateDir, executor })
      : createSqliteHubStorage({ stateDir });
    await hub.init();

    const emitted: PierEvent[] = [];
    const unsubscribe = hub.events.subscribe(({ event }) => emitted.push(event));

    t.after(async () => {
      unsubscribe();
      await hub.close();
      await executor?.close();
      await rm(stateDir, { recursive: true, force: true });
    });

    const precise = {
      id: 'codex.' + 'a'.repeat(24) + '.s1',
      agent: 'codex' as const,
      cwd: '/workspace',
      nativeId: 's1',
      title: 'Stable session',
      updatedAt: '2026-12-19T10:04:10.693Z',
      activity: { state: 'idle' as const },
    };
    const truncated = {
      ...precise,
      updatedAt: '2026-12-19T10:04:10.000Z',
    };

    // Initial reconcile publishes precise timestamp and settles detail.
    await hub.events.catalog({ sessions: [precise], issues: [] }, () => true, ['codex'], {
      mode: 'reconcile',
      request: 1,
    });
    await hub.events.detail({
      session: precise,
      access: { mode: 'reply' },
      acceptsImages: false,
      messages: [],
    });
    assert.equal((await hub.events.pending()).length, 0);
    emitted.length = 0;

    // Subsequent indexed scan returns truncated `.000Z` for the exact same second:
    // must NOT ping-pong summaryHash, emit session.updated, or re-flag pending=1.
    await hub.events.catalog({ sessions: [truncated], issues: [] }, () => true, ['codex'], {
      mode: 'indexed',
      request: 1,
    });
    assert.equal(
      emitted.filter((e) => e.type === 'session.updated').length,
      0,
      'truncated .000Z must not emit spurious session.updated',
    );
    assert.equal((await hub.events.pending()).length, 0);

    // A genuine newer timestamp in the next second still advances normally.
    const newer = { ...precise, updatedAt: '2026-12-19T10:04:11.000Z' };
    await hub.events.catalog({ sessions: [newer], issues: [] }, () => true, ['codex'], {
      mode: 'indexed',
      request: 1,
    });
    assert.equal(emitted.filter((e) => e.type === 'session.updated').length, 1);
  });

  test(`${backend}: NativeObserver bounds hint storms, prioritizes createdHints, and still advances backfill`, async (t) => {
    const stateDir = await mkdtemp(join(tmpdir(), `pier-hints-${backend}-`));
    const executor = backend === 'postgres' ? new PGlite(join(stateDir, 'pg')) : undefined;
    const hub = executor
      ? createPostgresHubStorage({ stateDir, executor })
      : createSqliteHubStorage({ stateDir });
    await hub.init();

    const sessions = Array.from({ length: 12 }, (_, i) =>
      makeNativeSession(`s-${String(i).padStart(2, '0')}`),
    );
    const readOrder: string[] = [];
    const adapter = {
      agent: 'sample',
      async list() {
        return sessions;
      },
      async lookup(nativeId: string) {
        const found = sessions.find((s) => s.nativeId === nativeId);
        if (!found) throw new Error(`missing ${nativeId}`);
        return found;
      },
      async read(nativeId: string) {
        readOrder.push(nativeId);
        const found = sessions.find((s) => s.nativeId === nativeId);
        if (!found) throw new Error(`missing ${nativeId}`);
        return makeNativeDetail(found);
      },
    } as unknown as Adapter;

    const service = new PierService([{ source: '/sample', adapter }], () => true);
    const observer = new NativeObserver(hub.events, service, silentLog(), 60_000, {
      maxHintsPerPass: 3,
      maxHintsBudgetMs: 5_000,
      maxPendingPerPass: 2,
      maxPendingBudgetMs: 5_000,
    });

    t.after(async () => {
      await observer.close();
      await service.close();
      await hub.close();
      await executor?.close();
      await rm(stateDir, { recursive: true, force: true });
    });

    const collect = () => (observer as unknown as { collect: () => Promise<void> }).collect();
    // Initial catalog discovery.
    await collect();
    readOrder.length = 0;

    // Enqueue a storm of 10 passive hints plus 1 urgent createdHint.
    const prefix = service.sourceAgents[0]
      ? (await hub.events.catalogAfter(0))!.list.sessions[0]!.id.slice(0, -4)
      : '';
    const hintsSet = (observer as unknown as { hints: Set<string> }).hints;
    for (let i = 0; i < 10; i += 1) {
      hintsSet.add(`${prefix}s-${String(i).padStart(2, '0')}`);
    }
    observer.hintSession(`${prefix}s-11`);

    await collect();
    // Created hint must be processed first, and total hints processed in pass 1 must be bounded to 3
    // (plus at most 2 cold backfill sessions).
    assert.equal(readOrder[0], 's-11');
    assert.ok(readOrder.length <= 5, `expected bounded reads <= 5, got ${readOrder.length}`);
    assert.ok(hintsSet.size > 0, 'unprocessed hints must be requeued for subsequent passes');
  });

  test(`${backend}: SessionSearchCoordinator skips already-indexed sessions when catalog updatedAt is truncated`, async (t) => {
    const stateDir = await mkdtemp(join(tmpdir(), `pier-search-mono-${backend}-`));
    const executor = backend === 'postgres' ? new PGlite(join(stateDir, 'pg')) : undefined;
    const hub = executor
      ? createPostgresHubStorage({ stateDir, executor })
      : createSqliteHubStorage({ stateDir });
    await hub.init();

    let readCount = 0;
    const nativeSession = makeNativeSession('codex-1', '2026-12-19T10:04:10.000Z');
    const adapter = {
      agent: 'codex',
      async list() {
        return [nativeSession];
      },
      async lookup() {
        return nativeSession;
      },
      async read() {
        readCount += 1;
        return makeNativeDetail({ ...nativeSession, updatedAt: '2026-12-19T10:04:10.693Z' });
      },
    } as unknown as Adapter;

    const service = new PierService([{ source: '/codex', adapter }], () => true);
    const shutdown = new AbortController();
    const directory = new SessionDirectory(hub.events, service, shutdown.signal);
    const coordinator = createSessionSearchCoordinator({
      storage: hub.sessionSearch!,
      ownsStorage: false,
      service,
      directory,
      events: hub.events,
      initialDelayMs: null,
      yieldMs: 0,
    });

    t.after(async () => {
      shutdown.abort();
      await coordinator.close();
      await service.close();
      await hub.close();
      await executor?.close();
      await rm(stateDir, { recursive: true, force: true });
    });

    const listed = await service.localList('reconcile');
    await hub.events.catalog(listed, () => true, ['codex'], { mode: 'reconcile', request: 1 });

    // First backfill reads once and persists `.693Z` from detail.
    const pass1 = await coordinator.backfillOnce();
    assert.equal(pass1.indexed, 1);
    assert.equal(readCount, 1);

    // Second backfill sees `.000Z` in catalog vs `.693Z` in search index -> must skip with 0 reads.
    assert.equal(
      isIndexedTimestampCurrent('2026-12-19T10:04:10.693Z', '2026-12-19T10:04:10.000Z'),
      true,
    );
    const pass2 = await coordinator.backfillOnce();
    assert.equal(pass2.skipped, 1);
    assert.equal(pass2.indexed, 0);
    assert.equal(readCount, 1);
  });
}

test('P0-1: no-op ownership refresh still verifies persisted expectedGeneration and blocks concurrent deliver()', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-p0-ownership-race-'));
  const storeA = new SqliteSessionOwnershipStore(stateDir);
  const storeB = new SqliteSessionOwnershipStore(stateDir);

  const scope = { family: 'codex', storage: '/codex-home' } as const;
  const nativeSession = makeNativeSession('native-1');
  let interruptCalls = 0;

  let releasePause!: () => void;
  let enteredInventory!: () => void;
  const inventoryEntered = new Promise<void>((resolve) => {
    enteredInventory = resolve;
  });
  const inventoryGate = new Promise<void>((resolve) => {
    releasePause = resolve;
  });
  let pauseNextInventory = false;

  const makeNativeAdapter = () =>
    ({
      agent: 'codex',
      nativeSessionRef: async (nativeId: string) => ({ ...scope, nativeId }),
      async list() {
        return [nativeSession];
      },
      async lookup() {
        return nativeSession;
      },
      async read() {
        return {
          ...makeNativeDetail(nativeSession),
          interruptibleTurnId: 'turn-0',
        };
      },
      async interrupt() {
        interruptCalls += 1;
      },
    }) as unknown as Adapter;

  const claimantOwner = makeNativeSession('owner-1');
  let claimantBClaims = false;

  const claimantA = {
    agent: 'claimant',
    async list() {
      return [claimantOwner];
    },
    async lookup() {
      return claimantOwner;
    },
    async externalSessionOwnership(): Promise<ExternalSessionOwnershipSnapshot> {
      if (pauseNextInventory) {
        pauseNextInventory = false;
        enteredInventory();
        await inventoryGate;
      }
      return {
        revision: 'rev-a-empty',
        claims: [],
        reservations: [],
        coverage: [{ scope, state: 'complete' }],
      };
    },
  } as unknown as Adapter;

  const claimantB = {
    agent: 'claimant',
    async list() {
      return [claimantOwner];
    },
    async lookup() {
      return claimantOwner;
    },
    async externalSessionOwnership(): Promise<ExternalSessionOwnershipSnapshot> {
      return {
        revision: claimantBClaims ? 'rev-b-claimed' : 'rev-b-empty',
        claims: claimantBClaims
          ? [
              {
                ref: { ...scope, nativeId: 'native-1' },
                ownerNativeId: 'owner-1',
                evidenceVersion: 'ev-1',
              },
            ]
          : [],
        reservations: [],
        coverage: [{ scope, state: 'complete' }],
      };
    },
  } as unknown as Adapter;

  const serviceA = new PierService(
    [
      { source: '/codex', adapter: makeNativeAdapter() },
      { source: '/claimant', adapter: claimantA },
    ],
    () => true,
    { ownership: storeA },
  );
  const serviceB = new PierService(
    [
      { source: '/codex', adapter: makeNativeAdapter() },
      { source: '/claimant', adapter: claimantB },
    ],
    () => true,
    { ownership: storeB },
  );

  t.after(async () => {
    await serviceA.close();
    await serviceB.close();
    await storeA.close();
    await storeB.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  // Establish initial complete coverage on both services.
  const listed = await serviceA.localList('reconcile');
  const nativeIdFull = listed.sessions.find((s) => s.agent === 'codex')!.id;
  await serviceB.loadOwnershipLedger();

  // Prepare interrupt on A, then pause A inside deliver()'s refresh inventory while B commits a competing claim.
  const prepared = await serviceA.prepareInterrupt(nativeIdFull, 'turn-0');
  pauseNextInventory = true;
  const deliverPromise = prepared.deliver();
  await inventoryEntered;

  claimantBClaims = true;
  await serviceB.localList('reconcile');

  releasePause();
  await assert.rejects(
    deliverPromise,
    (err: unknown) => err instanceof PierError && err.code === 'ownership_changed',
  );
  assert.equal(interruptCalls, 0, 'concurrent claim must prevent adapter.interrupt() from running');
});

test('P2-1: duplicate release for an already-absent claim is idempotent and does not bump generation', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-p2-dup-release-'));
  const ownership = new SqliteSessionOwnershipStore(stateDir);
  const scope = { family: 'codex', storage: '/codex-home' } as const;
  const nativeSession = makeNativeSession('n1');
  const ownerSession = makeNativeSession('o1');

  let mode: 'claim' | 'release' = 'claim';
  const nativeAdapter = {
    agent: 'codex',
    nativeSessionRef: async (nativeId: string) => ({ ...scope, nativeId }),
    async list() {
      return [nativeSession];
    },
    async lookup() {
      return nativeSession;
    },
  } as unknown as Adapter;
  const claimantAdapter = {
    agent: 'claimant',
    async list() {
      return [ownerSession];
    },
    async lookup() {
      return ownerSession;
    },
    async externalSessionOwnership(): Promise<ExternalSessionOwnershipSnapshot> {
      return {
        revision: mode,
        claims:
          mode === 'claim'
            ? [
                {
                  ref: { ...scope, nativeId: 'n1' },
                  ownerNativeId: 'o1',
                  evidenceVersion: 'ev-1',
                },
              ]
            : [],
        releases:
          mode === 'release'
            ? [
                {
                  ref: { ...scope, nativeId: 'n1' },
                  ownerNativeId: 'o1',
                  evidenceVersion: 'ev-2',
                },
              ]
            : [],
        reservations: [],
        coverage: [{ scope, state: 'complete' }],
      };
    },
  } as unknown as Adapter;

  const service = new PierService(
    [
      { source: '/codex', adapter: nativeAdapter },
      { source: '/claimant', adapter: claimantAdapter },
    ],
    () => true,
    { ownership },
  );
  t.after(async () => {
    await service.close();
    await ownership.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  await service.localList('reconcile');
  mode = 'release';
  await service.localList('reconcile');
  const genAfterFirstRelease = service.ownershipGeneration;

  // Repeating the same release when the claim is already absent must not bump generation.
  await service.localList('reconcile');
  assert.equal(service.ownershipGeneration, genAfterFirstRelease);
});

test('P1-1: 1 missing + 12 known hints converge to empty without re-reading attempted known sessions', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-p1-1-livelock-'));
  const hub = createSqliteHubStorage({ stateDir });
  await hub.init();

  const sessions = Array.from({ length: 12 }, (_, i) =>
    makeNativeSession(`k-${String(i).padStart(2, '0')}`),
  );
  const readCounts = new Map<string, number>();
  const adapter = {
    agent: 'sample',
    async list() {
      return sessions;
    },
    async lookup(nativeId: string) {
      const found = sessions.find((s) => s.nativeId === nativeId);
      if (!found) throw new PierError('session_not_found', 'not found', 404);
      return found;
    },
    async read(nativeId: string) {
      readCounts.set(nativeId, (readCounts.get(nativeId) ?? 0) + 1);
      const found = sessions.find((s) => s.nativeId === nativeId);
      if (!found) throw new PierError('session_not_found', 'not found', 404);
      return makeNativeDetail(found);
    },
  } as unknown as Adapter;

  const service = new PierService([{ source: '/sample', adapter }], () => true);
  const observer = new NativeObserver(hub.events, service, silentLog(), 60_000, {
    maxHintsPerPass: 12,
    maxHintsBudgetMs: 5_000,
    maxPendingPerPass: 12,
    maxPendingBudgetMs: 5_000,
    backfillYieldMs: 10,
  });

  t.after(async () => {
    await observer.close();
    await service.close();
    await hub.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  const collect = () => (observer as unknown as { collect: () => Promise<void> }).collect();
  await collect();
  readCounts.clear();

  const catalog = await hub.events.catalogAfter(0);
  const prefix = catalog!.list.sessions[0]!.id.replace(/k-00$/, '');
  const hintsSet = (observer as unknown as { hints: Set<string> }).hints;
  hintsSet.add(`${prefix}missing-ghost`);
  for (const s of sessions) {
    hintsSet.add(`${prefix}${s.nativeId}`);
  }

  observer.start();
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline && hintsSet.size > 0) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(hintsSet.size, 0, 'hint queue must converge to empty');
  for (const s of sessions) {
    assert.equal(
      readCounts.get(s.nativeId) ?? 0,
      1,
      `known session ${s.nativeId} must be read exactly once, not livelocked`,
    );
  }
});

test('P1-2: unknown hints obey maxHintsPerPass (40 unknown -> <=12/pass) and maxHintsBudgetMs time budget', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-p1-2-unknown-budget-'));
  const hub = createSqliteHubStorage({ stateDir });
  await hub.init();

  const knownInit = [makeNativeSession('seed-0')];
  const unknownSessions = Array.from({ length: 40 }, (_, i) =>
    makeNativeSession(`u-${String(i).padStart(2, '0')}`),
  );
  const allById = new Map<string, NativeSession>([
    ...knownInit.map((s) => [s.nativeId, s] as const),
    ...unknownSessions.map((s) => [s.nativeId, s] as const),
  ]);
  let readDelayMs = 0;
  let readsThisPass = 0;

  const adapter = {
    agent: 'sample',
    async list() {
      return knownInit;
    },
    async lookup(nativeId: string) {
      if (readDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, readDelayMs));
      const found = allById.get(nativeId);
      if (!found) throw new PierError('session_not_found', 'not found', 404);
      return found;
    },
    async read(nativeId: string) {
      readsThisPass += 1;
      if (readDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, readDelayMs));
      const found = allById.get(nativeId);
      if (!found) throw new PierError('session_not_found', 'not found', 404);
      return makeNativeDetail(found);
    },
  } as unknown as Adapter;

  const service = new PierService([{ source: '/sample', adapter }], () => true);
  const observer = new NativeObserver(hub.events, service, silentLog(), 60_000, {
    maxHintsPerPass: 12,
    maxHintsBudgetMs: 120,
    maxPendingPerPass: 1,
    maxPendingBudgetMs: 50,
  });

  t.after(async () => {
    await observer.close();
    await service.close();
    await hub.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  const collect = () => (observer as unknown as { collect: () => Promise<void> }).collect();
  await collect();

  const prefix = (await hub.events.catalogAfter(0))!.list.sessions[0]!.id.replace(/seed-0$/, '');
  const hintsSet = (observer as unknown as { hints: Set<string> }).hints;
  for (const s of unknownSessions) {
    hintsSet.add(`${prefix}${s.nativeId}`);
  }

  // Count budget: first pass must process at most 12 of the 40 unknown hints.
  readsThisPass = 0;
  await collect();
  assert.ok(readsThisPass <= 12, `expected <= 12 unknown reads in pass 1, got ${readsThisPass}`);
  assert.equal(hintsSet.size, 28);

  // Time budget: slow lookup/read (~40ms each) with 120ms budget must stop well below 12 reads
  // and drain remaining hints across follow-up passes.
  readDelayMs = 40;
  readsThisPass = 0;
  await collect();
  assert.ok(
    readsThisPass >= 1 && readsThisPass < 12,
    `expected time-bounded reads, got ${readsThisPass}`,
  );
  assert.ok(hintsSet.size > 0);

  readDelayMs = 0;
  while (hintsSet.size > 0) {
    await collect();
  }
  assert.equal(hintsSet.size, 0);
});

test('P2-2: drainPrioritizedHints reserves regular slots across 100 rounds of continuous createdHints traffic', () => {
  const hints = new Set<string>();
  const createdHints = new Set<string>();
  for (let i = 0; i < 20; i += 1) {
    hints.add(`regular-${i}`);
  }
  let regularServed = 0;
  for (let round = 0; round < 100; round += 1) {
    for (let c = 0; c < 12; c += 1) {
      const id = `created-${round}-${c}`;
      hints.add(id);
      createdHints.add(id);
    }
    const { orderedHints, createdSnapshot } = drainPrioritizedHints(hints, createdHints, 12);
    const batch = orderedHints.slice(0, 12);
    for (const id of batch) {
      if (!createdSnapshot.has(id)) regularServed += 1;
    }
    for (let i = 12; i < orderedHints.length; i += 1) {
      const id = orderedHints[i]!;
      hints.add(id);
      if (createdSnapshot.has(id)) createdHints.add(id);
    }
  }
  assert.equal(regularServed, 20, 'all 20 regular hints must make progress without starvation');
});

test('P2-3: isIndexedTimestampCurrent rejects invalid timestamps and arbitrary rollbacks while allowing same-second .000Z truncation', () => {
  assert.equal(
    isIndexedTimestampCurrent('2026-12-19T10:04:10.693Z', '2026-12-19T10:04:10.693Z'),
    true,
  );
  assert.equal(
    isIndexedTimestampCurrent('2026-12-19T10:04:10.693Z', '2026-12-19T10:04:10.000Z'),
    true,
  );
  assert.equal(isIndexedTimestampCurrent('not-a-date', 'not-a-date'), false);
  assert.equal(isIndexedTimestampCurrent('', '2026-12-19T10:04:10.000Z'), false);
  assert.equal(isIndexedTimestampCurrent(undefined, '2026-12-19T10:04:10.000Z'), false);
  assert.equal(
    isIndexedTimestampCurrent('2026-12-19T10:04:10.693Z', '2026-12-19T10:04:09.000Z'),
    false,
  );
  assert.equal(
    isIndexedTimestampCurrent('2026-12-19T10:04:10.693Z', '2026-12-19T10:04:10.500Z'),
    false,
  );
  assert.equal(
    isIndexedTimestampCurrent('2026-12-19T10:04:10.693Z', '2026-12-19T10:04:11.000Z'),
    false,
  );
});

test('P2-4: NativeObserver.close() clears residual hints, createdHints, and liveHints', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-p2-4-close-clear-'));
  const hub = createSqliteHubStorage({ stateDir });
  await hub.init();
  const adapter = {
    agent: 'sample',
    async list() {
      return [];
    },
  } as unknown as Adapter;
  const service = new PierService([{ source: '/sample', adapter }], () => true);
  let publishedHints = 0;
  const spiedEvents = new Proxy(hub.events, {
    get(target, prop, receiver) {
      if (prop === 'publishHints') {
        return async (hints: ReadonlyMap<string, 'session' | 'messages'>) => {
          publishedHints += hints.size;
          return target.publishHints(hints);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const observer = new NativeObserver(spiedEvents, service, silentLog(), 60_000);
  t.after(async () => {
    await service.close();
    await hub.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  const internal = observer as unknown as {
    hints: Set<string>;
    createdHints: Set<string>;
    liveHints: LiveHintDispatcher;
  };
  internal.hints.add('sample.aaa.s1');
  internal.createdHints.add('sample.aaa.s1');
  internal.liveHints.enqueue('sample.aaa.s1', 'messages');
  const flushDeadline = Date.now() + 2_000;
  while (publishedHints < 1 && Date.now() < flushDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(publishedHints, 1);
  assert.equal(internal.liveHints.throttlerSize, 1);

  internal.liveHints.enqueue('sample.aaa.s1', 'messages');
  internal.liveHints.enqueue('sample.aaa.s2', 'session');
  assert.equal(internal.liveHints.pendingSize, 2);
  assert.equal(internal.liveHints.hasPendingTimer, true);

  await observer.close();
  assert.equal(internal.hints.size, 0);
  assert.equal(internal.createdHints.size, 0);
  assert.equal(internal.liveHints.pendingSize, 0);
  assert.equal(internal.liveHints.hasPendingTimer, false);
  assert.equal(internal.liveHints.throttlerSize, 0);

  // Post-close enqueue is ignored and cancelled timers never fire.
  internal.liveHints.enqueue('sample.aaa.s3', 'session');
  assert.equal(internal.liveHints.pendingSize, 0);
  assert.equal(internal.liveHints.hasPendingTimer, false);
  await new Promise((resolve) => setTimeout(resolve, 160));
  assert.equal(publishedHints, 1);
});

test('Wave3 P1-1: full batch of 12 and 25 missing hints converge cleanly without lookup/catalog livelock', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-wave3-p1-1-missing-batch-'));
  const hub = createSqliteHubStorage({ stateDir });
  await hub.init();

  const seed = [makeNativeSession('alive-0')];
  const lookupCounts = new Map<string, number>();
  let listCalls = 0;
  const adapter = {
    agent: 'sample',
    async list() {
      listCalls += 1;
      return seed;
    },
    async lookup(nativeId: string) {
      lookupCounts.set(nativeId, (lookupCounts.get(nativeId) ?? 0) + 1);
      const found = seed.find((s) => s.nativeId === nativeId);
      if (!found) throw new PierError('session_not_found', 'not found', 404);
      return found;
    },
    async read(nativeId: string) {
      const found = seed.find((s) => s.nativeId === nativeId);
      if (!found) throw new PierError('session_not_found', 'not found', 404);
      return makeNativeDetail(found);
    },
  } as unknown as Adapter;

  const service = new PierService([{ source: '/sample', adapter }], () => true);
  const observer = new NativeObserver(hub.events, service, silentLog(), 60_000, {
    maxHintsPerPass: 12,
    maxHintsBudgetMs: 5_000,
    maxPendingPerPass: 12,
    maxPendingBudgetMs: 5_000,
    backfillYieldMs: 10,
  });

  t.after(async () => {
    await observer.close();
    await service.close();
    await hub.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  const collect = () => (observer as unknown as { collect: () => Promise<void> }).collect();
  await collect();
  lookupCounts.clear();
  listCalls = 0;

  const catalog = await hub.events.catalogAfter(0);
  const prefix = catalog!.list.sessions[0]!.id.replace(/alive-0$/, '');
  const hintsSet = (observer as unknown as { hints: Set<string> }).hints;

  // Case A: exact maxHintsPerPass (12) missing hints must drain in a single pass with 0 requeue.
  for (let i = 0; i < 12; i += 1) {
    hintsSet.add(`${prefix}gone-${String(i).padStart(2, '0')}`);
  }
  await collect();
  assert.equal(hintsSet.size, 0, '12 missing hints must drain completely in one pass');
  assert.equal(listCalls, 1, '12 missing hints must trigger only one post-lookup catalog pass');
  for (let i = 0; i < 12; i += 1) {
    const nativeId = `gone-${String(i).padStart(2, '0')}`;
    assert.equal(
      lookupCounts.get(nativeId),
      2,
      `missing hint ${nativeId} must run one lookup + one post-catalog probe without looping`,
    );
  }

  // Case B: 25 missing hints (> maxHintsPerPass) must converge across 3 bounded passes with zero loops.
  lookupCounts.clear();
  listCalls = 0;
  for (let i = 0; i < 25; i += 1) {
    hintsSet.add(`${prefix}bulk-gone-${String(i).padStart(2, '0')}`);
  }
  let passes = 0;
  while (hintsSet.size > 0 && passes < 6) {
    await collect();
    passes += 1;
  }
  assert.equal(hintsSet.size, 0, '25 missing hints must converge to empty');
  assert.equal(passes, 3, '25 missing hints should drain in ceil(25/12) = 3 bounded passes');
  assert.equal(listCalls, 3);
  for (let i = 0; i < 25; i += 1) {
    const nativeId = `bulk-gone-${String(i).padStart(2, '0')}`;
    assert.equal(lookupCounts.get(nativeId), 2);
  }
});
