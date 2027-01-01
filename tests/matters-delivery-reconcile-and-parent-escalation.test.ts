import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import {
  PierError,
  type Activity,
  type Adapter,
  type Detail,
  type NativeSession,
  type PierEvent,
  type Receipt,
  type Session,
} from '../packages/core/src/index.ts';
import type {
  PierPluginServerHost,
  PluginOperationRecord,
  PluginPostgresDatabaseContext,
  PluginSqlExecutor,
} from '../packages/core/src/plugin.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { ShutdownPhases } from '../apps/daemon/src/shutdown-phases.ts';
import {
  callback,
  delegationEscalationAlertedRevision,
} from '../plugins/matters/src/callback-state.ts';
import { RecursiveDelegationEngine } from '../plugins/matters/src/engine.ts';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';
import {
  extractCallbackEnvelopeRequestId,
  formatMatterCallbackEnvelope,
  parseMatterCallbackEnvelope,
} from '../plugins/matters/src/model.ts';
import { PostgresMattersStore } from '../plugins/matters/src/store-postgres.ts';
import { MattersStore } from '../plugins/matters/src/store.ts';
import type { MattersStoreLike } from '../plugins/matters/src/store-types.ts';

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

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error('Timed out waiting for condition');
}

function makeSession(
  id: string,
  options?: { activity?: Activity; device?: Session['device']; archived?: boolean },
): Session {
  return {
    id,
    nativeId: id,
    agent: 'codex',
    title: id,
    cwd: '/workspace/pier',
    updatedAt: '2027-01-01T02:41:00.000Z',
    activity: options?.activity ?? { state: 'idle' },
    ...(options?.device && { device: options.device }),
    ...(options?.archived !== undefined && { archived: options.archived }),
  };
}

function makeDetail(
  session: Session,
  options?: {
    messages?: Detail['messages'];
    turns?: Detail['turns'];
    access?: Detail['access'];
  },
): Detail {
  return {
    session,
    access: options?.access ?? { mode: 'reply' },
    acceptsImages: false,
    messages: options?.messages ?? [],
    ...(options?.turns && { turns: options.turns }),
  };
}

interface TestHostHarness {
  host: PierPluginServerHost;
  sent: Array<{ sessionId: string; text: string; requestId: string }>;
  emittedEvents: string[];
  logs: Array<{ level: string; msg: string; fields?: Record<string, unknown> }>;
  setShuttingDown(value: boolean): void;
  triggerShutdownBegin(): void;
  emitOperationReconciled(record: PluginOperationRecord): void;
  setSessions(list: Session[]): void;
  setDetail(sessionId: string, detail: Detail | Error): void;
  setOperation(requestId: string, op: PluginOperationRecord | undefined | Error): void;
  setSendHandler(
    fn: (sessionId: string, text: string, requestId: string) => Promise<Receipt>,
  ): void;
}

function createMockHost(initialSessions: Session[]): TestHostHarness {
  let shuttingDown = false;
  let sessions = [...initialSessions];
  const details = new Map<string, Detail | Error>();
  const operations = new Map<string, PluginOperationRecord | undefined | Error>();
  const shutdownListeners = new Set<() => void>();
  const reconciledListeners = new Set<(record: PluginOperationRecord) => void>();
  const sent: Array<{ sessionId: string; text: string; requestId: string }> = [];
  const emittedEvents: string[] = [];
  const logs: Array<{ level: string; msg: string; fields?: Record<string, unknown> }> = [];
  let sendHandler: (
    sessionId: string,
    text: string,
    requestId: string,
  ) => Promise<Receipt> = async (sessionId) => ({
    nativeId: sessionId,
    sessionId,
    turnId: `turn-${sent.length}`,
  });

  const host: Partial<PierPluginServerHost> = {
    isShuttingDown() {
      return shuttingDown;
    },
    onShutdownBegin(listener) {
      if (shuttingDown) {
        listener();
        return () => {};
      }
      shutdownListeners.add(listener);
      return () => shutdownListeners.delete(listener);
    },
    onOperationReconciled(listener) {
      reconciledListeners.add(listener);
      return () => reconciledListeners.delete(listener);
    },
    async listSessions() {
      return { sessions: [...sessions], issues: [] };
    },
    async readSession(sessionId) {
      const configured = details.get(sessionId);
      if (configured instanceof Error) throw configured;
      if (configured) return configured;
      const found = sessions.find((s) => s.id === sessionId) ?? makeSession(sessionId);
      return makeDetail(found, {
        messages: [{ id: 'child-reply', role: 'assistant', text: 'Task finished cleanly' }],
      });
    },
    async readOperation(requestId) {
      const entry = operations.get(requestId);
      if (entry instanceof Error) throw entry;
      return entry;
    },
    async sendSystemMessage(sessionId, text, requestId) {
      sent.push({ sessionId, text, requestId });
      return sendHandler(sessionId, text, requestId);
    },
    emitPluginEvent(event) {
      emittedEvents.push(event.type);
    },
    notifyWorkspaceChange() {},
    log(level, msg, fields) {
      logs.push({ level, msg, fields });
    },
  };

  return {
    host: host as PierPluginServerHost,
    sent,
    emittedEvents,
    logs,
    setShuttingDown(value: boolean) {
      shuttingDown = value;
    },
    triggerShutdownBegin() {
      shuttingDown = true;
      for (const listener of [...shutdownListeners]) listener();
    },
    emitOperationReconciled(record: PluginOperationRecord) {
      for (const listener of [...reconciledListeners]) listener(record);
    },
    setSessions(list: Session[]) {
      sessions = [...list];
    },
    setDetail(sessionId: string, detail: Detail | Error) {
      details.set(sessionId, detail);
    },
    setOperation(requestId: string, op: PluginOperationRecord | undefined | Error) {
      operations.set(requestId, op);
    },
    setSendHandler(fn) {
      sendHandler = fn;
    },
  };
}

