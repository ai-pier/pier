import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { Adapter, NativeDetail, NativeSession, PierEvent } from '@ai-pier/core';
import { PierService } from '@ai-pier/core/service';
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
