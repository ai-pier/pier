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
import { buildServer } from '../apps/daemon/src/server.ts';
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
