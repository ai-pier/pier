import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import type { CatalogPatchEvent, EventKind, PierEvent } from '@ai-pier/core';
import {
  createSharedEventStream,
  SharedEventStream,
  type PierSubscriptionOptions,
} from '../src/index.ts';
import { openPierEventStream } from '../src/sse-stream.ts';

interface MockConnection {
  readonly id: number;
  readonly options: PierSubscriptionOptions;
  closed: boolean;
  emit(event: PierEvent): void;
  plugin(event: PierEvent): void;
  ready(cursor: number, reset?: boolean): void;
  catalog(revision: number): void;
  catalogPatch(patch: CatalogPatchEvent): void;
  fail(message: string, closed: boolean, status?: number): void;
}

function createMockSource() {
  const connections: MockConnection[] = [];
  return {
    connections,
    subscribe(onEvent: (event: PierEvent) => void, options: PierSubscriptionOptions = {}) {
      const conn: MockConnection = {
        id: connections.length + 1,
        options,
        closed: false,
        emit(event) {
          onEvent(event);
        },
        plugin(event) {
          options.onPluginEvent?.(event);
        },
        ready(cursor, reset = false) {
          options.onReady?.(cursor, reset);
        },
        catalog(revision) {
          options.onCatalog?.(revision);
        },
        catalogPatch(patch) {
          options.onCatalogPatch?.(patch);
        },
        fail(message, closed, status) {
          options.onError?.(message, closed, status);
        },
      };
      connections.push(conn);
      return () => {
        conn.closed = true;
      };
    },
  };
}

function createFakeTimers() {
  let nextId = 1;
  const tasks = new Map<number, { fn: () => void; ms: number }>();
  const recordedDelays: number[] = [];
  return {
    tasks,
    recordedDelays,
    setTimeout: (fn: () => void, ms = 0) => {
      const id = nextId++;
      recordedDelays.push(ms);
      tasks.set(id, { fn, ms });
      return id as unknown as ReturnType<typeof globalThis.setTimeout>;
    },
    clearTimeout: (id: ReturnType<typeof globalThis.setTimeout>) => {
      tasks.delete(id as unknown as number);
    },
    flushNext() {
      const first = tasks.entries().next().value as
        | [number, { fn: () => void; ms: number }]
        | undefined;
      assert.ok(first, 'expected a scheduled timer');
      tasks.delete(first[0]);
      first[1].fn();
    },
  };
}

function makeEvent(cursor: number, sessionId: string, type: EventKind): PierEvent {
  return {
    cursor,
    sessionId,
    type,
    agent: 'codex',
    source: 'native',
    observedAt: '2026-12-16T00:00:00.000Z',
  };
}

test('multiple subscribers share a single SSE connection and close cleanly when refcount reaches zero', async () => {
  const source = createMockSource();
  const shared = createSharedEventStream(source, { after: 10 });
  assert.ok(shared instanceof SharedEventStream);
  assert.equal(shared.state, 'idle');
  assert.equal(shared.subscriberCount, 0);

  const aEvents: number[] = [];
  const bEvents: number[] = [];
  const readyCalls: string[] = [];
  const catalogCalls: number[] = [];

  const unsubA = shared.subscribe((e) => aEvents.push(e.cursor), {
    onReady: (cursor, reset) => readyCalls.push(`A:${cursor}:${reset}`),
    onCatalog: (rev) => catalogCalls.push(rev),
  });
  assert.equal(source.connections.length, 1);
  assert.equal(source.connections[0].options.after, 10);
  assert.equal(source.connections[0].options.session, undefined);
  assert.equal(shared.state, 'connecting');
  assert.equal(shared.subscriberCount, 1);

  source.connections[0].ready(12, false);
  assert.equal(shared.state, 'open');
  assert.equal(shared.lastCursor, 12);
  assert.deepEqual(readyCalls, ['A:12:false']);

  // Second subscriber attaches to the existing open connection — no second EventSource created.
  const unsubB = shared.subscribe((e) => bEvents.push(e.cursor), {
    onReady: (cursor, reset) => readyCalls.push(`B:${cursor}:${reset}`),
  });
  assert.equal(source.connections.length, 1);
  assert.equal(shared.subscriberCount, 2);
  await Promise.resolve();
  assert.deepEqual(readyCalls, ['A:12:false', 'B:12:false']);

  source.connections[0].emit(makeEvent(13, 'sess-1', 'turn.completed'));
  source.connections[0].catalog(7);
  assert.deepEqual(aEvents, [13]);
  assert.deepEqual(bEvents, [13]);
  assert.deepEqual(catalogCalls, [7]);
  assert.equal(shared.lastCursor, 13);

  // Idempotent unsubscribe on A keeps connection open for B.
  unsubA();
  unsubA();
  assert.equal(shared.subscriberCount, 1);
  assert.equal(source.connections[0].closed, false);

  // Releasing last subscriber closes the underlying connection immediately.
  unsubB();
  assert.equal(shared.subscriberCount, 0);
  assert.equal(source.connections[0].closed, true);
  assert.equal(shared.state, 'idle');

  // A later subscriber opens a fresh connection resuming from the last seen cursor (13).
  const unsubC = shared.subscribe(() => {});
  assert.equal(source.connections.length, 2);
  assert.equal(source.connections[1].options.after, 13);
  unsubC();
  assert.equal(source.connections[1].closed, true);
});

