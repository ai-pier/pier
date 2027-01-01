import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import {
  PierError,
  type Adapter,
  type Detail,
  type NativeSession,
  type Receipt,
} from '@ai-pier/core';
import {
  pluginProtocolVersion,
  type HumanSendLifecycleEvent,
  type PierPlugin,
  type PierPluginHost,
  type PluginOperationRecord,
} from '@ai-pier/core/plugin';
import { PierService } from '@ai-pier/core/service';
import { EventStore } from '../src/event-store.ts';
import { SendJournal } from '../src/journal.ts';
import { ProviderStore } from '../src/provider-store.ts';
import { RuntimeBrokerClient } from '../src/runtime-broker-client.ts';
import {
  BrokerDetachedError,
  BrokerPeer,
  BrokerPreDeliveryDetachedError,
  type BrokerAttachment,
  type BrokerBinding,
  type BrokerMessage,
} from '../src/runtime-broker-protocol.ts';
import { buildServer } from '../src/server.ts';
import { ShutdownPhases } from '../src/shutdown-phases.ts';
import { createPostgresHubStorage } from '../src/storage/postgres.ts';
import { asEventStorage, asJournalStorage } from '../src/storage/sqlite.ts';
import type { SqlExecutor } from '../src/storage/types.ts';

function makeNativeSession(nativeId: string, cwd = '/workspace/pier'): NativeSession {
  return {
    nativeId,
    title: `Session ${nativeId}`,
    cwd,
    updatedAt: '2027-01-01T02:41:00.000Z',
    activity: { state: 'idle' },
  };
}

function makeDetail(session: NativeSession): Detail {
  return {
    session: {
      id: `codex.local.${session.nativeId}`,
      nativeId: session.nativeId,
      agent: 'codex',
      title: session.title,
      cwd: session.cwd,
      updatedAt: session.updatedAt,
      activity: session.activity ?? { state: 'idle' },
    },
    access: { mode: 'reply' },
    acceptsImages: false,
    messages: [],
  };
}

function makeBrokerBinding(agent = 'codex'): BrokerBinding {
  return {
    source: '/local-source',
    label: 'Local Source',
    adapter: { agent },
    methods: [
      'list',
      'lookup',
      'read',
      'send',
      'create',
      'fork',
      'interrupt',
      'decideApproval',
      'answerQuestion',
    ],
    mcpSources: [],
  };
}

