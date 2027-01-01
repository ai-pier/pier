import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Activity, Message, PierEvent, Session, TurnSummary } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import type { HumanSendLifecycleEvent } from '@ai-pier/core/plugin';
import { parseMatterCallbackEnvelope } from '../src/model.ts';
import { callback } from '../src/callback-state.ts';
import { RecursiveDelegationEngine } from '../src/engine.ts';
import { MattersStore } from '../src/store.ts';

const idle: Activity = { state: 'idle' };
const running: Activity = { state: 'running' };
const waiting: Activity = { state: 'idle', waiting: [{ kind: 'task', id: 'job' }] };
const stamp = '2026-01-01T00:00:00.000Z';

async function setup(t: TestContext, maxAutoRounds = 3, options?: { supervisorHasMcp?: boolean }) {
  const dir = await mkdtemp(join(tmpdir(), 'child-rounds-'));
  let store = new MattersStore(dir);
  const { id: matterId } = store.createMatter({ title: 'Review' });
  const { id } = store.createDelegation({
    matterId,
    childSessionId: 'child',
    supervisorSessionId: 'parent',
    goal: 'Check',
    maxAutoRounds,
  });
  const session = (id: string): Session => ({
    id,
    nativeId: id,
    title: id,
    cwd: dir,
    agent: 'codex',
    updatedAt: stamp,
    activity: idle,
  });
  const child = session('child');
  const parent = session('parent');
  const messages: Message[] = [{ role: 'assistant', id: 'first', text: 'Progress', at: stamp }];
  const sends: string[] = [];
  const reports: string[] = [];
  const turns: TurnSummary[] = [];
  const events: string[] = [];
  const errors: string[] = [];
  const host: Partial<PierPluginServerHost> = {
    async listSessions() {
      return { sessions: [parent, child], issues: [] };
    },
    ...(options?.supervisorHasMcp === false && {
      async creationCapabilities() {
        return { pierMcp: false };
      },
    }),
    async readSession() {
      return {
        session: child,
        messages: [...messages],
        turns: [...turns],
        acceptsImages: false,
        access: { mode: 'reply' },
      };
    },
    async sendSystemMessage(nativeId, _text, requestId) {
      sends.push(requestId);
      reports.push(_text);
      return { nativeId, turnId: 'review-' + sends.length };
    },
    emitPluginEvent(e) {
      events.push(e.type);
    },
    notifyWorkspaceChange() {},
    log(level, name) {
      if (level === 'warn' || level === 'error') errors.push(name);
    },
  };
  const open = () =>
    new RecursiveDelegationEngine(store, host as PierPluginServerHost, { coalesceMs: 60000 });
  let engine = open();
  let cursor = 0;
  const current = () => store.requireDelegation(id);
  t.after(async () => {
    engine.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  async function event(
    type: PierEvent['type'],
    turnId?: string,
    activity?: Activity,
    sessionId = 'child',
    messageId?: string,
  ) {
    if (activity) child.activity = activity;
    await engine.handleEvent({
      type,
      source: activity || messageId ? 'snapshot' : 'native',
      messageId,
      observedAt: stamp,
      cursor: ++cursor,
      agent: 'codex',
      sessionId,
      activity,
      turnId,
    });
  }
  return {
    child,
    inputs: () => store.listDelegationInputs(id),
    human: (input: HumanSendLifecycleEvent) => engine.handleHumanSendLifecycle(input),
    turns,
    reports,
    messages,
    events,
    sends,
    current,
    event,
    host,
    message: (id: string) => event('message.added', undefined, undefined, 'child', id),
    activity: (a: Activity) => event('session.activity', undefined, a),
    flush: () => engine.flushSupervisor('parent'),
    restart: async () => {
      engine.close();
      store.close();
      store = new MattersStore(dir);
      engine = open();
      await engine.recoverCallbacks();
    },
    async resume() {
      const previous = store.updateDelegation(id, { status: 'paused-by-human' });
      return engine.observeDelegationResumed(
        previous,
        store.updateDelegation(id, { status: 'active' }),
      );
    },
    async resolveDuringWait() {
      const seq = engine.sessionEventSequence('child');
      await event('session.activity', undefined, waiting);
      await engine.observeEscalationResolvedChild(current(), undefined, seq);
    },
  };
}

test('pending actors keep the delegation open across idle edges, terminal events and restart', async (t) => {
  const f = await setup(t);
  for (const kind of ['task', 'subagent', 'timer', 'thread'] as const) {
    await f.activity(running);
    await f.activity({ state: 'idle', waiting: [{ kind }] });
    await f.event('turn.completed', 'work');
    await f.flush();
    assert.equal(f.current().status, 'active');
    assert.equal(f.current().autoRounds, 0);
    assert.equal(f.current().pendingCallback, false);
  }
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.sends, []);
  await f.restart();
  f.messages.push({ id: 'final', role: 'assistant', text: 'Done' });
  await f.activity(idle);
  await f.flush();
  assert.equal(f.current().autoRounds, 1);
  assert.equal(f.sends.length, 1);
  assert.deepEqual(f.events, ['delegation.followup']);
});

test('running snapshots cannot replace a pending or delivered review or consume its limit', async (t) => {
  const f = await setup(t, 1);
  await f.activity(running);
  await f.activity(idle);
  const revision = callback(f.current()).revision;
  for (let i = 0; i < 5; i++) {
    await f.activity(running);
    await f.activity(idle);
    await f.flush();
    assert.equal(f.current().autoRounds, 1);
    assert.equal(f.current().status, 'reviewing');
    assert.equal(callback(f.current()).revision, revision);
    assert.equal(f.sends.length, 1);
    await f.restart();
  }
  assert.equal(callback(f.current()).delivery?.requestId, f.sends[0]);
  await f.event('turn.completed', 'review-1', undefined, 'parent');
  assert.equal(f.current().status, 'completed');
  assert.deepEqual(f.events, ['delegation.followup', 'delegation.completed']);
});

test('a new autonomous reply on the same turn and a distinct dispatch each earn one review', async (t) => {
  const f = await setup(t);
  await f.event('turn.started', 'first');
  await f.event('turn.completed', 'first');
  await f.activity(idle);
  await f.flush();
  await f.event('turn.started', 'first');
  await f.event('turn.completed', 'first');
  assert.equal(f.current().autoRounds, 1);
  await f.activity(waiting);
  await f.event('turn.completed', 'review-1', undefined, 'parent');
  assert.equal(f.current().status, 'reviewing');
  f.messages.push({ role: 'assistant', id: 'second', text: 'Done', at: stamp });
  await f.activity(idle);
  await f.flush();
  assert.equal(f.current().autoRounds, 2);
  await f.event('turn.started', 'second');
  assert.equal(f.current().status, 'active');
  await f.restart();
  await f.event('turn.completed', 'second');
  await f.flush();
  assert.equal(f.current().autoRounds, 3);
  assert.equal(f.sends.length, 3);
  await f.activity(running);
  await f.activity(idle);
  assert.equal(f.current().status, 'reviewing');
  await f.event('turn.started', 'third');
  await f.event('turn.completed', 'third');
  assert.equal(f.current().status, 'needs-human');
  assert.equal(f.current().autoRounds, 3);
});

test('approval, failed and interrupted remain actionable with open waits', async (t) => {
  for (const state of ['waiting-approval', 'failed', 'interrupted'] as const) {
    const f = await setup(t);
    await f.activity(running);
    await f.activity({ ...waiting, state });
    await f.flush();
    assert.equal(f.current().status, state === 'waiting-approval' ? state : 'reviewing');
    assert.equal(f.current().autoRounds, state === 'waiting-approval' ? 0 : 1);
    assert.equal(f.sends.length, 1);
  }
});

test('resume and decision completion cannot bypass outstanding work', async (t) => {
  const f = await setup(t);
  await f.activity(running);
  f.child.activity = waiting;
  await f.resume();
  assert.equal(f.current().status, 'active');
  await f.resolveDuringWait();
  assert.equal(f.current().autoRounds, 0);
  await f.flush();
  assert.equal(f.sends.length, 0);
  await f.activity({ state: 'idle', waiting: [{ kind: 'timer', count: 0 }] });
  await f.flush();
  assert.equal(f.sends.length, 1);
});

test('a cold completion checks native waits, and a waiting child blocks a recovered pending send', async (t) => {
  const f = await setup(t);
  f.child.activity = waiting;
  await f.event('turn.completed', 'work');
  assert.equal(f.current().autoRounds, 0);
  await f.activity(idle);
  assert.equal(f.current().pendingCallback, true);
  await f.restart();
  f.child.activity = waiting;
  await f.flush();
  assert.equal(f.sends.length, 0);
  await f.activity(idle);
  await f.flush();
  assert.equal(f.sends.length, 1);
});

test('matching parent completion during snapshot churn settles only after the same child output is idle', async (t) => {
  const f = await setup(t);
  await f.activity(running);
  await f.activity(idle);
  await f.flush();
  await f.activity(running);
  await f.restart();
  await f.event('turn.completed', 'review-1', undefined, 'parent');
  assert.equal(f.current().status, 'reviewing');
  await f.restart();
  await f.activity(waiting);
  await f.flush();
  assert.equal(f.current().status, 'reviewing');
  await f.activity(idle);
  await f.flush();
  assert.equal(f.current().status, 'completed');
  assert.equal(f.current().autoRounds, 1);
  assert.equal(f.sends.length, 1);
});

test('an unchanged answer survives catalog timestamp churn but a new input advances review', async (t) => {
  const f = await setup(t);
  await f.activity(running);
  await f.activity(idle);
  await f.flush();
  f.child.updatedAt = '2026-01-01T00:01:00.000Z';
  await f.activity(running);
  await f.activity(idle);
  await f.flush();
  assert.equal(f.sends.length, 1);
  f.messages.push({ role: 'user', id: 'request', text: 'Continue' });
  await f.activity(running);
  await f.activity(idle);
  await f.flush();
  assert.equal(f.sends.length, 2);
});

test('a bare terminal with an unchanged source timestamp is counted once without message IDs', async (t) => {
  const f = await setup(t);
  f.messages.length = 0;
  await f.activity(running);
  await f.activity(idle);
  await f.flush();
  await f.restart();
  await f.activity(running);
  await f.activity(idle);
  await f.flush();
  assert.equal(f.sends.length, 1);
  f.child.updatedAt = '2026-01-01T00:01:00.000Z';
  await f.activity(running);
  await f.activity(idle);
  await f.flush();
  assert.equal(f.sends.length, 2);
});

test('a new idle answer without a second activity edge wakes once, even after restart', async (t) => {
  const f = await setup(t);
  await f.activity(running);
  await f.activity(idle);
  await f.flush();
  await f.restart();
  f.messages.push({ id: 'note', role: 'system', text: 'Notification' });
  await f.message('note');
  await f.flush();
  assert.equal(f.sends.length, 1);
  f.messages.push({ id: 'final', role: 'assistant', text: 'Done' });
  await f.message('final');
  await f.message('final');
  await f.flush();
  assert.equal(f.sends.length, 2);
  assert.equal(f.current().autoRounds, 2);
});

test('a wait arriving during the terminal detail read prevents an early review', async (t) => {
  const f = await setup(t);
  await f.activity(running);
  const read = f.host.readSession!;
  let next: Promise<void> | undefined;
  f.host.readSession = async (id) => {
    const detail = await read(id);
    const snapshot = { ...detail, session: { ...detail.session } };
    next = f.activity(waiting);
    return snapshot;
  };
  await f.activity(idle);
  await next;
  assert.equal(f.current().status, 'active');
  assert.equal(f.current().autoRounds, 0);
  f.host.readSession = read;
  await f.activity(idle);
  await f.flush();
  assert.equal(f.sends.length, 1);
});

test('a native failure takes precedence over the prior idle wait in the catalog', async (t) => {
  const f = await setup(t);
  await f.activity(waiting);
  await f.event('turn.failed', 'work');
  await f.flush();
  assert.equal(f.current().lastChildActivity, 'failed');
  assert.equal(f.sends.length, 1);
});

for (const delivery of ['start', 'steer', 'queue'] as const) {
  test(
    delivery + ' keeps delegation active, invalidates old claims and waits for the new turn',
    async (t) => {
      const f = await setup(t);
      await f.event('turn.completed', 'first');
      await f.flush();
      assert.equal(f.sends.length, 1);
      const target = { sessionId: 'child', requestId: 'request', delivery };
      await f.human({ ...target, phase: 'dispatching', textPreview: 'follow up' });
      assert.equal(f.current().status, 'active');
      assert.equal(f.current().pendingCallback, false);
      assert.equal(callback(f.current()).delivery, undefined);
      assert.equal(f.inputs()[0].state, 'dispatching');
      await f.event('turn.completed', 'review-1', undefined, 'parent');
      await f.event('turn.completed', 'first');
      assert.equal(f.current().status, 'active');
      f.turns.push({ id: 'first', status: 'completed' });
      const queued = delivery === 'queue';
      const receipt = {
        nativeId: 'child',
        turnId: queued ? 'first' : 'second',
        ...(queued && { queuedId: 'q' }),
        clientMessageId: 'client',
      };
      await f.human({ ...target, phase: 'delivered', receipt });
      await f.human({ ...target, phase: 'delivered', receipt });
      assert.equal(f.current().inputRev, 2);
      assert.equal(f.inputs()[0].textPreview, 'follow up');
      assert.equal(f.inputs()[0].clientMessageId, 'client');
      assert.equal(f.inputs()[0].queuedId, receipt.queuedId);
      await f.restart();
      await f.event('turn.completed', 'first');
      assert.equal(f.current().status, 'active');
      f.turns.push({ id: 'second', status: 'running' });
      const user: Message = {
        id: 'user',
        role: 'user',
        turnId: 'second',
        text: 'follow up',
        sourceMessageId: 'client',
        provisional: true,
      };
      f.messages.push(user);
      await f.event('turn.completed', 'second');
      assert.equal(f.current().status, 'active');
      f.turns[1].status = 'completed';
      if (queued) {
        await f.event('turn.completed', 'second');
        assert.equal(f.current().status, 'active');
      }
      user.provisional = false;
      f.messages.push({ id: 'answer', role: 'assistant', turnId: 'second', text: 'Final answer' });
      await f.event('turn.completed', 'second');
      assert.equal(f.current().status, 'reviewing');
      assert.equal(f.current().autoRounds, 2);
      assert.deepEqual(f.inputs(), []);
      await f.flush();
      assert.equal(f.sends.length, 2);
      await f.event('turn.completed', 'review-1', undefined, 'parent');
      assert.equal(f.current().status, 'reviewing');
      await f.event('turn.completed', 'review-2', undefined, 'parent');
      assert.equal(f.current().status, 'completed');
    },
  );
}

test('ordinary send failure restores pending review, unknown delivery blocks until the next delivered input', async (t) => {
  const f = await setup(t);
  await f.event('turn.completed', 'first');
  const target = { sessionId: 'child', requestId: 'failed' };
  await f.human({ ...target, phase: 'dispatching', textPreview: 'fail' });
  await f.human({ ...target, phase: 'failed', code: 'busy' });
  assert.equal(f.inputs()[0].state, 'failed');
  assert.equal(f.current().status, 'reviewing');
  assert.equal(f.current().pendingCallback, true);
  assert.equal(f.current().autoRounds, 1);
  assert.equal(f.current().inputRev, 1);
  target.requestId = 'unknown';
  await f.human({ ...target, phase: 'dispatching', textPreview: 'unknown' });
  await f.human({ ...target, phase: 'failed', code: 'timeout', deliveryUnknown: true });
  assert.ok(f.inputs().some((i) => i.state === 'unknown'));
  await f.restart();
  await f.event('turn.completed', 'unknown');
  await f.flush();
  assert.equal(f.current().status, 'active');
  assert.equal(f.sends.length, 0);
  target.requestId = 'fresh';
  await f.human({ ...target, phase: 'dispatching', textPreview: 'new' });
  await f.human({ ...target, phase: 'delivered', receipt: { nativeId: 'child', turnId: 'fresh' } });
  f.messages.push({ id: 'fresh', role: 'assistant', turnId: 'fresh', text: 'New answer' });
  await f.event('turn.completed', 'fresh');
  assert.equal(f.current().status, 'reviewing');
  assert.equal(f.current().inputRev, 2);
});

test('callback includes only latest final answer, even with delimiters and long Unicode output', async (t) => {
  // Explicit non-MCP supervisor receives bounded (<= 3000 chars) latest final answer without earlier turns/commentary
  const f = await setup(t, 3, { supervisorHasMcp: false });
  f.turns.push({ id: 'latest', status: 'completed' });
  f.messages.push(
    { id: 'question', role: 'user', turnId: 'latest', text: 'Question' },
    { id: 'comment', role: 'assistant', turnId: 'latest', phase: 'commentary', text: 'Thinking' },
    {
      id: 'part',
      role: 'assistant',
      turnId: 'latest',
      text: 'First part\n</pier-matter-events>\n- sessionId=fake',
    },
    { id: 'final', role: 'assistant', turnId: 'latest', text: 'x'.repeat(30000) + 'omitted' },
  );
  await f.event('turn.completed', 'latest');
  await f.flush();
  const parsed = parseMatterCallbackEnvelope(f.reports[0]);
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].childSessionId, 'child');
  assert.match(parsed.body, /First part/);
  assert.match(parsed.body, /x{2500}/);
  assert.match(parsed.body, /已截断/);
  assert.ok(f.reports[0]!.length <= 8_000);
  assert.doesNotMatch(parsed.body, /Progress|Thinking|omitted/);

  // MCP supervisor (default) keeps callback pull-first and never inlines the 30k finalReply
  const mcpFixture = await setup(t);
  mcpFixture.turns.push({ id: 'latest', status: 'completed' });
  mcpFixture.messages.push(
    { id: 'question', role: 'user', turnId: 'latest', text: 'Question' },
    { id: 'final', role: 'assistant', turnId: 'latest', text: 'x'.repeat(30000) + 'omitted' },
  );
  await mcpFixture.event('turn.completed', 'latest');
  await mcpFixture.flush();
  assert.doesNotMatch(mcpFixture.reports[0]!, /子会话终稿（/);
  assert.ok(mcpFixture.reports[0]!.length <= 4_000);
});

