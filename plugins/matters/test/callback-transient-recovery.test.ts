import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { PierError, type Access, type PierEvent, type Session } from '@ai-pier/core';
import type {
  PierPluginServerHost,
  PluginPostgresDatabaseContext,
  PluginSqlExecutor,
} from '@ai-pier/core/runtime';
import { classifyCallbackFailure, isTransientCallbackFailure } from '../src/callback-errors.ts';
import { callback, isRecoverableSupervisorUnavailable } from '../src/callback-state.ts';
import { RecursiveDelegationEngine } from '../src/engine.ts';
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

interface HarnessOptions {
  openStore: () => Promise<MattersStoreLike>;
  transientRetryBaseMs?: number;
  transientRetryMaxMs?: number;
  transientRetryLimit?: number;
  supervisorRecoverySweepMs?: number;
}

async function createHarness(t: TestContext, options: HarnessOptions) {
  const store = await options.openStore();
  const stores: MattersStoreLike[] = [store];
  const engines: RecursiveDelegationEngine[] = [];
  const { id: matterId } = await store.createMatter({ title: 'Track 38 Recovery' });

  let supervisorAccess: Access = { mode: 'reply' };
  let supervisorOnline = true;
  let sendBehavior: (
    supervisor: string,
    text: string,
    requestId: string,
  ) => Promise<{
    nativeId: string;
    turnId?: string;
  }> = async (supervisor) => ({ nativeId: supervisor, turnId: 'review-turn' });

  const sentRequestIds: string[] = [];
  const emittedEvents: string[] = [];
  const workspaceNotifications: number[] = [];
  const errors: string[] = [];
  let cursor = 0;

  const makeSession = (id: string): Session => ({
    id,
    nativeId: id,
    agent: 'codex',
    title: id,
    cwd: '.',
    activity: { state: 'idle' },
    updatedAt: new Date().toISOString(),
    ...(id === 'parent' && {
      device: {
        id: 'dev-remote',
        name: 'Remote Dev',
        online: supervisorOnline,
      },
    }),
  });

  const host: Partial<PierPluginServerHost> = {
    async listSessions() {
      return { sessions: [makeSession('parent'), makeSession('child')], issues: [] };
    },
    async readSession(id) {
      return {
        session: makeSession(id),
        acceptsImages: false,
        access: id === 'parent' ? supervisorAccess : { mode: 'reply' },
        messages: [{ id: 'm1', role: 'assistant', text: 'child finished cleanly' }],
      };
    },
    async readOperation() {
      return undefined;
    },
    async sendSystemMessage(supervisor, text, requestId) {
      sentRequestIds.push(requestId);
      return sendBehavior(supervisor, text, requestId);
    },
    emitPluginEvent(event) {
      emittedEvents.push(event.type);
    },
    notifyWorkspaceChange() {
      workspaceNotifications.push(Date.now());
    },
    log(level, name) {
      if (level === 'error' || name === 'pier.matters.engine_event_failed') errors.push(name);
    },
  };

  const makeEngine = (db: MattersStoreLike) => {
    const engine = new RecursiveDelegationEngine(db, host as PierPluginServerHost, {
      coalesceMs: 10,
      transientRetryBaseMs: options.transientRetryBaseMs ?? 20,
      transientRetryMaxMs: options.transientRetryMaxMs ?? 80,
      transientRetryLimit: options.transientRetryLimit ?? 2,
      supervisorRecoverySweepMs: options.supervisorRecoverySweepMs ?? 60_000,
    });
    engines.push(engine);
    return engine;
  };

  const engine = makeEngine(store);

  t.after(async () => {
    for (const e of engines) e.close();
    for (const db of stores) await db.close();
    assert.deepEqual(errors, []);
  });

  return {
    store,
    engine,
    matterId,
    sentRequestIds,
    emittedEvents,
    workspaceNotifications,
    setSupervisorAccess(access: Access) {
      supervisorAccess = access;
    },
    setSupervisorOnline(online: boolean) {
      supervisorOnline = online;
    },
    setSendBehavior(fn: typeof sendBehavior) {
      sendBehavior = fn;
    },
    async reopenEngine() {
      const db = await options.openStore();
      stores.push(db);
      return { store: db, engine: makeEngine(db) };
    },
    async createPendingDelegation(
      status: 'reviewing' | 'waiting-approval' = 'reviewing',
      childSessionId = 'child',
    ) {
      const { id } = await store.createDelegation({
        matterId,
        supervisorSessionId: 'parent',
        childSessionId,
        goal: 'Verify transient recovery',
      });
      await store.transitionDelegation(id, {
        status,
        autoRounds: 1,
        pendingCallback: true,
        lastChildActivity: status === 'reviewing' ? 'idle' : 'waiting-approval',
      });
      return id;
    },
    async emitEvent(
      targetEngine: RecursiveDelegationEngine,
      type: PierEvent['type'],
      sessionId = 'parent',
    ) {
      await targetEngine.handleEvent({
        type,
        cursor: ++cursor,
        agent: 'codex',
        source: 'native',
        observedAt: new Date().toISOString(),
        sessionId,
        ...(type === 'session.activity' && {
          activity: { state: 'idle' },
          previousState: 'running',
        }),
      });
    },
  };
}