async function startFakeBrokerServer(
  onMessage: (message: BrokerMessage) => Promise<unknown>,
): Promise<{ server: Server; port: number; peers: BrokerPeer[]; close(): Promise<void> }> {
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

async function connectLoopback(port: number): Promise<Socket> {
  const socket = connect({ host: '127.0.0.1', port });
  await once(socket, 'connect');
  return socket;
}

// ============================================================================
// T1.1: Shutdown ordering, plugin begin signal, ShutdownBarrier system-send gate,
//       in-flight system-send drain protection, and drain-timeout broker fallback
// ============================================================================
test('T1.1: unified close runs onShutdownBegin -> drain in-flight sendSystemCallbackMessage -> dispose-plugins -> detach-runtime-broker and rejects new system sends with 503 server_shutting_down', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-t11-shutdown-'));
  const journal = new SendJournal(dir);
  const phases = new ShutdownPhases({ drainTimeoutMs: 2_000, cancelGraceMs: 200 });
  const trace: string[] = [];

  const native = makeNativeSession('sup-8d6278b4', dir);
  let lookupCalls = 0;
  let sendCalls = 0;
  let inFlightSendEntered!: () => void;
  const inFlightEnteredPromise = new Promise<void>((resolve) => {
    inFlightSendEntered = resolve;
  });
  let releaseInFlightSend!: () => void;
  const inFlightSendGate = new Promise<void>((resolve) => {
    releaseInFlightSend = resolve;
  });

  const service = new PierService(
    [
      {
        source: '/local',
        adapter: {
          agent: 'codex',
          list: async () => [native],
          lookup: async (id: string) => {
            lookupCalls += 1;
            if (id !== native.nativeId) throw new PierError('session_not_found', 'not found', 404);
            return native;
          },
          read: async (id: string) => {
            if (id !== native.nativeId) throw new PierError('session_not_found', 'not found', 404);
            return { session: native, access: { mode: 'reply' as const }, messages: [] };
          },
          send: async (id: string, text: string): Promise<Receipt> => {
            sendCalls += 1;
            if (text === 'in-flight-before-shutdown') {
              inFlightSendEntered();
              await inFlightSendGate;
              trace.push('in-flight-system-send-finished');
            }
            return { nativeId: id, turnId: `turn-${sendCalls}` };
          },
        } as unknown as Adapter,
      },
    ],
    () => true,
  );

  let pluginHost!: PierPluginHost;
  let isShuttingDownDuringBegin: boolean | undefined;

  const probePlugin: PierPlugin = {
    protocolVersion: pluginProtocolVersion,
    id: 'shutdown-order-probe',
    name: 'Shutdown Order Probe',
    version: '1.0.0',
    server(host) {
      pluginHost = host;
      assert.equal(host.isShuttingDown?.(), false);
      host.onShutdownBegin?.(() => {
        isShuttingDownDuringBegin = host.isShuttingDown?.();
        trace.push('onShutdownBegin');
      });
      return {
        async close() {
          trace.push('dispose-plugins');
        },
      };
    },
  };

  let brokerDetachCalls = 0;
  const app = buildServer({
    service,
    journal,
    shutdownPhases: phases,
    plugins: [probePlugin],
    onPreClose: async () => {
      brokerDetachCalls += 1;
      trace.push('detach-runtime-broker');
    },
  });

  t.after(async () => {
    releaseInFlightSend();
    await app.close().catch(() => undefined);
    await service.close();
    await rm(dir, { recursive: true, force: true });
  });

  await app.ready();
  assert.ok(pluginHost);
  assert.equal(pluginHost.isShuttingDown?.(), false);
  const sessionId = (await service.list()).sessions[0]!.id;

  // 1. Start a system callback send BEFORE shutdown begins. It must acquire a ShutdownBarrier lease.
  const inFlightReqId = randomUUID();
  const inFlightSendPromise = pluginHost.sendSystemMessage(
    sessionId,
    'in-flight-before-shutdown',
    inFlightReqId,
  );
  await inFlightEnteredPromise;
  assert.equal(phases.barrier.activeCount(), 1, 'in-flight system send must hold a drain lease');

  // 2. Trigger unified close sequence (same contract as cli-serve runUnifiedClose: runBegin + app.close).
  phases.runBegin();
  assert.equal(pluginHost.isShuttingDown?.(), true);
  assert.equal(isShuttingDownDuringBegin, true, 'isShuttingDown() must be true in onShutdownBegin');
  assert.deepEqual(trace, ['onShutdownBegin']);

  const closePromise = app.close();

  // 3. While shutdown is active (before in-flight drains & before broker detaches), any NEW
  //    sendSystemCallbackMessage MUST immediately reject with 503 server_shutting_down without
  //    calling prepareSend/lookup/send or writing SendJournal.
  const lookupCallsBefore = lookupCalls;
  const sendCallsBefore = sendCalls;
  const rejectedReqId = randomUUID();
  await assert.rejects(
    pluginHost.sendSystemMessage(sessionId, 'late-callback-during-shutdown', rejectedReqId),
    (error: unknown) =>
      error instanceof PierError && error.code === 'server_shutting_down' && error.status === 503,
  );
  assert.equal(
    lookupCalls,
    lookupCallsBefore,
    'shutdown gate must block before prepareSend/lookup',
  );
  assert.equal(sendCalls, sendCallsBefore, 'shutdown gate must block before adapter.send');
  assert.equal(
    journal.hasOperation(rejectedReqId),
    false,
    'rejected system send during shutdown must never write a SendJournal row',
  );
  assert.equal(
    brokerDetachCalls,
    0,
    'broker must NOT detach while in-flight system send is still draining',
  );

  // 4. Release the in-flight system send; verify it finishes cleanly BEFORE dispose-plugins and detach-runtime-broker.
  releaseInFlightSend();
  const inFlightReceipt = await inFlightSendPromise;
  assert.equal(inFlightReceipt.turnId, 'turn-1');
  await closePromise;

  assert.equal(brokerDetachCalls, 1);
  assert.deepEqual(trace, [
    'onShutdownBegin',
    'in-flight-system-send-finished',
    'dispose-plugins',
    'detach-runtime-broker',
  ]);

  // Verify persisted SendJournal state from a fresh instance after clean shutdown.
  const reopenedJournal = new SendJournal(dir);
  try {
    assert.equal(reopenedJournal.operation(inFlightReqId).state, 'completed');
    assert.equal(reopenedJournal.hasOperation(rejectedReqId), false);
  } finally {
    reopenedJournal.close();
  }

  // 5. Static guard: cli-serve.ts must no longer register the premature beforeTransport broker detach.
  const cliServeSource = await readFile(new URL('../src/cli-serve.ts', import.meta.url), 'utf8');
  assert.equal(
    cliServeSource.includes('cli-detach-runtime-broker'),
    false,
    'cli-serve.ts must not register premature beforeTransport cli-detach-runtime-broker',
  );
});

