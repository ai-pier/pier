import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { PierEvent } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import {
  createBoundedEventDispatcher,
  DEFAULT_HUB_EVENT_MAX_CONCURRENCY,
  DEFAULT_HUB_EVENT_MAX_QUEUE,
  type BoundedEventOverflowInfo,
} from '../apps/daemon/src/hub-event-dispatcher.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

function deferred() {
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitUntil(
  predicate: () => boolean,
  message: string,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await delay(10);
  }
  assert.ok(predicate(), message);
}

test('createBoundedEventDispatcher validates bounds fail-fast', () => {
  assert.equal(DEFAULT_HUB_EVENT_MAX_CONCURRENCY, 8);
  assert.equal(DEFAULT_HUB_EVENT_MAX_QUEUE, 4096);
  assert.throws(
    () => createBoundedEventDispatcher({ handler: () => {}, maxConcurrency: 0 }),
    RangeError,
  );
  assert.throws(() => createBoundedEventDispatcher({ handler: () => {}, maxQueue: 0 }), RangeError);
  assert.throws(
    () => createBoundedEventDispatcher({ handler: () => {}, overflowLogIntervalMs: -1 }),
    RangeError,
  );
});

test('burst of 120 events stays strictly within maxConcurrency and preserves FIFO start order', async () => {
  const maxConcurrency = 8;
  let active = 0;
  let peakActive = 0;
  const startedOrder: number[] = [];
  const completed: number[] = [];

  const dispatcher = createBoundedEventDispatcher<number>({
    maxConcurrency,
    maxQueue: 256,
    handler: async (id) => {
      active += 1;
      peakActive = Math.max(peakActive, active);
      startedOrder.push(id);
      assert.ok(active <= maxConcurrency, `in-flight ${active} exceeded ${maxConcurrency}`);
      await delay((id % 4) + 1);
      completed.push(id);
      active -= 1;
    },
  });

  const total = 120;
  for (let i = 0; i < total; i += 1) {
    assert.equal(dispatcher.enqueue(i), true);
  }
  assert.equal(dispatcher.stats().inFlight, maxConcurrency);
  assert.equal(dispatcher.stats().queueSize, total - maxConcurrency);

  await waitUntil(() => completed.length === total, 'all 120 items should complete');
  assert.equal(peakActive, maxConcurrency);
  assert.deepEqual(
    startedOrder,
    Array.from({ length: total }, (_, i) => i),
  );
  assert.deepEqual(dispatcher.stats(), {
    inFlight: 0,
    queueSize: 0,
    droppedTotal: 0,
    closedDropped: 0,
    closed: false,
  });
});

test('synchronous throws and async rejections invoke onError without stalling subsequent tasks', async () => {
  const errors: Array<{ id: number; message: string }> = [];
  const succeeded: number[] = [];

  const dispatcher = createBoundedEventDispatcher<number>({
    maxConcurrency: 2,
    maxQueue: 16,
    handler: (id) => {
      if (id === 1) throw new Error('sync boom');
      if (id === 2) {
        return delay(5).then(() => {
          throw new Error('async boom');
        });
      }
      return delay(5).then(() => {
        succeeded.push(id);
      });
    },
    onError: (err, id) => {
      errors.push({ id, message: err instanceof Error ? err.message : String(err) });
    },
  });

  for (let i = 0; i < 6; i += 1) {
    dispatcher.enqueue(i);
  }

  await waitUntil(() => succeeded.length === 4 && errors.length === 2, 'all tasks should settle');
  assert.deepEqual(
    succeeded.sort((a, b) => a - b),
    [0, 3, 4, 5],
  );
  assert.deepEqual(
    errors.sort((a, b) => a.id - b.id),
    [
      { id: 1, message: 'sync boom' },
      { id: 2, message: 'async boom' },
    ],
  );
  assert.equal(dispatcher.stats().inFlight, 0);
  assert.equal(dispatcher.stats().queueSize, 0);
});

test('4096 consecutive queued synchronous throws drain iteratively without stack overflow', async () => {
  const gate = deferred();
  const errorIds: number[] = [];
  const dispatcher = createBoundedEventDispatcher<number>({
    maxConcurrency: 1,
    maxQueue: 4096,
    handler: (id) => {
      if (id === 0) return gate.promise;
      throw new Error(`sync-fail-${id}`);
    },
    onError: (_err, id) => {
      errorIds.push(id);
    },
  });

  dispatcher.enqueue(0);
  for (let i = 1; i <= 4096; i += 1) {
    assert.equal(dispatcher.enqueue(i), true);
  }
  assert.equal(dispatcher.stats().queueSize, 4096);

  gate.resolve();
  await waitUntil(() => errorIds.length === 4096, 'all 4096 sync throws should drain cleanly');
  assert.equal(errorIds[0], 1);
  assert.equal(errorIds[4095], 4096);
  assert.equal(dispatcher.stats().inFlight, 0);
  assert.equal(dispatcher.stats().queueSize, 0);
});

