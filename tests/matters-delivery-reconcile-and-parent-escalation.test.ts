import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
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
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createSystemCallbackSender } from '../apps/daemon/src/server/system-callback-send.ts';
import { ShutdownPhases } from '../apps/daemon/src/shutdown-phases.ts';
import { PostgresJournalStorage } from '../apps/daemon/src/storage/postgres-journal.ts';
import {
  POSTGRES_MIGRATIONS,
  postgresTables,
  runPostgresMigrations,
} from '../apps/daemon/src/storage/postgres-schema.ts';
import type { PgRunner } from '../apps/daemon/src/storage/postgres.ts';
import { asEventStorage, asJournalStorage } from '../apps/daemon/src/storage/sqlite.ts';
import type { JournalStorage, SqlExecutor } from '../apps/daemon/src/storage/types.ts';
import { createMatterAttentionProvider } from '../plugins/matters/src/attention-provider.ts';
import {
  callback,
  delegationEscalationAlertedRevision,
  delegationEscalationAlertRequestId,
  delegationEscalationAlertState,
} from '../plugins/matters/src/callback-state.ts';
import { RecursiveDelegationEngine } from '../plugins/matters/src/engine.ts';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';
import {
  extractCallbackEnvelopeRequestId,
  formatMatterCallbackEnvelope,
  parseMatterCallbackEnvelope,
} from '../plugins/matters/src/model.ts';
import {
  MAX_DEFERRED_ENTRIES,
  MAX_PENDING_ENTRIES,
  ParentEscalationNotifier,
} from '../plugins/matters/src/parent-escalation-notifier.ts';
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
  emittedEventRecords: Array<{
    type: string;
    resourceId?: string;
    sessionId?: string;
    ownerId?: string;
    payload?: Record<string, unknown>;
  }>;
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
  const emittedEventRecords: Array<{
    type: string;
    resourceId?: string;
    sessionId?: string;
    ownerId?: string;
    payload?: Record<string, unknown>;
  }> = [];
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
      emittedEventRecords.push({
        type: event.type,
        resourceId: event.resourceId,
        sessionId: event.sessionId,
        ownerId: event.ownerId,
        payload: event.payload,
      });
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
    emittedEventRecords,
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
  const matter = seedStore.createMatter({ title: 'Platform Prod Release' });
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
// T2.3: Local operation_not_found + readable clean history + exact persisted
//       payload snapshot -> safe single idempotent replay with SAME requestId;
//       missing payload snapshot, remote session, or unreadable history -> NEVER
//       resends and fails closed to needs-human on window expiry.
// ============================================================================
test('T2.3: local operation_not_found with clean readable history replays exact original requestId and payload, while missing snapshot, remote, or unreadable supervisor fails closed', async (t) => {
  // Part A: Local session, operation_not_found, clean readable history -> safe idempotent replay with SAME requestId.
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
  const firstText = hLocal.sent[0]!.text;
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
  // Even if child reply changes before replay, replay MUST send the exact original snapshot text!
  hLocal.setDetail(
    localChild,
    makeDetail(makeSession(localChild), {
      messages: [
        { id: 'child-reply-changed', role: 'assistant', text: 'Changed summary after restart' },
      ],
    }),
  );
  hLocal.setSendHandler(async (sessionId) => ({
    nativeId: sessionId,
    sessionId,
    turnId: 'idempotent-replay-turn',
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

  assert.equal(
    hLocal.sent.length,
    2,
    'must perform exactly 1 idempotent replay after negative proof',
  );
  const secondReqId = hLocal.sent[1]!.requestId;
  assert.equal(
    secondReqId,
    firstReqId,
    'operation_not_found replay MUST reuse the exact original requestId for SendJournal deduplication',
  );
  assert.equal(
    hLocal.sent[1]!.text,
    firstText,
    'operation_not_found replay MUST preserve byte-identical payload text to avoid 409 request_conflict',
  );
  assert.equal(callback(storeL2.requireDelegation(delL.id)).delivery?.requestId, firstReqId);
  assert.equal(
    callback(storeL2.requireDelegation(delL.id)).delivery?.pendingPayloadText,
    undefined,
    'delivered callback must clear pendingPayloadText snapshot',
  );

  // Part A2: Missing payload snapshot -> MUST fail closed (never mint a fresh UUID to risk double-send).
  const dirNoSnap = await mkdtemp(join(tmpdir(), 'pier-t23-nosnap-'));
  t.after(() => rm(dirNoSnap, { recursive: true, force: true }));
  const noSnapSup = 'codex.local.sup-nosnap';
  const noSnapChild = 'codex.local.child-nosnap';
  const hNoSnap = createMockHost([makeSession(noSnapSup), makeSession(noSnapChild)]);
  const storeNS = new MattersStore(dirNoSnap);
  const matterNS = storeNS.createMatter({ title: 'T2.3 No Snapshot Fail-Closed' });
  storeNS.assignSession(matterNS.id, {
    sessionId: noSnapSup,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  const delNS = storeNS.createDelegation({
    matterId: matterNS.id,
    supervisorSessionId: noSnapSup,
    childSessionId: noSnapChild,
    goal: 'Fail closed when payload snapshot is missing',
  });
  storeNS.transitionDelegation(delNS.id, {
    status: 'reviewing',
    autoRounds: 1,
    pendingCallback: true,
    lastChildActivity: 'idle',
  });
  const legacyReqId = randomUUID();
  storeNS.claimCallbacks({
    supervisor: noSnapSup,
    requestId: legacyReqId,
    candidates: [{ delegation: storeNS.requireDelegation(delNS.id) }],
  });
  hNoSnap.setOperation(legacyReqId, undefined);
  hNoSnap.setDetail(noSnapSup, makeDetail(makeSession(noSnapSup), { messages: [] }));
  const engNS = new RecursiveDelegationEngine(storeNS, hNoSnap.host, {
    coalesceMs: 10,
    unconfirmedBackoffMs: [15, 25],
    unconfirmedMaxWindowMs: 60,
  });
  t.after(() => {
    engNS.close();
    storeNS.close();
  });
  await engNS.recoverCallbacks();
  await waitFor(() => storeNS.requireDelegation(delNS.id).status === 'needs-human');
  assert.equal(
    hNoSnap.sent.length,
    0,
    'missing payload snapshot must fail closed without minting a new requestId',
  );
  assert.equal(callback(storeNS.requireDelegation(delNS.id)).delivery?.phase, 'stopped');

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

async function createDualBackendStoreFactory(
  t: TestContext,
  backend: 'sqlite' | 'postgres',
  prefix: string,
): Promise<() => Promise<MattersStoreLike>> {
  if (backend === 'sqlite') {
    const dir = await mkdtemp(join(tmpdir(), `${prefix}-sqlite-`));
    t.after(() => rm(dir, { recursive: true, force: true }));
    return async () => new MattersStore(dir);
  }
  const pg = new PGlite();
  t.after(() => pg.close());
  const ctx = createPGliteContext(pg);
  return async () => {
    const store = new PostgresMattersStore(ctx);
    await store.init();
    return store;
  };
}

async function createDualBackendJournalPair(
  t: TestContext,
  backend: 'sqlite' | 'postgres',
  dir: string,
): Promise<{
  openStore: () => Promise<MattersStoreLike>;
  openJournal: () => Promise<JournalStorage>;
}> {
  if (backend === 'sqlite') {
    return {
      openStore: async () => new MattersStore(dir),
      openJournal: async () => asJournalStorage(new SendJournal(dir)),
    };
  }
  const pg = new PGlite();
  t.after(() => pg.close());
  const schema = 'pier';
  const makeExec = (runner: Pick<PGlite, 'query'>): SqlExecutor => ({
    query: (sql, params) => runner.query(sql, params as never[] | undefined),
  });
  const pgRunner: PgRunner = {
    query: (sql, params) => pg.query(sql, params as never[] | undefined),
    transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
      return pg.transaction((tx) => fn(makeExec(tx)));
    },
    async withAdvisoryLock<T>(_key: string, fn: () => Promise<T>) {
      return { acquired: true as const, value: await fn() };
    },
    async ping() {
      await pg.query('SELECT 1');
      return true;
    },
    async close() {
      // Closed by outer t.after(pg.close()).
    },
  };
  await runPostgresMigrations(pgRunner.transaction.bind(pgRunner), schema, POSTGRES_MIGRATIONS);
  const tables = postgresTables(schema);
  const pluginDb = createPGliteContext(pg);
  return {
    openStore: async () => {
      const store = new PostgresMattersStore(pluginDb);
      await store.init();
      return store;
    },
    openJournal: async () => {
      const journal = new PostgresJournalStorage(pgRunner, tables, dir);
      await journal.init();
      return journal;
    },
  };
}

// ============================================================================
// CR-01 [SQLite + PGlite]: Authoritative single-hop parentAlertHandled fact
//       on `delegation.escalated` and `/api/attention` eliminates 3-tier
//       ancestor black hole (A active lead -> B no active lead -> C needs-human).
// ============================================================================
for (const backend of ['sqlite', 'postgres'] as const) {
  test(`CR-01 [${backend}]: 3-tier A(active lead)->B(no lead)->C(needs-human) exposes parentAlertHandled=false on event & /api/attention, flipping to true with B coordinates when B has an active lead`, async (t) => {
    const openStore = await createDualBackendStoreFactory(t, backend, 'pier-cr01');
    const store = await openStore();
    t.after(() => store.close());

    const leadA = `codex.local.lead-a-${backend}`;
    const leadB = `codex.local.lead-b-${backend}`;
    const supC = `codex.local.sup-c-${backend}`;
    const workerC1 = `codex.local.worker-c1-${backend}`;
    const workerC2 = `codex.local.worker-c2-${backend}`;
    const workerCHuman = `codex.local.worker-ch-${backend}`;
    const h = createMockHost([
      makeSession(leadA),
      makeSession(leadB),
      makeSession(supC),
      makeSession(workerC1),
      makeSession(workerC2),
      makeSession(workerCHuman),
    ]);
    const engine = new RecursiveDelegationEngine(store, h.host, {
      coalesceMs: 10,
      parentEscalationDebounceMs: 15,
    });
    t.after(() => engine.close());

    const matterA = await store.createMatter({ title: 'Grandparent A', ownerId: 'owner-1' });
    const matterB = await store.createMatter({
      title: 'Middle Parent B',
      parentId: matterA.id,
      ownerId: 'owner-1',
    });
    const matterC = await store.createMatter({
      title: 'Child C',
      parentId: matterB.id,
      ownerId: 'owner-1',
    });

    // A has an active coordinator; direct parent B intentionally has NO active coordinator.
    await store.assignSession(matterA.id, {
      sessionId: leadA,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await store.assignSession(matterC.id, {
      sessionId: supC,
      role: 'coordinator',
      contextMode: 'collaborate',
    });

    const delNoLeadB = await store.createDelegation({
      matterId: matterC.id,
      supervisorSessionId: supC,
      childSessionId: workerC1,
      goal: 'Escalation while middle parent B lacks active coordinator',
    });
    await engine.escalate(delNoLeadB.id, {
      reason: 'Need decision while B has no lead',
      raisedBy: 'agent',
      toHuman: true,
    });

    const eventNoLeadB = h.emittedEventRecords.find(
      (e) => e.type === 'delegation.escalated' && e.resourceId === delNoLeadB.id,
    );
    assert.ok(eventNoLeadB, 'delegation.escalated must be emitted');
    assert.equal(eventNoLeadB.payload?.parentAlertHandled, false);
    assert.equal(eventNoLeadB.payload?.parentAlertMatterId, undefined);
    assert.equal(eventNoLeadB.payload?.parentAlertSessionId, undefined);

    const attentionProvider = createMatterAttentionProvider(
      {
        async authorizeResource() {
          return true;
        },
      },
      store,
    );
    const itemsBeforeLeadB = await attentionProvider({});
    const attBefore = itemsBeforeLeadB.find((item) => item.resourceId === delNoLeadB.id);
    assert.ok(attBefore, 'needs-human delegation must surface in /api/attention');
    assert.equal(attBefore.metadata?.parentAlertHandled, false);
    assert.equal(attBefore.metadata?.parentAlertMatterId, undefined);
    assert.equal(attBefore.metadata?.parentAlertSessionId, undefined);

    // Wait past parent alert debounce and verify grandparent leadA NEVER receives a bubble alert.
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(
      h.sent.filter((m) => m.sessionId === leadA).length,
      0,
      'strict single-hop invariant: grandparent A must never receive alert',
    );

    // Now assign an active non-handed-over coordinator `leadB` to direct parent B!
    await store.assignSession(matterB.id, {
      sessionId: leadB,
      role: 'coordinator',
      contextMode: 'collaborate',
    });

    const delWithLeadB = await store.createDelegation({
      matterId: matterC.id,
      supervisorSessionId: supC,
      childSessionId: workerC2,
      goal: 'Escalation while direct parent B has active coordinator',
    });
    await engine.escalate(delWithLeadB.id, {
      reason: 'Need direct parent B coordination',
      raisedBy: 'system',
      toHuman: true,
    });

    const eventWithLeadB = h.emittedEventRecords.find(
      (e) => e.type === 'delegation.escalated' && e.resourceId === delWithLeadB.id,
    );
    assert.ok(eventWithLeadB);
    assert.equal(eventWithLeadB.payload?.parentAlertHandled, true);
    assert.equal(eventWithLeadB.payload?.parentAlertMatterId, matterB.id);
    assert.equal(eventWithLeadB.payload?.parentAlertSessionId, leadB);

    // Wait until parent alert is actually delivered to leadB, then confirm `/api/attention`
    // STILL reports `parentAlertHandled: true` (startup catch-up must not flip to false!).
    await waitFor(
      async () =>
        delegationEscalationAlertState(await store.requireDelegation(delWithLeadB.id)) ===
        'delivered',
    );
    assert.equal(h.sent.filter((m) => m.sessionId === leadB).length, 1);

    const itemsAfterDelivery = await attentionProvider({});
    const attWithLeadB = itemsAfterDelivery.find((item) => item.resourceId === delWithLeadB.id);
    assert.ok(attWithLeadB);
    assert.equal(attWithLeadB.metadata?.parentAlertHandled, true);
    assert.equal(attWithLeadB.metadata?.parentAlertMatterId, matterB.id);
    assert.equal(attWithLeadB.metadata?.parentAlertSessionId, leadB);

    // Guard check: explicit human escalation must STILL expose `parentAlertHandled: false`.
    const delHuman = await store.createDelegation({
      matterId: matterC.id,
      supervisorSessionId: supC,
      childSessionId: workerCHuman,
      goal: 'Explicit human escalation',
    });
    await engine.escalate(delHuman.id, {
      reason: 'Flagged by human operator',
      raisedBy: 'human',
      toHuman: true,
    });
    const eventHuman = h.emittedEventRecords.find(
      (e) => e.type === 'delegation.escalated' && e.resourceId === delHuman.id,
    );
    assert.equal(eventHuman?.payload?.parentAlertHandled, false);
    const attHuman = (await attentionProvider({})).find((item) => item.resourceId === delHuman.id);
    assert.equal(attHuman?.metadata?.parentAlertHandled, false);
  });
}

// ============================================================================
// CR-02 [SQLite + PGlite]:
//   (a) Pre-write `503 runtime_unavailable` releases claim so a fresh instance
//       recovers and delivers exactly once (while `delivery_unknown` stays
//       `claimed` and never auto-resends).
//   (b) Crash after CAS writes `claimed` before send completes: fresh instance
//       reconciles against SendJournal (`operation_not_found` replays with same
//       alertReqId once; `completed` marks `delivered` with 0 resends; `unknown`
//       stays `claimed` with 0 resends; transient `failed` releases & sends once).
// ============================================================================
for (const backend of ['sqlite', 'postgres'] as const) {
  test(`CR-02 [${backend}]: runtime_unavailable rolls back claim for fresh recovery, delivery_unknown stays fail-closed, and post-CAS crash reconciles via SendJournal`, async (t) => {
    const openStore = await createDualBackendStoreFactory(t, backend, 'pier-cr02');

    const parentCoord = `agy.local.parent-${backend}`;
    const childSup = `codex.local.child-sup-${backend}`;
    const h = createMockHost([makeSession(parentCoord), makeSession(childSup)]);

    // --- Part (a): 503 runtime_unavailable releases CAS claim -> fresh instance sends once ---
    const store1 = await openStore();
    const parentMatter = await store1.createMatter({ title: `CR-02 Parent ${backend}` });
    const childMatter = await store1.createMatter({
      title: `CR-02 Child ${backend}`,
      parentId: parentMatter.id,
    });
    await store1.assignSession(parentMatter.id, {
      sessionId: parentCoord,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await store1.assignSession(childMatter.id, {
      sessionId: childSup,
      role: 'coordinator',
      contextMode: 'collaborate',
    });

    const delRuntimeUnavail = await store1.createDelegation({
      matterId: childMatter.id,
      supervisorSessionId: childSup,
      childSessionId: `worker-unavail-${backend}`,
      goal: 'Recover after Agy 503 runtime_unavailable',
    });
    const delUnknown = await store1.createDelegation({
      matterId: childMatter.id,
      supervisorSessionId: childSup,
      childSessionId: `worker-unknown-${backend}`,
      goal: 'Never auto-resend on delivery_unknown',
    });

    h.setSendHandler(async (_sessionId, text) => {
      if (text.includes(delRuntimeUnavail.id)) {
        throw new PierError('runtime_unavailable', 'agy disconnected before write', 503);
      }
      throw new PierError('delivery_unknown', 'connection dropped mid-write', 502);
    });

    const engine1 = new RecursiveDelegationEngine(store1, h.host, {
      coalesceMs: 10,
      parentEscalationDebounceMs: 15,
      parentEscalationRetryBackoffMs: [60_000],
    });
    await engine1.escalate(delRuntimeUnavail.id, {
      reason: 'Blocked while Agy disconnected',
      raisedBy: 'system',
      toHuman: true,
    });
    await waitFor(() =>
      h.logs.some(
        (entry) =>
          entry.msg === 'pier.matters.parent_escalation_alert_failed' &&
          entry.fields?.code === 'runtime_unavailable',
      ),
    );
    // Claim MUST be rolled back immediately on 503 runtime_unavailable!
    const after503 = await store1.requireDelegation(delRuntimeUnavail.id);
    assert.equal(delegationEscalationAlertedRevision(after503), undefined);
    assert.equal(delegationEscalationAlertState(after503), undefined);
    assert.equal(delegationEscalationAlertRequestId(after503), undefined);
    assert.deepEqual(
      (await store1.listUnalertedSystemEscalations()).map((d) => d.id),
      [delRuntimeUnavail.id],
    );

    // Control check: `delivery_unknown` MUST keep `claimed` and NEVER roll back!
    await engine1.escalate(delUnknown.id, {
      reason: 'Ambiguous write outcome',
      raisedBy: 'system',
      toHuman: true,
    });
    await waitFor(() =>
      h.logs.some(
        (entry) =>
          entry.msg === 'pier.matters.parent_escalation_alert_failed' &&
          entry.fields?.code === 'delivery_unknown',
      ),
    );
    const afterUnknown = await store1.requireDelegation(delUnknown.id);
    const unknownAlertReqId = delegationEscalationAlertRequestId(afterUnknown);
    assert.equal(delegationEscalationAlertedRevision(afterUnknown), 1);
    assert.equal(delegationEscalationAlertState(afterUnknown), 'claimed');
    assert.ok(unknownAlertReqId, 'claimed alert must persist its deterministic alertReqId');
    h.setOperation(unknownAlertReqId, {
      requestId: unknownAlertReqId,
      sessionId: parentCoord,
      kind: 'message',
      state: 'unknown',
    });

    engine1.close();
    await store1.close();

    // Fresh instance #2 recovers `delRuntimeUnavail` and delivers it EXACTLY ONCE while keeping
    // `delUnknown` (`SendJournal=unknown`) strictly untouched (0 resends).
    const successfulSends: Array<{ requestId: string; text: string }> = [];
    h.setSendHandler(async (sessionId, text, requestId) => {
      successfulSends.push({ requestId, text });
      return { nativeId: sessionId, sessionId, turnId: `ok-${successfulSends.length}` };
    });

    const store2 = await openStore();
    const engine2 = new RecursiveDelegationEngine(store2, h.host, {
      coalesceMs: 10,
      parentEscalationDebounceMs: 15,
    });
    await engine2.recoverCallbacks();
    await waitFor(
      async () =>
        delegationEscalationAlertState(await store2.requireDelegation(delRuntimeUnavail.id)) ===
        'delivered',
    );
    await new Promise((resolve) => setTimeout(resolve, 60));

    assert.equal(
      successfulSends.filter((s) => s.text.includes(delRuntimeUnavail.id)).length,
      1,
      'fresh instance must deliver recovered runtime_unavailable alert strictly once',
    );
    assert.equal(
      successfulSends.filter((s) => s.text.includes(delUnknown.id)).length,
      0,
      'delivery_unknown alert with SendJournal=unknown must NEVER be resent',
    );
    assert.equal(
      delegationEscalationAlertState(await store2.requireDelegation(delUnknown.id)),
      'claimed',
    );

    // --- Part (b): Process crash right after CAS writes `claimed` (before send settles) ---
    const delCrashNotFound = await store2.createDelegation({
      matterId: childMatter.id,
      supervisorSessionId: childSup,
      childSessionId: `worker-crash-nf-${backend}`,
      goal: 'Crash after CAS claimed before SendJournal registration',
    });
    const delCrashCompleted = await store2.createDelegation({
      matterId: childMatter.id,
      supervisorSessionId: childSup,
      childSessionId: `worker-crash-done-${backend}`,
      goal: 'Crash after SendJournal completed before markDelivered',
    });
    const delCrashFailedTransient = await store2.createDelegation({
      matterId: childMatter.id,
      supervisorSessionId: childSup,
      childSessionId: `worker-crash-fail-${backend}`,
      goal: 'Crash after SendJournal failed(runtime_unavailable)',
    });
    for (const d of [delCrashNotFound, delCrashCompleted, delCrashFailedTransient]) {
      await store2.transitionDelegation(d.id, {
        status: 'needs-human',
        escalation: {
          reason: `Crash recovery test for ${d.id}`,
          raisedBy: 'system',
          raisedAt: new Date().toISOString(),
        },
        bumpEscalationRevision: true,
      });
    }

    const reqCrashNotFound = randomUUID();
    const reqCrashCompleted = randomUUID();
    const reqCrashFailedTransient = randomUUID();
    assert.equal(
      (await store2.claimDelegationEscalationAlert(delCrashNotFound.id, 1, reqCrashNotFound))
        .claimed,
      true,
    );
    assert.equal(
      (await store2.claimDelegationEscalationAlert(delCrashCompleted.id, 1, reqCrashCompleted))
        .claimed,
      true,
    );
    assert.equal(
      (
        await store2.claimDelegationEscalationAlert(
          delCrashFailedTransient.id,
          1,
          reqCrashFailedTransient,
        )
      ).claimed,
      true,
    );
    engine2.close();
    await store2.close();

    // Configure SendJournal observations for the brand-new post-crash instance #3.
    h.setOperation(reqCrashNotFound, undefined);
    h.setOperation(reqCrashCompleted, {
      requestId: reqCrashCompleted,
      sessionId: parentCoord,
      kind: 'message',
      state: 'completed',
      receipt: { nativeId: parentCoord, sessionId: parentCoord, turnId: 'already-sent' },
    });
    h.setOperation(reqCrashFailedTransient, {
      requestId: reqCrashFailedTransient,
      sessionId: parentCoord,
      kind: 'message',
      state: 'failed',
      error: { code: 'runtime_unavailable', message: 'offline', status: 503 },
    });

    const sendsBeforeCrashRecovery = successfulSends.length;
    const store3 = await openStore();
    const engine3 = new RecursiveDelegationEngine(store3, h.host, {
      coalesceMs: 10,
      parentEscalationDebounceMs: 15,
    });
    t.after(async () => {
      engine3.close();
      await store3.close();
    });

    await engine3.recoverCallbacks();
    await waitFor(async () => {
      const s1 = delegationEscalationAlertState(
        await store3.requireDelegation(delCrashNotFound.id),
      );
      const s2 = delegationEscalationAlertState(
        await store3.requireDelegation(delCrashCompleted.id),
      );
      const s3 = delegationEscalationAlertState(
        await store3.requireDelegation(delCrashFailedTransient.id),
      );
      return s1 === 'delivered' && s2 === 'delivered' && s3 === 'delivered';
    });
    await new Promise((resolve) => setTimeout(resolve, 60));

    const recoverySends = successfulSends.slice(sendsBeforeCrashRecovery);
    const nfSends = recoverySends.filter((s) => s.text.includes(delCrashNotFound.id));
    assert.equal(
      nfSends.length,
      1,
      'operation_not_found crash must recover and send strictly once',
    );
    assert.equal(
      nfSends[0]!.requestId,
      reqCrashNotFound,
      'operation_not_found crash replay must reuse the exact persisted alertReqId',
    );
    assert.equal(
      recoverySends.filter((s) => s.text.includes(delCrashCompleted.id)).length,
      0,
      'SendJournal=completed crash must mark delivered with 0 resends',
    );
    assert.equal(
      recoverySends.filter((s) => s.text.includes(delCrashFailedTransient.id)).length,
      1,
      'SendJournal=failed(runtime_unavailable) crash must release and deliver strictly once',
    );

    // Instance #4 cold restart confirms zero duplicate sends after all delivered.
    const countAfterAll = successfulSends.length;
    const store4 = await openStore();
    const engine4 = new RecursiveDelegationEngine(store4, h.host, {
      coalesceMs: 10,
      parentEscalationDebounceMs: 15,
    });
    t.after(async () => {
      engine4.close();
      await store4.close();
    });
    await engine4.recoverCallbacks();
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(
      successfulSends.length,
      countAfterAll,
      'subsequent restart must send 0 duplicates',
    );
  });
}

// ============================================================================
// CR-03 [SQLite + PGlite]: Dual-instance slow `prepareSend(R1)` (3s > 2s first
//       backoff) race against real SendJournal / PostgresJournalStorage +
//       createSystemCallbackSender proves strict native `adapter.send === 1`
//       for R1 AND isolates new concurrent delegations from R1's payload.
// ============================================================================
for (const backend of ['sqlite', 'postgres'] as const) {
  test(`CR-03 [${backend}]: dual-instance slow prepareSend(R1) 3s race with concurrent operation_not_found replay proves native adapter.send === 1 and isolates new batches`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), `pier-cr03-${backend}-`));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const supNative: NativeSession = {
      nativeId: `sup-cr03-${backend}`,
      title: `Lead CR-03 ${backend}`,
      cwd: dir,
      updatedAt: '2027-01-01T02:41:00.000Z',
      activity: { state: 'idle' },
    };
    const child1Native: NativeSession = {
      nativeId: `child1-cr03-${backend}`,
      title: `Worker 1 ${backend}`,
      cwd: dir,
      updatedAt: '2027-01-01T02:41:10.000Z',
      activity: { state: 'idle' },
    };
    const child2Native: NativeSession = {
      nativeId: `child2-cr03-${backend}`,
      title: `Worker 2 ${backend}`,
      cwd: dir,
      updatedAt: '2027-01-01T02:41:20.000Z',
      activity: { state: 'idle' },
    };

    const nativeAdapterSends: Array<{ nativeId: string; text: string; requestId?: string }> = [];
    const createService = () =>
      new PierService(
        [
          {
            source: '/local',
            adapter: {
              agent: 'codex',
              list: async () => [supNative, child1Native, child2Native],
              lookup: async (id: string) => {
                if (id === supNative.nativeId) return supNative;
                if (id === child1Native.nativeId) return child1Native;
                if (id === child2Native.nativeId) return child2Native;
                throw new PierError('session_not_found', 'missing', 404);
              },
              read: async (id: string) => {
                const target =
                  id === supNative.nativeId
                    ? supNative
                    : id === child1Native.nativeId
                      ? child1Native
                      : child2Native;
                return {
                  session: target,
                  access: { mode: 'reply' as const },
                  messages:
                    id === supNative.nativeId
                      ? []
                      : [{ id: `reply-${id}`, role: 'assistant' as const, text: `Done ${id}` }],
                };
              },
              send: async (id: string, text: string): Promise<Receipt> => {
                nativeAdapterSends.push({
                  nativeId: id,
                  text,
                  requestId: extractCallbackEnvelopeRequestId(text),
                });
                return { nativeId: id, turnId: `native-turn-${nativeAdapterSends.length}` };
              },
            } as unknown as Adapter,
          },
        ],
        () => true,
      );

    const { openStore, openJournal } = await createDualBackendJournalPair(t, backend, dir);

    // Resolve canonical session IDs and seed delegation #1 (`del1`) waiting for callback.
    const serviceA = createService();
    const serviceB = createService();
    t.after(async () => {
      await serviceA.close();
      await serviceB.close();
    });
    const listed = await serviceA.list();
    const supId = listed.sessions.find((s) => s.nativeId === supNative.nativeId)!.id;
    const child1Id = listed.sessions.find((s) => s.nativeId === child1Native.nativeId)!.id;
    const child2Id = listed.sessions.find((s) => s.nativeId === child2Native.nativeId)!.id;

    const storeA = await openStore();
    const storeB = await openStore();
    const journalA = await openJournal();
    const journalB = await openJournal();
    const eventsDirA = join(dir, 'events-a');
    const eventsDirB = join(dir, 'events-b');
    await mkdir(eventsDirA, { recursive: true });
    await mkdir(eventsDirB, { recursive: true });
    const eventsA = asEventStorage(new EventStore(eventsDirA));
    const eventsB = asEventStorage(new EventStore(eventsDirB));
    t.after(async () => {
      await eventsA.close();
      await eventsB.close();
      await journalA.close();
      await journalB.close();
      await storeA.close();
      await storeB.close();
    });

    const matter = await storeA.createMatter({ title: `CR-03 Race ${backend}` });
    await storeA.assignSession(matter.id, {
      sessionId: supId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    const del1 = await storeA.createDelegation({
      matterId: matter.id,
      supervisorSessionId: supId,
      childSessionId: child1Id,
      goal: 'Primary delegation R1 subject to slow prepareSend race',
    });
    await storeA.transitionDelegation(del1.id, {
      status: 'reviewing',
      autoRounds: 1,
      pendingCallback: true,
      lastChildActivity: 'idle',
    });

    // Inject a 3-second slow `prepareSend(R1)` ONLY on Instance A (exceeding the 2s first backoff).
    let prepareSendEntered!: () => void;
    const prepareSendEnteredPromise = new Promise<void>((resolve) => {
      prepareSendEntered = resolve;
    });
    let releasePrepareSend!: () => void;
    const prepareSendGate = new Promise<void>((resolve) => {
      releasePrepareSend = resolve;
    });
    let slowedOnce = false;
    const origPrepareSendA = serviceA.prepareSend.bind(serviceA);
    serviceA.prepareSend = async (...args) => {
      if (!slowedOnce) {
        slowedOnce = true;
        prepareSendEntered();
        // Stay blocked for 3 seconds (and until Instance B finishes its replay) before entering SendJournal.
        await Promise.all([new Promise((resolve) => setTimeout(resolve, 3_000)), prepareSendGate]);
      }
      return origPrepareSendA(...args);
    };

    const makeRealHost = (
      service: PierService,
      journal: JournalStorage,
      events: ReturnType<typeof asEventStorage>,
      sentLog: Array<{ sessionId: string; text: string; requestId: string }>,
    ): PierPluginServerHost => {
      const phases = new ShutdownPhases({ drainTimeoutMs: 2_000, cancelGraceMs: 200 });
      const sendSystem = createSystemCallbackSender({
        service,
        hub: undefined,
        journal,
        events,
        isDraining: () => false,
        shutdownPhases: phases,
        resolvePermissionPolicy: async () => ({ settings: undefined, permissionRevision: 0 }),
        verifyShareableSession: async () => {},
      });
      const partial: Partial<PierPluginServerHost> = {
        isShuttingDown: () => false,
        listSessions: () => service.list(),
        readSession: (sessionId, recentTurns) => service.read(sessionId, { recentTurns }),
        async readOperation(requestId) {
          try {
            return await journal.operation(requestId);
          } catch (error) {
            if (error instanceof PierError && error.code === 'operation_not_found') {
              return undefined;
            }
            throw error;
          }
        },
        async sendSystemMessage(sessionId, text, requestId) {
          sentLog.push({ sessionId, text, requestId });
          return sendSystem(sessionId, text, requestId);
        },
        emitPluginEvent() {},
        notifyWorkspaceChange() {},
        log() {},
      };
      return partial as PierPluginServerHost;
    };

    const sentByA: Array<{ sessionId: string; text: string; requestId: string }> = [];
    const sentByB: Array<{ sessionId: string; text: string; requestId: string }> = [];
    const hostA = makeRealHost(serviceA, journalA, eventsA, sentByA);
    const hostB = makeRealHost(serviceB, journalB, eventsB, sentByB);

    const engineA = new RecursiveDelegationEngine(storeA, hostA, {
      coalesceMs: 10,
      transientRetryBaseMs: 30,
      unconfirmedBackoffMs: [2_000],
      unconfirmedMaxWindowMs: 180_000,
    });
    const engineB = new RecursiveDelegationEngine(storeB, hostB, {
      coalesceMs: 10,
      transientRetryBaseMs: 30,
      unconfirmedBackoffMs: [2_000],
      unconfirmedMaxWindowMs: 180_000,
    });
    t.after(() => {
      releasePrepareSend();
      engineA.close();
      engineB.close();
    });

    // T0: Instance A claims `del1` as `sending (R1)` and stalls inside `prepareSend(R1)` for 3s.
    const flushAPromise = engineA.flushSupervisor(supId);
    await prepareSendEnteredPromise;
    assert.equal(sentByA.length, 1);
    const r1 = sentByA[0]!.requestId;
    const r1Text = sentByA[0]!.text;
    assert.equal(
      nativeAdapterSends.length,
      0,
      'Instance A must still be blocked before SendJournal',
    );

    // T1: Instance B starts recovery -> sees `sending (R1)` + `operation_not_found` -> demotes to `unconfirmed`.
    await engineB.recoverCallbacks();
    assert.equal(callback(await storeB.requireDelegation(del1.id)).delivery?.phase, 'unconfirmed');

    // While R1 is waiting for replay, a brand-new delegation `del2` becomes ready on the same supervisor!
    // Instance B MUST NOT merge `del2` into R1's payload (which would cause 409 request_conflict).
    const del2 = await storeB.createDelegation({
      matterId: matter.id,
      supervisorSessionId: supId,
      childSessionId: child2Id,
      goal: 'New delegation arriving while R1 is pending replay',
    });
    await storeB.transitionDelegation(del2.id, {
      status: 'reviewing',
      autoRounds: 1,
      pendingCallback: true,
      lastChildActivity: 'idle',
    });

    // T1 + 2s: Instance B's backoff fires while Instance A is STILL inside 3s `prepareSend(R1)`.
    // Instance B replays R1 using the EXACT SAME `requestId = r1` and byte-identical `r1Text`!
    await waitFor(
      async () => callback(await storeB.requireDelegation(del1.id)).delivery?.phase === 'delivered',
      5_000,
    );
    assert.equal(
      sentByB.length,
      1,
      'Instance B must have sent R1 replay before Instance A unblocks',
    );
    assert.equal(sentByB[0]!.requestId, r1, 'Instance B replay MUST reuse exact original R1');
    assert.equal(sentByB[0]!.text, r1Text, 'Instance B replay MUST send byte-identical R1 payload');
    assert.ok(!sentByB[0]!.text.includes(del2.id), 'del2 MUST NOT be merged into R1 replay text');

    // Release Instance A (after its 3s stall completes) -> Instance A enters SendJournal.dispatch(R1)
    // and is idempotently deduplicated by SendJournal's primary-key constraint!
    releasePrepareSend();
    await flushAPromise;

    const r1NativeSends = nativeAdapterSends.filter((s) => s.requestId === r1);
    assert.equal(
      r1NativeSends.length,
      1,
      `[${backend}] underlying native adapter.send for R1 MUST be called strictly ONCE`,
    );
    assert.equal(
      nativeAdapterSends.filter((s) => s.text.includes(del1.id)).length,
      1,
      `[${backend}] del1 must never be double-sent across slow prepareSend race`,
    );

    // After R1 settles, `del2` is cleanly flushed as a separate batch with a fresh UUID `R2`.
    await engineB.flushSupervisor(supId);
    await waitFor(
      async () => callback(await storeB.requireDelegation(del2.id)).delivery?.phase === 'delivered',
    );
    const del2Delivery = callback(await storeB.requireDelegation(del2.id)).delivery!;
    assert.notEqual(del2Delivery.requestId, r1, 'subsequent del2 batch must use a fresh requestId');
    assert.equal(
      nativeAdapterSends.filter((s) => s.text.includes(del2.id)).length,
      1,
      `[${backend}] del2 must be sent cleanly once after R1 settles`,
    );
    assert.equal(
      nativeAdapterSends.length,
      2,
      `[${backend}] total native sends: 1 for R1 + 1 for R2`,
    );
  });
}

// ============================================================================
// P1-01 [SQLite + PGlite]: When parent matter B still has a persisted active
//       coordinator binding, but B's native session is missing from catalog or
//       archived, BOTH live `delegation.escalated` and `/api/attention` MUST
//       report `parentAlertHandled: false` (100% parity with notifier delivery).
// ============================================================================
for (const backend of ['sqlite', 'postgres'] as const) {
  test(`P1-01 [${backend}]: vanished or archived parent coordinator native session returns parentAlertHandled=false on live delegation.escalated and /api/attention`, async (t) => {
    const openStore = await createDualBackendStoreFactory(t, backend, 'pier-p1-01');
    const store = await openStore();
    t.after(() => store.close());

    const leadB = `codex.local.lead-b-vanished-${backend}`;
    const supC = `codex.local.sup-c-p101-${backend}`;
    const workerMissing = `codex.local.worker-missing-${backend}`;
    const workerArchived = `codex.local.worker-archived-${backend}`;
    const workerLive = `codex.local.worker-live-${backend}`;

    // Initially `leadB` is MISSING from the native session catalog even though B's persisted binding is active.
    const h = createMockHost([
      makeSession(supC),
      makeSession(workerMissing),
      makeSession(workerArchived),
      makeSession(workerLive),
    ]);
    const engine = new RecursiveDelegationEngine(store, h.host, {
      coalesceMs: 10,
      parentEscalationDebounceMs: 15,
    });
    t.after(() => engine.close());

    const matterB = await store.createMatter({ title: 'Parent B', ownerId: 'owner-p101' });
    const matterC = await store.createMatter({
      title: 'Child C',
      parentId: matterB.id,
      ownerId: 'owner-p101',
    });
    await store.assignSession(matterB.id, {
      sessionId: leadB,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await store.assignSession(matterC.id, {
      sessionId: supC,
      role: 'coordinator',
      contextMode: 'collaborate',
    });

    const attentionProvider = createMatterAttentionProvider(
      {
        async authorizeResource() {
          return true;
        },
        listSessions: () => h.host.listSessions(),
        log: (level, msg, fields) => h.host.log(level, msg, fields),
      },
      store,
    );

    // 1. Native session `leadB` missing from catalog -> both live event and /api/attention MUST report false.
    const delMissing = await store.createDelegation({
      matterId: matterC.id,
      supervisorSessionId: supC,
      childSessionId: workerMissing,
      goal: 'Escalate while parent coordinator native session vanished',
    });
    await engine.escalate(delMissing.id, {
      reason: 'Parent native session vanished from catalog',
      raisedBy: 'agent',
      toHuman: true,
    });

    const evMissing = h.emittedEventRecords.find(
      (e) => e.type === 'delegation.escalated' && e.resourceId === delMissing.id,
    );
    assert.ok(evMissing);
    assert.equal(evMissing.payload?.parentAlertHandled, false);
    assert.equal(evMissing.payload?.parentAlertMatterId, undefined);
    assert.equal(evMissing.payload?.parentAlertSessionId, undefined);

    const attMissing = (await attentionProvider({})).find(
      (item) => item.resourceId === delMissing.id,
    );
    assert.ok(attMissing);
    assert.equal(attMissing.metadata?.parentAlertHandled, false);
    assert.equal(attMissing.metadata?.parentAlertMatterId, undefined);
    assert.equal(attMissing.metadata?.parentAlertSessionId, undefined);

    // 2. Native session `leadB` present but `archived: true` -> also MUST report false.
    h.setSessions([
      makeSession(leadB, { archived: true }),
      makeSession(supC),
      makeSession(workerMissing),
      makeSession(workerArchived),
      makeSession(workerLive),
    ]);
    const delArchived = await store.createDelegation({
      matterId: matterC.id,
      supervisorSessionId: supC,
      childSessionId: workerArchived,
      goal: 'Escalate while parent coordinator native session is archived',
    });
    await engine.escalate(delArchived.id, {
      reason: 'Parent native session archived',
      raisedBy: 'system',
      toHuman: true,
    });

    const evArchived = h.emittedEventRecords.find(
      (e) => e.type === 'delegation.escalated' && e.resourceId === delArchived.id,
    );
    assert.ok(evArchived);
    assert.equal(evArchived.payload?.parentAlertHandled, false);
    const attArchived = (await attentionProvider({})).find(
      (item) => item.resourceId === delArchived.id,
    );
    assert.ok(attArchived);
    assert.equal(attArchived.metadata?.parentAlertHandled, false);

    // Wait past debounce and confirm notifier sent 0 messages to vanished/archived `leadB`.
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(h.sent.filter((m) => m.sessionId === leadB).length, 0);

    // 3. Control check: once `leadB` is live and non-archived in catalog, BOTH flip to true.
    h.setSessions([
      makeSession(leadB),
      makeSession(supC),
      makeSession(workerMissing),
      makeSession(workerArchived),
      makeSession(workerLive),
    ]);
    const delLive = await store.createDelegation({
      matterId: matterC.id,
      supervisorSessionId: supC,
      childSessionId: workerLive,
      goal: 'Escalate once parent coordinator native session is live',
    });
    await engine.escalate(delLive.id, {
      reason: 'Parent native session live',
      raisedBy: 'system',
      toHuman: true,
    });
    const evLive = h.emittedEventRecords.find(
      (e) => e.type === 'delegation.escalated' && e.resourceId === delLive.id,
    );
    assert.equal(evLive?.payload?.parentAlertHandled, true);
    assert.equal(evLive?.payload?.parentAlertMatterId, matterB.id);
    assert.equal(evLive?.payload?.parentAlertSessionId, leadB);

    const attLive = (await attentionProvider({})).find((item) => item.resourceId === delLive.id);
    assert.equal(attLive?.metadata?.parentAlertHandled, true);
    assert.equal(attLive?.metadata?.parentAlertMatterId, matterB.id);
    assert.equal(attLive?.metadata?.parentAlertSessionId, leadB);
  });
}

// ============================================================================
// P1-02 (Part 1): 513-record startup recovery exceeds MAX_PENDING_ENTRIES (512)
//       without evicting any unconsumed record; bounded maps stay <= 512 / 256
//       throughout and all 513 records are delivered in <= 16 batches (0 lost,
//       0 duplicated).
// ============================================================================
for (const backend of ['sqlite', 'postgres'] as const) {
  test(`P1-02 [${backend}]: 513-record recoverPending stays bounded at <=512 and drains all 513 records in <=16-item batches with 0 lost and 0 duplicated`, async (t) => {
    const openStore = await createDualBackendStoreFactory(t, backend, 'pier-p1-02-513');
    const store1 = await openStore();

    const parentCount = 33;
    const totalRecords = 513;
    const parentSessions: Session[] = [];
    const childMatters: Array<{ matterId: string; supId: string }> = [];

    for (let p = 0; p < parentCount; p++) {
      const parentCoordId = `codex.local.p102-parent-${backend}-${p}`;
      const childSupId = `codex.local.p102-sup-${backend}-${p}`;
      parentSessions.push(makeSession(parentCoordId), makeSession(childSupId));
      const parentMatter = await store1.createMatter({ title: `Parent ${p}` });
      const childMatter = await store1.createMatter({
        title: `Child ${p}`,
        parentId: parentMatter.id,
      });
      await store1.assignSession(parentMatter.id, {
        sessionId: parentCoordId,
        role: 'coordinator',
        contextMode: 'collaborate',
      });
      await store1.assignSession(childMatter.id, {
        sessionId: childSupId,
        role: 'coordinator',
        contextMode: 'collaborate',
      });
      childMatters.push({ matterId: childMatter.id, supId: childSupId });
    }

    const expectedIds = new Set<string>();
    const raisedAt = new Date().toISOString();
    for (let i = 0; i < totalRecords; i++) {
      const slot = childMatters[i % parentCount]!;
      const del = await store1.createDelegation({
        matterId: slot.matterId,
        supervisorSessionId: slot.supId,
        childSessionId: `worker-513-${i}`,
        goal: `Pending startup alert #${i}`,
      });
      await store1.transitionDelegation(del.id, {
        status: 'needs-human',
        escalation: {
          reason: `Persisted system escalation #${i}`,
          raisedBy: 'system',
          raisedAt,
        },
        bumpEscalationRevision: true,
      });
      expectedIds.add(del.id);
    }
    await store1.close();

    // Start a brand-new store & notifier instance to run cold startup recovery.
    const store2 = await openStore();
    const h = createMockHost(parentSessions);
    let maxPending = 0;
    let maxQueued = 0;
    let maxDeferred = 0;
    const deliveredIds: string[] = [];

    const notifier = new ParentEscalationNotifier(store2, h.host, {
      debounceMs: 5,
      getActivity: () => undefined,
      stopped: () => false,
    });
    t.after(async () => {
      notifier.close();
      await store2.close();
    });

    const recordWatermarks = () => {
      maxPending = Math.max(maxPending, notifier.pendingCount());
      maxQueued = Math.max(maxQueued, notifier.queuedCount());
      maxDeferred = Math.max(maxDeferred, notifier.deferredCount());
    };

    h.setSendHandler(async (sessionId, text) => {
      recordWatermarks();
      const matches = [...text.matchAll(/^- delegationId=([^\s|]+)/gm)];
      assert.ok(
        matches.length >= 1 && matches.length <= 16,
        `[${backend}] every alert batch must contain 1..16 items, got ${matches.length}`,
      );
      for (const m of matches) deliveredIds.push(m[1]!);
      return { nativeId: sessionId, sessionId, turnId: `turn-513-${deliveredIds.length}` };
    });

    await notifier.recoverPending();
    recordWatermarks();
    assert.equal(
      notifier.pendingCount(),
      MAX_PENDING_ENTRIES,
      `[${backend}] initial pending map must cap at exactly ${MAX_PENDING_ENTRIES}`,
    );
    assert.equal(
      notifier.hasRecoveryBacklog(),
      true,
      `[${backend}] overflow record #513 must set persistent backlog watermark`,
    );

    await waitFor(
      () => deliveredIds.length === totalRecords && !notifier.hasRecoveryBacklog(),
      15_000,
    );
    await new Promise((resolve) => setTimeout(resolve, 40));

    assert.ok(
      maxPending <= MAX_PENDING_ENTRIES,
      `[${backend}] pending map exceeded cap: ${maxPending} > ${MAX_PENDING_ENTRIES}`,
    );
    assert.ok(
      maxQueued <= MAX_PENDING_ENTRIES,
      `[${backend}] queued map exceeded cap: ${maxQueued} > ${MAX_PENDING_ENTRIES}`,
    );
    assert.ok(
      maxDeferred <= MAX_DEFERRED_ENTRIES,
      `[${backend}] deferred map exceeded cap: ${maxDeferred} > ${MAX_DEFERRED_ENTRIES}`,
    );
    assert.equal(deliveredIds.length, totalRecords, `[${backend}] expected 0 duplicates`);
    assert.equal(new Set(deliveredIds).size, totalRecords, `[${backend}] expected 0 lost`);
    for (const id of expectedIds) {
      assert.equal(
        delegationEscalationAlertState(await store2.requireDelegation(id)),
        'delivered',
        `[${backend}] delegation ${id} must be settled as delivered`,
      );
    }
    assert.equal(notifier.pendingCount(), 0);
    assert.equal(notifier.deferredCount(), 0);
    assert.equal(notifier.hasRecoveryBacklog(), false);
    assert.equal(notifier.hasPendingTimers(), false);

    // Cold restart after full drain must send 0 duplicates.
    const sentBeforeRestart = h.sent.length;
    notifier.close();
    const notifier2 = new ParentEscalationNotifier(store2, h.host, {
      debounceMs: 5,
      getActivity: () => undefined,
      stopped: () => false,
    });
    t.after(() => notifier2.close());
    await notifier2.recoverPending();
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(h.sent.length, sentBeforeRestart, `[${backend}] restart must send 0 duplicates`);
  });
}

// ============================================================================
// P1-02 (Part 2): >256 busy deferred recovery — surge 260 escalations while
//       parent coordinator is `running` (exceeding MAX_DEFERRED_ENTRIES = 256),
//       then transition parent coordinator back to `idle` and verify all 260
//       records are delivered completely (0 silently evicted, 0 duplicated).
// ============================================================================
test('P1-02: 260 busy deferred escalations (>256) retain persistent backlog without eviction and deliver all 260 once parent returns to idle', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-p1-02-260-deferred-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store = new MattersStore(dir);
  const parentCoord = 'codex.local.p102-busy-parent';
  const childSup = 'codex.local.p102-busy-child-sup';
  const totalRecords = 260;

  let parentActivity: Activity = { state: 'running' };
  const h = createMockHost([
    makeSession(parentCoord, { activity: parentActivity }),
    makeSession(childSup),
  ]);

  const parentMatter = store.createMatter({ title: 'Busy Parent 260' });
  const childMatter = store.createMatter({ title: 'Busy Child 260', parentId: parentMatter.id });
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

  const notifier = new ParentEscalationNotifier(store, h.host, {
    debounceMs: 5,
    getActivity: (id) => (id === parentCoord ? parentActivity : { state: 'idle' }),
    stopped: () => false,
  });
  t.after(() => {
    notifier.close();
    store.close();
  });

  let maxDeferred = 0;
  let maxPending = 0;
  const deliveredIds: string[] = [];
  const recordWatermarks = () => {
    maxDeferred = Math.max(maxDeferred, notifier.deferredCount());
    maxPending = Math.max(maxPending, notifier.pendingCount());
  };

  const expectedIds = new Set<string>();
  const raisedAt = new Date().toISOString();
  for (let i = 0; i < totalRecords; i++) {
    const del = store.createDelegation({
      matterId: childMatter.id,
      supervisorSessionId: childSup,
      childSessionId: `worker-260-${i}`,
      goal: `Busy surge alert #${i}`,
    });
    const escalated = store.transitionDelegation(del.id, {
      status: 'needs-human',
      escalation: {
        reason: `Surge escalation #${i}`,
        raisedBy: 'system',
        raisedAt,
      },
      bumpEscalationRevision: true,
    })!;
    expectedIds.add(del.id);
    notifier.observe(escalated);
    recordWatermarks();
  }

  // Wait until debounce flushes all 260 entries against the running parent into bounded `deferred` (256) + backlog.
  await waitFor(
    () =>
      notifier.pendingCount() === 0 &&
      notifier.queuedCount() === 0 &&
      notifier.deferredCount() === MAX_DEFERRED_ENTRIES &&
      notifier.hasRecoveryBacklog(),
  );
  recordWatermarks();
  assert.equal(h.sent.length, 0, 'running parent coordinator must never be interrupted');
  assert.equal(notifier.deferredCount(), MAX_DEFERRED_ENTRIES);
  assert.equal(notifier.hasRecoveryBacklog(), true);

  h.setSendHandler(async (sessionId, text) => {
    recordWatermarks();
    const matches = [...text.matchAll(/^- delegationId=([^\s|]+)/gm)];
    assert.ok(
      matches.length >= 1 && matches.length <= 16,
      `each delivered batch must contain 1..16 items, got ${matches.length}`,
    );
    for (const m of matches) deliveredIds.push(m[1]!);
    return { nativeId: sessionId, sessionId, turnId: `turn-260-${h.sent.length}` };
  });

  // Transition parent coordinator back to `idle` and simulate sequential idle turns until drained.
  parentActivity = { state: 'idle' };
  h.setSessions([makeSession(parentCoord, { activity: parentActivity }), makeSession(childSup)]);

  let idleTurns = 0;
  while (
    (notifier.deferredCount() > 0 ||
      notifier.hasRecoveryBacklog() ||
      notifier.pendingCount() > 0) &&
    idleTurns < 40
  ) {
    idleTurns += 1;
    await notifier.onSupervisorIdle(parentCoord);
    recordWatermarks();
  }
  await waitFor(() => deliveredIds.length === totalRecords);
  await new Promise((resolve) => setTimeout(resolve, 40));

  assert.equal(
    h.sent.length,
    Math.ceil(totalRecords / 16),
    '260 items must be delivered in exactly 17 batches (16x16 + 4)',
  );
  assert.ok(
    maxDeferred <= MAX_DEFERRED_ENTRIES,
    `deferred map exceeded cap: ${maxDeferred} > ${MAX_DEFERRED_ENTRIES}`,
  );
  assert.ok(
    maxPending <= MAX_PENDING_ENTRIES,
    `pending map exceeded cap: ${maxPending} > ${MAX_PENDING_ENTRIES}`,
  );
  assert.equal(deliveredIds.length, totalRecords, 'expected 0 duplicate deliveries');
  assert.equal(new Set(deliveredIds).size, totalRecords, 'expected 0 evicted or lost deliveries');
  for (const id of expectedIds) {
    assert.equal(delegationEscalationAlertState(store.requireDelegation(id)), 'delivered');
  }
  assert.equal(notifier.deferredCount(), 0);
  assert.equal(notifier.hasRecoveryBacklog(), false);
  notifier.close();
  assert.equal(notifier.hasPendingTimers(), false);
});

// ============================================================================
// P1-02 (Multi-Parent Fairness — Path A) [SQLite + PGlite]:
//       512 persisted escalations for continuously `running` parent A + 1
//       escalation (#513) for `idle` parent B. After `recoverPending()`:
//       - While A stays `running`, B receives its 1 alert immediately (0 starvation),
//         in-memory buffers stay <= 512/256, and 0 spin timers remain active.
//       - Once A transitions to `idle`, all 512 escalations of A also drain
//         completely (0 lost, 0 duplicated).
// ============================================================================
for (const backend of ['sqlite', 'postgres'] as const) {
  test(`P1-02 Path A [${backend}]: 512 running-parent A + 1 idle-parent B delivers B without starvation or spin timers, then drains all 512 of A on idle`, async (t) => {
    const openStore = await createDualBackendStoreFactory(t, backend, 'pier-p1-02-path-a');
    const store1 = await openStore();

    const parentA = `codex.local.p102a-parent-a-${backend}`;
    const childSupA = `codex.local.p102a-sup-a-${backend}`;
    const parentB = `codex.local.p102a-parent-b-${backend}`;
    const childSupB = `codex.local.p102a-sup-b-${backend}`;

    const parentMatterA = await store1.createMatter({ title: 'Busy Parent A' });
    const childMatterA = await store1.createMatter({
      title: 'Child A',
      parentId: parentMatterA.id,
    });
    await store1.assignSession(parentMatterA.id, {
      sessionId: parentA,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await store1.assignSession(childMatterA.id, {
      sessionId: childSupA,
      role: 'coordinator',
      contextMode: 'collaborate',
    });

    const parentMatterB = await store1.createMatter({ title: 'Idle Parent B' });
    const childMatterB = await store1.createMatter({
      title: 'Child B',
      parentId: parentMatterB.id,
    });
    await store1.assignSession(parentMatterB.id, {
      sessionId: parentB,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await store1.assignSession(childMatterB.id, {
      sessionId: childSupB,
      role: 'coordinator',
      contextMode: 'collaborate',
    });

    const expectedAIds = new Set<string>();
    const raisedAtA = new Date().toISOString();
    for (let i = 0; i < MAX_PENDING_ENTRIES; i++) {
      const del = await store1.createDelegation({
        matterId: childMatterA.id,
        supervisorSessionId: childSupA,
        childSessionId: `worker-path-a-${i}`,
        goal: `Parent A persisted alert #${i}`,
      });
      await store1.transitionDelegation(del.id, {
        status: 'needs-human',
        escalation: {
          reason: `Persisted system escalation A#${i}`,
          raisedBy: 'system',
          raisedAt: raisedAtA,
        },
        bumpEscalationRevision: true,
      });
      expectedAIds.add(del.id);
    }

    // Ensure row #513 (idle parent B) has a strictly later `updated_at` so SQL `ORDER BY updated_at ASC`
    // places all 512 rows of A ahead of B deterministically across SQLite and PostgreSQL.
    await new Promise((resolve) => setTimeout(resolve, 10));
    const delB = await store1.createDelegation({
      matterId: childMatterB.id,
      supervisorSessionId: childSupB,
      childSessionId: 'worker-path-b-513',
      goal: 'Parent B persisted alert #513',
    });
    await store1.transitionDelegation(delB.id, {
      status: 'needs-human',
      escalation: {
        reason: 'Persisted system escalation B#513',
        raisedBy: 'system',
        raisedAt: new Date().toISOString(),
      },
      bumpEscalationRevision: true,
    });
    await store1.close();

    const store2 = await openStore();
    const persistedOrder = await store2.listUnalertedSystemEscalations();
    assert.equal(persistedOrder.length, MAX_PENDING_ENTRIES + 1);
    assert.equal(
      persistedOrder[MAX_PENDING_ENTRIES]!.id,
      delB.id,
      `[${backend}] row #513 must belong to idle parent B behind all 512 rows of A`,
    );

    let activityA: Activity = { state: 'running' };
    const activityB: Activity = { state: 'idle' };
    const h = createMockHost([
      makeSession(parentA, { activity: activityA }),
      makeSession(childSupA),
      makeSession(parentB, { activity: activityB }),
      makeSession(childSupB),
    ]);
    let listSessionsCalls = 0;
    const origListSessions = h.host.listSessions.bind(h.host);
    h.host.listSessions = async () => {
      listSessionsCalls += 1;
      return origListSessions();
    };

    const notifier = new ParentEscalationNotifier(store2, h.host, {
      debounceMs: 5,
      getActivity: (id) =>
        id === parentA ? activityA : id === parentB ? activityB : { state: 'idle' },
      stopped: () => false,
    });
    t.after(async () => {
      notifier.close();
      await store2.close();
    });

    let maxPending = 0;
    let maxQueued = 0;
    let maxDeferred = 0;
    const deliveredA: string[] = [];
    const deliveredB: string[] = [];
    const recordWatermarks = () => {
      maxPending = Math.max(maxPending, notifier.pendingCount());
      maxQueued = Math.max(maxQueued, notifier.queuedCount());
      maxDeferred = Math.max(maxDeferred, notifier.deferredCount());
    };

    h.setSendHandler(async (sessionId, text) => {
      recordWatermarks();
      const matches = [...text.matchAll(/^- delegationId=([^\s|]+)/gm)];
      assert.ok(
        matches.length >= 1 && matches.length <= 16,
        `[${backend}] every alert batch must contain 1..16 items, got ${matches.length}`,
      );
      for (const m of matches) {
        if (sessionId === parentA) deliveredA.push(m[1]!);
        else if (sessionId === parentB) deliveredB.push(m[1]!);
      }
      return { nativeId: sessionId, sessionId, turnId: `turn-path-a-${h.sent.length}` };
    });

    await notifier.recoverPending();
    recordWatermarks();
    assert.equal(notifier.pendingCount(), MAX_PENDING_ENTRIES);
    assert.equal(notifier.hasRecoveryBacklog(), true);

    // While A remains continuously `running`, idle parent B MUST receive its alert (0 starvation).
    await waitFor(
      () =>
        deliveredB.length === 1 &&
        notifier.pendingCount() === 0 &&
        notifier.queuedCount() === 0 &&
        !notifier.hasPendingTimers(),
      10_000,
    );
    recordWatermarks();
    assert.deepEqual(deliveredB, [delB.id], `[${backend}] idle parent B must receive its alert`);
    assert.equal(deliveredA.length, 0, `[${backend}] running parent A must not be interrupted`);
    assert.equal(notifier.deferredCount(), MAX_DEFERRED_ENTRIES);
    assert.equal(notifier.hasRecoveryBacklog(), true);
    assert.equal(notifier.hasPendingTimers(), false, `[${backend}] must sleep with 0 spin timers`);

    // Verify strict zero-spin sleep while A remains running.
    const listCallsAtRest = listSessionsCalls;
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(
      listSessionsCalls,
      listCallsAtRest,
      `[${backend}] must perform 0 background polls while all remaining backlog belongs to busy A`,
    );
    assert.equal(notifier.hasPendingTimers(), false);
    assert.equal(deliveredA.length, 0);

    // Now transition A to `idle` and drain all 512 records of A completely.
    activityA = { state: 'idle' };
    h.setSessions([
      makeSession(parentA, { activity: activityA }),
      makeSession(childSupA),
      makeSession(parentB, { activity: activityB }),
      makeSession(childSupB),
    ]);

    let idleTurns = 0;
    while (
      (notifier.deferredCount() > 0 ||
        notifier.hasRecoveryBacklog() ||
        notifier.pendingCount() > 0) &&
      idleTurns < 64
    ) {
      idleTurns += 1;
      await notifier.onSupervisorIdle(parentA);
      recordWatermarks();
    }
    await waitFor(() => deliveredA.length === MAX_PENDING_ENTRIES, 15_000);
    await new Promise((resolve) => setTimeout(resolve, 40));

    assert.ok(
      maxPending <= MAX_PENDING_ENTRIES,
      `[${backend}] pending exceeded cap: ${maxPending} > ${MAX_PENDING_ENTRIES}`,
    );
    assert.ok(
      maxQueued <= MAX_PENDING_ENTRIES,
      `[${backend}] queued exceeded cap: ${maxQueued} > ${MAX_PENDING_ENTRIES}`,
    );
    assert.ok(
      maxDeferred <= MAX_DEFERRED_ENTRIES,
      `[${backend}] deferred exceeded cap: ${maxDeferred} > ${MAX_DEFERRED_ENTRIES}`,
    );
    assert.equal(deliveredB.length, 1, `[${backend}] B must receive exactly 1 alert`);
    assert.equal(
      deliveredA.length,
      MAX_PENDING_ENTRIES,
      `[${backend}] A must receive all 512 alerts with 0 duplicates`,
    );
    assert.equal(
      new Set(deliveredA).size,
      MAX_PENDING_ENTRIES,
      `[${backend}] A must receive all 512 distinct alerts with 0 lost`,
    );
    assert.equal(
      delegationEscalationAlertState(await store2.requireDelegation(delB.id)),
      'delivered',
    );
    for (const id of expectedAIds) {
      assert.equal(
        delegationEscalationAlertState(await store2.requireDelegation(id)),
        'delivered',
        `[${backend}] A delegation ${id} must be settled as delivered`,
      );
    }
    assert.equal(notifier.pendingCount(), 0);
    assert.equal(notifier.deferredCount(), 0);
    assert.equal(notifier.hasRecoveryBacklog(), false);
    assert.equal(notifier.hasPendingTimers(), false);
  });
}

// ============================================================================
// P1-02 (Multi-Parent Fairness — Path B) [SQLite + PGlite]:
//       256 busy deferred escalations for `running` parent A fill `deferred` to
//       MAX_DEFERRED_ENTRIES (256), then the 257th escalation for `running`
//       parent B overflows into persistent backlog. When ONLY `onSupervisorIdle(B)`
//       fires (while A stays `running`), B receives its alert immediately via
//       targeted persistent backlog recovery; then `onSupervisorIdle(A)` drains
//       all 256 alerts of A completely (0 lost, 0 duplicated).
// ============================================================================
for (const backend of ['sqlite', 'postgres'] as const) {
  test(`P1-02 Path B [${backend}]: 256 busy deferred A + overflowed B delivers B immediately on onSupervisorIdle(B) while A stays running, then drains all 256 of A`, async (t) => {
    const openStore = await createDualBackendStoreFactory(t, backend, 'pier-p1-02-path-b');
    const store = await openStore();
    t.after(() => store.close());

    const parentA = `codex.local.p102b-parent-a-${backend}`;
    const childSupA = `codex.local.p102b-sup-a-${backend}`;
    const parentB = `codex.local.p102b-parent-b-${backend}`;
    const childSupB = `codex.local.p102b-sup-b-${backend}`;

    const parentMatterA = await store.createMatter({ title: 'Deferred Full Parent A' });
    const childMatterA = await store.createMatter({
      title: 'Child A 256',
      parentId: parentMatterA.id,
    });
    await store.assignSession(parentMatterA.id, {
      sessionId: parentA,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await store.assignSession(childMatterA.id, {
      sessionId: childSupA,
      role: 'coordinator',
      contextMode: 'collaborate',
    });

    const parentMatterB = await store.createMatter({ title: 'Overflowed Parent B' });
    const childMatterB = await store.createMatter({
      title: 'Child B 257',
      parentId: parentMatterB.id,
    });
    await store.assignSession(parentMatterB.id, {
      sessionId: parentB,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await store.assignSession(childMatterB.id, {
      sessionId: childSupB,
      role: 'coordinator',
      contextMode: 'collaborate',
    });

    let activityA: Activity = { state: 'running' };
    let activityB: Activity = { state: 'running' };
    const h = createMockHost([
      makeSession(parentA, { activity: activityA }),
      makeSession(childSupA),
      makeSession(parentB, { activity: activityB }),
      makeSession(childSupB),
    ]);

    const notifier = new ParentEscalationNotifier(store, h.host, {
      debounceMs: 5,
      getActivity: (id) =>
        id === parentA ? activityA : id === parentB ? activityB : { state: 'idle' },
      stopped: () => false,
    });
    t.after(() => notifier.close());

    let maxPending = 0;
    let maxDeferred = 0;
    const deliveredA: string[] = [];
    const deliveredB: string[] = [];
    const recordWatermarks = () => {
      maxPending = Math.max(maxPending, notifier.pendingCount());
      maxDeferred = Math.max(maxDeferred, notifier.deferredCount());
    };

    h.setSendHandler(async (sessionId, text) => {
      recordWatermarks();
      const matches = [...text.matchAll(/^- delegationId=([^\s|]+)/gm)];
      assert.ok(
        matches.length >= 1 && matches.length <= 16,
        `[${backend}] every alert batch must contain 1..16 items, got ${matches.length}`,
      );
      for (const m of matches) {
        if (sessionId === parentA) deliveredA.push(m[1]!);
        else if (sessionId === parentB) deliveredB.push(m[1]!);
      }
      return { nativeId: sessionId, sessionId, turnId: `turn-path-b-${h.sent.length}` };
    });

    // 1. Fill all 256 `deferred` slots with continuously `running` parent A.
    const expectedAIds = new Set<string>();
    const raisedAt = new Date().toISOString();
    for (let i = 0; i < MAX_DEFERRED_ENTRIES; i++) {
      const del = await store.createDelegation({
        matterId: childMatterA.id,
        supervisorSessionId: childSupA,
        childSessionId: `worker-path-b-a-${i}`,
        goal: `Deferred A alert #${i}`,
      });
      const escalated = (await store.transitionDelegation(del.id, {
        status: 'needs-human',
        escalation: { reason: `Busy A #${i}`, raisedBy: 'system', raisedAt },
        bumpEscalationRevision: true,
      }))!;
      expectedAIds.add(del.id);
      notifier.observe(escalated);
    }
    await waitFor(
      () =>
        notifier.pendingCount() === 0 &&
        notifier.queuedCount() === 0 &&
        notifier.deferredCount() === MAX_DEFERRED_ENTRIES,
      10_000,
    );
    assert.equal(notifier.hasRecoveryBacklog(), false);

    // 2. Observe the 257th escalation for `running` parent B -> overflows `deferred` to DB backlog.
    const delB = await store.createDelegation({
      matterId: childMatterB.id,
      supervisorSessionId: childSupB,
      childSessionId: 'worker-path-b-257',
      goal: 'Overflowed B alert #257',
    });
    const escalatedB = (await store.transitionDelegation(delB.id, {
      status: 'needs-human',
      escalation: { reason: 'Busy B overflow #257', raisedBy: 'system', raisedAt },
      bumpEscalationRevision: true,
    }))!;
    notifier.observe(escalatedB);
    await waitFor(
      () =>
        notifier.pendingCount() === 0 &&
        notifier.queuedCount() === 0 &&
        notifier.deferredCount() === MAX_DEFERRED_ENTRIES &&
        notifier.hasRecoveryBacklog(),
      10_000,
    );
    recordWatermarks();
    assert.equal(h.sent.length, 0, `[${backend}] neither busy parent should be sent to yet`);
    assert.equal(notifier.hasPendingTimers(), false);

    // 3. Transition ONLY B to `idle` (A stays `running` and still occupies all 256 `deferred` slots!).
    activityB = { state: 'idle' };
    h.setSessions([
      makeSession(parentA, { activity: activityA }),
      makeSession(childSupA),
      makeSession(parentB, { activity: activityB }),
      makeSession(childSupB),
    ]);
    await notifier.onSupervisorIdle(parentB);
    recordWatermarks();

    assert.deepEqual(
      deliveredB,
      [delB.id],
      `[${backend}] onSupervisorIdle(B) must immediately deliver B's overflowed alert despite full deferred map`,
    );
    assert.equal(
      delegationEscalationAlertState(await store.requireDelegation(delB.id)),
      'delivered',
    );
    assert.equal(
      deliveredA.length,
      0,
      `[${backend}] running parent A must still not be interrupted`,
    );
    assert.equal(notifier.deferredCount(), MAX_DEFERRED_ENTRIES);
    assert.equal(notifier.pendingCount(), 0);
    assert.equal(notifier.hasPendingTimers(), false);

    // 4. Transition A to `idle` and verify all 256 alerts of A drain completely (0 lost, 0 dup).
    activityA = { state: 'idle' };
    h.setSessions([
      makeSession(parentA, { activity: activityA }),
      makeSession(childSupA),
      makeSession(parentB, { activity: activityB }),
      makeSession(childSupB),
    ]);

    let idleTurns = 0;
    while (
      (notifier.deferredCount() > 0 ||
        notifier.hasRecoveryBacklog() ||
        notifier.pendingCount() > 0) &&
      idleTurns < 32
    ) {
      idleTurns += 1;
      await notifier.onSupervisorIdle(parentA);
      recordWatermarks();
    }
    await waitFor(() => deliveredA.length === MAX_DEFERRED_ENTRIES, 10_000);
    await new Promise((resolve) => setTimeout(resolve, 40));

    assert.ok(
      maxPending <= MAX_PENDING_ENTRIES,
      `[${backend}] pending exceeded cap: ${maxPending} > ${MAX_PENDING_ENTRIES}`,
    );
    assert.ok(
      maxDeferred <= MAX_DEFERRED_ENTRIES,
      `[${backend}] deferred exceeded cap: ${maxDeferred} > ${MAX_DEFERRED_ENTRIES}`,
    );
    assert.equal(deliveredB.length, 1, `[${backend}] B must receive exactly 1 alert`);
    assert.equal(
      deliveredA.length,
      MAX_DEFERRED_ENTRIES,
      `[${backend}] A must receive all 256 alerts with 0 duplicates`,
    );
    assert.equal(
      new Set(deliveredA).size,
      MAX_DEFERRED_ENTRIES,
      `[${backend}] A must receive all 256 distinct alerts with 0 lost`,
    );
    for (const id of expectedAIds) {
      assert.equal(
        delegationEscalationAlertState(await store.requireDelegation(id)),
        'delivered',
        `[${backend}] A delegation ${id} must be settled as delivered`,
      );
    }
    assert.equal(notifier.pendingCount(), 0);
    assert.equal(notifier.deferredCount(), 0);
    assert.equal(notifier.hasRecoveryBacklog(), false);
    assert.equal(notifier.hasPendingTimers(), false);
  });
}

// ============================================================================
// P1-02 (Partial-Failure Recovery & Auto-Refill) [SQLite + PGlite]:
//       1) `onSupervisorIdle(B)` mid-recovery error in `listClaimedEscalationAlerts`
//          still delivers `delB` already loaded into `pending` (0 stranded pending),
//          and auto-refills after `delB` settles to also deliver `delBClaimed`.
//       2) `recoverPending()` mid-recovery error still schedules & delivers
//          already-loaded `pending` entries and auto-refills remaining claimed backlog.
//       3) `onSupervisorIdle(B)` mid-recovery error while B turns busy again evicts
//          loaded entries cleanly out of `pending` (0 premature send, 0 stranded entry)
//          and delivers once B becomes idle again.
// ============================================================================
for (const backend of ['sqlite', 'postgres'] as const) {
  test(`P1-02 partial-failure [${backend}]: mid-recovery listClaimedEscalationAlerts error preserves loaded pending entries, self-heals backlog, and respects mid-flight busy transition`, async (t) => {
    const openStore = await createDualBackendStoreFactory(t, backend, 'pier-p1-02-partial-fail');
    const store = await openStore();
    t.after(() => store.close());

    const parentA = `codex.local.p102pf-parent-a-${backend}`;
    const childSupA = `codex.local.p102pf-sup-a-${backend}`;
    const parentB = `codex.local.p102pf-parent-b-${backend}`;
    const childSupB = `codex.local.p102pf-sup-b-${backend}`;

    const parentMatterA = await store.createMatter({ title: 'PF Parent A' });
    const childMatterA = await store.createMatter({
      title: 'PF Child A',
      parentId: parentMatterA.id,
    });
    await store.assignSession(parentMatterA.id, {
      sessionId: parentA,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await store.assignSession(childMatterA.id, {
      sessionId: childSupA,
      role: 'coordinator',
      contextMode: 'collaborate',
    });

    const parentMatterB = await store.createMatter({ title: 'PF Parent B' });
    const childMatterB = await store.createMatter({
      title: 'PF Child B',
      parentId: parentMatterB.id,
    });
    await store.assignSession(parentMatterB.id, {
      sessionId: parentB,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await store.assignSession(childMatterB.id, {
      sessionId: childSupB,
      role: 'coordinator',
      contextMode: 'collaborate',
    });

    let activityA: Activity = { state: 'running' };
    let activityB: Activity = { state: 'running' };
    const h = createMockHost([
      makeSession(parentA, { activity: activityA }),
      makeSession(childSupA),
      makeSession(parentB, { activity: activityB }),
      makeSession(childSupB),
    ]);

    const deliveredB: string[] = [];
    h.setSendHandler(async (sessionId, text) => {
      const matches = [...text.matchAll(/^- delegationId=([^\s|]+)/gm)];
      for (const m of matches) {
        if (sessionId === parentB) deliveredB.push(m[1]!);
      }
      return { nativeId: sessionId, sessionId, turnId: `turn-pf-${h.sent.length}` };
    });

    let onListClaimedHook: (() => void) | undefined;
    const wrappedStore = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === 'listClaimedEscalationAlerts') {
          return async (...args: unknown[]) => {
            if (onListClaimedHook) {
              const hook = onListClaimedHook;
              onListClaimedHook = undefined;
              hook();
            }
            return (
              target.listClaimedEscalationAlerts as (...a: unknown[]) => Promise<unknown>
            ).apply(target, args);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const notifier = new ParentEscalationNotifier(wrappedStore, h.host, {
      debounceMs: 5,
      getActivity: (id) =>
        id === parentA ? activityA : id === parentB ? activityB : { state: 'idle' },
      stopped: () => false,
    });
    t.after(() => notifier.close());

    const raisedAt = new Date().toISOString();
    const createSystemEscalation = async (
      matterId: string,
      sup: string,
      worker: string,
      goal: string,
    ) => {
      const del = await store.createDelegation({
        matterId,
        supervisorSessionId: sup,
        childSessionId: worker,
        goal,
      });
      return (await store.transitionDelegation(del.id, {
        status: 'needs-human',
        escalation: { reason: `Escalation ${goal}`, raisedBy: 'system', raisedAt },
        bumpEscalationRevision: true,
      }))!;
    };

    // 1. Fill all 256 `deferred` slots with busy A, then overflow B (unalerted + claimed).
    for (let i = 0; i < MAX_DEFERRED_ENTRIES; i++) {
      const escA = await createSystemEscalation(
        childMatterA.id,
        childSupA,
        `worker-pf-a-${i}`,
        `PF A #${i}`,
      );
      notifier.observe(escA);
    }
    await waitFor(
      () =>
        notifier.pendingCount() === 0 &&
        notifier.queuedCount() === 0 &&
        notifier.deferredCount() === MAX_DEFERRED_ENTRIES,
      10_000,
    );

    const delB1 = await createSystemEscalation(childMatterB.id, childSupB, 'worker-pf-b-1', 'B1');
    const delBClaimed = await createSystemEscalation(
      childMatterB.id,
      childSupB,
      'worker-pf-b-claimed',
      'B-Claimed',
    );
    await store.claimDelegationEscalationAlert(
      delBClaimed.id,
      delBClaimed.escalationRevision,
      `req-pf-claimed-${randomUUID()}`,
    );
    notifier.observe(delB1);
    await waitFor(() => notifier.pendingCount() === 0 && notifier.hasRecoveryBacklog(), 10_000);

    // Part 1: B turns idle while `listClaimedEscalationAlerts` throws ONCE mid-recovery.
    onListClaimedHook = () => {
      throw new Error('transient DB timeout in listClaimedEscalationAlerts (idle)');
    };
    activityB = { state: 'idle' };
    h.setSessions([
      makeSession(parentA, { activity: activityA }),
      makeSession(childSupA),
      makeSession(parentB, { activity: activityB }),
      makeSession(childSupB),
    ]);
    await notifier.onSupervisorIdle(parentB);

    // `delB1` must be delivered immediately AND its completion auto-refills `delBClaimed`!
    await waitFor(() => deliveredB.length === 2, 10_000);
    assert.deepEqual(new Set(deliveredB), new Set([delB1.id, delBClaimed.id]));
    assert.equal(notifier.pendingCount(), 0);
    assert.equal(notifier.hasPendingTimers(), false);
    assert.equal(
      delegationEscalationAlertState(await store.requireDelegation(delB1.id)),
      'delivered',
    );
    assert.equal(
      delegationEscalationAlertState(await store.requireDelegation(delBClaimed.id)),
      'delivered',
    );

    // Part 2: `recoverPending()` throws ONCE in `listClaimedEscalationAlerts` after loading `delB2`.
    const delB2 = await createSystemEscalation(childMatterB.id, childSupB, 'worker-pf-b-2', 'B2');
    const delB3Claimed = await createSystemEscalation(
      childMatterB.id,
      childSupB,
      'worker-pf-b-3',
      'B3-Claimed',
    );
    await store.claimDelegationEscalationAlert(
      delB3Claimed.id,
      delB3Claimed.escalationRevision,
      `req-pf-claimed-${randomUUID()}`,
    );
    onListClaimedHook = () => {
      throw new Error('transient DB timeout in listClaimedEscalationAlerts (recoverPending)');
    };
    await notifier.recoverPending();

    await waitFor(() => deliveredB.length === 4, 10_000);
    assert.deepEqual(
      new Set(deliveredB),
      new Set([delB1.id, delBClaimed.id, delB2.id, delB3Claimed.id]),
    );
    assert.equal(notifier.pendingCount(), 0);
    assert.equal(notifier.hasPendingTimers(), false);

    // Part 3: `onSupervisorIdle(B)` mid-recovery error + B turns busy BEFORE loadBacklog rejects.
    activityB = { state: 'running' };
    h.setSessions([
      makeSession(parentA, { activity: activityA }),
      makeSession(childSupA),
      makeSession(parentB, { activity: activityB }),
      makeSession(childSupB),
    ]);
    const delB4 = await createSystemEscalation(childMatterB.id, childSupB, 'worker-pf-b-4', 'B4');
    notifier.observe(delB4);
    await waitFor(() => notifier.pendingCount() === 0 && notifier.hasRecoveryBacklog(), 10_000);

    let part3HookFired = false;
    onListClaimedHook = () => {
      part3HookFired = true;
      activityB = { state: 'running' };
      h.setSessions([
        makeSession(parentA, { activity: activityA }),
        makeSession(childSupA),
        makeSession(parentB, { activity: activityB }),
        makeSession(childSupB),
      ]);
      notifier.onSupervisorBusy(parentB);
      throw new Error('transient DB timeout while B flipped busy');
    };
    activityB = { state: 'idle' };
    h.setSessions([
      makeSession(parentA, { activity: activityA }),
      makeSession(childSupA),
      makeSession(parentB, { activity: activityB }),
      makeSession(childSupB),
    ]);
    await notifier.onSupervisorIdle(parentB);
    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.equal(part3HookFired, true, `[${backend}] Part 3 hook must have executed mid-recovery`);
    assert.equal(
      deliveredB.includes(delB4.id),
      false,
      `[${backend}] delB4 must NOT be delivered while B flipped back to running mid-recovery`,
    );
    assert.equal(notifier.pendingCount(), 0, `[${backend}] delB4 must be evicted from pending`);
    assert.equal(notifier.hasPendingTimers(), false);
    assert.equal(notifier.hasRecoveryBacklog(), true);

    // Once B becomes idle again, delB4 delivers cleanly.
    activityB = { state: 'idle' };
    h.setSessions([
      makeSession(parentA, { activity: activityA }),
      makeSession(childSupA),
      makeSession(parentB, { activity: activityB }),
      makeSession(childSupB),
    ]);
    await notifier.onSupervisorIdle(parentB);
    await waitFor(() => deliveredB.includes(delB4.id), 10_000);
    assert.equal(deliveredB.length, 5);
    assert.equal(
      delegationEscalationAlertState(await store.requireDelegation(delB4.id)),
      'delivered',
    );
    assert.equal(notifier.pendingCount(), 0);
    assert.equal(notifier.hasPendingTimers(), false);
  });
}