test('T1.1b: when a runtime/broker lease stays blocked past the drain budget, shutdown detaches broker as timeout fallback so close converges cleanly', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-t11-fallback-'));
  const journal = new SendJournal(dir);
  const phases = new ShutdownPhases({ drainTimeoutMs: 120, cancelGraceMs: 80 });
  const native = makeNativeSession('stuck-send', dir);

  let rejectStuckSend!: (err: Error) => void;
  let stuckEntered!: () => void;
  const stuckEnteredPromise = new Promise<void>((resolve) => {
    stuckEntered = resolve;
  });

  const service = new PierService(
    [
      {
        source: '/local',
        adapter: {
          agent: 'codex',
          list: async () => [native],
          lookup: async () => native,
          send: async () => {
            stuckEntered();
            return await new Promise<Receipt>((_resolve, reject) => {
              rejectStuckSend = reject;
            });
          },
        } as unknown as Adapter,
      },
    ],
    () => true,
  );

  let pluginHost!: PierPluginHost;
  const trace: string[] = [];
  const probePlugin: PierPlugin = {
    protocolVersion: pluginProtocolVersion,
    id: 'fallback-probe',
    name: 'Fallback Probe',
    version: '1.0.0',
    server(host) {
      pluginHost = host;
      host.onShutdownBegin?.(() => trace.push('onShutdownBegin'));
      return {
        close() {
          trace.push('dispose-plugins');
        },
      };
    },
  };

  let detachCalls = 0;
  const app = buildServer({
    service,
    journal,
    shutdownPhases: phases,
    plugins: [probePlugin],
    onPreClose: async () => {
      detachCalls += 1;
      trace.push('detach-runtime-broker');
      rejectStuckSend(new BrokerDetachedError());
    },
  });

  t.after(async () => {
    await app.close().catch(() => undefined);
    await service.close();
    await rm(dir, { recursive: true, force: true });
  });

  await app.ready();
  const sessionId = (await service.list()).sessions[0]!.id;
  const reqId = randomUUID();
  const stuckPromise = pluginHost.sendSystemMessage(sessionId, 'long-running-write', reqId);
  await stuckEnteredPromise;

  const startedAt = Date.now();
  await app.close();
  const elapsedMs = Date.now() - startedAt;

  await assert.rejects(
    stuckPromise,
    (err: unknown) => err instanceof BrokerDetachedError && err.code === 'delivery_unknown',
  );
  assert.equal(detachCalls, 1, 'broker detach fallback must be idempotent');
  assert.ok(
    elapsedMs < 1_000,
    `shutdown should converge rapidly after fallback (got ${elapsedMs}ms)`,
  );
  assert.equal(trace[0], 'onShutdownBegin');
  assert.ok(trace.includes('detach-runtime-broker'));
  assert.ok(trace.includes('dispose-plugins'));
});

