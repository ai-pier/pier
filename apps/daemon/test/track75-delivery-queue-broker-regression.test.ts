import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
import {
  computeLegacyQueueRequestDigest,
  computeQueueRequestDigest,
  type SessionQueueStore,
} from '../src/session-queue-types.ts';
import { computeRemoteOperationDigest } from '../src/storage/devices-logic.ts';
import {
  extractSendFailureFacts,
  reportSendFailureDiagnostic,
  setSendFailureDiagnosticSink,
  type SendFailureFacts,
} from '../src/storage/send-failure-diagnostics.ts';
import {
  applyBrokerAttachmentState,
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

// ============================================================================
// R1 Adversarial Regressions (P1-1..P1-6 + P2-1..P2-5)
// ============================================================================
test('R1 P1-1: online recovery skips in-flight sendNow owned by this process before Journal entry', async () => {
  const dir = makeTempDir('pier-t75-r1-p1-1-');
  try {
    const journal = new SendJournal(dir);
    const journalStorage = asJournalStorage(journal);
    const store = journal.sessionQueue as SqliteSessionQueueStore;
    const sessionId = 'claude.0123456789abcdef01234567.s-inflight';
    const reqId = randomUUID();
    let releasePromptContributor!: () => void;
    const promptContributorEntered = new Promise<void>((resolve) => {
      // resolved when applySendPromptContributors is called
      void resolve;
    });
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    const promptGate = new Promise<void>((resolve) => {
      releasePromptContributor = resolve;
    });
    let nativeSends = 0;

    const { row } = await store.enqueue({
      sessionId,
      requestId: reqId,
      payload: {
        text: 'hello inflight',
        isHumanSend: true,
        sender: { kind: 'user' },
        digest: 'd1',
      },
    });

    const manager = new SessionQueueManager({
      store,
      service: {
        read: async (): Promise<Detail> => ({
          session: {
            id: sessionId,
            nativeId: 's-inflight',
            agent: 'claude',
            title: 'Inflight',
            cwd: dir,
            updatedAt: new Date().toISOString(),
            activity: { state: 'idle' },
          },
          access: { mode: 'reply' },
          acceptsImages: false,
          messages: [],
        }),
        prepareSend: async () => ({
          cwd: dir,
          agent: 'claude' as const,
          deliver: async () => {
            nativeSends += 1;
            return { nativeId: 's-inflight', sessionId, turnId: `turn-${nativeSends}` };
          },
        }),
      } as never,
      journal: journalStorage,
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
      applySendPromptContributors: async ({ text }) => {
        enteredResolve();
        await promptGate;
        return { text, onDelivered: [] };
      },
      emitHumanSend: () => {},
      humanSendLifecycleListeners: new Set(),
      readRecordedOperation: async (id) => journalStorage.operation(id),
      isDraining: () => false,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    void promptContributorEntered;
    await manager.start();

    // Start sendNow (claims row into dispatching, pauses in applySendPromptContributors BEFORE journal!)
    const sendNowPromise = manager.sendNow(sessionId, row.id, { mode: 'direct' });
    await entered;

    // Trigger online recovery while sendNow is in-flight before journal -> MUST NOT requeue!
    await manager.reconcileDispatchingLocal();
    const midRow = await store.findById(sessionId, row.id);
    assert.equal(
      midRow?.status,
      'dispatching',
      'in-flight sendNow MUST NOT be reclaimed to queued',
    );

    // Cancel while dispatching must still be rejected
    assert.equal(await store.cancel(sessionId, row.id), 'already_dispatching');

    // Release prompt contributor -> completes exactly once!
    releasePromptContributor();
    const res = await sendNowPromise;
    assert.equal(res.mode, 'dispatched');
    assert.equal(nativeSends, 1);
    assert.equal((await store.findById(sessionId, row.id))?.status, 'delivered');

    manager.close();
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R1 P1-2 & P1-6 (SQLite + PGlite): attempt-guarded CAS prevents stale v1 clobbering v2 and legacy v1 digest replays cleanly', async () => {
  const runChecks = async (store: SessionQueueStore, label: string) => {
    const sessionId = 'claude.0123456789abcdef01234567.s-cas';
    const reqId = randomUUID();
    const enq = await store.enqueue({
      sessionId,
      requestId: reqId,
      payload: { text: 'cas msg', isHumanSend: true, sender: { kind: 'user' }, digest: 'dcas' },
    });

    // Claim attempt 1 (S1, v1)
    const c1 = await store.claimById(sessionId, enq.row.id, 'op-s1');
    assert.equal(c1.outcome, 'claimed');
    assert.equal(c1.row.payload.attemptVersion, 1);

    // Requeue attempt 1 cleanly with matching guard, then claim attempt 2 (S2, v2)
    assert.equal(
      await store.requeue(enq.row.id, { attemptOperationId: 'op-s1', attemptVersion: 1 }),
      true,
      `${label}: matching v1 requeue must succeed`,
    );
    const c2 = await store.claimById(sessionId, enq.row.id, 'op-s2');
    assert.equal(c2.outcome, 'claimed');
    assert.equal(c2.row.payload.attemptVersion, 2);

    // Stale (S1, v1) late failure / requeue / delivery MUST be rejected!
    assert.equal(
      await store.markFailed(enq.row.id, 'send_failed', 'late s1 fail', {
        attemptOperationId: 'op-s1',
        attemptVersion: 1,
      }),
      false,
      `${label}: stale v1 markFailed must not overwrite v2`,
    );
    assert.equal(
      await store.requeue(enq.row.id, { attemptOperationId: 'op-s1', attemptVersion: 1 }),
      false,
      `${label}: stale v1 requeue must not overwrite v2`,
    );
    assert.equal(
      await store.markDelivered(
        enq.row.id,
        { nativeId: 's-cas', turnId: 'stale-t1' },
        { attemptOperationId: 'op-s1', attemptVersion: 1 },
      ),
      false,
      `${label}: stale v1 markDelivered must not overwrite v2`,
    );
    assert.equal((await store.findById(sessionId, enq.row.id))?.status, 'dispatching');

    // Matching (S2, v2) markDelivered succeeds!
    assert.equal(
      await store.markDelivered(
        enq.row.id,
        { nativeId: 's-cas', turnId: 'real-t2' },
        { attemptOperationId: 'op-s2', attemptVersion: 2 },
      ),
      true,
      `${label}: matching v2 markDelivered must succeed`,
    );
    const finalRow = await store.findById(sessionId, enq.row.id);
    assert.equal(finalRow?.status, 'delivered');
    assert.equal(finalRow?.payload.receipt?.turnId, 'real-t2');

    // P1-6: Pre-upgrade legacy digest with { model: 'm' } (explicit null fields) replays cleanly!
    const legacyReqId = randomUUID();
    const legacyInput = { text: 'legacy settings msg', settings: { model: 'm' } };
    const oldDigest = computeLegacyQueueRequestDigest(legacyInput);
    const newDigest = computeQueueRequestDigest(legacyInput);
    assert.notEqual(oldDigest, newDigest);
    await store.enqueue({
      sessionId,
      requestId: legacyReqId,
      payload: {
        text: legacyInput.text,
        settings: legacyInput.settings,
        isHumanSend: true,
        sender: { kind: 'user' },
        digest: oldDigest,
      },
    });
    // Replay with new digest + legacyDigest -> idempotent hit, zero 409!
    const replay = await store.enqueue({
      sessionId,
      requestId: legacyReqId,
      legacyDigest: oldDigest,
      payload: {
        text: legacyInput.text,
        settings: legacyInput.settings,
        isHumanSend: true,
        sender: { kind: 'user' },
        digest: newDigest,
      },
    });
    assert.equal(replay.deduplicated, true, `${label}: legacy digest replay must deduplicate`);

    // Mutating disallowedTools on legacy row MUST still reject with 409 request_conflict!
    const mutatedInput = {
      text: legacyInput.text,
      settings: { model: 'm', disallowedTools: ['Edit'] },
    };
    await assert.rejects(
      () =>
        store.enqueue({
          sessionId,
          requestId: legacyReqId,
          legacyDigest: computeLegacyQueueRequestDigest(mutatedInput),
          payload: {
            text: mutatedInput.text,
            settings: mutatedInput.settings,
            isHumanSend: true,
            sender: { kind: 'user' },
            digest: computeQueueRequestDigest(mutatedInput),
          },
        }),
      (err: unknown) => err instanceof PierError && err.code === 'request_conflict',
      `${label}: mutating disallowedTools on legacy row must still throw request_conflict`,
    );
  };

  // SQLite
  const sqliteDir = makeTempDir('pier-t75-r1-sqlite-');
  try {
    const j = new SendJournal(sqliteDir);
    await runChecks(j.sessionQueue as SqliteSessionQueueStore, 'sqlite');
    j.close();
  } finally {
    rmSync(sqliteDir, { recursive: true, force: true });
  }

  // PGlite
  const pgDir = makeTempDir('pier-t75-r1-pg-');
  const db = new PGlite();
  const executor: SqlExecutor = {
    async query<Row extends Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
      return db.query<Row>(sql, params?.slice());
    },
  };
  const pgStorage = createPostgresHubStorage({
    name: 't75-r1-pg',
    stateDir: pgDir,
    schema: 't75_r1_pg',
    executor,
  });
  await pgStorage.init();
  try {
    await runChecks(pgStorage.journal.sessionQueue!, 'postgres');
  } finally {
    await pgStorage.close();
    await db.close();
    rmSync(pgDir, { recursive: true, force: true });
  }
});

test('R1 P1-3, P1-4, P2-1: Broker epoch switch resets cursor before replay, durableSeq gap & queueHistory failure freeze ACK', async () => {
  // P1-3: Epoch A had cursor=8; switching to new Epoch B with seq 1,2 MUST persist B1 & B2 before ACKing B2!
  const persistedTurns: string[] = [];
  let clientCursor = 8; // stale cursor from previous epoch A
  const acksSent: Array<{ epoch: string; seq: number }> = [];
  const tracker = new BrokerEventAckTracker();
  tracker.reset('epoch-A', 8);

  const b1: BrokerEventEnvelope = {
    epoch: 'epoch-B',
    seq: 1,
    durableSeq: 1,
    type: 'native_change',
    agent: 'claude',
    sessionId: 'claude.local.s1',
    change: {
      nativeId: 's1',
      scope: 'session',
      transition: { type: 'turn.completed', turnId: 'b1' },
    },
  };
  const b2: BrokerEventEnvelope = {
    epoch: 'epoch-B',
    seq: 2,
    durableSeq: 2,
    type: 'native_change',
    agent: 'claude',
    sessionId: 'claude.local.s1',
    change: {
      nativeId: 's1',
      scope: 'session',
      transition: { type: 'turn.completed', turnId: 'b2' },
    },
  };

  const fakeEvents = {
    brokerCursor: async () => 0,
    queueNative: async (_sid: string, t: { turnId?: string }) => {
      persistedTurns.push(t.turnId ?? '');
    },
    queueHistory: async () => {},
    advanceBrokerCursor: async () => {},
  } as unknown as EventStorage;

  const finalSeq = await applyBrokerAttachmentState({
    snapshot: {
      epoch: 'epoch-B',
      brokerVersion: '0.0.0-test',
      bindings: [],
      bindingMutations: [],
      activeOperations: [],
      settledOperations: [],
      replayEvents: [b1, b2],
      pendingUpgrade: false,
      reloadRecommended: false,
    },
    journal: { applyRuntimeBinding: async () => {} } as never,
    events: fakeEvents,
    ackTracker: tracker,
    setCursor: (c) => {
      clientCursor = c;
    },
    isOperationActive: () => false,
    reconcile: async () => {},
    releaseTransient: async () => {},
    applyEvent: async (ev) => {
      clientCursor = await applyBrokerEvent({
        event: ev,
        epoch: 'epoch-B',
        cursor: clientCursor,
        events: fakeEvents,
        observers: new Map(),
        hints: new Map(),
      });
    },
    sendAttachAck: async (ack) => {
      acksSent.push({ epoch: ack.epoch, seq: ack.seq });
    },
  });
  assert.equal(finalSeq, 2);
  assert.deepEqual(persistedTurns, ['b1', 'b2'], 'epoch B1 & B2 must both persist before ACK');
  assert.deepEqual(acksSent, [{ epoch: 'epoch-B', seq: 2 }]);

  // P1-4: Durable gap (durableSeq 2 -> 4, skipping missing 3) freezes ACK so 3 is never ACKed away!
  const gapTracker = new BrokerEventAckTracker();
  gapTracker.reset('epoch-gap', 0);
  const gapAcks: number[] = [];
  const d1: BrokerEventEnvelope = { ...b1, epoch: 'epoch-gap', seq: 1, durableSeq: 1 };
  const d2: BrokerEventEnvelope = { ...b2, epoch: 'epoch-gap', seq: 2, durableSeq: 2 };
  const d4: BrokerEventEnvelope = {
    epoch: 'epoch-gap',
    seq: 4,
    durableSeq: 4, // durableSeq 3 missing!
    type: 'native_change',
    agent: 'claude',
    sessionId: 'claude.local.s1',
    change: {
      nativeId: 's1',
      scope: 'session',
      transition: { type: 'turn.completed', turnId: 'd4' },
    },
  };
  for (const ev of [d1, d2, d4]) {
    await dispatchBrokerNotification(
      { method: 'broker.event', event: ev },
      {
        epoch: 'epoch-gap',
        ackTracker: gapTracker,
        isLocalOperation: () => false,
        applyBinding: async () => {},
        applyEvent: async () => {},
        reconcileOperation: async () => {},
        acknowledgeOperation: () => {},
        releaseTransient: async () => {},
        syncCapabilities: () => {},
        sendAck: (ack) => {
          if (ack.seq !== undefined) gapAcks.push(ack.seq);
        },
      },
    );
  }
  assert.equal(gapTracker.isFrozen, true, 'durableSeq gap 2 -> 4 must freeze cumulative ACK');
  assert.deepEqual(gapAcks, [1, 2], 'must never ACK seq 4 across missing durableSeq 3');

  // P2-1: changedTurn / historyRewritten (queueHistory failure on frame 1) also freezes ACK!
  const histTracker = new BrokerEventAckTracker();
  histTracker.reset('epoch-hist', 0);
  const histAcks: number[] = [];
  const h1: BrokerEventEnvelope = {
    epoch: 'epoch-hist',
    seq: 1,
    durableSeq: 1,
    type: 'native_change',
    agent: 'claude',
    sessionId: 'claude.local.s1',
    change: { nativeId: 's1', scope: 'messages', changedTurn: 'turn-h1' },
  };
  const h2: BrokerEventEnvelope = {
    epoch: 'epoch-hist',
    seq: 2,
    durableSeq: 2,
    type: 'native_change',
    agent: 'claude',
    sessionId: 'claude.local.s1',
    change: { nativeId: 's1', scope: 'messages', historyRewritten: true },
  };
  const failingHistoryEvents = {
    queueNative: async () => {},
    queueHistory: async () => {
      throw new Error('simulated queueHistory failure');
    },
    advanceBrokerCursor: async () => {},
  } as unknown as EventStorage;

  await assert.rejects(() =>
    dispatchBrokerNotification(
      { method: 'broker.event', event: h1 },
      {
        epoch: 'epoch-hist',
        ackTracker: histTracker,
        isLocalOperation: () => false,
        applyBinding: async () => {},
        applyEvent: async (ev) => {
          await applyBrokerEvent({
            event: ev,
            epoch: 'epoch-hist',
            cursor: 0,
            events: failingHistoryEvents,
            observers: new Map(),
            hints: new Map(),
          });
        },
        reconcileOperation: async () => {},
        acknowledgeOperation: () => {},
        releaseTransient: async () => {},
        syncCapabilities: () => {},
        sendAck: (ack) => {
          if (ack.seq !== undefined) histAcks.push(ack.seq);
        },
      },
    ),
  );
  assert.equal(histTracker.isFrozen, true, 'queueHistory failure on changedTurn must freeze ACK');
  await dispatchBrokerNotification(
    { method: 'broker.event', event: h2 },
    {
      epoch: 'epoch-hist',
      ackTracker: histTracker,
      isLocalOperation: () => false,
      applyBinding: async () => {},
      applyEvent: async () => {},
      reconcileOperation: async () => {},
      acknowledgeOperation: () => {},
      releaseTransient: async () => {},
      syncCapabilities: () => {},
      sendAck: (ack) => {
        if (ack.seq !== undefined) histAcks.push(ack.seq);
      },
    },
  );
  assert.equal(histAcks.length, 0, 'frame 2 must not advance ACK after queueHistory failure');
});

test('R1 P1-5 & P2-3: dynamic prompt replay never re-runs onDelivered and deduplicated queue replay never re-emits lifecycle', async () => {
  const dir = makeTempDir('pier-t75-r1-p1-5-');
  const workDir = makeTempDir('pier-t75-r1-p1-5-work-');
  try {
    const journal = new SendJournal(dir);
    const nativeId = 's-p1-5';
    let activityState: 'idle' | 'running' = 'idle';
    let hintVersion = 0;
    const deliveredHints: string[] = [];
    const lifecycleEvents: HumanSendLifecycleEvent[] = [];

    const adapter: Adapter = {
      agent: 'claude',
      list: async () => [makeNativeSession(nativeId, workDir, activityState)],
      lookup: async () => makeNativeSession(nativeId, workDir, activityState),
      read: async (): Promise<Detail> => ({
        session: {
          id: `claude-local.${nativeId}`,
          nativeId,
          agent: 'claude',
          title: 'P1-5',
          cwd: workDir,
          updatedAt: new Date().toISOString(),
          activity: { state: activityState },
        },
        access: { mode: 'reply' },
        acceptsImages: false,
        messages: [],
      }),
      send: async () => ({ nativeId, turnId: 'turn-p1-5-1' }),
    };

    const service = new PierService(
      [{ source: 'claude-local', label: 'local', adapter }],
      () => true,
    );
    const sessionId = (await service.list()).sessions[0]!.id;
    const app = buildServer({
      service,
      journal,
      plugins: [
        {
          protocolVersion: pluginProtocolVersion,
          id: 'test-hint-contributor',
          name: 'Test Hint Contributor',
          version: '0.0.1',
          server(ctx) {
            ctx.onHumanSendLifecycle((ev) => lifecycleEvents.push(ev));
            ctx.registerSendPromptContributor(({ text }) => {
              hintVersion += 1;
              const v = `hint-${hintVersion}`;
              return {
                text: `${text}\n<hint>${v}</hint>`,
                onDelivered: () => {
                  deliveredHints.push(v);
                },
              };
            });
          },
        },
      ],
    });
    await app.ready();

    // First send -> executes hint-1 onDelivered
    const reqId = randomUUID();
    const res1 = await app.inject({
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
      headers: { authorization: `Bearer ${journal.token}` },
      payload: { text: 'dynamic replay test', requestId: reqId },
    });
    assert.equal(res1.statusCode, 200);
    assert.deepEqual(deliveredHints, ['hint-1']);

    // Replay with same requestId while contributor now produces hint-2 -> MUST NOT run hint-2 onDelivered!
    const res2 = await app.inject({
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
      headers: { authorization: `Bearer ${journal.token}` },
      payload: { text: 'dynamic replay test', requestId: reqId },
    });
    assert.equal(res2.statusCode, 200);
    assert.deepEqual(
      deliveredHints,
      ['hint-1'],
      'replay must never invoke undelivered hint-2 onDelivered',
    );

    // P2-3: Deduplicated queue replay must NOT emit duplicate lifecycle events
    activityState = 'running';
    lifecycleEvents.length = 0;
    const qReqId = randomUUID();
    const q1 = await app.inject({
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
      headers: { authorization: `Bearer ${journal.token}` },
      payload: { text: 'queued dedup', requestId: qReqId, queueIfBusy: true },
    });
    assert.equal(q1.statusCode, 200);
    const countAfterFirst = lifecycleEvents.length;
    assert.ok(countAfterFirst > 0);

    const q2 = await app.inject({
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
      headers: { authorization: `Bearer ${journal.token}` },
      payload: { text: 'queued dedup', requestId: qReqId, queueIfBusy: true },
    });
    assert.equal(q2.statusCode, 200);
    assert.equal(
      lifecycleEvents.length,
      countAfterFirst,
      'deduplicated queue replay must not emit duplicate lifecycle events',
    );

    await app.close();
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('R1 P2-2 (PGlite): late authoritative completed receipt upgrades delivery_unknown failed row to delivered', async () => {
  const dir = makeTempDir('pier-t75-r1-p2-2-');
  const db = new PGlite();
  const executor: SqlExecutor = {
    async query<Row extends Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
      return db.query<Row>(sql, params?.slice());
    },
  };
  const pgStorage = createPostgresHubStorage({
    name: 't75-p2-2',
    stateDir: dir,
    schema: 't75_p2_2',
    executor,
  });
  await pgStorage.init();
  try {
    const store = pgStorage.journal.sessionQueue!;
    const sessionId = 'claude.0123456789abcdef01234567.s-p2-2';
    const reqId = randomUUID();
    const { row } = await store.enqueue({
      sessionId,
      requestId: reqId,
      payload: {
        text: 'late receipt',
        isHumanSend: true,
        sender: { kind: 'user' },
        digest: 'dp22',
      },
    });
    const claimed = await store.claimNext(sessionId);
    assert.ok(claimed);
    // Lease expiry marks row failed with delivery_unknown
    assert.equal(
      await store.markFailed(row.id, 'delivery_unknown', 'lease expired', {
        attemptOperationId: reqId,
        attemptVersion: claimed.payload.attemptVersion,
      }),
      true,
    );
    assert.equal((await store.findById(sessionId, row.id))?.status, 'failed');

    // Late authoritative completed receipt upgrades failed(delivery_unknown) -> delivered!
    const upgraded = await store.markDelivered(
      row.id,
      { nativeId: 's-p2-2', sessionId, turnId: 'late-real-turn' },
      { attemptOperationId: reqId, attemptVersion: claimed.payload.attemptVersion },
      { allowUpgradeFromUnknownFailed: true },
    );
    assert.equal(upgraded, true);
    const finalRow = await store.findById(sessionId, row.id);
    assert.equal(finalRow?.status, 'delivered');
    assert.equal(finalRow?.payload.receipt?.turnId, 'late-real-turn');
  } finally {
    await pgStorage.close();
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R1 P2-4 & P2-5: remote digest normalizes disallowedTools order and multiline Error.message never leaks into stackFrames', () => {
  // P2-4: Hub remote operation digest normalizes disallowedTools identically to local Journal
  const dA = computeRemoteOperationDigest('dev-1', 'claude.s1', 'message', {
    text: 'hello',
    settings: { disallowedTools: ['Write', 'Edit', 'Edit'] },
  });
  const dB = computeRemoteOperationDigest('dev-1', 'claude.s1', 'message', {
    text: 'hello',
    settings: { disallowedTools: ['Edit', 'Write'] },
  });
  const dC = computeRemoteOperationDigest('dev-1', 'claude.s1', 'message', {
    text: 'hello',
    settings: { disallowedTools: ['Bash'] },
  });
  assert.equal(dA, dB, 'reordered/duplicate disallowedTools must hash identically on Hub');
  assert.notEqual(dA, dC, 'different disallowedTools must conflict on Hub');

  // P2-5: Multiline Error.message starting with "    at SYNTHETIC_PRIVATE_BODY" MUST NOT leak into stackFrames
  const privateMarker = 'SYNTHETIC_PRIVATE_BODY_LEAK_7741';
  const multilineErr = new Error(`first line\n    at ${privateMarker}\n    at another fake frame`);
  const facts = extractSendFailureFacts(multilineErr);
  const json = JSON.stringify(facts);
  assert.ok(
    !json.includes(privateMarker),
    'multiline Error.message must never leak into stackFrames',
  );
  assert.ok(!json.includes('another fake frame'));
  assert.ok(
    facts.stackFrames.every((frame) => /:\d+:\d+\)?$/.test(frame)),
    'every retained stack frame must have a real file:line:col location',
  );
});

// ============================================================================
// R2 Final Edge-Case Regressions (P1-1, P2-2, P1-5, P1-4)
// ============================================================================
test('R2 P1-1: direct claim registers activeAttempts before notifyQueueChanged AND PG claimLeaseUntil protects peer instance', async () => {
  // Part A: single-instance direct claim paused during notifyQueueChanged() -> online recovery must NOT reclaim!
  const sqliteDir = makeTempDir('pier-t75-r2-p1-1a-');
  try {
    const journal = new SendJournal(sqliteDir);
    const journalStorage = asJournalStorage(journal);
    const store = journal.sessionQueue as SqliteSessionQueueStore;
    const sessionId = 'claude.0123456789abcdef01234567.s-r2-notify';
    const reqId = randomUUID();
    const { row } = await store.enqueue({
      sessionId,
      requestId: reqId,
      payload: {
        text: 'direct notify window',
        isHumanSend: true,
        sender: { kind: 'user' },
        digest: 'dr2',
      },
    });

    let enteredNotifyResolve!: () => void;
    const enteredNotify = new Promise<void>((r) => {
      enteredNotifyResolve = r;
    });
    let releaseNotify!: () => void;
    const notifyGate = new Promise<void>((r) => {
      releaseNotify = r;
    });
    let notifyIntercepted = false;
    let sends = 0;

    const manager = new SessionQueueManager({
      store,
      service: {
        read: async (): Promise<Detail> => ({
          session: {
            id: sessionId,
            nativeId: 's-r2-notify',
            agent: 'claude',
            title: 'Notify Window',
            cwd: sqliteDir,
            updatedAt: new Date().toISOString(),
            activity: { state: 'idle' },
          },
          access: { mode: 'reply' },
          acceptsImages: false,
          messages: [],
        }),
        prepareSend: async () => ({
          cwd: sqliteDir,
          agent: 'claude' as const,
          deliver: async () => {
            sends += 1;
            return { nativeId: 's-r2-notify', sessionId, turnId: `turn-r2-${sends}` };
          },
        }),
      } as never,
      journal: journalStorage,
      events: {
        subscribe: () => () => {},
        notifyDirectoryChange: async () => {
          if (!notifyIntercepted) {
            notifyIntercepted = true;
            enteredNotifyResolve();
            await notifyGate;
          }
        },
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
      readRecordedOperation: async (id) => journalStorage.operation(id),
      isDraining: () => false,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });

    await manager.start();
    const sendNowPromise = manager.sendNow(sessionId, row.id, { mode: 'direct' });
    await enteredNotify;

    // While paused inside notifyQueueChanged(), online recovery MUST skip this active attempt!
    await manager.reconcileDispatchingLocal();
    assert.equal(
      (await store.findById(sessionId, row.id))?.status,
      'dispatching',
      'direct claim paused in notifyQueueChanged MUST remain dispatching',
    );
    assert.equal(await store.cancel(sessionId, row.id), 'already_dispatching');

    releaseNotify();
    const result = await sendNowPromise;
    assert.equal(result.mode, 'dispatched');
    assert.equal(sends, 1);
    assert.equal((await store.findById(sessionId, row.id))?.status, 'delivered');

    manager.close();
    journal.close();
  } finally {
    rmSync(sqliteDir, { recursive: true, force: true });
  }

  // Part B: dual PG instances sharing one PGlite database -> Instance B MUST NOT reclaim Instance A's live claim!
  const pgDir = makeTempDir('pier-t75-r2-p1-1b-');
  const db = new PGlite();
  const executor: SqlExecutor = {
    async query<Row extends Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
      return db.query<Row>(sql, params?.slice());
    },
  };
  const pgStorageA = createPostgresHubStorage({
    name: 't75-r2-pg-a',
    stateDir: pgDir,
    schema: 't75_r2_p11',
    executor,
  });
  const pgStorageB = createPostgresHubStorage({
    name: 't75-r2-pg-b',
    stateDir: pgDir,
    schema: 't75_r2_p11',
    executor,
  });
  await pgStorageA.init();
  await pgStorageB.init();
  try {
    const storeA = pgStorageA.journal.sessionQueue!;
    const storeB = pgStorageB.journal.sessionQueue!;
    const sessionId = 'claude.0123456789abcdef01234567.s-r2-dual-pg';
    const reqId = randomUUID();
    const { row } = await storeA.enqueue({
      sessionId,
      requestId: reqId,
      payload: {
        text: 'dual pg claim',
        isHumanSend: true,
        sender: { kind: 'user' },
        digest: 'dpg2',
      },
    });

    let enteredPromptResolve!: () => void;
    const enteredPrompt = new Promise<void>((r) => {
      enteredPromptResolve = r;
    });
    let releasePrompt!: () => void;
    const promptGate = new Promise<void>((r) => {
      releasePrompt = r;
    });
    let sends = 0;

    const makeManager = (
      pgJournal: typeof pgStorageA.journal,
      pgStore: SessionQueueStore,
      pauseInPrompt: boolean,
    ) =>
      new SessionQueueManager({
        store: pgStore,
        service: {
          read: async (): Promise<Detail> => ({
            session: {
              id: sessionId,
              nativeId: 's-r2-dual-pg',
              agent: 'claude',
              title: 'Dual PG',
              cwd: pgDir,
              updatedAt: new Date().toISOString(),
              activity: { state: 'idle' },
            },
            access: { mode: 'reply' },
            acceptsImages: false,
            messages: [],
          }),
          prepareSend: async () => ({
            cwd: pgDir,
            agent: 'claude' as const,
            deliver: async () => {
              sends += 1;
              return { nativeId: 's-r2-dual-pg', sessionId, turnId: `turn-dual-${sends}` };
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
        applySendPromptContributors: async ({ text }) => {
          if (pauseInPrompt) {
            enteredPromptResolve();
            await promptGate;
          }
          return { text, onDelivered: [] };
        },
        emitHumanSend: () => {},
        humanSendLifecycleListeners: new Set(),
        readRecordedOperation: async (id) => pgJournal.operation(id),
        isDraining: () => false,
        log: { info: () => {}, warn: () => {}, error: () => {} },
      });

    const mgrA = makeManager(pgStorageA.journal, storeA, true);
    const mgrB = makeManager(pgStorageB.journal, storeB, false);
    await mgrA.start();

    // Instance A claims X and pauses in prompt contribution BEFORE Journal entry
    const sendPromiseA = mgrA.sendNow(sessionId, row.id, { mode: 'direct' });
    await enteredPrompt;

    // Instance B boots AND runs online recovery -> claimLeaseUntil protects Instance A's claim!
    await mgrB.start();
    await mgrB.reconcileDispatchingLocal();
    const rowSeenByB = await storeB.findById(sessionId, row.id);
    assert.equal(
      rowSeenByB?.status,
      'dispatching',
      'Peer PG Instance B must NOT reclaim Instance A active claim within claimLeaseUntil',
    );
    assert.equal(await storeB.cancel(sessionId, row.id), 'already_dispatching');

    releasePrompt();
    await sendPromiseA;
    assert.equal(sends, 1);
    assert.equal((await storeA.findById(sessionId, row.id))?.status, 'delivered');

    mgrA.close();
    mgrB.close();
  } finally {
    await pgStorageA.close();
    await pgStorageB.close();
    await db.close();
    rmSync(pgDir, { recursive: true, force: true });
  }
});

test('R2 P2-2: PGlite normal dispatch late success upgrades delivery_unknown failed row to delivered with real turnId', async () => {
  const pgDir = makeTempDir('pier-t75-r2-p2-2-');
  const db = new PGlite();
  const executor: SqlExecutor = {
    async query<Row extends Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
      return db.query<Row>(sql, params?.slice());
    },
  };
  const pgStorageA = createPostgresHubStorage({
    name: 't75-r2-p22-a',
    stateDir: pgDir,
    schema: 't75_r2_p22',
    executor,
  });
  const pgStorageB = createPostgresHubStorage({
    name: 't75-r2-p22-b',
    stateDir: pgDir,
    schema: 't75_r2_p22',
    executor,
  });
  await pgStorageA.init();
  await pgStorageB.init();
  try {
    const storeA = pgStorageA.journal.sessionQueue!;
    const storeB = pgStorageB.journal.sessionQueue!;
    const sessionId = 'claude.0123456789abcdef01234567.s-r2-p22';
    const reqId = randomUUID();
    const { row } = await storeA.enqueue({
      sessionId,
      requestId: reqId,
      payload: {
        text: 'late real receipt',
        isHumanSend: true,
        sender: { kind: 'user' },
        digest: 'dp22r2',
      },
    });

    let deliverStartedResolve!: () => void;
    const deliverStarted = new Promise<void>((r) => {
      deliverStartedResolve = r;
    });
    let releaseDeliver!: () => void;
    const deliverGate = new Promise<void>((r) => {
      releaseDeliver = r;
    });

    const mgrA = new SessionQueueManager({
      store: storeA,
      service: {
        read: async (): Promise<Detail> => ({
          session: {
            id: sessionId,
            nativeId: 's-r2-p22',
            agent: 'claude',
            title: 'P2-2 Late',
            cwd: pgDir,
            updatedAt: new Date().toISOString(),
            activity: { state: 'idle' },
          },
          access: { mode: 'reply' },
          acceptsImages: false,
          messages: [],
        }),
        prepareSend: async () => ({
          cwd: pgDir,
          agent: 'claude' as const,
          deliver: async () => {
            deliverStartedResolve();
            await deliverGate;
            return { nativeId: 's-r2-p22', sessionId, turnId: 'turn-1' };
          },
        }),
      } as never,
      journal: pgStorageA.journal,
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
      readRecordedOperation: async (id) => pgStorageA.journal.operation(id),
      isDraining: () => false,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });

    const mgrB = new SessionQueueManager({
      store: storeB,
      service: {} as never,
      journal: pgStorageB.journal,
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
      readRecordedOperation: async (id) => pgStorageB.journal.operation(id),
      isDraining: () => false,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });

    await mgrA.start();
    await mgrB.start();

    // Instance A starts normal delivery and pauses mid-flight inside deliver()
    const sendPromiseA = mgrA.sendNow(sessionId, row.id, { mode: 'direct' });
    await deliverStarted;

    // Force Journal lease expiry on the PG row so Instance B's hasActiveSend() marks it unknown & queue row failed(delivery_unknown)
    await executor.query(`UPDATE "t75_r2_p22".pier_sends SET lease_expires_at = $1 WHERE id = $2`, [
      Date.now() - 5_000,
      reqId,
    ]);
    await pgStorageB.journal.hasActiveSend?.(sessionId);
    const deadlineFailed = Date.now() + 2_000;
    while (Date.now() < deadlineFailed) {
      if ((await storeB.findById(sessionId, row.id))?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const failedRow = await storeB.findById(sessionId, row.id);
    assert.equal(failedRow?.status, 'failed');
    assert.equal(failedRow?.errorCode, 'delivery_unknown');

    // Now Instance A's real delivery completes with turn-1 -> queue row MUST upgrade to delivered!
    releaseDeliver();
    await sendPromiseA;
    const finalRow = await storeA.findById(sessionId, row.id);
    assert.equal(finalRow?.status, 'delivered');
    assert.equal(finalRow?.payload.receipt?.turnId, 'turn-1');

    mgrA.close();
    mgrB.close();
  } finally {
    await pgStorageA.close();
    await pgStorageB.close();
    await db.close();
    rmSync(pgDir, { recursive: true, force: true });
  }
});

test('R2 P1-5: cross-entry HTTP direct send (hint-1) then queue replay (hint-2) executes native send once and effects strictly ["hint-1"]', async () => {
  const dir = makeTempDir('pier-t75-r2-p1-5-');
  const workDir = makeTempDir('pier-t75-r2-p1-5-work-');
  try {
    const journal = new SendJournal(dir);
    const nativeId = 's-r2-p1-5';
    let hintSeq = 0;
    let nativeSends = 0;
    const effects: string[] = [];

    const adapter: Adapter = {
      agent: 'claude',
      list: async () => [makeNativeSession(nativeId, workDir, 'idle')],
      lookup: async () => makeNativeSession(nativeId, workDir, 'idle'),
      read: async (): Promise<Detail> => ({
        session: {
          id: `claude-local.${nativeId}`,
          nativeId,
          agent: 'claude',
          title: 'R2 P1-5',
          cwd: workDir,
          updatedAt: new Date().toISOString(),
          activity: { state: 'idle' },
        },
        access: { mode: 'reply' },
        acceptsImages: false,
        messages: [],
      }),
      send: async () => {
        nativeSends += 1;
        return { nativeId, turnId: `turn-r2-p15-${nativeSends}` };
      },
    };

    const service = new PierService(
      [{ source: 'claude-local', label: 'local', adapter }],
      () => true,
    );
    const sessionId = (await service.list()).sessions[0]!.id;
    const app = buildServer({
      service,
      journal,
      plugins: [
        {
          protocolVersion: pluginProtocolVersion,
          id: 'test-cross-entry-hint',
          name: 'Test Cross Entry Hint',
          version: '0.0.1',
          server(ctx) {
            ctx.registerSendPromptContributor(({ text }) => {
              hintSeq += 1;
              const label = `hint-${hintSeq}`;
              return {
                text: `${text}\n<hint>${label}</hint>`,
                onDelivered: () => {
                  effects.push(label);
                },
              };
            });
          },
        },
      ],
    });
    await app.ready();

    const reqId = randomUUID();
    // 1. Direct HTTP send executes with hint-1
    const res1 = await app.inject({
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
      headers: { authorization: `Bearer ${journal.token}` },
      payload: { text: 'cross entry prompt', requestId: reqId },
    });
    assert.equal(res1.statusCode, 200);
    assert.equal(nativeSends, 1);
    assert.deepEqual(effects, ['hint-1']);

    // 2. Same text + same requestId via delivery.mode = 'queue' -> queue drains, hits Journal replay, MUST NOT run hint-2 onDelivered!
    const res2 = await app.inject({
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
      headers: { authorization: `Bearer ${journal.token}` },
      payload: { text: 'cross entry prompt', requestId: reqId, delivery: { mode: 'queue' } },
    });
    assert.equal(res2.statusCode, 200);

    // Wait for queue row to settle to delivered via drain
    const store = journal.sessionQueue as SqliteSessionQueueStore;
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      const row = await store.findByRequestId(reqId);
      if (row?.status === 'delivered') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const settled = await store.findByRequestId(reqId);
    assert.equal(settled?.status, 'delivered');
    assert.equal(settled?.payload.receipt?.turnId, 'turn-r2-p15-1');
    assert.equal(nativeSends, 1, 'native send must only execute once across direct + queue replay');
    assert.deepEqual(effects, ['hint-1'], 'undelivered hint-2 onDelivered MUST NOT execute');

    await app.close();
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('R2 P1-4: single-shot spool ENOSPC sheds non-durable backpressure, triggers peer reconnect replay, and delivers [3,4,5,6]', () => {
  const spoolDir = makeTempDir('pier-t75-r2-p1-4-');
  try {
    let failNextSpillWithEnospc = true;
    let spillWrites = 0;
    const buf = eventBuffer({
      spoolDir,
      maxMemoryFrames: 2,
      maxMemoryBytes: 64 * 1024,
      spillBatchFrames: 1,
      writeSpoolFile: (path, content) => {
        if (failNextSpillWithEnospc) {
          failNextSpillWithEnospc = false;
          throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
        }
        spillWrites += 1;
        writeFileSync(path, content, { encoding: 'utf8', mode: 0o600 });
      },
    });

    const mkDurable = (seq: number): BrokerEventEnvelope => ({
      epoch: 'epoch-r2-p14',
      seq,
      durableSeq: seq,
      type: 'native_change',
      agent: 'claude',
      sessionId: 'claude.local.s1',
      change: {
        nativeId: 's1',
        scope: 'session',
        transition: { type: 'turn.completed', turnId: `t-${seq}` },
      },
    });

    let durableDispatchBlocked = false;
    let peerDisconnectedCount = 0;
    const liveReceived: number[] = [];
    let peerConnected = true;

    const brokerEmit = (ev: BrokerEventEnvelope) => {
      try {
        buf.push(ev);
      } catch {
        durableDispatchBlocked = true;
        if (peerConnected) {
          peerConnected = false;
          peerDisconnectedCount += 1;
        }
        return;
      }
      if (durableDispatchBlocked || !peerConnected) return;
      liveReceived.push(ev.seq);
    };

    brokerEmit(mkDurable(1));
    brokerEmit(mkDurable(2));
    assert.deepEqual(liveReceived, [1, 2]);

    // Frame 3 triggers spill -> single-shot ENOSPC! Keeps frame 3 in memory, enters backpressure, disconnects peer!
    brokerEmit(mkDurable(3));
    assert.equal(durableDispatchBlocked, true);
    assert.equal(buf.isBackpressured(), true);
    assert.equal(
      peerDisconnectedCount,
      1,
      'ENOSPC spill failure must proactively disconnect peer to trigger reconnect',
    );

    // While backpressured, expendable delta frames are shed immediately instead of piling up
    const beforeMem = buf.memoryFrames();
    buf.push({
      epoch: 'epoch-r2-p14',
      seq: 99,
      type: 'native_change',
      agent: 'claude',
      sessionId: 'claude.local.s1',
      change: {
        nativeId: 's1',
        scope: 'messages',
        liveText: {
          turnId: 't-3',
          itemId: 'item-1',
          observerId: 'obs-1',
          fromStart: true,
          text: 'delta',
        },
      },
    });
    assert.equal(
      buf.memoryFrames(),
      beforeMem,
      'expendable frames must be shed during spill backpressure',
    );

    // Frame 4 arrives while disconnected (disk space now recovered -> spills cleanly, stays buffered until reconnect)
    brokerEmit(mkDurable(4));
    assert.ok(spillWrites >= 1);
    assert.deepEqual(liveReceived, [1, 2], 'frame 4 must not skip ahead before reconnect replay');

    // Peer reconnects (broker.attach): clears durableDispatchBlocked, replays contiguous frames from seq > 2!
    buf.acknowledge(2);
    durableDispatchBlocked = false;
    peerConnected = true;
    const replayed = buf.replay();
    const receivedAfterReconnect = replayed.map((e) => e.seq);
    buf.acknowledge(replayed.at(-1)!.seq);
    assert.equal(buf.isBackpressured(), false);

    // Online frames 5 & 6 now flow live immediately!
    brokerEmit(mkDurable(5));
    brokerEmit(mkDurable(6));
    receivedAfterReconnect.push(...liveReceived.slice(2));
    assert.deepEqual(receivedAfterReconnect, [3, 4, 5, 6]);

    buf.close();
  } finally {
    rmSync(spoolDir, { recursive: true, force: true });
  }
});

test('R3 P1: legacy steer -> turn_not_active -> direct keeps activeAttempts and claimLeaseUntil across fallback', async () => {
  const dir = makeTempDir('pier-t75-r3-steer-fallback-');
  try {
    const journal = new SendJournal(dir);
    const journalStorage = asJournalStorage(journal);
    const store = journal.sessionQueue as SqliteSessionQueueStore;
    const sessionId = 'claude.0123456789abcdef01234567.s-r3-fallback';
    const reqId = randomUUID();
    const { row } = await store.enqueue({
      sessionId,
      requestId: reqId,
      payload: {
        text: 'steer then direct fallback',
        isHumanSend: true,
        sender: { kind: 'user' },
        digest: 'dr3',
      },
    });

    let readCount = 0;
    let promptCalls = 0;
    let directSends = 0;
    let enteredDirectPromptResolve!: () => void;
    const enteredDirectPrompt = new Promise<void>((r) => {
      enteredDirectPromptResolve = r;
    });
    let releaseDirectPrompt!: () => void;
    const directPromptGate = new Promise<void>((r) => {
      releaseDirectPrompt = r;
    });

    const manager = new SessionQueueManager({
      store,
      service: {
        read: async (): Promise<Detail> => {
          readCount += 1;
          // First read sees running + steerable T1; second read (after turn_not_active) sees idle!
          const isFirst = readCount === 1;
          return {
            session: {
              id: sessionId,
              nativeId: 's-r3-fallback',
              agent: 'claude',
              title: 'R3 Fallback',
              cwd: dir,
              updatedAt: new Date().toISOString(),
              activity: { state: isFirst ? 'running' : 'idle' },
            },
            access: { mode: 'reply' },
            acceptsImages: false,
            messages: [],
            ...(isFirst ? { steerableTurnId: 'turn-r3-1' } : {}),
          };
        },
        prepareSend: async (
          _sid: string,
          _text: string,
          _imgs: unknown,
          _s: unknown,
          _req: string,
          delivery?: { mode?: string },
        ) => ({
          cwd: dir,
          agent: 'claude' as const,
          deliver: async () => {
            if (delivery?.mode === 'steer') {
              throw new PierError('turn_not_active', 'turn ended', 409);
            }
            directSends += 1;
            return {
              nativeId: 's-r3-fallback',
              sessionId,
              turnId: `turn-r3-direct-${directSends}`,
            };
          },
        }),
      } as never,
      journal: journalStorage,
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
      applySendPromptContributors: async ({ text }) => {
        promptCalls += 1;
        if (promptCalls === 2) {
          // Pause during the direct fallback's prompt contribution stage (BEFORE Journal entry)!
          enteredDirectPromptResolve();
          await directPromptGate;
        }
        return { text, onDelivered: [] };
      },
      emitHumanSend: () => {},
      humanSendLifecycleListeners: new Set(),
      readRecordedOperation: async (id) => journalStorage.operation(id),
      isDraining: () => false,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });

    await manager.start();
    // Legacy sendNow (no explicit intent) starts steer -> gets turn_not_active -> falls back to direct!
    const sendNowPromise = manager.sendNow(sessionId, row.id);
    await enteredDirectPrompt;

    // While paused in direct fallback prompt stage:
    // 1. Persisted claimLeaseUntil MUST still be valid (> now)
    const midRow = await store.findById(sessionId, row.id);
    assert.equal(midRow?.status, 'dispatching');
    assert.ok(
      typeof midRow?.payload.claimLeaseUntil === 'number' &&
        midRow.payload.claimLeaseUntil > Date.now(),
      'steer -> direct fallback must retain/renew claimLeaseUntil',
    );
    // 2. Online recovery MUST NOT reclaim row to queued (both activeAttempts & claimLeaseUntil protect it!)
    await manager.reconcileDispatchingLocal();
    assert.equal(
      (await store.findById(sessionId, row.id))?.status,
      'dispatching',
      'in-flight steer -> direct fallback MUST remain dispatching during reconcileDispatchingLocal()',
    );
    // 3. cancel() MUST return already_dispatching
    assert.equal(await store.cancel(sessionId, row.id), 'already_dispatching');

    // Release direct fallback -> delivers cleanly once!
    releaseDirectPrompt();
    const res = await sendNowPromise;
    assert.equal(res.mode, 'dispatched');
    assert.equal(directSends, 1);
    const finalRow = await store.findById(sessionId, row.id);
    assert.equal(finalRow?.status, 'delivered');
    assert.equal(finalRow?.payload.receipt?.turnId, 'turn-r3-direct-1');

    manager.close();
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
