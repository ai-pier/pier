import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Detail } from '@ai-pier/core';
import { EventStore } from '../src/event-store.ts';
import { SendJournal } from '../src/journal.ts';
import { ProviderStore } from '../src/provider-store.ts';
import { RuntimeBrokerClient } from '../src/runtime-broker-client.ts';
import {
  BrokerPeer,
  type BrokerAttachment,
  type BrokerBinding,
  type BrokerEventEnvelope,
  type BrokerMessage,
} from '../src/runtime-broker-protocol.ts';
import { asEventStorage, asJournalStorage } from '../src/storage/sqlite.ts';

const SESSION = {
  id: 'agy.local.stream-race-session',
  agent: 'agy',
  cwd: '/workspace/demo',
} as const;

function makeBinding(): BrokerBinding {
  return {
    source: '/local-agy',
    label: 'Agy',
    adapter: { agent: 'agy' },
    methods: ['list', 'lookup', 'read', 'send'],
    mcpSources: [],
  };
}

function makeSettledDetail(sourceMessageId: string): Detail {
  const settledAt = new Date(Date.now() + 60_000).toISOString();
  return {
    session: {
      id: SESSION.id,
      nativeId: 'stream-race-session',
      agent: SESSION.agent,
      title: 'Stream Race',
      cwd: SESSION.cwd,
      updatedAt: settledAt,
      activity: { state: 'idle' },
    },
    access: { mode: 'reply' },
    acceptsImages: false,
    messages: [
      {
        id: 'turn-1/step-1',
        turnId: 'turn-1',
        sourceMessageId,
        role: 'assistant',
        text: 'settled on disk before late complete frame',
        at: settledAt,
      },
    ],
  };
}

async function startHarnessBroker(
  onMessage: (message: BrokerMessage) => Promise<unknown>,
): Promise<{
  server: Server;
  port: number;
  peers: BrokerPeer[];
  close(): Promise<void>;
}> {
  const peers: BrokerPeer[] = [];
  const server = createServer((socket) => {
    peers.push(new BrokerPeer(socket, onMessage));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    server,
    port: address.port,
    peers,
    async close() {
      for (const peer of peers) peer.disconnect();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 4_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(15);
  }
  assert.ok(await predicate(), label);
}

test('live broker StreamOrderError advances cursor and ACK without freezing subsequent native terminal events', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-broker-stream-order-live-'));
  const events = new EventStore(dir);
  const journal = new SendJournal(dir);
  const providers = new ProviderStore(dir);
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => warnings.push(args.join(' ')));
  t.after(async () => {
    await providers.close?.();
    events.close();
    journal.close();
    await rm(dir, { recursive: true, force: true });
  });

  // Seed catalog so queued native transitions are publishable.
  events.catalog(
    {
      sessions: [makeSettledDetail('turn-1:s1').session],
      issues: [],
    },
    () => true,
    ['agy'],
    { mode: 'reconcile', request: 1 },
  );

  const epoch = randomUUID();
  const ackedSeqs: number[] = [];
  const broker = await startHarnessBroker(async (message) => {
    if (message.method === 'broker.attach') {
      const snapshot: BrokerAttachment = {
        epoch,
        brokerVersion: '0.16.58',
        reloadRecommended: false,
        pendingUpgrade: false,
        bindings: [makeBinding()],
        bindingMutations: [],
        activeOperations: [],
        settledOperations: [],
        replayEvents: [],
      };
      return snapshot;
    }
    if (message.method === 'broker.ack') {
      if (typeof message.seq === 'number') ackedSeqs.push(message.seq);
      return { ok: true };
    }
    return { ok: true };
  });
  t.after(() => broker.close());

  const socket = connect(broker.port, '127.0.0.1');
  await once(socket, 'connect');
  const client = new RuntimeBrokerClient(socket, {
    stateDir: dir,
    journal: asJournalStorage(journal),
    events: asEventStorage(events),
    providers,
    servers: () => ({}),
    hostVersion: '0.16.58',
  });
  t.after(() => client.detachForShutdown());

  assert.equal(await client.attach(false), true);
  ackedSeqs.length = 0;
  const serverPeer = broker.peers[0];
  assert.ok(serverPeer);

  const requestId = randomUUID();
  // 1. Broker emits stream start -> opens live_messages row.
  serverPeer.send({
    method: 'broker.event',
    event: {
      epoch,
      seq: 1,
      durableSeq: 1,
      type: 'stream_update',
      session: SESSION,
      request: requestId,
      update: { type: 'start', messageId: 'step-1', text: 'partial' },
    },
  });
  await waitUntil(() => events.brokerCursor(epoch) === 1, 'seq 1 start persisted');

  // 2. Transcript settles on disk and overlay() retires live_messages into stream_ends='completed'
  // BEFORE the broker's late stream_update:complete arrives.
  events.overlay(makeSettledDetail('turn-1:s1'));
  assert.equal(events.readLive(SESSION.id).messages.length, 0);

  // 3. Broker delivers late stream_update:complete -> triggers StreamOrderError internally.
  serverPeer.send({
    method: 'broker.event',
    event: {
      epoch,
      seq: 2,
      durableSeq: 2,
      type: 'stream_update',
      session: SESSION,
      request: requestId,
      update: { type: 'complete', messageId: 'step-1', sourceMessageId: 'turn-1:s1' },
    },
  });

  // 4. Subsequent durable native terminal event MUST continue flowing and persist!
  serverPeer.send({
    method: 'broker.event',
    event: {
      epoch,
      seq: 3,
      durableSeq: 3,
      type: 'native_change',
      agent: SESSION.agent,
      sessionId: SESSION.id,
      change: {
        nativeId: 'stream-race-session',
        scope: 'messages',
        changedTurn: 'turn-2',
        transition: { type: 'turn.completed', turnId: 'turn-2' },
      },
    },
  });

  await waitUntil(
    () => events.brokerCursor(epoch) === 3,
    'cursor must advance past StreamOrderError to seq 3',
  );
  await waitUntil(() => ackedSeqs.includes(3), 'cumulative broker.ack must reach seq 3');

  assert.ok(
    warnings.some((line) => line.includes('pier.broker.stream_order_rejected')),
    'must emit structured pier.broker.stream_order_rejected diagnostic',
  );
  events.publishNative();
  const replayed = events.replay(0).rows;
  assert.ok(
    replayed.some(
      (row) =>
        row.event.type === 'turn.completed' &&
        row.event.source === 'native' &&
        row.event.turnId === 'turn-2',
    ),
    'subsequent turn.completed:native event must be published cleanly',
  );
});

