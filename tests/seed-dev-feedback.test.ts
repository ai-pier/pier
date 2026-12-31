import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import {
  isPluginStateConflictError,
  readPluginStateConflict,
  type Adapter,
  type NativeSession,
} from '../packages/core/src/index.ts';
import type { PierPlugin } from '../packages/core/src/plugin.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  POSTGRES_MIGRATIONS,
  postgresTables,
  runPostgresMigrations,
} from '../apps/daemon/src/storage/postgres-schema.ts';
import {
  POSTGRES_EVENT_MIGRATIONS,
  POSTGRES_EVENT_MIGRATION_V2,
  postgresEventTables,
} from '../apps/daemon/src/storage/postgres-events-schema.ts';
import { PostgresEventStorage } from '../apps/daemon/src/storage/postgres-events.ts';
import { PostgresPluginStateStore } from '../apps/daemon/src/storage/postgres-plugin-state.ts';
import { type PluginStateStore } from '../apps/daemon/src/storage/plugin-state-store.ts';
import type { PgRunner } from '../apps/daemon/src/storage/postgres.ts';
import type { SqlExecutor } from '../apps/daemon/src/storage/types.ts';
import { aggregateDailyActivity } from '../apps/daemon/src/server/session-activity-daily.ts';
import { hashNewPassword } from '../apps/daemon/src/server/access-helpers.ts';

function makeStubAdapter(sessions: NativeSession[]): Adapter {
  return {
    agent: 'codex',
    async list() {
      return sessions;
    },
    async lookup(nativeId) {
      const found = sessions.find((s) => s.nativeId === nativeId);
      if (!found) throw new Error('not found');
      return found;
    },
    async read(nativeId) {
      const found = sessions.find((s) => s.nativeId === nativeId);
      if (!found) throw new Error('not found');
      return {
        session: {
          ...found,
          activity: found.activity ?? { state: 'idle' },
        },
        access: { mode: 'reply' as const },
        messages: [],
        turns: [],
      };
    },
    async send(nativeId) {
      return { nativeId };
    },
  };
}

function createPgliteRunner(db: PGlite): PgRunner {
  const executor: SqlExecutor = {
    query: (sql, params) => db.query(sql, params as never[] | undefined),
  };
  return {
    query: executor.query,
    async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
      await db.query('BEGIN');
      try {
        const value = await fn(executor);
        await db.query('COMMIT');
        return value;
      } catch (error) {
        await db.query('ROLLBACK');
        throw error;
      }
    },
    async withAdvisoryLock<T>(_key: string, fn: () => Promise<T>) {
      return { acquired: true as const, value: await fn() };
    },
    async ping() {
      return true;
    },
    async close() {
      await db.close();
    },
  };
}

async function runPluginStateOccContract(store: PluginStateStore) {
  // Missing record with expectedRevision=1 -> 409 conflict reporting currentRevision=0
  await assert.rejects(
    () => store.set('alice', 'occ-demo', { step: 1 }, { expectedRevision: 1 }),
    (err: unknown) => {
      assert.equal(isPluginStateConflictError(err), true);
      const conflict = readPluginStateConflict(err);
      assert.deepEqual(conflict, {
        currentRevision: 0,
        currentState: null,
        currentUpdatedAt: null,
      });
      return true;
    },
  );

  // Create-only expectedRevision=0 succeeds when missing
  const created = await store.set('alice', 'occ-demo', { step: 1 }, { expectedRevision: 0 });
  assert.equal(created.revision, 1);
  assert.deepEqual(created.state, { step: 1 });

  // Create-only expectedRevision=0 conflicts when record already exists
  await assert.rejects(
    () => store.set('alice', 'occ-demo', { step: 99 }, { expectedRevision: 0 }),
    (err: unknown) => {
      assert.equal(isPluginStateConflictError(err), true);
      const conflict = readPluginStateConflict(err);
      assert.equal(conflict?.currentRevision, 1);
      assert.deepEqual(conflict?.currentState, { step: 1 });
      assert.equal(conflict?.currentUpdatedAt, created.updatedAt);
      return true;
    },
  );

  // Matching expectedRevision=1 succeeds and increments revision to 2
  const updated = await store.set('alice', 'occ-demo', { step: 2 }, { expectedRevision: 1 });
  assert.equal(updated.revision, 2);
  assert.deepEqual(updated.state, { step: 2 });

  // Stale expectedRevision=1 conflicts and returns latest revision 2
  await assert.rejects(
    () => store.set('alice', 'occ-demo', { step: 3 }, { expectedRevision: 1 }),
    (err: unknown) => {
      const conflict = readPluginStateConflict(err);
      assert.equal(conflict?.currentRevision, 2);
      assert.deepEqual(conflict?.currentState, { step: 2 });
      return true;
    },
  );

  // Omitting expectedRevision remains backward-compatible unconditional overwrite
  const forced = await store.set('alice', 'occ-demo', { step: 4 });
  assert.equal(forced.revision, 3);
  assert.deepEqual(forced.state, { step: 4 });
}

