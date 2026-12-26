import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import {
  PierError,
  type Adapter,
  type Detail,
  type NativeSession,
  type Operation,
} from '@ai-pier/core';
import { pluginProtocolVersion, type HumanSendLifecycleEvent } from '@ai-pier/core/plugin';
import { PierService } from '@ai-pier/core/service';
import { SendJournal } from '../src/journal.ts';
import { buildServer } from '../src/server.ts';
import { computeDispatchDigest } from '../src/storage/journal-logic.ts';
import { computeQueueRequestDigest } from '../src/session-queue-types.ts';
import {
  extractSendFailureFacts,
  reportSendFailureDiagnostic,
  setSendFailureDiagnosticSink,
  type SendFailureFacts,
} from '../src/storage/send-failure-diagnostics.ts';
import {
  BrokerEventAckTracker,
  dispatchBrokerNotification,
  replayBrokerSnapshotEvents,
} from '../src/runtime-broker-ack.ts';
import { eventBuffer } from '../src/runtime-broker-event-buffer.ts';
import { applyBrokerEvent } from '../src/runtime-broker-proxy.ts';
import type { BrokerEventEnvelope } from '../src/runtime-broker-protocol.ts';
import { createPostgresHubStorage } from '../src/storage/postgres.ts';
import { asJournalStorage } from '../src/storage/sqlite.ts';
import { SessionQueueManager } from '../src/session-queue-manager.ts';
import { SqliteSessionQueueStore } from '../src/session-queue-store.ts';
import type { EventStorage } from '../src/storage/event-types.ts';
import { createMemoryHubEventBus } from '../src/storage/event-bus.ts';
import type { DeviceHub } from '../src/device-hub.ts';
import { FederatedService } from '../src/federated-service.ts';
import type { SqlExecutor } from '../src/storage/types.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeNativeSession(
  nativeId: string,
  cwd: string,
  state: 'idle' | 'running' = 'idle',
): NativeSession {
  return {
    nativeId,
    title: 'Track75 Test Session',
    cwd,
    updatedAt: new Date().toISOString(),
    activity: { state },
  };
}