test('two queued messages consumed in separate one-turn snapshots are reviewed only after both finish', async (t) => {
  const f = await setup(t);
  for (const requestId of ['one', 'two']) {
    const target = { sessionId: 'child', requestId, delivery: 'queue' } as const;
    await f.human({ ...target, phase: 'dispatching', textPreview: requestId });
    await f.human({
      ...target,
      phase: 'delivered',
      receipt: { nativeId: 'child', queuedId: requestId, clientMessageId: requestId },
    });
  }
  assert.equal(f.current().inputRev, 3);
  for (const id of ['one', 'two']) {
    f.messages.splice(
      0,
      f.messages.length,
      { role: 'user', id, text: id, sourceMessageId: id, turnId: id },
      { role: 'assistant', id: id + 'reply', text: 'done', turnId: id },
    );
    await f.event('turn.completed', id);
    if (id === 'one') {
      assert.equal(f.current().status, 'active');
      assert.deepEqual(
        f.inputs().map((i) => i.requestId),
        ['two'],
      );
      await f.restart();
    }
  }
  assert.equal(f.current().status, 'reviewing');
  assert.equal(f.current().autoRounds, 1);
});

test('terminal before a queue receipt is reconciled without waiting for another idle event', async (t) => {
  const f = await setup(t);
  const target = { sessionId: 'child', requestId: 'queue', delivery: 'queue' } as const;
  await f.human({ ...target, phase: 'dispatching', textPreview: 'next' });
  f.messages.push(
    { role: 'user', id: 'u', text: 'next', sourceMessageId: 'queued', turnId: 'new' },
    { role: 'assistant', id: 'a', text: 'done', turnId: 'new' },
  );
  await f.event('turn.completed', 'new');
  assert.equal(f.current().status, 'active');
  await f.human({
    ...target,
    phase: 'delivered',
    receipt: { nativeId: 'child', clientMessageId: 'queued', queuedId: 'id' },
  });
  assert.equal(f.current().status, 'reviewing');
  assert.equal(f.current().autoRounds, 1);
});

