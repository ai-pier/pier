import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { PierError, type PierEvent, type Receipt, type Session } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import { callback } from '../src/callback-state.ts';
import { RecursiveDelegationEngine } from '../src/engine.ts';
import type { MattersStoreLike } from '../src/store-types.ts';

type Open = () => Promise<MattersStoreLike>;
type Lookup = PierPluginServerHost['readOperation'];
function barrier<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function session(id: string): Session {
  return {
    id,
    nativeId: id,
    agent: 'codex',
    title: id,
    cwd: '.',
    activity: { state: 'idle' },
    updatedAt: new Date().toISOString(),
  };
}

export async function callbackFixture(t: TestContext, open: Open) {
  const store = await open();
  const { id: matterId } = await store.createMatter({ title: 'Review' });
  const children: string[] = [];
  const calls: { id: string; text: string; supervisor: string }[] = [];
  const events: string[] = [];
  const errors: string[] = [];
  const host: Partial<PierPluginServerHost> = {
    async listSessions() {
      return { sessions: ['parent', 'next', ...children].map(session), issues: [] };
    },
    async readSession(id) {
      return {
        session: session(id),
        acceptsImages: false,
        access: { mode: 'reply' },
        messages: [],
      };
    },
    async readOperation() {
      return undefined;
    },
    async sendSystemMessage(supervisor, text, id) {
      calls.push({ id, text, supervisor });
      return { nativeId: supervisor, turnId: 'review' };
    },
    emitPluginEvent(e) {
      events.push(e.type);
    },
    notifyWorkspaceChange() {},
    log(level, name) {
      if (level === 'error' || name === 'pier.matters.engine_event_failed') errors.push(name);
    },
  };
  let cursor = 0;
  const engines: RecursiveDelegationEngine[] = [];
  const stores = [store];
  const engineFor = (db: MattersStoreLike) => {
    const engine = new RecursiveDelegationEngine(db, host as PierPluginServerHost, {
      coalesceMs: 60000,
      transientRetryBaseMs: 60000,
      transientRetryLimit: 1,
    });
    engines.push(engine);
    return engine;
  };
  const engine = engineFor(store);
  t.after(async () => {
    for (const e of engines) e.close();
    for (const db of stores) await db.close();
    assert.deepEqual(errors, []);
  });
  return {
    store,
    engine,
    host,
    calls,
    events,
    async second() {
      const db = await open();
      stores.push(db);
      return { store: db, engine: engineFor(db) };
    },
    async add(childSessionId: string, status: 'reviewing' | 'waiting-approval' = 'reviewing') {
      children.push(childSessionId);
      const { id } = await store.createDelegation({
        childSessionId,
        matterId,
        goal: 'Check',
        supervisorSessionId: 'parent',
      });
      await store.transitionDelegation(id, {
        status,
        autoRounds: 1,
        pendingCallback: true,
        lastChildActivity: status === 'reviewing' ? 'idle' : 'waiting-approval',
      });
      return id;
    },
    async event(
      e: RecursiveDelegationEngine,
      type: PierEvent['type'],
      turnId?: string,
      sessionId = 'parent',
      requestId?: string,
    ) {
      await e.handleEvent({
        type,
        cursor: ++cursor,
        agent: 'codex',
        source: 'native',
        observedAt: new Date().toISOString(),
        sessionId,
        turnId,
        requestId,
        ...(type === 'session.activity' && {
          activity: { state: 'idle' },
          previousState: 'running',
        }),
      });
    },
    get: (id: string) => store.requireDelegation(id),
    async status(id: string) {
      return (await store.requireDelegation(id)).status;
    },
    async claim(id: string) {
      const d = await store.requireDelegation(id);
      const requestId = randomUUID();
      const claimed = await store.claimCallbacks({
        supervisor: 'parent',
        requestId,
        candidates: [{ delegation: d }],
      });
      assert.equal(claimed.length, 1);
      return requestId;
    },
  };
}