test('PluginStateStore OCC contract parity across SQLite and PostgreSQL (PGlite)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-occ-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const journal = new SendJournal(dir);
  t.after(() => journal.close());

  await runPluginStateOccContract(journal.pluginState);

  const db = new PGlite();
  t.after(() => db.close());
  const runner = createPgliteRunner(db);
  await runPostgresMigrations((fn) => runner.transaction(fn), 'occ_test', POSTGRES_MIGRATIONS);
  const pgStore = new PostgresPluginStateStore(runner, postgresTables('occ_test'));
  await runPluginStateOccContract(pgStore);
});

test('PUT /api/plugins/:id/state OCC via query, If-Match, and SDK merge-and-retry', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-occ-http-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const demoPlugin: PierPlugin = {
    protocolVersion: 1,
    id: 'occ-plugin',
    name: 'OCC Plugin',
    server() {},
  };
  const workDir = join(dir, 'repo');
  const service = new PierService(
    [{ source: workDir, label: 'Codex', adapter: makeStubAdapter([]) }],
    () => true,
  );
  const journal = new SendJournal(dir);
  const events = new EventStore(dir);
  const app = buildServer({ service, journal, events, plugins: [demoPlugin] });
  t.after(async () => {
    await app.close();
    events.close();
    journal.close();
  });
  await app.ready();

  const auth = { authorization: `Bearer ${journal.token}` };

  // Create with ?expectedRevision=0
  const r1 = await app.inject({
    method: 'PUT',
    url: '/api/plugins/occ-plugin/state?expectedRevision=0',
    headers: { ...auth, 'content-type': 'application/json' },
    payload: JSON.stringify({ count: 1 }),
  });
  assert.equal(r1.statusCode, 200);
  assert.equal(r1.json().revision, 1);

  // Update with If-Match: W/"1"
  const r2 = await app.inject({
    method: 'PUT',
    url: '/api/plugins/occ-plugin/state',
    headers: { ...auth, 'content-type': 'application/json', 'if-match': 'W/"1"' },
    payload: JSON.stringify({ count: 2 }),
  });
  assert.equal(r2.statusCode, 200);
  assert.equal(r2.json().revision, 2);

  // Update with matching query + quoted If-Match
  const r3 = await app.inject({
    method: 'PUT',
    url: '/api/plugins/occ-plugin/state?expectedRevision=2',
    headers: { ...auth, 'content-type': 'application/json', 'if-match': '"2"' },
    payload: JSON.stringify({ count: 3 }),
  });
  assert.equal(r3.statusCode, 200);
  assert.equal(r3.json().revision, 3);

  // Mismatched query & If-Match -> 400
  const mismatch = await app.inject({
    method: 'PUT',
    url: '/api/plugins/occ-plugin/state?expectedRevision=2',
    headers: { ...auth, 'content-type': 'application/json', 'if-match': '"3"' },
    payload: JSON.stringify({ count: 4 }),
  });
  assert.equal(mismatch.statusCode, 400);

  // Invalid values -> 400
  for (const badUrl of [
    '/api/plugins/occ-plugin/state?expectedRevision=-1',
    '/api/plugins/occ-plugin/state?expectedRevision=1.5',
    '/api/plugins/occ-plugin/state?expectedRevision=abc',
  ]) {
    const badRes = await app.inject({
      method: 'PUT',
      url: badUrl,
      headers: { ...auth, 'content-type': 'application/json' },
      payload: JSON.stringify({ count: 4 }),
    });
    assert.equal(badRes.statusCode, 400, badUrl);
  }
  const badHeader = await app.inject({
    method: 'PUT',
    url: '/api/plugins/occ-plugin/state',
    headers: { ...auth, 'content-type': 'application/json', 'if-match': '*' },
    payload: JSON.stringify({ count: 4 }),
  });
  assert.equal(badHeader.statusCode, 400);

  // SDK client round-trip + conflict helper merge-and-retry
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: journal.token });
  await assert.rejects(
    () => client.writePluginState('occ-plugin', { count: 10 }, { expectedRevision: 1 }),
    (err: unknown) => {
      assert.equal(isPluginStateConflictError(err), true);
      const details = readPluginStateConflict<{ count: number }>(err);
      assert.equal(details?.currentRevision, 3);
      assert.deepEqual(details?.currentState, { count: 3 });
      assert.ok(details?.currentUpdatedAt);
      return true;
    },
  );
  const retried = await client.writePluginState(
    'occ-plugin',
    { count: 4 },
    { expectedRevision: 3 },
  );
  assert.equal(retried.revision, 4);
  assert.deepEqual(retried.state, { count: 4 });
});

