import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { Detail, Message, Session } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { eventRoutes, mergeMonotonicReadCursors } from '../apps/daemon/src/event-stream.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import type { SessionDirectory } from '../apps/daemon/src/session-directory.ts';
import {
  MAX_PG_NOTIFY_BYTES,
  createMemoryHubEventBus,
  createPostgresHubEventBus,
  splitReadCursorBusMessages,
} from '../apps/daemon/src/storage/event-bus.ts';
import { createPostgresHubStorage } from '../apps/daemon/src/storage/postgres.ts';
import {
  POSTGRES_MIGRATIONS,
  postgresTables,
  runPostgresMigrations,
} from '../apps/daemon/src/storage/postgres-schema.ts';
import { createSessionSearchCoordinator } from '../apps/daemon/src/storage/session-search-backfill.ts';
import { SqliteSessionSearchIndex } from '../apps/daemon/src/storage/session-search-index.ts';
import { PostgresSessionSearchStorage } from '../apps/daemon/src/storage/session-search-postgres.ts';
import type { SessionSearchStorage } from '../apps/daemon/src/storage/session-search-types.ts';
import {
  buildSubmissionMessageIndex,
  matchSubmissionFromIndex,
} from '../apps/web/src/submission-reconcile.ts';

function makeDetail(
  sessionId: string,
  updatedAt: string,
  messages: Array<{ id: string; role: 'user' | 'assistant'; text: string; at: string }>,
): Detail {
  const session: Session = {
    id: sessionId,
    nativeId: sessionId,
    agent: 'codex',
    cwd: '/tmp/workspace',
    title: `Session ${sessionId}`,
    updatedAt,
    activity: { state: 'idle' },
  };
  return {
    session,
    messages: messages.map((m, idx) => ({
      id: m.id,
      turnId: `t-${idx}`,
      role: m.role,
      text: m.text,
      at: m.at,
    })),
    turns: [],
    access: { mode: 'reply' },
    acceptsImages: false,
  };
}

test('E21 (SQLite + PGlite): stale backfill cannot overwrite newer foreground detail, same-second edits refresh, and representative hit ordering matches 100%', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-track77-e21-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const sqliteStorage = new SqliteSessionSearchIndex(dir);
  t.after(async () => {
    await sqliteStorage.close();
  });

  const pg = new PGlite();
  t.after(async () => {
    await pg.close();
  });
  const pgHub = createPostgresHubStorage({
    executor: pg,
    schema: 'public',
    stateDir: join(dir, 'pg-state'),
  });
  await pgHub.init();
  t.after(async () => {
    await pgHub.close();
  });
  const pgStorage = pgHub.sessionSearch!;

  const engines: Array<{ name: string; storage: SessionSearchStorage }> = [
    { name: 'sqlite', storage: sqliteStorage },
    { name: 'pglite', storage: pgStorage },
  ];

  // Part A: stale backfill paused while foreground observeDetail(B) commits -> resumed A must NOT overwrite B
  // + same-second prose edit (same updatedAt, same message count) MUST refresh index.
  for (const { name, storage } of engines) {
    const sid = `s-race-${name}`;
    const tOld = '2026-12-27T01:00:00.000Z';
    const tNew = '2026-12-27T01:00:05.000Z';
    let releaseRead!: (detail: Detail) => void;
    const readStarted = new Promise<void>((resolve) => {
      void resolve;
    });
    let markReadStarted!: () => void;
    const readStartedSignal = new Promise<void>((resolve) => {
      markReadStarted = resolve;
    });

    const eventsDir = join(dir, `events-${name}`);
    await mkdir(eventsDir, { recursive: true });
    const events = new EventStore(eventsDir);
    t.after(() => events.close());

    const sessionMeta: Session = {
      id: sid,
      nativeId: sid,
      agent: 'codex',
      cwd: '/tmp/workspace',
      title: 'Race Test',
      updatedAt: tOld,
      activity: { state: 'idle' },
    };

    const fakeService = {
      readBoundedLocal: async () => {
        markReadStarted();
        return new Promise<Detail>((resolve) => {
          releaseRead = resolve;
        });
      },
    } as unknown as PierService;

    const fakeDirectory = {
      read: async () => ({ sessions: [sessionMeta], issues: [] }),
    } as unknown as SessionDirectory;

    const coordinator = createSessionSearchCoordinator({
      storage,
      ownsStorage: false,
      service: fakeService,
      directory: fakeDirectory,
      events: events as never,
      initialDelayMs: null,
      yieldMs: 0,
      searchPriorityWindowMs: 0,
    });
    t.after(async () => {
      await coordinator.close();
    });

    void readStarted;
    const backfillPromise = coordinator.backfillOnce();
    await readStartedSignal;

    // While backfill is paused inside readBoundedLocal, foreground observes newer detail B.
    const detailB = makeDetail(sid, tNew, [
      { id: 'm1', role: 'user', text: 'foreground-fresh-token-beta', at: tNew },
    ]);
    coordinator.observeDetail(detailB);
    await delay(30);

    // Now resume stale backfill returning older snapshot A.
    releaseRead(
      makeDetail(sid, tOld, [
        { id: 'm1', role: 'user', text: 'stale-backfill-token-alpha', at: tOld },
      ]),
    );
    await backfillPromise;

    const visible = new Set([sid]);
    const hitNew = await storage.search({
      query: 'foreground-fresh-token-beta',
      visibleSessionIds: visible,
      limit: 5,
    });
    assert.equal(hitNew.hits.length, 1, `[${name}] newer foreground detail must remain indexed`);
    const hitOld = await storage.search({
      query: 'stale-backfill-token-alpha',
      visibleSessionIds: visible,
      limit: 5,
    });
    assert.equal(
      hitOld.hits.length,
      0,
      `[${name}] stale backfill must never overwrite newer index`,
    );

    // Direct storage guard: strictly older timestamp rejected even if called directly.
    const rejected = await storage.upsertSession(sid, tOld, [
      {
        messageId: 'm1',
        role: 'user',
        createdAt: tOld,
        content: 'direct-older-snapshot-should-be-rejected',
      },
    ]);
    assert.equal(rejected, false, `[${name}] storage must reject strictly older updatedAt`);

    // Same-second prose edit (identical updatedAt & message count) MUST refresh!
    const detailBEdited = makeDetail(sid, tNew, [
      { id: 'm1', role: 'user', text: 'same-second-edited-token-gamma', at: tNew },
    ]);
    coordinator.observeDetail(detailBEdited);
    await delay(30);
    const hitEdited = await storage.search({
      query: 'same-second-edited-token-gamma',
      visibleSessionIds: visible,
      limit: 5,
    });
    assert.equal(hitEdited.hits.length, 1, `[${name}] same-second prose edit must refresh index`);
  }

  // Part B: Insert recent window first, then backfill earlier history -> SQLite and PGlite
  // MUST return the exact same newest representative messageId (never MAX(rowid) old message).
  const sidOrder = 's-order-parity';
  const tRecent = '2026-12-27T02:10:00.000Z';
  const tEarlier = '2026-12-27T02:01:00.000Z';

  for (const { storage } of engines) {
    // Step 1: recent window inserted first (gets lower SQLite rowid)
    await storage.upsertSession(sidOrder, '', [
      {
        messageId: 'msg-recent',
        role: 'assistant',
        createdAt: tRecent,
        content: 'shared-parity-keyword newest response',
      },
    ]);
    // Step 2: full history backfilled later (earlier message inserted AFTER msg-recent, gets higher SQLite rowid)
    await storage.upsertSession(sidOrder, tRecent, [
      {
        messageId: 'msg-earlier',
        role: 'user',
        createdAt: tEarlier,
        content: 'shared-parity-keyword earliest prompt',
      },
      {
        messageId: 'msg-recent',
        role: 'assistant',
        createdAt: tRecent,
        content: 'shared-parity-keyword newest response',
      },
    ]);
  }

  const visibleParity = new Set([sidOrder]);
  const sqliteParity = await sqliteStorage.search({
    query: 'shared-parity-keyword',
    visibleSessionIds: visibleParity,
    limit: 5,
  });
  const pgParity = await pgStorage.search({
    query: 'shared-parity-keyword',
    visibleSessionIds: visibleParity,
    limit: 5,
  });

  assert.equal(sqliteParity.hits.length, 1);
  assert.equal(pgParity.hits.length, 1);
  assert.equal(sqliteParity.hits[0]!.messageId, 'msg-recent');
  assert.equal(pgParity.hits[0]!.messageId, 'msg-recent');
  assert.equal(sqliteParity.hits[0]!.messageId, pgParity.hits[0]!.messageId);
});

