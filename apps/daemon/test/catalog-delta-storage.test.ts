import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { projectCompactCatalog, type Session, type SessionList } from '@ai-pier/core';
import { PierService, runtimeSourcePrefix } from '@ai-pier/core/service';
import type { FastifyReply, FastifyRequest } from 'fastify';
import Fastify from 'fastify';
import fastifySSE from '@fastify/sse';
import { buildSseCatalogPatch } from '../src/event-stream-catalog.ts';
import { eventRoutes } from '../src/event-stream.ts';
import {
  bindCatalogProjectionDeps,
  projectCatalogChangeSession,
  unbindCatalogProjectionDeps,
} from '../src/catalog-change-projector.ts';
import { DeviceHub } from '../src/device-hub.ts';
import { EventStore } from '../src/event-store.ts';
import { FederatedService } from '../src/federated-service.ts';
import { SendJournal } from '../src/journal.ts';
import { handleCatalogDeltaRequest } from '../src/server/catalog-delta.ts';
import { createSessionSummaryProjector } from '../src/server/session-summary-projector.ts';
import { asEventStorage, asJournalStorage } from '../src/storage/sqlite.ts';
import { POSTGRES_MIGRATIONS, runPostgresMigrations } from '../src/storage/postgres-schema.ts';
import {
  POSTGRES_EVENT_MIGRATION_V2,
  POSTGRES_EVENT_MIGRATION_V6,
  POSTGRES_EVENT_MIGRATION_V8,
  POSTGRES_EVENT_MIGRATION_V9,
  POSTGRES_EVENT_MIGRATION_V10,
  POSTGRES_EVENT_MIGRATION_V22,
  postgresEventTables,
} from '../src/storage/postgres-events-schema.ts';
import { PostgresEventStorage } from '../src/storage/postgres-events.ts';
import { recordSqliteCatalogChanges } from '../src/storage/sqlite-catalog-changelog.ts';
import type { EventStorage } from '../src/storage/event-types.ts';
import type { PairedDevice, SqlExecutor } from '../src/storage/types.ts';

type EventPgRunner = ConstructorParameters<typeof PostgresEventStorage>[0];

function makeSession(id: string, overrides: Partial<Session> = {}): Session {
  return {
    id,
    nativeId: id,
    agent: 'codex',
    cwd: '/tmp/workspace',
    title: `Session ${id}`,
    updatedAt: '2026-12-30T10:00:00.000Z',
    activity: { state: 'idle', since: '2026-12-30T10:00:00.000Z' },
    ...overrides,
  };
}