test('reconnect replay drains poison-pill StreamOrderError at head of backlog and restores native events', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-broker-stream-order-replay-'));
  const events = new EventStore(dir);
  const journal = new SendJournal(dir);
  const providers = new ProviderStore(dir);
  t.mock.method(console, 'warn', () => {});
  t.after(async () => {
    await providers.close?.();
    events.close();
    journal.close();
    await rm(dir, { recursive: true, force: true });
  });

  events.catalog(
    {
      sessions: [makeSettledDetail('turn-15:s1').session],
      issues: [],
    },
    () => true,
    ['agy'],
    { mode: 'reconcile', request: 1 },
  );

  const epoch = randomUUID();
  const oldRequest = randomUUID();
  const nextRequest = randomUUID();

  // Pre-seed cursor at 4051 and an already-retired stream slot (matching live production state).
  events.applyBrokerStream(epoch, 4051, SESSION, oldRequest, {
    type: 'start',
    messageId: 'step-137-1',
    text: 'done',
  });
  events.overlay(makeSettledDetail('turn-15:s1'));
  assert.equal(events.brokerCursor(epoch), 4051);

  const backlog: BrokerEventEnvelope[] = [
    {
      epoch,
      seq: 4052,
      durableSeq: 1756,
      type: 'stream_update',
      session: SESSION,
      request: oldRequest,
      update: { type: 'complete', messageId: 'step-137-1', sourceMessageId: 'turn-15:s1' },
    },
    {
      epoch,
      seq: 4053,
      durableSeq: 1757,
      type: 'native_change',
      agent: SESSION.agent,
      sessionId: SESSION.id,
      change: {
        nativeId: 'stream-race-session',
        scope: 'messages',
        changedTurn: 'turn-16',
        transition: { type: 'turn.completed', turnId: 'turn-16' },
      },
    },
    {
      epoch,
      seq: 4054,
      durableSeq: 1758,
      type: 'stream_update',
      session: SESSION,
      request: nextRequest,
      update: { type: 'start', messageId: 'step-140-1', text: 'fresh live stream' },
    },
  ];

  let attachAckSeq = 0;
  const broker = await startHarnessBroker(async (message) => {
    if (message.method === 'broker.attach') {
      const snapshot: BrokerAttachment = {
        epoch,
        brokerVersion: '0.16.58',
        reloadRecommended: false,
        pendingUpgrade: false,
        bindings: [makeBinding()],
        bindingMutations: [],
        activeOperations: [],
        settledOperations: [],
        replayEvents: backlog,
      };
      return snapshot;
    }
    if (message.method === 'broker.ack') {
      if (typeof message.seq === 'number') attachAckSeq = message.seq;
      return { ok: true };
    }
    return { ok: true };
  });
  t.after(() => broker.close());

  const socket = connect(broker.port, '127.0.0.1');
  await once(socket, 'connect');
  const client = new RuntimeBrokerClient(socket, {
    stateDir: dir,
    journal: asJournalStorage(journal),
    events: asEventStorage(events),
    providers,
    servers: () => ({}),
    hostVersion: '0.16.58',
  });
  t.after(() => client.detachForShutdown());

  assert.equal(await client.attach(false), true);
  assert.equal(attachAckSeq, 4054, 'attachAck must drain past seq 4052 through seq 4054');
  assert.equal(events.brokerCursor(epoch), 4054);

  events.publishNative();
  const replayed = events.replay(0).rows;
  assert.ok(
    replayed.some(
      (row) =>
        row.event.type === 'turn.completed' &&
        row.event.source === 'native' &&
        row.event.turnId === 'turn-16',
    ),
    'replayed turn.completed:native after poison-pill seq must persist',
  );
  const live = events.readLive(SESSION.id).messages;
  assert.equal(live.length, 1);
  assert.equal(live[0]?.text, 'fresh live stream');
});