test('E20 (PG EventBus 7,900B NOTIFY budget): 79, 80, 100, and 500 read-cursor updates partition cleanly and converge 100% across instances', async (t) => {
  const pg = new PGlite();
  t.after(async () => {
    await pg.close();
  });
  const errors: Error[] = [];

  const publisherBus = createPostgresHubEventBus({
    schema: 'public',
    instanceId: 'hub-publisher-a',
    publisher: pg,
    directListener: pg,
    onError: (err) => errors.push(err),
  });
  const receiverBus = createPostgresHubEventBus({
    schema: 'public',
    instanceId: 'hub-receiver-b',
    publisher: pg,
    directListener: pg,
    onError: (err) => errors.push(err),
  });
  await publisherBus.init();
  await receiverBus.init();
  t.after(async () => {
    await publisherBus.close();
    await receiverBus.close();
  });

  for (const batchSize of [79, 80, 100, 500]) {
    const expected: Record<string, string> = {};
    for (let i = 0; i < batchSize; i += 1) {
      const sid = `device.node-alpha.codex.session-${String(i).padStart(4, '0')}-abcdef123456`;
      expected[sid] = `2026-12-27T02:00:${String(i % 60).padStart(2, '0')}.000Z`;
    }

    // Verify splitter keeps every frame strictly under MAX_PG_NOTIFY_BYTES.
    const frames = splitReadCursorBusMessages('principal-alice', expected, {
      originId: publisherBus.instanceId,
    });
    assert.ok(frames.length >= 1);
    for (const frame of frames) {
      const bytes = Buffer.byteLength(
        JSON.stringify({
          originId: publisherBus.instanceId,
          emittedAt: new Date().toISOString(),
          message: frame,
        }),
        'utf8',
      );
      assert.ok(
        bytes <= MAX_PG_NOTIFY_BYTES,
        `batch=${batchSize} frame bytes (${bytes}) must stay <= ${MAX_PG_NOTIFY_BYTES}`,
      );
    }

    const received: Record<string, string> = {};
    let frameCount = 0;
    const unsubscribe = receiverBus.subscribe((msg) => {
      if (msg.type === 'session.read_cursors.updated' && msg.principalId === 'principal-alice') {
        frameCount += 1;
        Object.assign(received, msg.cursors);
      }
    });

    // Publish full batch directly through PostgresHubEventBus (must auto-split without 7,900B error).
    await publisherBus.publish({
      type: 'session.read_cursors.updated',
      principalId: 'principal-alice',
      cursors: expected,
    });

    const deadline = Date.now() + 3_000;
    while (Object.keys(received).length < batchSize && Date.now() < deadline) {
      await delay(10);
    }
    unsubscribe();

    assert.equal(
      Object.keys(received).length,
      batchSize,
      `batch=${batchSize} must converge all entries across PG NOTIFY (frames=${frameCount})`,
    );
    assert.deepEqual(received, expected);
  }
  assert.equal(errors.length, 0, `unexpected PG bus errors: ${errors.map((e) => e.message)}`);

  // Oversized single entry guard must report warning without dropping normal entries.
  const oversizedReported: string[] = [];
  const mixed = {
    'valid-session-1': '2026-12-27T02:00:00.000Z',
    ['oversized-' + 'x'.repeat(8_200)]: '2026-12-27T02:00:01.000Z',
    'valid-session-2': '2026-12-27T02:00:02.000Z',
  };
  const guardedFrames = splitReadCursorBusMessages('principal-alice', mixed, {
    onOversizedEntry: (sid) => oversizedReported.push(sid),
  });
  assert.equal(oversizedReported.length, 1);
  const deliveredKeys = guardedFrames.flatMap((f) => Object.keys(f.cursors));
  assert.deepEqual(deliveredKeys.sort(), ['valid-session-1', 'valid-session-2']);
});

test('E25 (SSE event-driven wake): idle SSE connections do near-zero DB replays and wake in <200ms on new event', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-track77-e25-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const store = new EventStore(dir);
  t.after(() => store.close());

  let replayCalls = 0;
  const origReplay = store.replay.bind(store);
  store.replay = ((after: number, sessionId?: string) => {
    replayCalls += 1;
    return origReplay(after, sessionId);
  }) as typeof store.replay;

  const service = new PierService([], () => true);
  const journal = new SendJournal(dir);
  t.after(() => journal.close());

  const app = buildServer({
    service,
    journal,
    events: store,
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const clientControllers: AbortController[] = [];
  t.after(async () => {
    for (const c of clientControllers) c.abort();
    await app.close();
  });

  // Open 5 idle SSE connections concurrently.
  const CONNECTION_COUNT = 5;
  const decoders = Array.from({ length: CONNECTION_COUNT }, () => new TextDecoder());
  const buffers = Array.from({ length: CONNECTION_COUNT }, () => '');
  const readyPromises: Promise<void>[] = [];
  const receivedEventAt: number[] = [];

  for (let i = 0; i < CONNECTION_COUNT; i += 1) {
    const controller = new AbortController();
    clientControllers.push(controller);
    let markReady!: () => void;
    readyPromises.push(new Promise<void>((resolve) => (markReady = resolve)));

    const res = await fetch(`${baseUrl}/api/events`, {
      headers: {
        Accept: 'text/event-stream',
        Authorization: `Bearer ${journal.token}`,
      },
      signal: controller.signal,
    });
    assert.equal(res.status, 200);
    const reader = res.body!.getReader();
    void (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffers[i] += decoders[i]!.decode(value, { stream: true });
          if (buffers[i]!.includes('event: ready')) markReady();
          if (buffers[i]!.includes('e25-wake-probe')) {
            if (receivedEventAt[i] === undefined) receivedEventAt[i] = Date.now();
          }
        }
      } catch {
        /* aborted on cleanup */
      }
    })();
  }

  await Promise.all(readyPromises);
  const replaysAfterConnect = replayCalls;

  // Idle for 600ms: under old 100ms polling, 5 connections would do ~30 replays.
  // With event-driven wake (5s backstop), idle replays must be 0.
  await delay(600);
  const idleDelta = replayCalls - replaysAfterConnect;
  assert.equal(
    idleDelta,
    0,
    `expected 0 idle DB replays during 600ms window across 5 SSE connections, got ${idleDelta}`,
  );

  // Emit one new event and verify all 5 connections wake and receive it within 200ms.
  const emittedAt = Date.now();
  store.publishPluginEvent('test-plugin', {
    type: 'e25.wake.probe',
    sessionId: 's-e25',
    payload: { marker: 'e25-wake-probe' },
  });

  const deadline = Date.now() + 1_000;
  while (
    receivedEventAt.filter((ts) => ts !== undefined).length < CONNECTION_COUNT &&
    Date.now() < deadline
  ) {
    await delay(5);
  }

  for (let i = 0; i < CONNECTION_COUNT; i += 1) {
    assert.ok(receivedEventAt[i] !== undefined, `connection ${i} must receive wake event`);
    const latencyMs = receivedEventAt[i]! - emittedAt;
    assert.ok(latencyMs < 200, `connection ${i} wake latency (${latencyMs}ms) must be < 200ms`);
  }
});

