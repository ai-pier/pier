import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Activity, Message, PierEvent, Session } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import { callback } from '../src/callback-state.ts';
import { RecursiveDelegationEngine } from '../src/engine.ts';
import { MattersStore } from '../src/store.ts';

const idle: Activity = { state: 'idle' };
const running: Activity = { state: 'running' };
const waiting: Activity = { state: 'idle', waiting: [{ kind: 'task', id: 'job' }] };
const stamp = '2026-01-01T00:00:00.000Z';

async function setup(t: TestContext, maxAutoRounds = 3) {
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
  const events: string[] = [];
  const errors: string[] = [];
  const host: Partial<PierPluginServerHost> = {
    async listSessions() {
      return { sessions: [parent, child], issues: [] };
    },
    async readSession() {
      return {
        session: child,
        messages: [...messages],
        acceptsImages: false,
        access: { mode: 'reply' },
      };
    },
    async sendSystemMessage(nativeId, _text, requestId) {
      sends.push(requestId);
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
