import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PGlite } from '@electric-sql/pglite';
import type { PierEvent } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import {
  bindHubEventListener,
  DEFAULT_HUB_EVENT_MAX_CONCURRENCY,
  DEFAULT_HUB_EVENT_MAX_QUEUE,
} from '../apps/daemon/src/hub-event-dispatcher.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createPostgresHubStorage } from '../apps/daemon/src/storage/postgres.ts';
import type { SqlExecutor } from '../apps/daemon/src/storage/types.ts';
import { createPierHub } from '../packages/hub/src/index.ts';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function waitUntil(
  predicate: () => boolean,
  message: string,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await delay(10);
  }
  assert.ok(predicate(), message);
}

test('PGlite async storage preserves owner-alice on queued events across revoke/rebind to Bob with 0 DB lookups', async (t) => {
  const db = new PGlite();
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-pglite-owner-rebind-'));
  const executor: SqlExecutor = {
    query: <Row extends Record<string, unknown>>(sql: string, params?: readonly unknown[]) =>
      db.query<Row>(sql, params?.slice()),
  };
  const storage = createPostgresHubStorage({
    name: 'pglite-rebind-hub',
    stateDir,
    schema: 'owner_rebind_test',
    executor,
  });
  await storage.init();

  const hub = new DeviceHub(storage.devices);
  const deviceId = randomUUID();
  await storage.devices.enroll(deviceId, 'PGliteBox', 'cred-alice', 'owner-alice');

  let storeGetCalls = 0;
  const origGet = hub.store.get.bind(hub.store);
  hub.store.get = (async (id: string) => {
    storeGetCalls += 1;
    return origGet(id);
  }) as typeof hub.store.get;

  const holdGate = deferred();
  let hold = true;
  let active = 0;
  const received: Array<{ messageId?: string; ownerId?: string; deviceId?: string }> = [];

  const app = buildServer({
    service: new PierService([], () => true),
    journal: storage.journal,
    storage,
    hub,
    onEvent: async (event, metadata) => {
      active += 1;
      try {
        if (hold) await holdGate.promise;
        received.push({
          messageId: 'messageId' in event ? event.messageId : event.type,
          ownerId: metadata.ownerId,
          deviceId: metadata.deviceId,
        });
      } finally {
        active -= 1;
      }
    },
  });

  t.after(async () => {
    holdGate.resolve();
    await app.close();
    await storage.close();
    await db.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  const localSessionId = 'codex.0123456789abcdef01234567.pg1';
  const aliceCount = DEFAULT_HUB_EVENT_MAX_CONCURRENCY + 6;
  await storage.events.appendDeviceEvents(
    deviceId,
    'pg-epoch-alice',
    Array.from({ length: aliceCount }, (_, i) => ({
      cwd: '/workspace/alice',
      event: {
        cursor: i + 1,
        sessionId: localSessionId,
        agent: 'codex',
        observedAt: '2026-12-21T00:00:00.000Z',
        source: 'native',
        type: 'message.updated',
        messageId: `pg-alice-${i + 1}`,
      },
    })),
  );

  await waitUntil(
    () => active === DEFAULT_HUB_EVENT_MAX_CONCURRENCY,
    '8 workers should occupy slots before rebind',
  );

  // Immediately revoke Alice and re-enroll the same deviceId to Bob in PGlite.
  assert.equal(await storage.devices.revoke(deviceId), true);
  await storage.devices.enroll(deviceId, 'PGliteBox', 'cred-bob', 'owner-bob');

  await storage.events.appendDeviceEvents(deviceId, 'pg-epoch-bob', [
    {
      cwd: '/workspace/bob',
      event: {
        cursor: 1,
        sessionId: localSessionId,
        agent: 'codex',
        observedAt: '2026-12-21T00:01:00.000Z',
        source: 'native',
        type: 'message.updated',
        messageId: 'pg-bob-1',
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
        messageId: 'pg-bob-2',
      },
    },
  ]);

  hold = false;
  holdGate.resolve();
  await waitUntil(
    () => received.length === aliceCount + 2,
    'all Alice and Bob PGlite events should drain',
  );

  const aliceEvents = received.filter((r) => r.messageId?.startsWith('pg-alice-'));
  const bobEvents = received.filter((r) => r.messageId?.startsWith('pg-bob-'));
  assert.equal(aliceEvents.length, aliceCount);
  assert.equal(bobEvents.length, 2);
  assert.ok(
    aliceEvents.every((r) => r.ownerId === 'owner-alice' && r.deviceId === deviceId),
    'queued PGlite Alice events must never be misattributed to Bob',
  );
  assert.ok(
    bobEvents.every((r) => r.ownerId === 'owner-bob' && r.deviceId === deviceId),
    'rebound PGlite Bob events must resolve owner-bob',
  );
  assert.equal(storeGetCalls, 0, 'PGlite ownerCache must resolve ownerId with 0 DB lookups');

  // Producer-stamped ownerId on appendDeviceEvents / deviceCatalog / removeDevice survives replay.
  const stampedSession = {
    id: localSessionId,
    nativeId: 'pg1',
    agent: 'codex' as const,
    title: 'Stamped',
    cwd: '/workspace/bob',
    updatedAt: '2026-12-21T00:02:00.000Z',
    activity: { state: 'idle' as const },
  };
  const beforeStamped = (await storage.events.bounds()).last;
  await storage.events.deviceCatalog(deviceId, [], [stampedSession], {
    force: true,
    ownerId: 'owner-bob',
  });
  const catalogStampedRows = await storage.events.page(beforeStamped);
  assert.equal(catalogStampedRows.length, 1);
  assert.equal(catalogStampedRows[0].event.type, 'session.discovered');
  assert.equal(catalogStampedRows[0].event.ownerId, 'owner-bob');

  const beforeAppendStamped = (await storage.events.bounds()).last;
  await storage.events.appendDeviceEvents(
    deviceId,
    'pg-epoch-stamped',
    [
      {
        cwd: '/workspace/bob',
        event: {
          cursor: 1,
          sessionId: localSessionId,
          agent: 'codex',
          observedAt: '2026-12-21T00:02:01.000Z',
          source: 'native',
          type: 'message.updated',
          messageId: 'pg-stamped-1',
          // Even if an untrusted node tries to spoof ownerId, authoritative producer ownerId wins.
          ownerId: 'owner-spoofed',
        },
      },
    ],
    'owner-bob',
  );
  const appendedStampedRows = await storage.events.page(beforeAppendStamped);
  assert.equal(appendedStampedRows.length, 1);
  assert.equal(appendedStampedRows[0].event.ownerId, 'owner-bob');

  const beforeRemove = (await storage.events.bounds()).last;
  await storage.events.removeDevice(deviceId, [stampedSession], 'owner-bob');
  const removedRows = await storage.events.page(beforeRemove);
  assert.equal(removedRows.length, 1);
  assert.equal(removedRows[0].event.type, 'session.removed');
  assert.equal(removedRows[0].event.ownerId, 'owner-bob');
});

test('10,000-event burst triggers zero pre-queue DB lookups (both warm and cold unknown devices)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-burst-10k-'));
  const devices = new DevicesStore(dir, 'Hub');
  const peerDevices = new DevicesStore(dir, 'Hub');
  const hub = new DeviceHub(devices);
  const warmDeviceId = randomUUID();
  const coldDeviceId = randomUUID();
  devices.enroll(warmDeviceId, 'WarmBox', 'cred-w', 'owner-warm');
  // Enroll cold device via peer handle so `devices` has no local ownerCache entry.
  peerDevices.enroll(coldDeviceId, 'ColdBox', 'cred-c', 'owner-cold');

  let activeLookups = 0;
  let peakLookups = 0;
  let totalLookups = 0;
  const origGet = hub.store.get.bind(hub.store);
  hub.store.get = (async (id: string) => {
    activeLookups += 1;
    totalLookups += 1;
    peakLookups = Math.max(peakLookups, activeLookups);
    await delay(10);
    try {
      return await origGet(id);
    } finally {
      activeLookups -= 1;
    }
  }) as typeof hub.store.get;

  let listener: ((row: { cwd: string; event: PierEvent }) => void) | undefined;
  const holdGate = deferred();
  let handledCount = 0;
  const stop = bindHubEventListener({
    events: {
      subscribe(fn) {
        listener = fn;
        return () => {
          listener = undefined;
        };
      },
    },
    hub,
    onEvent: async () => {
      await holdGate.promise;
      handledCount += 1;
    },
    log: { warn() {}, debug() {} },
  });

  t.after(async () => {
    holdGate.resolve();
    stop();
    peerDevices.close();
    devices.close();
    await rm(dir, { recursive: true, force: true });
  });

  const burstCount = 10_000;
  // 1. Warm device: 10,000 events -> 0 DB lookups even while 5,896 events overflow the queue.
  for (let i = 0; i < burstCount; i += 1) {
    listener?.({
      cwd: '/workspace/warm',
      event: {
        cursor: i + 1,
        sessionId: `device.${warmDeviceId}.codex.0123456789abcdef01234567.s1`,
        agent: 'codex',
        observedAt: '2026-12-21T00:00:00.000Z',
        source: 'native',
        type: 'message.updated',
        messageId: `w-${i}`,
      },
    });
  }
  assert.equal(totalLookups, 0, 'warm 10k burst must issue 0 DB queries');

  // 2. Cold unknown device: 10,000 events -> single-flight coalesced to 1 lookup (bounded by maxConcurrency
  // across distinct cold devices), capturing the pre-rebind owner immediately instead of after queue wait.
  const coldStartLookups = totalLookups;
  for (let i = 0; i < burstCount; i += 1) {
    listener?.({
      cwd: '/workspace/cold',
      event: {
        cursor: burstCount + i + 1,
        sessionId: `device.${coldDeviceId}.codex.0123456789abcdef01234567.s2`,
        agent: 'codex',
        observedAt: '2026-12-21T00:00:00.000Z',
        source: 'native',
        type: 'message.updated',
        messageId: `c-${i}`,
      },
    });
  }
  assert.equal(
    totalLookups - coldStartLookups,
    1,
    '10,000 cold events for one device must coalesce into a single bounded lookup (never 10,000)',
  );

  holdGate.resolve();
  await waitUntil(
    () => handledCount === DEFAULT_HUB_EVENT_MAX_CONCURRENCY + DEFAULT_HUB_EVENT_MAX_QUEUE,
    'all surviving queued events should finish',
  );
  assert.ok(
    peakLookups <= DEFAULT_HUB_EVENT_MAX_CONCURRENCY,
    `peak concurrent DB lookups (${peakLookups}) must stay <= ${DEFAULT_HUB_EVENT_MAX_CONCURRENCY}`,
  );
  assert.ok(
    totalLookups <= 1,
    `single-flight cold lookup should issue at most 1 DB query (saw ${totalLookups})`,
  );
});