test('P2-7 optimistic submission reconcile index runs in O(P + M) and preserves exact linkage/provisional semantics', () => {
  const M = 2_000;
  const P = 200;
  const messages: Message[] = [];
  for (let i = 0; i < M; i += 1) {
    messages.push({
      id: `m-${i}`,
      turnId: `turn-${Math.floor(i / 2)}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      text: `message body ${i}`,
      at: new Date(Date.parse('2026-12-27T00:00:00Z') + i * 1_000).toISOString(),
      ...(i % 2 === 0 && i < 200 ? { sourceMessageId: `req-${i / 2}` } : {}),
    });
  }
  // Add a provisional user overlay for req-provisional.
  messages.push({
    id: 'm-prov-1',
    turnId: 'turn-prov',
    role: 'user',
    text: 'pending provisional text',
    at: '2026-12-27T03:00:00Z',
    provisional: true,
    sourceMessageId: 'req-prov',
  });

  const start = performance.now();
  const index = buildSubmissionMessageIndex(messages);
  let linkedCount = 0;
  for (let p = 0; p < P; p += 1) {
    const res = matchSubmissionFromIndex(index, {
      requestId: `req-${p}`,
      text: `message body ${p * 2}`,
      clientId: `req-${p}`,
    });
    if (res.linked) linkedCount += 1;
  }
  const provMatch = matchSubmissionFromIndex(index, {
    requestId: 'req-prov',
    text: 'pending provisional text',
  });
  const textOnlyProvMatch = matchSubmissionFromIndex(index, {
    requestId: 'req-other',
    text: '  pending provisional text  ',
  });
  const elapsedMs = performance.now() - start;

  assert.equal(linkedCount, 100);
  assert.equal(provMatch.linked, false);
  assert.equal(provMatch.provisionalVisible, true);
  assert.equal(textOnlyProvMatch.linked, false);
  assert.equal(textOnlyProvMatch.provisionalVisible, true);
  assert.ok(elapsedMs < 100, `O(P + M) reconcile should complete rapidly, took ${elapsedMs}ms`);
});

test('P1-1: SQLite v2 and 2-pending-vacuum upgrade to v3 in-place without dropping messages, remote sessions, or FTS hits', async (t) => {
  for (const startVersion of ['2', '2-pending-vacuum'] as const) {
    const dir = await mkdtemp(join(tmpdir(), `pier-track77-p1-1-${startVersion}-`));
    t.after(async () => {
      await rm(dir, { recursive: true, force: true });
    });
    const dbPath = join(dir, 'search.sqlite');
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE search_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE indexed_sessions (
        session_id TEXT PRIMARY KEY,
        session_updated_at TEXT NOT NULL,
        message_count INTEGER NOT NULL,
        indexed_at TEXT NOT NULL
      );
      CREATE TABLE search_messages (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
        created_at TEXT NOT NULL,
        session_updated_at_ms INTEGER NOT NULL DEFAULT 0,
        content TEXT NOT NULL,
        UNIQUE(session_id, message_id)
      );
      CREATE VIRTUAL TABLE search_messages_fts USING fts5(
        content,
        content='search_messages',
        content_rowid='rowid',
        tokenize='trigram'
      );
      CREATE TRIGGER search_messages_ai AFTER INSERT ON search_messages BEGIN
        INSERT INTO search_messages_fts(rowid, content) VALUES (new.rowid, new.content);
      END;
      CREATE TRIGGER search_messages_ad AFTER DELETE ON search_messages BEGIN
        INSERT INTO search_messages_fts(search_messages_fts, rowid, content)
          VALUES ('delete', old.rowid, old.content);
      END;
      CREATE TRIGGER search_messages_au
      AFTER UPDATE OF content ON search_messages
      WHEN old.content != new.content
      BEGIN
        INSERT INTO search_messages_fts(search_messages_fts, rowid, content)
          VALUES ('delete', old.rowid, old.content);
        INSERT INTO search_messages_fts(rowid, content) VALUES (new.rowid, new.content);
      END;
      INSERT INTO search_meta (key, value) VALUES ('schema_version', '${startVersion}');
      INSERT INTO indexed_sessions (session_id, session_updated_at, message_count, indexed_at)
        VALUES ('device.mac-1.remote-s1', '2026-12-26T12:00:00.000Z', 2, '2026-12-26T12:00:00.000Z');
      INSERT INTO search_messages (session_id, message_id, role, created_at, session_updated_at_ms, content)
        VALUES ('device.mac-1.remote-s1', 'm-new', 'assistant', '2026-12-26T12:00:00.000Z', 1798286400000, 'preserved-v2-remote-needle newest');
      INSERT INTO search_messages (session_id, message_id, role, created_at, session_updated_at_ms, content)
        VALUES ('device.mac-1.remote-s1', 'm-old', 'user', '2026-12-26T11:00:00.000Z', 1798286400000, 'preserved-v2-remote-needle earliest');
    `);
    legacy.close();

    const upgraded = new SqliteSessionSearchIndex(dir);
    t.after(async () => {
      await upgraded.close();
    });

    const visible = new Set(['device.mac-1.remote-s1']);
    const hits = await upgraded.search({
      query: 'preserved-v2-remote-needle',
      visibleSessionIds: visible,
      limit: 5,
    });
    assert.equal(hits.hits.length, 1, `[${startVersion}] upgraded v2 data must remain searchable`);
    assert.equal(
      hits.hits[0]!.messageId,
      'm-new',
      `[${startVersion}] representative hit after lossless v2->v3 upgrade must be m-new`,
    );

    const meta = await upgraded.getIndexedSessionMeta('device.mac-1.remote-s1');
    assert.equal(meta?.coverage, 'full');
    assert.equal(meta?.sessionUpdatedAtMs, Date.parse('2026-12-26T12:00:00.000Z'));
    assert.ok((meta?.indexVersion ?? 0) >= 1);

    await upgraded.close();
    const verify = new DatabaseSync(dbPath);
    t.after(() => {
      if (verify.isOpen) verify.close();
    });
    const ver = verify
      .prepare("SELECT value FROM search_meta WHERE key = 'schema_version'")
      .get() as { value?: string };
    assert.equal(ver.value, '3');
    if (startVersion === '2-pending-vacuum') {
      const av = verify.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum?: number };
      assert.equal(Number(av.auto_vacuum), 2);
    }
    verify.exec("INSERT INTO search_messages_fts(search_messages_fts) VALUES ('integrity-check');");
  }
});

