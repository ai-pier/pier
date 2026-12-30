import assert from 'node:assert/strict';
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { projectCompactCatalog, type Session } from '@ai-pier/core';
import { EventStore } from '../src/event-store.ts';
import { asEventStorage } from '../src/storage/sqlite.ts';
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
import type { SqlExecutor } from '../src/storage/types.ts';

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
