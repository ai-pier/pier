import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createConnection, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { Client } from 'pg';
import type { Detail, Session } from '../packages/core/src/index.ts';
import {
  createMemoryHubEventBus,
  createPostgresHubEventBus,
  createPostgresHubStorage,
  createSqliteHubStorage,
  type EventStorage,
  type HubEventBusMessage,
  type PierHubStorage,
} from '../packages/hub/src/index.ts';

interface PgFixture {
  db: PGlite;
  server: PGLiteSocketServer;
  host: string;
  port: number;
  connectionString: string;
  close(): Promise<void>;
}

async function startEmbeddedPostgres(): Promise<PgFixture> {
  const db = new PGlite();
  await db.waitReady;
  const server = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0, maxConnections: 16 });
  await server.start();
  const [host, portRaw] = server.getServerConn().split(':');
  const port = Number(portRaw);
  return {
    db,
    server,
    host,
    port,
    connectionString: `postgres://postgres@${host}:${port}/postgres`,
    async close() {
      await server.stop();
      await db.close();
    },
  };
}

function encodePgNotification(channel: string, payload: string, pid = 4242): Buffer {
  const body = Buffer.concat([
    Buffer.alloc(4),
    Buffer.from(`${channel}\0`, 'utf8'),
    Buffer.from(`${payload}\0`, 'utf8'),
  ]);
  body.writeInt32BE(pid, 0);
  const frame = Buffer.alloc(1 + 4 + body.length);
  frame[0] = 0x41; // 'A' NotificationResponse
  frame.writeInt32BE(4 + body.length, 1);
  body.copy(frame, 5);
  return frame;
}

/**
 * Real PG v3 TCP relay in front of PGLiteSocketServer that forwards PGlite's `db.listen`
 * notifications as standard PG wire-protocol `NotificationResponse` ('A') frames to listening
 * `pg.Client` sockets, and lets tests drop active TCP connections to verify auto-reconnect.
 */