// ============================================================================
// E02 + E09 + E12: Journal idempotency based on original intent & disallowedTools
// ============================================================================
test('E02/E09/E12: Journal digest ignores dynamic plugin prompt drift and enforces disallowedTools conflict', async () => {
  const dir = makeTempDir('pier-t75-e02-');
  const workDir = makeTempDir('pier-t75-e02-work-');
  try {
    const journal = new SendJournal(dir);
    let pluginHintCounter = 0;
    let sendCalls = 0;

    const nativeId = 's-e02';
    const adapter: Adapter = {
      agent: 'claude',
      supportsDisallowedTools: true,
      list: async () => [makeNativeSession(nativeId, workDir, 'idle')],
      lookup: async () => makeNativeSession(nativeId, workDir, 'idle'),
      read: async (): Promise<Detail> => ({
        session: {
          id: `claude.local.${nativeId}`,
          nativeId,
          agent: 'claude',
          title: 'E02',
          cwd: workDir,
          updatedAt: new Date().toISOString(),
          activity: { state: 'idle' },
        },
        access: { mode: 'reply' },
        acceptsImages: false,
        messages: [],
      }),
      send: async (_id, _text, _stream, _settings, options) => {
        sendCalls += 1;
        return {
          nativeId,
          turnId: `turn-e02-${sendCalls}`,
          clientMessageId: options?.requestId,
        };
      },
    };

    const service = new PierService(
      [{ source: 'claude-local', label: 'local', adapter }],
      () => true,
    );
    const app = buildServer({ service, journal });
    await app.ready();

    const requestId = randomUUID();
    const sessionId = (await service.list()).sessions[0]!.id;

    // Verify digest directly: identityText decouples dynamic plugin suffix from idempotency
    const d1 = computeDispatchDigest('hello world\n<hint>v1</hint>', {
      cwd: workDir,
      kind: 'message',
      identityText: 'hello world',
      identitySettings: { disallowedTools: ['Write', 'Edit', 'Edit'] },
    });
    const d2 = computeDispatchDigest('hello world\n<hint>v2-drifted</hint>', {
      cwd: workDir,
      kind: 'message',
      identityText: 'hello world',
      identitySettings: { disallowedTools: ['Edit', 'Write'] },
    });
    assert.equal(
      d1,
      d2,
      'same original intent + canonicalized disallowedTools must hash identically',
    );

    // E12: Changing disallowedTools under same requestId MUST change digest (409 request_conflict)
    const dConflict = computeDispatchDigest('hello world', {
      cwd: workDir,
      kind: 'message',
      identityText: 'hello world',
      identitySettings: { disallowedTools: ['Bash'] },
    });
    assert.notEqual(
      d1,
      dConflict,
      'changing disallowedTools must produce a distinct Journal digest',
    );

    // Queue digest also canonicalizes disallowedTools identically
    const q1 = computeQueueRequestDigest({
      text: 'hello',
      settings: { disallowedTools: ['Write', 'Edit'] },
    });
    const q2 = computeQueueRequestDigest({
      text: 'hello',
      settings: { disallowedTools: ['Edit', 'Write', 'Edit'] },
    });
    const q3 = computeQueueRequestDigest({
      text: 'hello',
      settings: { disallowedTools: ['Write'] },
    });
    assert.equal(q1, q2);
    assert.notEqual(q1, q3);

    // End-to-end HTTP test: send with disallowedTools: ['Edit'], replay with same succeeds,
    // replay with disallowedTools: ['Write'] under same requestId throws 409 request_conflict!
    const res1 = await app.inject({
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
      headers: { authorization: `Bearer ${journal.token}` },
      payload: {
        text: 'original prompt',
        requestId,
        settings: { disallowedTools: ['Edit'] },
      },
    });
    assert.equal(res1.statusCode, 200);
    const receipt1 = res1.json() as { turnId?: string };
    assert.equal(receipt1.turnId, 'turn-e02-1');
    assert.equal(sendCalls, 1);

    // Replay with exact same disallowedTools -> returns cached receipt, zero duplicate send
    const resReplay = await app.inject({
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
      headers: { authorization: `Bearer ${journal.token}` },
      payload: {
        text: 'original prompt',
        requestId,
        settings: { disallowedTools: ['Edit'] },
      },
    });
    assert.equal(resReplay.statusCode, 200);
    assert.equal((resReplay.json() as { turnId?: string }).turnId, 'turn-e02-1');
    assert.equal(sendCalls, 1);

    // Replay with mutated disallowedTools -> strict 409 request_conflict!
    const resConflict = await app.inject({
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
      headers: { authorization: `Bearer ${journal.token}` },
      payload: {
        text: 'original prompt',
        requestId,
        settings: { disallowedTools: ['Write'] },
      },
    });
    assert.equal(resConflict.statusCode, 409);
    assert.equal(
      (resConflict.json() as { error?: { code?: string } }).error?.code,
      'request_conflict',
    );
    assert.equal(sendCalls, 1);

    // Also test Journal.dispatch directly with drifting contributed text + fixed identityText
    const reqId2 = randomUUID();
    pluginHintCounter += 1;
    const rA = await journal.dispatch(
      sessionId,
      `client intent\n[addon-${pluginHintCounter}]`,
      reqId2,
      async () => ({ nativeId, turnId: 'turn-plugin-1', sessionId }),
      { cwd: workDir, kind: 'message', identityText: 'client intent', identitySettings: null },
    );
    pluginHintCounter += 1;
    const rB = await journal.dispatch(
      sessionId,
      `client intent\n[addon-${pluginHintCounter}]`,
      reqId2,
      async () => {
        throw new Error('must not re-execute on replay');
      },
      { cwd: workDir, kind: 'message', identityText: 'client intent', identitySettings: null },
    );
    assert.equal(rA.turnId, 'turn-plugin-1');
    assert.equal(rB.turnId, 'turn-plugin-1');

    await app.close();
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

// ============================================================================
// E03 + E04: sendNow submissionId/principalId/receipt replay + SendNowIntent 409
// ============================================================================
test('E03/E04: sendNow separates submissionId from attempt operationId, preserves real turnId on replay, and rejects stale intent with 409', async () => {
  const dir = makeTempDir('pier-t75-e03-');
  const workDir = makeTempDir('pier-t75-e03-work-');
  try {
    const journal = new SendJournal(dir);
    const nativeId = 's-e03';
    const sessionId = `claude.local.${nativeId}`;
    let steerableTurnId: string | undefined = 'turn-T1';
    let interruptibleTurnId: string | undefined = 'turn-T1';
    const activityState: 'running' | 'idle' = 'running';
    const interruptedTurns: string[] = [];
    let steerDeliveries = 0;

    const adapter: Adapter = {
      agent: 'claude',
      supportsTurnDelivery: true,
      list: async () => [makeNativeSession(nativeId, workDir, activityState)],
      lookup: async () => makeNativeSession(nativeId, workDir, activityState),
      read: async (): Promise<Detail> => ({
        session: {
          id: sessionId,
          nativeId,
          agent: 'claude',
          title: 'E03',
          cwd: workDir,
          updatedAt: new Date().toISOString(),
          activity: { state: activityState },
        },
        access: { mode: 'reply' },
        acceptsImages: false,
        messages: [],
        ...(steerableTurnId ? { steerableTurnId } : {}),
        ...(interruptibleTurnId ? { interruptibleTurnId } : {}),
      }),
      send: async (_id, _text, _stream, _settings, options) => {
        steerDeliveries += 1;
        return {
          nativeId,
          sessionId,
          turnId: `real-steer-turn-${steerDeliveries}`,
          clientMessageId: options?.requestId,
        };
      },
      interrupt: async (_id, turnId) => {
        interruptedTurns.push(turnId);
      },
    };

    const lifecycleEvents: HumanSendLifecycleEvent[] = [];
    const service = new PierService(
      [{ source: 'claude-local', label: 'local', adapter }],
      () => true,
    );
    const resolvedSessionId = (await service.list()).sessions[0]!.id;
    const app = buildServer({
      service,
      journal,
      plugins: [
        {
          protocolVersion: pluginProtocolVersion,
          id: 'test-lifecycle-observer',
          name: 'Test Lifecycle Observer',
          version: '0.0.1',
          server(ctx) {
            ctx.onHumanSendLifecycle((ev) => {
              lifecycleEvents.push(ev);
            });
          },
        },
      ],
    });
    await app.ready();

    // 1. Enqueue message A while T1 is running
    const submissionA = randomUUID();
    const enqA = await app.inject({
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(resolvedSessionId)}/messages`,
      headers: { authorization: `Bearer ${journal.token}` },
      payload: { text: 'queued A', requestId: submissionA, queueIfBusy: true },
    });
    assert.equal(enqA.statusCode, 200);
    const queuedA = enqA.json() as { queuedId: string; queued: boolean };
    assert.equal(queuedA.queued, true);

    // Enqueue message B behind A
    const submissionB = randomUUID();
    const enqB = await app.inject({
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(resolvedSessionId)}/messages`,
      headers: { authorization: `Bearer ${journal.token}` },
      payload: { text: 'queued B', requestId: submissionB, queueIfBusy: true },
    });
    assert.equal(enqB.statusCode, 200);
    const queuedB = enqB.json() as { queuedId: string };

    // E04: Simulate T1 ending and T2 starting as interrupt-only BEFORE user clicks old T1 steer button!
    steerableTurnId = undefined;
    interruptibleTurnId = 'turn-T2';

    const staleSteerRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(resolvedSessionId)}/queue/${encodeURIComponent(queuedB.queuedId)}/send-now`,
      headers: { authorization: `Bearer ${journal.token}` },
      payload: { intent: { mode: 'steer', turnId: 'turn-T1' } },
    });
    assert.equal(staleSteerRes.statusCode, 409);
    assert.equal(
      (staleSteerRes.json() as { error?: { code?: string } }).error?.code,
      'queue_send_now_intent_conflict',
    );
    assert.deepEqual(interruptedTurns, [], 'stale steer intent MUST NOT interrupt T2');

    // Stale interrupt(T1) when current turn is T2 MUST also be rejected with 409!
    const staleInterruptRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(resolvedSessionId)}/queue/${encodeURIComponent(queuedB.queuedId)}/send-now`,
      headers: { authorization: `Bearer ${journal.token}` },
      payload: { intent: { mode: 'interrupt', turnId: 'turn-T1' } },
    });
    assert.equal(staleInterruptRes.statusCode, 409);
    assert.equal(
      (staleInterruptRes.json() as { error?: { code?: string } }).error?.code,
      'queue_send_now_intent_conflict',
    );
    assert.deepEqual(interruptedTurns, [], 'stale interrupt(T1) MUST NOT interrupt T2');

    // Verify queue contents and order [A, B] are completely untouched!
    const queueList = await app.inject({
      method: 'GET',
      url: `/api/sessions/${encodeURIComponent(resolvedSessionId)}/queue`,
      headers: { authorization: `Bearer ${journal.token}` },
    });
    assert.equal(queueList.statusCode, 200);
    const items = (queueList.json() as { items: Array<{ id: string }> }).items;
    assert.deepEqual(
      items.map((i) => i.id),
      [queuedA.queuedId, queuedB.queuedId],
    );

    // E03: Now T2 becomes steerable -> sendNow with matching steer(T2) succeeds!
    steerableTurnId = 'turn-T2';
    const steerOk = await app.inject({
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(resolvedSessionId)}/queue/${encodeURIComponent(queuedA.queuedId)}/send-now`,
      headers: { authorization: `Bearer ${journal.token}` },
      payload: { intent: { mode: 'steer', turnId: 'turn-T2' } },
    });
    assert.equal(steerOk.statusCode, 200);
    const steerResult = steerOk.json() as { mode: string; receipt?: { turnId?: string } };
    assert.equal(steerResult.mode, 'steered');
    assert.equal(steerResult.receipt?.turnId, 'real-steer-turn-1');

    // Check lifecycle events: steer attempt has distinct requestId S != submissionA,
    // stable submissionId === submissionA, and trusted principalId === 'admin'!
    const steerDelivered = lifecycleEvents.find(
      (ev) => ev.phase === 'delivered' && ev.delivery === 'steer',
    );
    assert.ok(steerDelivered, 'expected steer delivered lifecycle event');
    assert.equal(steerDelivered.submissionId, submissionA);
    assert.notEqual(steerDelivered.requestId, submissionA);
    assert.equal(steerDelivered.principalId, 'admin');

    // Replay original submissionA -> MUST return authoritative receipt with real turnId!
    const replayA = await app.inject({
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(resolvedSessionId)}/messages`,
      headers: { authorization: `Bearer ${journal.token}` },
      payload: { text: 'queued A', requestId: submissionA, queueIfBusy: true },
    });
    assert.equal(replayA.statusCode, 200);
    const replayReceipt = replayA.json() as { turnId?: string };
    assert.equal(
      replayReceipt.turnId,
      'real-steer-turn-1',
      'replaying completed queue submission must return real persisted turnId, never synthetic',
    );

    await app.close();
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

// ============================================================================
// E05 + E06: Remote device late online & Broker reconnect reconcile dispatching
// ============================================================================
test('E05/E06: remote device late online and broker reconnect automatically reconcile dispatching rows and drain item B', async () => {
  const dir = makeTempDir('pier-t75-e05-');
  try {
    const journal = new SendJournal(dir);
    const journalStorage = asJournalStorage(journal);
    const store = journal.sessionQueue as SqliteSessionQueueStore;
    const deviceId = randomUUID();
    const remoteSessionId = `device.${deviceId}.claude.0123456789abcdef01234567.s-remote`;
    const localSessionId = 'claude.0123456789abcdef01234567.s-local';
    let nodeOnline = false;
    let remoteDeliveredCount = 0;
    let localDeliveredCount = 0;

    // Pre-populate item A (dispatching) and item B (queued) for remote session
    const reqA = randomUUID();
    const reqB = randomUUID();
    await store.enqueue({
      sessionId: remoteSessionId,
      requestId: reqA,
      payload: { text: 'remote A', isHumanSend: true, sender: { kind: 'user' }, digest: 'da' },
    });
    await store.enqueue({
      sessionId: remoteSessionId,
      requestId: reqB,
      payload: { text: 'remote B', isHumanSend: true, sender: { kind: 'user' }, digest: 'db' },
    });
    const claimedA = await store.claimNext(remoteSessionId);
    assert.ok(claimedA);

    // Pre-populate local item C (dispatching) and item D (queued) for broker reconnect test
    const reqC = randomUUID();
    const reqD = randomUUID();
    await store.enqueue({
      sessionId: localSessionId,
      requestId: reqC,
      payload: { text: 'local C', isHumanSend: true, sender: { kind: 'user' }, digest: 'dc' },
    });
    await store.enqueue({
      sessionId: localSessionId,
      requestId: reqD,
      payload: { text: 'local D', isHumanSend: true, sender: { kind: 'user' }, digest: 'dd' },
    });
    const claimedC = await store.claimNext(localSessionId);
    assert.ok(claimedC);

    // Record local C as completed in journal (simulating broker completed it before reconnect)
    await journal.dispatch(
      localSessionId,
      'local C',
      reqC,
      async () => ({ nativeId: 's-local', sessionId: localSessionId, turnId: 'turn-c-done' }),
      { cwd: dir, kind: 'message', identitySettings: null },
    );

    const statusListeners = new Set<(ev: { deviceId: string; online: boolean }) => void>();
    const brokerReconnectListeners = new Set<() => void>();

    const fakeHub = {
      onDeviceStatusChange(fn: (ev: { deviceId: string; online: boolean }) => void) {
        statusListeners.add(fn);
        return () => statusListeners.delete(fn);
      },
      store: {
        get: async () => undefined,
        operationRoute: async () => undefined,
      },
    } as unknown as DeviceHub;

    const fakeService = Object.create(FederatedService.prototype) as FederatedService;
    (fakeService as unknown as Record<string, unknown>).remoteOperation = async (
      id: string,
    ): Promise<Operation | undefined> => {
      if (!nodeOnline) throw new PierError('device_offline', 'offline', 503);
      if (id === reqA) {
        return {
          requestId: reqA,
          sessionId: remoteSessionId,
          cwd: dir,
          kind: 'message',
          state: 'completed',
          recordedAt: new Date().toISOString(),
          receipt: { nativeId: 's-remote', sessionId: remoteSessionId, turnId: 'turn-a-done' },
        };
      }
      return undefined;
    };
    (fakeService as unknown as Record<string, unknown>).read = async (
      id: string,
    ): Promise<Detail> => {
      if (id === remoteSessionId && !nodeOnline) {
        throw new PierError('device_offline', 'offline', 503);
      }
      return {
        session: {
          id,
          nativeId: id.endsWith('s-remote') ? 's-remote' : 's-local',
          agent: 'claude',
          title: 'test',
          cwd: dir,
          updatedAt: new Date().toISOString(),
          activity: { state: 'idle' },
        },
        access: { mode: 'reply' },
        acceptsImages: false,
        messages: [],
      };
    };
    (fakeService as unknown as Record<string, unknown>).dispatchRemote = async (
      _id: string,
      _kind: string,
      reqId: string,
    ) => {
      remoteDeliveredCount += 1;
      return { nativeId: 's-remote', sessionId: remoteSessionId, turnId: `turn-remote-${reqId}` };
    };
    (fakeService as unknown as Record<string, unknown>).prepareSend = async (id: string) => ({
      cwd: dir,
      agent: 'claude' as const,
      deliver: async () => {
        localDeliveredCount += 1;
        return {
          nativeId: 's-local',
          sessionId: id,
          turnId: `turn-local-${localDeliveredCount}`,
        };
      },
    });

    const noopEvents = {
      subscribe: () => () => {},
      notifyDirectoryChange: async () => {},
      trackedScope: async () => undefined,
    } as unknown as EventStorage;

    const manager = new SessionQueueManager({
      store,
      service: fakeService,
      hub: fakeHub,
      journal: journalStorage,
      events: noopEvents,
      eventBus: createMemoryHubEventBus(),
      directory: { read: async () => ({ sessions: [], issues: [] }) } as never,
      providerStore: {} as never,
      routingService: { assertSessionMessageAllowed: async () => {} } as never,
      enforceMessagePermissionCeiling: async (_sid, s) => ({ settings: s }),
      applySendPromptContributors: async ({ text }) => ({ text, onDelivered: [] }),
      emitHumanSend: () => {},
      humanSendLifecycleListeners: new Set(),
      readRecordedOperation: async (id) => journalStorage.operation(id),
      onBrokerReconnected: (fn) => {
        brokerReconnectListeners.add(fn);
        return () => brokerReconnectListeners.delete(fn);
      },
      isDraining: () => false,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });

    // Start while remote node is offline -> A stays dispatching (device_offline)
    await manager.start();
    assert.equal((await store.findByRequestId(reqA))?.status, 'dispatching');
    assert.equal((await store.findByRequestId(reqB))?.status, 'queued');
    // Local C was already reconciled at startup
    assert.equal((await store.findByRequestId(reqC))?.status, 'delivered');

    // E05: Remote node comes online later -> automatically reconciles A and drains B!
    nodeOnline = true;
    for (const fn of statusListeners) fn({ deviceId, online: true });

    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const rowB = await store.findByRequestId(reqB);
      if (rowB?.status === 'delivered') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const finalA = await store.findByRequestId(reqA);
    const finalB = await store.findByRequestId(reqB);
    assert.equal(finalA?.status, 'delivered');
    assert.equal(finalA?.payload.receipt?.turnId, 'turn-a-done');
    assert.equal(finalB?.status, 'delivered');
    assert.equal(remoteDeliveredCount, 1, 'only B should be dispatched; A must not be double-sent');

    // E06: Trigger broker reconnect -> reconciles stuck local dispatching item E and drains queued item F
    const reqE = randomUUID();
    const reqF = randomUUID();
    await store.enqueue({
      sessionId: localSessionId,
      requestId: reqE,
      payload: { text: 'local E', isHumanSend: true, sender: { kind: 'user' }, digest: 'de' },
    });
    await store.enqueue({
      sessionId: localSessionId,
      requestId: reqF,
      payload: { text: 'local F', isHumanSend: true, sender: { kind: 'user' }, digest: 'df' },
    });
    const claimedE = await store.claimNext(localSessionId);
    assert.ok(claimedE);
    await journal.dispatch(
      localSessionId,
      'local E',
      reqE,
      async () => ({ nativeId: 's-local', sessionId: localSessionId, turnId: 'turn-e-done' }),
      { cwd: dir, kind: 'message', identitySettings: null },
    );
    for (const fn of brokerReconnectListeners) fn();
    const deadline2 = Date.now() + 3000;
    while (Date.now() < deadline2) {
      const rowF = await store.findByRequestId(reqF);
      if (rowF?.status === 'delivered') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal((await store.findByRequestId(reqE))?.status, 'delivered');
    assert.equal((await store.findByRequestId(reqF))?.status, 'delivered');

    manager.close();
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// E07: PG 30s lease expiry notifies reconciled listener and advances queue B without resending A
// ============================================================================
test('E07: PG lease expiry emits onOperationReconciled(unknown), marks A failed without resend, and drains B', async () => {
  const dir = makeTempDir('pier-t75-e07-');
  const db = new PGlite();
  const executor: SqlExecutor = {
    async query<Row extends Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
      return db.query<Row>(sql, params?.slice());
    },
  };
  const pgStorage = createPostgresHubStorage({
    name: 't75-e07',
    stateDir: dir,
    schema: 't75_e07',
    executor,
  });
  await pgStorage.init();
  try {
    const pgJournal = pgStorage.journal;
    const store = pgJournal.sessionQueue!;
    const sessionId = 'claude.local.s-pg-e07';
    const reqA = randomUUID();
    const reqB = randomUUID();

    await store.enqueue({
      sessionId,
      requestId: reqA,
      payload: { text: 'pg A', isHumanSend: true, sender: { kind: 'user' }, digest: 'pga' },
    });
    await store.enqueue({
      sessionId,
      requestId: reqB,
      payload: { text: 'pg B', isHumanSend: true, sender: { kind: 'user' }, digest: 'pgb' },
    });
    const claimedA = await store.claimNext(sessionId);
    assert.ok(claimedA);

    // Insert a submitted journal send row owned by a dead peer whose lease already expired
    const expiredAt = Date.now() - 5_000;
    await executor.query(
      `INSERT INTO "t75_e07".pier_sends (id, session, cwd, kind, digest, state, created, owner_instance_id, lease_expires_at)
       VALUES ($1, $2, $3, 'message', 'dummy-digest', 'submitted', $4, 'dead-peer-instance', $5)`,
      [reqA, sessionId, dir, new Date().toISOString(), expiredAt],
    );

    const reconciledEvents: Array<{ requestId: string; state: string }> = [];
    pgJournal.onOperationReconciled?.((ev) => {
      reconciledEvents.push({ requestId: ev.requestId, state: ev.outcome.state });
    });

    const deliveredTexts: string[] = [];
    const manager = new SessionQueueManager({
      store,
      service: {
        read: async (): Promise<Detail> => ({
          session: {
            id: sessionId,
            nativeId: 's-pg-e07',
            agent: 'claude',
            title: 'PG E07',
            cwd: dir,
            updatedAt: new Date().toISOString(),
            activity: { state: 'idle' },
          },
          access: { mode: 'reply' },
          acceptsImages: false,
          messages: [],
        }),
        prepareSend: async (_sid: string, text: string) => ({
          cwd: dir,
          agent: 'claude' as const,
          deliver: async () => {
            deliveredTexts.push(text);
            return {
              nativeId: 's-pg-e07',
              sessionId,
              turnId: `turn-pg-${deliveredTexts.length}`,
            };
          },
        }),
      } as never,
      journal: pgJournal,
      events: {
        subscribe: () => () => {},
        notifyDirectoryChange: async () => {},
        trackedScope: async () => undefined,
      } as unknown as EventStorage,
      eventBus: createMemoryHubEventBus(),
      directory: { read: async () => ({ sessions: [], issues: [] }) } as never,
      providerStore: {} as never,
      routingService: { assertSessionMessageAllowed: async () => {} } as never,
      enforceMessagePermissionCeiling: async (_sid, s) => ({ settings: s }),
      applySendPromptContributors: async ({ text }) => ({ text, onDelivered: [] }),
      emitHumanSend: () => {},
      humanSendLifecycleListeners: new Set(),
      readRecordedOperation: async (id) => pgJournal.operation(id),
      isDraining: () => false,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });

    await manager.start();
    const active = await pgJournal.hasActiveSend?.(sessionId);
    assert.equal(active, false);
    assert.ok(
      reconciledEvents.some((e) => e.requestId === reqA && e.state === 'unknown'),
      'PG lease expiry MUST emit onOperationReconciled with state=unknown',
    );

    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const rowB = await store.findByRequestId(reqB);
      if (rowB?.status === 'delivered') break;
      await new Promise((r) => setTimeout(r, 25));
    }

    assert.equal((await store.findByRequestId(reqA))?.status, 'failed');
    assert.equal((await store.findByRequestId(reqB))?.status, 'delivered');
    assert.deepEqual(
      deliveredTexts,
      ['pg B'],
      'A (unknown) must NEVER be resent; only B delivered',
    );

    manager.close();
  } finally {
    await pgStorage.close();
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// E08 + E24: Broker contiguous durable ACK & bounded 9,000+ durable spool
// ============================================================================
test('E08: Broker cumulative ACK freezes on durable frame 1 failure and never ACKs past it', async () => {
  const epoch = 'epoch-e08';
  const frame1: BrokerEventEnvelope = {
    epoch,
    seq: 1,
    type: 'native_change',
    agent: 'claude',
    sessionId: 'claude.local.s1',
    change: {
      nativeId: 's1',
      scope: 'session',
      transition: { type: 'turn.completed', turnId: 't1' },
    },
  };
  const frame2: BrokerEventEnvelope = {
    epoch,
    seq: 2,
    type: 'native_change',
    agent: 'claude',
    sessionId: 'claude.local.s1',
    change: {
      nativeId: 's1',
      scope: 'session',
      transition: { type: 'turn.completed', turnId: 't2' },
    },
  };

  let failFirstDurable = true;
  let storedCursor = 0;
  const persistedTransitions: string[] = [];
  const fakeEvents = {
    queueNative: async (_sid: string, transition: { turnId?: string }) => {
      if (failFirstDurable && transition.turnId === 't1') {
        throw new Error('simulated sqlite busy on frame 1');
      }
      persistedTransitions.push(transition.turnId ?? '');
    },
    queueHistory: async () => {},
    advanceBrokerCursor: async (_ep: string, seq: number) => {
      storedCursor = Math.max(storedCursor, seq);
    },
  } as unknown as EventStorage;

  const tracker = new BrokerEventAckTracker();
  tracker.reset(epoch, 0);
  const sentAcks: number[] = [];
  const observers = new Map<string, () => void>([['claude', () => {}]]);
  const hints = new Map();

  // Frame 1 fails persistence
  await assert.rejects(() =>
    dispatchBrokerNotification(
      { method: 'broker.event', event: frame1 },
      {
        epoch,
        ackTracker: tracker,
        isLocalOperation: () => false,
        applyBinding: async () => {},
        applyEvent: async (ev) => {
          await applyBrokerEvent({
            event: ev,
            epoch,
            cursor: storedCursor,
            events: fakeEvents,
            observers,
            hints,
          });
        },
        reconcileOperation: async () => {},
        acknowledgeOperation: () => {},
        releaseTransient: async () => {},
        syncCapabilities: () => {},
        sendAck: (ack) => {
          if (ack.seq !== undefined) sentAcks.push(ack.seq);
        },
      },
    ),
  );
  assert.equal(tracker.isFrozen, true);
  assert.equal(storedCursor, 0);
  assert.equal(sentAcks.length, 0);

  // Frame 2 arrives -> because epoch is frozen at frame 1, frame 2 MUST NOT advance ACK or cursor!
  await dispatchBrokerNotification(
    { method: 'broker.event', event: frame2 },
    {
      epoch,
      ackTracker: tracker,
      isLocalOperation: () => false,
      applyBinding: async () => {},
      applyEvent: async (ev) => {
        await applyBrokerEvent({
          event: ev,
          epoch,
          cursor: storedCursor,
          events: fakeEvents,
          observers,
          hints,
        });
      },
      reconcileOperation: async () => {},
      acknowledgeOperation: () => {},
      releaseTransient: async () => {},
      syncCapabilities: () => {},
      sendAck: (ack) => {
        if (ack.seq !== undefined) sentAcks.push(ack.seq);
      },
    },
  );
  assert.equal(sentAcks.length, 0, 'frame 2 MUST NOT send broker.ack past failed frame 1');
  assert.equal(storedCursor, 0, 'durable cursor MUST NOT advance past failed frame 1');

  // Reconnect/restart: persistence recovers -> replay replays frame 1 & frame 2 contiguously!
  failFirstDurable = false;
  tracker.reset(epoch, storedCursor);
  await replayBrokerSnapshotEvents(tracker, [frame1, frame2], async (ev) => {
    await applyBrokerEvent({
      event: ev,
      epoch,
      cursor: storedCursor,
      events: fakeEvents,
      observers,
      hints,
    });
  });
  assert.equal(tracker.isFrozen, false);
  assert.equal(tracker.ackedSeq, 2);
  assert.equal(storedCursor, 2);
  assert.deepEqual(persistedTransitions, ['t1', 't2']);
});

test('E24: eventBuffer bounds memory under 9,000+ unacked durable frames with zero loss', () => {
  const spoolDir = makeTempDir('pier-t75-e24-spool-');
  try {
    const buf = eventBuffer({
      spoolDir,
      maxMemoryFrames: 512,
      maxMemoryBytes: 512 * 1024,
      spillBatchFrames: 128,
    });
    const total = 9_100;
    for (let seq = 1; seq <= total; seq += 1) {
      buf.push({
        epoch: 'epoch-e24',
        seq,
        type: 'native_change',
        agent: 'claude',
        sessionId: 'claude.local.s1',
        change: {
          nativeId: 's1',
          scope: 'session',
          transition: { type: 'turn.completed', turnId: `t-${seq}` },
        },
      });
    }

    assert.equal(buf.durableCount(), total, 'all 9,100 durable events must be accounted for');
    assert.ok(
      buf.memoryFrames() <= 512,
      `resident memory frames (${buf.memoryFrames()}) must stay <= 512`,
    );
    assert.ok(buf.spilledFrames() >= total - 512, 'excess durable frames must spill to disk');

    const replayed = buf.replay();
    assert.equal(replayed.length, total, 'replay must return every durable frame with zero loss');
    assert.equal(replayed[0]!.seq, 1);
    assert.equal(replayed[total - 1]!.seq, total);

    // Partial ACK removes covered spool files while preserving remaining frames
    buf.acknowledge(5_000);
    assert.equal(buf.replay()[0]!.seq, 5_001);

    // Full ACK drains all memory and removes all spool files
    buf.acknowledge(total);
    assert.equal(buf.durableCount(), 0);
    assert.equal(buf.memoryFrames(), 0);
    assert.equal(buf.spilledFrames(), 0);
    assert.equal(readdirSync(spoolDir).length, 0);

    buf.close();
  } finally {
    rmSync(spoolDir, { recursive: true, force: true });
  }
});

// ============================================================================
// E32: Strict diagnostic allowlist never leaks raw Error.message conversation text
// ============================================================================
test('E32: extractSendFailureFacts strictly allowlists metadata and never leaks raw Error.message', () => {
  const secretMarker = 'SYNTHETIC_CONVERSATION_BODY_MARKER_88421';
  const bearerMarker = 'sk-live-secret-token-99999';

  const bareError = Object.assign(
    new Error(`Unexpected payload: ${secretMarker} Authorization: Bearer ${bearerMarker}`),
    { code: 'ENOSPC', errno: -28, syscall: 'watch' },
  );
  const facts = extractSendFailureFacts(bareError, {
    operationId: 'op-e32-1',
    source: 'claude.local',
  });
  const serialized = JSON.stringify(facts);
  assert.equal(facts.classification, 'resource_exhausted');
  assert.equal(facts.errorCode, 'ENOSPC');
  assert.equal(facts.errno, -28);
  assert.equal(facts.syscall, 'watch');
  assert.equal(facts.operationId, 'op-e32-1');
  assert.equal(facts.source, 'claude.local');
  assert.ok(!serialized.includes(secretMarker), 'must NEVER leak arbitrary Error.message text');
  assert.ok(!serialized.includes(bearerMarker), 'must NEVER leak credentials');

  // Non-Error primitive thrown with sensitive text
  const primitiveFacts = extractSendFailureFacts(`raw conversation leak ${secretMarker}`);
  assert.ok(!JSON.stringify(primitiveFacts).includes(secretMarker));
  assert.equal(primitiveFacts.errorName, 'UnknownFailure');

  // PierError preserves controlled code and httpStatus without raw user text
  const pierErr = new PierError('send_failed', `contains ${secretMarker}`, 502);
  const pierFacts = extractSendFailureFacts(pierErr);
  assert.equal(pierFacts.errorCode, 'send_failed');
  assert.equal(pierFacts.httpStatus, 502);
  assert.ok(!JSON.stringify(pierFacts).includes(secretMarker));

  // Verify sink receives sanitized facts
  const captured: SendFailureFacts[] = [];
  const prev = setSendFailureDiagnosticSink((f) => captured.push(f));
  try {
    reportSendFailureDiagnostic(bareError, { operationId: 'op-sink-1' });
    assert.equal(captured.length, 1);
    assert.ok(!JSON.stringify(captured[0]).includes(secretMarker));
  } finally {
    setSendFailureDiagnosticSink(prev);
  }
});