test('P1-2: PostgreSQL v17 -> v18 migration backfills timestamps and message_seq so representative hit stays a-new (never inverted to z-old)', async (t) => {
  const pg = new PGlite();
  t.after(async () => {
    await pg.close();
  });

  const runTx = async <T>(
    fn: (tx: {
      query: <R extends Record<string, unknown> = Record<string, unknown>>(
        sql: string,
        params?: readonly unknown[],
      ) => Promise<{ rows: R[]; rowCount: number }>;
    }) => Promise<T>,
  ): Promise<T> => {
    return pg.transaction(async (tx) => {
      return fn({
        async query<R extends Record<string, unknown> = Record<string, unknown>>(
          sql: string,
          params?: readonly unknown[],
        ) {
          const res = await tx.query<R>(sql, params ? [...params] : undefined);
          return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
        },
      });
    });
  };

  // Run migrations up to v17 only.
  const upTo17 = POSTGRES_MIGRATIONS.filter((m) => m.version <= 17);
  await runPostgresMigrations(runTx, 'public', upTo17);
  const tables = postgresTables('public');

  // Seed legacy v17 rows: z-old is lexicographically greater than a-new, but a-new is strictly newer!
  await pg.query(
    `INSERT INTO ${tables.sessionSearchSessions} (session_id, session_updated_at, message_count, indexed_at)
     VALUES ($1, $2, 2, $2)`,
    ['s-pg-v17', '2026-12-26T10:05:00.000Z'],
  );
  await pg.query(
    `INSERT INTO ${tables.sessionSearchMessages} (session_id, message_id, role, created_at, content)
     VALUES ($1, 'z-old', 'user', '2026-12-26T10:00:00.000Z', 'v17-upgrade-parity-needle older'),
            ($1, 'a-new', 'assistant', '2026-12-26T10:05:00.000Z', 'v17-upgrade-parity-needle newer')`,
    ['s-pg-v17'],
  );

  // Now apply v18+ migrations.
  const applied = await runPostgresMigrations(runTx, 'public', POSTGRES_MIGRATIONS);
  assert.deepEqual(
    applied,
    POSTGRES_MIGRATIONS.filter((m) => m.version > 17).map((m) => m.version),
  );

  const pgStorage = new PostgresSessionSearchStorage(
    {
      query: async <R extends Record<string, unknown> = Record<string, unknown>>(
        sql: string,
        params?: readonly unknown[],
      ) => {
        const res = await pg.query<R>(sql, params ? [...params] : undefined);
        return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
      },
      transaction: runTx,
      withAdvisoryLock: async <T>(_key: string, fn: () => Promise<T>) => ({
        acquired: true as const,
        value: await fn(),
      }),
      ping: async () => true,
      close: async () => {},
    },
    tables,
  );
  t.after(async () => {
    await pgStorage.close();
  });

  const hits = await pgStorage.search({
    query: 'v17-upgrade-parity-needle',
    visibleSessionIds: new Set(['s-pg-v17']),
    limit: 5,
  });
  assert.equal(hits.hits.length, 1);
  assert.equal(
    hits.hits[0]!.messageId,
    'a-new',
    'v18 migration backfill must keep representative hit as a-new (never inverted to z-old)',
  );
});

test('P1-3: Per-session single-flight coalesces concurrent activity B while backfill A is reading so B is never dropped', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-track77-p1-3-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const storage = new SqliteSessionSearchIndex(dir);
  t.after(async () => {
    await storage.close();
  });
  const events = new EventStore(dir);
  t.after(() => events.close());

  const sid = 's-p1-3-singleflight';
  const t1 = '2026-12-27T03:00:00.000Z';
  const t2 = '2026-12-27T03:00:01.000Z';
  let readCallCount = 0;
  let releaseFirstRead!: (detail: Detail) => void;
  let markFirstReadStarted!: () => void;
  const firstReadStarted = new Promise<void>((resolve) => {
    markFirstReadStarted = resolve;
  });

  const fakeService = {
    readBoundedLocal: async () => {
      readCallCount += 1;
      if (readCallCount === 1) {
        markFirstReadStarted();
        return new Promise<Detail>((resolve) => {
          releaseFirstRead = resolve;
        });
      }
      return makeDetail(sid, t2, [
        { id: 'm1', role: 'user', text: 'latest-activity-B-token-must-win', at: t2 },
      ]);
    },
  } as unknown as PierService;

  const fakeDirectory = {
    read: async () => ({
      sessions: [
        {
          id: sid,
          nativeId: sid,
          agent: 'codex' as const,
          cwd: '/tmp/workspace',
          title: 'Single Flight',
          updatedAt: t1,
          activity: { state: 'idle' as const },
        },
      ],
      issues: [],
    }),
  } as unknown as SessionDirectory;

  const coordinator = createSessionSearchCoordinator({
    storage,
    ownsStorage: false,
    service: fakeService,
    directory: fakeDirectory,
    events: events as never,
    initialDelayMs: null,
    debounceMs: 5,
    yieldMs: 0,
    searchPriorityWindowMs: 0,
  });
  t.after(async () => {
    await coordinator.close();
  });

  const backfillPromise = coordinator.backfillOnce();
  await firstReadStarted;

  // Trigger activity B while backfill A is paused in readBoundedLocal; wait past debounce so it coalesces.
  coordinator.notifySessionActivity(sid);
  await delay(25);
  assert.equal(readCallCount, 1, 'concurrent activity must NOT launch a second parallel read');

  // Now A finishes returning older content -> single-flight loop must immediately run B's trailing read.
  releaseFirstRead(
    makeDetail(sid, t1, [{ id: 'm1', role: 'user', text: 'older-backfill-A-token', at: t1 }]),
  );
  await backfillPromise;

  const deadline = Date.now() + 1_000;
  while (readCallCount < 2 && Date.now() < deadline) {
    await delay(10);
  }
  await delay(30);

  const visible = new Set([sid]);
  const hitB = await storage.search({
    query: 'latest-activity-B-token-must-win',
    visibleSessionIds: visible,
    limit: 5,
  });
  assert.equal(hitB.hits.length, 1, 'trailing activity B must be indexed and never dropped');
  assert.equal(readCallCount, 2);
});

test('P1-4 (SQLite + PGlite): cross-instance expectedIndexVersion rejects late same-millisecond staleAlpha after freshBeta commits', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-track77-p1-4-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const sqliteStorage = new SqliteSessionSearchIndex(dir);
  t.after(async () => {
    await sqliteStorage.close();
  });

  const pg = new PGlite();
  t.after(async () => {
    await pg.close();
  });
  const pgHub = createPostgresHubStorage({
    executor: pg,
    schema: 'public',
    stateDir: join(dir, 'pg-state'),
  });
  await pgHub.init();
  t.after(async () => {
    await pgHub.close();
  });

  const engines: Array<{ name: string; storage: SessionSearchStorage }> = [
    { name: 'sqlite', storage: sqliteStorage },
    { name: 'pglite', storage: pgHub.sessionSearch! },
  ];

  const sameMs = '2026-12-27T04:00:00.123Z';
  for (const { name, storage } of engines) {
    const sid = `s-p1-4-${name}`;
    const eventsDir = join(dir, `ev-${name}`);
    await mkdir(eventsDir, { recursive: true });
    const events = new EventStore(eventsDir);
    t.after(() => events.close());

    let releaseCoordA!: (detail: Detail) => void;
    let markAStarted!: () => void;
    const aStarted = new Promise<void>((resolve) => {
      markAStarted = resolve;
    });

    const serviceA = {
      readBoundedLocal: async () => {
        markAStarted();
        return new Promise<Detail>((resolve) => {
          releaseCoordA = resolve;
        });
      },
    } as unknown as PierService;
    const serviceB = {
      readBoundedLocal: async () =>
        makeDetail(sid, sameMs, [
          { id: 'm1', role: 'user', text: 'freshBeta-same-millisecond-winner', at: sameMs },
        ]),
    } as unknown as PierService;
    const dirMock = {
      read: async () => ({
        sessions: [
          {
            id: sid,
            nativeId: sid,
            agent: 'codex' as const,
            cwd: '/tmp/workspace',
            title: 'Dual Coord',
            updatedAt: sameMs,
            activity: { state: 'idle' as const },
          },
        ],
        issues: [],
      }),
    } as unknown as SessionDirectory;

    const coordA = createSessionSearchCoordinator({
      storage,
      ownsStorage: false,
      service: serviceA,
      directory: dirMock,
      events: events as never,
      initialDelayMs: null,
      yieldMs: 0,
      searchPriorityWindowMs: 0,
    });
    const coordB = createSessionSearchCoordinator({
      storage,
      ownsStorage: false,
      service: serviceB,
      directory: dirMock,
      events: events as never,
      initialDelayMs: null,
      yieldMs: 0,
      searchPriorityWindowMs: 0,
    });
    t.after(async () => {
      await coordA.close();
      await coordB.close();
    });

    const backfillA = coordA.backfillOnce();
    await aStarted;

    // Instance B commits freshBeta at the exact same millisecond while Instance A is paused.
    await coordB.backfillOnce();

    // Instance A resumes and tries to commit staleAlpha with the same millisecond timestamp.
    releaseCoordA(
      makeDetail(sid, sameMs, [
        { id: 'm1', role: 'user', text: 'staleAlpha-must-be-rejected', at: sameMs },
      ]),
    );
    await backfillA;

    const visible = new Set([sid]);
    const betaHits = await storage.search({
      query: 'freshBeta-same-millisecond-winner',
      visibleSessionIds: visible,
      limit: 5,
    });
    const alphaHits = await storage.search({
      query: 'staleAlpha-must-be-rejected',
      visibleSessionIds: visible,
      limit: 5,
    });
    assert.equal(betaHits.hits.length, 1, `[${name}] freshBeta must survive late staleAlpha`);
    assert.equal(
      alphaHits.hits.length,
      0,
      `[${name}] staleAlpha must be rejected by expectedIndexVersion`,
    );
  }
});

