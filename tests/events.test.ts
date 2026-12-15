import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  Activity,
  Adapter,
  PierEvent,
  Message,
  NativeChange,
  NativeSession,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';

test('a device baseline survives restart, invalidates unchanged sessions once and preserves later events', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-device-baseline-'));
  let store = new EventStore(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const device = 'laptop';
  const epoch = 'source-epoch';
  const session = {
    id: 'codex.profile.test',
    nativeId: 'test',
    cwd: dir,
    agent: 'codex' as const,
    title: '测试',
    updatedAt: '2026-05-01T00:00:00Z',
    activity: { state: 'idle' as const },
  };
  const baseline = { baseline: { epoch, cursor: 10 } };
  store.deviceCatalog(device, [session], [session], baseline);
  const reset = store.page(0);
  assert.deepEqual(
    reset.map(({ event }) => [event.sessionId, event.type]),
    [['device.laptop.' + session.id, 'session.updated']],
  );
  const head = store.bounds().last;

  store.close();
  store = new EventStore(dir);
  store.deviceCatalog(device, [session], [session], baseline);
  assert.deepEqual(store.page(head), []);
  const event = {
    cursor: 9,
    sessionId: session.id,
    agent: session.agent,
    observedAt: session.updatedAt,
    type: 'message.updated' as const,
    source: 'native' as const,
  };
  assert.equal(store.appendDeviceEvents(device, epoch, [{ cwd: dir, event }]), 10);
  assert.deepEqual(store.page(head), []);
  assert.equal(
    store.appendDeviceEvents(device, epoch, [{ cwd: dir, event: { ...event, cursor: 11 } }]),
    11,
  );
  const latest = store.bounds().last;
  assert.deepEqual(
    store.replay(head).rows.map(({ event }) => event.type),
    ['message.updated'],
  );

  const db = new DatabaseSync(join(dir, 'events.sqlite'));
  try {
    db.exec('DELETE FROM events');
  } finally {
    db.close();
  }
  assert.equal(store.replay(head).reset, latest);
  assert.equal(store.replay(latest).reset, undefined);
});

test('an observation checkpoint survives restart and only removes messages covered by the native read', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-observed-turns-'));
  let events = new EventStore(dir);
  t.after(async () => {
    events.close();
    await rm(dir, { recursive: true, force: true });
  });
  const session = {
    id: 'codex.profile.test',
    nativeId: 'test',
    cwd: dir,
    agent: 'codex' as const,
    title: '测试',
    updatedAt: '2026-05-01T00:00:00Z',
    activity: { state: 'idle' as const },
  };
  const older: Message = { id: 'first answer', turnId: 'first', role: 'assistant', text: 'first' };
  const newest: Message = {
    id: 'second answer',
    turnId: 'second',
    role: 'assistant',
    text: 'second',
  };
  const turns = [
    { id: 'first', revision: '1' },
    { id: 'second', revision: '2' },
  ];
  const detail = { session, access: { mode: 'reply' as const }, acceptsImages: false };
  events.catalog({ sessions: [session], issues: [] }, () => true, ['codex']);
  events.detail(
    { ...detail, messages: [older, newest] },
    { turns, readTurns: ['first', 'second'] },
  );
  events.queueHistory(session.id, 'second');
  events.close();
  events = new EventStore(dir);
  const work = events.historyWork(session.id);
  assert.deepEqual(work.checkpoint, turns);
  assert.deepEqual(work.changedTurns, ['second']);

  // A newer native notification can arrive after the collector reads its work.
  events.queueHistory(session.id, 'second');
  const beforeUpdate = events.bounds().last;
  const second = { ...newest, text: 'finished' };
  events.detail({ ...detail, messages: [second] }, { turns, readTurns: ['second'] }, work);
  assert.deepEqual(
    events.page(beforeUpdate).map(({ event }) => [event.type, event.messageId]),
    [['message.updated', second.id]],
  );
  assert.deepEqual(events.historyWork(session.id).changedTurns, ['second']);
  assert.deepEqual(events.pending(), [session.id]);

  // The native inventory proves that the second turn was removed, while the older mark is still present.
  events.queueHistory(session.id, '');
  const beforeRewind = events.bounds().last;
  events.detail(
    { ...detail, messages: [older] },
    { turns: [turns[0]], readTurns: ['first'] },
    events.historyWork(session.id),
  );
  assert.deepEqual(
    events.page(beforeRewind).map(({ event }) => [event.type, event.messageId]),
    [
      ['message.removed', newest.id],
      ['transcript.changed', undefined],
    ],
  );
  assert.deepEqual(events.historyWork(session.id).checkpoint, [turns[0]]);
  assert.deepEqual(events.pending(), []);
});

