import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Activity, Session } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import { computeCallbackBatchDelay } from '../src/callback-batching.ts';
import { RecursiveDelegationEngine } from '../src/engine.ts';
import { parseMatterCallbackEnvelope } from '../src/model.ts';
import { MattersStore } from '../src/store.ts';

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

test('computeCallbackBatchDelay handles disabled, urgent, no_running_siblings, batching, and window_expired', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-batch-unit-'));
  const store = new MattersStore(dir);
  try {
    const matter = store.createMatter({
      title: 'Batched',
      policy: { callbackBatchWindowMs: 10_000 },
    });
    const d1 = store.createDelegation({
      matterId: matter.id,
      supervisorSessionId: 'sup',
      childSessionId: 'c1',
      goal: 'Task 1',
    });
    const d2 = store.createDelegation({
      matterId: matter.id,
      supervisorSessionId: 'sup',
      childSessionId: 'c2',
      goal: 'Task 2',
    });
    const r1 = store.transitionDelegation(d1.id, {
      status: 'reviewing',
      pendingCallback: true,
      lastChildActivity: 'idle',
      autoRounds: 1,
    })!;
    const a2 = store.transitionDelegation(d2.id, {
      status: 'active',
      lastChildActivity: 'running',
    })!;
    const mattersById = new Map([[matter.id, matter]]);
    const nowMs = Date.parse(r1.updatedAt) + 1000;

    // 1. Sibling running -> batching delay (~9000ms)
    const batching = computeCallbackBatchDelay({
      pending: [r1],
      openForSupervisor: [r1, a2],
      mattersById,
      activityBySession: new Map<string, Activity>([['c2', { state: 'running' }]]),
      baseCoalesceMs: 50,
      nowMs,
    });
    assert.equal(batching.reason, 'batching');
    assert.equal(batching.delayMs, 9000);

    // 2. Sibling idle -> immediate (no_running_siblings)
    const allIdle = computeCallbackBatchDelay({
      pending: [r1],
      openForSupervisor: [r1, a2],
      mattersById,
      activityBySession: new Map<string, Activity>([['c2', { state: 'idle' }]]),
      baseCoalesceMs: 50,
      nowMs,
    });
    assert.equal(allIdle.reason, 'no_running_siblings');
    assert.equal(allIdle.delayMs, 50);

    // 3. Urgent waiting-approval -> immediate even when sibling is running
    const waiting = store.transitionDelegation(d1.id, {
      status: 'waiting-approval',
      pendingCallback: true,
    })!;
    const urgent = computeCallbackBatchDelay({
      pending: [waiting],
      openForSupervisor: [waiting, a2],
      mattersById,
      activityBySession: new Map<string, Activity>([['c2', { state: 'running' }]]),
      baseCoalesceMs: 50,
      nowMs,
    });
    assert.equal(urgent.reason, 'urgent');
    assert.equal(urgent.delayMs, 50);

    // 4. Window already expired -> immediate (window_expired)
    const expired = computeCallbackBatchDelay({
      pending: [r1],
      openForSupervisor: [r1, a2],
      mattersById,
      activityBySession: new Map<string, Activity>([['c2', { state: 'running' }]]),
      baseCoalesceMs: 50,
      nowMs: Date.parse(r1.updatedAt) + 12_000,
    });
    assert.equal(expired.reason, 'window_expired');
    assert.equal(expired.delayMs, 0);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

function createEngineHarness(dir: string, batchWindowMs: number) {
  const store = new MattersStore(dir);
  const matter = store.createMatter({
    title: 'Parallel Batching',
    policy: { callbackBatchWindowMs: batchWindowMs },
  });
  const states = new Map<string, Activity>([
    ['sup', { state: 'idle' }],
    ['c1', { state: 'running' }],
    ['c2', { state: 'running' }],
  ]);
  const replies = new Map<string, string>([
    ['c1', 'Child 1 finished'],
    ['c2', 'Child 2 finished'],
  ]);
  const sent: string[] = [];
  const mkSession = (id: string): Session => ({
    id,
    nativeId: id,
    cwd: dir,
    agent: 'codex',
    updatedAt: '2026-12-22T05:00:00.000Z',
    activity: states.get(id) ?? { state: 'idle' },
    title: id,
  });
  const host: Partial<PierPluginServerHost> = {
    async listSessions() {
      return { sessions: ['sup', 'c1', 'c2'].map(mkSession), issues: [] };
    },
    async readSession(id) {
      return {
        session: mkSession(id),
        acceptsImages: false,
        access: { mode: 'reply' },
        messages: [{ id: `msg-${id}`, role: 'assistant', text: replies.get(id) ?? 'done' }],
      };
    },
    async sendSystemMessage(_sessionId, text) {
      sent.push(text);
      return { nativeId: 'sup', turnId: `turn-${sent.length}` };
    },
    emitPluginEvent() {},
    notifyWorkspaceChange() {},
    log() {},
  };
  const d1 = store.createDelegation({
    matterId: matter.id,
    supervisorSessionId: 'sup',
    childSessionId: 'c1',
    goal: 'Parallel task 1',
  });
  const d2 = store.createDelegation({
    matterId: matter.id,
    supervisorSessionId: 'sup',
    childSessionId: 'c2',
    goal: 'Parallel task 2',
  });
  const engine = new RecursiveDelegationEngine(store, host as PierPluginServerHost, {
    coalesceMs: 20,
  });
  return { store, matter, d1, d2, states, sent, engine, host };
}

test('parallel completions coalesce into ONE supervisor wake and flush immediately once final sibling finishes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-batch-int-1-'));
  const h = createEngineHarness(dir, 5000);
  try {
    await h.engine.markChildRunning(h.d1.id, 'c1');
    await h.engine.markChildRunning(h.d2.id, 'c2');

    // c1 finishes while c2 is still running -> held in 5000ms batch window
    h.states.set('c1', { state: 'idle' });
    await h.engine.handleEvent({
      cursor: 1,
      agent: 'codex',
      source: 'native',
      observedAt: new Date().toISOString(),
      type: 'turn.completed',
      sessionId: 'c1',
      turnId: 't1',
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(h.sent.length, 0, 'should wait while sibling c2 is still running');

    // c2 finishes -> no running siblings remain -> immediately flushes BOTH in 1 wake!
    h.states.set('c2', { state: 'idle' });
    const tBeforeFinish = Date.now();
    await h.engine.handleEvent({
      cursor: 2,
      agent: 'codex',
      source: 'native',
      observedAt: new Date().toISOString(),
      type: 'turn.completed',
      sessionId: 'c2',
      turnId: 't2',
    });
    await waitFor(() => h.sent.length === 1, 1500);
    const elapsed = Date.now() - tBeforeFinish;
    assert.ok(
      elapsed < 1000,
      `expected immediate flush once last sibling finished, took ${elapsed}ms`,
    );
    const parsed = parseMatterCallbackEnvelope(h.sent[0]);
    assert.equal(parsed.items.length, 2);
    assert.deepEqual(parsed.items.map((i) => i.childSessionId).sort(), ['c1', 'c2']);
  } finally {
    h.engine.close();
    h.store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('urgent waiting-approval and human-takeover sibling exit immediately short-circuit batch wait', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-batch-int-2-'));
  const h = createEngineHarness(dir, 10_000);
  try {
    await h.engine.markChildRunning(h.d1.id, 'c1');
    await h.engine.markChildRunning(h.d2.id, 'c2');

    // c1 completes while c2 is still running -> held in 10s batch window
    h.states.set('c1', { state: 'idle' });
    await h.engine.handleEvent({
      cursor: 1,
      agent: 'codex',
      source: 'native',
      observedAt: new Date().toISOString(),
      type: 'turn.completed',
      sessionId: 'c1',
      turnId: 't1',
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(h.sent.length, 0);

    // c2 hits waiting-approval -> MUST flush immediately (not wait 10s)!
    h.states.set('c2', { state: 'waiting-approval' });
    const started = Date.now();
    await h.engine.handleEvent({
      cursor: 2,
      agent: 'codex',
      source: 'native',
      observedAt: new Date().toISOString(),
      type: 'session.activity',
      sessionId: 'c2',
      activity: { state: 'waiting-approval' },
    });
    await waitFor(() => h.sent.length === 1, 1500);
    assert.ok(Date.now() - started < 1000);
    assert.match(h.sent[0], /waiting-approval/);
  } finally {
    h.engine.close();
    h.store.close();
    await rm(dir, { recursive: true, force: true });
  }

  // Case B: sibling paused by human triggers immediate flush of waiting c1
  const dir2 = await mkdtemp(join(tmpdir(), 'pier-batch-int-3-'));
  const h2 = createEngineHarness(dir2, 10_000);
  try {
    await h2.engine.markChildRunning(h2.d1.id, 'c1');
    await h2.engine.markChildRunning(h2.d2.id, 'c2');

    h2.states.set('c1', { state: 'idle' });
    await h2.engine.handleEvent({
      cursor: 1,
      agent: 'codex',
      source: 'native',
      observedAt: new Date().toISOString(),
      type: 'turn.completed',
      sessionId: 'c1',
      turnId: 't1',
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(h2.sent.length, 0);

    const started = Date.now();
    await h2.engine.handleHumanSend('c2');
    await waitFor(() => h2.sent.length === 1, 1500);
    assert.ok(Date.now() - started < 1000);
    const parsed = parseMatterCallbackEnvelope(h2.sent[0]);
    assert.deepEqual(
      parsed.items.map((i) => i.childSessionId),
      ['c1'],
    );
  } finally {
    h2.engine.close();
    h2.store.close();
    await rm(dir2, { recursive: true, force: true });
  }
});

test('pending batched callback survives daemon restart without loss or duplication', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-batch-restart-'));
  const h = createEngineHarness(dir, 150);
  try {
    await h.engine.markChildRunning(h.d1.id, 'c1');
    await h.engine.markChildRunning(h.d2.id, 'c2');

    h.states.set('c1', { state: 'idle' });
    await h.engine.handleEvent({
      cursor: 1,
      agent: 'codex',
      source: 'native',
      observedAt: new Date().toISOString(),
      type: 'turn.completed',
      sessionId: 'c1',
      turnId: 't1',
    });
    // Close engine before the 150ms batch timer fires (simulating daemon restart)
    h.engine.close();
    assert.equal(h.sent.length, 0);
    assert.equal(h.store.requireDelegation(h.d1.id).pendingCallback, true);

    // New engine recovers durable pending callback and delivers once when window expires
    const recovered = new RecursiveDelegationEngine(h.store, h.host as PierPluginServerHost, {
      coalesceMs: 20,
    });
    try {
      await recovered.recoverCallbacks();
      await waitFor(() => h.sent.length === 1, 1500);
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(h.sent.length, 1, 'must deliver exactly once without duplication');
      assert.equal(h.store.requireDelegation(h.d1.id).pendingCallback, false);
    } finally {
      recovered.close();
    }
  } finally {
    h.store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