export function callbackContract(factory: (t: TestContext) => Promise<Open>) {
  const setup = async (t: TestContext) => callbackFixture(t, await factory(t));

  test('fresh engine reconciles the exact batch once, then waits for its review turn', async (t) => {
    const f = await setup(t);
    const id = await f.add('child');
    const requestId = await f.claim(id);
    f.engine.close();
    const { engine } = await f.second();
    let lookups = 0;
    f.host.readOperation = async (key) => {
      lookups++;
      assert.equal(key, requestId);
      return {
        requestId,
        sessionId: 'parent',
        state: 'completed',
        receipt: { nativeId: 'parent', turnId: 'review' },
      };
    };
    await engine.recoverCallbacks();
    assert.equal(lookups, 1);
    assert.equal(callback(await f.get(id)).delivery?.turnId, 'review');
    await f.event(engine, 'session.activity');
    await f.event(engine, 'turn.completed', 'other');
    await f.event(engine, 'turn.completed', 'review', 'next');
    await f.event(engine, 'turn.completed', 'review', 'parent', randomUUID());
    assert.equal(await f.status(id), 'reviewing');
    await f.event(engine, 'turn.completed', 'review');
    await f.event(engine, 'turn.completed', 'review');
    assert.equal(await f.status(id), 'completed');
    assert.equal((await f.store.getBinding('child'))?.workState, 'done');
    assert.deepEqual(f.events, ['delegation.completed']);
    assert.equal(f.calls.length, 0);
  });

  const lookups: Record<string, Lookup> = {
    absent: async () => undefined,
    submitted: async (requestId) => ({ requestId, sessionId: 'parent', state: 'submitted' }),
    unknown: async (requestId) => ({ requestId, sessionId: 'parent', state: 'unknown' }),
    missingReceipt: async (requestId) => ({ requestId, sessionId: 'parent', state: 'completed' }),
    differentSession: async (requestId) => ({
      requestId,
      sessionId: 'other',
      state: 'completed',
      receipt: { nativeId: 'other', turnId: 'review' },
    }),
    differentRequest: async () => ({
      requestId: randomUUID(),
      sessionId: 'parent',
      state: 'completed',
      receipt: { nativeId: 'parent', turnId: 'review' },
    }),
    denied: async () => {
      throw new PierError('forbidden', 'denied', 403);
    },
  };
  for (const [name, lookup] of Object.entries(lookups)) {
    test(
      'unconfirmed dispatch stays visible across reopen without resubmission: ' + name,
      async (t) => {
        const f = await setup(t);
        const id = await f.add('child');
        const requestId = await f.claim(id);
        const { engine } = await f.second();
        f.host.readOperation = lookup;
        await engine.recoverCallbacks();
        await engine.flushSupervisor('parent');
        await f.event(engine, 'turn.completed', 'review');
        const d = await f.get(id);
        assert.equal(d.status, 'reviewing');
        assert.ok(d.lastSummary);
        assert.ok(d.lastSummary.includes(requestId));
        assert.match(d.lastSummary, /待核/);
        assert.equal(d.pendingCallback, false);
        assert.equal(f.calls.length, 0);
        assert.equal(d.autoRounds, 1);
      },
    );
  }

  test('two engines race the same batch and a live claimant finishes after a missing lookup', async (t) => {
    const f = await setup(t);
    const id = await f.add('child');
    const peer = await f.second();
    const entered = barrier<void>();
    const finish = barrier<Receipt>();
    const sync = barrier<void>();
    const read = f.host.readSession!;
    let readers = 0;
    f.host.readSession = async (id) => {
      if (++readers === 2) sync.resolve();
      await sync.promise;
      return read(id);
    };
    f.host.sendSystemMessage = async (supervisor, text, id) => {
      f.calls.push({ id, text, supervisor });
      entered.resolve();
      return finish.promise;
    };
    const first = f.engine.flushSupervisor('parent');
    const second = peer.engine.flushSupervisor('parent');
    await entered.promise;
    await Promise.race([first, second]);
    await peer.engine.recoverCallbacks();
    const claimed = await f.get(id);
    assert.equal(callback(claimed).delivery?.requestId, f.calls[0].id);
    assert.equal(callback(claimed).delivery?.phase, 'unconfirmed');
    await f.event(peer.engine, 'turn.completed', 'review');
    assert.equal(await f.status(id), 'reviewing');
    finish.resolve({ nativeId: 'parent', turnId: 'review' });
    await Promise.all([first, second]);
    assert.equal(f.calls.length, 1);
    assert.equal(await f.status(id), 'completed');
    assert.deepEqual(f.events, ['delegation.completed']);
  });

  test('batch claim excludes pending rows reassigned, interrupted or superseded during digest reads', async (t) => {
    const f = await setup(t);
    const keep = await f.add('keep');
    const move = await f.add('move');
    const human = await f.add('human');
    const newer = await f.add('newer');
    const peer = await f.second();
    const read = f.host.readSession!;
    f.host.readSession = async (child) => {
      if (child === 'keep') {
        await peer.store.updateDelegation(move, { supervisorSessionId: 'next' });
        await peer.engine.handleHumanSendLifecycle({
          sessionId: 'human',
          phase: 'dispatching',
          requestId: randomUUID(),
          textPreview: 'new',
        });
        await peer.store.transitionDelegation(newer, { status: 'active', pendingCallback: false });
        await peer.store.transitionDelegation(newer, {
          status: 'reviewing',
          pendingCallback: true,
          autoRounds: 1,
        });
      }
      return read(child);
    };
    await f.engine.flushSupervisor('parent');
    assert.equal(f.calls.length, 1);
    assert.ok(f.calls[0].text.includes(keep));
    for (const id of [move, human, newer]) assert.ok(!f.calls[0].text.includes(id));
    assert.equal((await f.get(move)).pendingCallback, true);
    assert.equal((await f.get(newer)).pendingCallback, true);
    assert.equal(await f.status(human), 'active');
    await peer.engine.flushSupervisor('next');
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[1].supervisor, 'next');
    assert.ok(f.calls[1].text.includes(move));
  });

  test('late batch receipt cannot revive closed work, follow a handoff, or complete a later child round', async (t) => {
    const f = await setup(t);
    const ids: Record<string, string> = {};
    for (const child of ['keep', 'move', 'human', 'again', 'accepted', 'cancelled', 'lineage'])
      ids[child] = await f.add(child);
    ids.approval = await f.add('approval', 'waiting-approval');
    const peer = await f.second();
    const send = f.host.sendSystemMessage!;
    f.host.sendSystemMessage = async (supervisor, text, id) => {
      await peer.store.updateDelegation(ids.move, { supervisorSessionId: 'next' });
      await peer.store.updateDelegation(ids.move, { supervisorSessionId: 'parent' });
      await peer.store.reassignSessionLineage('lineage', 'successor');
      await peer.engine.handleHumanSendLifecycle({
        sessionId: 'human',
        phase: 'dispatching',
        requestId: randomUUID(),
        textPreview: 'new',
      });
      await peer.store.updateDelegation(ids.accepted, { status: 'completed' });
      await peer.store.updateDelegation(ids.cancelled, { status: 'cancelled' });
      await f.event(peer.engine, 'turn.started', 'child-turn', 'again');
      await f.event(peer.engine, 'turn.completed', 'child-turn', 'again');
      return send(supervisor, text, id);
    };
    await f.engine.flushSupervisor('parent');
    await f.event(peer.engine, 'turn.completed', 'review');
    assert.equal(await f.status(ids.keep), 'completed');
    for (const child of ['move', 'lineage', 'again'])
      assert.equal(await f.status(ids[child]), 'reviewing');
    assert.equal((await f.get(ids.again)).autoRounds, 2);
    assert.equal((await f.get(ids.again)).pendingCallback, true);
    assert.equal(await f.status(ids.human), 'active');
    assert.equal(await f.status(ids.cancelled), 'cancelled');
    assert.equal(await f.status(ids.accepted), 'completed');
    assert.equal(await f.status(ids.approval), 'waiting-approval');
    assert.equal(f.calls.length, 1);
  });

  test('a progress note preserves the claim but a reset cannot inherit a review', async (t) => {
    const f = await setup(t);
    const keep = await f.add('keep');
    const reset = await f.add('reset');
    await f.engine.flushSupervisor('parent');
    await f.store.updateDelegation(keep, { lastSummary: 'progress' });
    await f.store.updateDelegation(reset, { resetAutoRounds: true });
    const peer = await f.second();
    await f.event(peer.engine, 'turn.completed', 'review');
    assert.equal(await f.status(keep), 'completed');
    assert.equal((await f.get(keep)).lastSummary, 'progress');
    assert.equal(await f.status(reset), 'reviewing');
    assert.equal((await f.get(reset)).autoRounds, 0);
    assert.equal(f.calls.length, 1);
  });

  test('a failed recorded operation needs intervention, never a new attempt', async (t) => {
    const f = await setup(t);
    const id = await f.add('child');
    const requestId = await f.claim(id);
    f.host.readOperation = async () => ({
      requestId,
      sessionId: 'parent',
      state: 'failed',
      error: { code: 'permission_denied', status: 403, message: 'denied' },
    });
    const peer = await f.second();
    await peer.engine.recoverCallbacks();
    await peer.engine.flushSupervisor('parent');
    const d = await f.get(id);
    assert.equal(d.status, 'needs-human');
    assert.ok(d.escalation?.reason.includes('permission_denied'));
    assert.equal(f.calls.length, 0);
    assert.deepEqual(f.events, ['delegation.escalated']);
  });

  test('late failed callback cannot escalate a newer pending event', async (t) => {
    const f = await setup(t);
    const id = await f.add('child');
    const peer = await f.second();
    f.host.sendSystemMessage = async () => {
      await f.event(peer.engine, 'turn.started', 'child-turn', 'child');
      await f.event(peer.engine, 'turn.completed', 'child-turn', 'child');
      throw new PierError('delivery_unknown', 'unknown', 409);
    };
    await f.engine.flushSupervisor('parent');
    const current = await f.get(id);
    assert.equal(current.status, 'reviewing');
    assert.equal(current.autoRounds, 2);
    assert.equal(current.pendingCallback, true);
    assert.equal(current.escalation, undefined);
  });

  test('busy lock mints a fresh request and keeps a durable retry bound across engines', async (t) => {
    const f = await setup(t);
    const id = await f.add('child');
    const attempts: string[] = [];
    f.host.sendSystemMessage = async (_s, _text, key) => {
      attempts.push(key);
      throw new PierError('send_in_progress', 'busy', 409);
    };
    await f.engine.flushSupervisor('parent');
    f.engine.close();
    const peer = await f.second();
    await peer.engine.flushSupervisor('parent');
    assert.equal(attempts.length, 2);
    assert.notEqual(attempts[0], attempts[1]);
    assert.equal(await f.status(id), 'needs-human');
    assert.equal((await f.get(id)).autoRounds, 1);
  });

  for (const outcome of ['missing', 'failed', 'interrupted', 'failed-receipt', 'queued'] as const) {
    test('no settlement by unrelated idle or a stale success after ' + outcome, async (t) => {
      const f = await setup(t);
      const id = await f.add('child');
      let requestId = '';
      f.host.sendSystemMessage = async (nativeId, _text, key) => {
        requestId = key;
        if (outcome === 'missing') return { nativeId };
        return {
          nativeId,
          turnId: 'review',
          ...(outcome === 'failed-receipt' && { turnStatus: 'failed' as const }),
          ...(outcome === 'queued' && { queuedId: 'q' }),
        };
      };
      await f.engine.flushSupervisor('parent');
      if (outcome === 'failed' || outcome === 'interrupted')
        await f.event(
          f.engine,
          outcome === 'failed' ? 'turn.failed' : 'turn.interrupted',
          'review',
        );
      const peer = await f.second();
      await f.event(peer.engine, 'turn.completed', 'review');
      assert.equal(await f.status(id), 'reviewing');
      if (outcome === 'missing') {
        await f.event(peer.engine, 'turn.completed', undefined, 'parent', requestId);
        assert.equal(await f.status(id), 'completed');
      }
    });
  }
}