test('filters events by sessionId, sessionIds, and event types while isolating listener errors', () => {
  const source = createMockSource();
  const subscriberErrors: unknown[] = [];
  const shared = createSharedEventStream(source, {
    onSubscriberError: (err) => subscriberErrors.push(err),
  });

  const s1Only: string[] = [];
  const multiSessionApproval: string[] = [];
  const activityOnly: string[] = [];

  const unsub1 = shared.subscribe((e) => s1Only.push(`${e.sessionId}:${e.type}`), {
    sessionId: 's1',
  });
  const unsub2 = shared.subscribe((e) => multiSessionApproval.push(`${e.sessionId}:${e.type}`), {
    sessionIds: ['s1', 's2'],
    type: 'approval.requested',
  });
  const unsub3 = shared.subscribe((e) => activityOnly.push(`${e.sessionId}:${e.type}`), {
    types: ['session.activity', 'turn.completed'],
  });
  const unsubBad = shared.subscribe(() => {
    throw new Error('broken widget');
  });

  assert.equal(source.connections.length, 1);
  const conn = source.connections[0];
  conn.ready(1, false);

  conn.emit(makeEvent(2, 's1', 'approval.requested'));
  conn.emit(makeEvent(3, 's2', 'approval.requested'));
  conn.emit(makeEvent(4, 's3', 'approval.requested'));
  conn.emit(makeEvent(5, 's2', 'session.activity'));
  conn.emit(makeEvent(6, 's1', 'turn.completed'));

  assert.deepEqual(s1Only, ['s1:approval.requested', 's1:turn.completed']);
  assert.deepEqual(multiSessionApproval, ['s1:approval.requested', 's2:approval.requested']);
  assert.deepEqual(activityOnly, ['s2:session.activity', 's1:turn.completed']);
  assert.equal(subscriberErrors.length, 5);

  unsub1();
  unsub2();
  unsub3();
  unsubBad();
  assert.equal(conn.closed, true);
});

test('reconnects with exponential backoff and jitter, resumes cursor, and stops on 401/403', () => {
  const source = createMockSource();
  const timers = createFakeTimers();
  const states: string[] = [];
  const errors: Array<{ message: string; closed: boolean; status?: number }> = [];

  // Deterministic random samples: 0.0 (-jitter), 1.0 (+jitter), 0.5 (no jitter)
  const samples = [0, 1, 0.5];
  let sampleIdx = 0;

  const shared = createSharedEventStream(source, {
    initialReconnectDelayMs: 1000,
    maxReconnectDelayMs: 5000,
    backoffFactor: 2,
    jitterRatio: 0.25,
    random: () => samples[sampleIdx++ % samples.length],
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });

  const unsub = shared.subscribe(() => {}, {
    onStateChange: (s) => states.push(s),
    onError: (message, closed, status) => errors.push({ message, closed, status }),
  });

  assert.equal(source.connections.length, 1);
  source.connections[0].ready(40, false);
  source.connections[0].emit(makeEvent(42, 's1', 'turn.completed'));

  // Failure #1 (503): attempt 1 -> base 1000, random 0 -> 1000 * 0.75 = 750ms
  source.connections[0].fail('gateway unavailable', false, 503);
  assert.equal(source.connections[0].closed, true);
  assert.equal(shared.state, 'reconnecting');
  assert.equal(shared.reconnectAttempts, 1);
  assert.deepEqual(timers.recordedDelays, [750]);

  // Stale callback from closed connection 0 must be ignored.
  source.connections[0].fail('stale error', true, 500);
  assert.equal(errors.length, 1);

  timers.flushNext();
  assert.equal(source.connections.length, 2);
  assert.equal(source.connections[1].options.after, 42);

  // Failure #2: attempt 2 -> base 2000, random 1 -> 2000 * 1.25 = 2500ms
  source.connections[1].fail('network reset', true);
  assert.equal(shared.reconnectAttempts, 2);
  assert.deepEqual(timers.recordedDelays, [750, 2500]);

  timers.flushNext();
  assert.equal(source.connections.length, 3);

  // Failure #3: attempt 3 -> base 4000, random 0.5 -> 4000ms
  source.connections[2].fail('timeout', true);
  assert.equal(shared.reconnectAttempts, 3);
  assert.deepEqual(timers.recordedDelays, [750, 2500, 4000]);

  timers.flushNext();
  assert.equal(source.connections.length, 4);

  // Recovery resets reconnectAttempts back to 0.
  source.connections[3].ready(45, false);
  assert.equal(shared.state, 'open');
  assert.equal(shared.reconnectAttempts, 0);

  // HTTP 401 is non-retryable by default: closes stream without scheduling another timer.
  source.connections[3].fail('unauthorized', true, 401);
  assert.equal(shared.state, 'closed');
  assert.equal(timers.tasks.size, 0);
  assert.equal(source.connections[3].closed, true);

  unsub();
  assert.equal(shared.state, 'idle');
  assert.ok(states.includes('reconnecting'));
  assert.ok(states.includes('closed'));
});

