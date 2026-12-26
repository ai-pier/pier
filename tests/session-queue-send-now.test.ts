import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  PierError,
  type Activity,
  type Adapter,
  type Approval,
  type NativeChange,
  type NativeSession,
  type PendingQuestion,
  type TurnDelivery,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { BrokerDetachedError } from '../apps/daemon/src/runtime-broker-protocol.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { resolveSendNowIfBusy } from '../apps/daemon/src/server/message-send-now.ts';
import {
  buildRemoteOperationIdentity,
  executeRemoteOperationDispatch,
} from '../apps/daemon/src/federated-send.ts';
import { configuration } from '../apps/daemon/src/config.ts';
import { createCoreCliProgram } from '../apps/daemon/src/cli-program.ts';
import type { HubAuthPolicy } from '../apps/daemon/src/hub-policy.ts';

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

test('POST /api/sessions/:id/queue/:queuedId/send-now covers idle direct, live steer, interrupt+prioritize, unavailable 409, auth guards, and CLI parity', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-queue-send-now-'));
  const nativeId = 'codex-send-now-target';
  let activity: Activity = { state: 'running', since: '2026-12-25T10:00:00.000Z' };
  let steerableTurnId: string | undefined = 'turn-live-1';
  let interruptibleTurnId: string | undefined = 'turn-live-1';
  let accessMode: 'reply' | 'read-only' = 'reply';
  let accessReasonCode: 'session_in_use' | undefined;
  let approvals: Approval[] = [];
  let pendingQuestions: PendingQuestion[] = [];
  let notifyChange: ((change: NativeChange) => void) | undefined;
  let failNextSteer = false;
  let failNextInterrupt = false;
  let holdSendGate: Promise<void> | undefined;
  let releaseSendGate: (() => void) | undefined;
  let onSendEntered: (() => void) | undefined;

  const sentCalls: Array<{ text: string; delivery?: TurnDelivery; requestId?: string }> = [];
  const interruptedTurns: string[] = [];

  const adapter: Adapter = {
    agent: 'codex',
    supportsTurnDelivery: true,
    async observe(listener) {
      notifyChange = listener;
      return () => {
        notifyChange = undefined;
      };
    },
    async list(): Promise<NativeSession[]> {
      return [
        {
          nativeId,
          title: 'Send Now Target',
          cwd: dir,
          updatedAt: '2026-12-25T10:00:00.000Z',
          activity,
        },
      ];
    },
    async lookup(id): Promise<NativeSession> {
      if (id !== nativeId) throw new PierError('session_not_found', 'not found', 404);
      return {
        nativeId,
        title: 'Send Now Target',
        cwd: dir,
        updatedAt: '2026-12-25T10:00:00.000Z',
        activity,
      };
    },
    async read(id) {
      return {
        session: await this.lookup(id),
        messages: [],
        approvals,
        pendingQuestions,
        steerableTurnId,
        interruptibleTurnId,
        access:
          accessMode === 'read-only'
            ? { mode: 'read-only' as const, reason: '会话占用中', reasonCode: accessReasonCode }
            : { mode: 'reply' as const },
      };
    },
    async interrupt(_id, turnId) {
      if (failNextInterrupt) {
        failNextInterrupt = false;
        activity = { state: 'idle' };
        steerableTurnId = undefined;
        interruptibleTurnId = undefined;
        throw new PierError('turn_not_active', '当前轮次已结束。', 409);
      }
      interruptedTurns.push(turnId);
      activity = { state: 'idle' };
      steerableTurnId = undefined;
      interruptibleTurnId = undefined;
      notifyChange?.({ nativeId, scope: 'session' });
    },
    async send(id, text, _images, _settings, context) {
      if (failNextSteer && context?.delivery?.mode === 'steer') {
        failNextSteer = false;
        activity = { state: 'idle' };
        steerableTurnId = undefined;
        interruptibleTurnId = undefined;
        throw new PierError('delivery_unavailable', '当前轮次刚结束，无法热插话。', 409);
      }
      onSendEntered?.();
      if (holdSendGate) await holdSendGate;
      sentCalls.push({ text, delivery: context?.delivery, requestId: context?.requestId });
      return {
        nativeId: id,
        turnId: `turn-sent-${sentCalls.length}`,
        clientMessageId: context?.requestId,
      };
    },
  };

  const policy: HubAuthPolicy = {
    resolvePrincipal(req) {
      const auth = req.headers.authorization;
      if (auth === 'Bearer user-alice') {
        return { id: 'alice', role: 'user', metadata: { displayName: 'Alice' } };
      }
      if (auth === 'Bearer user-bob') {
        return { id: 'bob', role: 'user', metadata: { displayName: 'Bob' } };
      }
      return undefined;
    },
    authorizeSession(principal, _action, ctx) {
      return (
        (principal.id === 'alice' || principal.id === 'bob') && ctx.sessionId.endsWith(nativeId)
      );
    },
  };

  const journal = new SendJournal(join(dir, 'state'));
  const service = new PierService([{ adapter, source: 'codex-sendnow' }], () => true);
  const server = buildServer({ service, journal, policy });
  t.after(async () => {
    releaseSendGate?.();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  const adminClient = new PierClient({ baseUrl, token: journal.token });
  const aliceClient = new PierClient({ baseUrl, token: 'user-alice' });
  const bobClient = new PierClient({ baseUrl, token: 'user-bob' });
  const sessionId = (await adminClient.list()).sessions[0]!.id;

  // Enqueue two messages owned by Alice while session is running
  const q1 = await aliceClient.send(sessionId, 'Alice 第一条', randomUUID(), {
    delivery: { mode: 'queue' },
  });
  const q2 = await aliceClient.send(sessionId, 'Alice 第二条', randomUUID(), {
    delivery: { mode: 'queue' },
  });
  assert.ok(q1.queuedId && q2.queuedId);

  // Auth guard 1: Bob (authorized on session, but NOT owner of Alice's queued item) -> 403 session_access_denied
  await assert.rejects(
    bobClient.sendQueuedMessageNow(sessionId, q1.queuedId!),
    (err: unknown) =>
      err instanceof PierClientError && err.status === 403 && err.code === 'session_access_denied',
  );

  // Auth guard 2: Share guest (even reply mode) -> 403 share_scope_denied
  const grant = await adminClient.issueSessionGrant(sessionId, { mode: 'reply', ttlSeconds: 600 });
  const guestClient = new PierClient({ baseUrl, token: grant.token });
  await assert.rejects(
    guestClient.sendQueuedMessageNow(sessionId, q1.queuedId!),
    (err: unknown) =>
      err instanceof PierClientError && err.status === 403 && err.code === 'share_scope_denied',
  );

  // Error guard: nonexistent queuedId -> 404 queue_item_not_found
  await assert.rejects(
    adminClient.sendQueuedMessageNow(sessionId, 'q_nonexistent'),
    (err: unknown) =>
      err instanceof PierClientError && err.status === 404 && err.code === 'queue_item_not_found',
  );

  // Case 4a: waiting-approval -> 409 queue_send_now_unavailable
  activity = { state: 'waiting-approval' };
  approvals = [
    { key: 'appr-1', title: 'Approve', description: 'Run command', choices: ['accept', 'decline'] },
  ];
  await assert.rejects(
    adminClient.sendQueuedMessageNow(sessionId, q1.queuedId!),
    (err: unknown) =>
      err instanceof PierClientError &&
      err.status === 409 &&
      err.code === 'queue_send_now_unavailable',
  );

  // Case 4b: waiting-input -> 409 queue_send_now_unavailable
  approvals = [];
  activity = { state: 'waiting-input' };
  pendingQuestions = [
    {
      key: 'pq-1',
      turnId: 'turn-live-1',
      blocking: true,
      skip: 'decline',
      questions: [{ id: 'q', title: 'Choice?', allowCustom: true }],
    },
  ];
  await assert.rejects(
    adminClient.sendQueuedMessageNow(sessionId, q1.queuedId!),
    (err: unknown) =>
      err instanceof PierClientError &&
      err.status === 409 &&
      err.code === 'queue_send_now_unavailable',
  );

  // Case 4c: session_in_use read-only -> 409 queue_send_now_unavailable
  pendingQuestions = [];
  activity = { state: 'running' };
  accessMode = 'read-only';
  accessReasonCode = 'session_in_use';
  await assert.rejects(
    adminClient.sendQueuedMessageNow(sessionId, q1.queuedId!),
    (err: unknown) =>
      err instanceof PierClientError &&
      err.status === 409 &&
      err.code === 'queue_send_now_unavailable',
  );

  // Case 4d: running without steer or interrupt -> 409 queue_send_now_unavailable
  accessMode = 'reply';
  accessReasonCode = undefined;
  steerableTurnId = undefined;
  interruptibleTurnId = undefined;
  await assert.rejects(
    adminClient.sendQueuedMessageNow(sessionId, q1.queuedId!),
    (err: unknown) =>
      err instanceof PierClientError &&
      err.status === 409 &&
      err.code === 'queue_send_now_unavailable',
  );

  // Case 2: Live steer -> steers q2 immediately without interrupting!
  steerableTurnId = 'turn-live-1';
  interruptibleTurnId = 'turn-live-1';
  const steerRes = await aliceClient.sendQueuedMessageNow(sessionId, q2.queuedId!);
  assert.equal(steerRes.mode, 'steered');
  assert.equal(steerRes.queuedId, q2.queuedId);
  assert.ok(steerRes.receipt?.turnId);
  assert.deepEqual(interruptedTurns, []);
  assert.equal(sentCalls[0]?.text, 'Alice 第二条');
  assert.deepEqual(sentCalls[0]?.delivery, { mode: 'steer', turnId: 'turn-live-1' });
  assert.ok(sentCalls[0]?.requestId);

  // Settled item -> 409 queue_already_settled
  await assert.rejects(
    aliceClient.sendQueuedMessageNow(sessionId, q2.queuedId!),
    (err: unknown) =>
      err instanceof PierClientError && err.status === 409 && err.code === 'queue_already_settled',
  );

  // Case 3: Running non-steer & interruptible -> prioritize #2 ahead of #1, interrupt turn, drain #2 first!
  steerableTurnId = undefined;
  interruptibleTurnId = 'turn-live-2';
  const q3 = await adminClient.send(sessionId, '插队消息三', randomUUID(), {
    delivery: { mode: 'queue' },
  });
  assert.ok(q3.queuedId);

  // Trigger via CLI `pier queue send-now <session> <queuedId> --json`!
  let cliOutput: unknown;
  const program = createCoreCliProgram({
    config: configuration({ PIER_PORT: new URL(baseUrl).port, PIER_STATE_DIR: dir }),
    base: baseUrl,
    client: () => adminClient,
    output: (val) => {
      cliOutput = val;
    },
    exitOverride: true,
  });
  program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
  await program.parseAsync([
    'node',
    'pier',
    'queue',
    'send-now',
    sessionId,
    q3.queuedId!,
    '--json',
  ]);

  const cliRes = cliOutput as {
    sessionId: string;
    queuedId: string;
    mode: string;
    interruptedTurnId?: string;
  };
  assert.equal(cliRes.sessionId, sessionId);
  assert.equal(cliRes.queuedId, q3.queuedId);
  assert.equal(cliRes.mode, 'interrupt_and_dispatch');
  assert.equal(cliRes.interruptedTurnId, 'turn-live-2');
  assert.deepEqual(interruptedTurns, ['turn-live-2']);

  await waitFor(() => sentCalls.length === 3);
  assert.equal(sentCalls[1]!.text, '插队消息三', 'prioritized #2 must drain before #1');
  assert.equal(sentCalls[2]!.text, 'Alice 第一条');

  // Case 2 fallback: steer fails because turn just finished -> falls back seamlessly to direct dispatch
  activity = { state: 'running' };
  steerableTurnId = 'turn-finishing';
  interruptibleTurnId = 'turn-finishing';
  const q4 = await adminClient.send(sessionId, '热插话回退直发', randomUUID(), {
    delivery: { mode: 'queue' },
  });
  failNextSteer = true;
  const steerFallbackRes = await adminClient.sendQueuedMessageNow(sessionId, q4.queuedId!);
  assert.equal(steerFallbackRes.mode, 'dispatched');
  assert.equal(sentCalls[3]!.text, '热插话回退直发');
  assert.equal(sentCalls[3]!.delivery, undefined);

  // Case 3 fallback: interrupt fails because turn just ended -> immediately claims & dispatches directly
  activity = { state: 'running' };
  steerableTurnId = undefined;
  interruptibleTurnId = 'turn-just-ended';
  const q5 = await adminClient.send(sessionId, '打断回退直发', randomUUID(), {
    delivery: { mode: 'queue' },
  });
  failNextInterrupt = true;
  const interruptFallbackRes = await adminClient.sendQueuedMessageNow(sessionId, q5.queuedId!);
  assert.equal(interruptFallbackRes.mode, 'dispatched');
  assert.equal(sentCalls[4]!.text, '打断回退直发');

  // Case 1: Idle direct dispatch + dispatching 409 race check
  activity = { state: 'running' };
  steerableTurnId = undefined;
  interruptibleTurnId = undefined;
  const q6 = await adminClient.send(sessionId, '空闲直发消息', randomUUID(), {
    delivery: { mode: 'queue' },
  });
  // Switch directly to idle without notifying so drainer hasn't run yet
  activity = { state: 'idle' };

  holdSendGate = new Promise<void>((resolve) => {
    releaseSendGate = resolve;
  });
  let entered!: () => void;
  const enteredPromise = new Promise<void>((resolve) => {
    entered = resolve;
  });
  onSendEntered = () => entered();

  const sendNowPromise = adminClient.sendQueuedMessageNow(sessionId, q6.queuedId!);
  await enteredPromise;

  // Concurrent send-now while already dispatching -> 409 queue_dispatching
  await assert.rejects(
    adminClient.sendQueuedMessageNow(sessionId, q6.queuedId!),
    (err: unknown) =>
      err instanceof PierClientError && err.status === 409 && err.code === 'queue_dispatching',
  );

  onSendEntered = undefined;
  holdSendGate = undefined;
  releaseSendGate?.();

  const directRes = await sendNowPromise;
  assert.equal(directRes.mode, 'dispatched');
  assert.equal(directRes.queuedId, q6.queuedId);
  assert.ok(directRes.receipt?.turnId);
  assert.equal(sentCalls[5]!.text, '空闲直发消息');
});

test('R1 P0/P1/P2 regressions: delivery_unknown fails closed without requeue, steer never silently interrupts, request_conflict is not swallowed, BrokerDetachedError & activeRequestId recover cleanly', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-queue-send-now-r1-'));
  const nativeId = 'codex-r1-target';
  let activity: Activity = { state: 'running', since: '2026-12-25T10:00:00.000Z' };
  let steerableTurnId: string | undefined = 'turn-r1-1';
  let interruptibleTurnId: string | undefined = 'turn-r1-1';
  let notifyChange: ((change: NativeChange) => void) | undefined;
  let steerBehavior:
    | 'ok'
    | 'delivery_unknown'
    | 'delivery_unavailable_still_running'
    | 'broker_detached' = 'ok';
  let interruptBehavior: 'ok' | 'request_conflict' | 'turn_not_active_already_claimed' = 'ok';
  const sentCalls: Array<{ text: string; delivery?: TurnDelivery; requestId?: string }> = [];
  const interruptedTurns: string[] = [];
  let journalRef: SendJournal | undefined;
  let sessionIdRef = '';
  let lastQueuedIdForRace = '';

  const makeAdapter = (): Adapter => ({
    agent: 'codex',
    supportsTurnDelivery: true,
    async list(): Promise<NativeSession[]> {
      return [
        {
          nativeId,
          title: 'R1 Target',
          cwd: dir,
          updatedAt: '2026-12-25T10:00:00.000Z',
          activity,
        },
      ];
    },
    async lookup(id): Promise<NativeSession> {
      if (id !== nativeId) throw new PierError('session_not_found', 'not found', 404);
      return {
        nativeId,
        title: 'R1 Target',
        cwd: dir,
        updatedAt: '2026-12-25T10:00:00.000Z',
        activity,
      };
    },
    async observe(listener) {
      notifyChange = listener;
      return () => {
        notifyChange = undefined;
      };
    },
    async read(id) {
      return {
        session: await this.lookup(id),
        messages: [],
        steerableTurnId,
        interruptibleTurnId,
        access: { mode: 'reply' as const },
      };
    },
    async interrupt(_id, turnId) {
      if (interruptBehavior === 'request_conflict') {
        interruptBehavior = 'ok';
        throw new PierError('request_conflict', '请求标识冲突', 409);
      }
      if (interruptBehavior === 'turn_not_active_already_claimed') {
        interruptBehavior = 'ok';
        activity = { state: 'idle' };
        steerableTurnId = undefined;
        interruptibleTurnId = undefined;
        // Simulate background drainer having already claimed the prioritized item
        await journalRef!.sessionQueue.claimById(sessionIdRef, lastQueuedIdForRace);
        throw new PierError('turn_not_active', '轮次已结束', 409);
      }
      interruptedTurns.push(turnId);
    },
    async send(id, text, _images, _settings, context) {
      if (context?.delivery?.mode === 'steer') {
        if (steerBehavior === 'delivery_unknown') {
          steerBehavior = 'ok';
          sentCalls.push({ text, delivery: context.delivery, requestId: context.requestId });
          throw new PierError('delivery_unknown', '投递结果未知，请核对原会话。', 502);
        }
        if (steerBehavior === 'delivery_unavailable_still_running') {
          steerBehavior = 'ok';
          throw new PierError('delivery_unavailable', '当前轮次暂不支持热插话。', 409);
        }
        if (steerBehavior === 'broker_detached') {
          steerBehavior = 'ok';
          sentCalls.push({ text, delivery: context.delivery, requestId: context.requestId });
          throw new BrokerDetachedError();
        }
      }
      sentCalls.push({ text, delivery: context?.delivery, requestId: context?.requestId });
      return {
        nativeId: id,
        turnId: `turn-${sentCalls.length}`,
        clientMessageId: context?.requestId,
      };
    },
  });

  const stateDir = join(dir, 'state');
  const journal = new SendJournal(stateDir);
  journalRef = journal;
  const service = new PierService([{ adapter: makeAdapter(), source: 'codex-r1' }], () => true);
  const server = buildServer({ service, journal });
  let closedFirst = false;
  t.after(async () => {
    if (!closedFirst) await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: journal.token });
  const sessionId = (await client.list()).sessions[0]!.id;
  sessionIdRef = sessionId;

  // [P0-1] Steer throws delivery_unknown -> MUST markFailed and NEVER requeue / double-send on idle!
  const qUnknown = await client.send(sessionId, '可能已送达的热插话', randomUUID(), {
    delivery: { mode: 'queue' },
  });
  steerBehavior = 'delivery_unknown';
  await assert.rejects(
    client.sendQueuedMessageNow(sessionId, qUnknown.queuedId!),
    (err: unknown) =>
      err instanceof PierClientError && err.status === 502 && err.code === 'delivery_unknown',
  );
  const unknownRow = await journal.sessionQueue.findById(sessionId, qUnknown.queuedId!);
  assert.equal(unknownRow?.status, 'failed');
  assert.equal(unknownRow?.errorCode, 'delivery_unknown');
  assert.equal(sentCalls.length, 1);

  // Even when session becomes idle, drainer must NOT re-send the failed row
  activity = { state: 'idle' };
  notifyChange?.({ nativeId, scope: 'session' });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(sentCalls.length, 1, 'delivery_unknown row must NEVER be sent a second time');

  // [P1-1] Steer pre-delivery failure while STILL running must NOT silently interrupt!
  activity = { state: 'running' };
  steerableTurnId = 'turn-r1-2';
  interruptibleTurnId = 'turn-r1-2';
  const qNoEscalate = await client.send(sessionId, '不可悄悄打断的插话', randomUUID(), {
    delivery: { mode: 'queue' },
  });
  steerBehavior = 'delivery_unavailable_still_running';
  await assert.rejects(
    client.sendQueuedMessageNow(sessionId, qNoEscalate.queuedId!),
    (err: unknown) =>
      err instanceof PierClientError &&
      err.status === 409 &&
      err.code === 'queue_send_now_unavailable',
  );
  assert.deepEqual(interruptedTurns, [], 'steer failure must NEVER silently escalate to interrupt');
  assert.equal(
    (await journal.sessionQueue.findById(sessionId, qNoEscalate.queuedId!))?.status,
    'queued',
  );
  await client.cancelQueuedMessage(sessionId, qNoEscalate.queuedId!);

  // [P1-1] Queued item with explicit settings exposes `hasSettings: true` in queue listing
  const qWithSettings = await client.send(sessionId, '带显式设置的消息', randomUUID(), {
    delivery: { mode: 'queue' },
    settings: { model: 'gpt-5-mini' },
  });
  const listedQueue = await client.sessionQueue(sessionId);
  assert.equal(
    listedQueue.items.find((i) => i.id === qWithSettings.queuedId)?.hasSettings,
    true,
    'queued message with explicit settings must expose hasSettings: true for UI mode parity',
  );

  // [P1-2] 409 request_conflict during interrupt MUST NOT be swallowed as stale turn
  steerableTurnId = undefined;
  interruptibleTurnId = 'turn-r1-3';
  interruptBehavior = 'request_conflict';
  await assert.rejects(
    client.sendQueuedMessageNow(sessionId, qWithSettings.queuedId!),
    (err: unknown) =>
      err instanceof PierClientError && err.status === 409 && err.code === 'request_conflict',
  );

  // [P2-2] Stale interrupt race when background drainer already claimed item -> idempotent dispatched (no 409)
  interruptibleTurnId = 'turn-r1-3-race';
  lastQueuedIdForRace = qWithSettings.queuedId!;
  interruptBehavior = 'turn_not_active_already_claimed';
  const racedRes = await client.sendQueuedMessageNow(sessionId, qWithSettings.queuedId!);
  assert.equal(racedRes.mode, 'dispatched');
  assert.equal(await journal.sessionQueue.markDelivered(qWithSettings.queuedId!), true);

  // [P0-2] BrokerDetachedError during steer -> 502 delivery_unknown (never fake 200 steered),
  //        persists activeRequestId, and restart recovery reconciles via activeRequestId without double-send!
  activity = { state: 'running' };
  steerableTurnId = 'turn-r1-4';
  interruptibleTurnId = 'turn-r1-4';
  const qDetached = await client.send(sessionId, '断连恢复测试消息', randomUUID(), {
    delivery: { mode: 'queue' },
  });
  steerBehavior = 'broker_detached';
  await assert.rejects(
    client.sendQueuedMessageNow(sessionId, qDetached.queuedId!),
    (err: unknown) =>
      err instanceof PierClientError && err.status === 502 && err.code === 'delivery_unknown',
  );
  const detachedRow = await journal.sessionQueue.findById(sessionId, qDetached.queuedId!);
  assert.equal(detachedRow?.status, 'dispatching');
  assert.ok(detachedRow?.payload.activeRequestId, 'steer activeRequestId must be persisted on row');
  const persistedSteerOpId = detachedRow!.payload.activeRequestId!;
  assert.notEqual(persistedSteerOpId, detachedRow!.requestId);

  // Close daemon #1 and boot fresh daemon #2 on the same stateDir (with idle session)
  await server.close();
  closedFirst = true;

  activity = { state: 'idle' };
  steerableTurnId = undefined;
  interruptibleTurnId = undefined;
  const sentCountBeforeRestart = sentCalls.length;
  const journal2 = new SendJournal(stateDir);
  const service2 = new PierService([{ adapter: makeAdapter(), source: 'codex-r1' }], () => true);
  const server2 = buildServer({ service: service2, journal: journal2 });
  t.after(async () => {
    await server2.close();
  });
  await server2.ready();

  // Recovery must have looked up persistedSteerOpId in SendJournal (which recorded `unknown` on BrokerDetachedError)
  // and converged the row to `failed` (delivery_unknown) WITHOUT re-sending!
  const recoveredRow = await journal2.sessionQueue.findById(sessionId, qDetached.queuedId!);
  assert.equal(recoveredRow?.status, 'failed');
  assert.equal(recoveredRow?.errorCode, 'delivery_unknown');
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(
    sentCalls.length,
    sentCountBeforeRestart,
    'restart recovery using persisted activeRequestId must NEVER double-send',
  );
});