test('same-session burst preserves strict FIFO [1, 2, 3, 4] start order for both warm and cold paths', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-fifo-order-'));
  const devices = new DevicesStore(dir, 'Hub');
  const peerDevices = new DevicesStore(dir, 'Hub');
  const hub = new DeviceHub(devices);
  const warmDeviceId = randomUUID();
  const coldDeviceId = randomUUID();
  devices.enroll(warmDeviceId, 'WarmBox', 'cred-w', 'owner-warm');
  peerDevices.enroll(coldDeviceId, 'ColdBox', 'cred-c', 'owner-cold');

  let lookupSeq = 0;
  const origGet = hub.store.get.bind(hub.store);
  hub.store.get = (async (id: string) => {
    const seq = ++lookupSeq;
    // Intentionally delay earlier calls longer if multiple lookups ever ran concurrently.
    await delay(seq === 1 ? 30 : 1);
    return origGet(id);
  }) as typeof hub.store.get;

  let listener: ((row: { cwd: string; event: PierEvent }) => void) | undefined;
  const started: string[] = [];
  const stop = bindHubEventListener({
    events: {
      subscribe(fn) {
        listener = fn;
        return () => {
          listener = undefined;
        };
      },
    },
    hub,
    onEvent: async (event) => {
      started.push('messageId' in event && event.messageId ? event.messageId : event.type);
      await delay(5);
    },
    log: { warn() {}, debug() {} },
  });

  t.after(async () => {
    stop();
    peerDevices.close();
    devices.close();
    await rm(dir, { recursive: true, force: true });
  });

  // Warm synchronous snapshot path: [1, 2, 3, 4] must start in exact FIFO order.
  for (const n of [1, 2, 3, 4]) {
    listener?.({
      cwd: '/workspace/warm',
      event: {
        cursor: n,
        sessionId: `device.${warmDeviceId}.codex.0123456789abcdef01234567.s1`,
        agent: 'codex',
        observedAt: '2026-12-21T00:00:00.000Z',
        source: 'native',
        type: 'message.updated',
        messageId: `warm-${n}`,
      },
    });
  }
  assert.deepEqual(started, ['warm-1', 'warm-2', 'warm-3', 'warm-4']);

  // Cold single-flight lookup path: [1, 2] must also start in strict FIFO order.
  started.length = 0;
  for (const n of [1, 2]) {
    listener?.({
      cwd: '/workspace/cold',
      event: {
        cursor: 10 + n,
        sessionId: `device.${coldDeviceId}.codex.0123456789abcdef01234567.s2`,
        agent: 'codex',
        observedAt: '2026-12-21T00:00:00.000Z',
        source: 'native',
        type: 'message.updated',
        messageId: `cold-${n}`,
      },
    });
  }
  await waitUntil(() => started.length === 2, 'cold FIFO events should both start');
  assert.deepEqual(started, ['cold-1', 'cold-2']);
});

