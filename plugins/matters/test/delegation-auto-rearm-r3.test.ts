import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { Detail, Message, PierEvent, Session, TurnSummary } from '@ai-pier/core';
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

async function openStore(
  t: TestContext,
  backend: StoreBackend,
): Promise<{
  store: MattersStoreLike;
  reopenWithLegacyHandledMeta: (
    delegationId: string,
    legacyReqId: string,
  ) => Promise<MattersStoreLike>;
  clearAnchoredMetaAndSummary: (delegationId: string) => Promise<void>;
}> {
  if (backend === 'sqlite') {
    const dir = await mkdtemp(join(tmpdir(), 'pier-rearm-r3-sqlite-'));
    const stores: MattersStore[] = [];
    const store = new MattersStore(dir);
    stores.push(store);
    t.after(async () => {
      for (const s of stores) {
        try {
          s.close();
        } catch {
          // already closed
        }
      }
      await rm(dir, { recursive: true, force: true });
    });
    return {
      store,
      async reopenWithLegacyHandledMeta(delegationId: string, legacyReqId: string) {
        const db = new DatabaseSync(join(dir, 'matters.sqlite'));
        try {
          db.prepare('DELETE FROM matter_delegation_handled_requests WHERE delegation_id = ?').run(
            delegationId,
          );
          db.prepare('UPDATE matter_delegations SET rearm_meta_json = ? WHERE id = ?').run(
            JSON.stringify({ handledRequestIds: [legacyReqId] }),
            delegationId,
          );
        } finally {
          db.close();
        }
        const reopened = new MattersStore(dir);
        stores.push(reopened);
        return reopened;
      },
      async clearAnchoredMetaAndSummary(delegationId: string) {
        const db = new DatabaseSync(join(dir, 'matters.sqlite'));
        try {
          db.prepare(
            'UPDATE matter_delegations SET rearm_meta_json = NULL, last_summary = NULL WHERE id = ?',
          ).run(delegationId);
        } finally {
          db.close();
        }
      },
    };
  }
  const pg = new PGlite();
  const ctx = createPgliteContext(pg);
  const stores: PostgresMattersStore[] = [];
  const store = new PostgresMattersStore(ctx);
  await store.init();
  stores.push(store);
  t.after(async () => {
    for (const s of stores) {
      try {
        await s.close();
      } catch {
        // already closed
      }
    }
    await pg.close();
  });
  return {
    store,
    async reopenWithLegacyHandledMeta(delegationId: string, legacyReqId: string) {
      await pg.query(
        'DELETE FROM public.pier_matters_delegation_handled_requests WHERE delegation_id = $1',
        [delegationId],
      );
      await pg.query(
        'UPDATE public.pier_matters_delegations SET rearm_meta_json = $1 WHERE id = $2',
        [JSON.stringify({ handledRequestIds: [legacyReqId] }), delegationId],
      );
      await pg.query(
        "DELETE FROM public.pier_plugin_migrations WHERE plugin_id = 'matters' AND version = 20",
      );
      const reopened = new PostgresMattersStore(ctx);
      await reopened.init();
      stores.push(reopened);
      return reopened;
    },
    async clearAnchoredMetaAndSummary(delegationId: string) {
      await pg.query(
        'UPDATE public.pier_matters_delegations SET rearm_meta_json = NULL, last_summary = NULL WHERE id = $1',
        [delegationId],
      );
    },
  };
}

async function createR3Harness(
  t: TestContext,
  backend: StoreBackend,
  options?: { maxAutoRounds?: number },
) {
  const { store, reopenWithLegacyHandledMeta, clearAnchoredMetaAndSummary } = await openStore(
    t,
    backend,
  );
  const matter = await store.createMatter({ title: 'Track 85 R3 Matter' });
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
    goal: 'R3 hardening',
    maxAutoRounds: options?.maxAutoRounds ?? 5,
  });

  const childState: {
    activity: Session['activity']['state'];
    messages: Message[];
    turns?: TurnSummary[];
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
        const detail: Detail = {
          session: makeSession('child-a', childState.activity),
          acceptsImages: false,
          access: { mode: 'reply' },
          messages: [...childState.messages],
          ...(childState.turns !== undefined && { turns: [...childState.turns] }),
        };
        return detail;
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
    log(level, name) {
      if (level === 'error' || name === 'pier.matters.engine_event_failed') errors.push(name);
    },
  };

  const engines: RecursiveDelegationEngine[] = [];
  const spawnEngine = () => {
    const e = new RecursiveDelegationEngine(store, host as PierPluginServerHost, {
      coalesceMs: 60_000,
      transientRetryBaseMs: 60_000,
      transientRetryLimit: 1,
    });
    engines.push(e);
    return e;
  };
  const engine = spawnEngine();
  t.after(() => {
    for (const e of engines) e.close();
    assert.deepEqual(errors, []);
  });

  await engine.markChildRunning(delegation.id, 'child-a');
  let cursor = 0;

  const emit = async (
    targetEngine: RecursiveDelegationEngine,
    partial: Partial<PierEvent> & { type: PierEvent['type']; sessionId: string },
  ) => {
    await targetEngine.handleEvent({
      cursor: ++cursor,
      agent: 'codex',
      source: 'native',
      observedAt: new Date().toISOString(),
      ...partial,
    });
  };

  return {
    store,
    engine,
    host: host as PierPluginServerHost,
    matterId: matter.id,
    delegationId: delegation.id,
    childState,
    wakes,
    spawnEngine,
    emit,
    reopenWithLegacyHandledMeta,
    clearAnchoredMetaAndSummary,
  };
}