test('supports closeGraceMs reuse window and permanent close()', () => {
  const source = createMockSource();
  const timers = createFakeTimers();
  const shared = createSharedEventStream(source, {
    closeGraceMs: 200,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });

  const unsub1 = shared.subscribe(() => {});
  source.connections[0].ready(1, false);
  unsub1();
  // Still open during grace window.
  assert.equal(source.connections[0].closed, false);
  assert.equal(timers.tasks.size, 1);

  // New subscriber arrives before grace expires -> cancels close and reuses connection 0.
  const unsub2 = shared.subscribe(() => {});
  assert.equal(timers.tasks.size, 0);
  assert.equal(source.connections.length, 1);
  assert.equal(source.connections[0].closed, false);

  // Explicit close() tears down immediately and rejects subsequent subscribe().
  shared.close();
  assert.equal(shared.state, 'closed');
  assert.equal(source.connections[0].closed, true);
  assert.equal(shared.subscriberCount, 0);
  unsub2();
  assert.throws(() => shared.subscribe(() => {}), /closed/);
});

test('manual retry replaces one pending reconnect and resumes after the latest plugin frame', () => {
  const source = createMockSource();
  const timers = createFakeTimers();
  const shared = createSharedEventStream(source, timers);
  shared.subscribe(() => {});
  source.connections[0].ready(8);
  source.connections[0].plugin(makeEvent(9, 's', 'plugin.changed'));
  assert.equal(shared.lastCursor, 9);
  source.connections[0].fail('offline', false);
  assert.equal(timers.tasks.size, 1);
  shared.reconnect();
  assert.equal(timers.tasks.size, 0);
  assert.equal(source.connections.length, 2);
  assert.equal(source.connections[1].options.after, 9);
  source.connections[1].ready(0, true);
  assert.equal(shared.lastCursor, 0);
  shared.close();
  shared.reconnect();
  assert.equal(source.connections.length, 2);
});

test('forwards onPluginEvent to subscribers respecting session filters', () => {
  const source = createMockSource();
  const shared = createSharedEventStream(source);

  const allPluginEvents: string[] = [];
  const scopedPluginEvents: string[] = [];
  const unsubAll = shared.subscribe(() => {}, {
    onPluginEvent: (event) => allPluginEvents.push(`${event.type}:${event.sessionId}`),
  });
  const unsubScoped = shared.subscribe(() => {}, {
    sessionId: 'sess-1',
    onPluginEvent: (event) => scopedPluginEvents.push(`${event.type}:${event.sessionId}`),
  });

  source.connections[0].ready(1, false);
  source.connections[0].plugin(makeEvent(2, 'sess-1', 'plugin.matters.delegation' as EventKind));
  source.connections[0].plugin(makeEvent(3, 'sess-2', 'plugin.matters.delegation' as EventKind));

  assert.deepEqual(allPluginEvents, [
    'plugin.matters.delegation:sess-1',
    'plugin.matters.delegation:sess-2',
  ]);
  assert.deepEqual(scopedPluginEvents, ['plugin.matters.delegation:sess-1']);

  unsubAll();
  unsubScoped();
  shared.close();
});

