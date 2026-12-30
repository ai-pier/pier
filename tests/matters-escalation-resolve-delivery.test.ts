import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { chromium, type Page } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  PierError,
  type Adapter,
  type Message,
  type NativeChange,
  type NativeSession,
  type Receipt,
  type TurnDelivery,
  type TurnSummary,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/client.ts';
import { MattersClient } from '../plugins/matters/src/client.ts';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';

interface SessionSimState {
  session: NativeSession;
  messages: Message[];
  turns: TurnSummary[];
  access?: { mode: 'reply' } | { mode: 'read-only'; reason: string };
  steerableTurnId?: string;
  queueableTurnId?: string;
  interruptibleTurnId?: string;
  sendHandler?: (input: {
    text: string;
    requestId?: string;
    delivery?: TurnDelivery;
  }) => Promise<Receipt> | Receipt;
}

interface RecordedSend {
  nativeId: string;
  text: string;
  requestId?: string;
  delivery?: TurnDelivery;
}

async function waitForCondition(
  fn: () => Promise<boolean>,
  timeoutMs = 5_000,
  intervalMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

async function createDeliveryFixture(
  t: TestContext,
  opts?: { withWeb?: boolean; coalesceMs?: number },
) {
  const root = await mkdtemp(join(tmpdir(), 'pier-matters-resolve-delivery-'));
  const supNativeId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const childNativeId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const baseTime = '2026-12-22T22:00:00.000Z';

  const makeDefaultState = (nativeId: string, title: string): SessionSimState => ({
    session: {
      nativeId,
      title,
      activity: { state: 'idle' },
      cwd: root,
      updatedAt: baseTime,
    },
    messages: [
      {
        id: `${nativeId}-m1`,
        turnId: 'turn-0',
        role: 'user',
        text: '请推进当前任务并在需要确认时发起拍板。',
        at: baseTime,
      },
      {
        id: `${nativeId}-m2`,
        turnId: 'turn-0',
        role: 'assistant',
        text: '已整理候选方案并等待你的拍板决定。',
        at: baseTime,
      },
    ],
    turns: [{ id: 'turn-0', status: 'completed' }],
  });

  const states = new Map<string, SessionSimState>([
    [supNativeId, makeDefaultState(supNativeId, '主控会话（Agy CLI）')],
    [childNativeId, makeDefaultState(childNativeId, '子任务执行会话')],
  ]);
  const sends: RecordedSend[] = [];
  const listeners = new Set<(change: NativeChange) => void>();

  const adapter: Adapter = {
    agent: 'codex',
    supportsTurnDelivery: true,
    async list() {
      return [...states.values()].map((s) => s.session);
    },
    async lookup(nativeId) {
      const state = states.get(nativeId);
      if (!state) throw new PierError('session_not_found', 'not found', 404);
      return state.session;
    },
    async read(nativeId) {
      const state = states.get(nativeId);
      if (!state) throw new PierError('session_not_found', 'not found', 404);
      const isRunning = state.session.activity?.state === 'running';
      const activeTurnId = state.steerableTurnId ?? state.queueableTurnId ?? 'turn-running';
      const hasActiveTurn = state.turns.some((turn) => turn.id === activeTurnId);
      return {
        session: state.session,
        messages: [...state.messages],
        turns: [
          ...state.turns,
          ...(isRunning && !hasActiveTurn
            ? [{ id: activeTurnId, status: 'running' as const }]
            : []),
        ],
        access: state.access ?? { mode: 'reply' },
        ...(state.steerableTurnId && { steerableTurnId: state.steerableTurnId }),
        ...(state.queueableTurnId && { queueableTurnId: state.queueableTurnId }),
        ...(state.interruptibleTurnId && { interruptibleTurnId: state.interruptibleTurnId }),
      };
    },
    async observe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async send(nativeId, text, _images, _settings, context) {
      const state = states.get(nativeId);
      if (!state) throw new PierError('session_not_found', 'not found', 404);
      sends.push({
        nativeId,
        text,
        requestId: context?.requestId,
        delivery: context?.delivery,
      });
      if (state.sendHandler) {
        return await state.sendHandler({
          text,
          requestId: context?.requestId,
          delivery: context?.delivery,
        });
      }
      if (context?.delivery?.mode === 'queue') {
        return {
          nativeId,
          queuedId: `queued-${sends.length}`,
          clientMessageId: context.requestId,
        };
      }
      return {
        nativeId,
        turnId: context?.delivery?.turnId ?? `turn-start-${sends.length}`,
        clientMessageId: context?.requestId,
      };
    },
  };

  const service = new PierService([{ adapter, source: 'sim' }], () => true);
  const journal = new SendJournal(join(root, 'journal'));
  const providers = new ProviderStore(join(root, 'providers'), {});
  const server = buildServer({
    service,
    journal,
    providers,
    plugins: [createMattersPlugin({ coalesceMs: opts?.coalesceMs ?? 60_000 })],
    ...(opts?.withWeb && {
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    }),
  });
  const base = await server.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl: base, token: journal.token });
  const matters = new MattersClient(client);

  const sessions = (await client.list()).sessions;
  const supSessionId = sessions.find((s) => s.nativeId === supNativeId)!.id;
  const childSessionId = sessions.find((s) => s.nativeId === childNativeId)!.id;

  const matter = await matters.createMatter({
    title: '拍板投递与移动端适配验证',
    summary: '验证运行中按能力投递与移动端窄屏不遮挡',
  });
  await matters.assignSessionMatter(matter.id, {
    sessionId: supSessionId,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  await matters.assignSessionMatter(matter.id, {
    sessionId: childSessionId,
    role: 'member',
    contextMode: 'collaborate',
  });

  t.after(async () => {
    await server.close();
    await service.close();
    journal.close();
    await rm(root, { recursive: true, force: true });
  });

  const emitChange = (change: NativeChange) => {
    for (const listener of listeners) {
      listener(change);
    }
  };

  const setRunning = (
    nativeId: string,
    turnId: string,
    caps?: { queueableTurnId?: string; steerableTurnId?: string; interruptibleTurnId?: string },
  ) => {
    const state = states.get(nativeId)!;
    const now = new Date().toISOString();
    state.session = { ...state.session, activity: { state: 'running' }, updatedAt: now };
    state.queueableTurnId = caps?.queueableTurnId;
    state.steerableTurnId = caps?.steerableTurnId;
    state.interruptibleTurnId = caps?.interruptibleTurnId;
    if (!state.turns.some((turn) => turn.id === turnId)) {
      state.turns.push({ id: turnId, status: 'running' });
    }
    emitChange({
      nativeId,
      scope: 'session',
      transition: { type: 'turn.started', turnId },
    });
  };

  const emitIdle = (
    nativeId: string,
    turnId: string,
    extra?: { userMessage?: { text: string; sourceMessageId?: string }; assistantText?: string },
  ) => {
    const state = states.get(nativeId)!;
    const now = new Date().toISOString();
    if (extra?.userMessage) {
      state.messages.push({
        id: `${nativeId}-u-${turnId}`,
        turnId,
        role: 'user',
        text: extra.userMessage.text,
        sourceMessageId: extra.userMessage.sourceMessageId,
        at: now,
      });
    }
    if (extra?.assistantText) {
      state.messages.push({
        id: `${nativeId}-a-${turnId}`,
        turnId,
        role: 'assistant',
        text: extra.assistantText,
        at: now,
      });
    }
    const existingTurn = state.turns.find((turn) => turn.id === turnId);
    if (existingTurn) existingTurn.status = 'completed';
    else state.turns.push({ id: turnId, status: 'completed' });
    state.session = { ...state.session, activity: { state: 'idle' }, updatedAt: now };
    state.steerableTurnId = undefined;
    state.queueableTurnId = undefined;
    state.interruptibleTurnId = undefined;
    emitChange({
      nativeId,
      scope: 'messages',
      transition: { type: 'turn.completed', turnId },
    });
  };

  return {
    base,
    token: journal.token,
    client,
    matters,
    matterId: matter.id,
    supNativeId,
    childNativeId,
    supSessionId,
    childSessionId,
    states,
    sends,
    setRunning,
    emitIdle,
    emitChange,
  };
}

async function createEscalatedDelegation(
  matters: MattersClient,
  matterId: string,
  supervisorSessionId: string,
  childSessionId: string,
  options = ['方案 A：立即推进', '方案 B：暂缓观察'],
) {
  const delegation = await matters.createDelegation({
    matterId,
    supervisorSessionId,
    childSessionId,
    goal: '验证拍板卡片在运行态与空闲态的投递行为',
  });
  return matters.escalateDelegation(delegation.id, {
    reason: '需要确认后续执行方案。',
    options,
    toHuman: true,
  });
}

test('resolve route selects queue/steer/start delivery, guards queued old-turn idle across drained eventQueue, and advances on queued turn completion', async (t) => {
  // Small coalesceMs so any stale/erroneous supervisor callback would fire immediately and be caught.
  const f = await createDeliveryFixture(t, { coalesceMs: 25 });

  // 1. Target running + queueableTurnId & steerableTurnId -> prefers queue, registers delegation input,
  //    blocks premature review on old turn idle even after eventQueue drains, then advances cleanly on queued turn completion.
  {
    const childState = f.states.get(f.childNativeId)!;
    f.setRunning(f.childNativeId, 'turn-queue-1', {
      queueableTurnId: 'turn-queue-1',
      steerableTurnId: 'turn-steer-1',
    });
    const escalated = await createEscalatedDelegation(
      f.matters,
      f.matterId,
      f.supSessionId,
      f.childSessionId,
    );
    const reqId = randomUUID();
    childState.sendHandler = async ({ requestId }) => {
      // Simulate the older turn finishing with its own stale assistant reply while the queued decision is being accepted.
      f.emitIdle(f.childNativeId, 'turn-queue-1', {
        assistantText: '旧轮次 turn-queue-1 的阶段性输出（尚未处理拍板决定）。',
      });
      return {
        nativeId: f.childNativeId,
        queuedId: 'queued-decision-1',
        clientMessageId: requestId,
      };
    };

    const res = await f.matters.resolveDelegationEscalation(escalated.id, {
      requestId: reqId,
      escalationRevision: escalated.escalationRevision,
      target: 'child',
      optionIndex: 0,
    });
    childState.sendHandler = undefined;

    assert.equal(f.sends.length, 1);
    assert.deepEqual(f.sends[0]!.delivery, { mode: 'queue', turnId: 'turn-queue-1' });
    assert.equal(f.sends[0]!.requestId, reqId);
    assert.equal(res.receipt?.queuedId, 'queued-decision-1');
    assert.equal(res.delegation.status, 'active');
    assert.equal(res.delegation.lastChildActivity, 'running');
    assert.equal(res.delegation.pendingEscalationClaim, undefined);

    // Emit another idle edge for the completed old turn AFTER resolve settles, then wait for eventQueue + coalesce to drain.
    f.emitChange({ nativeId: f.childNativeId, scope: 'session' });
    await new Promise((resolve) => setTimeout(resolve, 250));

    const wsAfterOldTurn = await f.matters.mattersWorkspace();
    const afterOldTurn = wsAfterOldTurn.delegations.find((d) => d.id === escalated.id)!;
    assert.equal(
      afterOldTurn.status,
      'active',
      'old turn idle must NOT prematurely transition queued escalation resolve to reviewing/needs-human',
    );
    assert.equal(
      afterOldTurn.pendingCallback,
      false,
      'must NOT schedule stale supervisor callback',
    );
    assert.equal(afterOldTurn.autoRounds, 0);
    assert.equal(
      f.sends.filter((s) => s.nativeId === f.supNativeId).length,
      0,
      'must NOT wake supervisor before queued turn runs',
    );

    // Now the queued decision starts a fresh turn (turn-queue-2), consumes the decision, and completes.
    f.setRunning(f.childNativeId, 'turn-queue-2');
    f.emitIdle(f.childNativeId, 'turn-queue-2', {
      userMessage: {
        text: '人工拍板决定：方案 A：立即推进',
        sourceMessageId: reqId,
      },
      assistantText: '已按方案 A 完成全部改动并通过验证。',
    });

    await waitForCondition(async () => {
      const ws = await f.matters.mattersWorkspace();
      const current = ws.delegations.find((d) => d.id === escalated.id);
      const supSends = f.sends.filter((s) => s.nativeId === f.supNativeId);
      return current?.status === 'reviewing' && supSends.length === 1;
    });

    const wsAfterQueuedTurn = await f.matters.mattersWorkspace();
    const reviewed = wsAfterQueuedTurn.delegations.find((d) => d.id === escalated.id)!;
    assert.equal(reviewed.status, 'reviewing');
    assert.equal(reviewed.autoRounds, 1);
    const supCallback = f.sends.find((s) => s.nativeId === f.supNativeId)!;
    assert.match(supCallback.text, /已按方案 A 完成全部改动并通过验证/);
  }

  // 2. Target running + only steerableTurnId (Agy CLI running turn) -> sends steer delivery
  {
    const supState = f.states.get(f.supNativeId)!;
    supState.session = { ...supState.session, activity: { state: 'running' } };
    supState.queueableTurnId = undefined;
    supState.steerableTurnId = 'turn-steer-only';
    supState.sendHandler = undefined;

    const escalated = await createEscalatedDelegation(
      f.matters,
      f.matterId,
      f.supSessionId,
      f.childSessionId,
    );
    const sendsBefore = f.sends.length;
    const reqId = randomUUID();
    const res = await f.matters.resolveDelegationEscalation(escalated.id, {
      requestId: reqId,
      escalationRevision: escalated.escalationRevision,
      target: 'supervisor',
      optionIndex: 1,
    });

    assert.equal(f.sends.length, sendsBefore + 1);
    assert.deepEqual(f.sends.at(-1)!.delivery, { mode: 'steer', turnId: 'turn-steer-only' });
    assert.equal(f.sends.at(-1)!.requestId, reqId);
    assert.equal(res.delegation.escalation?.resolvedTarget, 'supervisor');
    assert.equal(res.delegation.pendingEscalationClaim, undefined);
  }

  // 3. Target running + neither queueableTurnId nor steerableTurnId -> automatically enters Daemon
  //    durable session queue (HTTP 200, zero 409!) with authoritative human sender, then drains on idle!
  {
    const supState = f.states.get(f.supNativeId)!;
    supState.session = { ...supState.session, activity: { state: 'running' } };
    supState.queueableTurnId = undefined;
    supState.steerableTurnId = undefined;
    supState.sendHandler = undefined;
    f.emitChange({ nativeId: f.supNativeId, scope: 'session' });

    const escalated = await createEscalatedDelegation(
      f.matters,
      f.matterId,
      f.supSessionId,
      f.childSessionId,
    );
    const sendsBefore = f.sends.length;
    const queuedReqId = randomUUID();
    const res = await f.matters.resolveDelegationEscalation(escalated.id, {
      requestId: queuedReqId,
      escalationRevision: escalated.escalationRevision,
      target: 'supervisor',
      optionIndex: 0,
    });
    assert.equal(
      res.receipt?.queued,
      true,
      'must enqueue into Daemon queue instead of throwing 409',
    );
    assert.ok(res.receipt?.queuedId);
    assert.equal(res.receipt?.queuePosition, 1);
    assert.equal(res.delegation.pendingEscalationClaim, undefined);
    assert.equal(f.sends.length, sendsBefore, 'queued decision must wait until target turns idle');

    // Verify authoritative sender & queue visibility
    const queue = await f.client.sessionQueue(f.supSessionId);
    assert.equal(queue.items.length, 1);
    assert.equal(queue.items[0]!.id, res.receipt?.queuedId);
    assert.equal(queue.items[0]!.sender?.kind, 'user');
    assert.equal(queue.items[0]!.sender?.label, '人工拍板');
    assert.equal(queue.items[0]!.cancellable, true);
    assert.match(queue.items[0]!.text, /方案 A：立即推进/);

    // Transition supervisor to idle -> drainer dispatches queued decision automatically!
    f.emitIdle(f.supNativeId, 'turn-sup-running');
    await waitForCondition(async () => f.sends.length === sendsBefore + 1);
    assert.equal(f.sends.at(-1)!.nativeId, f.supNativeId);
    assert.equal(f.sends.at(-1)!.requestId, queuedReqId);
    assert.equal(f.sends.at(-1)!.delivery, undefined);
    assert.match(f.sends.at(-1)!.text, /方案 A：立即推进/);
    assert.equal((await f.client.sessionQueue(f.supSessionId)).items.length, 0);
  }

  // 3b. Child target running without native queue/steer -> enters Daemon queue, guards old-turn idle,
  //     auto-drains when old turn finishes, and advances to reviewing after queued turn completes!
  {
    const childState = f.states.get(f.childNativeId)!;
    f.setRunning(f.childNativeId, 'turn-child-nosteer-1');
    childState.queueableTurnId = undefined;
    childState.steerableTurnId = undefined;
    childState.sendHandler = undefined;

    const escalated = await createEscalatedDelegation(
      f.matters,
      f.matterId,
      f.supSessionId,
      f.childSessionId,
    );
    const childSendsBefore = f.sends.filter((s) => s.nativeId === f.childNativeId).length;
    const supSendsBefore = f.sends.filter((s) => s.nativeId === f.supNativeId).length;
    const childReqId = randomUUID();
    const res = await f.matters.resolveDelegationEscalation(escalated.id, {
      requestId: childReqId,
      escalationRevision: escalated.escalationRevision,
      target: 'child',
      optionIndex: 0,
    });
    assert.equal(res.receipt?.queued, true);
    assert.ok(res.receipt?.queuedId);
    assert.equal(res.delegation.status, 'active');
    assert.equal(res.delegation.lastChildActivity, 'running');
    assert.equal(
      f.sends.filter((s) => s.nativeId === f.childNativeId).length,
      childSendsBefore,
      'must hold in Daemon queue while old turn runs',
    );

    // Old turn ends -> Daemon drainer dispatches queued decision to child; Matters must NOT
    // prematurely complete review on the old turn.
    childState.sendHandler = async ({ requestId }) => {
      f.setRunning(f.childNativeId, 'turn-child-nosteer-2');
      return {
        nativeId: f.childNativeId,
        turnId: 'turn-child-nosteer-2',
        clientMessageId: requestId,
      };
    };
    f.emitIdle(f.childNativeId, 'turn-child-nosteer-1', {
      assistantText: '旧轮次阶段输出（尚未执行拍板）。',
    });
    await waitForCondition(
      async () =>
        f.sends.filter((s) => s.nativeId === f.childNativeId).length === childSendsBefore + 1 &&
        (await f.client.sessionQueue(f.childSessionId)).items.length === 0,
    );
    childState.sendHandler = undefined;
    assert.equal(
      f.sends.filter((s) => s.nativeId === f.supNativeId).length,
      supSendsBefore,
      'must NOT wake supervisor before queued turn completes',
    );

    // Queued turn completes -> delegation transitions to reviewing and notifies supervisor!
    f.emitIdle(f.childNativeId, 'turn-child-nosteer-2', {
      userMessage: { text: '人工拍板决定：方案 A：立即推进', sourceMessageId: childReqId },
      assistantText: '已通过通用队列收到拍板并完成任务。',
    });
    await waitForCondition(async () => {
      const ws = await f.matters.mattersWorkspace();
      const current = ws.delegations.find((d) => d.id === escalated.id);
      return (
        current?.status === 'reviewing' &&
        f.sends.filter((s) => s.nativeId === f.supNativeId).length === supSendsBefore + 1
      );
    });
  }

  // 3c. Target running AND read-only (`queueable: false`) -> releases claim and returns 409 without sending
  {
    const supState = f.states.get(f.supNativeId)!;
    supState.session = { ...supState.session, activity: { state: 'running' } };
    supState.access = { mode: 'read-only', reason: '只读会话' };
    supState.queueableTurnId = undefined;
    supState.steerableTurnId = undefined;
    supState.sendHandler = undefined;

    const escalated = await createEscalatedDelegation(
      f.matters,
      f.matterId,
      f.supSessionId,
      f.childSessionId,
    );
    const sendsBefore = f.sends.length;
    await assert.rejects(
      () =>
        f.matters.resolveDelegationEscalation(escalated.id, {
          requestId: randomUUID(),
          escalationRevision: escalated.escalationRevision,
          target: 'supervisor',
          optionIndex: 0,
        }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal((error as { status?: number }).status, 409);
        assert.equal((error as { code?: string }).code, 'send_in_progress');
        return true;
      },
    );
    assert.equal(f.sends.length, sendsBefore);
    const ws = await f.matters.mattersWorkspace();
    const refreshed = ws.delegations.find((d) => d.id === escalated.id)!;
    assert.equal(refreshed.status, 'needs-human');
    assert.equal(refreshed.pendingEscalationClaim, undefined, 'claim must be released cleanly');

    // 4. Same delegation after target becomes writable + idle -> sends normal start (no delivery)
    supState.access = { mode: 'reply' };
    supState.session = { ...supState.session, activity: { state: 'idle' } };
    f.emitChange({ nativeId: f.supNativeId, scope: 'session' });
    const retryReqId = randomUUID();
    const res = await f.matters.resolveDelegationEscalation(escalated.id, {
      requestId: retryReqId,
      escalationRevision: escalated.escalationRevision,
      target: 'supervisor',
      optionIndex: 0,
    });
    assert.equal(f.sends.length, sendsBefore + 1);
    assert.equal(f.sends.at(-1)!.delivery, undefined);
    assert.equal(f.sends.at(-1)!.requestId, retryReqId);
    assert.equal(res.delegation.pendingEscalationClaim, undefined);
  }

  // 5. Race condition: target was running during GET detail, but turn ended right before POST messages (turn_changed)
  // Must release claim, never auto-resend, and allow clean next click once idle.
  {
    const supState = f.states.get(f.supNativeId)!;
    supState.session = { ...supState.session, activity: { state: 'running' } };
    supState.queueableTurnId = undefined;
    supState.steerableTurnId = 'turn-ending-race';
    supState.sendHandler = () => {
      throw new PierError('turn_changed', '该轮次已结束或执行端已变更。', 409);
    };

    const escalated = await createEscalatedDelegation(
      f.matters,
      f.matterId,
      f.supSessionId,
      f.childSessionId,
    );
    const sendsBefore = f.sends.length;
    await assert.rejects(
      () =>
        f.matters.resolveDelegationEscalation(escalated.id, {
          requestId: randomUUID(),
          escalationRevision: escalated.escalationRevision,
          target: 'supervisor',
          optionIndex: 0,
        }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal((error as { status?: number }).status, 409);
        assert.equal((error as { code?: string }).code, 'turn_changed');
        assert.match(error.message, /当前轮次刚刚结束或已变更/);
        return true;
      },
    );
    assert.equal(f.sends.length, sendsBefore + 1, 'must not auto-resend on turn_changed');
    assert.deepEqual(f.sends.at(-1)!.delivery, { mode: 'steer', turnId: 'turn-ending-race' });

    const ws = await f.matters.mattersWorkspace();
    const refreshed = ws.delegations.find((d) => d.id === escalated.id)!;
    assert.equal(refreshed.status, 'needs-human');
    assert.equal(
      refreshed.pendingEscalationClaim,
      undefined,
      'turn_changed must release claim cleanly',
    );

    // Next click after turn finishes succeeds cleanly without delivery
    supState.session = { ...supState.session, activity: { state: 'idle' } };
    supState.steerableTurnId = undefined;
    supState.sendHandler = undefined;
    const res = await f.matters.resolveDelegationEscalation(escalated.id, {
      requestId: randomUUID(),
      escalationRevision: escalated.escalationRevision,
      target: 'supervisor',
      optionIndex: 0,
    });
    assert.equal(f.sends.length, sendsBefore + 2);
    assert.equal(f.sends.at(-1)!.delivery, undefined);
    assert.equal(res.delegation.pendingEscalationClaim, undefined);
  }
});

test('mobile ThreadTopEscalations stays bounded and scrollable without overlapping running bar or composer (390x667 & 390x844, light & dark)', async (t) => {
  const f = await createDeliveryFixture(t, { withWeb: true });

  // Supervisor is actively running with steer + interrupt support so both RunningBar and Composer are visible.
  const supState = f.states.get(f.supNativeId)!;
  supState.session = { ...supState.session, activity: { state: 'running' } };
  supState.steerableTurnId = 'turn-live-agy';
  supState.interruptibleTurnId = 'turn-live-agy';

  const longOptions = [
    '方案 A：保留当前灰度发布窗口并补齐移动端运行态拍板卡片回归验证与监控告警阈值校验',
    '方案 B：立即按运行中智能投递策略放量，优先走队列投递并在不支持队列时回落到实时补充引导',
    '方案 C：暂缓本次切换，先在独立分支完成全量回归与多端窄屏截图核对后再统一合入发布',
  ];
  const escalated = await createEscalatedDelegation(
    f.matters,
    f.matterId,
    f.supSessionId,
    f.childSessionId,
    longOptions,
  );

  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  });
  t.after(async () => {
    await browser.close();
  });

  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page: Page = await context.newPage();
  t.after(async () => {
    await context.close();
  });

  await page.goto(
    `${f.base}/#token=${encodeURIComponent(f.token)}&session=${encodeURIComponent(f.supSessionId)}`,
    { waitUntil: 'domcontentloaded' },
  );

  const strip = page.getByTestId('thread-escalation-strip');
  const card = page.locator(
    `[data-testid="thread-escalation-card"][data-delegation-id="${escalated.id}"]`,
  );
  const composer = page.locator('.composer');
  const runningBar = page.locator('[data-running-bar]');
  await card.waitFor({ timeout: 15_000 });
  await composer.waitFor({ timeout: 15_000 });
  await runningBar.waitFor({ timeout: 15_000 });

  const viewports = [
    { width: 390, height: 667, label: '390x667' },
    { width: 390, height: 844, label: '390x844' },
  ] as const;
  const themes = ['light', 'dark'] as const;

  for (const vp of viewports) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    for (const theme of themes) {
      await page.evaluate((nextTheme) => {
        document.documentElement.setAttribute('data-theme', nextTheme);
      }, theme);
      await page.waitForTimeout(80);
      const tag = `${vp.label}-${theme}`;

      // 1. Zero horizontal overflow
      const overflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      assert.equal(
        overflow.scrollWidth,
        overflow.innerWidth,
        `${tag}: expected zero horizontal overflow`,
      );

      // 2. Bounded, scrollable strip that never overlaps running bar or composer
      const metrics = await strip.evaluate((el) => {
        const style = getComputedStyle(el);
        return {
          clientHeight: el.clientHeight,
          scrollHeight: el.scrollHeight,
          overflowY: style.overflowY,
          overscrollBehavior: style.overscrollBehavior,
        };
      });
      assert.ok(
        metrics.overflowY === 'auto' || metrics.overflowY === 'scroll',
        `${tag}: strip must be vertically scrollable (got ${metrics.overflowY})`,
      );
      assert.match(metrics.overscrollBehavior, /contain/, `${tag}: overscroll must be contained`);
      assert.ok(
        metrics.scrollHeight > metrics.clientHeight,
        `${tag}: long 3-option escalation card should scroll inside bounded strip (${metrics.scrollHeight} <= ${metrics.clientHeight})`,
      );

      const stripBox = await strip.boundingBox();
      const composerBox = await composer.boundingBox();
      const runningBox = await runningBar.boundingBox();
      assert.ok(stripBox && composerBox && runningBox, `${tag}: missing container boxes`);
      const stripBottom = stripBox.y + stripBox.height;
      assert.ok(
        stripBottom <= runningBox.y + 1,
        `${tag}: escalation strip overlaps running bar (${stripBottom} > ${runningBox.y})`,
      );
      assert.ok(
        stripBottom <= composerBox.y + 1,
        `${tag}: escalation strip overlaps composer (${stripBottom} > ${composerBox.y})`,
      );
      assert.ok(
        runningBox.y + runningBox.height <= vp.height + 1,
        `${tag}: running bar pushed outside viewport (${runningBox.y + runningBox.height} > ${vp.height})`,
      );
      assert.ok(
        composerBox.y + composerBox.height <= vp.height + 1,
        `${tag}: composer pushed outside viewport (${composerBox.y + composerBox.height} > ${vp.height})`,
      );

      // 3. Scrolling strip to the bottom brings the last option, custom input, and footer actions fully into view
      await strip.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      const lastOpt = card.getByTestId('escalation-option-btn').last();
      const customInput = card.getByTestId('escalation-custom-input');
      const cancelBtn = card.getByTestId('escalation-cancel-btn');
      const [lastOptBox, customBox, cancelBox] = await Promise.all([
        lastOpt.boundingBox(),
        customInput.boundingBox(),
        cancelBtn.boundingBox(),
      ]);
      assert.ok(lastOptBox && customBox && cancelBox, `${tag}: missing bottom control boxes`);

      const stripTop = stripBox.y;
      for (const [name, box] of [
        ['lastOption', lastOptBox],
        ['customInput', customBox],
        ['cancelBtn', cancelBox],
      ] as const) {
        assert.ok(
          box.y >= stripTop - 1 && box.y + box.height <= stripBottom + 1,
          `${tag}: ${name} must be visible inside scrolled strip (${box.y}..${box.y + box.height} vs ${stripTop}..${stripBottom})`,
        );
        assert.ok(
          box.y + box.height <= runningBox.y + 1,
          `${tag}: ${name} must not overlap running bar (${box.y + box.height} > ${runningBox.y})`,
        );
        assert.ok(
          box.y + box.height <= composerBox.y + 1,
          `${tag}: ${name} must not overlap composer (${box.y + box.height} > ${composerBox.y})`,
        );
      }

      // Reset scroll for next iteration
      await strip.evaluate((el) => {
        el.scrollTop = 0;
      });
    }
  }

  // 4. Error banner stays readable & sticky in 390x667 when scrolled to bottom, and does not squeeze buttons
  await page.setViewportSize({ width: 390, height: 667 });
  supState.steerableTurnId = 'turn-live-agy';
  supState.queueableTurnId = undefined;
  supState.sendHandler = () => {
    throw new PierError('turn_changed', '该轮次已结束或执行端已变更。', 409);
  };
  await strip.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await card.getByTestId('escalation-option-btn').last().click();

  const errBanner = page.getByTestId('escalation-action-error');
  await errBanner.waitFor({ timeout: 10_000 });
  assert.match((await errBanner.textContent()) ?? '', /当前轮次刚刚结束或已变更/);

  for (const theme of themes) {
    await page.evaluate((nextTheme) => {
      document.documentElement.setAttribute('data-theme', nextTheme);
    }, theme);
    const [stripBox, errBox, closeBtnBox] = await Promise.all([
      strip.boundingBox(),
      errBanner.boundingBox(),
      errBanner.locator('button').boundingBox(),
    ]);
    assert.ok(stripBox && errBox && closeBtnBox, `error-${theme}: missing error banner boxes`);
    assert.ok(
      errBox.y >= stripBox.y - 1 && errBox.y + errBox.height <= stripBox.y + stripBox.height + 1,
      `error-${theme}: sticky error banner must stay visible while strip is scrolled`,
    );
    assert.ok(closeBtnBox.width >= 20, `error-${theme}: close button must not be squeezed`);
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    assert.equal(
      overflow.scrollWidth,
      overflow.innerWidth,
      `error-${theme}: no horizontal overflow`,
    );
  }

  // 5. Clicking option while running WITHOUT native steer/queue clears error banner, enqueues into
  //    Daemon queue with clear queued notice, shows in SessionQueueBar with cancel support, and auto-drains on idle!
  supState.steerableTurnId = undefined;
  supState.queueableTurnId = undefined;
  supState.sendHandler = undefined;
  f.emitChange({ nativeId: f.supNativeId, scope: 'session' });

  await strip.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await card.getByTestId('escalation-option-btn').last().click();
  await card.waitFor({ state: 'detached', timeout: 10_000 });
  assert.equal(await errBanner.count(), 0, 'red error banner must clear on queued resolve');

  const queuedNotice = page.getByTestId('escalation-queued-notice');
  await queuedNotice.waitFor({ timeout: 10_000 });
  assert.match((await queuedNotice.textContent()) ?? '', /已加入队列.*本轮结束后自动投递/);

  // SessionQueueBar displays the queued escalation decision with sender badge and cancel button
  const queueBar = page.getByTestId('reply-queue');
  await queueBar.getByText('已排队 1 条 · 等待发送').waitFor({ timeout: 10_000 });
  await queueBar.locator('summary').click();
  await queueBar
    .getByTestId('queue-item')
    .getByTestId('queue-sender-badge')
    .getByText('人工拍板')
    .waitFor();
  await queueBar.getByTestId('queue-item-cancel').waitFor();
  assert.match(await queueBar.getByTestId('queue-item-preview').innerText(), /方案 C/);

  // Supervisor goes idle -> drainer dispatches queued decision and clears queue bar
  const sendsBeforeIdle = f.sends.length;
  f.emitIdle(f.supNativeId, 'turn-live-agy');
  await queueBar.waitFor({ state: 'detached', timeout: 10_000 });
  assert.equal(f.sends.length, sendsBeforeIdle + 1);
  assert.match(f.sends.at(-1)!.text, /方案 C/);

  // 6. Fresh escalation while running WITH steerableTurnId still shows "发送中…" then delivers via steer
  supState.session = { ...supState.session, activity: { state: 'running' } };
  supState.steerableTurnId = 'turn-live-agy-2';
  supState.interruptibleTurnId = 'turn-live-agy-2';
  f.emitChange({ nativeId: f.supNativeId, scope: 'session' });
  const escalated2 = await createEscalatedDelegation(
    f.matters,
    f.matterId,
    f.supSessionId,
    f.childSessionId,
    longOptions,
  );
  const card2 = page.locator(
    `[data-testid="thread-escalation-card"][data-delegation-id="${escalated2.id}"]`,
  );
  await card2.waitFor({ timeout: 10_000 });

  let releaseSend!: () => void;
  const sendGate = new Promise<void>((resolve) => {
    releaseSend = resolve;
  });
  supState.sendHandler = async ({ requestId, delivery }) => {
    await sendGate;
    return {
      nativeId: f.supNativeId,
      turnId: delivery?.turnId ?? 'turn-live-agy-2',
      clientMessageId: requestId,
    };
  };

  await strip.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  const lastOptionBtn = card2.getByTestId('escalation-option-btn').last();
  await lastOptionBtn.click();
  await lastOptionBtn.getByText('发送中…', { exact: true }).waitFor({ timeout: 5_000 });
  assert.equal(await lastOptionBtn.isDisabled(), true, 'button must be disabled while sending');

  releaseSend();
  await card2.waitFor({ state: 'detached', timeout: 10_000 });
  assert.equal(f.sends.length, sendsBeforeIdle + 2);
  assert.deepEqual(f.sends.at(-1)!.delivery, { mode: 'steer', turnId: 'turn-live-agy-2' });
});
