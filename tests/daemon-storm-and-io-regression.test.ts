import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import type {
  Adapter,
  Detail,
  NativeSession,
  PierEvent,
  Session,
  SessionList,
  SessionTurnFailure,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { SessionDirectory } from '../apps/daemon/src/session-directory.ts';
import type { EventStorage } from '../apps/daemon/src/storage/event-types.ts';
import { asEventStorage } from '../apps/daemon/src/storage/sqlite.ts';
import {
  migrateLegacyEventAutoVacuum,
  readSqliteVacuumMetrics,
  runIncrementalEventVacuum,
  SQLITE_AUTO_VACUUM_INCREMENTAL,
} from '../apps/daemon/src/storage/sqlite-event-vacuum.ts';
import {
  pruneStaleSessionLocks,
  SessionLockToucher,
} from '../apps/daemon/src/storage/session-lock-prune.ts';
import { pruneExpiredUpgradeSnapshot } from '../apps/daemon/src/upgrade-snapshot.ts';
import { saveUpgrade, type UpgradeState } from '../apps/daemon/src/upgrade-state.ts';
import { createPostgresHubStorage } from '../packages/hub/src/index.ts';

const QUOTA_FAILURE: SessionTurnFailure = {
  kind: 'quota_exhausted',
  code: 'QUOTA_EXHAUSTED',
  detail: 'Usage limit reached for current window',
  retryable: false,
  observedAt: '2026-12-25T10:00:00.000Z',
};

function makeIdleSession(updatedAt: string, overrides: Partial<Session> = {}): Session {
  return {
    id: 'codex.local.storm-1',
    nativeId: 'storm-1',
    title: 'Quota exhausted idle session',
    cwd: '/workspace/app',
    agent: 'codex',
    updatedAt,
    activity: { state: 'idle' },
    ...overrides,
  };
}

function makeDetail(session: Session, lastFailure?: SessionTurnFailure): Detail {
  return {
    session,
    access: { mode: 'reply' },
    acceptsImages: false,
    messages: [
      {
        id: 'm1',
        role: 'user',
        at: '2026-12-25T09:59:00.000Z',
        text: 'hello',
      },
    ],
    ...(lastFailure && { lastFailure }),
  };
}

async function runLastFailureSteadyStateSuite(label: string, events: EventStorage): Promise<void> {
  const captured: PierEvent[] = [];
  const unsubscribe = events.subscribe(({ event }) => captured.push(event));
  try {
    const visible = () => true;
    const t1 = '2026-12-25T10:00:00.000Z';
    const catalogSession = () => makeIdleSession(t1);
    const catalogList = (): SessionList => ({ sessions: [catalogSession()], issues: [] });

    // Round 1: initial discovery + detail observation attaches lastFailure even when
    // detail.session.lastFailure was omitted by the adapter.
    await events.catalog(catalogList(), visible, ['codex'], { mode: 'reconcile', request: 1 });
    // Ensure source is known and mark session pending if initial scan didn't set fresh.
    const firstPending = await events.pending();
    if (!firstPending.includes('codex.local.storm-1')) {
      // Initial scan when source wasn't in `sources` yet sets fresh=false, pending=false;
      // simulate observer first detail observation.
      await events.detail(makeDetail(catalogSession(), QUOTA_FAILURE));
    } else {
      await events.detail(makeDetail(catalogSession(), QUOTA_FAILURE));
    }

    const snapAfterRound1 = await events.catalogAfter(0);
    assert.ok(snapAfterRound1, `${label}: catalogAfter(0) must return snapshot`);
    const storedAfterRound1 = snapAfterRound1.list.sessions.find(
      (s) => s.id === 'codex.local.storm-1',
    );
    assert.equal(
      storedAfterRound1?.lastFailure?.code,
      'QUOTA_EXHAUSTED',
      `${label}: detail.lastFailure must be persisted into local_catalog payload`,
    );

    const baselineEventCount = captured.length;

    // Rounds 2..5: adapter.list() returns idle session WITHOUT lastFailure.
    // Must stay in steady state with 0 pending, 0 session.updated, 0 session.failed.
    for (let round = 2; round <= 5; round += 1) {
      await events.catalog(catalogList(), visible, ['codex'], {
        mode: 'reconcile',
        request: round,
      });
      const pending = await events.pending();
      assert.deepEqual(pending, [], `${label}: round ${round} pending() must be empty`);
      const newEvents = captured.slice(baselineEventCount);
      const updatedCount = newEvents.filter((e) => e.type === 'session.updated').length;
      const failedCount = newEvents.filter((e) => e.type === 'session.failed').length;
      assert.equal(updatedCount, 0, `${label}: round ${round} must emit 0 session.updated`);
      assert.equal(failedCount, 0, `${label}: round ${round} must emit 0 session.failed`);
    }

    // Recovery: user retries and succeeds -> updatedAt advances and detail.lastFailure is undefined.
    const t2 = '2026-12-25T10:05:00.000Z';
    const recoveredSession = makeIdleSession(t2);
    const beforeRecoveryCount = captured.length;

    await events.catalog({ sessions: [recoveredSession], issues: [] }, visible, ['codex'], {
      mode: 'reconcile',
      request: 6,
    });
    assert.deepEqual(
      await events.pending(),
      ['codex.local.storm-1'],
      `${label}: updatedAt advance must schedule detail() re-observation`,
    );
    await events.detail(makeDetail(recoveredSession, undefined));
    assert.deepEqual(await events.pending(), [], `${label}: pending() clears after recovery`);

    const recoveryEvents = captured.slice(beforeRecoveryCount);
    const recoveryUpdated = recoveryEvents.filter((e) => e.type === 'session.updated');
    const recoveryFailed = recoveryEvents.filter((e) => e.type === 'session.failed');
    assert.equal(
      recoveryUpdated.length,
      1,
      `${label}: recovery must emit exactly 1 session.updated`,
    );
    assert.equal(recoveryFailed.length, 0, `${label}: recovery must emit 0 session.failed`);

    const snapAfterRecovery = await events.catalogAfter(0);
    const storedAfterRecovery = snapAfterRecovery?.list.sessions.find(
      (s) => s.id === 'codex.local.storm-1',
    );
    assert.equal(
      storedAfterRecovery?.lastFailure,
      undefined,
      `${label}: stale lastFailure must be cleared after recovery`,
    );
  } finally {
    unsubscribe();
  }
}

test('[P0-1] SQLite EventStore: idle session with lastFailure stays quiet across 5 catalog rounds and clears on recovery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-p0-1-sqlite-'));
  const store = new EventStore(dir);
  try {
    await runLastFailureSteadyStateSuite('sqlite', asEventStorage(store));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('[P0-1] Postgres (PGlite) EventStorage: idle session with lastFailure stays quiet across 5 catalog rounds and clears on recovery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-p0-1-pg-'));
  const db = new PGlite();
  await db.waitReady;
  const server = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0, maxConnections: 16 });
  await server.start();
  const [host, portRaw] = server.getServerConn().split(':');
  const connectionString = `postgres://postgres@${host}:${portRaw}/postgres`;
  const storage = createPostgresHubStorage({
    connectionString,
    schema: 'pier_p0_1_test',
    stateDir: dir,
    name: 'pg-test-hub',
  });
  try {
    await storage.init();
    await runLastFailureSteadyStateSuite('postgres', storage.events);
  } finally {
    await storage.close();
    await server.stop();
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('[P0-1b] events.sqlite enables auto_vacuum=INCREMENTAL and maintainMarks() reclaims freelist pages', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-p0-1b-vacuum-'));
  const store = new EventStore(dir);
  try {
    const db = (store as unknown as { db: DatabaseSync }).db;
    const initial = readSqliteVacuumMetrics(db);
    assert.equal(initial.autoVacuum, SQLITE_AUTO_VACUUM_INCREMENTAL);

    // Insert enough rows (~3 MB of payload) and delete them to produce > 512 freelist pages.
    const bigPayload = JSON.stringify({ type: 'session.updated', pad: 'x'.repeat(3000) });
    const insert = db.prepare('INSERT INTO events(session,agent,cwd,at,payload) VALUES(?,?,?,?,?)');
    db.exec('BEGIN IMMEDIATE');
    for (let i = 0; i < 1200; i += 1) {
      insert.run(`codex.local.s${i % 10}`, 'codex', '/w', '2026-12-25T10:00:00.000Z', bigPayload);
    }
    db.exec('COMMIT');
    db.exec('DELETE FROM events');

    const beforeMaintain = readSqliteVacuumMetrics(db);
    assert.ok(
      beforeMaintain.freelistCount > 512,
      `expected > 512 freelist pages before maintainMarks(), got ${beforeMaintain.freelistCount}`,
    );

    await store.maintainMarks();

    const afterMaintain = readSqliteVacuumMetrics(db);
    assert.ok(
      afterMaintain.freelistCount < beforeMaintain.freelistCount,
      `expected freelistCount to shrink (${beforeMaintain.freelistCount} -> ${afterMaintain.freelistCount})`,
    );
    assert.ok(
      afterMaintain.pageCount < beforeMaintain.pageCount,
      `expected pageCount to shrink (${beforeMaintain.pageCount} -> ${afterMaintain.pageCount})`,
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('[P0-1b] migrateLegacyEventAutoVacuum upgrades legacy auto_vacuum=0 databases above freelist threshold', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-p0-1b-legacy-'));
  const dbPath = join(dir, 'legacy-events.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(
      'PRAGMA auto_vacuum = NONE; CREATE TABLE blob_test (id INTEGER PRIMARY KEY, body TEXT);',
    );
    assert.equal(readSqliteVacuumMetrics(db).autoVacuum, 0);
    const insert = db.prepare('INSERT INTO blob_test(body) VALUES(?)');
    const pad = 'y'.repeat(3500);
    db.exec('BEGIN IMMEDIATE');
    for (let i = 0; i < 120; i += 1) insert.run(pad);
    db.exec('COMMIT');
    db.exec('DELETE FROM blob_test');

    const before = readSqliteVacuumMetrics(db);
    assert.ok(before.freelistCount >= 50);

    const migration = migrateLegacyEventAutoVacuum(db, { freelistThreshold: 50 });
    assert.equal(migration.migrated, true);
    assert.equal(migration.autoVacuum, SQLITE_AUTO_VACUUM_INCREMENTAL);
    assert.equal(migration.freelistAfter, 0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('[P2-1] catalog()/detail() lastFailure edge cases: unknown steady state, running clears without updatedAt, new error code emits session.failed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-p2-1-edges-'));
  const store = new EventStore(dir);
  const events = asEventStorage(store);
  const captured: PierEvent[] = [];
  const unsubscribe = events.subscribe(({ event }) => captured.push(event));
  try {
    const visible = () => true;
    const t1 = '2026-12-25T10:00:00.000Z';

    // (a) unknown state with lastFailure stays quiet across repeated catalog scans
    const unknownSession = () => makeIdleSession(t1, { activity: { state: 'unknown' } });
    await events.catalog({ sessions: [unknownSession()], issues: [] }, visible, ['codex'], {
      mode: 'reconcile',
      request: 1,
    });
    await events.detail(makeDetail(unknownSession(), QUOTA_FAILURE));
    const afterUnknown = captured.length;
    for (let round = 2; round <= 4; round += 1) {
      await events.catalog({ sessions: [unknownSession()], issues: [] }, visible, ['codex'], {
        mode: 'reconcile',
        request: round,
      });
      assert.deepEqual(
        await events.pending(),
        [],
        `unknown round ${round} pending() must be empty`,
      );
      const emitted = captured.slice(afterUnknown);
      assert.equal(emitted.filter((e) => e.type === 'session.updated').length, 0);
      assert.equal(emitted.filter((e) => e.type === 'session.failed').length, 0);
    }

    // (b) activity.state -> running without advancing updatedAt clears stale lastFailure immediately
    const runningSameTs = makeIdleSession(t1, { activity: { state: 'running' } });
    await events.catalog({ sessions: [runningSameTs], issues: [] }, visible, ['codex'], {
      mode: 'reconcile',
      request: 5,
    });
    assert.deepEqual(await events.pending(), ['codex.local.storm-1']);
    const snapRunning = await events.catalogAfter(0);
    assert.equal(
      snapRunning?.list.sessions.find((s) => s.id === 'codex.local.storm-1')?.lastFailure,
      undefined,
      'transition to running must clear stale lastFailure even when updatedAt has not advanced',
    );

    // (c) new error code overwriting old error code emits session.failed with the new code
    const newFailure: SessionTurnFailure = {
      kind: 'rate_limited',
      code: 'RATE_LIMITED',
      detail: 'Too many requests',
      retryable: true,
      observedAt: '2026-12-25T10:02:00.000Z',
    };
    const beforeNewFail = captured.length;
    await events.detail(makeDetail(makeIdleSession(t1), newFailure));
    const newFailedEvents = captured
      .slice(beforeNewFail)
      .filter((e) => e.type === 'session.failed');
    assert.equal(newFailedEvents.length, 1);
    assert.equal(newFailedEvents[0]?.lastFailure?.code, 'RATE_LIMITED');
  } finally {
    unsubscribe();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('[P2-2] vacuum helpers degrade safely without throwing when DB is closed or busy', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-p2-2-vacuum-closed-'));
  const db = new DatabaseSync(join(dir, 'closed.sqlite'));
  db.close();
  try {
    const mig = migrateLegacyEventAutoVacuum(db);
    assert.equal(mig.migrated, false);
    const inc = runIncrementalEventVacuum(db);
    assert.equal(inc.ran, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('[P1-2] SendJournal.trySessionLock refreshes lock mtime so long-lived active sessions are never pruned', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-p1-2-journal-touch-'));
  const locksDir = join(dir, 'locks');
  const sessionId = 'codex.local.long-lived-session';
  const journal1 = new SendJournal(dir);
  try {
    assert.equal(journal1.hasActiveSend(sessionId), false);
    const lockFiles = readdirSync(locksDir).filter((f) => f.endsWith('.sqlite'));
    assert.equal(lockFiles.length, 1);
    const lockPath = join(locksDir, lockFiles[0]!);

    // Backdate mtime to 48 hours ago to simulate a session that started >24h ago
    const staleDate = new Date(Date.now() - 48 * 60 * 60 * 1000);
    utimesSync(lockPath, staleDate, staleDate);
    journal1.close();

    // New SendJournal (or after 1h throttle window) acquires & releases lock via trySessionLock
    const journal2 = new SendJournal(dir);
    try {
      assert.equal(journal2.hasActiveSend(sessionId), false);
      const prune = pruneStaleSessionLocks(locksDir);
      assert.equal(prune.pruned, 0, 'touched active session lock must not be pruned');
      assert.equal(prune.skippedFresh, 1);
      assert.equal(existsSync(lockPath), true);
    } finally {
      journal2.close();
    }

    // Verify SessionLockToucher throttles within interval and bounds map size
    const toucher = new SessionLockToucher(60_000, 2);
    assert.equal(toucher.touch(lockPath, 1_000_000), true);
    assert.equal(toucher.touch(lockPath, 1_010_000), false, 'must throttle within interval');
    assert.equal(toucher.touch(lockPath, 1_070_000), true, 'must touch again after interval');
  } finally {
    journal1.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('[P1-1] pruneStaleSessionLocks removes stale idle locks while preserving active and fresh locks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-p1-1-locks-'));
  const nowMs = Date.now();
  const staleDate = new Date(nowMs - 48 * 60 * 60 * 1000);
  const freshDate = new Date(nowMs - 60 * 60 * 1000);

  const staleIdlePath = join(dir, 'stale-idle.sqlite');
  const staleActivePath = join(dir, 'stale-active.sqlite');
  const freshIdlePath = join(dir, 'fresh-idle.sqlite');
  const orphanWalPath = join(dir, 'orphan-gone.sqlite-wal');

  // Create valid SQLite lock files
  for (const p of [staleIdlePath, staleActivePath, freshIdlePath]) {
    const tmp = new DatabaseSync(p);
    tmp.exec('CREATE TABLE IF NOT EXISTS t(x INTEGER)');
    tmp.close();
  }
  writeFileSync(staleIdlePath + '-wal', 'stale-wal');
  writeFileSync(staleIdlePath + '-shm', 'stale-shm');
  writeFileSync(orphanWalPath, 'orphan-wal');

  utimesSync(staleIdlePath, staleDate, staleDate);
  utimesSync(staleIdlePath + '-wal', staleDate, staleDate);
  utimesSync(staleActivePath, staleDate, staleDate);
  utimesSync(freshIdlePath, freshDate, freshDate);
  utimesSync(orphanWalPath, staleDate, staleDate);

  // Hold an active lock on staleActivePath
  const activeHolder = new DatabaseSync(staleActivePath, { timeout: 0 });
  activeHolder.exec('BEGIN IMMEDIATE');
  try {
    const result = pruneStaleSessionLocks(dir, { nowMs });
    assert.equal(result.scanned, 3);
    assert.equal(result.pruned, 1);
    assert.equal(result.skippedActive, 1);
    assert.equal(result.skippedFresh, 1);

    assert.equal(existsSync(staleIdlePath), false, 'stale idle lock must be removed');
    assert.equal(existsSync(staleIdlePath + '-wal'), false, 'companion -wal must be removed');
    assert.equal(existsSync(staleIdlePath + '-shm'), false, 'companion -shm must be removed');
    assert.equal(existsSync(orphanWalPath), false, 'orphaned stale -wal must be removed');
    assert.equal(existsSync(staleActivePath), true, 'actively held lock must NEVER be removed');
    assert.equal(existsSync(freshIdlePath), true, 'fresh lock must NEVER be removed');
  } finally {
    activeHolder.exec('ROLLBACK');
    activeHolder.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('[P1-1] pruneExpiredUpgradeSnapshot preserves active/rollback snapshots and reclaims confirmed expired snapshots', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-p1-1-snapshot-'));
  const snapshotDir = join(dir, 'upgrade-snapshot');
  const ensureSnapshot = () => {
    mkdirSync(snapshotDir, { recursive: true });
    writeFileSync(join(snapshotDir, 'manifest.json'), '{"version":"0.16.33"}\n');
  };
  const nowMs = Date.parse('2026-12-25T12:00:00.000Z');
  const baseState: Omit<UpgradeState, 'phase' | 'updatedAt'> = {
    kind: 'upgrade',
    fromVersion: '0.16.33',
    targetVersion: '0.16.34',
    startedAt: '2026-12-25T11:00:00.000Z',
    expectedReturnSec: 180,
    lastError: null,
    rollbackVersion: null,
    activePid: 12345,
  };

  try {
    // 1. Active/rollback/failed phases must NEVER delete snapshot
    for (const phase of [
      'preparing',
      'installing',
      'restarting',
      'verifying',
      'rolling_back',
      'failed',
    ] as const) {
      ensureSnapshot();
      saveUpgrade(dir, {
        ...baseState,
        phase,
        updatedAt: '2026-12-25T11:00:00.000Z',
      });
      const res = await pruneExpiredUpgradeSnapshot(dir, {
        currentVersion: '0.16.34',
        graceMs: 60_000,
        nowMs,
      });
      assert.equal(res.removed, false, `phase=${phase} must preserve snapshot`);
      assert.equal(res.reason, 'active_or_failed_upgrade');
      assert.equal(existsSync(snapshotDir), true);
    }

    // 2. Completed within grace period must preserve snapshot
    ensureSnapshot();
    saveUpgrade(dir, {
      ...baseState,
      phase: 'completed',
      updatedAt: '2026-12-25T11:55:00.000Z',
    });
    const withinGrace = await pruneExpiredUpgradeSnapshot(dir, {
      currentVersion: '0.16.34',
      graceMs: 10 * 60 * 1000,
      nowMs,
    });
    assert.equal(withinGrace.removed, false);
    assert.equal(withinGrace.reason, 'within_grace_period');
    assert.equal(existsSync(snapshotDir), true);

    // 3. Completed with version mismatch must preserve snapshot
    const mismatch = await pruneExpiredUpgradeSnapshot(dir, {
      currentVersion: '0.16.33',
      graceMs: 60_000,
      nowMs,
    });
    assert.equal(mismatch.removed, false);
    assert.equal(mismatch.reason, 'version_mismatch');
    assert.equal(existsSync(snapshotDir), true);

    // 4. Completed past grace period with matching version reclaims snapshot
    const confirmed = await pruneExpiredUpgradeSnapshot(dir, {
      currentVersion: '0.16.34',
      graceMs: 60_000,
      nowMs,
    });
    assert.equal(confirmed.removed, true);
    assert.equal(confirmed.reason, 'completed_confirmed');
    assert.equal(existsSync(snapshotDir), false);

    // 5. Rolled-back past grace period with matching rollback version reclaims snapshot
    ensureSnapshot();
    saveUpgrade(dir, {
      ...baseState,
      phase: 'rolled_back',
      rollbackVersion: '0.16.33',
      updatedAt: '2026-12-25T11:00:00.000Z',
    });
    const rolledBack = await pruneExpiredUpgradeSnapshot(dir, {
      currentVersion: '0.16.33',
      graceMs: 60_000,
      nowMs,
    });
    assert.equal(rolledBack.removed, true);
    assert.equal(rolledBack.reason, 'rolled_back_confirmed');
    assert.equal(existsSync(snapshotDir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('[P1-3] SessionDirectory.scoped() caches by revision/ownership/binding/epoch and accelerates 2,000-session reads', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-p1-3-scoped-'));
  const events = new EventStore(dir);
  try {
    let visibleCalls = 0;
    let mockOwnershipGen = 1;
    let hideOdd = false;

    const adapter: Adapter = {
      agent: 'codex',
      async list(): Promise<NativeSession[]> {
        return [];
      },
      async lookup() {
        throw new Error('unused');
      },
      async read() {
        throw new Error('unused');
      },
      async send() {
        throw new Error('unused');
      },
    };
    const realService = new PierService([{ adapter, source: 'local' }], () => true);
    const prefix = realService.sourceAgents[0]?.prefix;
    assert.ok(prefix, 'expected a registered binding prefix');

    const count = 2000;
    const baseMs = Date.parse('2026-12-25T12:00:00.000Z');
    const sessions: Session[] = [];
    for (let i = 0; i < count; i += 1) {
      // Interleave timestamps so sort does real work
      const offsetMs = ((i * 7919) % count) * 1000;
      sessions.push({
        id: `${prefix}.s-${i}`,
        nativeId: `s-${i}`,
        title: `Session ${i}`,
        cwd: '/workspace',
        agent: 'codex',
        updatedAt: new Date(baseMs - offsetMs).toISOString(),
        activity: { state: 'idle' },
      });
    }
    // Wrap realService to count visibleRecord calls and allow controlled ownershipGeneration bumps
    const serviceProxy = new Proxy(realService, {
      get(target, prop, receiver) {
        if (prop === 'ownershipGeneration') return mockOwnershipGen;
        if (prop === 'visibleRecord') {
          return (id: string, cwd: string) => {
            visibleCalls += 1;
            if (hideOdd && Number(id.split('-').at(-1)) % 2 === 1) return false;
            return target.visibleRecord(id, cwd);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const directory = new SessionDirectory(events, serviceProxy, new AbortController().signal);
    const snapshot = {
      revision: 42,
      directoryRevision: 42,
      completed: 1,
      observedAt: '2026-12-25T12:00:00.000Z',
      list: { sessions, issues: [] },
    };

    // Cold call: computes and sorts all 2,000 sessions
    const coldStart = performance.now();
    const first = directory.scoped(snapshot);
    const coldMs = performance.now() - coldStart;
    assert.equal(first.list.sessions.length, count);
    assert.equal(visibleCalls, count);

    // Mutate returned array to verify cache isolation
    first.list.sessions.pop();
    assert.equal(first.list.sessions.length, count - 1);

    // Warm calls: 20 repeated reads hit cache with 0 visibleRecord invocations
    const warmStart = performance.now();
    for (let i = 0; i < 20; i += 1) {
      const hit = directory.scoped(snapshot);
      assert.equal(hit.list.sessions.length, count);
    }
    const warmAvgMs = (performance.now() - warmStart) / 20;
    console.info(
      `[bench] SessionDirectory.scoped(2000): cold=${coldMs.toFixed(3)}ms warmAvg=${warmAvgMs.toFixed(4)}ms speedup=${(coldMs / Math.max(warmAvgMs, 0.0001)).toFixed(1)}x`,
    );
    assert.equal(visibleCalls, count, 'warm cache hits must not re-run visibleRecord()');
    assert.ok(
      warmAvgMs < coldMs,
      `expected cached scoped() (${warmAvgMs.toFixed(3)}ms) to beat cold sort (${coldMs.toFixed(3)}ms)`,
    );

    // Ownership generation change invalidates immediately
    hideOdd = true;
    mockOwnershipGen = 2;
    const afterOwnership = directory.scoped(snapshot);
    assert.equal(afterOwnership.list.sessions.length, count / 2);
    assert.equal(visibleCalls, count * 2);

    // invalidateSummary() invalidates immediately
    hideOdd = false;
    directory.invalidateSummary();
    const afterEpoch = directory.scoped(snapshot);
    assert.equal(afterEpoch.list.sessions.length, count);
    assert.equal(visibleCalls, count * 3);

    // bindingRevision change (syncBindings) invalidates immediately
    realService.syncBindings([{ adapter, source: 'other' }]);
    const afterBindings = directory.scoped(snapshot);
    assert.equal(afterBindings.list.sessions.length, 0);
    assert.equal(visibleCalls, count * 4);

    // Restore binding & test catalogRevision change invalidation
    realService.syncBindings([{ adapter, source: 'local' }]);
    const afterRestore = directory.scoped(snapshot);
    assert.equal(afterRestore.list.sessions.length, count);
    const callsBeforeRevBump = visibleCalls;
    const revBumped = directory.scoped({ ...snapshot, revision: 43 });
    assert.equal(revBumped.list.sessions.length, count);
    assert.equal(visibleCalls, callsBeforeRevBump + count);
  } finally {
    events.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
