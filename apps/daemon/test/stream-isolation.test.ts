import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { PGlite } from '@electric-sql/pglite';
import type { NativeStreamUpdate, PierEvent, Session } from '@ai-pier/core';
import { eventBatchSchema } from '../src/device-wire.ts';
import { createPostgresHubStorage } from '../src/storage/postgres.ts';
import { createSqliteHubStorage } from '../src/storage/sqlite.ts';
import { StreamOrderError } from '../src/storage/stream-order.ts';
import { newSessionStream, sessionStream } from '../src/stream-callback.ts';

const session: Session = {
  id: 'sample.' + 'a'.repeat(24) + '.native',
  agent: 'sample',
  cwd: '/workspace',
  nativeId: 'native',
  title: 'Test',
  updatedAt: '2026-01-01T00:00:00.000Z',
  activity: { state: 'idle' },
};
const other = { ...session, id: session.id + '-other', nativeId: 'native-other' };
const start = (messageId: string, text = '') => ({ type: 'start', messageId, text }) as const;
const delta = (messageId: string, text = 'late') => ({ type: 'delta', messageId, text }) as const;
const complete = (messageId: string, sourceMessageId = 'source') =>
  ({ type: 'complete', messageId, sourceMessageId }) as const;

for (const backend of ['sqlite', 'postgres']) {
  test(
    backend + ' isolates bad frames by submission and message across handoff and restart',
    async (t) => {
      const stateDir = await mkdtemp(join(tmpdir(), 'stream-order-'));
      const open = async () => {
        const executor = backend === 'postgres' ? new PGlite(join(stateDir, 'pg')) : undefined;
        const store = executor
          ? createPostgresHubStorage({ stateDir, executor })
          : createSqliteHubStorage({ stateDir });
        await store.init();
        return {
          events: store.events,
          executor,
          async close() {
            await store.close();
            await executor?.close();
          },
        };
      };
      let db = await open();
      t.after(async () => {
        await db.close();
        await rm(stateDir, { recursive: true, force: true });
      });
      const { events } = db;
      const seen: PierEvent[] = [];
      const stop = events.subscribe(({ event }) => seen.push(event));
      const write = (frame: NativeStreamUpdate) => events.stream(session, 'request', frame);
      await write(start('p1'));
      await write(start('p2'));
      await write(start('bad', 'prefix'));
      await write(delta('p1', 'ONE'));
      await assert.rejects(write(start('bad')), { reason: 'duplicate_start' });
      await assert.rejects(write(delta('bad')), { state: 'interrupted' });
      await assert.rejects(write(complete('bad')), { state: 'interrupted' });
      await assert.rejects(write(delta('missing')), { state: 'missing' });
      await assert.rejects(write(complete('missing')), { state: 'failed' });
      await assert.rejects(write(complete('second')), { state: 'missing' });
      await write(delta('p2', 'TWO'));
      await write(complete('p1'));
      const version = (await events.readLive(session.id)).version;
      await assert.rejects(write(delta('p1')), { state: 'completed' });
      await assert.rejects(write(complete('p1', 'other')), { state: 'completed' });
      await assert.rejects(write(start('p1')), { state: 'completed' });
      assert.deepEqual((await events.readLive(session.id)).version, version);
      await write(complete('p2'));
      assert.deepEqual(
        seen.map((e) => [e.type, e.messageId]),
        [
          ['message.started', 'p1'],
          ['message.started', 'p2'],
          ['message.started', 'bad'],
          ['message.delta', 'p1'],
          ['message.failed', 'bad'],
          ['message.failed', 'missing'],
          ['message.failed', 'second'],
          ['message.delta', 'p2'],
          ['message.completed', 'p1'],
          ['message.completed', 'p2'],
        ],
      );
      assert.deepEqual(
        seen.filter((e) => e.type === 'message.failed').map((e) => e.nativeType),
        ['duplicate_start', 'delta_missing', 'complete_missing'],
      );
      assert.ok(
        seen.every(
          (e) =>
            e.sessionId === session.id &&
            e.requestId === 'request' &&
            e.source === 'native' &&
            e.turnId === undefined,
        ),
      );
      const rows = (await events.replay(0, session.id)).rows;
      assert.deepEqual(
        rows.map((r) => r.event),
        seen,
      );
      assert.deepEqual(eventBatchSchema.parse({ epoch: events.epoch, rows }).rows, rows);
      assert.deepEqual(
        (await events.readLive(session.id)).messages.map((m) => [
          m.text,
          m.sourceMessageId,
          m.streamInterrupted,
        ]),
        [
          ['ONE', 'source', undefined],
          ['TWO', 'source', undefined],
          ['prefix', undefined, true],
        ],
      );
      await events.overlay({
        session,
        access: { mode: 'reply' },
        acceptsImages: false,
        messages: [
          { id: 'answer', sourceMessageId: 'source', role: 'assistant', text: 'canonical' },
        ],
      });
      assert.deepEqual(
        (await events.readLive(session.id)).messages.map((m) => m.text),
        ['prefix'],
      );
      stop();
      for (const terminal of [
        { type: 'interrupted' },
        { type: 'turnFailed', turnId: 'native-turn' },
      ] as const) {
        const request = terminal.type;
        await events.stream(session, request, start('partial', 'before'));
        await events.stream(session, request, terminal);
        await events.stream(session, request, terminal);
        await assert.rejects(
          events.stream(session, request, complete('partial')),
          StreamOrderError,
        );
        assert.equal(
          (await events.readLive(session.id)).messages.find((m) => m.turnId === request)
            ?.streamInterrupted,
          true,
        );
        assert.equal(
          (await events.replay(0)).rows.filter((r) => r.event.requestId === request).length,
          2,
        );
      }
      await assert.rejects(
        events.applyBrokerStream('epoch', 1, session, 'broker', delta('absent')),
        /no open message/,
      );
      assert.equal(await events.brokerCursor('epoch'), 0);
      const before = await events.replay(0);
      await db.close();
      db = await open();
      const cold = db.events;
      const late = (frame: NativeStreamUpdate) => cold.stream(session, 'request', frame);
      await assert.rejects(late(start('p1')), { state: 'completed' });
      await assert.rejects(late(delta('p2')), { state: 'completed' });
      await assert.rejects(late(start('missing')), { state: 'failed' });
      await assert.rejects(late(complete('bad')), { state: 'interrupted' });
      await assert.rejects(cold.stream(session, 'turnFailed', start('new')), { state: 'failed' });
      await assert.rejects(cold.stream(session, 'interrupted', start('new')), {
        state: 'interrupted',
      });
      assert.deepEqual(await cold.replay(0), before);
      for (const [scope, request] of [
        [other, 'request'],
        [session, 'later'],
      ] as const) {
        await cold.stream(scope, request, start('missing', 'ok'));
        await cold.stream(scope, request, complete('missing', 'confirmed'));
        const normal = (await cold.readLive(scope.id)).messages.find((m) => m.turnId === request);
        assert.equal(normal?.text, 'ok');
        assert.equal(normal?.sourceMessageId, 'confirmed');
      }

      // A real database rejection of the failure event must roll back the
      // interrupted preview as well. It is not another protocol violation.
      await cold.stream(session, 'fault', start('fault', 'safe'));
      if (db.executor) {
        await db.executor.exec(
          `ALTER TABLE pier_events ADD CONSTRAINT reject_failure CHECK (payload->>'type' <> 'message.failed') NOT VALID`,
        );
      } else {
        const handle = new DatabaseSync(join(stateDir, 'events.sqlite'));
        handle.exec(
          `CREATE TRIGGER reject_failure BEFORE INSERT ON events WHEN json_extract(NEW.payload,'$.type') = 'message.failed' BEGIN SELECT RAISE(ABORT,'reject_failure'); END`,
        );
        handle.close();
      }
      const checkpoint = await cold.bounds();
      const snapshot = await cold.readLive(session.id);
      await assert.rejects(
        cold.stream(session, 'fault', start('fault')),
        (e) =>
          e instanceof Error &&
          !(e instanceof StreamOrderError) &&
          /reject_failure/.test(e.message),
      );
      assert.deepEqual(await cold.bounds(), checkpoint);
      assert.deepEqual(await cold.readLive(session.id), snapshot);
    },
  );
}