function createPgliteRunner(db: PGlite): EventPgRunner {
  const wrap = (exec: Pick<PGlite, 'query'>): SqlExecutor => ({
    query: async <T = Record<string, unknown>>(sql: string, params?: readonly unknown[]) => {
      const res = await exec.query<T>(sql, params ? [...params] : undefined);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
  });
  return {
    ...wrap(db),
    transaction: async <T>(fn: (tx: SqlExecutor) => Promise<T>) =>
      db.transaction((tx) => fn(wrap(tx))),
    withAdvisoryLock: async <T>(_key: string, fn: () => Promise<T>) => ({
      acquired: true as const,
      value: await fn(),
    }),
    ping: async () => true,
    close: async () => {
      await db.close();
    },
  };
}

async function runSymmetricCatalogChangeLogSuite(
  name: string,
  createStore: () => Promise<{ store: EventStorage; cleanup: () => Promise<void> }>,
) {
  const { store, cleanup } = await createStore();
  try {
    const s1 = makeSession('codex:s1', { title: 'First session' });
    const s2 = makeSession('codex:s2', { title: 'Second session' });
    await store.catalog({ sessions: [s1, s2], issues: [] }, () => true, ['codex'], {
      mode: 'reconcile',
      request: 1,
    });
    const rev1 = await store.directoryRevision();
    assert.ok(rev1 >= 1, `${name}: revision should advance after initial catalog`);

    // Single-session upsert update
    const s1Updated = makeSession('codex:s1', {
      title: 'First session updated',
      updatedAt: '2026-12-30T10:01:00.000Z',
      activity: { state: 'running', since: '2026-12-30T10:01:00.000Z' },
    });
    await store.upsertCatalogSession(s1Updated);
    const rev2 = await store.directoryRevision();
    assert.ok(rev2 > rev1, `${name}: revision should advance after upsert`);

    const delta1 = await store.catalogChangesSince!(rev1);
    assert.equal(delta1.fullSyncRequired, false, `${name}: delta should be served from log`);
    assert.equal(delta1.baseRevision, rev1);
    assert.equal(delta1.revision, rev2);
    assert.equal(delta1.changes.length, 1);
    assert.equal(delta1.changes[0]!.op, 'upsert');
    assert.equal(delta1.changes[0]!.sessionId, 'codex:s1');
    if (delta1.changes[0]!.op === 'upsert') {
      assert.equal(delta1.changes[0]!.session.title, 'First session updated');
      assert.equal(delta1.changes[0]!.session.activity.state, 'running');
    }
    const wireBytes = Buffer.byteLength(JSON.stringify(delta1), 'utf8');
    assert.ok(wireBytes < 1024, `${name}: single-session delta (${wireBytes} B) must be < 1 KB`);

    // Remove s2 via reconcile
    await store.catalog({ sessions: [s1Updated], issues: [] }, () => true, ['codex'], {
      mode: 'reconcile',
      request: 2,
    });
    const rev3 = await store.directoryRevision();
    assert.ok(rev3 > rev2);
    const delta2 = await store.catalogChangesSince!(rev2);
    assert.equal(delta2.fullSyncRequired, false);
    assert.equal(delta2.changes.length, 1);
    assert.equal(delta2.changes[0]!.op, 'remove');
    assert.equal(delta2.changes[0]!.sessionId, 'codex:s2');

    // No-op delta when already at current revision
    const emptyDelta = await store.catalogChangesSince!(rev3);
    assert.equal(emptyDelta.fullSyncRequired, false);
    assert.equal(emptyDelta.changes.length, 0);

    // Future cursor triggers explicit revision_reset
    const resetDelta = await store.catalogChangesSince!(rev3 + 99);
    assert.equal(resetDelta.fullSyncRequired, true);
    assert.equal(resetDelta.reason, 'revision_reset');

    // Directory-wide unindexed mutation (rename/archive) advances floor and requests fullSync
    const rev4 = await store.notifyDirectoryChange();
    assert.ok(rev4 > rev3);
    const afterFloor = await store.catalogChangesSince!(rev3);
    assert.equal(afterFloor.fullSyncRequired, true);
    assert.equal(afterFloor.reason, 'cursor_expired');
  } finally {
    await cleanup();
  }
}

test('SQLite persistent catalog change-log supports upsert/remove deltas, collapse, and cursor guards', async () => {
  await runSymmetricCatalogChangeLogSuite('sqlite', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pier-delta-sqlite-'));
    const raw = new EventStore(dir);
    const store = asEventStorage(raw);
    return {
      store,
      cleanup: async () => {
        await store.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  });
});

test('PostgreSQL (PGlite) persistent catalog change-log mirrors SQLite semantics symmetrically', async () => {
  await runSymmetricCatalogChangeLogSuite('postgres', async () => {
    const db = new PGlite();
    const runner = createPgliteRunner(db);
    await runPostgresMigrations((fn) => runner.transaction(fn), 'public', [
      ...POSTGRES_MIGRATIONS,
      POSTGRES_EVENT_MIGRATION_V2,
      POSTGRES_EVENT_MIGRATION_V6,
      POSTGRES_EVENT_MIGRATION_V8,
      POSTGRES_EVENT_MIGRATION_V9,
      POSTGRES_EVENT_MIGRATION_V10,
      POSTGRES_EVENT_MIGRATION_V22,
    ]);
    const store = new PostgresEventStorage(runner, postgresEventTables('public'));
    await store.init();
    return {
      store,
      cleanup: async () => {
        await store.close();
        await runner.close();
      },
    };
  });
});

test('SQLite catalog change-log enforces bounded retention and signals cursor_expired after pruning', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-delta-prune-'));
  const raw = new EventStore(dir);
  try {
    const db = (raw as unknown as { db: import('node:sqlite').DatabaseSync }).db;
    for (let rev = 1; rev <= 12; rev += 1) {
      db.prepare(
        `INSERT INTO event_settings VALUES('directory_revision',?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      ).run(String(rev));
      recordSqliteCatalogChanges(
        db,
        rev,
        [
          {
            op: 'upsert',
            sessionId: `codex:s${rev}`,
            cwd: '/tmp/workspace',
            session: makeSession(`codex:s${rev}`),
          },
        ],
        { maxRows: 5, maxBytes: 1024 * 1024, ttlMs: 60_000 },
      );
    }
    const expired = raw.catalogChangesSince(2);
    assert.equal(expired.fullSyncRequired, true);
    assert.equal(expired.reason, 'cursor_expired');

    const valid = raw.catalogChangesSince(10);
    assert.equal(valid.fullSyncRequired, false);
    assert.equal(valid.changes.length, 2);
    assert.deepEqual(
      valid.changes.map((c) => c.sessionId),
      ['codex:s11', 'codex:s12'],
    );
  } finally {
    raw.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('compact-v1 projection significantly shrinks 3,500-session catalog payload and Brotli wire size', () => {
  const sessions: Session[] = [];
  for (let i = 0; i < 3500; i += 1) {
    sessions.push(
      makeSession(`codex:session-${String(i).padStart(4, '0')}`, {
        title: `Investigate build pipeline latency and cache invalidation step #${i} `.repeat(4),
        cwd: `/data00/home/developer/workspace/project-${i % 12}`,
        updatedAt: `2026-12-30T10:${String(Math.floor(i / 60) % 60).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
        activity: {
          state: i % 20 === 0 ? 'failed' : i % 10 === 0 ? 'running' : 'idle',
          since: '2026-12-30T10:00:00.000Z',
          focus: {
            text: `Executing long diagnostic step output with verbose details for item ${i} `.repeat(
              4,
            ),
            since: '2026-12-30T10:00:00.000Z',
          },
        },
        ...(i % 20 === 0
          ? {
              lastFailure: {
                kind: 'unknown',
                code: 'E_TIMEOUT',
                detail: `Verbose stack trace and diagnostic payload for session ${i} `.repeat(10),
                retryable: true,
              },
            }
          : {}),
      }),
    );
  }
  const fullPayload = JSON.stringify({ sessions, issues: [] });
  const compactAll = projectCompactCatalog({ sessions, issues: [] });
  const compactFirstScreen = projectCompactCatalog({ sessions, issues: [] }, { limit: 100 });

  const fullBytes = Buffer.byteLength(fullPayload, 'utf8');
  const compactAllBytes = Buffer.byteLength(JSON.stringify(compactAll), 'utf8');
  const compactAllBr = brotliCompressSync(Buffer.from(JSON.stringify(compactAll)), {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
  }).byteLength;
  const compactFirstScreenBr = brotliCompressSync(Buffer.from(JSON.stringify(compactFirstScreen)), {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
  }).byteLength;

  assert.ok(
    compactAllBytes < fullBytes * 0.75,
    `compact-v1 raw (${compactAllBytes} B) should be meaningfully smaller than full (${fullBytes} B)`,
  );
  assert.ok(
    compactAllBr < 160 * 1024,
    `3,500-session compact-v1 Brotli (${compactAllBr} B) should be < 160 KiB`,
  );
  assert.ok(
    compactFirstScreenBr < 20 * 1024,
    `first-screen compact-v1 (limit=100) Brotli (${compactFirstScreenBr} B) should be < 20 KiB`,
  );
});

function createFakeReqReply() {
  const headers: Record<string, string> = {};
  const req = {
    log: { debug: () => {}, warn: () => {}, info: () => {} },
  } as unknown as FastifyRequest;
  const reply = {
    header(key: string, value: string) {
      headers[key] = value;
      return reply;
    },
  } as unknown as FastifyReply;
  return { req, reply, headers };
}

test('[P1-3] visibility/ownership revocation advances catalog_log_floor and forbids revision-advancing empty patches', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-p1-3-revocation-'));
  const raw = new EventStore(dir);
  const store = asEventStorage(raw);
  try {
    const s1 = makeSession('codex.0123456789abcdef01234567.s1', {
      nativeId: 's1',
      cwd: '/tmp/allowed',
    });
    const s2 = makeSession('codex.0123456789abcdef01234567.s2', {
      nativeId: 's2',
      cwd: '/tmp/revoked',
    });
    await store.catalog({ sessions: [s1, s2], issues: [] }, () => true, ['codex'], {
      mode: 'reconcile',
      request: 1,
    });
    const rev1 = await store.directoryRevision();

    // Workspace/ownership visibility revoked for s2: purged without emitting normal session.removed.
    await store.catalog(
      { sessions: [s1], issues: [] },
      (_id, cwd) => cwd === '/tmp/allowed',
      ['codex'],
      { mode: 'reconcile', request: 2 },
    );
    const rev2 = await store.directoryRevision();
    assert.ok(rev2 > rev1);

    // Storage layer must advance catalog_log_floor and require full sync instead of exposing a filterable remove.
    const delta = await store.catalogChangesSince!(rev1);
    assert.equal(delta.fullSyncRequired, true);
    assert.equal(delta.reason, 'cursor_expired');

    // Even if a remove entry sits in catalog_change_log (e.g. concurrent visibility revocation),
    // buildSseCatalogPatch MUST return undefined instead of an empty revision-advancing patch.
    const db = (raw as unknown as { db: import('node:sqlite').DatabaseSync }).db;
    const rev3 = rev2 + 1;
    db.prepare(
      `INSERT INTO event_settings VALUES('directory_revision',?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
    ).run(String(rev3));
    recordSqliteCatalogChanges(db, rev3, [{ op: 'remove', sessionId: s2.id, cwd: s2.cwd }]);

    const { req, reply, headers } = createFakeReqReply();
    const service = new PierService([], ({ cwd }) => cwd === '/tmp/allowed');
    const ssePatch = await buildSseCatalogPatch({
      store,
      service,
      req,
      fromRevision: rev2,
      toRevision: rev3,
    });
    assert.equal(
      ssePatch,
      undefined,
      'buildSseCatalogPatch must return undefined when a remove is filtered out by visibility',
    );

    // ACL-filtered remove (canReceiveEvent=false) must also return undefined (no leak, no revision advance).
    const ssePatchAclDenied = await buildSseCatalogPatch({
      store,
      service: new PierService([], () => true),
      req,
      fromRevision: rev2,
      toRevision: rev3,
      canReceiveEvent: () => false,
    });
    assert.equal(ssePatchAclDenied, undefined);

    // HTTP delta must also fall back to fullSyncRequired: true when canDeliverRemove rejects a revoked remove.
    const httpRes = await handleCatalogDeltaRequest(req, reply, rev2, 'compact-v1', undefined, {
      events: store,
      isDefaultAdmin: true,
      includeHidden: false,
      readFullCatalog: async (): Promise<SessionList> => ({
        catalog: { revision: rev3 },
        sessions: [s1],
        issues: [],
      }),
      filterSessions: async (sessions) => sessions,
      canDeliverRemove: async (_id, cwd) => cwd === '/tmp/allowed',
    });
    assert.equal(httpRes.mode, 'snapshot');
    assert.equal(httpRes.fullSyncRequired, true);
    assert.equal(httpRes.reason, 'scope_changed');
    assert.equal(headers['X-Pier-Catalog-Sync'], 'full');
    assert.deepEqual(
      httpRes.sessions.map((s) => s.id),
      [s1.id],
    );
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('[P1-3] PostgreSQL visibility revocation also advances catalog_log_floor symmetrically', async () => {
  const db = new PGlite();
  const runner = createPgliteRunner(db);
  await runPostgresMigrations((fn) => runner.transaction(fn), 'public', [
    ...POSTGRES_MIGRATIONS,
    POSTGRES_EVENT_MIGRATION_V2,
    POSTGRES_EVENT_MIGRATION_V6,
    POSTGRES_EVENT_MIGRATION_V8,
    POSTGRES_EVENT_MIGRATION_V9,
    POSTGRES_EVENT_MIGRATION_V10,
    POSTGRES_EVENT_MIGRATION_V22,
  ]);
  const store = new PostgresEventStorage(runner, postgresEventTables('public'));
  await store.init();
  try {
    const s1 = makeSession('codex:pg-s1', { cwd: '/tmp/ok' });
    const s2 = makeSession('codex:pg-s2', { cwd: '/tmp/revoked' });
    await store.catalog({ sessions: [s1, s2], issues: [] }, () => true, ['codex'], {
      mode: 'reconcile',
      request: 1,
    });
    const rev1 = await store.directoryRevision();
    await store.catalog(
      { sessions: [s1], issues: [] },
      (_id, cwd) => cwd === '/tmp/ok',
      ['codex'],
      {
        mode: 'reconcile',
        request: 2,
      },
    );
    const delta = await store.catalogChangesSince(rev1);
    assert.equal(delta.fullSyncRequired, true);
    assert.equal(delta.reason, 'cursor_expired');
  } finally {
    await store.close();
    await runner.close();
  }
});

test('[P1-4] remote incremental deltas project authoritative device ownership identically to full catalog for SSE and HTTP', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-p1-4-remote-device-'));
  const raw = new EventStore(dir);
  const store = asEventStorage(raw);
  const journal = new SendJournal(dir);
  const deviceId = randomUUID();
  const localId = 'codex.0123456789abcdef01234567.rem1';
  const federatedId = `device.${deviceId}.${localId}`;
  const cleanRemoteSession = makeSession(localId, {
    nativeId: 'rem1',
    cwd: '/remote/repo',
    title: 'Remote Work',
    updatedAt: '2026-12-30T11:00:00.000Z',
    activity: { state: 'running', since: '2026-12-30T11:00:00.000Z' },
  });

  let deviceRecord: PairedDevice | undefined = {
    id: deviceId,
    name: 'Alice MacBook',
    ownerId: 'user-alice',
    lastSeen: '2026-12-30T11:00:00.000Z',
    sessions: [cleanRemoteSession],
    issues: [],
  };

  const fakeHub = {
    online: (id: string) => id === deviceId && Boolean(deviceRecord),
    store: {
      id: 'hub-center',
      name: 'Hub Center',
      get: async (id: string) => (id === deviceId ? deviceRecord : undefined),
      list: async (ownerId?: string) => {
        if (!deviceRecord) return [];
        if (ownerId && deviceRecord.ownerId !== ownerId) return [];
        return [deviceRecord];
      },
      hasSessionRecord: async (devId: string, sessId: string, cwd: string) =>
        Boolean(
          deviceRecord &&
          devId === deviceId &&
          deviceRecord.sessions.some((s) => s.id === sessId && s.cwd === cwd),
        ),
    },
  } as unknown as DeviceHub;

  const service = new FederatedService([], () => true, fakeHub, journal);
  const projector = createSessionSummaryProjector({
    events: store,
    sessionQueue: journal.sessionQueue,
  });
  try {
    // Baseline catalog revision
    await store.catalog({ sessions: [], issues: [] }, () => true, ['codex'], {
      mode: 'reconcile',
      request: 1,
    });
    const rev1 = await store.directoryRevision();
    journal.setSessionTitle(federatedId, 'Pinned Remote Title');
    journal.lockSessionPermissionMode(federatedId, 'read-only');

    // Simulate Hub receiving device session upsert (stripped of self-reported `device` field).
    await store.deviceCatalog(deviceId, [], [cleanRemoteSession], { ownerId: 'user-alice' });
    const rev2 = await store.directoryRevision();
    assert.ok(rev2 > rev1);

    // 1. SSE patch for Alice (device owner) MUST include authoritative `device` metadata & annotations.
    const { req, reply } = createFakeReqReply();
    const ssePatch = await buildSseCatalogPatch({
      store,
      service,
      req,
      fromRevision: rev1,
      toRevision: rev2,
      principalId: 'user-alice',
      sessionSummaryProjector: projector,
      canReceiveEvent: (_req, sid) => sid === federatedId,
    });
    assert.ok(ssePatch, 'SSE patch should be emitted for authorized remote session');
    assert.equal(ssePatch.changes.length, 1);
    const sseEntry = ssePatch.changes[0]!;
    assert.equal(sseEntry.op, 'upsert');
    if (sseEntry.op === 'upsert') {
      assert.equal(sseEntry.session.id, federatedId);
      assert.deepEqual(sseEntry.session.device, {
        id: deviceId,
        name: 'Alice MacBook',
        online: true,
        lastSeen: '2026-12-30T11:00:00.000Z',
      });
      assert.equal(sseEntry.session.title, 'Pinned Remote Title');
      assert.equal(sseEntry.session.customTitle, 'Pinned Remote Title');
      assert.equal(sseEntry.session.maxPermissionMode, 'read-only');
    }

    // 2. HTTP delta for Alice (non-admin device owner): filter checks `s.device && owned.has(s.device.id)`.
    const ownedAlice = new Set<string>([deviceId]);
    const aliceDelta = await handleCatalogDeltaRequest(req, reply, rev1, 'compact-v1', undefined, {
      events: store,
      isDefaultAdmin: false,
      includeHidden: false,
      readFullCatalog: async () => ({ catalog: { revision: rev2 }, sessions: [], issues: [] }),
      projectSession: (session) =>
        projectCatalogChangeSession(session, { service, sessionSummaryProjector: projector }),
      filterSessions: async (sessions) =>
        sessions.filter((s) => Boolean(s.device && ownedAlice.has(s.device.id))),
    });
    assert.equal(
      aliceDelta.mode,
      'delta',
      'device owner must receive delta instead of dropping remote session',
    );
    assert.equal(aliceDelta.changes.length, 1);
    assert.equal(aliceDelta.changes[0]!.op, 'upsert');
    if (aliceDelta.changes[0]!.op === 'upsert') {
      assert.equal(aliceDelta.changes[0]!.session.device?.id, deviceId);
      assert.equal(aliceDelta.changes[0]!.session.device?.name, 'Alice MacBook');
      assert.equal(aliceDelta.changes[0]!.session.device?.online, true);
    }

    // 3. HTTP delta for Bob (not owner): MUST return fullSyncRequired: true (no empty delta advancing rev, no leak).
    const bobDelta = await handleCatalogDeltaRequest(req, reply, rev1, 'compact-v1', undefined, {
      events: store,
      isDefaultAdmin: false,
      includeHidden: false,
      readFullCatalog: async () => ({ catalog: { revision: rev2 }, sessions: [], issues: [] }),
      projectSession: (session) =>
        projectCatalogChangeSession(session, { service, sessionSummaryProjector: projector }),
      filterSessions: async () => [],
    });
    assert.equal(bobDelta.mode, 'snapshot');
    assert.equal(bobDelta.fullSyncRequired, true);
    assert.equal(bobDelta.sessions.length, 0);

    // 4. If remote device record disappears (projection incomplete), BOTH SSE and HTTP must force full sync.
    deviceRecord = undefined;
    const sseMissingDevice = await buildSseCatalogPatch({
      store,
      service,
      req,
      fromRevision: rev1,
      toRevision: rev2,
      sessionSummaryProjector: projector,
      canReceiveEvent: () => true,
    });
    assert.equal(sseMissingDevice, undefined);

    const httpMissingDevice = await handleCatalogDeltaRequest(
      req,
      reply,
      rev1,
      'compact-v1',
      undefined,
      {
        events: store,
        isDefaultAdmin: true,
        includeHidden: false,
        readFullCatalog: async () => ({ catalog: { revision: rev2 }, sessions: [], issues: [] }),
        projectSession: (session) =>
          projectCatalogChangeSession(session, { service, sessionSummaryProjector: projector }),
        filterSessions: async (sessions) => sessions,
      },
    );
    assert.equal(httpMissingDevice.mode, 'snapshot');
    assert.equal(httpMissingDevice.fullSyncRequired, true);
  } finally {
    projector.close();
    journal.close();
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('[P1-5] SQLite v21 upgrade initializes catalog_log_floor and enforces contiguous revision coverage', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-p1-5-sqlite-v21-'));
  try {
    // Step 1: Simulate a legacy v21 database at directory_revision=40 with no catalog_log_floor and empty log.
    const first = new EventStore(dir);
    const db1 = (first as unknown as { db: import('node:sqlite').DatabaseSync }).db;
    db1
      .prepare("DELETE FROM event_settings WHERE key IN ('catalog_log_floor','catalog_log_bytes')")
      .run();
    db1.prepare('DELETE FROM catalog_change_log').run();
    db1
      .prepare(
        `INSERT INTO event_settings VALUES('directory_revision','40')
         ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      )
      .run();
    first.close();

    // Step 2: Re-open on v22 -> initializeEventSchema must seed catalog_log_floor=40.
    const upgraded = new EventStore(dir);
    try {
      const db2 = (upgraded as unknown as { db: import('node:sqlite').DatabaseSync }).db;
      const floorRow = db2
        .prepare("SELECT value FROM event_settings WHERE key='catalog_log_floor'")
        .get() as { value?: string } | undefined;
      assert.equal(Number(floorRow?.value), 40);

      // Produce rev 41
      upgraded.upsertCatalogSession(makeSession('codex:after-upgrade', { title: 'Rev 41' }));
      assert.equal(upgraded.directoryRevision(), 41);

      // Client at rev 38 MUST NOT skip rev 39-40!
      const stale = upgraded.catalogChangesSince(38);
      assert.equal(stale.fullSyncRequired, true);
      assert.equal(stale.reason, 'cursor_expired');

      // Client at rev 40 CAN receive rev 41 cleanly.
      const fresh = upgraded.catalogChangesSince(40);
      assert.equal(fresh.fullSyncRequired, false);
      assert.equal(fresh.changes.length, 1);
      assert.equal(fresh.changes[0]!.sessionId, 'codex:after-upgrade');

      // Interior gap check: even if floor were reset to 40 and rev 42 is missing while rev 43 exists,
      // querying sinceRevision=40 MUST detect the missing rev 42 and require full sync.
      db2
        .prepare(
          `INSERT INTO event_settings VALUES('directory_revision','43')
           ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
        )
        .run();
      recordSqliteCatalogChanges(db2, 43, [
        {
          op: 'upsert',
          sessionId: 'codex:rev43',
          cwd: '/tmp/workspace',
          session: makeSession('codex:rev43'),
        },
      ]);
      const gapped = upgraded.catalogChangesSince(40);
      assert.equal(gapped.fullSyncRequired, true);
      assert.equal(gapped.reason, 'cursor_expired');
    } finally {
      upgraded.close();
    }

    // Step 3: Verify fresh v22 database preserves valid floor=0 across restarts.
    const freshDir = mkdtempSync(join(tmpdir(), 'pier-p1-5-sqlite-fresh-'));
    try {
      const storeA = new EventStore(freshDir);
      storeA.upsertCatalogSession(makeSession('codex:r1'));
      storeA.upsertCatalogSession(makeSession('codex:r2'));
      storeA.close();

      const storeB = new EventStore(freshDir);
      try {
        const deltaAfterRestart = storeB.catalogChangesSince(1);
        assert.equal(deltaAfterRestart.fullSyncRequired, false);
        assert.equal(deltaAfterRestart.changes.length, 1);
        assert.equal(deltaAfterRestart.changes[0]!.sessionId, 'codex:r2');
      } finally {
        storeB.close();
      }
    } finally {
      rmSync(freshDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('[P1-5] PostgreSQL v21 -> v22 migration seeds catalog_log_floor and single-CTE reader catches interior gaps', async () => {
  const db = new PGlite();
  const runner = createPgliteRunner(db);
  const tables = postgresEventTables('public');
  try {
    // Migrate only up to v21 (without v22 catalog_change_log)
    await runPostgresMigrations((fn) => runner.transaction(fn), 'public', [
      ...POSTGRES_MIGRATIONS,
      POSTGRES_EVENT_MIGRATION_V2,
      POSTGRES_EVENT_MIGRATION_V6,
      POSTGRES_EVENT_MIGRATION_V8,
      POSTGRES_EVENT_MIGRATION_V9,
      POSTGRES_EVENT_MIGRATION_V10,
    ]);
    await runner.query(
      `INSERT INTO ${tables.settings} (key, value) VALUES ('directory_revision', '40')`,
    );

    // Now run v22 migration
    await runPostgresMigrations((fn) => runner.transaction(fn), 'public', [
      ...POSTGRES_MIGRATIONS,
      POSTGRES_EVENT_MIGRATION_V2,
      POSTGRES_EVENT_MIGRATION_V6,
      POSTGRES_EVENT_MIGRATION_V8,
      POSTGRES_EVENT_MIGRATION_V9,
      POSTGRES_EVENT_MIGRATION_V10,
      POSTGRES_EVENT_MIGRATION_V22,
    ]);

    const floorRes = await runner.query<{ value: string }>(
      `SELECT value FROM ${tables.settings} WHERE key = 'catalog_log_floor'`,
    );
    assert.equal(Number(floorRes.rows[0]?.value), 40);

    const store = new PostgresEventStorage(runner, tables);
    await store.init();
    try {
      await store.upsertCatalogSession(makeSession('codex:pg-41'));
      assert.equal(await store.directoryRevision(), 41);

      // Client at 38 MUST be forced to full sync instead of receiving only [41].
      const stale = await store.catalogChangesSince(38);
      assert.equal(stale.fullSyncRequired, true);
      assert.equal(stale.reason, 'cursor_expired');

      // Client at 40 receives rev 41 cleanly.
      const valid = await store.catalogChangesSince(40);
      assert.equal(valid.fullSyncRequired, false);
      assert.equal(valid.changes.length, 1);
      assert.equal(valid.changes[0]!.sessionId, 'codex:pg-41');

      // Simulate interior revision gap (rev 42 missing, rev 43 present)
      await runner.query(
        `UPDATE ${tables.settings} SET value = '43' WHERE key = 'directory_revision'`,
      );
      await runner.query(
        `INSERT INTO ${tables.catalogChangeLog} (revision, seq, op, session_id, cwd, payload, byte_size, recorded_at)
         VALUES (43, 0, 'upsert', 'codex:pg-43', '/tmp/workspace', $1::jsonb, 200, $2)`,
        [JSON.stringify(makeSession('codex:pg-43')), Date.now()],
      );
      const gapped = await store.catalogChangesSince(40);
      assert.equal(gapped.fullSyncRequired, true);
      assert.equal(gapped.reason, 'cursor_expired');
    } finally {
      await store.close();
    }
  } finally {
    await runner.close();
  }
});

test('[R2-P1-4a] SSE injects authoritative sessionSummaryProjector preserving model/effort/serviceTier/completedAt and HTTP delta enforces visibleRecord', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-r2-p1-4a-'));
  const raw = new EventStore(dir);
  const store = asEventStorage(raw);
  const journal = new SendJournal(dir);
  const journalStorage = asJournalStorage(journal);
  const projector = createSessionSummaryProjector({
    events: store,
    sessionQueue: journalStorage.sessionQueue,
  });
  bindCatalogProjectionDeps(store, {
    journal: journalStorage,
    sessionSummaryProjector: projector,
  });

  const allowedCwd = '/tmp/allowed-workspace';
  const revokedCwd = '/tmp/revoked-workspace';
  const sourceName = 'test-codex-source';
  const prefix = runtimeSourcePrefix('codex', sourceName);
  const binding = {
    source: sourceName,
    adapter: { agent: 'codex' },
  } as unknown as ConstructorParameters<typeof PierService>[0][number];
  const service = new PierService([binding], ({ cwd }) => cwd === allowedCwd);
  const sessionId = `${prefix}.proj1`;
  const revokedId = `${prefix}.revoked1`;

  const app = Fastify();
  const shutdown = new AbortController();
  await app.register(fastifySSE.default);
  eventRoutes(
    app,
    store,
    service,
    shutdown.signal,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => 'admin',
  );
  const address = await app.listen({ host: '127.0.0.1', port: 0 });

  try {
    await store.catalog(
      {
        sessions: [
          makeSession(sessionId, {
            nativeId: 'proj1',
            cwd: allowedCwd,
            title: 'Initial',
          }),
        ],
        issues: [],
      },
      () => true,
      ['codex'],
      { mode: 'reconcile', request: 1 },
    );
    const rev1 = await store.directoryRevision();

    // Record authoritative summary selection & completion timestamp in projector.
    projector.recordSelection(sessionId, {
      model: 'gpt-5.4',
      effort: 'high',
      serviceTier: 'fast',
    });
    projector.recordCompleted(sessionId, '2026-12-30T12:34:56.000Z');

    // Open a real SSE stream via eventRoutes (WITHOUT passing explicit projector in options ->
    // proves store-bound authoritative projector is injected automatically on SSE path!).
    const streamAc = new AbortController();
    const sseResp = await fetch(`${address}/events`, {
      headers: { accept: 'text/event-stream' },
      signal: streamAc.signal,
    });
    assert.equal(sseResp.status, 200);
    const reader = sseResp.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuf = '';
    const readUntilEvent = async (eventName: string): Promise<string> => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const blocks = sseBuf.split('\n\n');
        for (let i = 0; i < blocks.length - 1; i += 1) {
          const block = blocks[i]!;
          if (block.includes(`event: ${eventName}`)) {
            sseBuf = blocks.slice(i + 1).join('\n\n');
            return block;
          }
        }
        const { value, done } = await reader.read();
        if (done) break;
        sseBuf += decoder.decode(value, { stream: true });
      }
      throw new Error(`Timed out waiting for SSE event ${eventName}`);
    };

    await readUntilEvent('ready');

    // Trigger raw upsert WITHOUT model/effort/serviceTier/lastCompletedAt.
    await store.upsertCatalogSession(
      makeSession(sessionId, {
        nativeId: 'proj1',
        cwd: allowedCwd,
        title: 'Updated title',
        updatedAt: '2026-12-30T12:35:00.000Z',
        activity: { state: 'idle', since: '2026-12-30T12:35:00.000Z' },
      }),
    );
    const rev2 = await store.directoryRevision();
    assert.ok(rev2 > rev1);

    const patchBlock = await readUntilEvent('catalog.patch');
    const dataLine = patchBlock.split('\n').find((line) => line.startsWith('data:'));
    assert.ok(dataLine, 'SSE catalog.patch must carry data payload');
    const parsedPatch = JSON.parse(dataLine!.slice(5).trim()) as {
      revision: number;
      changes: Array<{ op: string; session?: Session }>;
    };
    assert.equal(parsedPatch.revision, rev2);
    assert.equal(parsedPatch.changes.length, 1);
    const patchedSession = parsedPatch.changes[0]!.session!;
    assert.equal(patchedSession.model, 'gpt-5.4');
    assert.equal(patchedSession.effort, 'high');
    assert.equal(patchedSession.serviceTier, 'fast');
    assert.equal(patchedSession.lastCompletedAt, '2026-12-30T12:34:56.000Z');
    streamAc.abort();
    await reader.cancel().catch(() => {});

    // Missing sessionSummaryProjector MUST fail closed (undefined / fullSyncRequired: true).
    const { req, reply } = createFakeReqReply();
    const withoutProjectorSse = await buildSseCatalogPatch({
      store,
      service,
      req,
      fromRevision: rev1,
      toRevision: rev2,
      journal: journalStorage,
    });
    assert.equal(
      withoutProjectorSse,
      undefined,
      'buildSseCatalogPatch must return undefined when sessionSummaryProjector is missing',
    );
    const withoutProjectorHttp = await handleCatalogDeltaRequest(
      req,
      reply,
      rev1,
      'compact-v1',
      undefined,
      {
        events: store,
        isDefaultAdmin: true,
        includeHidden: false,
        readFullCatalog: async () => ({ catalog: { revision: rev2 }, sessions: [], issues: [] }),
        projectSession: (session) =>
          projectCatalogChangeSession(session, { service, journal: journalStorage }),
        filterSessions: async (sessions) => sessions,
      },
    );
    assert.equal(withoutProjectorHttp.mode, 'snapshot');
    assert.equal(withoutProjectorHttp.fullSyncRequired, true);

    // HTTP delta upsert MUST enforce service.visibleRecord (even when filterSessions allows all).
    await store.upsertCatalogSession(
      makeSession(revokedId, {
        nativeId: 'revoked1',
        cwd: revokedCwd,
        title: 'Invisible workspace session',
      }),
    );
    const rev3 = await store.directoryRevision();
    const httpInvisibleUpsert = await handleCatalogDeltaRequest(
      req,
      reply,
      rev2,
      'compact-v1',
      undefined,
      {
        events: store,
        isDefaultAdmin: true,
        includeHidden: false,
        readFullCatalog: async () => ({ catalog: { revision: rev3 }, sessions: [], issues: [] }),
        projectSession: (session) =>
          projectCatalogChangeSession(session, {
            service,
            journal: journalStorage,
            sessionSummaryProjector: projector,
          }),
        filterSessions: async (sessions) => sessions,
      },
    );
    assert.equal(httpInvisibleUpsert.mode, 'snapshot');
    assert.equal(httpInvisibleUpsert.fullSyncRequired, true);
    assert.equal(httpInvisibleUpsert.reason, 'scope_changed');
  } finally {
    shutdown.abort();
    unbindCatalogProjectionDeps(store, projector);
    projector.close();
    await app.close();
    journal.close();
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('[R2-P1-4b] source failure (catalog_issues) combined with another source upsert forces fullSyncRequired symmetrically in SQLite and PGlite', async () => {
  const runSuite = async (
    label: string,
    createStore: () => Promise<{ store: EventStorage; cleanup: () => Promise<void> }>,
  ) => {
    const { store, cleanup } = await createStore();
    try {
      const a1 = makeSession('codex:a1', {
        agent: 'codex',
        title: 'Source A active',
        activity: { state: 'running', since: '2026-12-30T10:00:00.000Z' },
      });
      const b1 = makeSession('claude:b1', { agent: 'claude', title: 'Source B existing' });
      await store.catalog({ sessions: [a1, b1], issues: [] }, () => true, ['codex', 'claude'], {
        mode: 'reconcile',
        request: 1,
      });
      const rev1 = await store.directoryRevision();

      // Same batch: Source A fails (catalog_issues gains error) AND Source B adds session b2!
      const b2 = makeSession('claude:b2', { agent: 'claude', title: 'Source B new' });
      await store.catalog(
        {
          sessions: [b1, b2],
          issues: [
            {
              agent: 'codex',
              code: 'unavailable',
              severity: 'error',
              message: 'Codex CLI unavailable',
            },
          ],
        },
        () => true,
        ['codex', 'claude'],
        { mode: 'reconcile', request: 2 },
      );
      const rev2 = await store.directoryRevision();
      assert.ok(rev2 > rev1, `${label}: revision must advance`);

      const deltaOnFail = await store.catalogChangesSince!(rev1);
      assert.equal(
        deltaOnFail.fullSyncRequired,
        true,
        `${label}: failing source A + adding source B must force fullSyncRequired`,
      );
      assert.equal(deltaOnFail.reason, 'cursor_expired');

      // While Source A still has an active error issue, upserting a Source A session must also
      // force full sync so raw non-unknown activity is never emitted via incremental delta.
      await store.upsertCatalogSession({
        ...a1,
        title: 'Source A touched while degraded',
        updatedAt: '2026-12-30T10:02:00.000Z',
      });
      const rev3 = await store.directoryRevision();
      const deltaWhileDegraded = await store.catalogChangesSince!(rev2);
      assert.equal(
        deltaWhileDegraded.fullSyncRequired,
        true,
        `${label}: upsert for currently degraded agent must force fullSyncRequired`,
      );

      // Recovery batch: Source A recovers (issues -> []) AND Source B updates b2 simultaneously!
      await store.catalog(
        {
          sessions: [a1, b1, { ...b2, title: 'Source B updated on recovery' }],
          issues: [],
        },
        () => true,
        ['codex', 'claude'],
        { mode: 'reconcile', request: 3 },
      );
      const rev4 = await store.directoryRevision();
      assert.ok(rev4 > rev3);
      const deltaOnRecover = await store.catalogChangesSince!(rev3);
      assert.equal(
        deltaOnRecover.fullSyncRequired,
        true,
        `${label}: recovering source A + updating source B must force fullSyncRequired`,
      );
    } finally {
      await cleanup();
    }
  };

  await runSuite('sqlite', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pier-r2-p1-4b-sqlite-'));
    const store = asEventStorage(new EventStore(dir));
    return {
      store,
      cleanup: async () => {
        await store.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  });

  await runSuite('postgres', async () => {
    const db = new PGlite();
    const runner = createPgliteRunner(db);
    await runPostgresMigrations((fn) => runner.transaction(fn), 'public', [
      ...POSTGRES_MIGRATIONS,
      POSTGRES_EVENT_MIGRATION_V2,
      POSTGRES_EVENT_MIGRATION_V6,
      POSTGRES_EVENT_MIGRATION_V8,
      POSTGRES_EVENT_MIGRATION_V9,
      POSTGRES_EVENT_MIGRATION_V10,
      POSTGRES_EVENT_MIGRATION_V22,
    ]);
    const store = new PostgresEventStorage(runner, postgresEventTables('public'));
    await store.init();
    return {
      store,
      cleanup: async () => {
        await store.close();
        await runner.close();
      },
    };
  });
});

test('upsertCatalogSession advances directory_revision on insert/change and skips unchanged writes symmetrically across SQLite and standalone custom-schema PostgreSQL', async () => {
  const runUpsertParity = async (
    label: string,
    factory: () => Promise<{ store: EventStorage; cleanup: () => Promise<void> }>,
  ) => {
    const { store, cleanup } = await factory();
    try {
      const rev0 = await store.directoryRevision();
      const s1 = makeSession('codex:upsert-parity', {
        title: 'Initial Title',
        updatedAt: '2026-12-30T10:00:00.000Z',
        activity: { state: 'running', since: '2026-12-30T10:00:00.000Z' },
      });
      await store.upsertCatalogSession(s1);
      const rev1 = await store.directoryRevision();
      assert.ok(rev1 > rev0, `${label}: new insert must advance directory_revision`);
      const gen1 = (await store.historyWork(s1.id)).observedGeneration;

      // Identical re-upsert must not bump directory_revision or pending_generation
      await store.upsertCatalogSession(s1);
      assert.equal(
        await store.directoryRevision(),
        rev1,
        `${label}: unchanged upsert must skip directory_revision bump`,
      );
      assert.equal(
        (await store.historyWork(s1.id)).observedGeneration,
        gen1,
        `${label}: unchanged upsert must skip observedGeneration bump`,
      );

      // Effective summary update must advance directory_revision and emit delta
      const s1Updated = makeSession('codex:upsert-parity', {
        title: 'Updated Title',
        updatedAt: '2026-12-30T10:01:00.000Z',
        activity: { state: 'idle', since: '2026-12-30T10:01:00.000Z' },
      });
      await store.upsertCatalogSession(s1Updated);
      const rev2 = await store.directoryRevision();
      assert.ok(rev2 > rev1, `${label}: effective update must advance directory_revision`);
      const delta = await store.catalogChangesSince!(rev1);
      assert.equal(delta.fullSyncRequired, false);
      assert.equal(delta.changes.length, 1);
      assert.equal(delta.changes[0]?.op, 'upsert');

      // Stale older updatedAt must be rejected without bumping directory_revision
      const s1Stale = makeSession('codex:upsert-parity', {
        title: 'Stale Title',
        updatedAt: '2026-12-30T09:59:00.000Z',
        activity: { state: 'running', since: '2026-12-30T09:59:00.000Z' },
      });
      await store.upsertCatalogSession(s1Stale);
      assert.equal(
        await store.directoryRevision(),
        rev2,
        `${label}: stale upsert must not advance directory_revision`,
      );
    } finally {
      await cleanup();
    }
  };

  await runUpsertParity('sqlite', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pier-upsert-parity-sqlite-'));
    const store = asEventStorage(new EventStore(dir));
    return {
      store,
      cleanup: async () => {
        await store.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  });

  await runUpsertParity('postgres-standalone-custom-schema', async () => {
    const db = new PGlite();
    const runner = createPgliteRunner(db);
    // Standalone initialization in custom schema without prior runPostgresMigrations()
    const store = new PostgresEventStorage(runner, postgresEventTables('upsert_parity_custom'));
    await store.init();
    return {
      store,
      cleanup: async () => {
        await store.close();
        await runner.close();
      },
    };
  });
});