for (const backend of ['sqlite', 'pglite'] as const) {
  test(`[${backend}] R3 P1-1: user-only round-2 slice AND turnId-less stale reply-1 never advance budget or replay old reply`, async (t) => {
    // Subcase A: readSession(id, 1) returns ONLY round-2 user message (no assistant answer yet)
    const a = await createR3Harness(t, backend);
    a.childState.activity = 'idle';
    a.childState.messages = [
      { id: 'u-1', turnId: 't-1', role: 'user', text: 'Round 1 prompt' },
      { id: 'reply-1', turnId: 't-1', role: 'assistant', text: 'FIRST_ANSWER' },
    ];
    a.childState.turns = [{ id: 't-1', status: 'completed' }];
    await a.emit(a.engine, { type: 'turn.completed', sessionId: 'child-a', turnId: 't-1' });
    await a.engine.flushSupervisor('sup');
    assert.equal(a.wakes.length, 1);

    // Round 2 starts & finishes, but readSession(id, 1) only contains the round-2 user prompt!
    a.childState.messages = [{ id: 'u-2', turnId: 't-2', role: 'user', text: 'Round 2 rework' }];
    a.childState.turns = [{ id: 't-2', status: 'completed' }];
    await a.emit(a.engine, { type: 'turn.started', sessionId: 'child-a', turnId: 't-2' });
    await a.emit(a.engine, { type: 'turn.completed', sessionId: 'child-a', turnId: 't-2' });

    const midA = await a.store.requireDelegation(a.delegationId);
    assert.equal(midA.status, 'active');
    assert.equal(midA.autoRounds, 1);
    assert.equal(a.wakes.length, 1);

    // Final reply-2 lands -> exactly 1 round-2 wake (total autoRounds=2, wakes=2)
    a.childState.messages = [
      { id: 'u-2', turnId: 't-2', role: 'user', text: 'Round 2 rework' },
      { id: 'reply-2', turnId: 't-2', role: 'assistant', text: 'SECOND_ANSWER' },
    ];
    await a.emit(a.engine, {
      type: 'message.added',
      sessionId: 'child-a',
      source: 'snapshot',
      messageId: 'reply-2',
    });
    assert.equal((await a.store.requireDelegation(a.delegationId)).autoRounds, 2);
    await a.engine.flushSupervisor('sup');
    assert.equal(a.wakes.length, 2);
    assert.match(a.wakes[1]!.text, /SECOND_ANSWER/);

    // Subcase B: NO native turnId and NO detail.turns at all; snapshot still sits on [u-1, reply-1]
    const b = await createR3Harness(t, backend);
    b.childState.activity = 'idle';
    b.childState.turns = undefined;
    b.childState.messages = [
      { id: 'u-1', role: 'user', text: 'Round 1 prompt' },
      { id: 'reply-1', role: 'assistant', text: 'FIRST_ANSWER' },
    ];
    await b.emit(b.engine, { type: 'turn.completed', sessionId: 'child-a', turnId: 't-1' });
    await b.engine.flushSupervisor('sup');
    assert.equal(b.wakes.length, 1);

    // Reviewing -> turn.started -> turn.completed arrives BEFORE onDelivered hook, while history STILL sits at [u-1, reply-1]
    await b.emit(b.engine, { type: 'turn.started', sessionId: 'child-a', turnId: 't-2' });
    await b.emit(b.engine, { type: 'turn.completed', sessionId: 'child-a', turnId: 't-2' });
    const midB = await b.store.requireDelegation(b.delegationId);
    assert.equal(midB.status, 'active');
    assert.equal(midB.autoRounds, 1);
    assert.equal(b.wakes.length, 1);

    // Real reply-2 arrives -> total autoRounds=2, wakes=2 (no replay of FIRST_ANSWER!)
    b.childState.messages = [
      { id: 'u-1', role: 'user', text: 'Round 1 prompt' },
      { id: 'reply-1', role: 'assistant', text: 'FIRST_ANSWER' },
      { id: 'u-2', role: 'user', text: 'Round 2 rework' },
      { id: 'reply-2', role: 'assistant', text: 'REAL_ROUND_2' },
    ];
    await b.emit(b.engine, {
      type: 'message.added',
      sessionId: 'child-a',
      source: 'snapshot',
      messageId: 'reply-2',
    });
    assert.equal((await b.store.requireDelegation(b.delegationId)).autoRounds, 2);
    await b.engine.flushSupervisor('sup');
    assert.equal(b.wakes.length, 2);
    assert.match(b.wakes[1]!.text, /REAL_ROUND_2/);
  });

  test(`[${backend}] R3 P1-2: durable handled-request table prevents resurrection even after 33 human rounds (beyond 32 slots)`, async (t) => {
    const h = await createR3Harness(t, backend, { maxAutoRounds: 50 });

    // Round 1 -> auto_idle
    h.childState.activity = 'idle';
    h.childState.messages = [
      { id: 'u-1', turnId: 't-1', role: 'user', text: 'Initial' },
      { id: 'r-1', turnId: 't-1', role: 'assistant', text: 'Answer 1' },
    ];
    h.childState.turns = [{ id: 't-1', status: 'completed' }];
    await h.emit(h.engine, { type: 'turn.completed', sessionId: 'child-a', turnId: 't-1' });
    await h.engine.flushSupervisor('sup');
    await h.emit(h.engine, {
      type: 'turn.completed',
      sessionId: 'sup',
      turnId: 'sup-turn-1',
      requestId: h.wakes[0]!.requestId,
    });
    assert.equal((await h.store.requireDelegation(h.delegationId)).status, 'completed');

    let firstHumanReqId = '';
    for (let i = 1; i <= 33; i++) {
      const reqId = randomUUID();
      if (i === 1) firstHumanReqId = reqId;
      const turnId = `t-${i + 1}`;
      await h.engine.handleHumanSendLifecycle({
        sessionId: 'child-a',
        requestId: reqId,
        phase: 'dispatching',
        delivery: 'start',
        textPreview: `Human follow-up ${i}`,
      });
      await h.engine.handleHumanSendLifecycle({
        sessionId: 'child-a',
        requestId: reqId,
        phase: 'delivered',
        delivery: 'start',
        receipt: { nativeId: 'child-a', turnId },
      });
      h.childState.messages = [
        {
          id: `u-${i + 1}`,
          turnId,
          role: 'user',
          text: `Human follow-up ${i}`,
          sourceMessageId: reqId,
        },
        { id: `r-${i + 1}`, turnId, role: 'assistant', text: `Answer ${i + 1}` },
      ];
      h.childState.turns = [{ id: turnId, status: 'completed' }];
      await h.emit(h.engine, { type: 'turn.completed', sessionId: 'child-a', turnId });
      await h.engine.flushSupervisor('sup');
      const latestWake = h.wakes.at(-1)!;
      await h.emit(h.engine, {
        type: 'turn.completed',
        sessionId: 'sup',
        turnId: `sup-turn-${i + 1}`,
        requestId: latestWake.requestId,
      });
    }

    const closed34 = await h.store.requireDelegation(h.delegationId);
    assert.equal(closed34.status, 'completed');
    assert.equal(delegationCloseReason(closed34), 'auto_idle');
    assert.equal(closed34.autoRounds, 34);
    assert.equal(closed34.inputRev, 34);
    const deliveryBefore = callback(closed34).delivery;

    // Replay the VERY FIRST human follow-up (#1 of 33) on both current and brand-new engine -> MUST NOT resurrect!
    await h.engine.handleHumanSendLifecycle({
      sessionId: 'child-a',
      requestId: firstHumanReqId,
      phase: 'delivered',
      delivery: 'start',
      receipt: { nativeId: 'child-a', turnId: 't-2' },
    });
    const afterReplay1 = await h.store.requireDelegation(h.delegationId);
    assert.equal(afterReplay1.status, 'completed');
    assert.equal(afterReplay1.inputRev, 34);
    assert.deepEqual(callback(afterReplay1).delivery, deliveryBefore);
    assert.equal((await h.store.listDelegationInputs(h.delegationId)).length, 0);

    // Also verify on a fresh restarted engine instance!
    h.engine.close();
    const fresh = h.spawnEngine();
    await fresh.handleHumanSendLifecycle({
      sessionId: 'child-a',
      requestId: firstHumanReqId,
      phase: 'delivered',
      delivery: 'start',
      receipt: { nativeId: 'child-a', turnId: 't-2' },
    });
    const afterFreshReplay = await h.store.requireDelegation(h.delegationId);
    assert.equal(afterFreshReplay.status, 'completed');
    assert.equal(afterFreshReplay.inputRev, 34);
    assert.deepEqual(callback(afterFreshReplay).delivery, deliveryBefore);
  });

  test(`[${backend}] R3 P1-3: dual-engine recovery race marks unconfirmed, matching abort_ineligible unlocks cleanly, mismatched never clears`, async (t) => {
    const h = await createR3Harness(t, backend);
    h.childState.activity = 'idle';
    h.childState.messages = [
      { id: 'u-1', turnId: 't-1', role: 'user', text: 'Round 1' },
      { id: 'reply-1', turnId: 't-1', role: 'assistant', text: 'FIRST_ANSWER' },
    ];
    h.childState.turns = [{ id: 't-1', status: 'completed' }];
    await h.emit(h.engine, { type: 'turn.completed', sessionId: 'child-a', turnId: 't-1' });
    assert.equal((await h.store.requireDelegation(h.delegationId)).pendingCallback, true);

    const engineB = h.spawnEngine();
    const originalClaim = h.store.claimCallbacks.bind(h.store);
    let raced = false;
    h.store.claimCallbacks = async (batch) => {
      const claimed = await originalClaim(batch);
      if (claimed.length && !raced) {
        raced = true;
        // 1. Demote supervisor to member right after engine A claims `sending`
        await h.store.assignSession(h.matterId, {
          sessionId: 'sup',
          role: 'member',
          contextMode: 'collaborate',
        });
        // 2. Engine B runs recoverCallbacks() -> lookup returns undefined -> marks `unconfirmed`!
        await engineB.recoverCallbacks();
        const mid = await h.store.requireDelegation(h.delegationId);
        assert.equal(callback(mid).delivery?.phase, 'unconfirmed');
      }
      return claimed;
    };

    // Engine A finishes its pre-send eligibility check -> fires abort_ineligible(requestId, attempt) -> unlocks `unconfirmed`!
    await h.engine.flushSupervisor('sup');
    assert.equal(raced, true);
    assert.equal(h.wakes.length, 0);
    const unlocked = await h.store.requireDelegation(h.delegationId);
    assert.equal(unlocked.status, 'reviewing');
    assert.equal(unlocked.pendingCallback, true);
    assert.equal(callback(unlocked).delivery, undefined);

    // Restore supervisor coordinator role and flush -> succeeds with wakes=1!
    h.store.claimCallbacks = originalClaim;
    await h.store.assignSession(h.matterId, {
      sessionId: 'sup',
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await h.engine.flushSupervisor('sup');
    assert.equal(h.wakes.length, 1);

    // Negative check: mismatched (requestId, attempt) abort_ineligible NEVER clears an unconfirmed row
    const h2 = await createR3Harness(t, backend);
    h2.childState.activity = 'idle';
    h2.childState.messages = [
      { id: 'u-1', turnId: 't-1', role: 'user', text: 'Round 1' },
      { id: 'reply-1', turnId: 't-1', role: 'assistant', text: 'FIRST_ANSWER' },
    ];
    h2.childState.turns = [{ id: 't-1', status: 'completed' }];
    await h2.emit(h2.engine, { type: 'turn.completed', sessionId: 'child-a', turnId: 't-1' });
    const d2 = await h2.store.requireDelegation(h2.delegationId);
    const claimed2 = await h2.store.claimCallbacks({
      supervisor: 'sup',
      requestId: randomUUID(),
      candidates: [{ delegation: d2 }],
    });
    const unconfirmed2 = await h2.store.transitionDelegation(h2.delegationId, {
      expected: claimed2[0]!,
      observation: { kind: 'unconfirmed', code: 'operation_not_found' },
    });
    assert.equal(callback(unconfirmed2!).delivery?.phase, 'unconfirmed');
    const rejectedMismatch = await h2.store.transitionDelegation(h2.delegationId, {
      expected: unconfirmed2!,
      observation: { kind: 'abort_ineligible', requestId: randomUUID(), attempt: 0 },
    });
    assert.equal(rejectedMismatch, undefined);
    assert.equal(
      callback(await h2.store.requireDelegation(h2.delegationId)).delivery?.phase,
      'unconfirmed',
    );
  });

  test(`[${backend}] R3 P1-4: sealed budget-exhausted reviewing preserves FIRST_ANSWER (even on sliding window), settles pending callback, and keeps delivered receipt intact on failed human send`, async (t) => {
    // Variant A + C: maxAutoRounds=1, pendingCallback=true -> out-of-budget human/agent round produces SECOND_ANSWER
    // and sliding window only returns SECOND_ANSWER -> flush MUST deliver FIRST_ANSWER (NOT SECOND_ANSWER)!
    const a = await createR3Harness(t, backend, { maxAutoRounds: 1 });
    a.childState.activity = 'idle';
    a.childState.messages = [
      { id: 'u-1', turnId: 't-1', role: 'user', text: 'Round 1' },
      { id: 'reply-1', turnId: 't-1', role: 'assistant', text: 'FIRST_ANSWER' },
    ];
    a.childState.turns = [{ id: 't-1', status: 'completed' }];
    await a.emit(a.engine, { type: 'turn.completed', sessionId: 'child-a', turnId: 't-1' });
    assert.equal((await a.store.requireDelegation(a.delegationId)).pendingCallback, true);

    // Out-of-budget human follow-up fast-completes BEFORE its delivered ACK, AND sliding window evicts reply-1!
    const extraReq = randomUUID();
    await a.engine.handleHumanSendLifecycle({
      sessionId: 'child-a',
      requestId: extraReq,
      phase: 'dispatching',
      delivery: 'start',
      textPreview: 'Out of budget follow-up',
    });
    await a.emit(a.engine, { type: 'turn.started', sessionId: 'child-a', turnId: 't-2' });
    a.childState.activity = 'idle';
    a.childState.messages = [
      { id: 'u-2', turnId: 't-2', role: 'user', text: 'Out of budget follow-up' },
      { id: 'reply-2', turnId: 't-2', role: 'assistant', text: 'SECOND_ANSWER' },
    ];
    a.childState.turns = [{ id: 't-2', status: 'completed' }];
    await a.emit(a.engine, { type: 'turn.completed', sessionId: 'child-a', turnId: 't-2' });
    await a.engine.handleHumanSendLifecycle({
      sessionId: 'child-a',
      requestId: extraReq,
      phase: 'delivered',
      delivery: 'start',
      receipt: { nativeId: 'child-a', turnId: 't-2' },
    });

    const sealed = await a.store.requireDelegation(a.delegationId);
    assert.equal(sealed.status, 'reviewing');
    assert.equal(sealed.pendingCallback, true);
    assert.notEqual(sealed.lastChildActivity, 'running');

    await a.engine.flushSupervisor('sup');
    assert.equal(a.wakes.length, 1);
    assert.match(a.wakes[0]!.text, /FIRST_ANSWER/);
    assert.doesNotMatch(a.wakes[0]!.text, /SECOND_ANSWER/);

    // Variant D: After round 1 callback is delivered, an out-of-budget human send FAILS ->
    // MUST NOT wipe delivery receipt; supervisor's real turn.completed still closes cleanly!
    const deliveryBeforeFail = callback(await a.store.requireDelegation(a.delegationId)).delivery;
    assert.equal(deliveryBeforeFail?.phase, 'delivered');
    const failReq = randomUUID();
    const hook = await prepareDelegationAutoRearm({
      sessionId: 'child-a',
      matterId: a.matterId,
      text: 'Out of budget human send that fails',
      requestId: failReq,
      isHumanSend: true,
      store: a.store,
      engine: a.engine,
    });
    await a.engine.handleHumanSendLifecycle({
      sessionId: 'child-a',
      requestId: failReq,
      phase: 'dispatching',
      delivery: 'start',
      textPreview: 'Out of budget human send that fails',
    });
    await a.engine.handleHumanSendLifecycle({
      sessionId: 'child-a',
      requestId: failReq,
      phase: 'failed',
      code: 'send_failed',
    });
    if (hook) assert.ok(true); // hook is never invoked on failure

    const afterFail = await a.store.requireDelegation(a.delegationId);
    assert.deepEqual(callback(afterFail).delivery, deliveryBeforeFail);
    assert.equal((await a.store.listDelegationInputs(a.delegationId)).length, 0);

    await a.emit(a.engine, {
      type: 'turn.completed',
      sessionId: 'sup',
      turnId: 'sup-turn-1',
      requestId: a.wakes[0]!.requestId,
    });
    assert.equal((await a.store.requireDelegation(a.delegationId)).status, 'completed');
    assert.equal(
      delegationCloseReason(await a.store.requireDelegation(a.delegationId)),
      'auto_idle',
    );

    // Variant B: pre-existing stale lastChildActivity='running' on sealed reviewing recovers across fresh engine restart!
    const b = await createR3Harness(t, backend, { maxAutoRounds: 1 });
    b.childState.activity = 'idle';
    b.childState.messages = [
      { id: 'u-1', turnId: 't-1', role: 'user', text: 'Round 1' },
      { id: 'reply-1', turnId: 't-1', role: 'assistant', text: 'FIRST_ANSWER' },
    ];
    b.childState.turns = [{ id: 't-1', status: 'completed' }];
    await b.emit(b.engine, { type: 'turn.completed', sessionId: 'child-a', turnId: 't-1' });
    // Force legacy stale running activity on DB row
    const curB = await b.store.requireDelegation(b.delegationId);
    await b.store.transitionDelegation(b.delegationId, {
      expected: curB,
      progressOnly: true,
      lastChildActivity: 'running',
    });
    b.engine.close();
    const freshB = b.spawnEngine();
    await freshB.recoverCallbacks();
    await freshB.flushSupervisor('sup');
    assert.equal(b.wakes.length, 1);
    assert.match(b.wakes[0]!.text, /FIRST_ANSWER/);
  });

  test(`[${backend}] R4 P1-1: delivered budget-exhausted review records running child and trips needs-human circuit breaker (never prematurely closes)`, async (t) => {
    const h = await createR3Harness(t, backend, { maxAutoRounds: 1 });
    h.childState.activity = 'idle';
    h.childState.messages = [
      { id: 'u-1', turnId: 't-1', role: 'user', text: 'Round 1' },
      { id: 'reply-1', turnId: 't-1', role: 'assistant', text: 'Attempt 1 output.' },
    ];
    h.childState.turns = [{ id: 't-1', status: 'completed' }];
    await h.emit(h.engine, { type: 'turn.completed', sessionId: 'child-a', turnId: 't-1' });
    await h.engine.flushSupervisor('sup');
    assert.equal(h.wakes.length, 1);
    assert.equal((await h.store.requireDelegation(h.delegationId)).pendingCallback, false);

    // Child starts rework while budget is 1/1 -> supervisor finishes its review turn -> child finishes -> MUST trip needs-human!
    h.childState.activity = 'running';
    await h.emit(h.engine, { type: 'turn.started', sessionId: 'child-a', turnId: 't-2' });
    assert.equal((await h.store.requireDelegation(h.delegationId)).lastChildActivity, 'running');

    await h.emit(h.engine, {
      type: 'turn.completed',
      sessionId: 'sup',
      turnId: 'sup-turn-1',
      requestId: h.wakes[0]!.requestId,
    });
    // Must stay reviewing (NOT prematurely auto-closed while child is running!)
    assert.equal((await h.store.requireDelegation(h.delegationId)).status, 'reviewing');

    h.childState.activity = 'idle';
    h.childState.messages = [
      { id: 'u-1', turnId: 't-1', role: 'user', text: 'Round 1' },
      { id: 'reply-1', turnId: 't-1', role: 'assistant', text: 'Attempt 1 output.' },
      { id: 'u-2', turnId: 't-2', role: 'user', text: 'Round 2' },
      { id: 'reply-2', turnId: 't-2', role: 'assistant', text: 'Attempt 2 output.' },
    ];
    h.childState.turns = [
      { id: 't-1', status: 'completed' },
      { id: 't-2', status: 'completed' },
    ];
    await h.emit(h.engine, { type: 'turn.completed', sessionId: 'child-a', turnId: 't-2' });
    const tripped = await h.store.requireDelegation(h.delegationId);
    assert.equal(tripped.status, 'needs-human');
    assert.match(tripped.escalation?.reason ?? '', /熔断/);
    // Drain the urgent supervisor flush scheduled by needs-human before teardown closes SQLite.
    await new Promise((resolve) => setTimeout(resolve, 25));
  });

  test(`[${backend}] R4 P1-2: failed round 2 with no new assistant reply never replays previous FIRST_ANSWER`, async (t) => {
    const h = await createR3Harness(t, backend, { maxAutoRounds: 5 });
    h.childState.activity = 'idle';
    h.childState.messages = [
      { id: 'u-1', turnId: 't-1', role: 'user', text: 'Round 1' },
      { id: 'reply-1', turnId: 't-1', role: 'assistant', text: 'FIRST_ANSWER' },
    ];
    h.childState.turns = [{ id: 't-1', status: 'completed' }];
    await h.emit(h.engine, { type: 'turn.completed', sessionId: 'child-a', turnId: 't-1' });
    await h.engine.flushSupervisor('sup');
    await h.emit(h.engine, {
      type: 'turn.completed',
      sessionId: 'sup',
      turnId: 'sup-turn-1',
      requestId: h.wakes[0]!.requestId,
    });
    assert.equal((await h.store.requireDelegation(h.delegationId)).status, 'completed');

    // Re-arm for round 2, then round 2 FAILS without producing any new assistant message
    const req2 = randomUUID();
    const hook = await prepareDelegationAutoRearm({
      sessionId: 'child-a',
      matterId: h.matterId,
      text: 'Rework that fails',
      requestId: req2,
      isHumanSend: false,
      store: h.store,
      engine: h.engine,
    });
    assert.ok(hook);
    await hook();

    h.childState.activity = 'failed';
    await h.emit(h.engine, {
      type: 'turn.failed',
      sessionId: 'child-a',
      turnId: 't-2',
      lastFailure: {
        kind: 'unknown',
        code: 'tool_crash',
        detail: 'Command exited with status 137',
        retryable: false,
      },
    });
    await h.engine.flushSupervisor('sup');
    assert.equal(h.wakes.length, 2);
    assert.match(h.wakes[1]!.text, /tool_crash|status 137|执行失败/);
    assert.doesNotMatch(h.wakes[1]!.text, /FIRST_ANSWER/);
  });

  test(`[${backend}] R4 P1-3: requestId-only dispatch with stale reply-1, commentary-only, or empty snapshot never advances budget prematurely`, async (t) => {
    for (const lagKind of ['stale_reply_no_user', 'commentary_only', 'empty_snapshot'] as const) {
      const h = await createR3Harness(t, backend);
      h.childState.activity = 'idle';
      h.childState.turns = undefined;
      h.childState.messages = [{ id: 'reply-1', role: 'assistant', text: 'FIRST_ANSWER' }];
      await h.emit(h.engine, {
        type: 'turn.completed',
        sessionId: 'child-a',
        requestId: 'req-round-1',
      });
      await h.engine.flushSupervisor('sup');
      assert.equal(h.wakes.length, 1);

      if (lagKind === 'commentary_only') {
        h.childState.messages = [
          { id: 'c-2', role: 'assistant', phase: 'commentary', text: 'Thinking aloud...' },
        ];
      } else if (lagKind === 'empty_snapshot') {
        h.childState.messages = [];
      }
      // Dispatch identified ONLY by requestId (no turnId, no detail.turns, no user messages)
      await h.emit(h.engine, {
        type: 'turn.started',
        sessionId: 'child-a',
        requestId: 'req-round-2',
      });
      await h.emit(h.engine, {
        type: 'turn.completed',
        sessionId: 'child-a',
        requestId: 'req-round-2',
      });

      const mid = await h.store.requireDelegation(h.delegationId);
      assert.equal(mid.status, 'active', `lagKind=${lagKind} must remain active`);
      assert.equal(mid.autoRounds, 1, `lagKind=${lagKind} must not advance autoRounds`);
      assert.equal(h.wakes.length, 1, `lagKind=${lagKind} must not trigger premature wake`);

      // Real final answer reply-2 lands -> exactly 1 round-2 wake (total autoRounds=2, wakes=2)
      h.childState.messages = [
        { id: 'reply-1', role: 'assistant', text: 'FIRST_ANSWER' },
        { id: 'reply-2', role: 'assistant', text: `FINAL_${lagKind}` },
      ];
      await h.emit(h.engine, {
        type: 'message.added',
        sessionId: 'child-a',
        source: 'snapshot',
        messageId: 'reply-2',
      });
      assert.equal((await h.store.requireDelegation(h.delegationId)).autoRounds, 2);
      await h.engine.flushSupervisor('sup');
      assert.equal(h.wakes.length, 2);
      assert.match(h.wakes[1]!.text, new RegExp(`FINAL_${lagKind}`));
      assert.doesNotMatch(
        h.wakes[1]!.text,
        /FIRST_ANSWER/,
        `lagKind=${lagKind} must not leak FIRST_ANSWER into round 2 body`,
      );
    }
  });

  test(`[${backend}] R4 P1-4: startup migration backfills legacy rearm_meta_json.handledRequestIds into durable table`, async (t) => {
    const h = await createR3Harness(t, backend);
    h.childState.activity = 'idle';
    h.childState.messages = [
      { id: 'u-1', turnId: 't-1', role: 'user', text: 'Round 1' },
      { id: 'reply-1', turnId: 't-1', role: 'assistant', text: 'FIRST_ANSWER' },
    ];
    h.childState.turns = [{ id: 't-1', status: 'completed' }];
    await h.emit(h.engine, { type: 'turn.completed', sessionId: 'child-a', turnId: 't-1' });
    await h.engine.flushSupervisor('sup');
    await h.emit(h.engine, {
      type: 'turn.completed',
      sessionId: 'sup',
      turnId: 'sup-turn-1',
      requestId: h.wakes[0]!.requestId,
    });
    assert.equal((await h.store.requireDelegation(h.delegationId)).status, 'completed');

    const legacyReqId = randomUUID();
    const upgradedStore = await h.reopenWithLegacyHandledMeta(h.delegationId, legacyReqId);
    assert.equal(
      await upgradedStore.hasHandledDelegationRequest(h.delegationId, legacyReqId),
      true,
    );

    const upgradedEngine = new RecursiveDelegationEngine(upgradedStore, h.host, {
      coalesceMs: 60_000,
    });
    t.after(() => upgradedEngine.close());
    await upgradedEngine.handleHumanSendLifecycle({
      sessionId: 'child-a',
      requestId: legacyReqId,
      phase: 'delivered',
      delivery: 'start',
      receipt: { nativeId: 'child-a', turnId: 't-legacy' },
    });
    assert.equal((await upgradedStore.requireDelegation(h.delegationId)).status, 'completed');
  });

  test(`[${backend}] R4 P1-5: same-turn late appended message and legacy sliding window never leak SECOND_ANSWER into rounds=1/1`, async (t) => {
    // Subcase A: late assistant message appended to the SAME turnId after round 1 sealed
    const a = await createR3Harness(t, backend, { maxAutoRounds: 1 });
    a.childState.activity = 'idle';
    a.childState.messages = [
      { id: 'u-1', turnId: 't-1', role: 'user', text: 'Round 1' },
      { id: 'reply-1', turnId: 't-1', role: 'assistant', text: 'FIRST_ANSWER' },
    ];
    a.childState.turns = [{ id: 't-1', status: 'completed' }];
    await a.emit(a.engine, { type: 'turn.completed', sessionId: 'child-a', turnId: 't-1' });

    // Append another assistant message to the SAME turnId='t-1' before flush
    a.childState.messages = [
      { id: 'u-1', turnId: 't-1', role: 'user', text: 'Round 1' },
      { id: 'reply-1', turnId: 't-1', role: 'assistant', text: 'FIRST_ANSWER' },
      { id: 'reply-1-late', turnId: 't-1', role: 'assistant', text: 'LATE_SAME_TURN_APPEND' },
    ];
    await a.engine.flushSupervisor('sup');
    assert.equal(a.wakes.length, 1);
    assert.match(a.wakes[0]!.text, /FIRST_ANSWER/);
    assert.doesNotMatch(a.wakes[0]!.text, /LATE_SAME_TURN_APPEND/);

    // Subcase B: legacy row without anchoredReply or lastSummary whose reply-1 slid out of history
    const b = await createR3Harness(t, backend, { maxAutoRounds: 1 });
    b.childState.activity = 'idle';
    b.childState.messages = [
      { id: 'u-1', turnId: 't-1', role: 'user', text: 'Round 1' },
      { id: 'reply-1', turnId: 't-1', role: 'assistant', text: 'FIRST_ANSWER' },
    ];
    b.childState.turns = [{ id: 't-1', status: 'completed' }];
    await b.emit(b.engine, { type: 'turn.completed', sessionId: 'child-a', turnId: 't-1' });
    await b.clearAnchoredMetaAndSummary(b.delegationId);

    // History window now ONLY contains round 2's SECOND_ANSWER
    b.childState.messages = [
      { id: 'u-2', turnId: 't-2', role: 'user', text: 'Round 2' },
      { id: 'reply-2', turnId: 't-2', role: 'assistant', text: 'SECOND_ANSWER' },
    ];
    b.childState.turns = [{ id: 't-2', status: 'completed' }];
    await b.engine.flushSupervisor('sup');
    assert.equal(b.wakes.length, 1);
    assert.doesNotMatch(b.wakes[0]!.text, /SECOND_ANSWER/);
  });

  test(`[${backend}] R5-1: budget-exhausted reviewing with lagged round-2 snapshot never auto-closes early and escalates once reply-2 lands`, async (t) => {
    for (const lagKind of ['user_only', 'empty_snapshot', 'stale_reply_1'] as const) {
      for (const settleMode of ['live_message_added', 'restart_recover'] as const) {
        const h = await createR3Harness(t, backend, { maxAutoRounds: 1 });
        h.childState.activity = 'idle';
        h.childState.messages = [
          { id: 'u-1', turnId: 't-1', role: 'user', text: 'Round 1' },
          { id: 'reply-1', turnId: 't-1', role: 'assistant', text: 'FIRST_ANSWER' },
        ];
        h.childState.turns = [{ id: 't-1', status: 'completed' }];
        await h.emit(h.engine, { type: 'turn.completed', sessionId: 'child-a', turnId: 't-1' });
        await h.engine.flushSupervisor('sup');
        assert.equal(h.wakes.length, 1);
        assert.equal((await h.store.requireDelegation(h.delegationId)).pendingCallback, false);

        // Out-of-budget round 2 starts -> supervisor finishes round-1 review -> child finishes with lagged history
        h.childState.activity = 'running';
        await h.emit(h.engine, { type: 'turn.started', sessionId: 'child-a', turnId: 't-2' });
        await h.emit(h.engine, {
          type: 'turn.completed',
          sessionId: 'sup',
          turnId: 'sup-turn-1',
          requestId: h.wakes[0]!.requestId,
        });

        h.childState.activity = 'idle';
        if (lagKind === 'user_only') {
          h.childState.messages = [{ id: 'u-2', turnId: 't-2', role: 'user', text: 'Round 2' }];
          h.childState.turns = [{ id: 't-2', status: 'completed' }];
        } else if (lagKind === 'empty_snapshot') {
          h.childState.messages = [];
          h.childState.turns = undefined;
        } else {
          // stale_reply_1: still only round 1 in history
          h.childState.messages = [
            { id: 'u-1', turnId: 't-1', role: 'user', text: 'Round 1' },
            { id: 'reply-1', turnId: 't-1', role: 'assistant', text: 'FIRST_ANSWER' },
          ];
          h.childState.turns = [{ id: 't-1', status: 'completed' }];
        }
        await h.emit(h.engine, { type: 'turn.completed', sessionId: 'child-a', turnId: 't-2' });

        // Both flushSupervisor AND fresh-engine recoverCallbacks MUST NOT auto-close as completed(auto_idle)
        await h.engine.flushSupervisor('sup');
        let mid = await h.store.requireDelegation(h.delegationId);
        assert.equal(
          mid.status,
          'reviewing',
          `lagKind=${lagKind} (${settleMode}) must not prematurely auto-close on flush`,
        );

        const fresh1 = h.spawnEngine();
        await fresh1.recoverCallbacks();
        mid = await h.store.requireDelegation(h.delegationId);
        assert.equal(
          mid.status,
          'reviewing',
          `lagKind=${lagKind} (${settleMode}) must not prematurely auto-close on restart`,
        );

        // Now reply-2 lands in history -> must escalate to needs-human
        h.childState.messages = [
          { id: 'u-2', turnId: 't-2', role: 'user', text: 'Round 2' },
          { id: 'reply-2', turnId: 't-2', role: 'assistant', text: 'SECOND_ANSWER' },
        ];
        h.childState.turns = [{ id: 't-2', status: 'completed' }];
        if (settleMode === 'live_message_added') {
          await h.emit(h.engine, {
            type: 'message.added',
            sessionId: 'child-a',
            source: 'snapshot',
            messageId: 'reply-2',
          });
        } else {
          const fresh2 = h.spawnEngine();
          await fresh2.recoverCallbacks();
        }
        const final = await h.store.requireDelegation(h.delegationId);
        assert.equal(
          final.status,
          'needs-human',
          `lagKind=${lagKind} (${settleMode}) must escalate to needs-human once reply-2 lands`,
        );
        // Let urgent escalation flush timer drain before store closes.
        await new Promise((r) => setTimeout(r, 25));
      }
    }
  });

  test(`[${backend}] R5-2: repeated failure signals (session.failed & failed session.activity) merge idempotently without bumping autoRounds or replaying FIRST_ANSWER`, async (t) => {
    const h = await createR3Harness(t, backend, { maxAutoRounds: 5 });
    h.childState.activity = 'idle';
    h.childState.messages = [
      { id: 'u-1', turnId: 't-1', role: 'user', text: 'Round 1' },
      { id: 'reply-1', turnId: 't-1', role: 'assistant', text: 'FIRST_ANSWER' },
    ];
    h.childState.turns = [{ id: 't-1', status: 'completed' }];
    await h.emit(h.engine, { type: 'turn.completed', sessionId: 'child-a', turnId: 't-1' });
    await h.engine.flushSupervisor('sup');
    await h.emit(h.engine, {
      type: 'turn.completed',
      sessionId: 'sup',
      turnId: 'sup-turn-1',
      requestId: h.wakes[0]!.requestId,
    });
    assert.equal((await h.store.requireDelegation(h.delegationId)).status, 'completed');

    // Re-arm round 2 via agent send
    const req2 = randomUUID();
    const hook = await prepareDelegationAutoRearm({
      sessionId: 'child-a',
      matterId: h.matterId,
      text: 'Fix issue in round 2',
      requestId: req2,
      isHumanSend: false,
      store: h.store,
      engine: h.engine,
    });
    assert.ok(hook);
    await hook();
    assert.equal((await h.store.requireDelegation(h.delegationId)).status, 'active');

    // Round 2 fails with NO new assistant message (history still ends at FIRST_ANSWER)
    h.childState.activity = 'failed';
    const failure = {
      kind: 'unknown' as const,
      code: 'tool_crash',
      detail: 'Command exited with status 137',
      retryable: false,
    };
    await h.emit(h.engine, {
      type: 'turn.failed',
      sessionId: 'child-a',
      turnId: 't-2',
      lastFailure: failure,
    });
    assert.equal((await h.store.requireDelegation(h.delegationId)).autoRounds, 2);

    // Same failed round emits duplicate session.failed AND failed session.activity with updated timestamp
    h.childState.updatedAt = new Date(Date.now() + 5_000).toISOString();
    await h.emit(h.engine, {
      type: 'session.failed',
      sessionId: 'child-a',
      lastFailure: failure,
    });
    h.childState.updatedAt = new Date(Date.now() + 10_000).toISOString();
    await h.emit(h.engine, {
      type: 'session.activity',
      sessionId: 'child-a',
      activity: { state: 'failed' },
      lastFailure: failure,
    });

    const afterDup = await h.store.requireDelegation(h.delegationId);
    assert.equal(afterDup.autoRounds, 2, 'duplicate failure events must not bump autoRounds to 3');
    assert.equal(afterDup.status, 'reviewing');

    await h.engine.flushSupervisor('sup');
    assert.equal(h.wakes.length, 2);
    assert.match(h.wakes[1]!.text, /tool_crash|status 137|执行失败/);
    assert.doesNotMatch(h.wakes[1]!.text, /FIRST_ANSWER/);
  });

  test(`[${backend}] R6-1: child lagged completion BEFORE late supervisor turn.completed preserves pendingReplyTurnId and escalates once reply-2 lands`, async (t) => {
    for (const settleMode of ['live_message_added', 'restart_recover'] as const) {
      const h = await createR3Harness(t, backend, { maxAutoRounds: 1 });
      h.childState.activity = 'idle';
      h.childState.messages = [
        { id: 'u-1', turnId: 't-1', role: 'user', text: 'Round 1' },
        { id: 'reply-1', turnId: 't-1', role: 'assistant', text: 'FIRST_ANSWER' },
      ];
      h.childState.turns = [{ id: 't-1', status: 'completed' }];
      await h.emit(h.engine, { type: 'turn.completed', sessionId: 'child-a', turnId: 't-1' });
      await h.engine.flushSupervisor('sup');
      assert.equal(h.wakes.length, 1);

      // Child starts and finishes round 2 with lagged history BEFORE supervisor finishes its review turn
      h.childState.activity = 'running';
      await h.emit(h.engine, { type: 'turn.started', sessionId: 'child-a', turnId: 't-2' });
      h.childState.activity = 'idle';
      h.childState.messages = [{ id: 'u-2', turnId: 't-2', role: 'user', text: 'Round 2' }];
      h.childState.turns = [{ id: 't-2', status: 'completed' }];
      await h.emit(h.engine, { type: 'turn.completed', sessionId: 'child-a', turnId: 't-2' });

      // Supervisor review turn completes AFTER child already persisted pendingReplyTurnId='t-2'
      await h.emit(h.engine, {
        type: 'turn.completed',
        sessionId: 'sup',
        turnId: 'sup-turn-1',
        requestId: h.wakes[0]!.requestId,
      });

      // Neither flushSupervisor nor fresh-engine recoverCallbacks may auto-close as completed(auto_idle)
      await h.engine.flushSupervisor('sup');
      let mid = await h.store.requireDelegation(h.delegationId);
      assert.equal(
        mid.status,
        'reviewing',
        `settleMode=${settleMode} must not auto-close on flush`,
      );

      const fresh1 = h.spawnEngine();
      await fresh1.recoverCallbacks();
      mid = await h.store.requireDelegation(h.delegationId);
      assert.equal(
        mid.status,
        'reviewing',
        `settleMode=${settleMode} must not auto-close on restart`,
      );

      // Once reply-2 lands, delegation escalates to needs-human
      h.childState.messages = [
        { id: 'u-2', turnId: 't-2', role: 'user', text: 'Round 2' },
        { id: 'reply-2', turnId: 't-2', role: 'assistant', text: 'SECOND_ANSWER' },
      ];
      if (settleMode === 'live_message_added') {
        await h.emit(h.engine, {
          type: 'message.added',
          sessionId: 'child-a',
          source: 'snapshot',
          messageId: 'reply-2',
        });
      } else {
        const fresh2 = h.spawnEngine();
        await fresh2.recoverCallbacks();
      }
      assert.equal((await h.store.requireDelegation(h.delegationId)).status, 'needs-human');
      await new Promise((r) => setTimeout(r, 25));
    }
  });

  test(`[${backend}] R6-2: same failed turnId with delayed history catch-up (u-2 + failed turn) merges idempotently without bumping autoRounds or tripping needs-human`, async (t) => {
    const h = await createR3Harness(t, backend, { maxAutoRounds: 2 });
    h.childState.activity = 'idle';
    h.childState.messages = [
      { id: 'u-1', turnId: 't-1', role: 'user', text: 'Round 1' },
      { id: 'reply-1', turnId: 't-1', role: 'assistant', text: 'FIRST_ANSWER' },
    ];
    h.childState.turns = [{ id: 't-1', status: 'completed' }];
    await h.emit(h.engine, { type: 'turn.completed', sessionId: 'child-a', turnId: 't-1' });
    await h.engine.flushSupervisor('sup');
    await h.emit(h.engine, {
      type: 'turn.completed',
      sessionId: 'sup',
      turnId: 'sup-turn-1',
      requestId: h.wakes[0]!.requestId,
    });
    assert.equal((await h.store.requireDelegation(h.delegationId)).status, 'completed');

    // Re-arm round 2 (budget 1/2 -> 2/2)
    const hook = await prepareDelegationAutoRearm({
      sessionId: 'child-a',
      matterId: h.matterId,
      text: 'Rework round 2',
      requestId: randomUUID(),
      isHumanSend: false,
      store: h.store,
      engine: h.engine,
    });
    assert.ok(hook);
    await hook();

    // First failure of t-2 arrives while history still lags at Round 1
    h.childState.activity = 'failed';
    const failure = {
      kind: 'unknown' as const,
      code: 'tool_crash',
      detail: 'Command exited with status 137',
      retryable: false,
    };
    await h.emit(h.engine, {
      type: 'turn.failed',
      sessionId: 'child-a',
      turnId: 't-2',
      lastFailure: failure,
    });
    let current = await h.store.requireDelegation(h.delegationId);
    assert.equal(current.status, 'reviewing');
    assert.equal(current.autoRounds, 2);

    // Delayed history catches up with u-2 & failed turn t-2, then session.failed arrives for t-2
    h.childState.messages = [
      { id: 'u-1', turnId: 't-1', role: 'user', text: 'Round 1' },
      { id: 'reply-1', turnId: 't-1', role: 'assistant', text: 'FIRST_ANSWER' },
      { id: 'u-2', turnId: 't-2', role: 'user', text: 'Rework round 2' },
    ];
    h.childState.turns = [
      { id: 't-1', status: 'completed' },
      { id: 't-2', status: 'failed' },
    ];
    await h.emit(h.engine, {
      type: 'session.failed',
      sessionId: 'child-a',
      turnId: 't-2',
      lastFailure: failure,
    });
    // Also test a follow-up session.failed without event.turnId (identified via historyTurn='t-2')
    await h.emit(h.engine, {
      type: 'session.failed',
      sessionId: 'child-a',
      lastFailure: failure,
    });

    current = await h.store.requireDelegation(h.delegationId);
    assert.equal(
      current.autoRounds,
      2,
      'delayed history catch-up for same failed turnId must keep autoRounds=2',
    );
    assert.equal(current.status, 'reviewing', 'must not falsely escalate to needs-human');
    await h.engine.flushSupervisor('sup');
    assert.equal(h.wakes.length, 2);
    assert.doesNotMatch(h.wakes[1]!.text, /FIRST_ANSWER/);
  });

  test(`[${backend}] R6-3: turnId-less consecutive phase=final_answer bubbles keep all parts without selectExchanges truncation or FIRST_ANSWER leak`, async (t) => {
    const h = await createR3Harness(t, backend, { maxAutoRounds: 5 });
    h.childState.activity = 'idle';
    h.childState.turns = undefined;
    h.childState.messages = [
      { id: 'reply-1', role: 'assistant', phase: 'final_answer', text: 'FIRST_ANSWER' },
    ];
    await h.emit(h.engine, {
      type: 'turn.completed',
      sessionId: 'child-a',
      requestId: 'req-round-1',
    });
    await h.engine.flushSupervisor('sup');
    assert.equal(h.wakes.length, 1);
    assert.match(h.wakes[0]!.text, /FIRST_ANSWER/);

    // Round 2 without native turnId or new user message produces 3 consecutive final_answer bubbles
    h.childState.activity = 'running';
    await h.emit(h.engine, {
      type: 'turn.started',
      sessionId: 'child-a',
      requestId: 'req-round-2',
    });
    h.childState.activity = 'idle';
    h.childState.messages = [
      { id: 'reply-1', role: 'assistant', phase: 'final_answer', text: 'FIRST_ANSWER' },
      { id: 'part-a', role: 'assistant', phase: 'final_answer', text: 'PART_A' },
      { id: 'part-b', role: 'assistant', phase: 'final_answer', text: 'PART_B' },
      { id: 'reply-2', role: 'assistant', phase: 'final_answer', text: 'SECOND_ANSWER' },
    ];
    await h.emit(h.engine, {
      type: 'turn.completed',
      sessionId: 'child-a',
      requestId: 'req-round-2',
    });
    await h.engine.flushSupervisor('sup');
    assert.equal(h.wakes.length, 2);
    assert.match(h.wakes[1]!.text, /PART_A/);
    assert.match(h.wakes[1]!.text, /PART_B/);
    assert.match(h.wakes[1]!.text, /SECOND_ANSWER/);
    assert.doesNotMatch(h.wakes[1]!.text, /FIRST_ANSWER/);
  });

  test(`[${backend}] R7 P1: requestId-only failure followed AFTER callback delivery by delayed u-2/t-2 history and same requestId+turnId failure merges idempotently`, async (t) => {
    for (const maxAutoRounds of [2, 3] as const) {
      const h = await createR3Harness(t, backend, { maxAutoRounds });
      h.childState.activity = 'idle';
      h.childState.messages = [
        { id: 'u-1', turnId: 't-1', role: 'user', text: 'Round 1' },
        { id: 'reply-1', turnId: 't-1', role: 'assistant', text: 'FIRST_ANSWER' },
      ];
      h.childState.turns = [{ id: 't-1', status: 'completed' }];
      await h.emit(h.engine, { type: 'turn.completed', sessionId: 'child-a', turnId: 't-1' });
      await h.engine.flushSupervisor('sup');
      await h.emit(h.engine, {
        type: 'turn.completed',
        sessionId: 'sup',
        turnId: 'sup-turn-1',
        requestId: h.wakes[0]!.requestId,
      });
      assert.equal((await h.store.requireDelegation(h.delegationId)).status, 'completed');

      // Re-arm round 2
      const req2 = randomUUID();
      const hook = await prepareDelegationAutoRearm({
        sessionId: 'child-a',
        matterId: h.matterId,
        text: 'Rework round 2',
        requestId: req2,
        isHumanSend: false,
        store: h.store,
        engine: h.engine,
      });
      assert.ok(hook);
      await hook();

      // Round 2 first failure carries ONLY requestId (no turnId), history still lags at t-1
      h.childState.activity = 'failed';
      const failure = {
        kind: 'unknown' as const,
        code: 'tool_crash',
        detail: 'Command exited with status 137',
        retryable: false,
      };
      await h.emit(h.engine, {
        type: 'turn.failed',
        sessionId: 'child-a',
        requestId: req2,
        lastFailure: failure,
      });
      // Deliver round-2 failure callback BEFORE history catches up
      await h.engine.flushSupervisor('sup');
      assert.equal(h.wakes.length, 2);
      assert.doesNotMatch(h.wakes[1]!.text, /FIRST_ANSWER/);

      // History catches up with u-2/t-2, then same requestId reports failure carrying turnId='t-2'
      h.childState.messages = [
        { id: 'u-1', turnId: 't-1', role: 'user', text: 'Round 1' },
        { id: 'reply-1', turnId: 't-1', role: 'assistant', text: 'FIRST_ANSWER' },
        { id: 'u-2', turnId: 't-2', role: 'user', text: 'Rework round 2' },
      ];
      h.childState.turns = [
        { id: 't-1', status: 'completed' },
        { id: 't-2', status: 'failed' },
      ];
      await h.emit(h.engine, {
        type: 'session.failed',
        sessionId: 'child-a',
        requestId: req2,
        turnId: 't-2',
        lastFailure: failure,
      });

      const current = await h.store.requireDelegation(h.delegationId);
      assert.equal(
        current.status,
        'reviewing',
        `maxAutoRounds=${maxAutoRounds} must stay reviewing (no false needs-human)`,
      );
      assert.equal(
        current.autoRounds,
        2,
        `maxAutoRounds=${maxAutoRounds} must keep autoRounds=2 (no bump to 3)`,
      );
      await h.engine.flushSupervisor('sup');
      assert.equal(h.wakes.length, 2);

      // R8 P1: Event 3 — realistic sessionFailedEmission carrying ONLY turnId='t-2' (no requestId)
      // must ALSO dedupe because Event 2 persisted turnId='t-2', input='u-2', historyTurn='t-2'.
      const persistedLast = callback(current).child?.last;
      assert.equal(persistedLast?.turnId, 't-2');
      assert.equal(persistedLast?.input, 'u-2');
      assert.equal(persistedLast?.historyTurn, 't-2');
      assert.equal(persistedLast?.reply, undefined);

      await h.emit(h.engine, {
        type: 'session.failed',
        sessionId: 'child-a',
        turnId: 't-2',
        lastFailure: failure,
      });
      const afterEvent3 = await h.store.requireDelegation(h.delegationId);
      assert.equal(
        afterEvent3.status,
        'reviewing',
        `maxAutoRounds=${maxAutoRounds} must stay reviewing after turnId-only session.failed`,
      );
      assert.equal(
        afterEvent3.autoRounds,
        2,
        `maxAutoRounds=${maxAutoRounds} must keep autoRounds=2 after turnId-only session.failed`,
      );
      await h.engine.flushSupervisor('sup');
      assert.equal(h.wakes.length, 2);

      // Fresh engine restart + recovery + replay of turnId-only failure still never re-sends
      const fresh = h.spawnEngine();
      await fresh.recoverCallbacks();
      await h.emit(fresh, {
        type: 'session.failed',
        sessionId: 'child-a',
        turnId: 't-2',
        lastFailure: failure,
      });
      await fresh.flushSupervisor('sup');
      const afterRestart = await h.store.requireDelegation(h.delegationId);
      assert.equal(afterRestart.status, 'reviewing');
      assert.equal(afterRestart.autoRounds, 2);
      assert.equal(h.wakes.length, 2);
    }
  });

  test(`[${backend}] R9 P1-A: explicit new turnId t-3 failing while history lags at u-2/t-2 never inherits r2 or gets swallowed`, async (t) => {
    const h = await createR3Harness(t, backend, { maxAutoRounds: 3 });
    h.childState.activity = 'idle';
    h.childState.messages = [
      { id: 'u-1', turnId: 't-1', role: 'user', text: 'Round 1' },
      { id: 'reply-1', turnId: 't-1', role: 'assistant', text: 'FIRST_ANSWER' },
    ];
    h.childState.turns = [{ id: 't-1', status: 'completed' }];
    await h.emit(h.engine, { type: 'turn.completed', sessionId: 'child-a', turnId: 't-1' });
    await h.engine.flushSupervisor('sup');
    await h.emit(h.engine, {
      type: 'turn.completed',
      sessionId: 'sup',
      turnId: 'sup-turn-1',
      requestId: h.wakes[0]!.requestId,
    });

    // Round 2 (r2 / t-2) fails and delivers review callback
    const req2 = randomUUID();
    const hook2 = await prepareDelegationAutoRearm({
      sessionId: 'child-a',
      matterId: h.matterId,
      text: 'Rework round 2',
      requestId: req2,
      isHumanSend: false,
      store: h.store,
      engine: h.engine,
    });
    assert.ok(hook2);
    await hook2();

    h.childState.activity = 'failed';
    h.childState.messages = [
      { id: 'u-1', turnId: 't-1', role: 'user', text: 'Round 1' },
      { id: 'reply-1', turnId: 't-1', role: 'assistant', text: 'FIRST_ANSWER' },
      { id: 'u-2', turnId: 't-2', role: 'user', sourceMessageId: req2, text: 'Rework round 2' },
    ];
    h.childState.turns = [
      { id: 't-1', status: 'completed' },
      { id: 't-2', status: 'failed' },
    ];
    const failure = {
      kind: 'unknown' as const,
      code: 'tool_crash',
      detail: 'Command exited with status 137',
      retryable: false,
    };
    await h.emit(h.engine, {
      type: 'turn.failed',
      sessionId: 'child-a',
      requestId: req2,
      turnId: 't-2',
      lastFailure: failure,
    });
    await h.engine.flushSupervisor('sup');
    assert.equal(h.wakes.length, 2);

    // Re-arm for Round 3, then Round 3 fails carrying ONLY explicit turnId='t-3' while history still lags at u-2/t-2
    const req3 = randomUUID();
    const hook3 = await prepareDelegationAutoRearm({
      sessionId: 'child-a',
      matterId: h.matterId,
      text: 'Rework round 3',
      requestId: req3,
      isHumanSend: false,
      store: h.store,
      engine: h.engine,
    });
    assert.ok(hook3);
    await hook3();
    assert.equal((await h.store.requireDelegation(h.delegationId)).status, 'active');

    await h.emit(h.engine, {
      type: 'turn.failed',
      sessionId: 'child-a',
      turnId: 't-3',
      lastFailure: failure,
    });
    const round3 = await h.store.requireDelegation(h.delegationId);
    assert.equal(round3.status, 'reviewing', 'Round 3 must not stay stuck in active');
    assert.equal(round3.autoRounds, 3, 'Round 3 must advance to autoRounds=3');
    const last3 = callback(round3).child?.last;
    assert.equal(last3?.turnId, 't-3');
    assert.notEqual(last3?.requestId, req2, 'Round 3 must never inherit stale r2');
    await h.engine.flushSupervisor('sup');
    assert.equal(h.wakes.length, 3);

    // Delayed history catches up with u-3/t-3 + duplicate session.failed(t-3) + restart
    h.childState.messages = [
      ...h.childState.messages,
      { id: 'u-3', turnId: 't-3', role: 'user', sourceMessageId: req3, text: 'Rework round 3' },
    ];
    h.childState.turns = [...h.childState.turns, { id: 't-3', status: 'failed' }];
    await h.emit(h.engine, {
      type: 'session.failed',
      sessionId: 'child-a',
      turnId: 't-3',
      lastFailure: failure,
    });
    const fresh = h.spawnEngine();
    await fresh.recoverCallbacks();
    await fresh.flushSupervisor('sup');
    const afterCatchup = await h.store.requireDelegation(h.delegationId);
    assert.equal(afterCatchup.status, 'reviewing');
    assert.equal(afterCatchup.autoRounds, 3);
    assert.equal(callback(afterCatchup).child?.last?.input, 'u-3');
    assert.equal(h.wakes.length, 3);
  });

  test(`[${backend}] R9 P1-B: late r2-only failure arriving after history moved to u-3/t-3 (r3) never pollutes last or swallows real r3/t-3`, async (t) => {
    for (const windowMode of ['full_history', 'sliding_window'] as const) {
      const h = await createR3Harness(t, backend, { maxAutoRounds: 3 });
      h.childState.activity = 'idle';
      h.childState.messages = [
        { id: 'u-1', turnId: 't-1', role: 'user', text: 'Round 1' },
        { id: 'reply-1', turnId: 't-1', role: 'assistant', text: 'FIRST_ANSWER' },
      ];
      h.childState.turns = [{ id: 't-1', status: 'completed' }];
      await h.emit(h.engine, { type: 'turn.completed', sessionId: 'child-a', turnId: 't-1' });
      await h.engine.flushSupervisor('sup');
      await h.emit(h.engine, {
        type: 'turn.completed',
        sessionId: 'sup',
        turnId: 'sup-turn-1',
        requestId: h.wakes[0]!.requestId,
      });

      // Round 2 fails carrying only r2 (turnId=undefined, history still at u-1/t-1)
      const req2 = randomUUID();
      const hook2 = await prepareDelegationAutoRearm({
        sessionId: 'child-a',
        matterId: h.matterId,
        text: 'Rework round 2',
        requestId: req2,
        isHumanSend: false,
        store: h.store,
        engine: h.engine,
      });
      assert.ok(hook2);
      await hook2();

      h.childState.activity = 'failed';
      const failure = {
        kind: 'unknown' as const,
        code: 'tool_crash',
        detail: 'Command exited with status 137',
        retryable: false,
      };
      await h.emit(h.engine, {
        type: 'turn.failed',
        sessionId: 'child-a',
        requestId: req2,
        lastFailure: failure,
      });
      await h.engine.flushSupervisor('sup');
      assert.equal(h.wakes.length, 2);

      // History advances to Round 3 (u-3/t-3 owned by r3), then a LATE r2-only failure arrives
      const req3 = randomUUID();
      if (windowMode === 'full_history') {
        h.childState.messages = [
          { id: 'u-1', turnId: 't-1', role: 'user', text: 'Round 1' },
          { id: 'reply-1', turnId: 't-1', role: 'assistant', text: 'FIRST_ANSWER' },
          { id: 'u-2', turnId: 't-2', role: 'user', sourceMessageId: req2, text: 'Rework round 2' },
          { id: 'u-3', turnId: 't-3', role: 'user', sourceMessageId: req3, text: 'Rework round 3' },
        ];
        h.childState.turns = [
          { id: 't-1', status: 'completed' },
          { id: 't-2', status: 'failed' },
          { id: 't-3', status: 'failed' },
        ];
      } else {
        // 1-turn sliding window: only Round 3's u-3/t-3 (with sourceMessageId=r3) is visible
        h.childState.messages = [
          { id: 'u-3', turnId: 't-3', role: 'user', sourceMessageId: req3, text: 'Rework round 3' },
        ];
        h.childState.turns = [{ id: 't-3', status: 'failed' }];
      }
      await h.emit(h.engine, {
        type: 'session.failed',
        sessionId: 'child-a',
        requestId: req2,
        lastFailure: failure,
      });

      const afterLateR2 = await h.store.requireDelegation(h.delegationId);
      assert.equal(
        afterLateR2.autoRounds,
        2,
        `windowMode=${windowMode}: late r2 must not advance autoRounds`,
      );
      assert.notEqual(
        callback(afterLateR2).child?.last?.turnId,
        't-3',
        `windowMode=${windowMode}: late r2 must never absorb t-3 from Round 3 history`,
      );
      assert.notEqual(
        callback(afterLateR2).child?.last?.input,
        'u-3',
        `windowMode=${windowMode}: late r2 must never absorb u-3 from Round 3 history`,
      );

      // Now the REAL Round 3 failure (r3 / t-3) arrives -> must advance to round 3 and wake supervisor!
      await h.emit(h.engine, {
        type: 'turn.failed',
        sessionId: 'child-a',
        requestId: req3,
        turnId: 't-3',
        lastFailure: failure,
      });
      const round3 = await h.store.requireDelegation(h.delegationId);
      assert.equal(round3.status, 'reviewing');
      assert.equal(round3.autoRounds, 3);
      assert.equal(callback(round3).child?.last?.turnId, 't-3');
      assert.equal(callback(round3).child?.last?.requestId, req3);
      await h.engine.flushSupervisor('sup');
      assert.equal(h.wakes.length, 3);
    }
  });
}