test('callback error classification separates transient pre-delivery, delivery_unknown, and permanent errors', () => {
  for (const code of [
    'send_in_progress',
    'session_read_only',
    'session_in_use',
    'device_offline',
    'server_shutting_down',
    'runtime_unavailable',
    'runtime_resource_exhausted',
    'broker_detached',
    'broker_busy',
  ]) {
    assert.equal(classifyCallbackFailure(code), 'transient_pre_delivery', code);
    assert.equal(isTransientCallbackFailure(code), true, code);
  }
  for (const code of [
    'delivery_unknown',
    'service_unavailable',
    'runtime_restarting',
    'daemon_draining',
    'broker_unavailable',
    'timeout',
    'codex_rpc',
    'unrecognized_error',
  ]) {
    assert.equal(classifyCallbackFailure(code), 'delivery_unknown', code);
    assert.equal(isTransientCallbackFailure(code), false, code);
  }
  for (const code of [
    'session_not_found',
    'invalid_request',
    'share_scope_denied',
    'permission_denied',
    'session_access_denied',
  ]) {
    assert.equal(classifyCallbackFailure(code), 'permanent', code);
    assert.equal(isTransientCallbackFailure(code), false, code);
  }
});

test('transient session_read_only backs off with fresh requestIds and succeeds without needs-human', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-transient-retry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const h = await createHarness(t, {
    openStore: async () => new MattersStore(dir),
    transientRetryBaseMs: 20,
    transientRetryMaxMs: 60,
    transientRetryLimit: 3,
  });
  const id = await h.createPendingDelegation('reviewing');
  let callCount = 0;
  h.setSendBehavior(async (supervisor) => {
    callCount += 1;
    if (callCount <= 2) {
      throw new PierError('session_read_only', 'sidecar restarting', 409);
    }
    return { nativeId: supervisor, turnId: 'review-ok' };
  });

  await h.engine.flushSupervisor('parent');
  const afterFirst = await h.store.requireDelegation(id);
  assert.equal(afterFirst.status, 'reviewing');
  assert.equal(afterFirst.pendingCallback, true);
  assert.equal(callback(afterFirst).delivery?.phase, 'retry_wait');
  assert.equal(callback(afterFirst).delivery?.attempt, 1);

  await waitFor(async () => {
    const d = await h.store.requireDelegation(id);
    return callback(d).delivery?.phase === 'delivered';
  });

  const settled = await h.store.requireDelegation(id);
  assert.equal(settled.status, 'reviewing');
  assert.equal(settled.pendingCallback, false);
  assert.equal(settled.escalation, undefined);
  assert.equal(h.emittedEvents.length, 0);
  assert.equal(h.sentRequestIds.length, 3);
  assert.equal(
    new Set(h.sentRequestIds).size,
    3,
    'each retry_wait attempt must mint a fresh requestId',
  );
});