test('P1-5 (SQLite + PGlite): same-version windowed tail refresh over full 201-turn index preserves turn-1 assistant historicNeedle', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-track77-p1-5-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const sqliteStorage = new SqliteSessionSearchIndex(dir);
  t.after(async () => {
    await sqliteStorage.close();
  });

  const pg = new PGlite();
  t.after(async () => {
    await pg.close();
  });
  const pgHub = createPostgresHubStorage({
    executor: pg,
    schema: 'public',
    stateDir: join(dir, 'pg-state'),
  });
  await pgHub.init();
  t.after(async () => {
    await pgHub.close();
  });

  const baseMs = Date.parse('2026-12-27T00:00:00.000Z');
  const fullMessages: Array<{
    messageId: string;
    role: 'user' | 'assistant';
    createdAt: string;
    content: string;
  }> = [];
  for (let turn = 1; turn <= 201; turn += 1) {
    fullMessages.push({
      messageId: `u-${turn}`,
      role: 'user',
      createdAt: new Date(baseMs + turn * 2_000).toISOString(),
      content: `user prompt turn ${turn}`,
    });
    fullMessages.push({
      messageId: `a-${turn}`,
      role: 'assistant',
      createdAt: new Date(baseMs + turn * 2_000 + 1_000).toISOString(),
      content:
        turn === 1 ? 'earliest assistant historicNeedle preserved' : `assistant reply turn ${turn}`,
    });
  }
  const sameUpdatedAt = new Date(baseMs + 201 * 2_000 + 1_000).toISOString();
  // Tail window omits turn 1 (turns 2..201 only).
  const tailMessages = fullMessages.slice(2);

  for (const [name, storage] of [
    ['sqlite', sqliteStorage],
    ['pglite', pgHub.sessionSearch!],
  ] as const) {
    const sid = `s-p1-5-${name}`;
    // Initial full index (allow 402 rows so turn 1 assistant is included in full coverage).
    await storage.upsertSession(sid, sameUpdatedAt, fullMessages, {
      coverage: 'full',
      maxMessagesPerSession: 500,
    });
    // Same-version windowed tail refresh (history.before present).
    await storage.upsertSession(sid, sameUpdatedAt, tailMessages, {
      coverage: 'tail',
      preserveHeadUserCount: 5,
      maxMessagesPerSession: 400,
    });

    const visible = new Set([sid]);
    const historicHit = await storage.search({
      query: 'historicNeedle',
      visibleSessionIds: visible,
      limit: 5,
    });
    assert.equal(
      historicHit.hits.length,
      1,
      `[${name}] turn-1 assistant historicNeedle must NOT be deleted by same-version tail refresh`,
    );
    const meta = await storage.getIndexedSessionMeta?.(sid);
    assert.equal(meta?.coverage, 'full', `[${name}] coverage must remain 'full'`);
  }
});

test('P2-1: SQLite >200 visible sessions short-word search scans by global message recency without starvation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-track77-p2-1-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const storage = new SqliteSessionSearchIndex(dir);
  t.after(async () => {
    await storage.close();
  });

  const visible = new Set<string>();
  const oldBaseMs = Date.parse('2026-12-01T00:00:00.000Z');
  const recentSessionAt = '2026-12-27T05:00:00.000Z';

  // Create 205 visible sessions; give 20 large noise sessions (with high session_id) 250 old messages each (5,000 rows > 4,000 budget).
  for (let s = 0; s < 205; s += 1) {
    const sid = `z-session-${String(s).padStart(4, '0')}`;
    visible.add(sid);
    if (s < 20) {
      const noise = Array.from({ length: 250 }, (_, m) => ({
        messageId: `n-${m}`,
        role: 'user' as const,
        createdAt: new Date(oldBaseMs + m * 1_000).toISOString(),
        content: `noise padding entry ${m}`,
      }));
      await storage.upsertSession(sid, recentSessionAt, noise);
    } else if (s === 204) {
      // Target session with a smaller session_id ('a-target') would be starved if ordered by session_id DESC.
      const targetId = 'a-target-recent-short-word';
      visible.add(targetId);
      await storage.upsertSession(targetId, recentSessionAt, [
        {
          messageId: 'm-go',
          role: 'user',
          createdAt: recentSessionAt,
          content: 'let us run go build now',
        },
      ]);
    } else {
      await storage.upsertSession(sid, '2026-12-20T00:00:00.000Z', [
        {
          messageId: 'm-1',
          role: 'user',
          createdAt: '2026-12-20T00:00:00.000Z',
          content: 'filler text without needle',
        },
      ]);
    }
  }

  assert.ok(visible.size > 200);
  const res = await storage.search({
    query: 'go',
    visibleSessionIds: visible,
    limit: 5,
  });
  assert.equal(res.hits.length, 1);
  assert.equal(res.hits[0]!.sessionId, 'a-target-recent-short-word');
});