test('aggregateDailyActivity shifts dates accurately across UTC, UTC+8, and UTC-5 with zero-filling', () => {
  // Reference "now": 2026-12-25T10:00:00.000Z
  const nowMs = Date.parse('2026-12-25T10:00:00.000Z');
  const rows = [
    // 2026-12-24 17:30Z -> 2026-12-24 in UTC, 2026-12-25 01:30 in UTC+8, 2026-12-24 12:30 in UTC-5
    { session: 's1', at: '2026-12-24T17:30:00.000Z' },
    { session: 's2', at: '2026-12-24T18:00:00.000Z' },
    { session: 's1', at: '2026-12-25T09:00:00.000Z' },
    // Invisible session should be excluded
    { session: 's-hidden', at: '2026-12-25T09:15:00.000Z' },
  ];
  const visible = new Set(['s1', 's2']);

  const utc = aggregateDailyActivity(rows, visible, 3, 0, nowMs);
  assert.equal(utc.days, 3);
  assert.equal(utc.tzOffsetMinutes, 0);
  assert.equal(utc.totalCompletedTurns, 3);
  assert.equal(utc.activeDays, 2);
  assert.deepEqual(utc.items, [
    { date: '2026-12-23', completedTurns: 0, activeSessions: 0 },
    { date: '2026-12-24', completedTurns: 2, activeSessions: 2 },
    { date: '2026-12-25', completedTurns: 1, activeSessions: 1 },
  ]);

  const utcPlus8 = aggregateDailyActivity(rows, visible, 3, 480, nowMs);
  assert.equal(utcPlus8.totalCompletedTurns, 3);
  assert.equal(utcPlus8.activeDays, 1);
  assert.deepEqual(utcPlus8.items, [
    { date: '2026-12-23', completedTurns: 0, activeSessions: 0 },
    { date: '2026-12-24', completedTurns: 0, activeSessions: 0 },
    { date: '2026-12-25', completedTurns: 3, activeSessions: 2 },
  ]);
});