test('a delivery serializes async writes and handles both throws and rejections without affecting siblings', async (t) => {
  const logs: string[] = [];
  t.mock.method(console, 'error', (...values: unknown[]) => logs.push(values.join(' ')));
  const calls: string[] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const stream = newSessionStream(
    {
      stream: (scope, request, frame) => {
        assert.equal(request, 'dispatch');
        assert.ok('messageId' in frame);
        calls.push([scope.id, frame.messageId, frame.type].join(':'));
        if (scope.id === 'child' && frame.messageId === 'sync') throw new Error('private content');
        if (frame.messageId === 'async')
          return Promise.reject(
            Object.assign(new Error('private content'), { code: 'ERR_SQLITE_ERROR' }),
          );
        if (frame.messageId === 'p1' && frame.type === 'start') return held;
      },
    },
    session,
    'dispatch',
  );
  stream('child', start('p1'));
  stream('child', delta('p1'));
  stream('child', start('sync', 'private content'));
  stream('child', start('async'));
  stream('child', complete('sync'));
  stream('child', delta('async'));
  stream('child', complete('p1'));
  stream('other', start('sync'));
  stream('other', complete('sync'));
  const independent = sessionStream(
    {
      stream: () => {
        calls.push('independent');
      },
    },
    other,
    'other',
  );
  independent(start('p1'));
  await setImmediate();
  assert.deepEqual(calls, ['child:p1:start', 'independent']);
  release();
  await setImmediate();
  assert.deepEqual(calls, [
    'child:p1:start',
    'independent',
    'child:p1:delta',
    'child:sync:start',
    'child:async:start',
    'child:p1:complete',
    'other:sync:start',
    'other:sync:complete',
  ]);
  assert.equal(logs.filter((line) => line.includes('persistence_failed')).length, 2);
  assert.equal(logs.filter((line) => line.includes('persistence_stopped')).length, 2);
  assert.ok(
    logs.every(
      (line) =>
        line.includes('child') && line.includes('dispatch') && !line.includes('private content'),
    ),
  );
  assert.ok(logs.some((line) => line.includes('ERR_SQLITE_ERROR')));
});

test('adapter frames are captured at emission and malformed input never reaches the store', async (t) => {
  const errors: string[] = [];
  t.mock.method(console, 'error', (...values: unknown[]) => errors.push(values.join(' ')));
  const written: NativeStreamUpdate[] = [];
  const sink = sessionStream(
    {
      stream: (_session, _request, update) => {
        written.push(update);
      },
    },
    session,
    'capture',
  );
  sink(start('a'));
  const update: NativeStreamUpdate = { type: 'delta', messageId: 'a', text: 'original' };
  sink(update);
  update.text = 'reused';
  // An extension written in JavaScript can pass a malformed value.
  Reflect.apply(sink, undefined, [null]);
  sink(complete('a'));
  await setImmediate();
  assert.deepEqual(written, [start('a'), delta('a', 'original'), complete('a')]);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /pier\.stream\.invalid_frame.*capture/);
});
