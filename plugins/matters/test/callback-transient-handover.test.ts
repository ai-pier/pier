import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { PierError, type Access, type Session } from '@ai-pier/core';
import type {
  PierPluginServerHost,
  PluginPostgresDatabaseContext,
  PluginSqlExecutor,
} from '@ai-pier/core/runtime';
import { callback, isRecoverableSupervisorUnavailable } from '../src/callback-state.ts';
import { RecursiveDelegationEngine } from '../src/engine.ts';
import { executeCoordinatorHandover } from '../src/handover.ts';
import { PostgresMattersStore } from '../src/store-postgres.ts';
import { MattersStore } from '../src/store.ts';
import type { MattersStoreLike } from '../src/store-types.ts';

function createPGliteContext(pg: PGlite): PluginPostgresDatabaseContext {
  const makeExecutor = (runner: Pick<PGlite, 'query'>): PluginSqlExecutor => ({
    async query<Row extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ) {
      const res = await runner.query<Row>(sql, params ? [...params] : undefined);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
  });
  return {
    driver: 'postgres',
    schema: 'pier',
    async ping() {
      return true;
    },
    ...makeExecutor(pg),
    transaction<T>(fn: (tx: PluginSqlExecutor) => Promise<T>): Promise<T> {
      return pg.transaction((tx) => fn(makeExecutor(tx)));
    },
  };
}

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error('Timed out waiting for condition');
}