test('completedTurnsSince parity across SQLite and PostgreSQL (PGlite)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-daily-events-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sqliteEvents = new EventStore(dir);
  t.after(() => sqliteEvents.close());
  sqliteEvents.appendDeviceEvents('dev1', 'epoch1', [
    {
      cwd: '/work',
      event: {
        cursor: 1,
        type: 'turn.completed',
        sessionId: 's1',
        agent: 'codex',
        observedAt: '2026-12-20T10:00:00.000Z',
        source: 'snapshot',
      },
    },
    {
      cwd: '/work',
      event: {
        cursor: 2,
        type: 'turn.completed',
        sessionId: 's1',
        agent: 'codex',
        observedAt: '2026-12-25T10:00:00.000Z',
        source: 'snapshot',
      },
    },
    {
      cwd: '/work',
      event: {
        cursor: 3,
        type: 'session.updated',
        sessionId: 's1',
        agent: 'codex',
        observedAt: '2026-12-25T11:00:00.000Z',
        source: 'snapshot',
      },
    },
  ]);
  const sqliteRows = sqliteEvents.completedTurnsSince('2026-12-24T00:00:00.000Z');
  assert.deepEqual(sqliteRows, [{ session: 'device.dev1.s1', at: '2026-12-25T10:00:00.000Z' }]);

  const db = new PGlite();
  t.after(() => db.close());
  const runner = createPgliteRunner(db);
  await runPostgresMigrations((fn) => runner.transaction(fn), 'daily_events_test', [
    ...POSTGRES_MIGRATIONS,
    POSTGRES_EVENT_MIGRATION_V2,
  ]);
  const pgEvents = new PostgresEventStorage(runner, postgresEventTables('daily_events_test'));
  await pgEvents.init();
  t.after(() => pgEvents.close());
  await pgEvents.appendDeviceEvents('dev1', 'epoch1', [
    {
      cwd: '/work',
      event: {
        cursor: 1,
        type: 'turn.completed',
        sessionId: 's1',
        agent: 'codex',
        observedAt: '2026-12-20T10:00:00.000Z',
        source: 'snapshot',
      },
    },
    {
      cwd: '/work',
      event: {
        cursor: 2,
        type: 'turn.completed',
        sessionId: 's1',
        agent: 'codex',
        observedAt: '2026-12-25T10:00:00.000Z',
        source: 'snapshot',
      },
    },
  ]);
  const pgRows = await pgEvents.completedTurnsSince('2026-12-24T00:00:00.000Z');
  assert.deepEqual(pgRows, [{ session: 'device.dev1.s1', at: '2026-12-25T10:00:00.000Z' }]);
});

test('standalone PostgresEventStorage provisions custom schema event tables, catalog_change_log, and composes with full migrations', async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  const runner = createPgliteRunner(db);
  const customSchema = 'standalone_events_custom';
  const tables = postgresEventTables(customSchema);

  // Initialize standalone without calling runPostgresMigrations() beforehand.
  const pgEvents = new PostgresEventStorage(runner, tables);
  await pgEvents.init();
  t.after(() => pgEvents.close());

  const revBefore = await pgEvents.directoryRevision();
  await pgEvents.upsertCatalogSession({
    id: 'codex.standalone.s1',
    nativeId: 's1',
    agent: 'codex',
    cwd: '/work',
    title: 'Standalone Custom Schema Session',
    updatedAt: '2026-12-25T10:00:00.000Z',
    activity: { state: 'idle' },
  });
  const revAfterInsert = await pgEvents.directoryRevision();
  assert.ok(revAfterInsert > revBefore, 'standalone PG upsert must advance directory_revision');

  const delta = await pgEvents.catalogChangesSince(revBefore);
  assert.equal(delta.fullSyncRequired, false);
  assert.equal(delta.changes.length, 1);
  assert.equal(delta.changes[0]?.op, 'upsert');
  assert.equal(delta.changes[0]?.sessionId, 'codex.standalone.s1');

  // Re-running full hub + event migrations on the same custom schema must succeed idempotently.
  await runPostgresMigrations((fn) => runner.transaction(fn), customSchema, [
    ...POSTGRES_MIGRATIONS,
    ...POSTGRES_EVENT_MIGRATIONS,
  ]);
  const applied = await runner.query<{ version: number | string }>(
    `SELECT version FROM "${customSchema}"."pier_schema_migrations" ORDER BY version ASC`,
  );
  const versions = applied.rows.map((r) => Number(r.version));
  for (const expectedVersion of [2, 6, 8, 9, 10, 22]) {
    assert.ok(
      versions.includes(expectedVersion),
      `expected event migration v${expectedVersion} recorded`,
    );
  }
});