test('queue overflow rate-limits notifications and flushes trailing burst totals accurately', async () => {
  const gate = deferred();
  const overflows: Array<{ info: BoundedEventOverflowInfo; droppedItem: number }> = [];

  const dispatcher = createBoundedEventDispatcher<number>({
    maxConcurrency: 1,
    maxQueue: 2048,
    overflowLogIntervalMs: 40,
    handler: async (id) => {
      if (id === 0) await gate.promise;
    },
    onOverflow: (info, droppedItem) => {
      overflows.push({ info, droppedItem });
    },
  });

  // 1 in-flight + 2048 queued + 951 overflow drops = 3000 enqueued in one burst.
  const totalEnqueued = 3000;
  const expectedDrops = totalEnqueued - 1 - 2048;
  for (let i = 0; i < totalEnqueued; i += 1) {
    dispatcher.enqueue(i);
  }

  // Only the first overflow fired synchronously; the remaining drops wait for the trailing flush.
  assert.equal(overflows.length, 1);
  assert.equal(overflows[0].info.droppedSinceLastReport, 1);
  assert.equal(overflows[0].info.totalDropped, 1);

  await waitUntil(() => overflows.length === 2, 'trailing flush timer must emit remaining drops');
  assert.equal(overflows[1].info.droppedSinceLastReport, expectedDrops - 1);
  assert.equal(overflows[1].info.totalDropped, expectedDrops);
  assert.equal(
    overflows.reduce((sum, entry) => sum + entry.info.droppedSinceLastReport, 0),
    expectedDrops,
  );
  assert.equal(dispatcher.stats().droppedTotal, expectedDrops);

  // Verify close() immediately flushes pending rate-limited drops and reports droppedOnClose.
  const closeOverflows: BoundedEventOverflowInfo[] = [];
  const closeDispatcher = createBoundedEventDispatcher<number>({
    maxConcurrency: 1,
    maxQueue: 2,
    overflowLogIntervalMs: 60_000,
    handler: async () => {
      await gate.promise;
    },
    onOverflow: (info) => {
      closeOverflows.push(info);
    },
  });
  for (let i = 0; i < 8; i += 1) {
    closeDispatcher.enqueue(i);
  }
  assert.equal(closeOverflows.length, 1);
  assert.equal(closeOverflows[0].droppedSinceLastReport, 1);

  const closeResult = closeDispatcher.close();
  assert.deepEqual(closeResult, { droppedOnClose: 2 });
  assert.equal(closeDispatcher.stats().closedDropped, 2);
  assert.equal(closeOverflows.length, 2, 'close() must flush unreported rate-limited drops');
  assert.equal(closeOverflows[1].droppedSinceLastReport, 4);
  assert.equal(closeOverflows[1].totalDropped, 5);

  gate.resolve();
  dispatcher.close();
});

test('observer callback errors are logged via console.error without stalling dispatch', async (t) => {
  const logged: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => {
    logged.push(args);
  });

  const gate = deferred();
  const completed: number[] = [];
  const dispatcher = createBoundedEventDispatcher<number>({
    maxConcurrency: 1,
    maxQueue: 1,
    overflowLogIntervalMs: 0,
    handler: async (id) => {
      if (id === 0) {
        await gate.promise;
        return;
      }
      if (id === 2) throw new Error('handler failure');
      completed.push(id);
    },
    onOverflow: () => {
      throw new Error('overflow logger failure');
    },
    onError: () => {
      throw new Error('error logger failure');
    },
  });

  dispatcher.enqueue(0);
  dispatcher.enqueue(1); // queued
  dispatcher.enqueue(2); // evicts 1 -> onOverflow throws -> logged to console.error
  gate.resolve();
  await waitUntil(() => dispatcher.stats().inFlight === 0, 'queue drains after onError throws');
  dispatcher.enqueue(3);
  await waitUntil(
    () => completed.includes(3),
    'subsequent tasks still execute after observer error',
  );

  assert.equal(logged.length, 2);
  assert.match(String(logged[0][0]), /onOverflow/);
  assert.match(String(logged[1][0]), /onError/);
});