// ============================================================================
// T1.2: Broker detach error-code stratification matrix
//   (a) in-flight & post-detach read-only lookup/read/list/status -> 503 broker_detached
//   (b) post-detach (this.detaching === true) new send -> 503 broker_detached (+ journal claim released)
//   (c) in-flight write (send/create/fork/interrupt/decideApproval/answerQuestion) -> 502 delivery_unknown
//       (+ SendJournal preserves submitted row)
// ============================================================================
test('T1.2: BrokerPreDeliveryDetachedError (503 broker_detached) vs BrokerDetachedError (502 delivery_unknown) matrix', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-t12-broker-matrix-'));
  const journal = new SendJournal(dir);
  const events = new EventStore(dir);
  const providers = new ProviderStore(dir, {});

  const arrivedMethods: string[] = [];
  let expectedArrivals = 0;
  let allArrived!: () => void;
  let arrivalsReady = new Promise<void>((resolve) => {
    allArrived = resolve;
  });

  const broker = await startFakeBrokerServer(async (message) => {
    if (message.method === 'broker.attach') {
      const attachment: BrokerAttachment = {
        epoch: 'epoch-t12',
        brokerVersion: '0.16.55',
        bindings: [makeBrokerBinding('codex')],
        bindingMutations: [],
        activeOperations: [],
        settledOperations: [],
        replayEvents: [],
        reloadRecommended: false,
        pendingUpgrade: false,
      };
      return attachment;
    }
    if (message.method === 'broker.ack' || message.method === 'broker.syncHost') {
      return { ok: true };
    }
    if (message.method === 'broker.call') {
      arrivedMethods.push(message.call.method);
      if (arrivedMethods.length >= expectedArrivals) allArrived();
      // Hold in-flight RPCs open until client calls detachForShutdown().
      return await new Promise<never>(() => {});
    }
    return {};
  });

  const socket = await connectLoopback(broker.port);
  const client = new RuntimeBrokerClient(socket, {
    stateDir: dir,
    hostVersion: '0.16.55',
    journal: asJournalStorage(journal),
    events: asEventStorage(events),
    providers,
    servers: () => ({}),
  });

  t.after(async () => {
    await client.detachForShutdown().catch(() => undefined);
    await broker.close();
    events.close();
    journal.close();
    await providers.close();
    await rm(dir, { recursive: true, force: true });
  });

  assert.equal(await client.attach(false), true);
  const adapter = client.bindings[0]!.adapter;
  const sessionId = 'codex.local.sess-matrix';

  // Launch concurrent in-flight READ-ONLY RPCs (lookup, read) and in-flight WRITE RPCs
  // (send inside SendJournal.dispatch, plus create/fork/interrupt/decideApproval/answerQuestion).
  expectedArrivals = 8;
  arrivalsReady = new Promise<void>((resolve) => {
    allArrived = resolve;
  });

  const inFlightLookup = adapter.lookup('sess-matrix');
  const inFlightRead = adapter.read('sess-matrix', { recentTurns: 1 });

  const inFlightSendReqId = randomUUID();
  const inFlightSend = journal.dispatch(
    sessionId,
    'in-flight-write-payload',
    inFlightSendReqId,
    () => adapter.send('sess-matrix', 'in-flight-write-payload'),
    { cwd: dir, kind: 'message' },
  );
  const inFlightCreate = adapter.create!(dir, 'hello');
  const inFlightFork = adapter.fork!('sess-matrix', { requestId: randomUUID() });
  const inFlightInterrupt = adapter.interrupt!('sess-matrix', 'turn-1');
  const inFlightDecide = adapter.decideApproval!('sess-matrix', 'apr-1', 'accept');
  const inFlightAnswer = adapter.answerQuestion!(
    'sess-matrix',
    { key: 'q-1', action: 'submit', answers: { a1: ['yes'] } },
    'req-q1',
  );

  await arrivalsReady;
  assert.deepEqual([...arrivedMethods].sort(), [
    'answerQuestion',
    'create',
    'decideApproval',
    'fork',
    'interrupt',
    'lookup',
    'read',
    'send',
  ]);

  // Detach while all 8 RPCs are already written to the socket and awaiting broker replies.
  await client.detachForShutdown();

  // (a1) In-flight read-only RPCs MUST reject with BrokerPreDeliveryDetachedError (503 broker_detached).
  for (const [label, promise] of [
    ['in-flight lookup', inFlightLookup],
    ['in-flight read', inFlightRead],
  ] as const) {
    await assert.rejects(
      promise,
      (error: unknown) =>
        error instanceof BrokerPreDeliveryDetachedError &&
        !(error instanceof BrokerDetachedError) &&
        error.code === 'broker_detached' &&
        error.status === 503,
      `${label} must throw 503 broker_detached, never delivery_unknown`,
    );
  }

  // (c) In-flight WRITE RPCs already written to the socket MUST still reject with BrokerDetachedError (502 delivery_unknown).
  for (const [label, promise] of [
    ['in-flight send', inFlightSend],
    ['in-flight create', inFlightCreate],
    ['in-flight fork', inFlightFork],
    ['in-flight interrupt', inFlightInterrupt],
    ['in-flight decideApproval', inFlightDecide],
    ['in-flight answerQuestion', inFlightAnswer],
  ] as const) {
    await assert.rejects(
      promise,
      (error: unknown) =>
        error instanceof BrokerDetachedError &&
        !(error instanceof BrokerPreDeliveryDetachedError) &&
        error.code === 'delivery_unknown' &&
        error.status === 502,
      `${label} must throw 502 delivery_unknown`,
    );
  }

  // SendJournal row for the in-flight send remains `submitted` while broker ownership probe reports active/detached.
  journal.setActiveOperationProbe((id) => id === inFlightSendReqId);
  assert.equal(journal.operation(inFlightSendReqId).state, 'submitted');

  // (a2) Post-detach (this.detaching === true) new read-only RPCs & control status -> 503 broker_detached.
  for (const [label, fn] of [
    ['new lookup after detach', () => adapter.lookup('sess-matrix')],
    ['new read after detach', () => adapter.read('sess-matrix', { recentTurns: 1 })],
    ['new list after detach', () => adapter.list()],
    ['new inspectStatus after detach', () => client.inspectStatus()],
  ] as const) {
    await assert.rejects(
      fn,
      (error: unknown) =>
        error instanceof BrokerPreDeliveryDetachedError &&
        !(error instanceof BrokerDetachedError) &&
        error.code === 'broker_detached' &&
        error.status === 503,
      `${label} must throw 503 broker_detached`,
    );
  }

  // (b) Post-detach (this.detaching === true) new send -> 503 broker_detached,
  //     AND when invoked inside SendJournal.dispatch, its transient claim is atomically released!
  await assert.rejects(
    () => adapter.send('sess-matrix', 'never-written-to-socket'),
    (error: unknown) =>
      error instanceof BrokerPreDeliveryDetachedError &&
      !(error instanceof BrokerDetachedError) &&
      error.code === 'broker_detached' &&
      error.status === 503,
  );

  const preDeliveryReqId = randomUUID();
  await assert.rejects(
    () =>
      journal.dispatch(
        'codex.local.other-session',
        'never-written-via-journal',
        preDeliveryReqId,
        () => adapter.send('other-session', 'never-written-via-journal'),
        { cwd: dir, kind: 'message' },
      ),
    (error: unknown) =>
      error instanceof BrokerPreDeliveryDetachedError &&
      error.code === 'broker_detached' &&
      error.status === 503,
  );
  assert.equal(
    journal.hasOperation(preDeliveryReqId),
    false,
    'pre-delivery broker_detached must release transient SendJournal claim cleanly',
  );
});