test('GET /api/sessions/activity-daily enforces visible-session isolation, share 403, validation, and SDK round-trip', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-daily-http-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const workDir = join(dir, 'repo');
  const nowIso = new Date().toISOString();
  const baseSessions: NativeSession[] = [
    {
      nativeId: 's-alice',
      title: 'Alice Session',
      cwd: workDir,
      updatedAt: nowIso,
      activity: { state: 'idle' },
    },
    {
      nativeId: 's-bob',
      title: 'Bob Session',
      cwd: workDir,
      updatedAt: nowIso,
      activity: { state: 'idle' },
    },
  ];
  const service = new PierService(
    [{ source: workDir, label: 'Codex', adapter: makeStubAdapter(baseSessions) }],
    () => true,
  );
  const listed = await service.list();
  const aliceId = listed.sessions.find((s) => s.nativeId === 's-alice')!.id;
  const bobId = listed.sessions.find((s) => s.nativeId === 's-bob')!.id;

  const journal = new SendJournal(dir);
  journal.setSessionIsolation(aliceId, { delegatedOwnerId: 'alice' });
  journal.lockSessionPermissionMode(aliceId, 'read-only');
  journal.setSessionIsolation(bobId, { delegatedOwnerId: 'bob' });
  journal.lockSessionPermissionMode(bobId, 'read-only');

  const events = new EventStore(dir);
  const app = buildServer({
    service,
    journal,
    events: {
      ...events,
      epoch: events.epoch,
      subscribe: (l) => events.subscribe(l),
      subscribeDirectoryChanges: (l) => events.subscribeDirectoryChanges(l),
      appendDeviceEvents: (d, e, r, o) => events.appendDeviceEvents(d, e, r, o),
      stream: (s, r, u) => events.stream(s, r, u),
      brokerCursor: (e) => events.brokerCursor(e),
      advanceBrokerCursor: (e, s) => events.advanceBrokerCursor(e, s),
      applyBrokerStream: (e, s, sc, r, u) => events.applyBrokerStream(e, s, sc, r, u),
      trackedScope: (id) => events.trackedScope(id),
      requestCatalog: () => events.requestCatalog(),
      catalogWork: () => events.catalogWork(),
      catalogNeedsScan: () => events.catalogNeedsScan(),
      directoryRevision: () => events.directoryRevision(),
      catalogAfter: (rev) => events.catalogAfter(rev),
      notifyDirectoryChange: () => events.notifyDirectoryChange(),
      nativeText: (s, sample) => events.nativeText(s, sample),
      readLive: (id) => events.readLive(id),
      read: (id, load) => events.read(id, load),
      overlay: (d) => events.overlay(d),
      alignSourceAgents: (s) => events.alignSourceAgents(s),
      publishPluginEvent: (p, i) => events.publishPluginEvent(p, i),
      queueNative: (id, f) => events.queueNative(id, f),
      queueHistory: (id, tid) => events.queueHistory(id, tid),
      historyWork: (id) => events.historyWork(id),
      publishHints: (h) => events.publishHints(h),
      deviceCatalog: (d, p, c, s) => events.deviceCatalog(d, p, c, s),
      removeDevice: (d, s, o) => events.removeDevice(d, s, o),
      publishNative: () => events.publishNative(),
      catalog: (l, v, a, s) => events.catalog(l, v, a, s),
      upsertCatalogSession: (s) => events.upsertCatalogSession(s),
      known: (id) => events.known(id),
      pending: () => events.pending(),
      detail: (d, h, w) => events.detail(d, h, w),
      bounds: () => events.bounds(),
      replay: (a, s) => events.replay(a, s),
      page: (a, s) => events.page(a, s),
      withCollectorLock: (fn) => events.withCollectorLock(fn),
      ping: () => events.ping(),
      close: () => events.close(),
      async completedTurnsSince() {
        return [
          { session: aliceId, at: nowIso },
          { session: aliceId, at: nowIso },
          { session: bobId, at: nowIso },
          { session: 'codex.0123456789abcdef01234567.deleted', at: nowIso },
        ];
      },
    },
    policy: {
      resolvePrincipal: async (req) => {
        const authHeader = req.headers.authorization;
        if (authHeader === 'Bearer user-alice') return { id: 'alice', role: 'user' };
        return undefined;
      },
    },
  });
  t.after(async () => {
    await app.close();
    events.close();
    journal.close();
  });
  await app.ready();

  // Admin sees both alice (2) + bob (1) = 3 turns, excluding deleted session
  const adminRes = await app.inject({
    method: 'GET',
    url: '/api/sessions/activity-daily?days=7&tzOffsetMinutes=0',
    headers: { authorization: `Bearer ${journal.token}` },
  });
  assert.equal(adminRes.statusCode, 200);
  const adminBody = adminRes.json();
  assert.equal(adminBody.days, 7);
  assert.equal(adminBody.tzOffsetMinutes, 0);
  assert.equal(adminBody.totalCompletedTurns, 3);
  assert.equal(adminBody.activeDays, 1);
  assert.equal(adminBody.items.length, 7);

  // User principal alice only sees alice's 2 turns (bob's session is isolated)
  const aliceRes = await app.inject({
    method: 'GET',
    url: '/api/sessions/activity-daily?days=7&tzOffsetMinutes=480',
    headers: { authorization: 'Bearer user-alice' },
  });
  assert.equal(aliceRes.statusCode, 200);
  const aliceBody = aliceRes.json();
  assert.equal(aliceBody.tzOffsetMinutes, 480);
  assert.equal(aliceBody.totalCompletedTurns, 2);
  assert.equal(aliceBody.activeDays, 1);
  assert.equal(aliceBody.items[aliceBody.items.length - 1].activeSessions, 1);

  // Share guest -> 403
  const verifier = await hashNewPassword('pw1234');
  const share = await journal.createSessionShare(aliceId, 'read-only', verifier, null);
  const shareSession = await journal.issueShareSession(share.id, verifier);
  assert.ok(shareSession);
  const shareRes = await app.inject({
    method: 'GET',
    url: '/api/sessions/activity-daily',
    headers: { authorization: `Bearer ${shareSession.token}` },
  });
  assert.equal(shareRes.statusCode, 403);

  // Query validation -> 400
  for (const badUrl of [
    '/api/sessions/activity-daily?days=0',
    '/api/sessions/activity-daily?days=91',
    '/api/sessions/activity-daily?days=abc',
    '/api/sessions/activity-daily?tzOffsetMinutes=841',
    '/api/sessions/activity-daily?tzOffsetMinutes=-841',
    '/api/sessions/activity-daily?tzOffsetMinutes=1.5',
  ]) {
    const bad = await app.inject({
      method: 'GET',
      url: badUrl,
      headers: { authorization: `Bearer ${journal.token}` },
    });
    assert.equal(bad.statusCode, 400, badUrl);
  }

  // SDK client round-trip
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: journal.token });
  const sdkDaily = await client.readSessionDailyActivity({ days: 5, tzOffsetMinutes: 480 });
  assert.equal(sdkDaily.days, 5);
  assert.equal(sdkDaily.tzOffsetMinutes, 480);
  assert.equal(sdkDaily.totalCompletedTurns, 3);
  assert.equal(sdkDaily.items.length, 5);
});