test('P2-2 & P2-3: SSE read-cursor coalescing keeps monotonic max timestamp, resists 150 normal event bursts, and cleans all 4 listeners synchronously on backpressured socket destroy', async (t) => {
  // Unit verification of monotonic merge (11:00 must never regress to 10:00).
  const merged: Record<string, string> = {};
  mergeMonotonicReadCursors(merged, { s1: '2026-12-27T11:00:00.000Z' });
  mergeMonotonicReadCursors(merged, {
    s1: '2026-12-27T10:00:00.000Z',
    s2: '2026-12-27T10:30:00.000Z',
  });
  assert.equal(merged.s1, '2026-12-27T11:00:00.000Z');
  assert.equal(merged.s2, '2026-12-27T10:30:00.000Z');

  // Instrument all 4 listener categories on a real Fastify SSE server.
  const dir = await mkdtemp(join(tmpdir(), 'pier-track77-p2-2-3-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const store = new EventStore(dir);
  t.after(() => store.close());

  let storeListenerCount = 0;
  let dirListenerCount = 0;
  let busListenerCount = 0;
  const origSub = store.subscribe.bind(store);
  store.subscribe = ((fn) => {
    storeListenerCount += 1;
    const unsub = origSub(fn);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      storeListenerCount -= 1;
      unsub();
    };
  }) as typeof store.subscribe;

  const origDirSub = store.subscribeDirectoryChanges.bind(store);
  store.subscribeDirectoryChanges = ((fn) => {
    dirListenerCount += 1;
    const unsub = origDirSub(fn);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      dirListenerCount -= 1;
      unsub();
    };
  }) as typeof store.subscribeDirectoryChanges;

  const rawBus = createMemoryHubEventBus({ instanceId: 'p2-bus' });
  const instrumentedBus = {
    ...rawBus,
    subscribe(listener: Parameters<typeof rawBus.subscribe>[0]) {
      busListenerCount += 1;
      const unsub = rawBus.subscribe(listener);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        busListenerCount -= 1;
        unsub();
      };
    },
  };

  const service = new PierService([], () => true);
  const journal = new SendJournal(dir);
  t.after(() => journal.close());

  const app = buildServer({
    service,
    journal,
    events: store,
    eventBus: instrumentedBus,
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;
  t.after(async () => {
    await app.close();
  });

  // Record baseline internal server listeners before any SSE client connects.
  const baseStore = storeListenerCount;
  const baseDir = dirListenerCount;
  const baseBus = busListenerCount;

  // Part 1 (P2-2): Open SSE client, publish read_cursors (11:00 then stale 10:00) + 150 queue bursts -> read_cursors must NOT be evicted and must deliver 11:00.
  const sseAbort = new AbortController();
  t.after(() => sseAbort.abort());
  const res = await fetch(`http://127.0.0.1:${port}/api/events`, {
    headers: {
      Accept: 'text/event-stream',
      Authorization: `Bearer ${journal.token}`,
    },
    signal: sseAbort.signal,
  });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let streamBuf = '';
  const readUntil = async (predicate: (buf: string) => boolean, timeoutMs = 2_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate(streamBuf) && Date.now() < deadline) {
      const chunk = await Promise.race([
        reader.read(),
        delay(50).then(() => ({ done: false, value: undefined })),
      ]);
      if (chunk.value) streamBuf += decoder.decode(chunk.value, { stream: true });
    }
  };
  await readUntil((b) => b.includes('event: ready'));

  await rawBus.publish({
    type: 'session.read_cursors.updated',
    principalId: 'admin',
    cursors: { 's-p2-2': '2026-12-27T11:00:00.000Z' },
  });
  await rawBus.publish({
    type: 'session.read_cursors.updated',
    principalId: 'admin',
    cursors: { 's-p2-2': '2026-12-27T10:00:00.000Z' },
  });
  for (let i = 0; i < 150; i += 1) {
    await rawBus.publish({
      type: 'session.queue.changed',
      sessionId: `s-queue-${i}`,
      queuedCount: i + 1,
    });
  }
  await readUntil((b) => b.includes('session.read_cursors.updated'));
  assert.ok(
    streamBuf.includes('session.read_cursors.updated'),
    'read-cursor update must survive 150 normal queue event bursts',
  );
  assert.ok(
    streamBuf.includes('2026-12-27T11:00:00.000Z'),
    'coalesced read-cursor update must preserve max timestamp 11:00',
  );
  sseAbort.abort();
  await delay(60);

  // Part 2 (P2-3): Raw TCP socket pauses reading under heavy SSE backpressure, then calls socket.destroy().
  const rawSocket = net.createConnection({ host: '127.0.0.1', port });
  await new Promise<void>((resolve, reject) => {
    rawSocket.once('connect', resolve);
    rawSocket.once('error', reject);
  });
  rawSocket.write(
    `GET /api/events HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAccept: text/event-stream\r\nAuthorization: Bearer ${journal.token}\r\n\r\n`,
  );
  await new Promise<void>((resolve) => {
    rawSocket.once('data', () => {
      rawSocket.pause();
      resolve();
    });
  });

  // Confirm SSE listeners are attached above baseline.
  assert.ok(storeListenerCount > baseStore, 'SSE connection should attach store listener');
  assert.ok(dirListenerCount > baseDir, 'SSE connection should attach directory listener');
  assert.ok(busListenerCount > baseBus, 'SSE connection should attach bus listener');

  // Flood large plugin events to induce @fastify/sse backpressure, then abruptly destroy socket.
  const bigPayload = 'x'.repeat(16_384);
  for (let i = 0; i < 40; i += 1) {
    store.publishPluginEvent('backpressure-test', {
      type: 'bp.frame',
      sessionId: 's-bp',
      payload: { idx: i, pad: bigPayload },
    });
  }
  await delay(30);
  rawSocket.destroy();

  const cleanupDeadline = Date.now() + 2_000;
  while (
    (storeListenerCount !== baseStore ||
      dirListenerCount !== baseDir ||
      busListenerCount !== baseBus) &&
    Date.now() < cleanupDeadline
  ) {
    await delay(20);
  }

  assert.equal(
    storeListenerCount,
    baseStore,
    'store listeners must return to baseline after backpressured socket destroy',
  );
  assert.equal(
    dirListenerCount,
    baseDir,
    'directory listeners must return to baseline after backpressured socket destroy',
  );
  assert.equal(
    busListenerCount,
    baseBus,
    'eventBus listeners must return to baseline after backpressured socket destroy',
  );

  // Part 3 (P2-3 deterministic): stuck/unresolved backpressured reply.sse.send() destroyed via req.raw close
  // MUST synchronously tear down all 4 listener categories (store, directory, eventBus, maintenanceListeners).
  let routeHandler!: (req: unknown, reply: unknown) => Promise<unknown>;
  const fakeApi = {
    get(
      _path: string,
      _opts: unknown,
      handler: (req: unknown, reply: unknown) => Promise<unknown>,
    ) {
      routeHandler = handler;
    },
  };
  const directMaintenance = new Set<
    (notice?: import('../packages/core/src/index.ts').DeviceMaintenance) => Promise<void>
  >();
  const directShutdown = new AbortController();
  eventRoutes(
    fakeApi as never,
    store,
    service,
    directShutdown.signal,
    undefined,
    undefined,
    undefined,
    instrumentedBus,
    directMaintenance,
  );

  const reqRaw = new EventEmitter() as EventEmitter & { destroyed: boolean };
  reqRaw.destroyed = false;
  const replyRaw = new EventEmitter() as EventEmitter & { destroyed: boolean };
  replyRaw.destroyed = false;
  let sendEntered!: () => void;
  const sendEnteredPromise = new Promise<void>((resolve) => {
    sendEntered = resolve;
  });

  // Intentionally never resolve `send()` to simulate @fastify/sse backpressure hang on destroyed socket.
  const stuckReply = {
    raw: replyRaw,
    sse: {
      isConnected: true,
      lastEventId: undefined,
      onClose: () => {},
      send: () => {
        sendEntered();
        return new Promise<void>(() => {});
      },
    },
  };
  const fakeReq = { query: {}, raw: reqRaw };

  void routeHandler(fakeReq, stuckReply);
  await sendEnteredPromise;

  assert.equal(storeListenerCount, baseStore + 1);
  assert.equal(dirListenerCount, baseDir + 1);
  assert.equal(busListenerCount, baseBus + 1);
  assert.equal(directMaintenance.size, 1);

  // Simulate abrupt socket destroy while `await reply.sse.send()` remains unresolved forever.
  reqRaw.destroyed = true;
  reqRaw.emit('close');

  assert.equal(
    storeListenerCount,
    baseStore,
    'P2-3 store listener must synchronously detach on req.raw close',
  );
  assert.equal(
    dirListenerCount,
    baseDir,
    'P2-3 directory listener must synchronously detach on req.raw close',
  );
  assert.equal(
    busListenerCount,
    baseBus,
    'P2-3 eventBus listener must synchronously detach on req.raw close',
  );
  assert.equal(
    directMaintenance.size,
    0,
    'P2-3 maintenanceListeners must synchronously drop to 0 on req.raw close',
  );
});