// ============================================================================
// T1.4: SendJournal onOperationReconciled forwarding for non-humanSend system
//       messages (completed / failed / unknown) across BOTH SQLite and PostgreSQL
// ============================================================================
test('T1.4 (SQLite): non-humanSend system operations broadcast metadata-only PluginOperationRecord to pluginHost.onOperationReconciled for completed, failed, and unknown (reconcile + settleUnowned) without firing humanSend lifecycle', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-t14-sqlite-'));
  const journal = new SendJournal(dir);
  const native = makeNativeSession('sys-sqlite', dir);

  const service = new PierService(
    [
      {
        source: '/local',
        adapter: {
          agent: 'codex',
          list: async () => [native],
          lookup: async () => native,
          read: async () => makeDetail(native),
          send: async () => {
            throw new BrokerDetachedError();
          },
        } as unknown as Adapter,
      },
    ],
    () => true,
  );

  const reconciledRecords: PluginOperationRecord[] = [];
  const humanEvents: HumanSendLifecycleEvent[] = [];
  let unsubscribeReconciled: (() => void) | undefined;
  let pluginHost!: PierPluginHost;

  const observerPlugin: PierPlugin = {
    protocolVersion: pluginProtocolVersion,
    id: 'reconcile-observer-sqlite',
    name: 'Reconcile Observer SQLite',
    version: '1.0.0',
    server(host) {
      pluginHost = host;
      host.onHumanSendLifecycle((ev) => humanEvents.push(ev));
      unsubscribeReconciled = host.onOperationReconciled?.((record) => {
        reconciledRecords.push(record);
      });
    },
  };

  const app = buildServer({
    service,
    journal,
    plugins: [observerPlugin],
  });

  t.after(async () => {
    await app.close();
    await service.close();
    await rm(dir, { recursive: true, force: true });
  });

  // Claim a system message BEFORE app.ready() / onPluginsReady() and reconcile it during startup
  // to verify pendingReconciledOps buffers and flushes non-humanSend records without loss.
  const sessionId = (await service.list()).sessions[0]!.id;
  const earlyReqId = randomUUID();
  await assert.rejects(
    journal.dispatch(
      sessionId,
      'SECRET_EARLY_PROMPT_TEXT',
      earlyReqId,
      async () => {
        throw new BrokerDetachedError();
      },
      { cwd: dir, kind: 'message' },
    ),
    BrokerDetachedError,
  );
  assert.equal(
    journal.reconcileOperation(
      earlyReqId,
      {
        state: 'completed',
        receipt: { nativeId: native.nativeId, sessionId, turnId: 'turn-early' },
      },
      { notifyPendingCreated: true },
    ),
    true,
  );

  await app.ready();
  assert.ok(pluginHost);
  assert.equal(reconciledRecords.length, 1);
  assert.deepEqual(reconciledRecords[0], {
    requestId: earlyReqId,
    sessionId,
    kind: 'message',
    state: 'completed',
    receipt: { nativeId: native.nativeId, sessionId, turnId: 'turn-early' },
  });

  // Keep operations active while claiming each detached system send.
  const activeOps = new Set<string>();
  journal.setActiveOperationProbe((id) => activeOps.has(id));

  const claimDetachedSystemMessage = async (requestId: string, secretText: string) => {
    activeOps.add(requestId);
    await assert.rejects(
      pluginHost.sendSystemMessage(sessionId, secretText, requestId),
      BrokerDetachedError,
    );
  };

  // 1. completed
  const completedReqId = randomUUID();
  await claimDetachedSystemMessage(completedReqId, 'SECRET_COMPLETED_BODY');
  assert.equal(
    journal.reconcileOperation(
      completedReqId,
      {
        state: 'completed',
        receipt: { nativeId: native.nativeId, sessionId, turnId: 'turn-completed' },
      },
      { notifyPendingCreated: true },
    ),
    true,
  );
  activeOps.delete(completedReqId);

  // 2. failed
  const failedReqId = randomUUID();
  await claimDetachedSystemMessage(failedReqId, 'SECRET_FAILED_BODY');
  assert.equal(
    journal.reconcileOperation(
      failedReqId,
      {
        state: 'failed',
        error: { code: 'runtime_unavailable', message: 'runtime down', status: 503 },
      },
      { notifyPendingCreated: true },
    ),
    true,
  );
  activeOps.delete(failedReqId);

  // 3. unknown via reconcileOperation
  const unknownReqId = randomUUID();
  await claimDetachedSystemMessage(unknownReqId, 'SECRET_UNKNOWN_BODY');
  assert.equal(
    journal.reconcileOperation(
      unknownReqId,
      {
        state: 'unknown',
        error: { code: 'delivery_unknown', message: 'unconfirmed', status: 502 },
      },
      { notifyPendingCreated: true },
    ),
    true,
  );
  activeOps.delete(unknownReqId);

  // 4. unknown via SQLite settleUnowned (symmetry with PostgreSQL lease expiry)
  const unownedReqId = randomUUID();
  await claimDetachedSystemMessage(unownedReqId, 'SECRET_UNOWNED_BODY');
  activeOps.delete(unownedReqId);
  assert.equal(journal.hasActiveSend(sessionId), false);

  assert.equal(reconciledRecords.length, 5);
  assert.deepEqual(reconciledRecords[1], {
    requestId: completedReqId,
    sessionId,
    kind: 'message',
    state: 'completed',
    receipt: { nativeId: native.nativeId, sessionId, turnId: 'turn-completed' },
  });
  assert.deepEqual(reconciledRecords[2], {
    requestId: failedReqId,
    sessionId,
    kind: 'message',
    state: 'failed',
    error: { code: 'runtime_unavailable', message: 'runtime down', status: 503 },
  });
  assert.deepEqual(reconciledRecords[3], {
    requestId: unknownReqId,
    sessionId,
    kind: 'message',
    state: 'unknown',
    error: { code: 'delivery_unknown', message: 'unconfirmed', status: 502 },
  });
  assert.equal(reconciledRecords[4]?.requestId, unownedReqId);
  assert.equal(reconciledRecords[4]?.sessionId, sessionId);
  assert.equal(reconciledRecords[4]?.kind, 'message');
  assert.equal(reconciledRecords[4]?.state, 'unknown');
  assert.equal(reconciledRecords[4]?.error?.code, 'delivery_unknown');

  // Verify zero prompt text or token leakage in emitted metadata.
  const serialized = JSON.stringify(reconciledRecords);
  assert.equal(serialized.includes('SECRET_'), false);
  assert.equal(serialized.includes(journal.token), false);

  // Verify non-humanSend system messages NEVER trigger humanSendLifecycle listeners.
  assert.equal(humanEvents.length, 0);

  // Verify real pluginHost.readOperation() preserves `kind` for both message and non-message operations.
  const readCompletedMsg = await pluginHost.readOperation(completedReqId);
  assert.equal(readCompletedMsg?.requestId, completedReqId);
  assert.equal(readCompletedMsg?.sessionId, sessionId);
  assert.equal(readCompletedMsg?.kind, 'message');
  assert.equal(readCompletedMsg?.state, 'completed');

  const interruptReqId = randomUUID();
  await journal.dispatch(
    sessionId,
    'interrupt-turn-1',
    interruptReqId,
    async () => ({ nativeId: native.nativeId, sessionId }),
    { cwd: dir, kind: 'interrupt' },
  );
  const readInterrupt = await pluginHost.readOperation(interruptReqId);
  assert.equal(readInterrupt?.requestId, interruptReqId);
  assert.equal(readInterrupt?.sessionId, sessionId);
  assert.equal(readInterrupt?.kind, 'interrupt');
  assert.equal(readInterrupt?.state, 'completed');

  const forkReqId = randomUUID();
  await journal.dispatch(
    sessionId,
    'fork-session-1',
    forkReqId,
    async () => ({ nativeId: native.nativeId, sessionId }),
    { cwd: dir, kind: 'fork' },
  );
  const readFork = await pluginHost.readOperation(forkReqId);
  assert.equal(readFork?.requestId, forkReqId);
  assert.equal(readFork?.kind, 'fork');
  assert.equal(readFork?.state, 'completed');
  assert.equal(await pluginHost.readOperation(randomUUID()), undefined);

  // Verify unsubscribe stops further delivery.
  unsubscribeReconciled?.();
  const afterUnsubReqId = randomUUID();
  await claimDetachedSystemMessage(afterUnsubReqId, 'SECRET_AFTER_UNSUB');
  assert.equal(
    journal.reconcileOperation(
      afterUnsubReqId,
      {
        state: 'completed',
        receipt: { nativeId: native.nativeId, sessionId, turnId: 'turn-after-unsub' },
      },
      { notifyPendingCreated: true },
    ),
    true,
  );
  assert.equal(reconciledRecords.length, 5);
});