test('POST /api/sessions/:id/messages sendNowIfBusy: idle direct, steer bypasses queue, interrupt+prioritize, share 403, queue conflict 400, and fail-closed 409', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-send-now-if-busy-'));
  const nativeId = 'claude-send-now-if-busy';
  let activity: Activity = { state: 'idle' };
  let steerableTurnId: string | undefined;
  let interruptibleTurnId: string | undefined;
  let accessMode: 'reply' | 'read-only' = 'reply';
  let accessReasonCode: 'session_in_use' | undefined;
  let approvals: Approval[] = [];
  let notifyChange: ((change: NativeChange) => void) | undefined;

  const sentCalls: Array<{ text: string; delivery?: TurnDelivery; requestId?: string }> = [];
  const interruptedTurns: string[] = [];

  const adapter: Adapter = {
    agent: 'claude',
    supportsTurnDelivery: true,
    async observe(listener) {
      notifyChange = listener;
      return () => {
        notifyChange = undefined;
      };
    },
    async list(): Promise<NativeSession[]> {
      return [
        {
          nativeId,
          title: 'SendNowIfBusy Target',
          cwd: dir,
          updatedAt: '2026-12-26T10:00:00.000Z',
          activity,
        },
      ];
    },
    async lookup(id): Promise<NativeSession> {
      if (id !== nativeId) throw new PierError('session_not_found', 'not found', 404);
      return {
        nativeId,
        title: 'SendNowIfBusy Target',
        cwd: dir,
        updatedAt: '2026-12-26T10:00:00.000Z',
        activity,
      };
    },
    async read(id) {
      return {
        session: await this.lookup(id),
        messages: [],
        approvals,
        steerableTurnId,
        interruptibleTurnId,
        access:
          accessMode === 'read-only'
            ? { mode: 'read-only' as const, reason: '会话占用中', reasonCode: accessReasonCode }
            : { mode: 'reply' as const },
      };
    },
    async interrupt(_id, turnId) {
      interruptedTurns.push(turnId);
      activity = { state: 'idle' };
      steerableTurnId = undefined;
      interruptibleTurnId = undefined;
      notifyChange?.({ nativeId, scope: 'session' });
    },
    async send(id, text, _images, _settings, context) {
      sentCalls.push({ text, delivery: context?.delivery, requestId: context?.requestId });
      return {
        nativeId: id,
        turnId: `turn-out-${sentCalls.length}`,
        clientMessageId: context?.requestId,
      };
    },
  };

  const journal = new SendJournal(join(dir, 'state'));
  const service = new PierService([{ adapter, source: 'claude-snib' }], () => true);
  const server = buildServer({ service, journal });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: journal.token });
  const sessionId = (await client.list()).sessions[0]!.id;

  // 1. Idle session + sendNowIfBusy: true -> direct dispatch with 0 queue overhead
  const idleReceipt = await client.send(sessionId, '空闲直发消息', randomUUID(), {
    sendNowIfBusy: true,
  });
  assert.equal(idleReceipt.queued, undefined);
  assert.equal(idleReceipt.queuedId, undefined);
  assert.equal(idleReceipt.interruptedTurnId, undefined);
  assert.equal(sentCalls.length, 1);
  assert.equal(sentCalls[0]!.text, '空闲直发消息');

  // 2. Mutual exclusion: sendNowIfBusy: true + delivery.mode="queue" -> 400 invalid_request
  await assert.rejects(
    client.send(sessionId, '冲突参数', randomUUID(), {
      sendNowIfBusy: true,
      delivery: { mode: 'queue' },
    }),
    (err: unknown) =>
      err instanceof PierClientError && err.status === 400 && err.code === 'invalid_request',
  );

  // 3. Share guest passing sendNowIfBusy: true -> 403 share_scope_denied
  const grant = await client.issueSessionGrant(sessionId, { mode: 'reply', ttlSeconds: 600 });
  const guestClient = new PierClient({ baseUrl, token: grant.token });
  await assert.rejects(
    guestClient.send(sessionId, '访客打断尝试', randomUUID(), { sendNowIfBusy: true }),
    (err: unknown) =>
      err instanceof PierClientError && err.status === 403 && err.code === 'share_scope_denied',
  );

  // 4. Running steerable session with existing queued items:
  //    a) explicit delivery.mode="steer" bypasses existing queue and directly steers!
  //    b) sendNowIfBusy: true without delivery also directly steers, bypassing existing queue!
  activity = { state: 'running', since: '2026-12-26T10:01:00.000Z' };
  steerableTurnId = 'turn-steer-live';
  interruptibleTurnId = 'turn-steer-live';
  const q1 = await client.send(sessionId, '已有排队消息', randomUUID(), {
    delivery: { mode: 'queue' },
  });
  assert.equal(q1.queued, true);

  const steerDirect = await client.send(sessionId, '显式热插话绕过队列', randomUUID(), {
    delivery: { mode: 'steer', turnId: 'turn-steer-live' },
  });
  assert.notEqual(steerDirect.queued, true);
  assert.deepEqual(sentCalls.at(-1)?.delivery, { mode: 'steer', turnId: 'turn-steer-live' });
  assert.equal(sentCalls.at(-1)?.text, '显式热插话绕过队列');

  const snibSteer = await client.send(sessionId, 'sendNowIfBusy热插话', randomUUID(), {
    sendNowIfBusy: true,
  });
  assert.notEqual(snibSteer.queued, true);
  assert.deepEqual(sentCalls.at(-1)?.delivery, { mode: 'steer', turnId: 'turn-steer-live' });
  assert.equal(sentCalls.at(-1)?.text, 'sendNowIfBusy热插话');
  assert.equal((await client.sessionQueue(sessionId)).items.length, 1);

  // 5. Running non-steer non-interruptible / blocked states -> fail-closed 409, zero silent enqueue!
  steerableTurnId = undefined;
  interruptibleTurnId = undefined;
  await assert.rejects(
    client.send(sessionId, '不可打断时拒收', randomUUID(), { sendNowIfBusy: true }),
    (err: unknown) =>
      err instanceof PierClientError &&
      err.status === 409 &&
      err.code === 'queue_send_now_unavailable',
  );
  assert.equal((await client.sessionQueue(sessionId)).items.length, 1);

  // Waiting approval is also blocked fail-closed even if interruptibleTurnId is set
  interruptibleTurnId = 'turn-interrupt-live';
  approvals = [
    {
      key: 'appr-1',
      title: 'Run shell',
      description: 'Run command',
      choices: ['accept', 'decline'],
    },
  ];
  await assert.rejects(
    client.send(sessionId, '等待审批时拒收', randomUUID(), { sendNowIfBusy: true }),
    (err: unknown) =>
      err instanceof PierClientError &&
      err.status === 409 &&
      err.code === 'queue_send_now_unavailable',
  );
  assert.equal((await client.sessionQueue(sessionId)).items.length, 1);
  approvals = [];

  // session_in_use is also blocked fail-closed
  accessMode = 'read-only';
  accessReasonCode = 'session_in_use';
  await assert.rejects(
    client.send(sessionId, '被占用时拒收', randomUUID(), { sendNowIfBusy: true }),
    (err: unknown) =>
      err instanceof PierClientError &&
      err.status === 409 &&
      err.code === 'queue_send_now_unavailable',
  );
  assert.equal((await client.sessionQueue(sessionId)).items.length, 1);
  accessMode = 'reply';
  accessReasonCode = undefined;

  // 6. Running non-steer interruptible session -> sendNowIfBusy interrupts turn, prioritizes before q1, and drains first!
  const interruptReceipt = await client.send(sessionId, '打断插队优先发送', randomUUID(), {
    sendNowIfBusy: true,
  });
  assert.equal(interruptReceipt.queued, true);
  assert.ok(interruptReceipt.queuedId);
  assert.equal(interruptReceipt.queuePosition, 1);
  assert.equal(interruptReceipt.interruptedTurnId, 'turn-interrupt-live');
  assert.deepEqual(interruptedTurns, ['turn-interrupt-live']);

  await waitFor(async () => sentCalls.length >= 5);
  assert.equal(sentCalls[3]!.text, '打断插队优先发送');
  assert.equal(sentCalls[4]!.text, '已有排队消息');
  assert.equal((await client.sessionQueue(sessionId)).items.length, 0);

  // 7. [P0-2 local] Replay SAME requestId after sendNowIfBusy synthesized steer -> 100% idempotent, zero 409 request_conflict!
  activity = { state: 'running', since: '2026-12-26T10:05:00.000Z' };
  steerableTurnId = 'turn-steer-replay-1';
  interruptibleTurnId = 'turn-steer-replay-1';
  const replayReqId = randomUUID();
  const countBeforeReplay = sentCalls.length;
  const firstSteer = await client.send(sessionId, '合成steer幂等重放测试', replayReqId, {
    sendNowIfBusy: true,
  });
  assert.equal(sentCalls.length, countBeforeReplay + 1);
  assert.deepEqual(sentCalls.at(-1)?.delivery, { mode: 'steer', turnId: 'turn-steer-replay-1' });

  // Turn ends and session becomes idle -> replaying exact same requestId MUST return original receipt (no 409, no double-send!)
  activity = { state: 'idle' };
  steerableTurnId = undefined;
  interruptibleTurnId = undefined;
  const replayIdle = await client.send(sessionId, '合成steer幂等重放测试', replayReqId, {
    sendNowIfBusy: true,
  });
  assert.equal(replayIdle.turnId, firstSteer.turnId);
  assert.equal(sentCalls.length, countBeforeReplay + 1);

  // Even if another steer turn starts, replaying with the same requestId still converges idempotently
  activity = { state: 'running' };
  steerableTurnId = 'turn-steer-replay-2';
  const replayDifferentTurn = await client.send(sessionId, '合成steer幂等重放测试', replayReqId, {
    sendNowIfBusy: true,
  });
  assert.equal(replayDifferentTurn.turnId, firstSteer.turnId);
  assert.equal(sentCalls.length, countBeforeReplay + 1);

  // Tampering with text under the same requestId MUST still fail with 409 request_conflict
  await assert.rejects(
    client.send(sessionId, '被篡改的正文', replayReqId, { sendNowIfBusy: true }),
    (err: unknown) =>
      err instanceof PierClientError && err.status === 409 && err.code === 'request_conflict',
  );
});

