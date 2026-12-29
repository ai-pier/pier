import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import {
  formatPeerMessageEnvelope,
  type Detail,
  type PierEvent,
  type Receipt,
  type Session,
} from '@ai-pier/core';
import type {
  PierPluginServerHost,
  PluginPostgresDatabaseContext,
  PluginSqlExecutor,
} from '@ai-pier/core/plugin';
import { callback, delegationCloseReason } from '../src/callback-state.ts';
import { prepareDelegationAutoRearm } from '../src/delegation-rearm.ts';
import { RecursiveDelegationEngine } from '../src/engine.ts';
import { MattersStore } from '../src/store.ts';
import { PostgresMattersStore } from '../src/store-postgres.ts';
import type { MattersStoreLike } from '../src/store-types.ts';

type StoreBackend = 'sqlite' | 'pglite';

function createPgliteContext(pg: PGlite): PluginPostgresDatabaseContext {
  const wrap = (client: Pick<PGlite, 'query'>): PluginSqlExecutor => ({
    async query<T extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ) {
      const res = await client.query<T>(sql, params ? [...params] : undefined);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
  });
  const base = wrap(pg);
  return {
    driver: 'postgres',
    schema: 'public',
    query: base.query,
    async transaction<T>(fn: (tx: PluginSqlExecutor) => Promise<T>): Promise<T> {
      return pg.transaction((tx) => fn(wrap(tx)));
    },
    async ping() {
      return true;
    },
  };
}

async function openStore(t: TestContext, backend: StoreBackend): Promise<MattersStoreLike> {
  if (backend === 'sqlite') {
    const dir = await mkdtemp(join(tmpdir(), 'pier-rearm-sqlite-'));
    const store = new MattersStore(dir);
    t.after(async () => {
      store.close();
      await rm(dir, { recursive: true, force: true });
    });
    return store;
  }
  const pg = new PGlite();
  const store = new PostgresMattersStore(createPgliteContext(pg));
  await store.init();
  t.after(async () => {
    await store.close();
    await pg.close();
  });
  return store;
}

interface Harness {
  store: MattersStoreLike;
  engine: RecursiveDelegationEngine;
  matterId: string;
  delegationId: string;
  wakes: Array<{ supervisor: string; text: string; requestId: string }>;
  rearmLogs: Array<Record<string, unknown>>;
  setChildHistory: (
    turns: Array<{
      userText: string;
      replyId: string;
      replyText: string;
      turnId: string;
      sourceMessageId?: string;
    }>,
    state?: Session['activity']['state'],
  ) => void;
  emit: (
    event: Partial<PierEvent> & { type: PierEvent['type']; sessionId: string },
  ) => Promise<void>;
  simulateSend: (input: {
    sessionId?: string;
    text: string;
    isHumanSend: boolean;
    requestId?: string;
    deliver?: boolean;
    receipt?: Receipt;
    delivery?: 'start' | 'steer' | 'queue';
    withHumanLifecycle?: boolean;
    beforeDelivered?: () => Promise<void>;
  }) => Promise<{ requestId: string; hasHook: boolean }>;
  completeRoundOneAndAutoIdle: () => Promise<void>;
}