test('close() drops queued unstarted work, reports closedDropped, and rejects new enqueues', async () => {
  const gate = deferred();
  const started: number[] = [];

  const dispatcher = createBoundedEventDispatcher<number>({
    maxConcurrency: 2,
    maxQueue: 16,
    handler: async (id) => {
      started.push(id);
      await gate.promise;
    },
  });

  for (let i = 0; i < 10; i += 1) {
    assert.equal(dispatcher.enqueue(i), true);
  }
  assert.equal(dispatcher.stats().inFlight, 2);
  assert.equal(dispatcher.stats().queueSize, 8);

  const closed = dispatcher.close();
  assert.deepEqual(closed, { droppedOnClose: 8 });
  assert.equal(dispatcher.stats().closed, true);
  assert.equal(dispatcher.stats().closedDropped, 8);
  assert.equal(dispatcher.stats().queueSize, 0);
  assert.equal(dispatcher.enqueue(99), false);
  assert.deepEqual(dispatcher.close(), { droppedOnClose: 0 });

  gate.resolve();
  await waitUntil(() => dispatcher.stats().inFlight === 0, 'in-flight tasks should finish');
  await delay(20);
  assert.deepEqual(started, [0, 1]);
});

test('buildServer snapshots ownerId at enqueue across device revoke/rebind and skips DB lookups when event.ownerId is present', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-hub-dispatcher-rebind-'));
  const journal = new SendJournal(dir);
  const events = new EventStore(dir);
  const devices = new DevicesStore(dir, 'Hub');
  const hub = new DeviceHub(devices);
  const deviceId = randomUUID();
  devices.enroll(deviceId, 'DevBox', 'secret-cred-alice', 'owner-alice');

  let activeHandlers = 0;
  let peakHandlers = 0;
  let ownerLookups = 0;
  const received: Array<{ messageId?: string; ownerId?: string; deviceId?: string }> = [];
  const holdGate = deferred();
  let holdHandlers = true;

  const origGet = hub.store.get.bind(hub.store);
  hub.store.get = (async (id: string) => {
    ownerLookups += 1;
    return origGet(id);
  }) as typeof hub.store.get;

  const app = buildServer({
    service: new PierService([], () => true),
    journal,
    events,
    hub,
    onEvent: async (event, metadata) => {
      activeHandlers += 1;
      peakHandlers = Math.max(peakHandlers, activeHandlers);
      try {
        if (holdHandlers) {
          await holdGate.promise;
        } else {
          await delay(2);
        }
        received.push({
          messageId: 'messageId' in event ? event.messageId : event.type,
          ownerId: metadata.ownerId,
          deviceId: metadata.deviceId,
        });
      } finally {
        activeHandlers -= 1;
      }
    },
  });

  let serverClosed = false;
  t.after(async () => {
    holdGate.resolve();
    if (!serverClosed) {
      await app.close();
      serverClosed = true;
    }
    events.close();
    devices.close();
    await rm(dir, { recursive: true, force: true });
  });

  const localSessionId = 'codex.0123456789abcdef01234567.s1';
  const sessionId = `device.${deviceId}.${localSessionId}`;
  const aliceCount = DEFAULT_HUB_EVENT_MAX_CONCURRENCY + 6;
  const aliceRows: Array<{ cwd: string; event: PierEvent }> = Array.from(
    { length: aliceCount },
    (_, i) => ({
      cwd: '/workspace/alice',
      event: {
        cursor: i + 1,
        sessionId: localSessionId,
        agent: 'codex',
        observedAt: '2026-12-21T00:00:00.000Z',
        source: 'native',
        type: 'message.updated',
        messageId: `alice-${i + 1}`,
      },
    }),
  );

  // Fill all 8 worker slots and queue 6 more Alice events.
  events.appendDeviceEvents(deviceId, 'epoch-alice', aliceRows);
  await waitUntil(
    () => activeHandlers === DEFAULT_HUB_EVENT_MAX_CONCURRENCY,
    '8 Alice handlers should occupy all worker slots',
  );

  // While Alice's 6 queued events wait in the dispatcher, revoke and re-enroll the device to Bob!
  assert.equal(devices.revoke(deviceId), true);
  devices.enroll(deviceId, 'DevBox', 'secret-cred-bob', 'owner-bob');

  // Enqueue 2 new events from Bob on the rebound device.
  events.appendDeviceEvents(deviceId, 'epoch-bob', [
    {
      cwd: '/workspace/bob',
      event: {
        cursor: 1,
        sessionId: localSessionId,
        agent: 'codex',
        observedAt: '2026-12-21T00:01:00.000Z',
        source: 'native',
        type: 'message.updated',
        messageId: 'bob-1',
      },
    },
    {
      cwd: '/workspace/bob',
      event: {
        cursor: 2,
        sessionId: localSessionId,
        agent: 'codex',
        observedAt: '2026-12-21T00:01:01.000Z',
        source: 'native',
        type: 'message.updated',
        messageId: 'bob-2',
      },
    },
  ]);

  // Release the 8 blocked workers and let all queued events drain.
  holdHandlers = false;
  holdGate.resolve();
  await waitUntil(
    () => received.length === aliceCount + 2,
    'all Alice and Bob events should drain',
  );

  assert.ok(
    peakHandlers <= DEFAULT_HUB_EVENT_MAX_CONCURRENCY,
    `peak concurrent onEvent (${peakHandlers}) exceeded ${DEFAULT_HUB_EVENT_MAX_CONCURRENCY}`,
  );
  const aliceReceived = received.filter((r) => r.messageId?.startsWith('alice-'));
  const bobReceived = received.filter((r) => r.messageId?.startsWith('bob-'));
  assert.equal(aliceReceived.length, aliceCount);
  assert.equal(bobReceived.length, 2);
  assert.ok(
    aliceReceived.every((r) => r.ownerId === 'owner-alice' && r.deviceId === deviceId),
    'queued Alice events must keep owner-alice even after device rebind to Bob',
  );
  assert.ok(
    bobReceived.every((r) => r.ownerId === 'owner-bob' && r.deviceId === deviceId),
    'new events after rebind must resolve owner-bob',
  );

  assert.equal(
    ownerLookups,
    0,
    'warm device events must capture ownerId synchronously with 0 hub.store.get calls',
  );
  // Events that already carry event.ownerId must skip hub.store.get completely.
  const lookupsBeforePlugin = ownerLookups;
  received.length = 0;
  for (let i = 0; i < 5; i += 1) {
    events.publishPluginEvent('test-plugin', {
      type: 'explicit.owner',
      sessionId,
      ownerId: 'owner-explicit',
    });
  }
  await waitUntil(
    () => received.length === 5,
    'plugin events with explicit ownerId should deliver',
  );
  assert.equal(ownerLookups, lookupsBeforePlugin, 'explicit event.ownerId must trigger 0 DB reads');
  assert.ok(
    received.every((r) => r.ownerId === 'owner-explicit' && r.deviceId === deviceId),
    'explicit ownerId and parsed deviceId must be preserved',
  );

  await app.close();
  serverClosed = true;
});