function browserLifecycle(t: import('node:test').TestContext) {
  const win = new EventTarget();
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: win });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: doc });
  t.after(() => {
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else Reflect.deleteProperty(globalThis, 'window');
    if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  const addWindow = t.mock.method(win, 'addEventListener');
  const removeWindow = t.mock.method(win, 'removeEventListener');
  const addDocument = t.mock.method(doc, 'addEventListener');
  const removeDocument = t.mock.method(doc, 'removeEventListener');
  function pageshow(persisted: boolean) {
    win.dispatchEvent(Object.assign(new Event('pageshow'), { persisted }));
  }
  function visibility(state: string) {
    doc.visibilityState = state;
    doc.dispatchEvent(new Event('visibilitychange'));
  }
  return { win, doc, pageshow, visibility, addWindow, removeWindow, addDocument, removeDocument };
}

test('foreground resume replaces a frozen open stream once and aligns on ready using its cursor', async (t) => {
  const browser = browserLifecycle(t);
  const source = createMockSource();
  let now = 0;
  const shared = createSharedEventStream(source, { now: () => now });
  t.after(() => shared.close());
  const alignments: number[] = [];
  shared.subscribe(() => {}, { onReady: (cursor) => alignments.push(cursor) });
  source.connections[0].ready(20);
  browser.visibility('hidden');
  now = 60_000;
  await Promise.resolve();
  assert.equal(source.connections.length, 1);
  browser.visibility('visible');
  browser.pageshow(true);
  browser.win.dispatchEvent(new Event('online'));
  await Promise.resolve();
  assert.equal(source.connections.length, 2);
  assert.equal(source.connections[0].closed, true);
  assert.equal(source.connections[1].options.after, 20);
  assert.deepEqual(alignments, [20]);
  source.connections[0].emit(makeEvent(99, 's', 'turn.completed'));
  source.connections[0].ready(99);
  source.connections[0].options.onHeartbeat?.();
  assert.equal(shared.lastCursor, 20);
  source.connections[1].ready(22);
  assert.deepEqual(alignments, [20, 22]);
  browser.pageshow(true);
  await Promise.resolve();
  assert.equal(source.connections.length, 2);
  now += 60_000;
  browser.pageshow(false);
  await Promise.resolve();
  assert.equal(source.connections.length, 2);
  browser.pageshow(true); // bfcache-only restoration, no online/visibility event
  await Promise.resolve();
  assert.equal(source.connections.length, 3);
});

test('valid frames and heartbeats keep a quiet connection healthy; in-flight connections are not churned', async (t) => {
  const browser = browserLifecycle(t);
  const source = createMockSource();
  let now = 0;
  const shared = createSharedEventStream(source, { now: () => now });
  t.after(() => shared.close());
  shared.subscribe(() => {});
  browser.visibility('visible');
  await Promise.resolve();
  assert.equal(source.connections.length, 1);
  source.connections[0].ready(1);
  for (const frame of [
    () => source.connections[0].options.onHeartbeat?.(),
    () => source.connections[0].catalog(2),
    () => source.connections[0].plugin(makeEvent(2, 's', 'plugin.changed')),
    () => source.connections[0].options.onMaintenance?.(),
    () => source.connections[0].emit(makeEvent(3, 's', 'turn.completed')),
  ]) {
    now += 60_000;
    frame();
    browser.pageshow(true);
    await Promise.resolve();
    assert.equal(source.connections.length, 1);
  }
  now += 60_000;
  browser.pageshow(true);
  await Promise.resolve();
  browser.visibility('visible'); // separate turn while waiting for new ready
  await Promise.resolve();
  assert.equal(source.connections.length, 2);
});

test('wake cancels reconnect backoff, honors terminal auth failures and fully removes listeners', async (t) => {
  const browser = browserLifecycle(t);
  const timers = createFakeTimers();
  const source = createMockSource();
  const shared = createSharedEventStream(source, {
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });
  t.after(() => shared.close());
  const off = shared.subscribe(() => {});
  source.connections[0].fail('offline', true);
  assert.equal(timers.tasks.size, 1);
  browser.win.dispatchEvent(new Event('online'));
  await Promise.resolve();
  assert.equal(timers.tasks.size, 0);
  assert.equal(source.connections.length, 2);
  source.connections[1].fail('unauthorized', true, 401);
  browser.visibility('visible');
  await Promise.resolve();
  assert.equal(source.connections.length, 2);
  off();
  browser.pageshow(true);
  await Promise.resolve();
  assert.equal(source.connections.length, 2);
  browser.visibility('visible');
  shared.close(); // cancels a queued wake as well as removing all three listeners
  await Promise.resolve();
  assert.equal(browser.addWindow.mock.calls.length, 2);
  assert.equal(browser.addDocument.mock.calls.length, 1);
  assert.deepEqual(
    browser.removeWindow.mock.calls.map((call) => call.arguments),
    browser.addWindow.mock.calls.map((call) => call.arguments),
  );
  assert.deepEqual(
    browser.removeDocument.mock.calls.map((call) => call.arguments),
    browser.addDocument.mock.calls.map((call) => call.arguments),
  );
});

test('shared streams work without browser globals (Node/SSR)', () => {
  assert.equal(typeof window, 'undefined');
  assert.equal(typeof document, 'undefined');
  const source = createMockSource();
  const shared = createSharedEventStream(source);
  shared.subscribe(() => {});
  source.connections[0].ready(1);
  shared.close();
  assert.equal(source.connections[0].closed, true);
});

test('invalid foreground stale thresholds fail explicitly', () => {
  for (const staleThresholdMs of [0, -1, NaN, Infinity]) {
    assert.throws(
      () => createSharedEventStream(createMockSource(), { staleThresholdMs }),
      RangeError,
    );
  }
});

test('R1 P1-14: SharedEventStream falls back catalog.patch to onCatalog(revision) for onCatalog-only subscribers without double-firing patch-aware subscribers', () => {
  const source = createMockSource();
  const shared = createSharedEventStream(source);

  const legacyRevisions: number[] = [];
  const patchAwarePatches: number[] = [];
  const patchAwareLegacyRevisions: number[] = [];

  const unsubLegacy = shared.subscribe(() => {}, {
    onCatalog: (revision) => legacyRevisions.push(revision),
  });
  const unsubModern = shared.subscribe(() => {}, {
    onCatalogPatch: (patch) => patchAwarePatches.push(patch.revision),
    onCatalog: (revision) => patchAwareLegacyRevisions.push(revision),
  });

  const conn = source.connections[0]!;
  conn.ready(1, false);
  const patch: CatalogPatchEvent = {
    baseRevision: 10,
    revision: 11,
    changes: [],
    fullSyncRequired: true,
    reason: 'cursor_expired',
  };
  conn.catalogPatch(patch);

  assert.deepEqual(legacyRevisions, [11], 'onCatalog-only subscriber must receive patch.revision');
  assert.deepEqual(patchAwarePatches, [11], 'onCatalogPatch subscriber must receive full patch');
  assert.deepEqual(
    patchAwareLegacyRevisions,
    [],
    'subscriber registering both onCatalogPatch and onCatalog must not be double-notified',
  );

  unsubLegacy();
  unsubModern();
  shared.close();
});

test('R1 P1-14: openPierEventStream falls back SSE event: catalog.patch to onCatalog(revision) when onCatalogPatch is absent', async (t) => {
  const patchFrame: CatalogPatchEvent = {
    baseRevision: 4,
    revision: 5,
    changes: [
      {
        revision: 5,
        op: 'remove',
        sessionId: 'codex:s-old',
        recordedAt: '2026-12-31T00:00:00.000Z',
      },
    ],
  };

  const server = createServer((req, res) => {
    if (!req.url?.startsWith('/api/events')) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    req.on('close', () => res.end());
    res.write(`id: 1\nevent: ready\ndata: {"catalogRevision":4}\n\n`);
    res.write(`event: catalog.patch\ndata: ${JSON.stringify(patchFrame)}\n\n`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const base = `http://127.0.0.1:${addr.port}`;

  // 1. Legacy onCatalog-only consumer receives patch.revision from catalog.patch frame.
  const legacyRevs: number[] = [];
  const legacyDone = new Promise<void>((resolve) => {
    const stop = openPierEventStream({
      base,
      token: 'tok',
      transport: fetch,
      onEvent: () => {},
      options: {
        onCatalog: (revision) => {
          legacyRevs.push(revision);
          stop();
          resolve();
        },
      },
    });
    t.after(stop);
  });
  await legacyDone;
  assert.deepEqual(legacyRevs, [5]);

  // 2. Patch-aware consumer registering both receives only onCatalogPatch (0 redundant onCatalog).
  const modernPatches: number[] = [];
  const modernLegacy: number[] = [];
  const modernDone = new Promise<void>((resolve) => {
    const stop = openPierEventStream({
      base,
      token: 'tok',
      transport: fetch,
      onEvent: () => {},
      options: {
        onCatalogPatch: (patch) => {
          modernPatches.push(patch.revision);
          stop();
          resolve();
        },
        onCatalog: (revision) => {
          modernLegacy.push(revision);
        },
      },
    });
    t.after(stop);
  });
  await modernDone;
  assert.deepEqual(modernPatches, [5]);
  assert.deepEqual(modernLegacy, []);
});