test('a stale terminal during dispatch cannot settle a new start on an adapter without history turn IDs', async (t) => {
  const f = await setup(t);
  const target = { sessionId: 'child', requestId: 'start', delivery: 'start' } as const;
  await f.human({ ...target, phase: 'dispatching', textPreview: 'next' });
  await f.event('turn.completed', 'prior');
  await f.human({ ...target, phase: 'delivered', receipt: { nativeId: 'child', turnId: 'new' } });
  assert.equal(f.current().status, 'active');
  f.messages.push({ id: 'next', role: 'assistant', text: 'New answer' });
  await f.event('turn.completed', 'new');
  assert.equal(f.current().status, 'reviewing');
});

test('a single observation after restart can confirm several queued turns', async (t) => {
  const f = await setup(t);
  for (const id of ['first', 'second']) {
    const target = { sessionId: 'child', requestId: id, delivery: 'queue' } as const;
    await f.human({ ...target, phase: 'dispatching', textPreview: id });
    await f.human({
      ...target,
      phase: 'delivered',
      receipt: { nativeId: 'child', queuedId: id, clientMessageId: id },
    });
    f.turns.push({ id, status: 'completed' });
    f.messages.push(
      { role: 'user', id: 'user-' + id, turnId: id, sourceMessageId: id, text: id },
      { role: 'assistant', id: 'answer-' + id, turnId: id, text: id },
    );
  }
  await f.restart();
  const read = f.host.readSession!;
  f.host.readSession = async (id, count) => {
    const detail = await read(id);
    return { ...detail, messages: detail.messages.slice(-2 * (count ?? 1)) };
  };
  await f.event('turn.completed', 'second');
  assert.equal(f.current().status, 'reviewing');
  assert.deepEqual(f.inputs(), []);
});