const main = 'aaaaaaaa-0000-4000-8000-000000000001';
const other = 'aaaaaaaa-0000-4000-8000-000000000002';

function nativeSource() {
  const listeners = new Set<(hint: NativeChange) => void>();
  const sessions = new Map<string, NativeSession>(
    [main, other].map((nativeId, i) => [
      nativeId,
      {
        nativeId,
        title: 'fixture ' + i,
        cwd: i ? '/private' : '/project',
        updatedAt: '2026-01-01T00:00:00Z',
        activity: { state: 'running' },
      },
    ]),
  );
  const messages = new Map<string, Message[]>([
    [main, []],
    [other, []],
  ]);
  const reads = new Map<string, number>();
  const blocked = new Set<string>();
  const adapter: Adapter = {
    agent: 'codex',
    async observe(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    async list() {
      return [...sessions.values()];
    },
    async lookup(id) {
      return sessions.get(id)!;
    },
    async read(id) {
      reads.set(id, (reads.get(id) ?? 0) + 1);
      return {
        session: sessions.get(id)!,
        access: blocked.has(id)
          ? { mode: 'read-only', reason: 'awaiting owner' }
          : { mode: 'reply' },
        messages: structuredClone(messages.get(id)!),
      };
    },
    async send() {
      throw Error('no native message expected');
    },
  };
  function hint(id: string, scope: NativeChange['scope'], transition?: NativeChange['transition']) {
    for (const fn of listeners) fn({ nativeId: id, scope, transition });
  }
  function state(id: string, state: Activity['state']) {
    sessions.get(id)!.activity = { state };
    hint(id, 'session');
  }
  return { adapter, messages, listeners, reads, hint, state, blocked };
}

async function observeUntil(predicate: () => boolean, description: string) {
  const deadline = Date.now() + 8_000;
  while (!predicate() && Date.now() < deadline) await delay(20);
  assert.ok(predicate(), description);
}

test(
  'HTTP + SDK deliver durable native lifecycle events, replay across restarts, and enforce project visibility',
  { timeout: 45_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-events-'));
    const native = nativeSource();
    let app: ReturnType<typeof buildServer> | undefined;
    const stops = new Set<() => void>();
    t.after(async () => {
      for (const stop of stops) stop();
      await app?.close();
      await rm(dir, { recursive: true, force: true });
    });
    async function boot(restricted = false) {
      const journal = new SendJournal(dir);
      const service = new PierService(
        [{ source: 'event-fixture', adapter: native.adapter }],
        (s) => !restricted || s.cwd === '/project',
      );
      app = buildServer({ journal, service });
      let closed = 0;
      app.server.on('request', (req, res) => {
        if (
          req.url?.startsWith('/api/events') &&
          req.headers.authorization === 'Bearer ' + journal.token
        )
          res.on('close', () => closed++);
      });
      const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
      return {
        client: new PierClient({ baseUrl, token: journal.token }),
        baseUrl,
        closed: () => closed,
      };
    }
    function subscribe(client: PierClient, after: number, session?: string) {
      const events: PierEvent[] = [];
      let ready = false;
      const stop = client.subscribe((e) => events.push(e), {
        after,
        session,
        onReady: (_cursor, reset) => {
          assert.equal(reset, false);
          ready = true;
        },
      });
      stops.add(stop);
      const close = () => {
        stop();
        stops.delete(stop);
      };
      return {
        events,
        ready: () => ready,
        close,
        wait: (check: (e: PierEvent) => boolean, why: string) =>
          observeUntil(() => events.some(check), why),
      };
    }
    const first = await boot();
    const unauthorized = await fetch(first.baseUrl + '/api/events', {
      headers: { accept: 'text/event-stream' },
    });
    assert.equal(unauthorized.status, 401);
    const catalog = await first.client.list();
    const publicId = catalog.sessions.find((s) => s.nativeId === main)!.id;
    const privateId = catalog.sessions.find((s) => s.nativeId === other)!.id;
    const live = subscribe(first.client, 0);
    await live.wait(
      (e) => e.type === 'transcript.changed' && e.sessionId === publicId,
      'existing native baseline has been observed',
    );
    await live.wait(
      (e) => e.type === 'transcript.changed' && e.sessionId === privateId,
      'second native baseline has been observed',
    );
    const before = live.events.at(-1)!.cursor;
    const sameSession = subscribe(first.client, before, publicId);
    await observeUntil(sameSession.ready, 'session-filtered stream ready');

    const tool: Message = {
      id: 'turn/tool1',
      turnId: 'turn',
      nativeType: 'commandExecution',
      role: 'tool',
      text: 'example',
      presentation: {
        kind: 'tool',
        name: 'command',
        callId: 'tool1',
        status: 'running',
        input: 'private fixture payload',
      },
    };
    native.messages.set(main, [tool]);
    native.hint(main, 'messages', { type: 'turn.started', turnId: 'turn' });
    native.hint(main, 'messages', {
      type: 'item.started',
      turnId: 'turn',
      itemId: 'tool1',
      nativeType: 'commandExecution',
    });
    await live.wait(
      (e) => e.type === 'tool.started' && e.tool?.callId === 'tool1',
      'native start reached HTTP',
    );
    native.state(main, 'waiting-approval');
    await live.wait(
      (e) =>
        e.type === 'session.activity' &&
        e.activity?.state === 'waiting-approval' &&
        e.previousState === 'running',
      'waiting on native owner',
    );
    assert.ok(tool.presentation?.kind === 'tool');
    tool.presentation.status = 'completed';
    tool.presentation.output = 'private fixture result';
    native.hint(main, 'messages', {
      type: 'item.completed',
      turnId: 'turn',
      itemId: 'tool1',
      nativeType: 'commandExecution',
    });
    native.hint(main, 'messages', { type: 'turn.completed', turnId: 'turn' });
    native.state(main, 'idle');
    await live.wait(
      (e) => e.type === 'tool.completed' && e.tool?.status === 'completed',
      'tool terminal fact reached SDK',
    );
    await live.wait(
      (e) =>
        e.type === 'session.activity' &&
        e.activity?.state === 'idle' &&
        e.previousState === 'waiting-approval',
      'native owner is idle',
    );
    native.blocked.add(main);
    native.hint(main, 'session');
    await live.wait(
      (e) => e.type === 'session.capabilities',
      'changed write capability delivered without activity change',
    );
    const reads = native.reads.get(main)!;
    native.hint(main, 'messages');
    native.hint(main, 'messages');
    await observeUntil(
      () => native.reads.get(main)! > reads,
      'unchanged native hint was reconciled',
    );
    native.messages
      .get(other)!
      .push({ id: 'private-message', role: 'assistant', text: 'private row' });
    native.hint(other, 'messages');
    await live.wait(
      (e) => e.messageId === 'private-message',
      'private row exists in the unfiltered source',
    );
    // The barrier is a later native fact persisted after both sessions and the unchanged snapshot.
    native.messages.get(main)!.push({ id: 'barrier', role: 'assistant', text: 'new message' });
    native.hint(main, 'messages');
    await live.wait((e) => e.messageId === 'barrier', 'last native row persisted');
    await sameSession.wait(
      (e) => e.messageId === 'barrier',
      'session-filtered HTTP subscription caught up',
    );
    assert.ok(sameSession.events.every((e) => e.sessionId === publicId));
    const delta = live.events.filter((e) => e.sessionId === publicId && e.cursor > before);
    for (const type of [
      'turn.started',
      'item.started',
      'item.completed',
      'turn.completed',
      'tool.started',
      'tool.completed',
    ]) {
      assert.equal(delta.filter((e) => e.type === type).length, 1, type + ' exactly once');
    }
    assert.deepEqual(
      delta.map((e) => e.cursor),
      [...new Set(delta.map((e) => e.cursor))].sort((a, b) => a - b),
    );
    assert.doesNotMatch(JSON.stringify(live.events), /private fixture (payload|result)/);
    live.close();
    sameSession.close();
    await observeUntil(() => first.closed() === 2, 'SDK disconnect releases both HTTP streams');
    await app!.close();
    app = undefined;
    assert.equal(native.listeners.size, 0, 'closed daemon releases its native subscription');

    // Same state directory, entirely new service/observer/HTTP server. Stored private rows must respect today's project policy.
    const second = await boot(true);
    const replay = subscribe(second.client, before);
    await replay.wait(
      (e) => e.messageId === 'barrier',
      'new daemon replays through persisted cursor',
    );
    assert.deepEqual(replay.events, delta);
    replay.close();
    await observeUntil(() => second.closed() === 1, 'replay stream releases its connection');
  },
);

test(
  'a known session update is observed before a slow catalog refresh finishes',
  { timeout: 15000 },
  async (t) => {
    const { NativeObserver } = await import('../apps/daemon/src/observer.ts');
    const dir = await mkdtemp(join(tmpdir(), 'pier-event-priority-'));
    const journal = new SendJournal(dir);
    const store = new EventStore(dir);
    const source = nativeSource();
    const originalList = source.adapter.list.bind(source.adapter);
    let holdCatalog = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let catalogStarted = false;
    source.adapter.list = async (...args) => {
      if (holdCatalog) {
        catalogStarted = true;
        await gate;
      }
      return originalList(...args);
    };
    const service = new PierService([{ source: 'priority', adapter: source.adapter }], () => true);
    const log = { debug() {}, warn() {}, error() {} };
    const observer = new NativeObserver(store, service, log as never, 60000);
    observer.start();
    t.after(async () => {
      release();
      await observer.close();
      await service.close();
      store.close();
      journal.close();
      await rm(dir, { recursive: true, force: true });
    });
    const session = (await service.list()).sessions.find((s) => s.nativeId === main)!;
    await observeUntil(
      () =>
        store
          .page(0)
          .some(
            (row) => row.event.sessionId === session.id && row.event.type === 'transcript.changed',
          ),
      'initial source baseline',
    );
    holdCatalog = true;
    // Force the next observation to be due for both this session and a catalog refresh.
    (observer as unknown as { catalogDue: number }).catalogDue = 0;
    source.messages.set(main, [{ id: 'new', role: 'assistant', text: 'new progress' }]);
    source.hint(main, 'messages');
    await observeUntil(() => catalogStarted, 'slow catalog started');
    assert.ok(
      store
        .page(0)
        .some((row) => row.event.sessionId === session.id && row.event.type === 'message.added'),
      'session update must be visible while catalog remains held',
    );
    const cursor = store.bounds().last;
    source.messages.set(main, [{ id: 'new', role: 'assistant', text: 'later progress' }]);
    source.hint(main, 'messages');
    await observeUntil(
      () =>
        store
          .page(cursor)
          .some(
            (row) => row.event.sessionId === session.id && row.event.type === 'transcript.changed',
          ),
      'new source hint while catalog is still held',
    );
    assert.equal((await service.read(session.id)).messages[0].text, 'later progress');
    release();
  },
);
