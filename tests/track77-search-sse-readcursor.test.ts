import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { Detail, Message, Session } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import type { SessionDirectory } from '../apps/daemon/src/session-directory.ts';
import {
  MAX_PG_NOTIFY_BYTES,
  createPostgresHubEventBus,
  splitReadCursorBusMessages,
} from '../apps/daemon/src/storage/event-bus.ts';
import { createPostgresHubStorage } from '../apps/daemon/src/storage/postgres.ts';
import { createSessionSearchCoordinator } from '../apps/daemon/src/storage/session-search-backfill.ts';
import { SqliteSessionSearchIndex } from '../apps/daemon/src/storage/session-search-index.ts';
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