test('R2-P1 (SQLite + PGlite): optimistic-lock rejected write never poisons sessionFingerprints so retry commits latest beta', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-track77-r2-p1-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const sqliteStorage = new SqliteSessionSearchIndex(dir);
  t.after(async () => {
    await sqliteStorage.close();
  });

  const pg = new PGlite();
  t.after(async () => {
    await pg.close();
  });
  const pgHub = createPostgresHubStorage({
    executor: pg,
    schema: 'public',
    stateDir: join(dir, 'pg-state'),
  });
  await pgHub.init();
  t.after(async () => {
    await pgHub.close();
  });

  const sameMs = '2026-12-27T05:00:00.500Z';
  for (const [name, storage] of [
    ['sqlite', sqliteStorage],
    ['pglite', pgHub.sessionSearch!],
  ] as const) {
    const sid = `s-r2-p1-${name}`;
    const eventsDir = join(dir, `ev-${name}`);
    await mkdir(eventsDir, { recursive: true });
    const events = new EventStore(eventsDir);
    t.after(() => events.close());

    // Seed initial version 1 with sameMs so coordB caches `indexedCache.get(sid) === sameMs`.
    await storage.upsertSession(sid, sameMs, [
      { messageId: 'm1', role: 'user', createdAt: sameMs, content: 'seed-initial-v1' },
    ]);

    let bReadCount = 0;
    let releaseBFirstRead!: (detail: Detail) => void;
    let markBFirstReadStarted!: () => void;
    const bFirstReadStarted = new Promise<void>((resolve) => {
      markBFirstReadStarted = resolve;
    });

    const serviceA = {
      readBoundedLocal: async () =>
        makeDetail(sid, sameMs, [{ id: 'm1', role: 'user', text: 'coordA-alpha-v2', at: sameMs }]),
    } as unknown as PierService;

    const serviceB = {
      readBoundedLocal: async () => {
        bReadCount += 1;
        if (bReadCount === 1) {
          markBFirstReadStarted();
          return new Promise<Detail>((resolve) => {
            releaseBFirstRead = resolve;
          });
        }
        return makeDetail(sid, sameMs, [
          { id: 'm1', role: 'user', text: 'coordB-beta-must-land-on-retry', at: sameMs },
        ]);
      },
    } as unknown as PierService;

    const dirMock = {
      read: async () => ({
        sessions: [
          {
            id: sid,
            nativeId: sid,
            agent: 'codex' as const,
            cwd: '/tmp/workspace',
            title: 'R2-P1',
            updatedAt: sameMs,
            activity: { state: 'idle' as const },
          },
        ],
        issues: [],
      }),
    } as unknown as SessionDirectory;

    const coordA = createSessionSearchCoordinator({
      storage,
      ownsStorage: false,
      service: serviceA,
      directory: dirMock,
      events: events as never,
      initialDelayMs: null,
      debounceMs: 5,
      yieldMs: 0,
      searchPriorityWindowMs: 0,
    });
    const coordB = createSessionSearchCoordinator({
      storage,
      ownsStorage: false,
      service: serviceB,
      directory: dirMock,
      events: events as never,
      initialDelayMs: null,
      debounceMs: 5,
      yieldMs: 0,
      searchPriorityWindowMs: 0,
    });
    t.after(async () => {
      await coordA.close();
      await coordB.close();
    });

    // Warm coordB's indexedCache at version 1 (`sameMs`), then trigger B read #1 which pauses at expectedIndexVersion=1.
    await coordB.backfillOnce();
    coordB.notifySessionActivity(sid);
    await bFirstReadStarted;

    // While B is paused at expectedIndexVersion=1, A forces an activity commit -> DB advances to version 2 (`alpha`).
    coordA.notifySessionActivity(sid);
    const deadlineA = Date.now() + 2_000;
    while (
      (
        await storage.search({
          query: 'coordA-alpha-v2',
          visibleSessionIds: new Set([sid]),
          limit: 5,
        })
      ).hits.length === 0 &&
      Date.now() < deadlineA
    ) {
      await delay(10);
    }

    // Resume B read #1 returning `beta` -> rejected by optimistic lock (expectedIndexVersion 1 !== 2).
    releaseBFirstRead(
      makeDetail(sid, sameMs, [
        { id: 'm1', role: 'user', text: 'coordB-beta-must-land-on-retry', at: sameMs },
      ]),
    );
    await delay(40);
    const afterRejected = await storage.search({
      query: 'coordA-alpha-v2',
      visibleSessionIds: new Set([sid]),
      limit: 5,
    });
    assert.equal(afterRejected.hits.length, 1, `[${name}] first conflicted beta must be rejected`);

    // Now B retries (same `beta` content & same `sameMs`) against latest persisted version 2.
    // Must NOT be short-circuited by poisoned sessionFingerprints!
    coordB.notifySessionActivity(sid);
    const deadlineB = Date.now() + 2_000;
    let betaHits = 0;
    while (Date.now() < deadlineB) {
      betaHits = (
        await storage.search({
          query: 'coordB-beta-must-land-on-retry',
          visibleSessionIds: new Set([sid]),
          limit: 5,
        })
      ).hits.length;
      if (betaHits > 0) break;
      await delay(15);
    }
    assert.equal(
      betaHits,
      1,
      `[${name}] retry after optimistic-lock rejection must commit beta (no fingerprint cache poisoning)`,
    );
  }
});

test('R2-P2-1 (SQLite + PGlite): >200 visible sessions short-word search ranks by session recency before 4,000-row budget and limit=20 cutoff', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-track77-r2-p2-1-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const sqliteStorage = new SqliteSessionSearchIndex(dir);
  t.after(async () => {
    await sqliteStorage.close();
  });

  const pg = new PGlite();
  t.after(async () => {
    await pg.close();
  });
  const pgHub = createPostgresHubStorage({
    executor: pg,
    schema: 'public',
    stateDir: join(dir, 'pg-state'),
  });
  await pgHub.init();
  t.after(async () => {
    await pgHub.close();
  });
  const pgStorage = pgHub.sessionSearch!;

  // Scenario 1: 201 visible sessions:
  // - 1 newest active session (`s-active-top`, session_updated_at = 06:00) whose `go` match was at 01:00
  // - 200 older sessions (session_updated_at = 05:00..05:03) each with 20 newer noise messages at 04:00 (4,000 noise rows)
  const visible1 = new Set<string>(['s-active-top']);
  const topMessages = [
    {
      messageId: 'm-go-hist',
      role: 'user' as const,
      createdAt: '2026-12-27T01:00:00.000Z',
      content: 'historical go keyword inside newest active session',
    },
    {
      messageId: 'm-latest-no-match',
      role: 'assistant' as const,
      createdAt: '2026-12-27T06:00:00.000Z',
      content: 'latest turn without needle',
    },
  ];
  await sqliteStorage.upsertSession('s-active-top', '2026-12-27T06:00:00.000Z', topMessages);
  await pgStorage.upsertSession('s-active-top', '2026-12-27T06:00:00.000Z', topMessages);

  const noiseBaseMs = Date.parse('2026-12-27T04:00:00.000Z');
  const olderSessionBaseMs = Date.parse('2026-12-27T05:00:00.000Z');
  for (let s = 0; s < 200; s += 1) {
    const sid = `s-noise-${String(s).padStart(3, '0')}`;
    visible1.add(sid);
    const updatedAt = new Date(olderSessionBaseMs + s * 1_000).toISOString();
    const rows = Array.from({ length: 20 }, (_, m) => ({
      messageId: `n-${m}`,
      role: 'user' as const,
      createdAt: new Date(noiseBaseMs + (s * 20 + m) * 100).toISOString(),
      content: `newer noise row ${s}-${m}`,
    }));
    await sqliteStorage.upsertSession(sid, updatedAt, rows);
    await pgStorage.upsertSession(sid, updatedAt, rows);
  }

  const sqRes1 = await sqliteStorage.search({
    query: 'go',
    visibleSessionIds: visible1,
    limit: 20,
  });
  const pgRes1 = await pgStorage.search({ query: 'go', visibleSessionIds: visible1, limit: 20 });
  assert.equal(
    sqRes1.hits.length,
    1,
    'SQLite must hit newest active session despite 4,000 newer noise rows',
  );
  assert.equal(
    pgRes1.hits.length,
    1,
    'PGlite must hit newest active session despite 4,000 newer noise rows',
  );
  assert.equal(sqRes1.hits[0]!.sessionId, 's-active-top');
  assert.equal(pgRes1.hits[0]!.sessionId, 's-active-top');

  // Scenario 2: 21 matching sessions + limit=20 (all visible alongside the 200 noise sessions so >200 path runs).
  // The newest active session (`s-rank-00`, updatedAt=07:00) has an older match message (01:00) than 20 slightly older sessions (updatedAt=06:30..06:49, match at 06:30).
  const visible2 = new Set<string>(visible1);
  visible2.add('s-rank-00');
  const rank0Msgs = [
    {
      messageId: 'm-ok-old',
      role: 'user' as const,
      createdAt: '2026-12-27T01:00:00.000Z',
      content: 'ok needle in #1 most active session',
    },
    {
      messageId: 'm-tail',
      role: 'assistant' as const,
      createdAt: '2026-12-27T07:00:00.000Z',
      content: 'recent follow up',
    },
  ];
  await sqliteStorage.upsertSession('s-rank-00', '2026-12-27T07:00:00.000Z', rank0Msgs);
  await pgStorage.upsertSession('s-rank-00', '2026-12-27T07:00:00.000Z', rank0Msgs);

  const matchBaseMs = Date.parse('2026-12-27T06:30:00.000Z');
  for (let i = 1; i <= 20; i += 1) {
    const sid = `s-rank-${String(i).padStart(2, '0')}`;
    visible2.add(sid);
    const ts = new Date(matchBaseMs + i * 1_000).toISOString();
    const rows = [
      {
        messageId: 'm-ok-new',
        role: 'user' as const,
        createdAt: ts,
        content: `ok needle in secondary session ${i}`,
      },
    ];
    await sqliteStorage.upsertSession(sid, ts, rows);
    await pgStorage.upsertSession(sid, ts, rows);
  }

  const sqRes2 = await sqliteStorage.search({
    query: 'ok',
    visibleSessionIds: visible2,
    limit: 20,
  });
  const pgRes2 = await pgStorage.search({ query: 'ok', visibleSessionIds: visible2, limit: 20 });
  assert.equal(sqRes2.hits.length, 20);
  assert.equal(pgRes2.hits.length, 20);
  assert.equal(sqRes2.hits[0]!.sessionId, 's-rank-00');
  assert.equal(pgRes2.hits[0]!.sessionId, 's-rank-00');
  assert.deepEqual(
    sqRes2.hits.map((h) => h.sessionId),
    pgRes2.hits.map((h) => h.sessionId),
    'SQLite and PostgreSQL >200 short-word top-20 rankings must match 100%',
  );
});