test('buildServer never invokes onEvent after app.close() returns even when async cold owner lookup settles later', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-hub-dispatcher-close-race-'));
  const journal = new SendJournal(dir);
  const events = new EventStore(dir);
  const devices = new DevicesStore(dir, 'Hub');
  // Enroll through a second store handle so `devices` has no local ownerCache entry (simulating
  // a cold multi-replica device that forces an async bounded-worker DB lookup).
  const peerDevices = new DevicesStore(dir, 'Hub');
  const hub = new DeviceHub(devices);
  const deviceId = randomUUID();
  peerDevices.enroll(deviceId, 'DevBox', 'secret-cred', 'owner-alice');

  const lookupGate = deferred();
  const origGet = hub.store.get.bind(hub.store);
  let lookupStarted = false;
  hub.store.get = (async (id: string) => {
    lookupStarted = true;
    const record = await origGet(id);
    await lookupGate.promise;
    return record;
  }) as typeof hub.store.get;

  let onEventCalls = 0;
  const app = buildServer({
    service: new PierService([], () => true),
    journal,
    events,
    hub,
    onEvent: async () => {
      onEventCalls += 1;
    },
  });

  let serverClosed = false;
  t.after(async () => {
    lookupGate.resolve();
    if (!serverClosed) {
      await app.close();
      serverClosed = true;
    }
    events.close();
    peerDevices.close();
    devices.close();
    await rm(dir, { recursive: true, force: true });
  });

  const localSessionId = 'codex.0123456789abcdef01234567.s1';
  events.appendDeviceEvents(deviceId, 'epoch-close', [
    {
      cwd: '/workspace/demo',
      event: {
        cursor: 1,
        sessionId: localSessionId,
        agent: 'codex',
        observedAt: '2026-12-21T00:00:00.000Z',
        source: 'native',
        type: 'message.updated',
        messageId: 'm-1',
      },
    },
  ]);
  await waitUntil(() => lookupStarted, 'cold lookup should start inside worker');

  // Close the server while the worker is still suspended awaiting async owner lookup.
  await app.close();
  serverClosed = true;

  // Now let the async owner lookup resolve; onEvent must NEVER be invoked post-close.
  lookupGate.resolve();
  await delay(40);
  assert.equal(onEventCalls, 0, 'onEvent must not be called after app.close() has returned');
});