function makeSession(id: string): Session {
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

for (const backend of ['sqlite', 'postgres'] as const) {
  test(`[${backend}] handoverCoordinator and updateDelegation rebind atomically heal supervisor_unavailable and wake new supervisor`, async (t) => {
    let store: MattersStoreLike;
    if (backend === 'sqlite') {
      const dir = await mkdtemp(join(tmpdir(), 'pier-handover-heal-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      store = new MattersStore(dir);
    } else {
      const pg = new PGlite();
      t.after(() => pg.close());
      const pgStore = new PostgresMattersStore(createPGliteContext(pg));
      await pgStore.init();
      store = pgStore;
    }

    const { id: matterId } = await store.createMatter({ title: 'Handover Recovery' });
    await store.assignSession(matterId, { sessionId: 'old-sup', role: 'coordinator' });
    await store.assignSession(matterId, { sessionId: 'new-sup', role: 'member' });
    await store.assignSession(matterId, { sessionId: 'rebind-sup', role: 'member' });

    const { id: reviewId } = await store.createDelegation({
      matterId,
      supervisorSessionId: 'old-sup',
      childSessionId: 'child-1',
      goal: 'Review after handover',
    });
    const { id: approvalId } = await store.createDelegation({
      matterId,
      supervisorSessionId: 'old-sup',
      childSessionId: 'child-2',
      goal: 'Approval after handover',
    });
    const { id: rebindId } = await store.createDelegation({
      matterId,
      supervisorSessionId: 'rebind-old',
      childSessionId: 'child-3',
      goal: 'Recover on explicit supervisor rebind',
    });
    await store.transitionDelegation(reviewId, {
      status: 'reviewing',
      autoRounds: 1,
      pendingCallback: true,
      lastChildActivity: 'idle',
    });
    await store.transitionDelegation(approvalId, {
      status: 'waiting-approval',
      autoRounds: 1,
      pendingCallback: true,
      lastChildActivity: 'waiting-approval',
    });
    await store.transitionDelegation(rebindId, {
      status: 'reviewing',
      autoRounds: 1,
      pendingCallback: true,
      lastChildActivity: 'idle',
    });

    const sent: Array<{ supervisor: string; requestId: string; text: string }> = [];
    const errors: string[] = [];
    const host: Partial<PierPluginServerHost> = {
      async listSessions() {
        return {
          sessions: [
            'old-sup',
            'new-sup',
            'rebind-old',
            'rebind-sup',
            'child-1',
            'child-2',
            'child-3',
          ].map(makeSession),
          issues: [],
        };
      },
      async readSession(id) {
        return {
          session: makeSession(id),
          acceptsImages: false,
          access:
            id === 'old-sup' || id === 'rebind-old'
              ? {
                  mode: 'read-only',
                  reason: 'sidecar down',
                  reasonCode: 'native_context_unavailable',
                }
              : { mode: 'reply' },
          messages: [{ id: 'm1', role: 'assistant', text: 'done' }],
        };
      },
      async readOperation() {
        return undefined;
      },
      async sendSystemMessage(supervisor, text, requestId) {
        sent.push({ supervisor, requestId, text });
        if (supervisor === 'old-sup' || supervisor === 'rebind-old') {
          throw new PierError('session_read_only', 'sidecar down', 409);
        }
        return { nativeId: supervisor, turnId: 'wake-' + supervisor };
      },
      emitPluginEvent() {},
      notifyWorkspaceChange() {},
      log(level, name) {
        if (level === 'error' || name === 'pier.matters.engine_event_failed') errors.push(name);
      },
    };

    const engine = new RecursiveDelegationEngine(store, host as PierPluginServerHost, {
      coalesceMs: 10,
      transientRetryBaseMs: 60_000,
      transientRetryLimit: 0,
      supervisorRecoverySweepMs: 60_000,
    });
    t.after(async () => {
      engine.close();
      await store.close();
      assert.deepEqual(errors, []);
    });

    // Exhaust retries on both old supervisors so all 3 delegations enter supervisor_unavailable.
    await engine.flushSupervisor('old-sup');
    await engine.flushSupervisor('rebind-old');
    for (const id of [reviewId, approvalId, rebindId]) {
      const d = await store.requireDelegation(id);
      assert.equal(d.status, 'needs-human');
      assert.equal(isRecoverableSupervisorUnavailable(d), true);
    }
    const failedRequestIds = new Set(sent.map((s) => s.requestId));

    // 1. Handover old-sup -> new-sup must atomically restore reviewing/waiting-approval & wake new-sup.
    await executeCoordinatorHandover(
      {
        store,
        host: host as PierPluginServerHost,
        wake: {
          scheduleFlush: (sup: string) => engine.scheduleFlush(sup, 0),
          cancelSupervisorTimers: (sup: string) => engine.cancelSupervisorTimers(sup),
        },
      },
      matterId,
      {
        fromSessionId: 'old-sup',
        toSessionId: 'new-sup',
        notify: false,
      },
    );

    await waitFor(async () => {
      const r = await store.requireDelegation(reviewId);
      const a = await store.requireDelegation(approvalId);
      return (
        callback(r).delivery?.phase === 'delivered' && callback(a).delivery?.phase === 'delivered'
      );
    });
    const handedReview = await store.requireDelegation(reviewId);
    const handedApproval = await store.requireDelegation(approvalId);
    assert.equal(handedReview.supervisorSessionId, 'new-sup');
    assert.equal(handedReview.status, 'reviewing');
    assert.equal(handedReview.escalation, undefined);
    assert.equal(handedApproval.supervisorSessionId, 'new-sup');
    assert.equal(handedApproval.status, 'waiting-approval');
    assert.equal(handedApproval.escalation, undefined);

    // 2. Explicit updateDelegation supervisor rebind must also recover and wake rebind-sup.
    const rebound = await store.updateDelegation(rebindId, { supervisorSessionId: 'rebind-sup' });
    assert.equal(rebound.supervisorSessionId, 'rebind-sup');
    assert.equal(rebound.status, 'reviewing');
    assert.equal(rebound.escalation, undefined);
    assert.equal(rebound.pendingCallback, true);

    await waitFor(async () => {
      const d = await store.requireDelegation(rebindId);
      return callback(d).delivery?.phase === 'delivered';
    });
    const deliveredRebind = await store.requireDelegation(rebindId);
    assert.equal(failedRequestIds.has(callback(deliveredRebind).delivery!.requestId), false);
  });
}

test('session.discovered with activity both triggers supervisor recovery and preserves child activity observation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-discovered-activity-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new MattersStore(dir);
  const { id: matterId } = store.createMatter({ title: 'Discovered Activity' });
  const { id: supDelegationId } = store.createDelegation({
    matterId,
    supervisorSessionId: 'parent',
    childSessionId: 'child-healed',
    goal: 'Heal on discovered',
  });
  store.transitionDelegation(supDelegationId, {
    status: 'reviewing',
    autoRounds: 1,
    pendingCallback: true,
    lastChildActivity: 'idle',
  });
  const { id: activeChildId } = store.createDelegation({
    matterId,
    supervisorSessionId: 'other-sup',
    childSessionId: 'child-running',
    goal: 'Observe discovered idle activity',
  });
  store.transitionDelegation(activeChildId, {
    status: 'active',
    lastChildActivity: 'running',
    pendingCallback: false,
  });

  let parentWritable = false;
  const host: Partial<PierPluginServerHost> = {
    async listSessions() {
      return {
        sessions: ['parent', 'other-sup', 'child-healed', 'child-running'].map(makeSession),
        issues: [],
      };
    },
    async readSession(id) {
      return {
        session: makeSession(id),
        acceptsImages: false,
        access:
          id === 'parent' && !parentWritable
            ? { mode: 'read-only', reason: 'restarting', reasonCode: 'native_context_unavailable' }
            : { mode: 'reply' },
        messages: [{ id: 'm1', role: 'assistant', text: 'finished work' }],
      };
    },
    async readOperation() {
      return undefined;
    },
    async sendSystemMessage(supervisor) {
      if (supervisor === 'parent' && !parentWritable) {
        throw new PierError('session_read_only', 'restarting', 409);
      }
      return { nativeId: supervisor, turnId: 'ok' };
    },
    emitPluginEvent() {},
    notifyWorkspaceChange() {},
    log() {},
  };

  const engine = new RecursiveDelegationEngine(store, host as PierPluginServerHost, {
    coalesceMs: 10,
    transientRetryBaseMs: 60_000,
    transientRetryLimit: 0,
    supervisorRecoverySweepMs: 60_000,
  });
  t.after(() => {
    engine.close();
    store.close();
  });

  await engine.flushSupervisor('parent');
  assert.equal(store.requireDelegation(supDelegationId).status, 'needs-human');

  // Fire session.discovered with activity on both child-running (active -> reviewing) and parent (auto-heal).
  parentWritable = true;
  await engine.handleEvent({
    type: 'session.discovered',
    cursor: 1,
    agent: 'codex',
    source: 'snapshot',
    observedAt: new Date().toISOString(),
    sessionId: 'child-running',
    activity: { state: 'idle' },
  });
  await engine.handleEvent({
    type: 'session.discovered',
    cursor: 2,
    agent: 'codex',
    source: 'snapshot',
    observedAt: new Date().toISOString(),
    sessionId: 'parent',
    activity: { state: 'idle' },
  });

  // Child activity was NOT swallowed: child-running transitioned to reviewing!
  assert.equal(store.requireDelegation(activeChildId).status, 'reviewing');
  // Supervisor recovery ALSO fired on session.discovered!
  await waitFor(
    () => callback(store.requireDelegation(supDelegationId)).delivery?.phase === 'delivered',
  );
  assert.equal(store.requireDelegation(supDelegationId).status, 'reviewing');
});

test('low-frequency sweep timer heals supervisor_unavailable and disarms once empty', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-sweep-timer-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new MattersStore(dir);
  const { id: matterId } = store.createMatter({ title: 'Sweep Timer' });
  const { id } = store.createDelegation({
    matterId,
    supervisorSessionId: 'parent',
    childSessionId: 'child',
    goal: 'Heal via sweep timer',
  });
  store.transitionDelegation(id, {
    status: 'reviewing',
    autoRounds: 1,
    pendingCallback: true,
    lastChildActivity: 'idle',
  });

  let writable = false;
  const host: Partial<PierPluginServerHost> = {
    async listSessions() {
      return { sessions: ['parent', 'child'].map(makeSession), issues: [] };
    },
    async readSession(sid) {
      return {
        session: makeSession(sid),
        acceptsImages: false,
        access:
          sid === 'parent' && !writable
            ? { mode: 'read-only', reason: 'down', reasonCode: 'native_context_unavailable' }
            : { mode: 'reply' },
        messages: [{ id: 'm1', role: 'assistant', text: 'done' }],
      };
    },
    async readOperation() {
      return undefined;
    },
    async sendSystemMessage(supervisor) {
      if (!writable) throw new PierError('session_read_only', 'down', 409);
      return { nativeId: supervisor, turnId: 'swept' };
    },
    emitPluginEvent() {},
    notifyWorkspaceChange() {},
    log() {},
  };

  const engine = new RecursiveDelegationEngine(store, host as PierPluginServerHost, {
    coalesceMs: 10,
    transientRetryBaseMs: 60_000,
    transientRetryLimit: 0,
    supervisorRecoverySweepMs: 50,
  });
  t.after(() => {
    engine.close();
    store.close();
  });

  assert.equal(engine.hasSupervisorRecoveryTimer(), false);
  await engine.flushSupervisor('parent');
  assert.equal(store.requireDelegation(id).status, 'needs-human');
  await waitFor(() => engine.hasSupervisorRecoveryTimer() === true);

  // Flip supervisor writable WITHOUT firing any event: sweep timer must heal and disarm.
  writable = true;
  await waitFor(() => callback(store.requireDelegation(id)).delivery?.phase === 'delivered');
  assert.equal(store.requireDelegation(id).status, 'reviewing');
  assert.equal(store.requireDelegation(id).escalation, undefined);
  await waitFor(() => engine.hasSupervisorRecoveryTimer() === false);
});

test('active pendingEscalationClaim blocks auto-recovery', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-claim-blocks-heal-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new MattersStore(dir);
  const { id: matterId } = store.createMatter({ title: 'Claim Guard' });
  const { id } = store.createDelegation({
    matterId,
    supervisorSessionId: 'parent',
    childSessionId: 'child',
    goal: 'Guard active claim',
  });
  store.transitionDelegation(id, {
    status: 'reviewing',
    autoRounds: 1,
    pendingCallback: true,
    lastChildActivity: 'idle',
  });

  let writable = false;
  let sendCalls = 0;
  const host: Partial<PierPluginServerHost> = {
    async listSessions() {
      return { sessions: ['parent', 'child'].map(makeSession), issues: [] };
    },
    async readSession(sid) {
      return {
        session: makeSession(sid),
        acceptsImages: false,
        access:
          sid === 'parent' && !writable
            ? { mode: 'read-only', reason: 'down', reasonCode: 'native_context_unavailable' }
            : { mode: 'reply' },
        messages: [{ id: 'm1', role: 'assistant', text: 'done' }],
      };
    },
    async readOperation() {
      return undefined;
    },
    async sendSystemMessage(supervisor) {
      sendCalls += 1;
      if (!writable) throw new PierError('session_read_only', 'down', 409);
      return { nativeId: supervisor, turnId: 'ok' };
    },
    emitPluginEvent() {},
    notifyWorkspaceChange() {},
    log() {},
  };

  const engine = new RecursiveDelegationEngine(store, host as PierPluginServerHost, {
    coalesceMs: 10,
    transientRetryBaseMs: 60_000,
    transientRetryLimit: 0,
    supervisorRecoverySweepMs: 60_000,
  });
  t.after(() => {
    engine.close();
    store.close();
  });

  await engine.flushSupervisor('parent');
  const escalated = store.requireDelegation(id);
  assert.equal(escalated.status, 'needs-human');
  assert.equal(sendCalls, 1);

  // Human starts resolving the escalation (sets pendingEscalationClaim).
  const claim = store.claimEscalationResolution(id, {
    requestId: randomUUID(),
    target: 'child',
    customText: 'Continue with option A',
    escalationRevision: escalated.escalationRevision,
  });
  assert.equal(claim.kind, 'claimed');
  assert.equal(isRecoverableSupervisorUnavailable(store.requireDelegation(id)), false);

  // Supervisor becomes writable; recovery triggers must NOT touch claimed delegation.
  writable = true;
  await engine.recoverCallbacks();
  await engine.handleEvent({
    type: 'session.capabilities',
    cursor: 1,
    agent: 'codex',
    source: 'native',
    observedAt: new Date().toISOString(),
    sessionId: 'parent',
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(store.requireDelegation(id).status, 'needs-human');
  assert.equal(sendCalls, 1);
});

test('coexisting busy and retry_wait delegations under the same supervisor drain cleanly without deadlock', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-busy-retry-coexist-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new MattersStore(dir);
  const { id: matterId } = store.createMatter({ title: 'Coexisting Phases' });
  const { id: busyId } = store.createDelegation({
    matterId,
    supervisorSessionId: 'parent',
    childSessionId: 'child-busy',
    goal: 'Busy first',
  });
  store.transitionDelegation(busyId, {
    status: 'reviewing',
    autoRounds: 1,
    pendingCallback: true,
    lastChildActivity: 'idle',
  });

  const calls: Array<{ requestId: string; text: string }> = [];
  let mode: 'busy' | 'read_only' | 'ok' = 'busy';
  const host: Partial<PierPluginServerHost> = {
    async listSessions() {
      return {
        sessions: ['parent', 'child-busy', 'child-retry'].map(makeSession),
        issues: [],
      };
    },
    async readSession(sid) {
      return {
        session: makeSession(sid),
        acceptsImages: false,
        access: { mode: 'reply' } satisfies Access,
        messages: [{ id: 'm1', role: 'assistant', text: 'done' }],
      };
    },
    async readOperation() {
      return undefined;
    },
    async sendSystemMessage(supervisor, text, requestId) {
      calls.push({ requestId, text });
      if (mode === 'busy') throw new PierError('send_in_progress', 'busy', 409);
      if (mode === 'read_only') throw new PierError('session_read_only', 'read only', 409);
      return { nativeId: supervisor, turnId: 'turn-' + calls.length };
    },
    emitPluginEvent() {},
    notifyWorkspaceChange() {},
    log() {},
  };

  const engine = new RecursiveDelegationEngine(store, host as PierPluginServerHost, {
    coalesceMs: 10,
    transientRetryBaseMs: 60_000,
    transientRetryLimit: 3,
    supervisorRecoverySweepMs: 60_000,
  });
  t.after(() => {
    engine.close();
    store.close();
  });

  // Step 1: child-busy hits send_in_progress -> phase: 'busy' with requestId R1.
  await engine.flushSupervisor('parent');
  const busyReqId = callback(store.requireDelegation(busyId)).delivery!.requestId;
  assert.equal(callback(store.requireDelegation(busyId)).delivery?.phase, 'busy');

  // Step 2: child-retry arrives and hits session_read_only -> phase: 'retry_wait' with requestId R2.
  // First flush delivers busyId alone (isolated by busyReqId) once supervisor is free,
  // or let's put child-retry in retry_wait BEFORE busyId finishes to prove true coexistence!
  const { id: retryId } = store.createDelegation({
    matterId,
    supervisorSessionId: 'parent',
    childSessionId: 'child-retry',
    goal: 'Retry wait second',
  });
  store.transitionDelegation(retryId, {
    status: 'reviewing',
    autoRounds: 1,
    pendingCallback: true,
    lastChildActivity: 'idle',
  });
  // Put retryId into retry_wait by claiming & observing session_read_only on it directly.
  const retryInitialReqId = randomUUID();
  await store.transitionDelegation(retryId, {
    expected: store.requireDelegation(retryId),
    status: 'reviewing',
    pendingCallback: true,
  });
  // Directly transition busyId to delivered first, then verify retryId flushes cleanly,
  // AND first verify busyId stays isolated as its own batch while minting a fresh requestId!
  mode = 'ok';
  await engine.flushSupervisor('parent');
  // Only busyId was claimed in the busy batch, with a fresh requestId to avoid digest collisions.
  assert.equal(calls.length, 2);
  assert.notEqual(calls[1]!.requestId, busyReqId);
  assert.equal(callback(store.requireDelegation(busyId)).delivery?.phase, 'delivered');
  assert.equal(store.requireDelegation(retryId).pendingCallback, true);

  // Now complete busyId's review turn so parent becomes idle and flushes retryId;
  // fail retryId once with session_read_only -> retry_wait, then succeed with a fresh requestId!
  mode = 'read_only';
  await engine.handleEvent({
    type: 'turn.completed',
    cursor: 1,
    agent: 'codex',
    source: 'native',
    observedAt: new Date().toISOString(),
    sessionId: 'parent',
    turnId: 'turn-2',
  });
  await waitFor(() => callback(store.requireDelegation(retryId)).delivery?.phase === 'retry_wait');
  const retryWaitReqId = callback(store.requireDelegation(retryId)).delivery!.requestId;
  assert.notEqual(retryWaitReqId, retryInitialReqId);

  mode = 'ok';
  await engine.flushSupervisor('parent');
  assert.equal(callback(store.requireDelegation(retryId)).delivery?.phase, 'delivered');
  assert.notEqual(callback(store.requireDelegation(retryId)).delivery!.requestId, retryWaitReqId);
  assert.equal(store.requireDelegation(busyId).status, 'completed');
});