test('genuine storage write failure on broker stream_update still freezes ACK fail-closed', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-broker-stream-storage-fault-'));
  const events = new EventStore(dir);
  const journal = new SendJournal(dir);
  const providers = new ProviderStore(dir);
  t.mock.method(console, 'error', () => {});
  t.after(async () => {
    await providers.close?.();
    events.close();
    journal.close();
    await rm(dir, { recursive: true, force: true });
  });

  // Inject a real SQLite trigger fault on live_messages inserts (NOT a StreamOrderError).
  const raw = new DatabaseSync(join(dir, 'events.sqlite'));
  raw.exec(
    `CREATE TRIGGER fail_live_insert BEFORE INSERT ON live_messages BEGIN SELECT RAISE(ABORT, 'injected_disk_fault'); END`,
  );
  raw.close();

  const epoch = randomUUID();
  const ackedSeqs: number[] = [];
  const broker = await startHarnessBroker(async (message) => {
    if (message.method === 'broker.attach') {
      const snapshot: BrokerAttachment = {
        epoch,
        brokerVersion: '0.16.58',
        reloadRecommended: false,
        pendingUpgrade: false,
        bindings: [makeBinding()],
        bindingMutations: [],
        activeOperations: [],
        settledOperations: [],
        replayEvents: [],
      };
      return snapshot;
    }
    if (message.method === 'broker.ack') {
      if (typeof message.seq === 'number') ackedSeqs.push(message.seq);
      return { ok: true };
    }
    return { ok: true };
  });
  t.after(() => broker.close());

  const socket = connect(broker.port, '127.0.0.1');
  await once(socket, 'connect');
  const client = new RuntimeBrokerClient(socket, {
    stateDir: dir,
    journal: asJournalStorage(journal),
    events: asEventStorage(events),
    providers,
    servers: () => ({}),
    hostVersion: '0.16.58',
  });
  t.after(() => client.detachForShutdown());

  assert.equal(await client.attach(false), true);
  ackedSeqs.length = 0;
  const serverPeer = broker.peers[0];
  assert.ok(serverPeer);

  serverPeer.send({
    method: 'broker.event',
    event: {
      epoch,
      seq: 10,
      durableSeq: 10,
      type: 'stream_update',
      session: SESSION,
      request: randomUUID(),
      update: { type: 'start', messageId: 'step-fail', text: 'must abort' },
    },
  });
  serverPeer.send({
    method: 'broker.event',
    event: {
      epoch,
      seq: 11,
      durableSeq: 11,
      type: 'native_change',
      agent: SESSION.agent,
      sessionId: SESSION.id,
      change: {
        nativeId: 'stream-race-session',
        scope: 'messages',
        changedTurn: 'turn-blocked',
        transition: { type: 'turn.completed', turnId: 'turn-blocked' },
      },
    },
  });

  await delay(150);
  assert.equal(events.brokerCursor(epoch), 0, 'real DB fault must NOT advance brokerCursor');
  assert.deepEqual(ackedSeqs, [], 'real DB fault must freeze broker.ack without skipping seq 10');
});