test('R1 regressions: P0-1 race convergence + non-409 cancel cleanup, P0-2 remote identityDelivery replay, and P1-1 system terminal queue idempotency', async (t) => {
  // --- P0-1: skipAutoDrain + dispatching/delivered convergence + non-409 cancel cleanup ---
  const baseDetail = {
    acceptsImages: false,
    queueable: true,
    messages: [],
    access: { mode: 'reply' as const },
    interruptibleTurnId: 'turn-int-1',
    session: {
      id: 'claude.src.s1',
      nativeId: 's1',
      agent: 'claude' as const,
      title: 'Race Session',
      cwd: '/tmp/race',
      updatedAt: '2026-12-26T10:00:00.000Z',
      activity: { state: 'running' as const },
    },
  };
  const stubService = {
    async read() {
      return baseDetail;
    },
  } as unknown as PierService;
  const stubJournal = {
    async hasOperation() {
      return false;
    },
    async hasActiveSend() {
      return false;
    },
  } as unknown as Parameters<typeof resolveSendNowIfBusy>[0]['journal'];

  // Case P0-1a: sendNow throws 409 queue_dispatching while row already entered dispatching -> idempotent receipt, zero cancel!
  let skipAutoDrainSeen: boolean | undefined;
  let cancelledIds: string[] = [];
  const resDispatching = await resolveSendNowIfBusy({
    targetSessionId: 'claude.src.s1',
    requestedSessionId: 'claude.src.s1',
    redirected: false,
    requestId: 'req-race-disp',
    service: stubService,
    journal: stubJournal,
    sessionQueue: {
      enabled: true,
      hasActive: async () => false,
      sendNow: async () => {
        throw new PierError('queue_dispatching', '该消息已进入发送流程。', 409);
      },
      findById: async () => ({ status: 'dispatching' }),
      cancel: async (_sid: string, qid: string) => {
        cancelledIds.push(qid);
        return 'cancelled';
      },
    } as unknown as Parameters<typeof resolveSendNowIfBusy>[0]['sessionQueue'],
    enqueueToDaemon: async (opts) => {
      skipAutoDrainSeen = opts?.skipAutoDrain;
      return { nativeId: 's1', sessionId: 'claude.src.s1', queued: true, queuedId: 'q-race-1' };
    },
  });
  assert.equal(skipAutoDrainSeen, true, 'sendNowIfBusy must enqueue with skipAutoDrain: true');
  assert.equal(resDispatching.action, 'handled');
  assert.equal(resDispatching.receipt.queued, false);
  assert.equal(resDispatching.receipt.queuedId, 'q-race-1');
  assert.deepEqual(cancelledIds, []);

  // Case P0-1b: sendNow throws 503 device_offline (or 500) while row is still queued -> auto-cancels row so zero silent queue residue!
  for (const thrown of [
    new PierError('device_offline', '设备离线', 503),
    new Error('unexpected 500 boom'),
  ]) {
    cancelledIds = [];
    await assert.rejects(
      resolveSendNowIfBusy({
        targetSessionId: 'claude.src.s1',
        requestedSessionId: 'claude.src.s1',
        redirected: false,
        requestId: 'req-err-cleanup',
        service: stubService,
        journal: stubJournal,
        sessionQueue: {
          enabled: true,
          hasActive: async () => false,
          sendNow: async () => {
            throw thrown;
          },
          findById: async () => ({ status: 'queued' }),
          cancel: async (_sid: string, qid: string) => {
            cancelledIds.push(qid);
            return 'cancelled';
          },
        } as unknown as Parameters<typeof resolveSendNowIfBusy>[0]['sessionQueue'],
        enqueueToDaemon: async () => ({
          nativeId: 's1',
          sessionId: 'claude.src.s1',
          queued: true,
          queuedId: 'q-cleanup-1',
        }),
      }),
      (err: unknown) => err === thrown,
    );
    assert.deepEqual(
      cancelledIds,
      ['q-cleanup-1'],
      'row remaining queued on any sendNow error MUST be cancelled immediately',
    );
  }

  // Case P0-1c: sendNow throws queue_dispatching due to session_dispatching while row is still queued -> cancels & maps to 409 queue_send_now_unavailable
  cancelledIds = [];
  await assert.rejects(
    resolveSendNowIfBusy({
      targetSessionId: 'claude.src.s1',
      requestedSessionId: 'claude.src.s1',
      redirected: false,
      requestId: 'req-sess-disp',
      service: stubService,
      journal: stubJournal,
      sessionQueue: {
        enabled: true,
        hasActive: async () => false,
        sendNow: async () => {
          throw new PierError('queue_dispatching', '当前会话已有排队消息正在发送，请稍候。', 409);
        },
        findById: async () => ({ status: 'queued' }),
        cancel: async (_sid: string, qid: string) => {
          cancelledIds.push(qid);
          return 'cancelled';
        },
      } as unknown as Parameters<typeof resolveSendNowIfBusy>[0]['sessionQueue'],
      enqueueToDaemon: async () => ({
        nativeId: 's1',
        sessionId: 'claude.src.s1',
        queued: true,
        queuedId: 'q-sess-disp-1',
      }),
    }),
    (err: unknown) =>
      err instanceof PierError && err.status === 409 && err.code === 'queue_send_now_unavailable',
  );
  assert.deepEqual(cancelledIds, ['q-sess-disp-1']);

  // Case P0-1d: delivery_unknown (502) while row is dispatching MUST still fail closed (never fake success)
  await assert.rejects(
    resolveSendNowIfBusy({
      targetSessionId: 'claude.src.s1',
      requestedSessionId: 'claude.src.s1',
      redirected: false,
      requestId: 'req-unknown',
      service: stubService,
      journal: stubJournal,
      sessionQueue: {
        enabled: true,
        hasActive: async () => false,
        sendNow: async () => {
          throw new PierError('delivery_unknown', '断连未知', 502);
        },
        findById: async () => ({ status: 'dispatching' }),
        cancel: async () => 'cancelled',
      } as unknown as Parameters<typeof resolveSendNowIfBusy>[0]['sessionQueue'],
      enqueueToDaemon: async () => ({
        nativeId: 's1',
        sessionId: 'claude.src.s1',
        queued: true,
        queuedId: 'q-unknown-1',
      }),
    }),
    (err: unknown) =>
      err instanceof PierError && err.status === 502 && err.code === 'delivery_unknown',
  );

  // --- P0-2 / P0-R2-1 remote: never bypasses hub.call; upgraded nodes carry identityDelivery: null, legacy nodes recall only after post-auth request_conflict ---
  const registeredDigests = new Map<string, string>();
  const sentWireParams: Array<Record<string, unknown>> = [];
  let supportsDeliveryIdentity = true;
  let nextRemoteError: PierError | undefined;
  const fakeHub = {
    deviceCapabilities: () => (supportsDeliveryIdentity ? { sendDeliveryIdentity: true } : {}),
    store: {
      operationRoute: async (reqId: string) =>
        registeredDigests.has(reqId)
          ? {
              device: 'dev-1',
              session: 'claude.src.s1',
              digest: registeredDigests.get(reqId)!,
              recordedAt: '',
            }
          : undefined,
      registerOperation: async (
        reqId: string,
        device: string,
        session: string,
        kind: string,
        identity: object,
      ) => {
        const digest = JSON.stringify([device, session, kind, identity]);
        const prev = registeredDigests.get(reqId);
        if (prev && prev !== digest) {
          throw new PierError('request_conflict', 'digest mismatch', 409);
        }
        registeredDigests.set(reqId, digest);
      },
    },
    call: async (
      _device: string,
      _method: string,
      params: Record<string, unknown>,
      register?: () => Promise<void>,
    ) => {
      await register?.();
      sentWireParams.push(params);
      if (nextRemoteError) {
        const err = nextRemoteError;
        nextRemoteError = undefined;
        throw err;
      }
      return { nativeId: 's1', turnId: 'remote-turn-1', clientMessageId: 'remote-req-1' };
    },
  } as unknown as Parameters<typeof executeRemoteOperationDispatch>[0]['hub'];

  assert.deepEqual(
    buildRemoteOperationIdentity(
      'message',
      { text: 'hello', delivery: { mode: 'steer', turnId: 't-1' } },
      false,
      { identityDelivery: null },
    ),
    { text: 'hello' },
  );

  // Upgraded node: always calls hub.call with identityDelivery: null on wire (never bypasses remote auth/lock!)
  const remoteFirst = await executeRemoteOperationDispatch({
    hub: fakeHub,
    ref: { device: 'dev-1', session: 'claude.src.s1' },
    kind: 'message',
    requestId: 'remote-req-1',
    payload: { text: '远程直连steer测试', delivery: { mode: 'steer', turnId: 't-remote-1' } },
    options: { identityDelivery: null },
    recallRemoteOperation: async () => undefined,
  });
  assert.equal(sentWireParams.length, 1);
  assert.equal(sentWireParams[0]!.identityDelivery, null);
  assert.equal((remoteFirst as { turnId?: string }).turnId, 'remote-turn-1');

  // Upgraded node replay still invokes hub.call so remote auth/lock run authoritatively!
  nextRemoteError = new PierError('permission_locked', 'locked', 403);
  await assert.rejects(
    executeRemoteOperationDispatch({
      hub: fakeHub,
      ref: { device: 'dev-1', session: 'claude.src.s1' },
      kind: 'message',
      requestId: 'remote-req-1',
      payload: { text: '远程直连steer测试' },
      options: { identityDelivery: null },
      recallRemoteOperation: async () => undefined,
    }),
    (err: unknown) =>
      err instanceof PierError && err.status === 403 && err.code === 'permission_locked',
  );
  assert.equal(sentWireParams.length, 2);
  assert.equal(sentWireParams[1]!.identityDelivery, null);

  // Legacy node (no sendDeliveryIdentity): omits identityDelivery on wire, NEVER swallows 403/404,
  // and recalls retained receipt ONLY on post-auth 409 request_conflict!
  supportsDeliveryIdentity = false;
  await executeRemoteOperationDispatch({
    hub: fakeHub,
    ref: { device: 'dev-1', session: 'claude.src.s1' },
    kind: 'message',
    requestId: 'remote-legacy-1',
    payload: { text: '旧节点steer测试', delivery: { mode: 'steer', turnId: 't-legacy-1' } },
    options: { identityDelivery: null },
    recallRemoteOperation: async () => undefined,
  });
  assert.equal('identityDelivery' in sentWireParams.at(-1)!, false);

  nextRemoteError = new PierError('session_not_found', 'not found', 404);
  await assert.rejects(
    executeRemoteOperationDispatch({
      hub: fakeHub,
      ref: { device: 'dev-1', session: 'claude.src.s1' },
      kind: 'message',
      requestId: 'remote-legacy-1',
      payload: { text: '旧节点steer测试' },
      options: { identityDelivery: null },
      recallRemoteOperation: async () => undefined,
    }),
    (err: unknown) =>
      err instanceof PierError && err.status === 404 && err.code === 'session_not_found',
  );

  nextRemoteError = new PierError('request_conflict', 'legacy digest drift', 409);
  const legacyReplay = await executeRemoteOperationDispatch({
    hub: fakeHub,
    ref: { device: 'dev-1', session: 'claude.src.s1' },
    kind: 'message',
    requestId: 'remote-legacy-1',
    payload: { text: '旧节点steer测试' },
    sendPolicy: { inheritedPermissionMode: 'default' },
    options: { identityDelivery: null },
    recallRemoteOperation: async () => ({
      requestId: 'remote-legacy-1',
      sessionId: 'device.dev-1.claude.src.s1',
      cwd: '/tmp/race',
      recordedAt: '2026-12-26T10:00:00.000Z',
      kind: 'message',
      state: 'completed',
      receipt: { nativeId: 's1', turnId: 'remote-legacy-turn', clientMessageId: 'remote-legacy-1' },
    }),
  });
  assert.deepEqual(legacyReplay, {
    receipt: { nativeId: 's1', turnId: 'remote-legacy-turn', clientMessageId: 'remote-legacy-1' },
    dispatched: false,
  });

  // --- P1-1: sendSystemMessage terminal queue row (delivered via steerRequestId) converges idempotently without double-send ---
  const dir = await mkdtemp(join(tmpdir(), 'pier-sys-terminal-idem-'));
  const nativeId = 'claude-sys-idem';
  let activity: Activity = { state: 'running', since: '2026-12-26T10:00:00.000Z' };
  let steerableTurnId: string | undefined = 'turn-sys-1';
  const sysSent: Array<{ text: string; requestId?: string }> = [];
  const sysAdapter: Adapter = {
    agent: 'claude',
    supportsTurnDelivery: true,
    async list() {
      return [
        {
          nativeId,
          title: 'System Idempotency Target',
          cwd: dir,
          updatedAt: '2026-12-26T10:00:00.000Z',
          activity,
        },
      ];
    },
    async lookup() {
      return {
        nativeId,
        title: 'System Idempotency Target',
        cwd: dir,
        updatedAt: '2026-12-26T10:00:00.000Z',
        activity,
      };
    },
    async read() {
      return {
        session: {
          nativeId,
          title: 'System Idempotency Target',
          cwd: dir,
          updatedAt: '2026-12-26T10:00:00.000Z',
          activity,
        },
        messages: [],
        steerableTurnId,
        access: { mode: 'reply' as const },
      };
    },
    async send(id, text, _images, _settings, context) {
      sysSent.push({ text, requestId: context?.requestId });
      return {
        nativeId: id,
        turnId: `sys-turn-${sysSent.length}`,
        clientMessageId: context?.requestId,
      };
    },
  };

  let capturedHost: import('../packages/core/src/plugin.ts').PierPluginServerHost | undefined;
  const journal = new SendJournal(join(dir, 'state'));
  const service = new PierService([{ adapter: sysAdapter, source: 'claude-sys' }], () => true);
  const server = buildServer({
    service,
    journal,
    plugins: [
      {
        id: 'test-sys-idem',
        name: 'Test System Idem',
        version: '0.0.1',
        protocolVersion: 1,
        server(host) {
          capturedHost = host;
        },
      },
    ],
  });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  const adminClient = new PierClient({ baseUrl, token: journal.token });
  const sysSessionId = (await adminClient.list()).sessions[0]!.id;
  assert.ok(capturedHost);

  // 1. Enqueue system message while busy
  const sysReqId = randomUUID();
  const queuedSys = await capturedHost.sendSystemMessage(sysSessionId, '系统回调消息', sysReqId, {
    queueIfBusy: true,
    sender: { kind: 'plugin', label: 'Test' },
  });
  assert.equal(queuedSys.queued, true);
  assert.ok(queuedSys.queuedId);

  // 2. Deliver that queued system message via sendNow steer (which uses a derived steerRequestId, NOT sysReqId!)
  const steeredSys = await adminClient.sendQueuedMessageNow(sysSessionId, queuedSys.queuedId!);
  assert.equal(steeredSys.mode, 'steered');
  assert.equal(sysSent.length, 1);
  assert.notEqual(sysSent[0]!.requestId, sysReqId);

  // 3. Session becomes idle; replay sendSystemMessage with the EXACT SAME sysReqId -> MUST converge on terminal 'delivered' row with ZERO double-send!
  activity = { state: 'idle' };
  steerableTurnId = undefined;
  const replaySys = await capturedHost.sendSystemMessage(sysSessionId, '系统回调消息', sysReqId, {
    queueIfBusy: true,
    sender: { kind: 'plugin', label: 'Test' },
  });
  assert.equal(replaySys.clientMessageId, sysReqId);
  assert.equal(
    sysSent.length,
    1,
    'terminal delivered queue row must prevent duplicate system send',
  );
});