async function createHarness(
  t: TestContext,
  backend: StoreBackend,
  options?: { maxAutoRounds?: number },
): Promise<Harness> {
  const store = await openStore(t, backend);
  const matter = await store.createMatter({ title: 'Track 85 Rearm Matter' });
  await store.assignSession(matter.id, {
    sessionId: 'sup',
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  await store.assignSession(matter.id, {
    sessionId: 'child-a',
    role: 'member',
    contextMode: 'collaborate',
  });
  const delegation = await store.createDelegation({
    matterId: matter.id,
    supervisorSessionId: 'sup',
    childSessionId: 'child-a',
    goal: 'Implement feature and pass review',
    doneWhen: ['Implement core logic', 'Pass independent review', 'Pass CI gates'],
    maxAutoRounds: options?.maxAutoRounds ?? 5,
  });

  const childState: {
    activity: Session['activity']['state'];
    messages: Detail['messages'];
    turns: NonNullable<Detail['turns']>;
    updatedAt: string;
  } = {
    activity: 'running',
    messages: [],
    turns: [],
    updatedAt: new Date().toISOString(),
  };

  const makeSession = (id: string, state: Session['activity']['state'] = 'idle'): Session => ({
    id,
    nativeId: id,
    agent: 'codex',
    title: id,
    cwd: '.',
    activity: { state },
    updatedAt: id === 'child-a' ? childState.updatedAt : new Date().toISOString(),
  });

  const wakes: Array<{ supervisor: string; text: string; requestId: string }> = [];
  const rearmLogs: Array<Record<string, unknown>> = [];
  const errors: string[] = [];
  let supTurnSeq = 0;

  const host: Partial<PierPluginServerHost> = {
    async listSessions() {
      return {
        sessions: [makeSession('sup', 'idle'), makeSession('child-a', childState.activity)],
        issues: [],
      };
    },
    async readSession(id) {
      if (id === 'child-a') {
        return {
          session: makeSession('child-a', childState.activity),
          acceptsImages: false,
          access: { mode: 'reply' },
          messages: childState.messages,
          turns: childState.turns,
        };
      }
      return {
        session: makeSession(id, 'idle'),
        acceptsImages: false,
        access: { mode: 'reply' },
        messages: [],
        turns: [],
      };
    },
    async readOperation() {
      return undefined;
    },
    async sendSystemMessage(supervisor, text, requestId) {
      wakes.push({ supervisor, text, requestId });
      return { nativeId: supervisor, turnId: `sup-turn-${++supTurnSeq}` };
    },
    emitPluginEvent() {},
    notifyWorkspaceChange() {},
    log(level, name, fields) {
      if (name === 'pier.matters.delegation_auto_rearmed' && fields) {
        rearmLogs.push(fields);
      }
      if (level === 'error' || name === 'pier.matters.engine_event_failed') {
        errors.push(name);
      }
    },
  };

  const engine = new RecursiveDelegationEngine(store, host as PierPluginServerHost, {
    coalesceMs: 60_000,
    transientRetryBaseMs: 60_000,
    transientRetryLimit: 1,
  });
  t.after(() => {
    engine.close();
    assert.deepEqual(errors, []);
  });

  await engine.markChildRunning(delegation.id, 'child-a');

  let cursor = 0;
  const setChildHistory: Harness['setChildHistory'] = (turns, state = 'idle') => {
    childState.activity = state;
    childState.updatedAt = new Date().toISOString();
    childState.messages = turns.flatMap((turn, idx) => [
      {
        id: `u-${idx + 1}`,
        turnId: turn.turnId,
        role: 'user' as const,
        text: turn.userText,
        ...(turn.sourceMessageId && { sourceMessageId: turn.sourceMessageId }),
      },
      {
        id: turn.replyId,
        turnId: turn.turnId,
        role: 'assistant' as const,
        text: turn.replyText,
      },
    ]);
    childState.turns = turns.map((turn) => ({ id: turn.turnId, status: 'completed' as const }));
  };

  const emit: Harness['emit'] = async (partial) => {
    await engine.handleEvent({
      cursor: ++cursor,
      agent: 'codex',
      source: 'native',
      observedAt: new Date().toISOString(),
      ...partial,
    });
  };

  const simulateSend: Harness['simulateSend'] = async ({
    sessionId = 'child-a',
    text,
    isHumanSend,
    requestId = randomUUID(),
    deliver = true,
    receipt = { nativeId: sessionId, turnId: 'child-turn-2' },
    delivery = 'start',
    withHumanLifecycle = isHumanSend,
    beforeDelivered,
  }) => {
    const hook = prepareDelegationAutoRearm({
      sessionId,
      matterId: matter.id,
      text,
      requestId,
      isHumanSend,
      engine,
    });
    if (withHumanLifecycle) {
      await engine.handleHumanSendLifecycle({
        sessionId,
        requestId,
        phase: 'dispatching',
        delivery,
        textPreview: text.slice(0, 240),
      });
    }
    if (beforeDelivered) await beforeDelivered();
    if (deliver) {
      if (withHumanLifecycle) {
        await engine.handleHumanSendLifecycle({
          sessionId,
          requestId,
          phase: 'delivered',
          delivery,
          receipt,
        });
      }
      if (hook) {
        await hook();
      }
    } else if (withHumanLifecycle) {
      await engine.handleHumanSendLifecycle({
        sessionId,
        requestId,
        phase: 'failed',
        code: 'send_failed',
      });
    }
    return { requestId, hasHook: Boolean(hook) };
  };

  const completeRoundOneAndAutoIdle = async () => {
    setChildHistory(
      [
        {
          userText: 'Initial task',
          replyId: 'reply-1',
          replyText: 'Round 1 commit ready for review',
          turnId: 'child-turn-1',
        },
      ],
      'idle',
    );
    await emit({ type: 'turn.completed', sessionId: 'child-a', turnId: 'child-turn-1' });
    const reviewing = await store.requireDelegation(delegation.id);
    assert.equal(reviewing.status, 'reviewing');
    assert.equal(reviewing.pendingCallback, true);
    assert.equal(reviewing.autoRounds, 1);

    await engine.flushSupervisor('sup');
    assert.equal(wakes.length, 1);
    const afterWake = await store.requireDelegation(delegation.id);
    assert.equal(afterWake.status, 'reviewing');
    assert.equal(afterWake.pendingCallback, false);

    // Supervisor finishes its review turn after dispatching independent reviewer R without directly messaging child-a.
    await emit({
      type: 'turn.completed',
      sessionId: 'sup',
      turnId: 'sup-turn-1',
      requestId: wakes[0]!.requestId,
    });
    const closed = await store.requireDelegation(delegation.id);
    assert.equal(closed.status, 'completed');
    assert.equal(delegationCloseReason(closed), 'auto_idle');
    const binding = await store.getBinding('child-a');
    assert.equal(binding?.workState, 'done');
  };

  return {
    store,
    engine,
    matterId: matter.id,
    delegationId: delegation.id,
    wakes,
    rearmLogs,
    setChildHistory,
    emit,
    simulateSend,
    completeRoundOneAndAutoIdle,
  };
}

for (const backend of ['sqlite', 'pglite'] as const) {
  test(`[${backend}] incident repro: auto_idle closure re-arms on non-human rework send and wakes supervisor on round 2`, async (t) => {
    const h = await createHarness(t, backend);
    await h.completeRoundOneAndAutoIdle();

    // Supervisor sends rework instruction via `pier send <A> --as-agent --reply-mode none`
    const reworkText = formatPeerMessageEnvelope('Fix review issue #1 and re-run tests', {
      fromSessionId: 'sup',
      replyMode: 'none',
    });
    const { requestId } = await h.simulateSend({ text: reworkText, isHumanSend: false });

    const rearmed = await h.store.requireDelegation(h.delegationId);
    assert.equal(rearmed.status, 'active');
    assert.equal(rearmed.completedAt, undefined);
    assert.equal(rearmed.pendingCallback, false);
    assert.equal(delegationCloseReason(rearmed), undefined);
    assert.equal(callback(rearmed).child?.waiting, true);
    assert.equal(callback(rearmed).child?.last?.reply, 'reply-1');
    assert.equal((await h.store.getBinding('child-a'))?.workState, 'active');
    assert.equal(h.rearmLogs.length, 1);
    assert.equal(h.rearmLogs[0]?.previousStatus, 'completed');
    assert.equal(h.rearmLogs[0]?.senderKind, 'agent');
    assert.equal(h.rearmLogs[0]?.requestId, requestId);

    // Replay of the exact same requestId is strictly idempotent.
    const revBeforeReplay = callback(rearmed).revision;
    await h.simulateSend({ text: reworkText, isHumanSend: false, requestId });
    assert.equal(
      callback(await h.store.requireDelegation(h.delegationId)).revision,
      revBeforeReplay,
    );
    assert.equal(h.rearmLogs.length, 1);

    // Child finishes round 2 and becomes idle -> MUST automatically wake supervisor!
    h.setChildHistory(
      [
        {
          userText: 'Initial task',
          replyId: 'reply-1',
          replyText: 'Round 1 commit ready for review',
          turnId: 'child-turn-1',
        },
        {
          userText: reworkText,
          replyId: 'reply-2',
          replyText: 'Round 2 rework commit landed and verified',
          turnId: 'child-turn-2',
        },
      ],
      'idle',
    );
    await h.emit({ type: 'turn.completed', sessionId: 'child-a', turnId: 'child-turn-2' });

    const round2 = await h.store.requireDelegation(h.delegationId);
    assert.equal(round2.status, 'reviewing');
    assert.equal(round2.pendingCallback, true);
    assert.equal(round2.autoRounds, 2);

    await h.engine.flushSupervisor('sup');
    assert.equal(h.wakes.length, 2);
    assert.match(h.wakes[1]!.text, /<pier-matter-events/);
    assert.match(h.wakes[1]!.text, /Round 2 rework commit landed and verified/);
  });

  test(`[${backend}] human follow-up on auto_idle delegation re-arms idempotently across lifecycle + contributor and wakes supervisor on completion`, async (t) => {
    const h = await createHarness(t, backend);
    await h.completeRoundOneAndAutoIdle();

    const humanText = 'Please also add pagination validation and re-verify';
    const { requestId } = await h.simulateSend({
      text: humanText,
      isHumanSend: true,
      withHumanLifecycle: true,
      receipt: { nativeId: 'child-a', turnId: 'child-turn-2' },
    });

    const rearmed = await h.store.requireDelegation(h.delegationId);
    assert.equal(rearmed.status, 'active');
    assert.equal(rearmed.completedAt, undefined);
    assert.equal(rearmed.pendingCallback, false);
    assert.equal(delegationCloseReason(rearmed), undefined);
    assert.equal(callback(rearmed).child?.waiting, true);
    assert.equal(callback(rearmed).child?.last?.reply, 'reply-1');
    assert.equal((await h.store.getBinding('child-a'))?.workState, 'active');
    // Both handleHumanSendLifecycle(delivered) and SendPromptContributor.onDelivered ran,
    // yet the shared rearmRequestId ensures exactly ONE atomic re-arm and audit log.
    assert.equal(h.rearmLogs.length, 1);
    assert.equal(h.rearmLogs[0]?.senderKind, 'human');
    assert.equal(h.rearmLogs[0]?.requestId, requestId);

    const inputs = await h.store.listDelegationInputs(h.delegationId);
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0]?.requestId, requestId);
    assert.equal(inputs[0]?.state, 'delivered');
    assert.equal(inputs[0]?.turnId, 'child-turn-2');
    assert.equal(inputs[0]?.textPreview, humanText);

    // Child finishes human-triggered round 2 -> automatically notifies supervisor!
    h.setChildHistory(
      [
        {
          userText: 'Initial task',
          replyId: 'reply-1',
          replyText: 'Round 1 commit ready for review',
          turnId: 'child-turn-1',
        },
        {
          userText: humanText,
          replyId: 'reply-2',
          replyText: 'Pagination validation added and verified',
          turnId: 'child-turn-2',
          sourceMessageId: requestId,
        },
      ],
      'idle',
    );
    await h.emit({
      type: 'turn.completed',
      sessionId: 'child-a',
      turnId: 'child-turn-2',
      requestId,
    });

    const round2 = await h.store.requireDelegation(h.delegationId);
    assert.equal(round2.status, 'reviewing');
    assert.equal(round2.pendingCallback, true);
    assert.equal(round2.autoRounds, 2);
    assert.equal((await h.store.listDelegationInputs(h.delegationId)).length, 0);

    await h.engine.flushSupervisor('sup');
    assert.equal(h.wakes.length, 2);
    assert.match(h.wakes[1]!.text, /<pier-matter-events/);
    assert.match(h.wakes[1]!.text, /Pagination validation added and verified/);
  });

  test(`[${backend}] queued human follow-up on auto_idle delegation re-arms on enqueue, tracks queuedId through drain, and wakes supervisor`, async (t) => {
    const h = await createHarness(t, backend);
    await h.completeRoundOneAndAutoIdle();

    const submissionId = randomUUID();
    // 1. Enqueue into daemon session_queue (no SendPromptContributor yet; only humanSendLifecycle)
    await h.engine.handleHumanSendLifecycle({
      sessionId: 'child-a',
      requestId: submissionId,
      submissionId,
      phase: 'dispatching',
      delivery: 'queue',
      textPreview: 'Queued human follow-up',
    });
    // Must not re-arm on dispatching alone before delivery ack
    assert.equal((await h.store.requireDelegation(h.delegationId)).status, 'completed');

    await h.engine.handleHumanSendLifecycle({
      sessionId: 'child-a',
      requestId: submissionId,
      submissionId,
      phase: 'delivered',
      delivery: 'queue',
      receipt: { nativeId: 'child-a', queued: true, queuedId: 'q-101' },
    });

    const afterEnqueue = await h.store.requireDelegation(h.delegationId);
    assert.equal(afterEnqueue.status, 'active');
    assert.equal(h.rearmLogs.length, 1);
    const queuedInputs = await h.store.listDelegationInputs(h.delegationId);
    assert.equal(queuedInputs.length, 1);
    assert.equal(queuedInputs[0]?.queuedId, 'q-101');

    // A stale idle edge before queue drain must NOT settle or wake supervisor prematurely
    await h.emit({
      type: 'session.activity',
      sessionId: 'child-a',
      activity: { state: 'idle' },
      previousState: 'running',
    });
    assert.equal((await h.store.requireDelegation(h.delegationId)).status, 'active');
    assert.equal(h.wakes.length, 1);

    // 2. Queue drains to native session with a fresh drain requestId + same submissionId
    const drainRequestId = randomUUID();
    const drainHook = prepareDelegationAutoRearm({
      sessionId: 'child-a',
      matterId: h.matterId,
      text: 'Queued human follow-up',
      requestId: drainRequestId,
      isHumanSend: true,
      engine: h.engine,
    });
    await h.engine.handleHumanSendLifecycle({
      sessionId: 'child-a',
      requestId: drainRequestId,
      submissionId,
      phase: 'dispatching',
      delivery: 'start',
      textPreview: 'Queued human follow-up',
    });
    await h.engine.handleHumanSendLifecycle({
      sessionId: 'child-a',
      requestId: drainRequestId,
      submissionId,
      phase: 'delivered',
      delivery: 'start',
      receipt: { nativeId: 'child-a', turnId: 'child-turn-2' },
    });
    if (drainHook) await drainHook();
    assert.equal(h.rearmLogs.length, 1);

    // 3. Drained turn finishes -> wakes supervisor once
    h.setChildHistory(
      [
        {
          userText: 'Initial task',
          replyId: 'reply-1',
          replyText: 'Round 1 commit ready for review',
          turnId: 'child-turn-1',
        },
        {
          userText: 'Queued human follow-up',
          replyId: 'reply-2',
          replyText: 'Queued follow-up completed cleanly',
          turnId: 'child-turn-2',
          sourceMessageId: drainRequestId,
        },
      ],
      'idle',
    );
    await h.emit({
      type: 'turn.completed',
      sessionId: 'child-a',
      turnId: 'child-turn-2',
      requestId: drainRequestId,
    });

    assert.equal((await h.store.requireDelegation(h.delegationId)).status, 'reviewing');
    await h.engine.flushSupervisor('sup');
    assert.equal(h.wakes.length, 2);
    assert.match(h.wakes[1]!.text, /Queued follow-up completed cleanly/);
  });

  test(`[${backend}] explicit completion (direct or upgrading auto_idle) never auto-rearms for either agent or human sends`, async (t) => {
    const h = await createHarness(t, backend);
    await h.completeRoundOneAndAutoIdle();

    // Supervisor explicitly closes the auto_idle delegation -> upgrades closeReason to 'explicit'
    const explicit = await h.store.updateDelegation(h.delegationId, { status: 'completed' });
    assert.equal(explicit.status, 'completed');
    assert.equal(delegationCloseReason(explicit), 'explicit');

    await h.simulateSend({
      text: formatPeerMessageEnvelope('Agent follow-up after explicit close', {
        fromSessionId: 'sup',
        replyMode: 'none',
      }),
      isHumanSend: false,
    });
    await h.simulateSend({
      text: 'Human follow-up after explicit close',
      isHumanSend: true,
      withHumanLifecycle: true,
    });
    const after = await h.store.requireDelegation(h.delegationId);
    assert.equal(after.status, 'completed');
    assert.equal(delegationCloseReason(after), 'explicit');
    assert.equal(h.rearmLogs.length, 0);
  });

  test(`[${backend}] paused-by-human delegation never auto-rearms on agent or human sends while preserving human input tracking`, async (t) => {
    const h = await createHarness(t, backend);
    await h.store.transitionDelegation(h.delegationId, {
      status: 'paused-by-human',
      pendingCallback: false,
    });

    await h.simulateSend({
      text: 'Agent ping while paused',
      isHumanSend: false,
    });
    const { requestId } = await h.simulateSend({
      text: 'Human chatting while paused',
      isHumanSend: true,
      withHumanLifecycle: true,
    });

    const after = await h.store.requireDelegation(h.delegationId);
    assert.equal(after.status, 'paused-by-human');
    assert.equal(h.rearmLogs.length, 0);
    const inputs = await h.store.listDelegationInputs(h.delegationId);
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0]?.requestId, requestId);
    assert.equal(inputs[0]?.state, 'delivered');
  });

  test(`[${backend}] negative boundaries: budget cap, cancelled, failed delivery (agent & human), send-back, and non-auto_idle closeReasons never re-arm`, async (t) => {
    // 1. Exhausted maxAutoRounds cap (both agent and human)
    const capped = await createHarness(t, backend, { maxAutoRounds: 1 });
    await capped.completeRoundOneAndAutoIdle();
    await capped.simulateSend({ text: 'Rework beyond cap', isHumanSend: false });
    await capped.simulateSend({
      text: 'Human follow-up beyond cap',
      isHumanSend: true,
      withHumanLifecycle: true,
    });
    assert.equal((await capped.store.requireDelegation(capped.delegationId)).status, 'completed');
    assert.equal(capped.rearmLogs.length, 0);

    // 2. Cancelled delegation (both agent and human)
    const cancelled = await createHarness(t, backend);
    await cancelled.store.updateDelegation(cancelled.delegationId, { status: 'cancelled' });
    await cancelled.simulateSend({ text: 'Agent message after cancel', isHumanSend: false });
    await cancelled.simulateSend({
      text: 'Human message after cancel',
      isHumanSend: true,
      withHumanLifecycle: true,
    });
    assert.equal(
      (await cancelled.store.requireDelegation(cancelled.delegationId)).status,
      'cancelled',
    );
    assert.equal(cancelled.rearmLogs.length, 0);

    // 3. Failed delivery (both agent and human) never mutates state prematurely
    const failedDelivery = await createHarness(t, backend);
    await failedDelivery.completeRoundOneAndAutoIdle();
    await failedDelivery.simulateSend({
      text: 'Agent delivery failed before adapter ack',
      isHumanSend: false,
      deliver: false,
    });
    await failedDelivery.simulateSend({
      text: 'Human delivery failed before adapter ack',
      isHumanSend: true,
      withHumanLifecycle: true,
      deliver: false,
    });
    assert.equal(
      (await failedDelivery.store.requireDelegation(failedDelivery.delegationId)).status,
      'completed',
    );
    assert.equal(failedDelivery.rearmLogs.length, 0);

    // 4. replyMode="send-back" skips auto-rearm to avoid duplicate callbacks
    const sendBack = await createHarness(t, backend);
    await sendBack.completeRoundOneAndAutoIdle();
    const { hasHook: sendBackHook } = await sendBack.simulateSend({
      text: formatPeerMessageEnvelope('Please send-back directly', {
        fromSessionId: 'sup',
        replyMode: 'send-back',
      }),
      isHumanSend: false,
    });
    assert.equal(sendBackHook, false);
    assert.equal(
      (await sendBack.store.requireDelegation(sendBack.delegationId)).status,
      'completed',
    );

    // 5. session_marked_done & session_archived closures never auto-rearm
    const markedDone = await createHarness(t, backend);
    await markedDone.store.transitionDelegation(markedDone.delegationId, {
      status: 'completed',
      pendingCallback: false,
      closeReason: 'session_marked_done',
    });
    await markedDone.simulateSend({ text: 'Agent ping after marked done', isHumanSend: false });
    await markedDone.simulateSend({
      text: 'Human ping after marked done',
      isHumanSend: true,
      withHumanLifecycle: true,
    });
    assert.equal(
      (await markedDone.store.requireDelegation(markedDone.delegationId)).status,
      'completed',
    );
    assert.equal(
      delegationCloseReason(await markedDone.store.requireDelegation(markedDone.delegationId)),
      'session_marked_done',
    );

    // 6. unassignSession writes session_unassigned and never auto-rearms
    const unassigned = await createHarness(t, backend);
    const res = await unassigned.store.unassignSessionWithDetails('child-a');
    assert.equal(res.unbound, true);
    assert.equal(res.cancelledDelegations.length, 1);
    assert.equal(delegationCloseReason(res.cancelledDelegations[0]!), 'session_unassigned');
  });

  test(`[${backend}] reviewing delegation switches back to active on agent rework send and clears stale early terminal`, async (t) => {
    const h = await createHarness(t, backend);
    h.setChildHistory(
      [
        {
          userText: 'Initial task',
          replyId: 'reply-1',
          replyText: 'Round 1 output',
          turnId: 'child-turn-1',
        },
      ],
      'idle',
    );
    await h.emit({ type: 'turn.completed', sessionId: 'child-a', turnId: 'child-turn-1' });
    await h.engine.flushSupervisor('sup');
    assert.equal((await h.store.requireDelegation(h.delegationId)).status, 'reviewing');

    // Supervisor sends rework while delegation is still in 'reviewing' (before supervisor turn completes)
    await h.simulateSend({
      text: formatPeerMessageEnvelope('Please adjust edge case', {
        fromSessionId: 'sup',
        replyMode: 'none',
      }),
      isHumanSend: false,
    });
    const activeAgain = await h.store.requireDelegation(h.delegationId);
    assert.equal(activeAgain.status, 'active');
    assert.equal(callback(activeAgain).child?.waiting, true);
    assert.equal(callback(activeAgain).delivery, undefined);

    // Supervisor finishes its own turn -> must NOT close the now-active delegation!
    await h.emit({
      type: 'turn.completed',
      sessionId: 'sup',
      turnId: 'sup-turn-1',
      requestId: h.wakes[0]!.requestId,
    });
    assert.equal((await h.store.requireDelegation(h.delegationId)).status, 'active');

    // Child finishes round 2 -> triggers round 2 callback
    h.setChildHistory(
      [
        {
          userText: 'Initial task',
          replyId: 'reply-1',
          replyText: 'Round 1 output',
          turnId: 'child-turn-1',
        },
        {
          userText: 'Please adjust edge case',
          replyId: 'reply-2',
          replyText: 'Edge case fixed',
          turnId: 'child-turn-2',
        },
      ],
      'idle',
    );
    await h.emit({ type: 'turn.completed', sessionId: 'child-a', turnId: 'child-turn-2' });
    assert.equal((await h.store.requireDelegation(h.delegationId)).status, 'reviewing');
    assert.equal((await h.store.requireDelegation(h.delegationId)).pendingCallback, true);
  });

  test(`[${backend}] fast-completion race: child finishes before onDelivered runs without dropping round 2 or replaying round 1`, async (t) => {
    // Subcase A: child completes round 2 BEFORE onDelivered executes
    const fast = await createHarness(t, backend);
    await fast.completeRoundOneAndAutoIdle();

    await fast.simulateSend({
      text: formatPeerMessageEnvelope('Quick fix', { fromSessionId: 'sup', replyMode: 'none' }),
      isHumanSend: false,
      beforeDelivered: async () => {
        fast.setChildHistory(
          [
            {
              userText: 'Initial task',
              replyId: 'reply-1',
              replyText: 'Round 1 commit ready for review',
              turnId: 'child-turn-1',
            },
            {
              userText: 'Quick fix',
              replyId: 'reply-2',
              replyText: 'Ultra-fast round 2 fix',
              turnId: 'child-turn-2',
            },
          ],
          'idle',
        );
        // Arrives while delegation is still 'completed' (auto_idle)
        await fast.emit({ type: 'turn.completed', sessionId: 'child-a', turnId: 'child-turn-2' });
      },
    });

    const reconciled = await fast.store.requireDelegation(fast.delegationId);
    assert.equal(reconciled.status, 'reviewing');
    assert.equal(reconciled.pendingCallback, true);
    assert.equal(reconciled.autoRounds, 2);
    await fast.engine.flushSupervisor('sup');
    assert.equal(fast.wakes.length, 2);
    assert.match(fast.wakes[1]!.text, /Ultra-fast round 2 fix/);

    // Subcase B: stale idle edge before onDelivered (still only reply-1) must NOT replay reply-1
    const staleIdle = await createHarness(t, backend);
    await staleIdle.completeRoundOneAndAutoIdle();

    await staleIdle.simulateSend({
      text: formatPeerMessageEnvelope('Slow fix', { fromSessionId: 'sup', replyMode: 'none' }),
      isHumanSend: false,
      beforeDelivered: async () => {
        await staleIdle.emit({
          type: 'session.activity',
          sessionId: 'child-a',
          activity: { state: 'idle' },
          previousState: 'running',
        });
      },
    });

    const stillActive = await staleIdle.store.requireDelegation(staleIdle.delegationId);
    assert.equal(stillActive.status, 'active');
    assert.equal(stillActive.pendingCallback, false);
    assert.equal(stillActive.autoRounds, 1);
    assert.equal(staleIdle.wakes.length, 1);
  });
}
