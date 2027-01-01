import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PierError, type Session } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import { callback } from '../src/callback-state.ts';
import { RecursiveDelegationEngine } from '../src/engine.ts';
import { MattersStore } from '../src/store.ts';

async function pending(
  t: TestContext,
  error?: PierError,
  options?: { unconfirmedMaxWindowMs?: number; unconfirmedBackoffMs?: readonly number[] },
) {
  const dir = await mkdtemp(join(tmpdir(), 'pier-wake-'));
  const store = new MattersStore(dir);
  const { id: matterId } = store.createMatter({ title: 'Review' });
  const { id } = store.createDelegation({
    matterId,
    supervisorSessionId: 'parent',
    childSessionId: 'child',
    goal: 'Check the result',
  });
  store.transitionDelegation(id, {
    status: 'reviewing',
    pendingCallback: true,
    lastChildActivity: 'idle',
    autoRounds: 1,
  });
  const session = (id: string): Session => ({
    id,
    nativeId: id,
    cwd: dir,
    agent: 'codex',
    updatedAt: new Date().toISOString(),
    activity: { state: 'idle' },
    title: id,
  });
  const attempts: string[] = [];
  const events: string[] = [];
  const host: Partial<PierPluginServerHost> = {
    async listSessions() {
      return { sessions: [session('parent'), session('child')], issues: [] };
    },
    async readSession(id) {
      return {
        session: session(id),
        acceptsImages: false,
        access: { mode: 'reply' },
        messages: [{ id: 'reply', role: 'assistant', text: 'done' }],
      };
    },
    async sendSystemMessage(sessionId, _text, requestId) {
      attempts.push(requestId);
      if (error) throw error;
      return { nativeId: sessionId };
    },
    emitPluginEvent(event) {
      events.push(event.type);
    },
    notifyWorkspaceChange() {},
    log(level, event, fields) {
      if (event === 'pier.matters.supervisor_wake_failed') {
        assert.equal(level, 'warn');
        assert.equal(fields?.requestId, attempts.at(-1));
        assert.equal(fields?.code, error?.code);
      }
    },
  };
  const engine = new RecursiveDelegationEngine(store, host as PierPluginServerHost, {
    transientRetryBaseMs: 60_000,
    transientRetryLimit: 1,
    unconfirmedBackoffMs: options?.unconfirmedBackoffMs ?? [60_000],
    unconfirmedMaxWindowMs: options?.unconfirmedMaxWindowMs ?? 180_000,
  });
  t.after(async () => {
    engine.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    flush: () => engine.flushSupervisor('parent'),
    current: () => store.requireDelegation(id),
    attempts,
    events,
  };
}

for (const [code, status] of [
  ['codex_rpc', 502],
  ['session_not_found', 404],
  ['permission_denied', 403],
] as const) {
  test(`supervisor wake preserves ${code}/${status} without resubmission`, async (t) => {
    const { flush, current, attempts, events } = await pending(
      t,
      new PierError(code, 'error', status),
    );
    await flush();
    await flush();
    assert.equal(attempts.length, 1);
    assert.equal(current().status, 'needs-human');
    assert.equal(current().pendingCallback, false);
    assert.equal(current().autoRounds, 1);
    assert.deepEqual(events, ['delegation.escalated']);
    const reason = current().escalation?.reason;
    assert.ok(reason);
    assert.ok(reason.includes(`（${code}）`));
  });
}

for (const status of [502, 409] as const) {
  test(`supervisor wake enters unconfirmed on delivery_unknown/${status} without resubmission and fails closed on window expiry`, async (t) => {
    const { flush, current, attempts, events } = await pending(
      t,
      new PierError('delivery_unknown', 'error', status),
      { unconfirmedMaxWindowMs: 40, unconfirmedBackoffMs: [60_000] },
    );
    await flush();
    assert.equal(attempts.length, 1);
    assert.equal(current().status, 'reviewing');
    assert.equal(current().pendingCallback, false);
    assert.equal(callback(current()).delivery?.phase, 'unconfirmed');
    assert.equal(callback(current()).delivery?.unconfirmedCode, 'delivery_unknown');
    assert.deepEqual(events, []);

    await new Promise((resolve) => setTimeout(resolve, 60));
    await flush();
    assert.equal(attempts.length, 1);
    assert.equal(current().status, 'needs-human');
    assert.equal(current().pendingCallback, false);
    assert.equal(callback(current()).delivery?.phase, 'stopped');
    assert.equal(current().autoRounds, 1);
    assert.deepEqual(events, ['delegation.escalated']);
    const reason = current().escalation?.reason;
    assert.ok(reason);
    assert.match(reason, /送达状态未知/);
  });
}

test('only a busy journal defers a supervisor wake within its existing limit', async (t) => {
  const { flush, current, attempts, events } = await pending(
    t,
    new PierError('send_in_progress', 'busy', 409),
  );
  await flush();
  assert.equal(current().pendingCallback, true);
  assert.equal(current().status, 'reviewing');
  assert.deepEqual(events, []);
  await flush();
  assert.equal(attempts.length, 2);
  assert.equal(current().status, 'needs-human');
  assert.equal(current().pendingCallback, false);
  assert.deepEqual(events, ['delegation.escalated']);
});

test('overlapping supervisor flushes consume a pending callback once', async (t) => {
  const { flush, current, attempts } = await pending(t);
  await Promise.all([flush(), flush()]);
  assert.equal(attempts.length, 1);
  assert.equal(current().status, 'reviewing');
  assert.equal(current().pendingCallback, false);
});