for (const backend of ['sqlite', 'postgres'] as const) {
  test(`[${backend}] exhausted session_read_only escalates as supervisor_unavailable and auto-heals across daemon restart`, async (t) => {
    let dir: string | undefined;
    let pg: PGlite | undefined;
    let openStore: () => Promise<MattersStoreLike>;
    if (backend === 'sqlite') {
      dir = await mkdtemp(join(tmpdir(), 'pier-heal-sqlite-'));
      t.after(() => rm(dir!, { recursive: true, force: true }));
      openStore = async () => new MattersStore(dir!);
    } else {
      pg = new PGlite();
      t.after(() => pg!.close());
      const ctx = createPGliteContext(pg);
      openStore = async () => {
        const s = new PostgresMattersStore(ctx);
        await s.init();
        return s;
      };
    }

    const h = await createHarness(t, {
      openStore,
      transientRetryBaseMs: 60_000,
      transientRetryLimit: 1,
    });
    const reviewingId = await h.createPendingDelegation('reviewing', 'child');
    const approvalId = await h.createPendingDelegation('waiting-approval', 'child-2');

    h.setSupervisorAccess({
      mode: 'read-only',
      reason: 'sidecar restarting',
      reasonCode: 'native_context_unavailable',
    });
    h.setSendBehavior(async () => {
      throw new PierError('session_read_only', 'sidecar unavailable', 409);
    });

    // Attempt 0 -> retry_wait; Attempt 1 -> exceeds retryLimit (1) -> needs-human (supervisor_unavailable).
    await h.engine.flushSupervisor('parent');
    await h.engine.flushSupervisor('parent');

    for (const [id, expectedResume] of [
      [reviewingId, 'reviewing'],
      [approvalId, 'waiting-approval'],
    ] as const) {
      const escalated = await h.store.requireDelegation(id);
      assert.equal(escalated.status, 'needs-human');
      assert.equal(escalated.pendingCallback, false);
      assert.equal(escalated.escalation?.raisedBy, 'system');
      assert.equal(isRecoverableSupervisorUnavailable(escalated), true);
      assert.equal(callback(escalated).delivery?.phase, 'supervisor_unavailable');
      assert.equal(callback(escalated).delivery?.recoverableCode, 'session_read_only');
      assert.equal(callback(escalated).delivery?.resumeStatus, expectedResume);
    }
    const failedRequestIds = new Set(h.sentRequestIds);
    assert.equal(failedRequestIds.size, 2);

    // Simulate full daemon restart with a brand-new engine & store instance.
    h.engine.close();
    const restarted = await h.reopenEngine();

    // While supervisor is still read-only, recoverCallbacks & session.capabilities must NOT clear needs-human.
    await restarted.engine.recoverCallbacks();
    await h.emitEvent(restarted.engine, 'session.capabilities', 'parent');
    assert.equal((await restarted.store.requireDelegation(reviewingId)).status, 'needs-human');
    assert.equal((await restarted.store.requireDelegation(approvalId)).status, 'needs-human');

    // Now supervisor recovers writable access; session.capabilities triggers auto-healing & immediate resend.
    h.setSupervisorAccess({ mode: 'reply' });
    h.setSendBehavior(async (supervisor) => ({ nativeId: supervisor, turnId: 'healed-turn' }));
    await h.emitEvent(restarted.engine, 'session.capabilities', 'parent');

    await waitFor(async () => {
      const a = await restarted.store.requireDelegation(reviewingId);
      const b = await restarted.store.requireDelegation(approvalId);
      return (
        callback(a).delivery?.phase === 'delivered' && callback(b).delivery?.phase === 'delivered'
      );
    });

    const healedReviewing = await restarted.store.requireDelegation(reviewingId);
    const healedApproval = await restarted.store.requireDelegation(approvalId);
    assert.equal(healedReviewing.status, 'reviewing');
    assert.equal(healedReviewing.escalation, undefined);
    assert.equal(healedApproval.status, 'waiting-approval');
    assert.equal(healedApproval.escalation, undefined);
    assert.equal(h.sentRequestIds.length, 3);
    assert.equal(
      failedRequestIds.has(h.sentRequestIds[2]!),
      false,
      'auto-recovered wake must use a brand-new requestId',
    );
  });
}

for (const scenario of [
  {
    name: 'device_offline recovers on session.updated event',
    code: 'device_offline',
    trigger: 'session.updated' as const,
    markOffline: true,
  },
  {
    name: 'session_in_use recovers on session.activity idle event',
    code: 'session_in_use',
    trigger: 'session.activity' as const,
    markOffline: false,
  },
]) {
  test(scenario.name, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-heal-event-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const h = await createHarness(t, {
      openStore: async () => new MattersStore(dir),
      transientRetryBaseMs: 60_000,
      transientRetryLimit: 0,
    });
    const id = await h.createPendingDelegation('reviewing');
    if (scenario.markOffline) {
      h.setSupervisorOnline(false);
    } else {
      h.setSupervisorAccess({
        mode: 'read-only',
        reason: 'active in native client',
        reasonCode: 'session_in_use',
      });
    }
    h.setSendBehavior(async () => {
      throw new PierError(scenario.code, 'temporarily unavailable', 503);
    });

    await h.engine.flushSupervisor('parent');
    const escalated = await h.store.requireDelegation(id);
    assert.equal(escalated.status, 'needs-human');
    assert.equal(callback(escalated).delivery?.phase, 'supervisor_unavailable');
    assert.equal(callback(escalated).delivery?.recoverableCode, scenario.code);

    // Still unavailable -> trigger does not falsely clear escalation.
    await h.emitEvent(h.engine, scenario.trigger, 'parent');
    assert.equal((await h.store.requireDelegation(id)).status, 'needs-human');

    // Supervisor becomes online & writable -> trigger auto-heals and sends with fresh requestId.
    h.setSupervisorOnline(true);
    h.setSupervisorAccess({ mode: 'reply' });
    h.setSendBehavior(async (supervisor) => ({ nativeId: supervisor, turnId: 'recovered' }));
    await h.emitEvent(h.engine, scenario.trigger, 'parent');

    await waitFor(async () => {
      const d = await h.store.requireDelegation(id);
      return callback(d).delivery?.phase === 'delivered';
    });

    const healed = await h.store.requireDelegation(id);
    assert.equal(healed.status, 'reviewing');
    assert.equal(healed.escalation, undefined);
    assert.equal(h.sentRequestIds.length, 2);
    assert.notEqual(h.sentRequestIds[0], h.sentRequestIds[1]);
  });
}