// ============================================================================
// T1.1: Full end-to-end SIGTERM race during flushSupervisor (replies.readMany +
//       503 server_shutting_down / broker_detached) -> stays reviewing +
//       pendingCallback=1 (never needs-human) -> fresh restart delivers once!
// ============================================================================
test('T1.1: SIGTERM race during flushSupervisor (onShutdownBegin abort + 503 rollback) preserves reviewing/pendingCallback and delivers exactly once after fresh restart', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-t11-matters-shutdown-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Part A: Full daemon buildServer + ShutdownPhases + createMattersPlugin end-to-end race
  // reproducing the exact 02:41 accident where `replies.readMany` is in flight when SIGTERM arrives.
  const supNative: NativeSession = {
    nativeId: 'sup-8d6278b4',
    title: 'Lead 8d6278b4',
    cwd: dir,
    updatedAt: '2027-01-01T02:41:00.000Z',
    activity: { state: 'idle' },
  };
  const childNative: NativeSession = {
    nativeId: 'child-690f0c32',
    title: 'Worker 690f0c32',
    cwd: dir,
    updatedAt: '2027-01-01T02:41:30.000Z',
    activity: { state: 'idle' },
  };

  let childReadEntered!: () => void;
  const childReadEnteredPromise = new Promise<void>((resolve) => {
    childReadEntered = resolve;
  });
  let releaseChildRead!: () => void;
  const childReadGate = new Promise<void>((resolve) => {
    releaseChildRead = resolve;
  });
  let blockChildRead = true;
  const deliveredSends: Array<{ nativeId: string; text: string }> = [];

  const makeService = () =>
    new PierService(
      [
        {
          source: '/local',
          adapter: {
            agent: 'codex',
            list: async () => [supNative, childNative],
            lookup: async (id: string) => {
              if (id === supNative.nativeId) return supNative;
              if (id === childNative.nativeId) return childNative;
              throw new PierError('session_not_found', 'missing', 404);
            },
            read: async (id: string) => {
              if (id === childNative.nativeId && blockChildRead) {
                childReadEntered();
                await childReadGate;
              }
              const target = id === supNative.nativeId ? supNative : childNative;
              return {
                session: target,
                access: { mode: 'reply' as const },
                messages: [
                  {
                    id: `reply-${id}`,
                    role: 'assistant' as const,
                    text: 'Prod BFF + Web deployed with strict-slo PASS',
                  },
                ],
              };
            },
            send: async (id: string, text: string): Promise<Receipt> => {
              deliveredSends.push({ nativeId: id, text });
              return { nativeId: id, turnId: `sup-turn-${deliveredSends.length}` };
            },
          } as unknown as Adapter,
        },
      ],
      () => true,
    );

  // Seed persisted reviewing + pendingCallback=1 before starting daemon #1.
  const seedService = makeService();
  const seededList = await seedService.list();
  const supId = seededList.sessions.find((s) => s.nativeId === supNative.nativeId)!.id;
  const childId = seededList.sessions.find((s) => s.nativeId === childNative.nativeId)!.id;
  await seedService.close();

  const seedStore = new MattersStore(dir);
  const matter = seedStore.createMatter({ title: 'CoDev Prod Release' });
  seedStore.assignSession(matter.id, {
    sessionId: supId,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  seedStore.assignSession(matter.id, {
    sessionId: childId,
    role: 'member',
    contextMode: 'collaborate',
  });
  const del = seedStore.createDelegation({
    matterId: matter.id,
    supervisorSessionId: supId,
    childSessionId: childId,
    goal: 'Deploy prod BFF and Web',
  });
  seedStore.transitionDelegation(del.id, {
    status: 'reviewing',
    autoRounds: 1,
    pendingCallback: true,
    lastChildActivity: 'idle',
  });
  seedStore.close();

  // Boot daemon #1; recoverCallbacks triggers flushSupervisor which enters `replies.readMany`.
  const journal1 = new SendJournal(dir);
  const service1 = makeService();
  const phases1 = new ShutdownPhases({ drainTimeoutMs: 2_000, cancelGraceMs: 200 });
  const app1 = buildServer({
    service: service1,
    journal: journal1,
    shutdownPhases: phases1,
    plugins: [createMattersPlugin({ coalesceMs: 10 })],
  });
  t.after(async () => {
    releaseChildRead();
    await app1.close().catch(() => undefined);
    await service1.close();
  });

  await app1.ready();
  await childReadEnteredPromise;

  // Trigger SIGTERM unified close while `replies.readMany` is still blocked!
  phases1.runBegin();
  releaseChildRead();
  await app1.close();
  await service1.close();

  assert.equal(deliveredSends.length, 0, 'shutdown must abort flush before calling adapter.send');

  // Verify persisted DB state after daemon #1 exited: MUST stay reviewing + pendingCallback=true (NEVER needs-human).
  const checkStore = new MattersStore(dir);
  const afterShutdown = checkStore.requireDelegation(del.id);
  checkStore.close();
  assert.equal(afterShutdown.status, 'reviewing');
  assert.equal(afterShutdown.pendingCallback, true);
  assert.equal(afterShutdown.escalation, undefined);

  // Part B: Direct concurrent 503 server_shutting_down & broker_detached rollback safety (even when retryLimit=0).
  const storeB = new MattersStore(dir);
  for (const shutdownCode of ['server_shutting_down', 'broker_detached'] as const) {
    const h = createMockHost([makeSession(supId), makeSession(childId)]);
    h.setSendHandler(async () => {
      h.triggerShutdownBegin();
      throw new PierError(shutdownCode, 'shutting down', 503);
    });
    const engB = new RecursiveDelegationEngine(storeB, h.host, {
      coalesceMs: 10,
      transientRetryBaseMs: 50,
      transientRetryLimit: 0,
    });
    await engB.flushSupervisor(supId);
    engB.close();
    const row = storeB.requireDelegation(del.id);
    assert.equal(row.status, 'reviewing', `${shutdownCode} must never escalate to needs-human`);
    assert.equal(row.pendingCallback, true, `${shutdownCode} must keep pendingCallback=true`);
    assert.equal(row.escalation, undefined);
    assert.equal(callback(row).delivery?.phase, 'retry_wait');
  }
  storeB.close();

  // Part C: Boot brand-new daemon #2 against the same persisted state -> delivers cleanly ONCE!
  blockChildRead = false;
  const journal2 = new SendJournal(dir);
  const service2 = makeService();
  const phases2 = new ShutdownPhases({ drainTimeoutMs: 2_000, cancelGraceMs: 200 });
  const app2 = buildServer({
    service: service2,
    journal: journal2,
    shutdownPhases: phases2,
    plugins: [createMattersPlugin({ coalesceMs: 10 })],
  });
  t.after(async () => {
    await app2.close().catch(() => undefined);
    await service2.close();
  });

  await app2.ready();
  await waitFor(() => deliveredSends.length === 1);
  // Give a brief settle window to verify zero duplicate sends.
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(deliveredSends.length, 1, 'restarted daemon must deliver callback exactly once');
  const parsed = parseMatterCallbackEnvelope(deliveredSends[0]!.text);
  assert.equal(parsed.isCallback, true);
  assert.ok(parsed.requestId, 'callback envelope must embed deterministic requestId anchor');

  const finalStore = new MattersStore(dir);
  const deliveredRow = finalStore.requireDelegation(del.id);
  finalStore.close();
  assert.equal(deliveredRow.status, 'reviewing');
  assert.equal(deliveredRow.pendingCallback, false);
  assert.equal(callback(deliveredRow).delivery?.phase, 'delivered');
  assert.equal(callback(deliveredRow).delivery?.requestId, parsed.requestId);
});

// ============================================================================
// T2.1: Post-write delivery_unknown -> phase='unconfirmed' -> cold restart ->
//       onOperationReconciled(completed) -> delivered/completed, sends === 1!
// ============================================================================
test('T2.1: delivery_unknown enters unconfirmed, survives cold restart, and converges via onOperationReconciled(completed) with zero double send', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-t21-reconcile-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const supId = 'codex.local.sup-21';
  const childId = 'codex.local.child-21';
  const h = createMockHost([makeSession(supId), makeSession(childId)]);

  const store1 = new MattersStore(dir);
  const matter = store1.createMatter({ title: 'T2.1 Matter' });
  store1.assignSession(matter.id, {
    sessionId: supId,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  const del = store1.createDelegation({
    matterId: matter.id,
    supervisorSessionId: supId,
    childSessionId: childId,
    goal: 'Verify zero double send on onOperationReconciled',
  });
  store1.transitionDelegation(del.id, {
    status: 'reviewing',
    autoRounds: 1,
    pendingCallback: true,
    lastChildActivity: 'idle',
  });

  let capturedRequestId = '';
  h.setSendHandler(async (_s, _text, requestId) => {
    capturedRequestId = requestId;
    throw new PierError('delivery_unknown', 'broker disconnected mid-write', 502);
  });

  const engine1 = new RecursiveDelegationEngine(store1, h.host, {
    coalesceMs: 10,
    unconfirmedBackoffMs: [60_000],
    unconfirmedMaxWindowMs: 180_000,
  });
  await engine1.flushSupervisor(supId);

  assert.equal(h.sent.length, 1);
  assert.ok(capturedRequestId);
  const afterUnknown = store1.requireDelegation(del.id);
  assert.equal(afterUnknown.status, 'reviewing');
  assert.equal(afterUnknown.pendingCallback, false);
  assert.equal(afterUnknown.escalation, undefined);
  const delState = callback(afterUnknown).delivery;
  assert.equal(delState?.phase, 'unconfirmed');
  assert.equal(delState?.requestId, capturedRequestId);
  assert.equal(delState?.unconfirmedCode, 'delivery_unknown');
  assert.equal(delState?.unconfirmedAttempts, 0);
  assert.ok(delState?.unconfirmedSince);

  // Close instance #1 completely and spin up brand-new store & engine instance #2.
  engine1.close();
  store1.close();

  const store2 = new MattersStore(dir);
  const engine2 = new RecursiveDelegationEngine(store2, h.host, {
    coalesceMs: 10,
    unconfirmedBackoffMs: [60_000],
    unconfirmedMaxWindowMs: 180_000,
  });
  t.after(() => {
    engine2.close();
    store2.close();
  });

  // Initially SendJournal reports `submitted` (in-flight on broker).
  h.setOperation(capturedRequestId, {
    requestId: capturedRequestId,
    sessionId: supId,
    kind: 'message',
    state: 'submitted',
  });
  await engine2.recoverCallbacks();
  assert.equal(h.sent.length, 1, 'must NEVER resend while operation is submitted');
  assert.equal(callback(store2.requireDelegation(del.id)).delivery?.phase, 'unconfirmed');
  assert.equal(engine2.hasUnconfirmedReconcileTimers(), true);

  // Broker reconnects and reconciles the operation as `completed`; supervisor turn already completed.
  const completedRecord: PluginOperationRecord = {
    requestId: capturedRequestId,
    sessionId: supId,
    kind: 'message',
    state: 'completed',
    receipt: { nativeId: supId, sessionId: supId, turnId: 'sup-turn-21' },
  };
  h.setOperation(capturedRequestId, completedRecord);
  h.setDetail(
    supId,
    makeDetail(makeSession(supId), {
      turns: [{ id: 'sup-turn-21', status: 'completed' }],
    }),
  );

  h.emitOperationReconciled(completedRecord);
  await waitFor(() => store2.requireDelegation(del.id).status === 'completed');

  const settled = store2.requireDelegation(del.id);
  assert.equal(settled.status, 'completed');
  assert.equal(callback(settled).delivery?.phase, 'delivered');
  assert.equal(callback(settled).delivery?.turnId, 'sup-turn-21');
  assert.equal(h.sent.length, 1, 'total sendSystemMessage count must remain strictly 1');
});

// ============================================================================
// T2.2: SendJournal='unknown' + native history contains `<pier-matter-events
//       requestId="R">` without `sourceMessageId` -> positive proof, 0 resends!
// ============================================================================
test('T2.2: SendJournal=unknown reconciles positively via <pier-matter-events requestId> anchor even when sourceMessageId is absent after restart', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-t22-history-anchor-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Backward-compatibility check for legacy `<pier-matter-events>` without requestId attribute.
  const legacyEnvelope = formatMatterCallbackEnvelope([
    {
      delegationId: 'del-legacy',
      childSessionId: 'child-legacy',
      childTitle: 'Legacy Child',
      matterId: 'm-legacy',
      matterTitle: 'Legacy Matter',
      goal: 'Legacy check',
      status: 'reviewing',
      autoRounds: 1,
      maxAutoRounds: 5,
      digest: 'done',
    },
  ]);
  assert.ok(legacyEnvelope.startsWith('<pier-matter-events>\n'));
  const parsedLegacy = parseMatterCallbackEnvelope(legacyEnvelope);
  assert.equal(parsedLegacy.isCallback, true);
  assert.equal(parsedLegacy.requestId, undefined);
  assert.equal(parsedLegacy.items.length, 1);

  const supId = 'agy.local.sup-22';
  const childId = 'agy.local.child-22';
  const h = createMockHost([makeSession(supId), makeSession(childId)]);

  const store1 = new MattersStore(dir);
  const matter = store1.createMatter({ title: 'T2.2 Anchor Matter' });
  store1.assignSession(matter.id, {
    sessionId: supId,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  const del = store1.createDelegation({
    matterId: matter.id,
    supervisorSessionId: supId,
    childSessionId: childId,
    goal: 'Cross-restart history anchor verification',
  });
  store1.transitionDelegation(del.id, {
    status: 'reviewing',
    autoRounds: 1,
    pendingCallback: true,
    lastChildActivity: 'idle',
  });

  let sentText = '';
  let capturedRequestId = '';
  h.setSendHandler(async (_s, text, requestId) => {
    sentText = text;
    capturedRequestId = requestId;
    throw new PierError('delivery_unknown', 'connection dropped after write', 502);
  });

  const engine1 = new RecursiveDelegationEngine(store1, h.host, {
    coalesceMs: 10,
    unconfirmedBackoffMs: [60_000],
  });
  await engine1.flushSupervisor(supId);
  engine1.close();
  store1.close();

  assert.equal(h.sent.length, 1);
  assert.ok(sentText.startsWith(`<pier-matter-events requestId="${capturedRequestId}">\n`));
  assert.equal(extractCallbackEnvelopeRequestId(sentText), capturedRequestId);

  // Simulate agy disk transcript: message persisted with turnId but WITHOUT `sourceMessageId`.
  h.setOperation(capturedRequestId, {
    requestId: capturedRequestId,
    sessionId: supId,
    kind: 'message',
    state: 'unknown',
  });
  h.setDetail(
    supId,
    makeDetail(makeSession(supId), {
      messages: [
        {
          id: 'step-144',
          role: 'user',
          turnId: 'agy-disk-turn-144',
          text: sentText,
        },
        {
          id: 'step-145',
          role: 'assistant',
          turnId: 'agy-disk-turn-144',
          text: 'Reviewed and accepted.',
        },
      ],
      turns: [{ id: 'agy-disk-turn-144', status: 'completed' }],
    }),
  );

  // Brand-new store + engine cold restart reconciles via envelope requestId anchor!
  const store2 = new MattersStore(dir);
  const engine2 = new RecursiveDelegationEngine(store2, h.host, {
    coalesceMs: 10,
    unconfirmedBackoffMs: [60_000],
  });
  t.after(() => {
    engine2.close();
    store2.close();
  });

  await engine2.recoverCallbacks();

  const settled = store2.requireDelegation(del.id);
  assert.equal(settled.status, 'completed');
  assert.equal(callback(settled).delivery?.phase, 'delivered');
  assert.equal(callback(settled).delivery?.turnId, 'agy-disk-turn-144');
  assert.equal(h.sent.length, 1, 'must settle with 0 resends');
});

// ============================================================================
// T2.3: Local operation_not_found + readable clean history -> safe single retry
//       with fresh requestId; remote session or unreadable history -> NEVER
//       resends and fails closed to needs-human on window expiry.
// ============================================================================
test('T2.3: local operation_not_found with clean readable history retries once with fresh requestId, while remote or unreadable supervisor never resends', async (t) => {
  // Part A: Local session, operation_not_found, clean readable history -> safe resend with fresh requestId.
  const dirLocal = await mkdtemp(join(tmpdir(), 'pier-t23-local-'));
  t.after(() => rm(dirLocal, { recursive: true, force: true }));

  const localSup = 'codex.local.sup-23';
  const localChild = 'codex.local.child-23';
  const hLocal = createMockHost([makeSession(localSup), makeSession(localChild)]);

  const storeL1 = new MattersStore(dirLocal);
  const matterL = storeL1.createMatter({ title: 'T2.3 Local Recovery' });
  storeL1.assignSession(matterL.id, {
    sessionId: localSup,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  const delL = storeL1.createDelegation({
    matterId: matterL.id,
    supervisorSessionId: localSup,
    childSessionId: localChild,
    goal: 'Recover local pre-claim delivery_unknown',
  });
  storeL1.transitionDelegation(delL.id, {
    status: 'reviewing',
    autoRounds: 1,
    pendingCallback: true,
    lastChildActivity: 'idle',
  });

  hLocal.setSendHandler(async () => {
    throw new PierError('delivery_unknown', 'failed before journal claim', 502);
  });
  const engL1 = new RecursiveDelegationEngine(storeL1, hLocal.host, {
    coalesceMs: 10,
    transientRetryBaseMs: 15,
    unconfirmedBackoffMs: [60_000],
  });
  await engL1.flushSupervisor(localSup);
  const firstReqId = hLocal.sent[0]!.requestId;
  engL1.close();
  storeL1.close();

  // Brand-new engine sees operation_not_found (`undefined`) + clean local supervisor history.
  hLocal.setOperation(firstReqId, undefined);
  hLocal.setDetail(
    localSup,
    makeDetail(makeSession(localSup), {
      messages: [{ id: 'old-u1', role: 'user', text: 'Previous unrelated prompt' }],
    }),
  );
  hLocal.setSendHandler(async (sessionId) => ({
    nativeId: sessionId,
    sessionId,
    turnId: 'fresh-retry-turn',
  }));

  const storeL2 = new MattersStore(dirLocal);
  const engL2 = new RecursiveDelegationEngine(storeL2, hLocal.host, {
    coalesceMs: 10,
    transientRetryBaseMs: 15,
    unconfirmedBackoffMs: [60_000],
  });
  t.after(() => {
    engL2.close();
    storeL2.close();
  });

  await engL2.recoverCallbacks();
  await waitFor(() => callback(storeL2.requireDelegation(delL.id)).delivery?.phase === 'delivered');

  assert.equal(hLocal.sent.length, 2, 'must perform exactly 1 fresh resend after negative proof');
  const secondReqId = hLocal.sent[1]!.requestId;
  assert.notEqual(secondReqId, firstReqId, 'retry must mint a brand-new requestId');
  assert.equal(callback(storeL2.requireDelegation(delL.id)).delivery?.requestId, secondReqId);

  // Part B: Remote supervisor session (`device.<uuid>...`) -> NEVER resends, times out to needs-human.
  const dirRemote = await mkdtemp(join(tmpdir(), 'pier-t23-remote-'));
  t.after(() => rm(dirRemote, { recursive: true, force: true }));

  const remoteSup = `device.${randomUUID()}.codex.local.sup-remote`;
  const remoteChild = 'codex.local.child-remote';
  const hRemote = createMockHost([
    makeSession(remoteSup, { device: { id: 'dev-1', name: 'Remote Mac', online: true } }),
    makeSession(remoteChild),
  ]);
  const storeR = new MattersStore(dirRemote);
  const matterR = storeR.createMatter({ title: 'T2.3 Remote Fail-Closed' });
  storeR.assignSession(matterR.id, {
    sessionId: remoteSup,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  const delR = storeR.createDelegation({
    matterId: matterR.id,
    supervisorSessionId: remoteSup,
    childSessionId: remoteChild,
    goal: 'Never resend to remote session on local operation_not_found',
  });
  storeR.transitionDelegation(delR.id, {
    status: 'reviewing',
    autoRounds: 1,
    pendingCallback: true,
    lastChildActivity: 'idle',
  });
  hRemote.setSendHandler(async () => {
    throw new PierError('delivery_unknown', 'remote tunnel lost', 502);
  });
  const engR = new RecursiveDelegationEngine(storeR, hRemote.host, {
    coalesceMs: 10,
    unconfirmedBackoffMs: [15, 25],
    unconfirmedMaxWindowMs: 60,
  });
  t.after(() => {
    engR.close();
    storeR.close();
  });

  await engR.flushSupervisor(remoteSup);
  hRemote.setOperation(hRemote.sent[0]!.requestId, undefined);
  await waitFor(() => storeR.requireDelegation(delR.id).status === 'needs-human');
  assert.equal(hRemote.sent.length, 1, 'remote supervisor must NEVER be resent on local absence');
  assert.equal(callback(storeR.requireDelegation(delR.id)).delivery?.phase, 'stopped');

  // Part C: Local supervisor whose history read fails -> NEVER resends, times out to needs-human.
  const dirUnreadable = await mkdtemp(join(tmpdir(), 'pier-t23-unreadable-'));
  t.after(() => rm(dirUnreadable, { recursive: true, force: true }));

  const unreadSup = 'codex.local.sup-unreadable';
  const unreadChild = 'codex.local.child-unreadable';
  const hUnread = createMockHost([makeSession(unreadSup), makeSession(unreadChild)]);
  const storeU = new MattersStore(dirUnreadable);
  const matterU = storeU.createMatter({ title: 'T2.3 Unreadable Fail-Closed' });
  storeU.assignSession(matterU.id, {
    sessionId: unreadSup,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  const delU = storeU.createDelegation({
    matterId: matterU.id,
    supervisorSessionId: unreadSup,
    childSessionId: unreadChild,
    goal: 'Never resend when supervisor history is unreadable',
  });
  storeU.transitionDelegation(delU.id, {
    status: 'reviewing',
    autoRounds: 1,
    pendingCallback: true,
    lastChildActivity: 'idle',
  });
  hUnread.setSendHandler(async () => {
    throw new PierError('delivery_unknown', 'write interrupted', 502);
  });
  hUnread.setDetail(
    unreadSup,
    new PierError('runtime_unavailable', 'history temporarily offline', 503),
  );
  const engU = new RecursiveDelegationEngine(storeU, hUnread.host, {
    coalesceMs: 10,
    unconfirmedBackoffMs: [15, 25],
    unconfirmedMaxWindowMs: 60,
  });
  t.after(() => {
    engU.close();
    storeU.close();
  });

  await engU.flushSupervisor(unreadSup);
  hUnread.setOperation(hUnread.sent[0]!.requestId, undefined);
  await waitFor(() => storeU.requireDelegation(delU.id).status === 'needs-human');
  assert.equal(hUnread.sent.length, 1, 'unreadable history must NEVER trigger a resend');
  assert.equal(callback(storeU.requireDelegation(delU.id)).delivery?.phase, 'stopped');
});

// ============================================================================
// T2.4: SendJournal='unknown' and history never contains R -> Fail-Closed past
//       short window -> needs-human + phase='stopped' + C1 parent alert, 0 resends!
// ============================================================================
test('T2.4: SendJournal=unknown without history proof fails closed after observation window with audit reason and alerts parent coordinator without double send', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-t24-fail-closed-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const parentCoord = 'codex.local.parent-coord-24';
  const childSup = 'codex.local.child-sup-24';
  const childWorker = 'codex.local.child-worker-24';
  const h = createMockHost([
    makeSession(parentCoord),
    makeSession(childSup),
    makeSession(childWorker),
  ]);

  const store = new MattersStore(dir);
  const parentMatter = store.createMatter({ title: 'Parent Program' });
  const childMatter = store.createMatter({ title: 'Child Track', parentId: parentMatter.id });
  store.assignSession(parentMatter.id, {
    sessionId: parentCoord,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  store.assignSession(childMatter.id, {
    sessionId: childSup,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  const del = store.createDelegation({
    matterId: childMatter.id,
    supervisorSessionId: childSup,
    childSessionId: childWorker,
    goal: 'Release verification',
  });
  store.transitionDelegation(del.id, {
    status: 'reviewing',
    autoRounds: 1,
    pendingCallback: true,
    lastChildActivity: 'idle',
  });

  let callbackReqId = '';
  h.setSendHandler(async (sessionId, _text, requestId) => {
    if (sessionId === childSup) {
      callbackReqId = requestId;
      throw new PierError('delivery_unknown', 'unknown write outcome', 502);
    }
    return { nativeId: sessionId, sessionId, turnId: `parent-alert-turn` };
  });

  const engine = new RecursiveDelegationEngine(store, h.host, {
    coalesceMs: 10,
    unconfirmedBackoffMs: [15, 25],
    unconfirmedMaxWindowMs: 80,
    parentEscalationDebounceMs: 15,
  });
  t.after(() => {
    engine.close();
    store.close();
  });

  await engine.flushSupervisor(childSup);
  h.setOperation(callbackReqId, {
    requestId: callbackReqId,
    sessionId: childSup,
    kind: 'message',
    state: 'unknown',
  });
  h.setDetail(childSup, makeDetail(makeSession(childSup), { messages: [] }));

  // Immediately after delivery_unknown, delegation must stay in `unconfirmed` (not needs-human).
  assert.equal(store.requireDelegation(del.id).status, 'reviewing');
  assert.equal(callback(store.requireDelegation(del.id)).delivery?.phase, 'unconfirmed');

  // After short 80ms observation window, must fail closed to needs-human + stopped + alert parentCoord!
  await waitFor(
    () =>
      store.requireDelegation(del.id).status === 'needs-human' &&
      h.sent.some((m) => m.sessionId === parentCoord),
  );

  const escalated = store.requireDelegation(del.id);
  assert.equal(escalated.status, 'needs-human');
  assert.equal(escalated.pendingCallback, false);
  assert.equal(callback(escalated).delivery?.phase, 'stopped');
  assert.equal(escalated.escalation?.raisedBy, 'system');
  assert.match(escalated.escalation?.reason ?? '', /SendJournal=unknown/);
  assert.match(escalated.escalation?.reason ?? '', new RegExp(`主控历史未见请求 ${callbackReqId}`));
  assert.match(escalated.escalation?.reason ?? '', /为防双发未自动重发/);

  const childSupSends = h.sent.filter((m) => m.sessionId === childSup);
  assert.equal(childSupSends.length, 1, 'must NEVER resend to child supervisor on unknown timeout');

  const parentAlerts = h.sent.filter((m) => m.sessionId === parentCoord);
  assert.equal(parentAlerts.length, 1);
  assert.match(
    parentAlerts[0]!.text,
    new RegExp(
      `<pier-matter-escalation-alert replyMode="none" matterId="${childMatter.id}" delegationId="${del.id}" escalationRevision="1" raisedBy="system">`,
    ),
  );
  assert.match(parentAlerts[0]!.text, /raisedBy=system/);
});

// ============================================================================
// T2.5: SQLite + PostgreSQL (PGlite) 100% symmetric persistence for unconfirmed
//       callback metadata and atomic CAS `escalation_alerted_revision` dedupe.
// ============================================================================
for (const backend of ['sqlite', 'postgres'] as const) {
  test(`T2.5 [${backend}]: symmetric persistence for callback_json unconfirmed fields and escalation_alerted_revision CAS dedupe across fresh restart`, async (t) => {
    let openStore: () => Promise<MattersStoreLike>;
    if (backend === 'sqlite') {
      const dir = await mkdtemp(join(tmpdir(), 'pier-t25-sqlite-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      openStore = async () => new MattersStore(dir);
    } else {
      const pg = new PGlite();
      t.after(() => pg.close());
      const ctx = createPGliteContext(pg);
      openStore = async () => {
        const s = new PostgresMattersStore(ctx);
        await s.init();
        return s;
      };
    }

    const supId = 'codex.local.sup-25';
    const childId = 'codex.local.child-25';
    const h = createMockHost([makeSession(supId), makeSession(childId)]);

    const store1 = await openStore();
    const matter = await store1.createMatter({ title: `T2.5 ${backend}` });
    await store1.assignSession(matter.id, {
      sessionId: supId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    const del = await store1.createDelegation({
      matterId: matter.id,
      supervisorSessionId: supId,
      childSessionId: childId,
      goal: 'Verify dual-backend unconfirmed + CAS parity',
    });
    await store1.transitionDelegation(del.id, {
      status: 'reviewing',
      autoRounds: 1,
      pendingCallback: true,
      lastChildActivity: 'idle',
    });

    h.setSendHandler(async () => {
      throw new PierError('delivery_unknown', 'ambiguous write', 502);
    });
    const eng1 = new RecursiveDelegationEngine(store1, h.host, {
      coalesceMs: 10,
      unconfirmedBackoffMs: [60_000],
    });
    await eng1.flushSupervisor(supId);
    const reqId = h.sent[0]!.requestId;
    const savedBeforeRestart = callback(await store1.requireDelegation(del.id)).delivery!;
    assert.equal(savedBeforeRestart.phase, 'unconfirmed');
    assert.equal(savedBeforeRestart.unconfirmedCode, 'delivery_unknown');
    assert.equal(savedBeforeRestart.unconfirmedAttempts, 0);
    assert.ok(savedBeforeRestart.unconfirmedSince);
    eng1.close();
    await store1.close();

    // Fresh store instance reloads exact unconfirmed metadata symmetrically on SQLite and PG.
    const store2 = await openStore();
    const reloaded = await store2.requireDelegation(del.id);
    const reloadedDelivery = callback(reloaded).delivery!;
    assert.equal(reloadedDelivery.phase, 'unconfirmed');
    assert.equal(reloadedDelivery.requestId, reqId);
    assert.equal(reloadedDelivery.unconfirmedSince, savedBeforeRestart.unconfirmedSince);
    assert.equal(reloadedDelivery.unconfirmedAttempts, 0);
    assert.equal(reloadedDelivery.unconfirmedCode, 'delivery_unknown');

    // Escalate to system needs-human (revision 1) and verify symmetric CAS deduplication.
    const escalatedRev1 = await store2.transitionDelegation(del.id, {
      expected: reloaded,
      observation: { kind: 'unconfirmed_timeout', reason: 'timeout rev 1' },
    });
    assert.ok(escalatedRev1);
    assert.equal(escalatedRev1.status, 'needs-human');
    assert.equal(escalatedRev1.escalationRevision, 1);
    assert.equal(delegationEscalationAlertedRevision(escalatedRev1), undefined);

    const unalerted1 = await store2.listUnalertedSystemEscalations();
    assert.deepEqual(
      unalerted1.map((d) => d.id),
      [del.id],
    );

    const claim1 = await store2.claimDelegationEscalationAlert(del.id, 1);
    assert.deepEqual(claim1, { claimed: true, previousRevision: null });
    const claim1Dup = await store2.claimDelegationEscalationAlert(del.id, 1);
    assert.deepEqual(claim1Dup, { claimed: false, previousRevision: null });
    assert.equal((await store2.listUnalertedSystemEscalations()).length, 0);
    await store2.close();

    // Third fresh store instance confirms persistence of `escalation_alerted_revision` across restart
    // and allows a new alert once `escalationRevision` advances to 2.
    const store3 = await openStore();
    t.after(() => store3.close());
    const afterRestart = await store3.requireDelegation(del.id);
    assert.equal(delegationEscalationAlertedRevision(afterRestart), 1);
    assert.equal((await store3.listUnalertedSystemEscalations()).length, 0);
    assert.equal((await store3.claimDelegationEscalationAlert(del.id, 1)).claimed, false);

    // Bump to revision 2 -> eligible again, CAS succeeds strictly once.
    const escalatedRev2 = await store3.transitionDelegation(del.id, {
      expected: afterRestart,
      status: 'needs-human',
      escalation: {
        reason: 'second system escalation',
        raisedBy: 'system',
        raisedAt: new Date().toISOString(),
      },
      bumpEscalationRevision: true,
    });
    assert.equal(escalatedRev2?.escalationRevision, 2);
    assert.deepEqual(
      (await store3.listUnalertedSystemEscalations()).map((d) => d.id),
      [del.id],
    );
    const claim2 = await store3.claimDelegationEscalationAlert(del.id, 2);
    assert.deepEqual(claim2, { claimed: true, previousRevision: 1 });
    assert.equal((await store3.claimDelegationEscalationAlert(del.id, 2)).claimed, false);
  });
}

// ============================================================================
// T3.1: Child system & agent (`matter_escalate`) needs-human -> single-hop active
//       parent coordinator alert (`raisedBy=system|agent`), zero resend on restart,
//       failure isolation (no grandparent bubble, no new needs-human), plus strict
//       human/cli & cross-tenant guards.
// ============================================================================
test('T3.1: child system and agent needs-human send single-hop parent alerts once across restarts and isolate failures without grandparent bubbling', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-t31-parent-alert-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const gpCoord = 'codex.local.gp-coord';
  const parentCoord = 'codex.local.parent-coord';
  const childCoord = 'codex.local.child-coord';
  const childWorker1 = 'codex.local.child-worker-1';
  const childWorker2 = 'codex.local.child-worker-2';
  const childWorkerAgent = 'codex.local.child-worker-agent';
  const childWorkerCoordDefault = 'codex.local.child-worker-coord-default';
  const childWorkerHuman = 'codex.local.child-worker-human';
  const otherTenantWorker = 'codex.local.other-tenant-worker';

  const h = createMockHost([
    makeSession(gpCoord),
    makeSession(parentCoord),
    makeSession(childCoord),
    makeSession(childWorker1),
    makeSession(childWorker2),
    makeSession(childWorkerAgent),
    makeSession(childWorkerCoordDefault),
    makeSession(childWorkerHuman),
    makeSession(otherTenantWorker),
  ]);

  const store1 = new MattersStore(dir);
  const gpMatter = store1.createMatter({ title: 'Grandparent', ownerId: 'owner-a' });
  const parentMatter = store1.createMatter({
    title: 'Parent',
    parentId: gpMatter.id,
    ownerId: 'owner-a',
  });
  const childMatter = store1.createMatter({
    title: 'Child',
    parentId: parentMatter.id,
    ownerId: 'owner-a',
  });
  const foreignChildMatter = store1.createMatter({
    title: 'Foreign Tenant Child',
    parentId: parentMatter.id,
    ownerId: 'owner-b',
  });

  store1.assignSession(gpMatter.id, {
    sessionId: gpCoord,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  store1.assignSession(parentMatter.id, {
    sessionId: parentCoord,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  store1.assignSession(childMatter.id, {
    sessionId: childCoord,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  store1.assignSession(foreignChildMatter.id, {
    sessionId: 'codex.local.foreign-sup',
    role: 'coordinator',
    contextMode: 'collaborate',
  });

  const del1 = store1.createDelegation({
    matterId: childMatter.id,
    supervisorSessionId: childCoord,
    childSessionId: childWorker1,
    goal: 'Permanent wake failure in child matter',
  });
  store1.transitionDelegation(del1.id, {
    status: 'reviewing',
    autoRounds: 1,
    pendingCallback: true,
    lastChildActivity: 'idle',
  });

  const delAgent = store1.createDelegation({
    matterId: childMatter.id,
    supervisorSessionId: childCoord,
    childSessionId: childWorkerAgent,
    goal: 'Agent explicit matter_escalate (raisedBy=agent)',
  });

  const delCoordDefault = store1.createDelegation({
    matterId: childMatter.id,
    supervisorSessionId: childCoord,
    childSessionId: childWorkerCoordDefault,
    goal: 'Child coordinator default matter_escalate (raisedBy omitted -> coordinator)',
  });

  const delHuman = store1.createDelegation({
    matterId: childMatter.id,
    supervisorSessionId: childCoord,
    childSessionId: childWorkerHuman,
    goal: 'Explicit human/CLI escalation must not alert parentCoord',
  });

  const delForeign = store1.createDelegation({
    matterId: foreignChildMatter.id,
    supervisorSessionId: 'codex.local.foreign-sup',
    childSessionId: otherTenantWorker,
    goal: 'Cross-tenant system escalation must not leak to owner-a parent',
  });

  let failParentSend = false;
  h.setSendHandler(async (sessionId) => {
    if (sessionId === childCoord) {
      throw new PierError('session_not_found', 'child supervisor gone', 404);
    }
    if (sessionId === parentCoord && failParentSend) {
      throw new PierError('session_not_found', 'parent coordinator gone', 404);
    }
    return { nativeId: sessionId, sessionId, turnId: `turn-${h.sent.length}` };
  });

  const engine1 = new RecursiveDelegationEngine(store1, h.host, {
    coalesceMs: 10,
    parentEscalationDebounceMs: 20,
  });

  // 1. Trigger permanent failure -> system needs-human on del1 -> parentCoord receives 1 alert (`raisedBy=system`).
  await engine1.flushSupervisor(childCoord);
  await waitFor(() => h.sent.some((m) => m.sessionId === parentCoord));

  const alertsAfterSystem = h.sent.filter((m) => m.sessionId === parentCoord);
  assert.equal(alertsAfterSystem.length, 1);
  assert.match(
    alertsAfterSystem[0]!.text,
    /<pier-matter-escalation-alert replyMode="none"[^>]*raisedBy="system"/,
  );
  assert.match(alertsAfterSystem[0]!.text, /raisedBy=system/);
  assert.ok(alertsAfterSystem[0]!.text.includes(del1.id));
  assert.equal(
    h.sent.filter((m) => m.sessionId === gpCoord).length,
    0,
    'grandparent must never be alerted',
  );

  // 2. Child agent escalation (`raisedBy: 'agent'`) AND default `matter_escalate` (`raisedBy` omitted -> 'coordinator')
  //    MUST single-hop alert active parentCoord with `raisedBy=agent` (never bypassed to black hole).
  await engine1.escalate(delAgent.id, {
    reason: 'Child agent needs parent coordinator tradeoff decision',
    raisedBy: 'agent',
    toHuman: true,
  });
  await waitFor(() => h.sent.filter((m) => m.sessionId === parentCoord).length === 2);
  const agentAlert = h.sent.filter((m) => m.sessionId === parentCoord)[1]!;
  assert.match(
    agentAlert.text,
    /<pier-matter-escalation-alert replyMode="none"[^>]*raisedBy="agent"/,
  );
  assert.match(agentAlert.text, /raisedBy=agent/);
  assert.ok(agentAlert.text.includes(delAgent.id));
  assert.equal(
    h.sent.filter((m) => m.sessionId === gpCoord).length,
    0,
    'agent escalation must remain strictly 1-hop (never bubble to grandparent)',
  );

  await engine1.escalate(delCoordDefault.id, {
    reason: 'Child coordinator called matter_escalate without explicit raisedBy',
    toHuman: true,
  });
  await waitFor(() => h.sent.filter((m) => m.sessionId === parentCoord).length === 3);
  const coordDefaultAlert = h.sent.filter((m) => m.sessionId === parentCoord)[2]!;
  assert.match(coordDefaultAlert.text, /raisedBy=agent/);
  assert.ok(coordDefaultAlert.text.includes(delCoordDefault.id));

  // 3. Explicit human/CLI escalation (`raisedBy: 'human'`) and cross-tenant escalation must NOT trigger alerts.
  await engine1.escalate(delHuman.id, {
    reason: 'Human operator manually flagged delegation',
    raisedBy: 'human',
    toHuman: true,
  });
  await engine1.escalate(delForeign.id, {
    reason: 'Foreign tenant system error',
    raisedBy: 'system',
    toHuman: true,
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(
    h.sent.filter((m) => m.sessionId === parentCoord).length,
    3,
    'human/cli and cross-tenant escalations must never alert parentCoord',
  );

  // 4. Cold restart must NOT duplicate alerts for del1/delAgent/delCoordDefault (persisted CAS revision === 1).
  engine1.close();
  store1.close();

  const store2 = new MattersStore(dir);
  const engine2 = new RecursiveDelegationEngine(store2, h.host, {
    coalesceMs: 10,
    parentEscalationDebounceMs: 20,
  });
  t.after(() => {
    engine2.close();
    store2.close();
  });

  await engine2.recoverCallbacks();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(
    h.sent.filter((m) => m.sessionId === parentCoord).length,
    3,
    'restarted engine must never resend already-alerted escalationRevision for system or agent escalations',
  );

  // 5. Failure isolation: parentCoord send fails -> logs warn, NEVER bubbles to grandparent, NEVER creates new needs-human.
  failParentSend = true;
  const del2 = store2.createDelegation({
    matterId: childMatter.id,
    supervisorSessionId: childCoord,
    childSessionId: childWorker2,
    goal: 'Second escalation with failing parent send',
  });
  const countNeedsHumanBefore = store2.listDelegations({ statuses: ['needs-human'] }).length;
  await engine2.escalate(del2.id, {
    reason: 'Agent escalate failed to reach parentCoord',
    raisedBy: 'agent',
    toHuman: true,
  });
  await waitFor(() =>
    h.logs.some(
      (entry) =>
        entry.msg === 'pier.matters.parent_escalation_alert_failed' &&
        Array.isArray(entry.fields?.delegationIds) &&
        entry.fields.delegationIds.includes(del2.id),
    ),
  );
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(
    h.sent.filter((m) => m.sessionId === gpCoord).length,
    0,
    'failed parent alert must NEVER bubble to grandparent coordinator',
  );
  assert.equal(
    store2.listDelegations({ statuses: ['needs-human'] }).length,
    countNeedsHumanBefore + 1,
    'failed parent alert must NEVER create any additional needs-human delegation',
  );
});

// ============================================================================
// T3.2: Parent coordinator busy deferral + TOCTOU cancel on resolution before
//       idle (0 noise) + 16-item hard batch cap.
// ============================================================================
test('T3.2: busy parent defers & batches escalations (max 16/msg) and cancels via TOCTOU if resolved before parent turns idle', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-t32-batch-toctou-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const parentCoord = 'codex.local.parent-busy';
  const childCoord = 'codex.local.child-sup-32';
  const sessions: Session[] = [
    makeSession(parentCoord, { activity: { state: 'running' } }),
    makeSession(childCoord),
  ];
  const h = createMockHost(sessions);

  const store = new MattersStore(dir);
  const parentMatter = store.createMatter({ title: 'Parent Busy Matter' });
  const childMatter = store.createMatter({
    title: 'Child Batch Matter',
    parentId: parentMatter.id,
  });
  store.assignSession(parentMatter.id, {
    sessionId: parentCoord,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  store.assignSession(childMatter.id, {
    sessionId: childCoord,
    role: 'coordinator',
    contextMode: 'collaborate',
  });

  const engine = new RecursiveDelegationEngine(store, h.host, {
    coalesceMs: 10,
    parentEscalationDebounceMs: 20,
  });
  t.after(() => {
    engine.close();
    store.close();
  });

  // Mark parentCoord as running via live event.
  let cursor = 0;
  const emitActivity = async (sessionId: string, state: Activity['state']) => {
    const evt: PierEvent = {
      type: state === 'idle' ? 'turn.completed' : 'turn.started',
      cursor: ++cursor,
      agent: 'codex',
      source: 'native',
      observedAt: new Date().toISOString(),
      sessionId,
      activity: { state },
    };
    await engine.handleEvent(evt);
  };
  await emitActivity(parentCoord, 'running');

  // Create 2 escalations: one will be resolved before parent turns idle (TOCTOU cancel).
  const delResolved = store.createDelegation({
    matterId: childMatter.id,
    supervisorSessionId: childCoord,
    childSessionId: 'worker-resolved',
    goal: 'Resolved before parent turns idle',
  });
  const delOpen = store.createDelegation({
    matterId: childMatter.id,
    supervisorSessionId: childCoord,
    childSessionId: 'worker-open',
    goal: 'Still needs-human when parent turns idle',
  });

  await engine.escalate(delResolved.id, {
    reason: 'Transient system halt (will be resolved)',
    raisedBy: 'system',
    toHuman: true,
  });
  await engine.escalate(delOpen.id, {
    reason: 'Persistent system halt',
    raisedBy: 'system',
    toHuman: true,
  });

  await waitFor(() => engine.parentEscalationDeferredCount() === 2);
  assert.equal(
    h.sent.filter((m) => m.sessionId === parentCoord).length,
    0,
    'busy parent coordinator must not be interrupted',
  );

  // Human resolves/closes `delResolved` BEFORE parentCoord becomes idle -> TOCTOU must drop it!
  store.updateDelegation(delResolved.id, { status: 'completed', escalation: null });

  // Now parentCoord transitions to idle -> receives ONLY `delOpen` (0 noise for `delResolved`)!
  h.setSessions([
    makeSession(parentCoord, { activity: { state: 'idle' } }),
    makeSession(childCoord),
  ]);
  await emitActivity(parentCoord, 'idle');

  await waitFor(() => h.sent.filter((m) => m.sessionId === parentCoord).length === 1);
  const firstAlert = h.sent.find((m) => m.sessionId === parentCoord)!;
  assert.ok(firstAlert.text.includes(delOpen.id), 'open escalation must be delivered');
  assert.ok(
    !firstAlert.text.includes(delResolved.id),
    'resolved escalation must be dropped by pre-send TOCTOU re-check',
  );

  // Verify hard batch cap of 16 delegation summaries per message!
  h.setSessions([
    makeSession(parentCoord, { activity: { state: 'running' } }),
    makeSession(childCoord),
  ]);
  await emitActivity(parentCoord, 'running');

  const batchIds: string[] = [];
  for (let i = 0; i < 18; i++) {
    const d = store.createDelegation({
      matterId: childMatter.id,
      supervisorSessionId: childCoord,
      childSessionId: `worker-cap-${i}`,
      goal: `Batch item ${i}`,
    });
    batchIds.push(d.id);
    await engine.escalate(d.id, {
      reason: `System block #${i}`,
      raisedBy: 'system',
      toHuman: true,
    });
  }
  await waitFor(() => engine.parentEscalationDeferredCount() === 18);

  h.setSessions([
    makeSession(parentCoord, { activity: { state: 'idle' } }),
    makeSession(childCoord),
  ]);
  await emitActivity(parentCoord, 'idle');

  await waitFor(() => h.sent.filter((m) => m.sessionId === parentCoord).length === 2);
  const cappedAlert = h.sent.filter((m) => m.sessionId === parentCoord)[1]!;
  const itemLines = cappedAlert.text
    .split('\n')
    .filter((line) => line.startsWith('- delegationId='));
  assert.equal(itemLines.length, 16, 'single parent alert must aggregate at most 16 delegations');
  assert.match(cappedAlert.text, /count="16"/);
  assert.equal(
    engine.parentEscalationDeferredCount(),
    2,
    'overflow 2 items remain queued for next idle',
  );
});