test('R2-merge cap: same-version full + tail overlay with new message never grows 400 rows into 401', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-track77-r2-cap-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const storage = new SqliteSessionSearchIndex(dir);
  t.after(async () => {
    await storage.close();
  });

  const baseMs = Date.parse('2026-12-27T00:00:00.000Z');
  const initial400 = Array.from({ length: 400 }, (_, i) => ({
    messageId: `m-${String(i).padStart(3, '0')}`,
    role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
    createdAt: new Date(baseMs + i * 1_000).toISOString(),
    content: i === 0 ? 'head-user-000-preserved' : `row-${i}`,
  }));
  const ts = new Date(baseMs + 400_000).toISOString();
  await storage.upsertSession('s-cap', ts, initial400, {
    coverage: 'full',
    maxMessagesPerSession: 400,
  });

  // Same-version tail adds 1 new message (`m-400`) on top of 400 existing rows.
  const tailWithNew = [
    ...initial400.slice(10),
    {
      messageId: 'm-400',
      role: 'assistant' as const,
      createdAt: ts,
      content: 'newly-added-401st-tail-row',
    },
  ];
  await storage.upsertSession('s-cap', ts, tailWithNew, {
    coverage: 'tail',
    preserveHeadUserCount: 5,
    maxMessagesPerSession: 400,
  });

  const db = new DatabaseSync(join(dir, 'search.sqlite'));
  t.after(() => {
    if (db.isOpen) db.close();
  });
  const countRow = db
    .prepare('SELECT COUNT(*) AS cnt FROM search_messages WHERE session_id = ?')
    .get('s-cap') as { cnt: number };
  assert.equal(Number(countRow.cnt), 400, 'full+tail overlay must stay capped at 400 rows');
  const visible = new Set(['s-cap']);
  assert.equal(
    (
      await storage.search({
        query: 'head-user-000-preserved',
        visibleSessionIds: visible,
        limit: 5,
      })
    ).hits.length,
    1,
  );
  assert.equal(
    (
      await storage.search({
        query: 'newly-added-401st-tail-row',
        visibleSessionIds: visible,
        limit: 5,
      })
    ).hits.length,
    1,
  );
});

test('R3 (SQLite + PGlite): >200 short-word 4,000-row window accounts for remaining rows in matched single-session buckets and excludes row #4001 identically to PG', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-track77-r3-window-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const sqliteStorage = new SqliteSessionSearchIndex(dir);
  t.after(async () => {
    await sqliteStorage.close();
  });

  const pg = new PGlite();
  t.after(async () => {
    await pg.close();
  });
  const pgHub = createPostgresHubStorage({
    executor: pg,
    schema: 'public',
    stateDir: join(dir, 'pg-state'),
  });
  await pgHub.init();
  t.after(async () => {
    await pgHub.close();
  });
  const pgStorage = pgHub.sessionSearch!;

  // 201 distinct-updatedAt visible sessions, 20 messages each (4,020 total rows):
  // - Session 0 (newest): newest message matches `go` -> remaining 19 rows MUST still count toward 4,000 budget
  // - Sessions 1..199: 199 x 20 = 3,980 non-matching rows (total 4,000 rows covered by sessions 0..199)
  // - Session 200 (oldest): newest message (global row #4001) matches `go` -> MUST be excluded by both SQLite and PG
  const visible = new Set<string>();
  const topBaseMs = Date.parse('2026-12-27T10:00:00.000Z');
  for (let s = 0; s < 201; s += 1) {
    const sid = `s-win-${String(s).padStart(3, '0')}`;
    visible.add(sid);
    const sessionMs = topBaseMs - s * 60_000;
    const sessionUpdatedAt = new Date(sessionMs).toISOString();
    const rows = Array.from({ length: 20 }, (_, m) => ({
      messageId: `m-${String(m).padStart(2, '0')}`,
      role: 'user' as const,
      createdAt: new Date(sessionMs - (19 - m) * 1_000).toISOString(),
      content:
        (s === 0 || s === 200) && m === 19
          ? `match go on session ${s}`
          : `non matching filler ${s}-${m}`,
    }));
    await sqliteStorage.upsertSession(sid, sessionUpdatedAt, rows);
    await pgStorage.upsertSession(sid, sessionUpdatedAt, rows);
  }

  const sqRes = await sqliteStorage.search({ query: 'go', visibleSessionIds: visible, limit: 20 });
  const pgRes = await pgStorage.search({ query: 'go', visibleSessionIds: visible, limit: 20 });

  assert.equal(pgRes.hits.length, 1, 'PGlite must exclude row #4001 beyond 4,000-row window');
  assert.equal(sqRes.hits.length, 1, 'SQLite must exclude row #4001 beyond 4,000-row window');
  assert.deepEqual(
    sqRes.hits.map((h) => ({ sessionId: h.sessionId, messageId: h.messageId })),
    pgRes.hits.map((h) => ({ sessionId: h.sessionId, messageId: h.messageId })),
  );
  assert.equal(sqRes.hits[0]!.sessionId, 's-win-000');
});