async function startListenNotifyRelayProxy(pg: PgFixture): Promise<{
  connectionString: string;
  dropListeningClients(): number;
  close(): Promise<void>;
}> {
  const sockets = new Set<Socket>();
  const channelSubs = new Map<string, Set<Socket>>();
  const pgUnsubs = new Map<string, () => Promise<void>>();

  const ensureChannelHook = async (channel: string) => {
    if (pgUnsubs.has(channel)) return;
    const unsub = await pg.db.listen(channel, (payload: string) => {
      const frame = encodePgNotification(channel, payload);
      for (const sock of channelSubs.get(channel) ?? []) {
        if (!sock.destroyed && sock.writable) sock.write(frame);
      }
    });
    pgUnsubs.set(channel, unsub);
  };

  const server = createServer((client) => {
    sockets.add(client);
    const upstream = createConnection({ host: pg.host, port: pg.port });
    let started = false;
    let buf = Buffer.alloc(0);

    const cleanup = () => {
      sockets.delete(client);
      for (const set of channelSubs.values()) set.delete(client);
      upstream.destroy();
    };
    client.on('close', cleanup);
    client.on('error', cleanup);
    upstream.on('error', () => client.destroy());
    upstream.on('close', () => client.destroy());
    upstream.on('data', (chunk) => {
      if (!client.destroyed) client.write(chunk);
    });

    const scanClientMessages = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (true) {
        if (!started) {
          if (buf.length < 4) return;
          const len = buf.readInt32BE(0);
          if (buf.length < len) return;
          if (len === 8 && buf.readInt32BE(4) === 80877103) {
            client.write(Buffer.from('N'));
            buf = buf.subarray(len);
            continue;
          }
          started = true;
          upstream.write(buf.subarray(0, len));
          buf = buf.subarray(len);
          continue;
        }
        if (buf.length < 5) return;
        const msgType = buf[0];
        const msgLen = buf.readInt32BE(1);
        if (buf.length < 1 + msgLen) return;
        const frame = buf.subarray(0, 1 + msgLen);
        buf = buf.subarray(1 + msgLen);
        if (msgType === 0x51) {
          const sql = frame.subarray(5, frame.length - 1).toString('utf8');
          const listenMatch = /^\s*LISTEN\s+"?([a-z_][a-z0-9_]*)"?/i.exec(sql);
          if (listenMatch) {
            const ch = listenMatch[1].toLowerCase();
            let set = channelSubs.get(ch);
            if (!set) {
              set = new Set();
              channelSubs.set(ch, set);
            }
            set.add(client);
            void ensureChannelHook(ch).then(() => {
              if (!upstream.destroyed) upstream.write(frame);
            });
            continue;
          }
        }
        upstream.write(frame);
      }
    };

    client.on('data', scanClientMessages);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');

  return {
    connectionString: `postgres://postgres@127.0.0.1:${addr.port}/postgres`,
    dropListeningClients() {
      let dropped = 0;
      for (const set of channelSubs.values()) {
        for (const sock of [...set]) {
          sock.destroy();
          dropped++;
        }
      }
      return dropped;
    },
    async close() {
      for (const unsub of pgUnsubs.values()) await unsub();
      pgUnsubs.clear();
      for (const sock of sockets) sock.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function makeSession(
  id: string,
  state: Session['activity']['state'] = 'idle',
  overrides: Partial<Session> = {},
): Session {
  return {
    id,
    agent: 'codex',
    nativeId: id.replace(/^[^.]+\./, ''),
    title: `Title ${id}`,
    cwd: '/repo/demo',
    updatedAt: '2026-01-01T00:00:00.000Z',
    activity: { state },
    ...overrides,
  };
}

function makeDetail(
  session: Session,
  messageCount: number,
  turnState: 'running' | 'completed',
): Detail {
  const messages = Array.from({ length: messageCount }, (_, idx) => ({
    id: `m-${idx + 1}`,
    role: idx % 2 === 0 ? ('user' as const) : ('assistant' as const),
    text: `Message #${idx + 1}`,
    at: `2026-01-01T00:00:0${idx}.000Z`,
    turnId: 'turn-1',
    ...(idx === 2
      ? {
          presentation: {
            kind: 'tool' as const,
            name: 'shell',
            callId: 'call-1',
            status: turnState === 'running' ? ('running' as const) : ('completed' as const),
          },
        }
      : {}),
  }));
  return {
    session,
    access: { mode: 'reply' },
    acceptsImages: false,
    messages,
    turns: [
      {
        id: 'turn-1',
        status: turnState,
        startedAt: '2026-01-01T00:00:00.000Z',
        ...(turnState === 'completed' && { completedAt: '2026-01-01T00:02:00.000Z' }),
      },
    ],
  };
}

async function runEventStorageContract(
  factory: () => Promise<{ storage: PierHubStorage; reopen: () => Promise<PierHubStorage> }>,
) {
  const { storage, reopen } = await factory();
  try {
    await storage.init();
    const events: EventStorage = storage.events;
    const epoch1 = events.epoch;
    assert.ok(epoch1.length >= 8);
    assert.equal(await events.ping(), true);

    const seenEvents: string[] = [];
    const stopSub = events.subscribe((row) =>
      seenEvents.push(`${row.event.cursor}:${row.event.type}:${row.event.sessionId}`),
    );
    const seenDirRevs: number[] = [];
    const stopDirSub = events.subscribeDirectoryChanges?.((rev) => seenDirRevs.push(rev));

    // 1. Catalog discovery + update + activity transition + no-op dedup
    const s1 = makeSession('codex.s1', 'idle');
    const req1 = await events.requestCatalog();
    assert.ok(req1 >= 1);
    assert.equal(await events.catalogNeedsScan(), true);
    await events.catalog({ sessions: [s1], issues: [] }, () => true, ['codex'], {
      mode: 'reconcile',
      request: req1,
    });
    assert.equal(await events.known('codex.s1'), true);
    const revAfter1 = await events.directoryRevision();
    assert.ok(revAfter1 >= 1);
    const r1 = await events.replay(0);
    assert.equal(
      r1.rows.some(
        (row) => row.event.type === 'session.discovered' && row.event.sessionId === 'codex.s1',
      ),
      true,
    );

    const cursorAfter1 = (await events.bounds()).last;
    // Repeating identical catalog emits 0 new events
    await events.catalog({ sessions: [s1], issues: [] }, () => true, ['codex']);
    assert.equal((await events.bounds()).last, cursorAfter1);

    // Activity transition + title update
    const s1Running = makeSession('codex.s1', 'running', {
      title: 'Title Updated',
      updatedAt: '2026-01-01T00:01:00.000Z',
    });
    await events.catalog({ sessions: [s1Running], issues: [] }, () => true, ['codex']);
    const afterUpdate = await events.replay(cursorAfter1);
    const updateTypes = afterUpdate.rows.map((r) => r.event.type);
    assert.ok(updateTypes.includes('session.activity'));
    assert.ok(updateTypes.includes('session.updated'));

    // 2. Detail observation: first call establishes baseline marks, subsequent calls emit diffs
    await events.detail(makeDetail(s1Running, 2, 'running'));
    const cursorAfterBaseline = (await events.bounds()).last;
    await events.detail(makeDetail(s1Running, 3, 'running'));
    const d1Rows = (await events.replay(cursorAfterBaseline)).rows;
    const d1Types = d1Rows.map((r) => r.event.type);
    assert.ok(d1Types.includes('tool.started'));

    // First detail observation that already carries pendingQuestions must emit session.capabilities
    const s2 = makeSession('codex.s2', 'running');
    await events.catalog({ sessions: [s1Running, s2], issues: [] }, () => true, ['codex']);
    const cursorBeforeFirstQ = (await events.bounds()).last;
    await events.detail({
      ...makeDetail(s2, 2, 'running'),
      pendingQuestions: [
        {
          key: 'q-first',
          turnId: 'turn-1',
          blocking: true,
          skip: 'decline',
          questions: [
            {
              id: 'choice',
              title: 'Pick one?',
              allowCustom: false,
              options: [{ label: 'Alpha', value: 'alpha', description: 'Option Alpha' }],
            },
          ],
        },
      ],
    });
    const firstQRows = (await events.replay(cursorBeforeFirstQ)).rows;
    assert.equal(
      firstQRows.some(
        (r) => r.event.sessionId === 'codex.s2' && r.event.type === 'session.capabilities',
      ),
      true,
      'first detail observation with pendingQuestions must emit session.capabilities across SQLite and PostgreSQL',
    );

    const cursorBeforeDone = (await events.bounds()).last;
    const s1Idle = makeSession('codex.s1', 'idle', { updatedAt: '2026-01-01T00:02:00.000Z' });
    await events.detail(makeDetail(s1Idle, 4, 'completed'));
    const d2Rows = (await events.replay(cursorBeforeDone)).rows;
    const d2Types = d2Rows.map((r) => r.event.type);
    assert.ok(d2Types.includes('tool.completed'));
    assert.ok(d2Types.includes('message.added'));

    // 3. Live stream + nativeText + readLive + read + overlay
    const scope = { id: 'codex.s1', agent: 'codex', cwd: '/repo/demo' };
    const liveReqId = randomUUID();
    await events.stream(scope, liveReqId, {
      type: 'start',
      messageId: 'live-1',
      text: 'Hello ',
    });
    await events.stream(scope, liveReqId, {
      type: 'delta',
      messageId: 'live-1',
      text: 'world!',
    });
    const liveSnap = await events.readLive('codex.s1');
    assert.ok(liveSnap.version.sequence > 0);
    assert.equal(liveSnap.messages.length, 1);
    assert.equal(liveSnap.messages[0].text, 'Hello world!');

    const overlaid = await events.overlay(makeDetail(s1Running, 2, 'running'));
    assert.ok(overlaid.liveVersion && overlaid.liveVersion.sequence > 0);

    // The observer that saw the input may publish a shorter prefix later.
    await events.nativeText(scope, {
      turnId: 'turn-live',
      itemId: 'item-live',
      observerId: 'obs-0',
      fromStart: true,
      text: 'Streaming native reply',
    });
    const cursorBeforeLink = (await events.bounds()).last;
    await events.nativeText(scope, {
      turnId: 'turn-live',
      itemId: 'item-live',
      inputId: 'input-live',
      observerId: 'obs-1',
      fromStart: true,
      text: 'Streaming',
    });
    const linked = (await events.replay(cursorBeforeLink)).rows.filter(
      (r) => r.event.inputId === 'input-live',
    );
    assert.equal(linked.length, 1);
    assert.equal(linked[0].event.type, 'message.delta');
    const liveAfterNative = await events.readLive('codex.s1');
    assert.equal(
      liveAfterNative.messages.find((m) => m.sourceMessageId === 'item-live')?.inputId,
      'input-live',
    );
    assert.equal(
      liveAfterNative.messages.some((m) => m.text === 'Streaming native reply'),
      true,
    );

    const readOverlay = await events.read('codex.s1', async () =>
      makeDetail(s1Running, 2, 'running'),
    );
    assert.ok(readOverlay.liveVersion);

    // Complete live stream item
    await events.stream(scope, liveReqId, {
      type: 'complete',
      messageId: 'live-1',
      sourceMessageId: 'm-3',
    });

    // 4. Native lifecycle dedup (queueNative + publishNative)
    const cursorBeforeNative = (await events.bounds()).last;
    await events.queueNative('codex.s1', { type: 'turn.started', turnId: 'native-turn-1' });
    await events.publishNative();
    await events.queueNative('codex.s1', { type: 'turn.started', turnId: 'native-turn-1' });
    await events.publishNative();
    const nativeEvents = (await events.replay(cursorBeforeNative)).rows.filter(
      (r) => r.event.type === 'turn.started' && r.event.turnId === 'native-turn-1',
    );
    assert.equal(nativeEvents.length, 1, 'Duplicate native lifecycle transition is deduplicated');

    // 5. Plugin event publishing
    const pluginEv = await events.publishPluginEvent('matters', {
      type: 'delegation.completed',
      resourceId: 'del-1',
      sessionId: 'codex.s1',
      ownerId: 'alice',
      payload: { summary: 'All green' },
    });
    assert.equal(pluginEv.type, 'plugin.matters.delegation.completed');
    assert.equal(pluginEv.ownerId, 'alice');
    assert.equal(pluginEv.pluginId, 'matters');

    // 6. Remote device events, deviceCatalog, removeDevice
    const remoteSession = makeSession('codex.r1', 'idle', {
      device: { id: 'dev-1', name: 'Laptop', online: true },
    });
    const appendedCount = await events.appendDeviceEvents('dev-1', 'remote-epoch-1', [
      {
        cwd: '/repo/demo',
        event: {
          cursor: 1,
          agent: 'codex',
          observedAt: '2026-01-01T00:05:00.000Z',
          source: 'snapshot',
          type: 'session.discovered',
          sessionId: remoteSession.id,
          activity: { state: 'idle' },
        },
      },
    ]);
    assert.equal(appendedCount, 1);
    const revBeforeDevCat = await events.directoryRevision();
    await events.deviceCatalog('dev-1', [], [remoteSession], { force: true });
    assert.ok((await events.directoryRevision()) > revBeforeDevCat);
    const devCatReplay = await events.replay(0);
    assert.equal(
      devCatReplay.rows.some(
        (r) =>
          r.event.type === 'session.discovered' && r.event.sessionId === 'device.dev-1.codex.r1',
      ),
      true,
    );

    // 7. Directory revision, catalogAfter, hints, trackedScope, alignSourceAgents, queueHistory
    const revBefore = await events.directoryRevision();
    const bumpedRev = await events.notifyDirectoryChange();
    assert.ok(bumpedRev > revBefore);
    assert.ok(seenDirRevs.includes(bumpedRev));

    const snap = await events.catalogAfter(0);
    assert.ok(snap && snap.list.sessions.length >= 1);

    const cursorBeforeHints = (await events.bounds()).last;
    await events.publishHints(new Map([['codex.s1', 'messages']]));
    const hintRows = (await events.replay(cursorBeforeHints)).rows;
    assert.equal(
      hintRows.some(
        (r) => r.event.type === 'transcript.changed' && r.event.sessionId === 'codex.s1',
      ),
      true,
    );

    const tracked = await events.trackedScope('codex.s1');
    assert.equal(tracked?.id, 'codex.s1');
    await events.alignSourceAgents([{ prefix: 'codex.', agent: 'codex' }]);
    await events.queueHistory('codex.s1', 'turn-1');
    const pendingList = await events.pending();
    assert.equal(pendingList.includes('codex.s1'), true);
    const hWork = await events.historyWork('codex.s1');
    assert.equal(hWork.changedTurns.includes('turn-1'), true);

    // 8. Bounds, replay, page, collector lock
    const b = await events.bounds();
    assert.ok(b.last >= 6);
    const replayed = await events.replay(0);
    assert.equal(replayed.reset, undefined);
    assert.ok(replayed.rows.length >= 6);
    const paged = await events.page(0, 'codex.s1');
    assert.ok(paged.length >= 3);

    const lockResult = await events.withCollectorLock(async () => 'locked-ok');
    assert.deepEqual(lockResult, { acquired: true, value: 'locked-ok' });

    // Remove remote device
    const cursorBeforeRemove = (await events.bounds()).last;
    await events.removeDevice('dev-1', [remoteSession]);
    const removedRows = (await events.replay(cursorBeforeRemove)).rows;
    assert.equal(
      removedRows.some(
        (r) => r.event.type === 'session.removed' && r.event.sessionId === 'device.dev-1.codex.r1',
      ),
      true,
    );

    stopSub();
    stopDirSub?.();
    assert.ok(seenEvents.length >= 5);

    const lateScope = { ...scope, id: 'codex.cold' };
    const late = {
      turnId: 'shared',
      itemId: 'old',
      observerId: 'one',
      fromStart: false,
      text: 'late fragment',
    };
    const history = makeDetail({ ...s1Running, id: lateScope.id }, 0, 'running');
    history.turns = [{ id: 'shared', status: 'running', liveInputs: [] }];
    function insertPrompt(id: string) {
      const user = {
        id,
        sourceMessageId: id,
        turnId: 'shared',
        role: 'user' as const,
        text: 'same',
      };
      history.messages.push(
        user,
        ...['left', 'right'].map((name) => ({
          ...user,
          id: id + name,
          presentation: { kind: 'attachment' as const, name, imageKey: id + name },
        })),
      );
    }
    insertPrompt('first');
    await events.nativeText(lateScope, late);
    const single = await events.overlay(history);
    assert.equal(single.messages.length, 3);
    assert.equal(single.pendingOutputs?.[0].text, late.text);
    const lastBeforeRestart = (await events.bounds()).last;
    const revBeforeRestart = await events.directoryRevision();
    await storage.close();

    // 9. Reopen & verify persistence across fresh instance
    const reopened = await reopen();
    try {
      await reopened.init();
      assert.equal(reopened.events.epoch, epoch1);
      assert.equal((await reopened.events.bounds()).last, lastBeforeRestart);
      assert.equal(await reopened.events.directoryRevision(), revBeforeRestart);
      const afterReplay = await reopened.events.replay(0);
      assert.ok(afterReplay.rows.length >= 6);
      assert.ok(
        afterReplay.rows.some((r) => r.event.type === 'plugin.matters.delegation.completed'),
      );
      assert.equal(await reopened.events.known('codex.s1'), true);
      const cold = reopened.events;
      // The new observer sees the second input. It has no start for the old item.
      await cold.nativeText(lateScope, {
        ...late,
        observerId: 'two',
        fromStart: true,
        itemId: 'new',
        inputId: 'second',
        text: 'new output',
      });
      await cold.nativeText(lateScope, {
        ...late,
        observerId: 'one',
        text: late.text + ' continued',
      });
      assert.equal((await cold.overlay(history)).pendingOutputs?.length, 2);
      insertPrompt('second');
      const partial = await cold.overlay(history);
      assert.equal(partial.pendingOutputs?.[0].text, 'late fragment continued');
      assert.equal(partial.messages.at(-1)?.text, 'new output');
      assert.equal(partial.messages.length, 7);
      history.turns[0].liveInputs = [
        { itemId: 'old', inputId: 'first' },
        { itemId: 'new', inputId: 'second' },
      ];
      const bound = await cold.overlay(history);
      assert.equal(bound.pendingOutputs, undefined);
      assert.deepEqual(
        bound.messages.map((m) => (m.provisional ? m.text : m.id)),
        [
          'first',
          'firstleft',
          'firstright',
          'late fragment continued',
          'second',
          'secondleft',
          'secondright',
          'new output',
        ],
      );
      history.messages.splice(3, 0, {
        id: 'confirmed',
        turnId: 'shared',
        role: 'assistant',
        text: 'confirmed',
        sourceMessageId: 'old',
      });
      const confirmed = await cold.overlay(history);
      assert.equal(confirmed.messages[3].id, 'confirmed');
      assert.equal(confirmed.messages.length, 8);
      assert.deepEqual(
        (await cold.readLive(lateScope.id)).messages.map((m) => m.sourceMessageId),
        ['new'],
      );
      const snapshot = await cold.readLive(scope.id);
      const sample = snapshot.messages.find((m) => m.sourceMessageId === 'item-live');
      assert.equal(sample?.inputId, 'input-live');
      const prior = makeDetail(s1Running, 2, 'running');
      prior.messages.push({
        id: 'prior',
        turnId: 'turn-live',
        sourceMessageId: 'prior',
        role: 'user',
        text: 'same',
      });
      assert.equal((await cold.overlay(prior)).messages.length, 3);
      prior.messages.push({
        id: 'input',
        turnId: 'turn-live',
        sourceMessageId: 'input-live',
        role: 'user',
        text: 'same',
      });
      assert.equal((await cold.overlay(prior)).messages.at(-1)?.id, sample.id);
      const update = {
        turnId: 'turn-live',
        itemId: 'item-live',
        observerId: 'obs-2',
        fromStart: true,
        text: 'Streaming native reply continued',
      };
      await cold.nativeText(scope, update);
      await cold.nativeText(scope, { ...update, text: 'Streaming' });
      const after = await cold.readLive(scope.id);
      assert.equal(after.version.sequence, snapshot.version.sequence + 1);
      assert.equal(after.messages.find((m) => m.id === sample.id)?.inputId, 'input-live');
      prior.messages.push({
        id: 'answer',
        turnId: 'turn-live',
        sourceMessageId: 'item-live',
        role: 'assistant',
        text: 'confirmed',
      });
      assert.equal((await cold.overlay(prior)).messages.at(-1)?.id, 'answer');
      assert.equal(
        (await cold.readLive(scope.id)).messages.some((m) => m.id === sample.id),
        false,
      );
      for (const terminal of [
        { type: 'interrupted' },
        { type: 'turnFailed', turnId: 'failed-turn' },
      ] as const) {
        const request = randomUUID();
        await cold.stream(scope, request, {
          type: 'start',
          messageId: 'partial',
          text: 'partial output',
        });
        const before = await cold.readLive(scope.id);
        await cold.stream(scope, request, terminal);
        const ended = await cold.readLive(scope.id);
        assert.equal(ended.version.sequence, before.version.sequence + 1);
        const partial = ended.messages.find((m) => m.turnId === request);
        assert.equal(partial?.streamInterrupted, true);
        assert.equal(partial?.text, 'partial output');
      }
    } finally {
      await reopened.close();
    }
  } finally {
    await storage.close();
  }
}

test(
  '1. Symmetric EventStorage contract passes identically on SQLite, PostgreSQL (TCP pg.Pool), and PostgreSQL (SqlExecutor)',
  { timeout: 60_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-phase2-events-'));
    const pg = await startEmbeddedPostgres();
    t.after(async () => {
      await pg.close();
      await rm(root, { recursive: true, force: true });
    });

    // (a) SQLite
    const sqliteDir = join(root, 'sqlite');
    await mkdir(sqliteDir, { mode: 0o700 });
    await runEventStorageContract(async () => ({
      storage: createSqliteHubStorage({ stateDir: sqliteDir, name: 'ev-hub' }),
      reopen: async () => createSqliteHubStorage({ stateDir: sqliteDir, name: 'ev-hub' }),
    }));

    // (b) PostgreSQL over real TCP pg.Pool with custom schema and fresh stateDir on reopen
    const pgDir1 = join(root, 'pg-tcp-1');
    const pgDir2 = join(root, 'pg-tcp-2');
    await Promise.all([mkdir(pgDir1, { mode: 0o700 }), mkdir(pgDir2, { mode: 0o700 })]);
    await runEventStorageContract(async () => ({
      storage: createPostgresHubStorage({
        stateDir: pgDir1,
        name: 'ev-hub',
        connectionString: pg.connectionString,
        schema: 'pier_ev_tcp',
        max: 1,
      }),
      reopen: async () =>
        createPostgresHubStorage({
          stateDir: pgDir2,
          name: 'ev-hub',
          connectionString: pg.connectionString,
          schema: 'pier_ev_tcp',
          max: 1,
        }),
    }));

    // (c) PostgreSQL via direct SqlExecutor (PGlite)
    const execDir1 = join(root, 'pg-exec-1');
    const execDir2 = join(root, 'pg-exec-2');
    await Promise.all([mkdir(execDir1, { mode: 0o700 }), mkdir(execDir2, { mode: 0o700 })]);
    await runEventStorageContract(async () => ({
      storage: createPostgresHubStorage({
        stateDir: execDir1,
        name: 'ev-hub',
        executor: pg.db,
        schema: 'pier_ev_exec',
      }),
      reopen: async () =>
        createPostgresHubStorage({
          stateDir: execDir2,
          name: 'ev-hub',
          executor: pg.db,
          schema: 'pier_ev_exec',
        }),
    }));
  },
);

test(
  '2. HubEventBus: memory bus, PG LISTEN/NOTIFY cross-instance broadcast, self-echo suppression, reconnect, and Fail-Fast',
  { timeout: 60_000 },
  async (t) => {
    // 2a. Memory bus + listener isolation
    const memBus = createMemoryHubEventBus({ instanceId: 'mem-hub' });
    await memBus.init();
    const memReceived: HubEventBusMessage[] = [];
    memBus.subscribe(() => {
      throw new Error('listener boom');
    });
    const unsubMem = memBus.subscribe((msg, env) => {
      assert.equal(env.originId, 'mem-hub');
      memReceived.push(msg);
    });
    await memBus.publish({ type: 'catalog.changed', revision: 3 });
    await memBus.publish({ type: 'attention.changed', scope: 'test' });
    unsubMem();
    await memBus.publish({ type: 'device.status', deviceId: 'd1', online: true });
    assert.deepEqual(memReceived, [
      { type: 'catalog.changed', revision: 3 },
      { type: 'attention.changed', scope: 'test' },
    ]);
    await memBus.close();

    // 2b. PGlite direct db.listen cross-instance broadcast + echo suppression
    const pg = await startEmbeddedPostgres();
    const relay = await startListenNotifyRelayProxy(pg);
    t.after(async () => {
      await relay.close();
      await pg.close();
    });

    const directA = createPostgresHubEventBus({
      instanceId: 'direct-a',
      schema: 'pier_bus_direct',
      publisher: pg.db,
      directListener: pg.db,
    });
    const directB = createPostgresHubEventBus({
      instanceId: 'direct-b',
      schema: 'pier_bus_direct',
      publisher: pg.db,
      directListener: pg.db,
    });
    await directA.init();
    await directB.init();
    t.after(async () => {
      await directA.close();
      await directB.close();
    });

    const directASeen: Array<{ originId: string; type: string }> = [];
    const directBSeen: Array<{ originId: string; message: HubEventBusMessage }> = [];
    directA.subscribe((msg, env) => directASeen.push({ originId: env.originId, type: msg.type }));
    directB.subscribe((msg, env) => directBSeen.push({ originId: env.originId, message: msg }));

    await directA.publish({ type: 'catalog.changed', revision: 9 });
    await directA.publish({
      type: 'event.appended',
      cursor: 42,
      sessionId: 'codex.s1',
      source: 'native',
    });
    await delay(100);
    assert.equal(
      directASeen.length,
      2,
      'Origin receives each local event once, NOT duplicated via NOTIFY echo',
    );
    assert.equal(directBSeen.length, 2, 'Peer instance receives both PG NOTIFY messages');
    assert.equal(directBSeen[0].originId, 'direct-a');
    assert.deepEqual(directBSeen[0].message, { type: 'catalog.changed', revision: 9 });

    // Payload > 7900 bytes rejects explicitly
    await assert.rejects(
      () =>
        directA.publish({
          type: 'attention.changed',
          scope: 'x'.repeat(8000),
        }),
      /limit/,
    );

    // 2c. Real TCP pg.Client LISTEN/NOTIFY cross-instance broadcast + forced disconnect auto-reconnect
    const connectRelayClient = async () => {
      const client = new Client({ connectionString: relay.connectionString });
      await client.connect();
      return client;
    };
    const tcpA = createPostgresHubEventBus({
      instanceId: 'replica-a',
      schema: 'pier_bus_tcp',
      publisher: pg.db,
      connectListener: connectRelayClient,
      reconnectBaseMs: 40,
      reconnectMaxMs: 120,
    });
    const tcpB = createPostgresHubEventBus({
      instanceId: 'replica-b',
      schema: 'pier_bus_tcp',
      publisher: pg.db,
      connectListener: connectRelayClient,
      reconnectBaseMs: 40,
      reconnectMaxMs: 120,
    });
    await tcpA.init();
    await tcpB.init();
    t.after(async () => {
      await tcpA.close();
      await tcpB.close();
    });

    const tcpASeen: HubEventBusMessage[] = [];
    const tcpBSeen: Array<{ originId: string; message: HubEventBusMessage }> = [];
    tcpA.subscribe((msg) => tcpASeen.push(msg));
    tcpB.subscribe((msg, env) => tcpBSeen.push({ originId: env.originId, message: msg }));

    await tcpA.publish({ type: 'catalog.changed', revision: 11 });
    await tcpA.publish({ type: 'device.status', deviceId: 'dev-99', online: true });

    const waitFor = async (predicate: () => boolean, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return;
        await delay(25);
      }
      assert.fail('Timed out waiting for cross-instance PG LISTEN/NOTIFY delivery');
    };

    await waitFor(() => tcpBSeen.length >= 2);
    assert.equal(tcpASeen.length, 2, 'TCP origin suppresses self-echo');
    assert.deepEqual(tcpBSeen[0], {
      originId: 'replica-a',
      message: { type: 'catalog.changed', revision: 11 },
    });
    assert.deepEqual(tcpBSeen[1], {
      originId: 'replica-a',
      message: { type: 'device.status', deviceId: 'dev-99', online: true },
    });

    // Drop all listening TCP sockets and verify automatic exponential-backoff reconnect restores LISTEN
    const dropped = relay.dropListeningClients();
    assert.ok(dropped >= 2);
    await delay(250);

    await tcpA.publish({ type: 'attention.changed', scope: 'post-reconnect-signal' });
    await waitFor(() =>
      tcpBSeen.some(
        (e) =>
          e.message.type === 'attention.changed' && e.message.scope === 'post-reconnect-signal',
      ),
    );

    // 2d. Fail-Fast when initial LISTEN connection fails
    const badBus = createPostgresHubEventBus({
      instanceId: 'bad-replica',
      schema: 'pier_bus_bad',
      publisher: pg.db,
      connectListener: async () => {
        const client = new Client({
          connectionString: 'postgres://postgres@127.0.0.1:1/postgres',
          connectionTimeoutMillis: 1500,
        });
        await client.connect();
        return client;
      },
    });
    await assert.rejects(() => badBus.init());
  },
);