test('createPierHub.close() prevents subsequent multi-listener callbacks from starting after close() returns', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-hub-multi-close-'));
  const firstEntered = deferred();
  const firstRelease = deferred();
  const calls: string[] = [];

  const hub = await createPierHub({
    stateDir,
    onEvent: async () => {
      calls.push('listener-1');
      firstEntered.resolve();
      await firstRelease.promise;
    },
  });
  hub.onEvent(async () => {
    calls.push('listener-2');
  });
  hub.onEvent(async () => {
    calls.push('listener-3');
  });

  t.after(async () => {
    firstRelease.resolve();
    await hub.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  await hub.events.publishPluginEvent('test-plugin', { type: 'multi.close' });
  await firstEntered.promise;

  // Close the Hub while listener-1 is still awaiting.
  const closePromise = hub.close();
  // Registering a new listener after close() begins must be ignored.
  hub.onEvent(async () => {
    calls.push('listener-post-close');
  });
  await closePromise;

  // Release listener-1 now that hub.close() has returned; listener-2 and listener-3 must NEVER start.
  firstRelease.resolve();
  await delay(40);
  assert.deepEqual(calls, ['listener-1']);
});

test('SQLite writeStream rejects invisible sessions before writing live_messages or advancing live_versions', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-sqlite-stream-vis-'));
  const events = new EventStore(dir);
  const journal = new SendJournal(dir);
  t.after(async () => {
    events.close();
    journal.close();
    await rm(dir, { recursive: true, force: true });
  });

  const hidden = { id: 'codex.hidden', agent: 'codex' as const, cwd: '/forbidden/dir' };
  events.configureSessionPublicationPolicy((_id, cwd) => cwd.startsWith('/allowed/'));
  const before = events.bounds().last;
  events.stream(hidden, 'req-1', { type: 'start', messageId: 'm1', text: 'secret' });
  assert.equal(
    events.applyBrokerStream('broker-1', 1, hidden, 'req-2', {
      type: 'start',
      messageId: 'm2',
      text: 'secret-2',
    }),
    false,
  );
  const live = events.readLive(hidden.id);
  assert.equal(live.version.sequence, 0);
  assert.deepEqual(live.messages, []);
  assert.deepEqual(events.page(before), []);
});