test('negative safety: delivery_unknown, permanent errors, and manual/child matter_escalate NEVER auto-retry or auto-recover', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-negative-safety-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const h = await createHarness(t, {
    openStore: async () => new MattersStore(dir),
    transientRetryBaseMs: 10,
    transientRetryLimit: 3,
  });

  // 1. delivery_unknown (enters `unconfirmed` without immediate resend; once observation window
  //    expires without delivery proof, fails closed to `stopped` + `needs-human` and NEVER auto-recovers).
  const unknownId = await h.createPendingDelegation('reviewing', 'child-unknown');
  h.setSendBehavior(async () => {
    throw new PierError('delivery_unknown', 'ambiguous outcome', 502);
  });
  await h.engine.flushSupervisor('parent');
  const unknownD = await h.store.requireDelegation(unknownId);
  assert.equal(unknownD.status, 'reviewing');
  assert.equal(unknownD.pendingCallback, false);
  assert.equal(callback(unknownD).delivery?.phase, 'unconfirmed');
  assert.equal(isRecoverableSupervisorUnavailable(unknownD), false);

  // Also verify that after fail-closed timeout to `stopped`, SupervisorRecovery NEVER auto-recovers it.
  const timedOutUnknown = await h.store.transitionDelegation(unknownId, {
    expected: unknownD,
    observation: { kind: 'unconfirmed_timeout', reason: 'delivery_unknown timed out' },
  });
  assert.ok(timedOutUnknown);
  assert.equal(timedOutUnknown.status, 'needs-human');
  assert.equal(callback(timedOutUnknown).delivery?.phase, 'stopped');
  assert.equal(isRecoverableSupervisorUnavailable(timedOutUnknown), false);

  // 2. Permanent failure: session_not_found
  const notFoundId = await h.createPendingDelegation('reviewing', 'child-missing');
  h.setSendBehavior(async () => {
    throw new PierError('session_not_found', 'missing supervisor', 404);
  });
  await h.engine.flushSupervisor('parent');
  const notFoundD = await h.store.requireDelegation(notFoundId);
  assert.equal(notFoundD.status, 'needs-human');
  assert.equal(callback(notFoundD).delivery?.phase, 'stopped');
  assert.equal(isRecoverableSupervisorUnavailable(notFoundD), false);

  // 3. Explicit child/human matter_escalate (even if raisedBy is 'system' or 'child')
  const { id: manualId } = await h.store.createDelegation({
    matterId: h.matterId,
    supervisorSessionId: 'parent',
    childSessionId: 'child-manual',
    goal: 'Needs real human decision',
  });
  await h.engine.escalate(manualId, {
    reason: 'Production schema approval required',
    raisedBy: 'child-manual',
    toHuman: true,
  });
  const manualD = await h.store.requireDelegation(manualId);
  assert.equal(manualD.status, 'needs-human');
  assert.equal(isRecoverableSupervisorUnavailable(manualD), false);

  // Supervisor is completely healthy and writable; fire every recovery trigger.
  const callsBefore = h.sentRequestIds.length;
  h.setSupervisorAccess({ mode: 'reply' });
  h.setSupervisorOnline(true);
  h.setSendBehavior(async (supervisor) => ({ nativeId: supervisor, turnId: 'should-not-happen' }));

  await h.engine.recoverCallbacks();
  await h.emitEvent(h.engine, 'session.capabilities', 'parent');
  await h.emitEvent(h.engine, 'session.updated', 'parent');
  await h.emitEvent(h.engine, 'session.activity', 'parent');
  await new Promise((resolve) => setTimeout(resolve, 60));

  // None of the 3 escalations may be cleared or resent.
  assert.equal(h.sentRequestIds.length, callsBefore);
  for (const id of [unknownId, notFoundId, manualId]) {
    const d = await h.store.requireDelegation(id);
    assert.equal(d.status, 'needs-human');
    assert.ok(d.escalation);
  }
});