test('T1.4 (PostgreSQL): PostgresJournalStorage symmetrically forwards completed, failed, and unknown system operations to pluginHost.onOperationReconciled', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-t14-pg-'));
  const pglite = new PGlite();
  await pglite.waitReady;
  const executor: SqlExecutor = {
    async query<Row extends Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
      const res = await pglite.query<Row>(sql, params?.slice());
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
  };
  const pgStorage = createPostgresHubStorage({
    name: 't14-pg',
    stateDir: dir,
    schema: 't14_pg_reconcile',
    executor,
  });
  await pgStorage.init();

  const native = makeNativeSession('sys-pg', dir);
  const service = new PierService(
    [
      {
        source: '/local',
        adapter: {
          agent: 'codex',
          list: async () => [native],
          lookup: async () => native,
          read: async () => makeDetail(native),
          send: async () => {
            throw new BrokerDetachedError();
          },
        } as unknown as Adapter,
      },
    ],
    () => true,
  );

  const reconciledRecords: PluginOperationRecord[] = [];
  const humanEvents: HumanSendLifecycleEvent[] = [];
  let pluginHost!: PierPluginHost;

  const observerPlugin: PierPlugin = {
    protocolVersion: pluginProtocolVersion,
    id: 'reconcile-observer-pg',
    name: 'Reconcile Observer PG',
    version: '1.0.0',
    server(host) {
      pluginHost = host;
      host.onHumanSendLifecycle((ev) => humanEvents.push(ev));
      host.onOperationReconciled?.((record) => {
        reconciledRecords.push(record);
      });
    },
  };

  const app = buildServer({
    service,
    journal: pgStorage.journal,
    storage: pgStorage,
    plugins: [observerPlugin],
  });

  t.after(async () => {
    await app.close();
    await service.close();
    await pglite.close();
    await rm(dir, { recursive: true, force: true });
  });

  await app.ready();
  assert.ok(pluginHost);

  const sessionId = (await service.list()).sessions[0]!.id;
  const activeOps = new Set<string>();
  pgStorage.journal.setActiveOperationProbe?.((id) => activeOps.has(id));

  const claimDetachedPgSystemMessage = async (requestId: string, secretText: string) => {
    activeOps.add(requestId);
    await assert.rejects(
      pluginHost.sendSystemMessage(sessionId, secretText, requestId),
      BrokerDetachedError,
    );
  };

  const completedReqId = randomUUID();
  await claimDetachedPgSystemMessage(completedReqId, 'SECRET_PG_COMPLETED');
  assert.equal(
    await pgStorage.journal.reconcileOperation(
      completedReqId,
      {
        state: 'completed',
        receipt: { nativeId: native.nativeId, sessionId, turnId: 'pg-turn-1' },
      },
      { notifyPendingCreated: true },
    ),
    true,
  );
  activeOps.delete(completedReqId);

  const failedReqId = randomUUID();
  await claimDetachedPgSystemMessage(failedReqId, 'SECRET_PG_FAILED');
  assert.equal(
    await pgStorage.journal.reconcileOperation(
      failedReqId,
      {
        state: 'failed',
        error: { code: 'runtime_unavailable', message: 'pg runtime down', status: 503 },
      },
      { notifyPendingCreated: true },
    ),
    true,
  );
  activeOps.delete(failedReqId);

  const unknownReqId = randomUUID();
  await claimDetachedPgSystemMessage(unknownReqId, 'SECRET_PG_UNKNOWN');
  assert.equal(
    await pgStorage.journal.reconcileOperation(
      unknownReqId,
      {
        state: 'unknown',
        error: { code: 'delivery_unknown', message: 'pg unconfirmed', status: 502 },
      },
      { notifyPendingCreated: true },
    ),
    true,
  );
  activeOps.delete(unknownReqId);

  // Also verify expired-lease settleUnowned on PG forwards unknown to pluginHost.onOperationReconciled.
  const expiredReqId = randomUUID();
  await claimDetachedPgSystemMessage(expiredReqId, 'SECRET_PG_EXPIRED');
  activeOps.delete(expiredReqId);
  assert.equal(await pgStorage.journal.hasActiveSend?.(sessionId), false);

  assert.equal(reconciledRecords.length, 4);
  assert.deepEqual(reconciledRecords[0], {
    requestId: completedReqId,
    sessionId,
    kind: 'message',
    state: 'completed',
    receipt: { nativeId: native.nativeId, sessionId, turnId: 'pg-turn-1' },
  });
  assert.deepEqual(reconciledRecords[1], {
    requestId: failedReqId,
    sessionId,
    kind: 'message',
    state: 'failed',
    error: { code: 'runtime_unavailable', message: 'pg runtime down', status: 503 },
  });
  assert.deepEqual(reconciledRecords[2], {
    requestId: unknownReqId,
    sessionId,
    kind: 'message',
    state: 'unknown',
    error: { code: 'delivery_unknown', message: 'pg unconfirmed', status: 502 },
  });
  assert.equal(reconciledRecords[3]?.requestId, expiredReqId);
  assert.equal(reconciledRecords[3]?.sessionId, sessionId);
  assert.equal(reconciledRecords[3]?.kind, 'message');
  assert.equal(reconciledRecords[3]?.state, 'unknown');
  assert.equal(reconciledRecords[3]?.error?.code, 'delivery_unknown');

  const serialized = JSON.stringify(reconciledRecords);
  assert.equal(serialized.includes('SECRET_PG_'), false);
  assert.equal(serialized.includes(pgStorage.journal.token), false);
  assert.equal(humanEvents.length, 0);

  // Verify real pluginHost.readOperation() symmetrically preserves `kind` on PostgreSQL too.
  const readPgMsg = await pluginHost.readOperation(completedReqId);
  assert.equal(readPgMsg?.kind, 'message');
  assert.equal(readPgMsg?.state, 'completed');

  const pgInterruptReqId = randomUUID();
  await pgStorage.journal.dispatch(
    sessionId,
    'pg-interrupt-turn-1',
    pgInterruptReqId,
    async () => ({ nativeId: native.nativeId, sessionId }),
    { cwd: dir, kind: 'interrupt' },
  );
  const readPgInterrupt = await pluginHost.readOperation(pgInterruptReqId);
  assert.equal(readPgInterrupt?.requestId, pgInterruptReqId);
  assert.equal(readPgInterrupt?.kind, 'interrupt');
  assert.equal(readPgInterrupt?.state, 'completed');
  assert.equal(await pluginHost.readOperation(randomUUID()), undefined);
});
