import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { PGlite } from '@electric-sql/pglite';
import type { Detail, PierEvent, Session } from '@ai-pier/core';
import type {
  PierPluginServerHost,
  PluginEventBatch,
  PluginEventWatchOptions,
  PluginOperationRecord,
  PluginPostgresDatabaseContext,
  PluginSqlExecutor,
} from '@ai-pier/core/plugin';
import { blocksReview, consumed, isSupervisorBusy } from '../src/child-round.ts';
import { callback } from '../src/callback-state.ts';
import { RecursiveDelegationEngine } from '../src/engine.ts';
import { contributeGlobalMemoryDelta } from '../src/global-memory-contributor.ts';
import { executeCoordinatorHandover } from '../src/handover.ts';
import { createMattersPlugin } from '../src/index.ts';
import { SessionReplies } from '../src/session-replies.ts';
import { MattersStore } from '../src/store.ts';
import { PostgresMattersStore } from '../src/store-postgres.ts';

function makePgliteContext(pg: PGlite, schema: string): PluginPostgresDatabaseContext {
  const makeExecutor = (runner: Pick<PGlite, 'query'>): PluginSqlExecutor => ({
    async query<TRow extends Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
      const res = await runner.query<TRow>(sql, params ? [...params] : undefined);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
  });
  return {
    driver: 'postgres',
    schema,
    query: (sql, params) => makeExecutor(pg).query(sql, params),
    transaction: (fn) => pg.transaction((tx) => fn(makeExecutor(tx))),
    ping: async () => true,
  };
}

function makeSession(id: string, activity: Session['activity'] = { state: 'idle' }): Session {
  return {
    id,
    nativeId: id,
    agent: 'codex',
    title: id,
    cwd: '/tmp/work',
    updatedAt: '2026-12-27T00:00:00.000Z',
    activity,
  } as Session;
}

function makeDetail(
  session: Session,
  turns?: Detail['turns'],
  messages: Detail['messages'] = [],
): Detail {
  return {
    session,
    messages,
    ...(turns ? { turns } : {}),
  } as Detail;
}

test('E11: SQLite & PGlite persist event_cursor symmetrically and recover delivered reviewing delegations across restart with exactly 1 callback message', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-matters-e11-'));
  const pg = new PGlite();
  t.after(async () => {
    await pg.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // 1) Symmetric cursor persistence on SQLite & PGlite
  const sqliteStore = new MattersStore(dir);
  const pgStore = new PostgresMattersStore(makePgliteContext(pg, 'matters_e11'));
  await pgStore.init();
  t.after(async () => {
    sqliteStore.close();
    await pgStore.close();
  });

  for (const store of [sqliteStore, pgStore]) {
    assert.equal(await store.getEventCursor(), undefined);
    await store.saveEventCursor({ epoch: 'epoch-1', cursor: 5 });
    assert.deepEqual(await store.getEventCursor(), { epoch: 'epoch-1', cursor: 5 });
    // Regression guard: lower cursor in same epoch must not overwrite higher cursor.
    await store.saveEventCursor({ epoch: 'epoch-1', cursor: 3 });
    assert.deepEqual(await store.getEventCursor(), { epoch: 'epoch-1', cursor: 5 });
    // Epoch change resets cleanly.
    await store.saveEventCursor({ epoch: 'epoch-2', cursor: 1 });
    assert.deepEqual(await store.getEventCursor(), { epoch: 'epoch-2', cursor: 1 });
  }

  // 2) Full restart recovery via EventStore cursor replay (exact 1 native callback send)
  const dirReplay = mkdtempSync(join(tmpdir(), 'pier-matters-e11-replay-'));
  t.after(() => rmSync(dirReplay, { recursive: true, force: true }));

  const supervisorId = 'codex.src.sup-e11';
  const childId = 'codex.src.child-e11';
  const sentMessages: Array<{ sessionId: string; requestId: string; text: string }> = [];
  const operations = new Map<string, PluginOperationRecord>();
  const eventLog: Array<{ cursor: number; event: PierEvent }> = [];
  const epoch = 'epoch-e11';
  let watchCount = 0;

  const makeHost = (): PierPluginServerHost =>
    ({
      stateDir: dirReplay,
      options: { coalesceMs: 10 },
      workspace: () => ({ id: 'local', role: 'hub' }),
      onWorkspaceChange: () => () => {},
      captureSubject: () => undefined,
      requestAs: async () => undefined,
      watchEvents(
        options: PluginEventWatchOptions,
        consume: (batch: PluginEventBatch) => void | Promise<void>,
      ) {
        watchCount += 1;
        const startCursor = options.after?.epoch === epoch ? options.after.cursor : 0;
        const matching = eventLog
          .filter((entry) => entry.cursor > startCursor)
          .map((entry) => entry.event);
        const latestCursor = eventLog.at(-1)?.cursor ?? startCursor;
        queueMicrotask(() => {
          void consume({ epoch, cursor: latestCursor, reset: false, events: matching });
        });
        return () => {};
      },
      registerAgentTool: () => {},
      registerRoutes: () => {},
      registerWebSocket: () => ({ close: () => {} }),
      issueStreamTicket: () => ({ ticket: 't', expiresAt: '' }),
      consumeStreamTicket: () => undefined,
      listDevices: async () => [],
      getWorkspaceRole: async () => 'hub',
      callDevicePlugin: async () => undefined,
      openDeviceStream: async () => {
        throw new Error('unsupported');
      },
      getRequestPrincipal: () => undefined,
      authorizeResource: async () => true,
      authorizeSession: async () => true,
      listSessionsForRequest: async () => ({
        sessions: [makeSession(supervisorId), makeSession(childId)],
        issues: [],
      }),
      listProviders: () => [],
      listRuntimeRoots: () => [],
      registerAttentionProvider: () => {},
      emitPluginEvent: () => {},
      onEvent: () => () => {},
      onHumanSend: () => () => {},
      onHumanSendLifecycle: () => () => {},
      readOperation: async (reqId: string) => operations.get(reqId),
      onSessionCreated: () => () => {},
      registerCreatePromptContributor: () => {},
      registerSendPromptContributor: () => {},
      notifyWorkspaceChange: () => {},
      listSessions: async () => ({
        sessions: [makeSession(supervisorId), makeSession(childId)],
        issues: [],
      }),
      readSession: async (sid: string) => makeDetail(makeSession(sid)),
      readSessionConfiguration: async (sid: string) => ({ session: makeSession(sid) }),
      creationCapabilities: () => ({ pierMcp: false }),
      permissionModes: () => [],
      sendSystemMessage: async (sessionId: string, text: string, requestId: string) => {
        sentMessages.push({ sessionId, requestId, text });
        const receipt = { nativeId: sessionId, sessionId, turnId: 'turn-review-1' };
        operations.set(requestId, {
          requestId,
          sessionId,
          state: 'completed',
          receipt,
        });
        return receipt;
      },
      createSession: async () => {
        throw new Error('unused');
      },
      log: () => {},
    }) as unknown as PierPluginServerHost;

  // Instance 1: deliver callback so delegation enters reviewing + phase='delivered'
  const store1 = new MattersStore(dirReplay);
  const matter = store1.createMatter({ title: 'E11 Replay Matter' });
  store1.assignSession(matter.id, { sessionId: supervisorId, role: 'coordinator' });
  const del = store1.createDelegation({
    matterId: matter.id,
    supervisorSessionId: supervisorId,
    childSessionId: childId,
    goal: 'Complete task',
    dispatchMode: 'work',
  });
  store1.transitionDelegation(del.id, {
    status: 'reviewing',
    lastChildActivity: 'idle',
    pendingCallback: true,
  });
  store1.saveEventCursor({ epoch, cursor: 1 });
  const host1 = makeHost();
  const engine1 = new RecursiveDelegationEngine(store1, host1, { coalesceMs: 10 });
  await engine1.flushSupervisor(supervisorId);
  assert.equal(sentMessages.length, 1);
  const delivered = store1.requireDelegation(del.id);
  assert.equal(delivered.status, 'reviewing');
  assert.equal(callback(delivered).delivery?.phase, 'delivered');
  const deliveredRequestId = callback(delivered).delivery!.requestId;
  engine1.close();
  store1.close();

  // Supervisor finishes review turn in EventStore while Matters is down.
  eventLog.push({
    cursor: 2,
    event: {
      cursor: 2,
      type: 'turn.completed',
      sessionId: supervisorId,
      agent: 'codex',
      source: 'native',
      observedAt: '2026-12-27T00:01:00.000Z',
      requestId: deliveredRequestId,
      turnId: 'turn-review-1',
    },
  });

  // Instance 2: restart plugin; watchEvents replays cursor=2 from persisted cursor=1.
  const plugin = createMattersPlugin({ coalesceMs: 10 });
  const handle = await plugin.server!(makeHost());
  await new Promise((r) => setTimeout(r, 30));
  await handle?.close?.();

  const verifyStore = new MattersStore(dirReplay);
  t.after(() => verifyStore.close());
  assert.equal(verifyStore.requireDelegation(del.id).status, 'completed');
  assert.deepEqual(verifyStore.getEventCursor(), { epoch, cursor: 2 });
  assert.equal(sentMessages.length, 1, 'native callback message count must remain strictly 1');
  assert.ok(watchCount >= 1);

  // 3) Authoritative (requestId, turnId) recovery when EventStore replay is absent,
  //    plus strict anti-guessing check when supervisor is idle without matching terminal turn.
  const dirAuth = mkdtempSync(join(tmpdir(), 'pier-matters-e11-auth-'));
  t.after(() => rmSync(dirAuth, { recursive: true, force: true }));
  const authStore = new MattersStore(dirAuth);
  t.after(() => authStore.close());
  const authMatter = authStore.createMatter({ title: 'E11 Auth Matter' });
  const dMatch = authStore.createDelegation({
    matterId: authMatter.id,
    supervisorSessionId: supervisorId,
    childSessionId: 'codex.src.child-auth-1',
    goal: 'Match turn',
    dispatchMode: 'work',
  });
  const dUnmatched = authStore.createDelegation({
    matterId: authMatter.id,
    supervisorSessionId: 'codex.src.sup-idle-no-turn',
    childSessionId: 'codex.src.child-auth-2',
    goal: 'No matching turn',
    dispatchMode: 'work',
  });
  authStore.transitionDelegation(dMatch.id, { status: 'reviewing', pendingCallback: true });
  authStore.transitionDelegation(dUnmatched.id, { status: 'reviewing', pendingCallback: true });

  const authSends: string[] = [];
  const authHost = {
    ...makeHost(),
    stateDir: dirAuth,
    listSessions: async () => ({
      sessions: [
        makeSession(supervisorId),
        makeSession('codex.src.sup-idle-no-turn'),
        makeSession('codex.src.child-auth-1'),
        makeSession('codex.src.child-auth-2'),
      ],
      issues: [],
    }),
    sendSystemMessage: async (sessionId: string, _text: string, requestId: string) => {
      authSends.push(sessionId);
      const turnId = sessionId === supervisorId ? 'turn-auth-done' : 'turn-still-running';
      return { nativeId: sessionId, sessionId, turnId };
    },
    readSession: async (sid: string) => {
      if (sid === supervisorId) {
        return makeDetail(makeSession(sid, { state: 'idle' }), [
          { id: 'turn-auth-done', status: 'completed' } as NonNullable<Detail['turns']>[number],
        ]);
      }
      // Idle supervisor, but turn-still-running is NOT completed — must NOT guess completion.
      return makeDetail(makeSession(sid, { state: 'idle' }), [
        { id: 'turn-other-newer', status: 'completed' } as NonNullable<Detail['turns']>[number],
      ]);
    },
  } as unknown as PierPluginServerHost;

  const authEngine1 = new RecursiveDelegationEngine(authStore, authHost, { coalesceMs: 10 });
  await authEngine1.flushSupervisor(supervisorId);
  await authEngine1.flushSupervisor('codex.src.sup-idle-no-turn');
  authEngine1.close();
  assert.equal(authSends.length, 2);

  // Fresh engine instance calls recoverCallbacks()
  const authEngine2 = new RecursiveDelegationEngine(authStore, authHost, { coalesceMs: 10 });
  await authEngine2.recoverCallbacks();
  authEngine2.close();

  assert.equal(authStore.requireDelegation(dMatch.id).status, 'completed');
  assert.equal(
    authStore.requireDelegation(dUnmatched.id).status,
    'reviewing',
    'must never guess completion from idle state or another newer turn',
  );
  assert.equal(authSends.length, 2, 'must never resend callbacks during recovery');
});

test('E13: coordinator handover snapshots globalMemoryRevision before card construction and preserves concurrent rev=4 delta + truncation safety', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-matters-e13-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = new MattersStore(dir);
  t.after(() => store.close());

  const matter = store.createMatter({ title: 'E13 Handover Matter' });
  store.assignSession(matter.id, { sessionId: 'codex.src.old-coord', role: 'coordinator' });
  store.assignSession(matter.id, { sessionId: 'codex.src.new-coord', role: 'member' });

  // Seed global memories up to rev=3
  store.upsertGlobalMemory({
    key: 'g-rev1',
    title: 'Rev1',
    content: 'Rule 1',
    audience: 'coordinators',
  });
  store.upsertGlobalMemory({
    key: 'g-rev2',
    title: 'Rev2',
    content: 'Rule 2',
    audience: 'coordinators',
  });
  store.upsertGlobalMemory({
    key: 'g-rev3',
    title: 'Rev3',
    content: 'Rule 3',
    audience: 'coordinators',
  });
  assert.equal(store.getGlobalMemoryRevision(), 3);

  let injectedDuringSend = false;
  const host = {
    listSessions: async () => ({
      sessions: [makeSession('codex.src.old-coord'), makeSession('codex.src.new-coord')],
      issues: [],
    }),
    sendSystemMessage: async (sessionId: string) => {
      if (sessionId === 'codex.src.new-coord' && !injectedDuringSend) {
        injectedDuringSend = true;
        // Concurrent mutation arrives while handover card (built at rev=3) is in flight!
        store.upsertGlobalMemory({
          key: 'g-rev4',
          title: 'Rev4 Concurrent',
          content: 'Critical rule added mid-handover',
          audience: 'coordinators',
        });
        assert.equal(store.getGlobalMemoryRevision(), 4);
      }
      return { nativeId: sessionId, sessionId };
    },
    emitPluginEvent: () => {},
    notifyWorkspaceChange: () => {},
    log: () => {},
  } as unknown as PierPluginServerHost;

  await executeCoordinatorHandover({ store, host }, matter.id, {
    toSessionId: 'codex.src.new-coord',
  });

  // Watermark MUST stay at 3, NEVER jump to 4.
  const syncAfterHandover = store.getSessionGlobalMemorySync('codex.src.new-coord');
  assert.equal(syncAfterHandover?.seenRevision, 3);

  // Next turn MUST receive rev=4 delta!
  const newBinding = store.getBinding('codex.src.new-coord')!;
  const delta = await contributeGlobalMemoryDelta({
    store,
    host,
    binding: newBinding,
    matter,
    sessionId: 'codex.src.new-coord',
    text: 'Continue the work.',
    requestId: 'req-next-turn',
  });
  assert.ok(delta.text.includes('<pier-global-memory-updates>'));
  assert.ok(delta.text.includes('g-rev4'));
  assert.ok(!delta.text.includes('g-rev3'));

  // Truncation safety: when maxCardChars forces truncation of global_memory_keys,
  // omitted revisions must NOT be marked seen.
  for (let i = 5; i <= 25; i++) {
    store.upsertGlobalMemory({
      key: `global-long-key-name-number-${String(i).padStart(2, '0')}`,
      title: `Long Global ${i}`,
      content: `Content ${i}`,
      audience: 'coordinators',
    });
  }
  const latestRev = store.getGlobalMemoryRevision();
  assert.equal(latestRev, 25);
  store.assignSession(matter.id, { sessionId: 'codex.src.coord-3', role: 'member' });
  await executeCoordinatorHandover({ store, host }, matter.id, {
    toSessionId: 'codex.src.coord-3',
    maxCardChars: 800,
  });
  const syncTruncated = store.getSessionGlobalMemorySync('codex.src.coord-3');
  assert.ok(
    (syncTruncated?.seenRevision ?? 0) < latestRev,
    `expected truncated handover watermark < ${latestRev}, got ${syncTruncated?.seenRevision}`,
  );
});

test('E28: 500 pending callbacks cap per-batch claim to 32 and bound detail read concurrency <= 6 until all 500 finish', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-matters-e28-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = new MattersStore(dir);
  t.after(() => store.close());

  const supervisorId = 'codex.src.sup-500';
  const matter = store.createMatter({ title: 'E28 Burst 500' });
  store.assignSession(matter.id, { sessionId: supervisorId, role: 'coordinator' });

  const total = 500;
  const sessions: Session[] = [makeSession(supervisorId)];
  for (let i = 0; i < total; i++) {
    const childId = `codex.src.child-${String(i).padStart(3, '0')}`;
    sessions.push(makeSession(childId));
    const d = store.createDelegation({
      matterId: matter.id,
      supervisorSessionId: supervisorId,
      childSessionId: childId,
      goal: `Task ${i}`,
      dispatchMode: 'work',
    });
    store.transitionDelegation(d.id, {
      status: 'reviewing',
      lastChildActivity: 'idle',
      pendingCallback: true,
    });
  }

  let activeReads = 0;
  let peakReads = 0;
  let totalReadCalls = 0;
  const batchSizes: number[] = [];
  let turnCounter = 0;

  const host = {
    listSessions: async () => ({ sessions, issues: [] }),
    readSession: async (sessionId: string) => {
      const isChild = sessionId !== supervisorId;
      if (isChild) {
        activeReads += 1;
        totalReadCalls += 1;
        if (activeReads > peakReads) peakReads = activeReads;
      }
      await new Promise((r) => setTimeout(r, 2));
      if (isChild) {
        activeReads -= 1;
      }
      return makeDetail(
        makeSession(sessionId),
        [{ id: 't1', status: 'completed' } as NonNullable<Detail['turns']>[number]],
        [
          {
            id: 'm1',
            role: 'assistant',
            text: `Done ${sessionId}`,
            turnId: 't1',
          } as Detail['messages'][number],
        ],
      );
    },
    readOperation: async () => undefined,
    sendSystemMessage: async (sessionId: string, text: string, _requestId: string) => {
      const count = (text.match(/delegationId=/g) ?? []).length;
      batchSizes.push(count);
      turnCounter += 1;
      return { nativeId: sessionId, sessionId, turnId: `sup-turn-${turnCounter}` };
    },
    emitPluginEvent: () => {},
    notifyWorkspaceChange: () => {},
    log: () => {},
  } as unknown as PierPluginServerHost;

  const engine = new RecursiveDelegationEngine(store, host, { coalesceMs: 5 });
  t.after(() => engine.close());

  // Drive batches until all 500 pending callbacks are delivered & completed.
  let rounds = 0;
  while (rounds < 20) {
    const remaining = store.listDelegations({
      supervisorSessionId: supervisorId,
      onlyPendingCallbacks: true,
    });
    if (remaining.length === 0) break;
    rounds += 1;
    const readsBefore = totalReadCalls;
    await engine.flushSupervisor(supervisorId);
    const readsThisBatch = totalReadCalls - readsBefore;
    assert.ok(readsThisBatch <= 32, `expected <= 32 detail reads per batch, got ${readsThisBatch}`);
    // Simulate supervisor finishing this review turn so it becomes idle for next batch.
    await engine.handleEvent({
      cursor: rounds,
      type: 'turn.completed',
      sessionId: supervisorId,
      agent: 'codex',
      source: 'native',
      observedAt: new Date().toISOString(),
      turnId: `sup-turn-${turnCounter}`,
    });
  }

  assert.ok(peakReads <= 6, `expected peak detail read concurrency <= 6, got ${peakReads}`);
  assert.ok(
    batchSizes.length === Math.ceil(total / 32),
    `expected ${Math.ceil(total / 32)} batches, got ${batchSizes.length}`,
  );
  assert.ok(batchSizes.every((n) => n > 0 && n <= 32));
  assert.equal(
    batchSizes.reduce((a, b) => a + b, 0),
    total,
  );
  const completedCount = store
    .listDelegations({ supervisorSessionId: supervisorId })
    .filter((d) => d.status === 'completed').length;
  assert.equal(completedCount, total);
});

test('E23 (Matters): bare waiting-approval and waiting-input without waiting[] prevent premature supervisor wake and block child review', async (t) => {
  // Pure predicate checks
  assert.equal(isSupervisorBusy({ state: 'waiting-approval' }), true);
  assert.equal(isSupervisorBusy({ state: 'waiting-input' }), true);
  assert.equal(isSupervisorBusy({ state: 'waiting-input', waiting: [] }), true);
  assert.equal(isSupervisorBusy({ state: 'idle' }), false);
  assert.equal(blocksReview({ state: 'waiting-approval' }), true);
  assert.equal(blocksReview({ state: 'waiting-input' }), true);

  const dir = mkdtempSync(join(tmpdir(), 'pier-matters-e23-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = new MattersStore(dir);
  t.after(() => store.close());

  const supId = 'codex.src.sup-wait-input';
  const childId = 'codex.src.child-done';
  const matter = store.createMatter({ title: 'E23 Bare Waiting Matter' });
  const del = store.createDelegation({
    matterId: matter.id,
    supervisorSessionId: supId,
    childSessionId: childId,
    goal: 'Check waiting-input',
    dispatchMode: 'work',
  });
  store.transitionDelegation(del.id, {
    status: 'reviewing',
    lastChildActivity: 'idle',
    pendingCallback: true,
  });

  let supervisorActivity: Session['activity'] = { state: 'waiting-input' };
  let sendCount = 0;
  const host = {
    listSessions: async () => ({
      sessions: [makeSession(supId, supervisorActivity), makeSession(childId)],
      issues: [],
    }),
    readSession: async (sid: string) => makeDetail(makeSession(sid)),
    readOperation: async () => undefined,
    sendSystemMessage: async (sid: string) => {
      sendCount += 1;
      return { nativeId: sid, sessionId: sid };
    },
    emitPluginEvent: () => {},
    notifyWorkspaceChange: () => {},
    log: () => {},
  } as unknown as PierPluginServerHost;

  const engine = new RecursiveDelegationEngine(store, host, { coalesceMs: 10 });
  t.after(() => engine.close());

  // Bare waiting-input (no waiting[]) must NOT wake supervisor
  await engine.flushSupervisor(supId);
  assert.equal(sendCount, 0);

  // Bare waiting-approval (no waiting[]) must NOT wake supervisor
  supervisorActivity = { state: 'waiting-approval' };
  await engine.flushSupervisor(supId);
  assert.equal(sendCount, 0);

  // Once idle, supervisor wakes cleanly
  supervisorActivity = { state: 'idle' };
  await engine.flushSupervisor(supId);
  assert.equal(sendCount, 1);
});

test('R1 P1-1: SQLite write failure during EventStore terminal replay rejects without advancing event_cursor, then replays cleanly after recovery', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-matters-r1-p1-1-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const supervisorId = 'codex.src.sup-r1-p1-1';
  const childId = 'codex.src.child-r1-p1-1';
  const epoch = 'epoch-r1-p1-1';

  // Seed delivered reviewing delegation & persisted cursor=1
  const seedStore = new MattersStore(dir);
  const matter = seedStore.createMatter({ title: 'R1 P1-1 Replay Failure' });
  seedStore.assignSession(matter.id, { sessionId: supervisorId, role: 'coordinator' });
  const del = seedStore.createDelegation({
    matterId: matter.id,
    supervisorSessionId: supervisorId,
    childSessionId: childId,
    goal: 'Verify cursor atomicity on replay failure',
    dispatchMode: 'work',
  });
  seedStore.transitionDelegation(del.id, {
    status: 'reviewing',
    lastChildActivity: 'idle',
    pendingCallback: true,
  });
  seedStore.saveEventCursor({ epoch, cursor: 1 });

  let deliveredRequestId = '';
  const seedHost = {
    stateDir: dir,
    options: { coalesceMs: 10 },
    listSessions: async () => ({
      sessions: [makeSession(supervisorId), makeSession(childId)],
      issues: [],
    }),
    readSession: async (sid: string) => makeDetail(makeSession(sid)),
    readOperation: async () => undefined,
    sendSystemMessage: async (sid: string, _text: string, requestId: string) => {
      deliveredRequestId = requestId;
      return { nativeId: sid, sessionId: sid, turnId: 'turn-r1-p1-1' };
    },
    emitPluginEvent: () => {},
    notifyWorkspaceChange: () => {},
    log: () => {},
  } as unknown as PierPluginServerHost;
  const seedEngine = new RecursiveDelegationEngine(seedStore, seedHost, { coalesceMs: 10 });
  await seedEngine.flushSupervisor(supervisorId);
  seedEngine.close();
  seedStore.close();
  assert.ok(deliveredRequestId);

  // Inject a SQLite trigger that aborts updates to `matter_delegations` (simulating transient write failure).
  const rawDb = new DatabaseSync(join(dir, 'matters.sqlite'));
  rawDb.exec(`
    CREATE TRIGGER fail_delegation_update
    BEFORE UPDATE ON matter_delegations
    BEGIN
      SELECT RAISE(ABORT, 'injected_write_fail');
    END;
  `);

  const terminalEvent: PierEvent = {
    cursor: 9,
    type: 'turn.completed',
    sessionId: supervisorId,
    agent: 'codex',
    source: 'native',
    observedAt: '2026-12-27T04:00:00.000Z',
    requestId: deliveredRequestId,
    turnId: 'turn-r1-p1-1',
  };

  let capturedConsume: ((batch: PluginEventBatch) => void | Promise<void>) | undefined;
  let observedAfterCursor: number | undefined;
  const makeReplayHost = (): PierPluginServerHost =>
    ({
      stateDir: dir,
      options: { coalesceMs: 10 },
      workspace: () => ({ id: 'local', role: 'hub' }),
      onWorkspaceChange: () => () => {},
      captureSubject: () => undefined,
      requestAs: async () => undefined,
      watchEvents(
        options: PluginEventWatchOptions,
        consume: (batch: PluginEventBatch) => void | Promise<void>,
      ) {
        observedAfterCursor = options.after?.cursor;
        capturedConsume = consume;
        return () => {};
      },
      registerAgentTool: () => {},
      registerRoutes: () => {},
      registerWebSocket: () => ({ close: () => {} }),
      issueStreamTicket: () => ({ ticket: 't', expiresAt: '' }),
      consumeStreamTicket: () => undefined,
      listDevices: async () => [],
      getWorkspaceRole: async () => 'hub',
      callDevicePlugin: async () => undefined,
      openDeviceStream: async () => {
        throw new Error('unsupported');
      },
      getRequestPrincipal: () => undefined,
      authorizeResource: async () => true,
      authorizeSession: async () => true,
      listSessionsForRequest: async () => ({
        sessions: [makeSession(supervisorId), makeSession(childId)],
        issues: [],
      }),
      listProviders: () => [],
      listRuntimeRoots: () => [],
      registerAttentionProvider: () => {},
      emitPluginEvent: () => {},
      onEvent: () => () => {},
      onHumanSend: () => () => {},
      onHumanSendLifecycle: () => () => {},
      readOperation: async () => undefined,
      onSessionCreated: () => () => {},
      registerCreatePromptContributor: () => {},
      registerSendPromptContributor: () => {},
      notifyWorkspaceChange: () => {},
      listSessions: async () => ({
        sessions: [makeSession(supervisorId), makeSession(childId)],
        issues: [],
      }),
      readSession: async (sid: string) => makeDetail(makeSession(sid)),
      readSessionConfiguration: async (sid: string) => ({ session: makeSession(sid) }),
      creationCapabilities: () => ({ pierMcp: false }),
      permissionModes: () => [],
      sendSystemMessage: async (sid: string) => ({ nativeId: sid, sessionId: sid }),
      createSession: async () => {
        throw new Error('unused');
      },
      log: () => {},
    }) as unknown as PierPluginServerHost;

  const plugin1 = createMattersPlugin({ coalesceMs: 10 });
  const handle1 = await plugin1.server!(makeReplayHost());
  assert.equal(observedAfterCursor, 1);
  assert.ok(capturedConsume);

  // Replay batch MUST reject when DB write fails, and event_cursor MUST NOT advance!
  await assert.rejects(
    () =>
      Promise.resolve(
        capturedConsume!({ epoch, cursor: 9, reset: false, events: [terminalEvent] }),
      ),
    /injected_write_fail/,
  );
  await handle1?.close?.();

  const checkAfterFailure = new MattersStore(dir);
  assert.deepEqual(checkAfterFailure.getEventCursor(), { epoch, cursor: 1 });
  assert.equal(checkAfterFailure.requireDelegation(del.id).status, 'reviewing');
  checkAfterFailure.close();

  // Clear injected failure and restart: replay from cursor=1 completes the delegation & advances cursor to 9.
  rawDb.exec('DROP TRIGGER fail_delegation_update;');
  rawDb.close();

  const plugin2 = createMattersPlugin({ coalesceMs: 10 });
  const handle2 = await plugin2.server!(makeReplayHost());
  assert.equal(observedAfterCursor, 1);
  await capturedConsume!({ epoch, cursor: 9, reset: false, events: [terminalEvent] });
  await handle2?.close?.();

  const checkAfterRecovery = new MattersStore(dir);
  t.after(() => checkAfterRecovery.close());
  assert.deepEqual(checkAfterRecovery.getEventCursor(), { epoch, cursor: 9 });
  assert.equal(checkAfterRecovery.requireDelegation(del.id).status, 'completed');
});

test('R1 P1-5: a busy-phase child that becomes running again never starves an unrelated ready delegation B', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-matters-r1-p1-5-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = new MattersStore(dir);
  t.after(() => store.close());

  const supId = 'codex.src.sup-r1-p1-5';
  const childA = 'codex.src.child-a-busy';
  const childB = 'codex.src.child-b-ready';
  const matter = store.createMatter({ title: 'R1 P1-5 Anti-Starvation' });
  store.assignSession(matter.id, { sessionId: supId, role: 'coordinator' });

  const delA = store.createDelegation({
    matterId: matter.id,
    supervisorSessionId: supId,
    childSessionId: childA,
    goal: 'Child A enters busy then resumes running',
    dispatchMode: 'work',
  });
  store.transitionDelegation(delA.id, {
    status: 'reviewing',
    lastChildActivity: 'idle',
    pendingCallback: true,
  });

  // First flush fails with `send_in_progress` so A enters `delivery.phase='busy'`.
  let childAActivity: Session['activity'] = { state: 'idle' };
  let failBusyOnce = true;
  const sentTexts: string[] = [];
  const host = {
    listSessions: async () => ({
      sessions: [
        makeSession(supId, { state: 'idle' }),
        makeSession(childA, childAActivity),
        makeSession(childB, { state: 'idle' }),
      ],
      issues: [],
    }),
    readSession: async (sid: string) =>
      makeDetail(makeSession(sid, sid === childA ? childAActivity : { state: 'idle' })),
    readOperation: async () => undefined,
    sendSystemMessage: async (sid: string, text: string) => {
      if (failBusyOnce) {
        failBusyOnce = false;
        const { PierError } = await import('@ai-pier/core');
        throw new PierError('send_in_progress', 'Supervisor busy', 409);
      }
      sentTexts.push(text);
      return { nativeId: sid, sessionId: sid, turnId: 'turn-b-delivered' };
    },
    emitPluginEvent: () => {},
    notifyWorkspaceChange: () => {},
    log: () => {},
  } as unknown as PierPluginServerHost;

  const engine1 = new RecursiveDelegationEngine(store, host, {
    coalesceMs: 5,
    transientRetryBaseMs: 5000,
  });
  await engine1.flushSupervisor(supId);
  engine1.close();
  assert.equal(callback(store.requireDelegation(delA.id)).delivery?.phase, 'busy');

  // Now A becomes `running` again, while unrelated child B finishes and is ready for callback.
  childAActivity = { state: 'running' };
  const delB = store.createDelegation({
    matterId: matter.id,
    supervisorSessionId: supId,
    childSessionId: childB,
    goal: 'Child B ready for immediate callback',
    dispatchMode: 'work',
  });
  store.transitionDelegation(delB.id, {
    status: 'reviewing',
    lastChildActivity: 'idle',
    pendingCallback: true,
  });

  // Fresh engine recovers & flushes: B MUST be delivered immediately without being starved by A.
  const engine2 = new RecursiveDelegationEngine(store, host, { coalesceMs: 5 });
  t.after(() => engine2.close());
  await engine2.recoverCallbacks();
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(sentTexts.length, 1, 'ready delegation B must be delivered instead of starved');
  assert.ok(sentTexts[0]!.includes(delB.id), 'callback envelope must include delegation B');
  assert.ok(!sentTexts[0]!.includes(delA.id), 'running child A must not be included in callback');
  assert.equal(callback(store.requireDelegation(delB.id)).delivery?.phase, 'delivered');
});

test('R1 P2-1: SessionReplies logs digest_timeout (not masked by digest_aborted) and bounds unsettled underlying reads <= 6', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-matters-r1-p2-1-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new MattersStore(dir);
  t.after(() => store.close());

  const warnings: Array<{ msg: string; fields?: Record<string, unknown> }> = [];
  let inFlightUnderlying = 0;
  let peakUnderlying = 0;
  const resolvers: Array<() => void> = [];

  const host = {
    readSession: async (sid: string) => {
      inFlightUnderlying += 1;
      if (inFlightUnderlying > peakUnderlying) peakUnderlying = inFlightUnderlying;
      // Hang longer than timeoutMs without supporting native cancellation
      await new Promise<void>((resolve) => {
        resolvers.push(resolve);
      });
      inFlightUnderlying -= 1;
      return makeDetail(makeSession(sid));
    },
    log: (level: string, msg: string, fields?: Record<string, unknown>) => {
      if (level === 'warn') warnings.push({ msg, fields });
    },
  } as unknown as PierPluginServerHost;

  const replies = new SessionReplies(store, host, () => false);
  const ids = Array.from({ length: 12 }, (_, i) => `codex.src.hang-${i}`);
  const results = await replies.readMany(ids, { concurrency: 6, timeoutMs: 25 });

  assert.equal(results.length, 12);
  assert.ok(results.every((r) => r === undefined));
  assert.ok(
    peakUnderlying <= 6,
    `unsettled underlying readSession fan-out must stay <= 6, got ${peakUnderlying}`,
  );
  const timeoutLogs = warnings.filter(
    (w) => w.msg === 'pier.matters.digest_unavailable' && w.fields?.code === 'digest_timeout',
  );
  assert.ok(
    timeoutLogs.length >= 6,
    `expected digest_timeout warning logs (not masked by digest_aborted), got ${timeoutLogs.length}`,
  );

  // Clean up dangling test promises
  for (const r of resolvers) r();
});

test('R2 P1-C: stale running detail snapshot arriving after turn.completed never overwrites idle cache or blocks callback delivery', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-matters-r2-p1-c-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = new MattersStore(dir);
  t.after(() => store.close());

  const supId = 'codex.src.sup-r2-p1-c';
  const childId = 'codex.src.child-r2-p1-c';
  const matter = store.createMatter({ title: 'R2 P1-C Stale Detail Seq Guard' });
  store.assignSession(matter.id, { sessionId: supId, role: 'coordinator' });
  const del = store.createDelegation({
    matterId: matter.id,
    supervisorSessionId: supId,
    childSessionId: childId,
    goal: 'Do not overwrite idle with stale running detail',
    dispatchMode: 'work',
  });
  store.transitionDelegation(del.id, {
    status: 'reviewing',
    lastChildActivity: 'idle',
    pendingCallback: true,
  });

  let releaseStaleRead!: () => void;
  let readStarted!: () => void;
  const readStartedPromise = new Promise<void>((r) => {
    readStarted = r;
  });
  let readAttempt = 0;
  let sendCount = 0;

  const host = {
    listSessions: async () => ({
      sessions: [makeSession(supId, { state: 'idle' }), makeSession(childId, { state: 'idle' })],
      issues: [],
    }),
    readSession: async (sid: string) => {
      readAttempt += 1;
      if (sid === childId && readAttempt === 1) {
        readStarted();
        await new Promise<void>((resolve) => {
          releaseStaleRead = resolve;
        });
        // Late stale detail snapshot still claims `running` even though turn.completed already arrived!
        return makeDetail(makeSession(sid, { state: 'running' }));
      }
      return makeDetail(makeSession(sid, { state: 'idle' }));
    },
    readOperation: async () => undefined,
    sendSystemMessage: async (sid: string) => {
      sendCount += 1;
      return { nativeId: sid, sessionId: sid, turnId: 'turn-r2-p1-c' };
    },
    emitPluginEvent: () => {},
    notifyWorkspaceChange: () => {},
    log: () => {},
  } as unknown as PierPluginServerHost;

  const engine = new RecursiveDelegationEngine(store, host, { coalesceMs: 10 });
  t.after(() => engine.close());

  // Start flushing supervisor; child detail read begins and pauses mid-flight.
  const flushPromise = engine.flushSupervisor(supId);
  await readStartedPromise;

  // While the stale detail read is in-flight, child emits `turn.completed` (bumping sessionEventSeq & setting idle).
  await engine.handleEvent({
    cursor: 1,
    type: 'turn.completed',
    sessionId: childId,
    agent: 'codex',
    source: 'native',
    observedAt: '2026-12-27T04:20:00.000Z',
    turnId: 'child-turn-done',
  });

  // Release stale detail returning `running`: must NOT overwrite idle cache or block callback!
  releaseStaleRead();
  await flushPromise;

  assert.equal(
    sendCount,
    1,
    'callback must deliver once without being blocked by stale running detail',
  );
  const updated = store.requireDelegation(del.id);
  assert.equal(updated.pendingCallback, false);
  assert.equal(callback(updated).delivery?.phase, 'delivered');
});

test('E10: queued human input X steered via sendNow attempt S merges by submissionId and consumes cleanly once', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'matters-e10-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new MattersStore(dir);
  t.after(() => store.close());

  const supId = 'codex.src.e10-sup';
  const childId = 'codex.src.e10-child';
  const matter = store.createMatter({ title: 'E10 Matter' });
  store.assignSession(matter.id, { sessionId: supId, role: 'coordinator' });
  store.assignSession(matter.id, { sessionId: childId, role: 'member' });
  const del = store.createDelegation({
    matterId: matter.id,
    supervisorSessionId: supId,
    childSessionId: childId,
    goal: 'Handle queued sendNow steer submission identity',
    dispatchMode: 'work',
  });

  const originalRequestId = 'req-queue-X';
  const steerAttemptId = 'req-steer-S';
  let reviewCallbacks = 0;

  const childDetail: Detail = {
    session: {
      id: childId,
      nativeId: 'e10-child',
      agent: 'codex',
      source: 'native',
      cwd: dir,
      title: 'Child',
      updatedAt: '2026-12-27T05:40:00.000Z',
      activity: { state: 'idle' },
    },
    access: { mode: 'reply' },
    messages: [
      {
        id: 'm-user-s',
        role: 'user',
        text: 'Please also verify edge case',
        turnId: 'turn-T1',
        sourceMessageId: steerAttemptId,
      },
      {
        id: 'm-asst-s',
        role: 'assistant',
        text: 'Verified edge case cleanly.',
        turnId: 'turn-T1',
      },
    ],
    turns: [{ id: 'turn-T1', status: 'completed' }],
  } as unknown as Detail;

  const supSession = makeSession(supId, { state: 'idle' });
  const host = {
    listSessions: async () => ({
      sessions: [supSession, childDetail.session],
      issues: [],
    }),
    readSession: async (id: string) =>
      id === childId ? childDetail : id === supId ? makeDetail(supSession) : undefined,
    readOperation: async () => undefined,
    sendSystemMessage: async (sid: string) => {
      reviewCallbacks += 1;
      return {
        sessionId: sid,
        nativeId: sid,
        turnId: 'sup-turn-1',
      };
    },
    emitPluginEvent: () => {},
    notifyWorkspaceChange: () => {},
    log: () => {},
  } as unknown as PierPluginServerHost;

  const engine = new RecursiveDelegationEngine(store, host, { coalesceMs: 10 });
  t.after(() => engine.close());

  // 1. Human queues message X while child is running.
  await engine.handleHumanSendLifecycle({
    sessionId: childId,
    requestId: originalRequestId,
    submissionId: originalRequestId,
    principalId: 'user-a',
    phase: 'dispatching',
    delivery: 'queue',
    textPreview: 'Please also verify edge case',
  });
  await engine.handleHumanSendLifecycle({
    sessionId: childId,
    requestId: originalRequestId,
    submissionId: originalRequestId,
    principalId: 'user-a',
    phase: 'delivered',
    delivery: 'queue',
    receipt: {
      sessionId: childId,
      nativeId: 'e10-child',
      clientMessageId: originalRequestId,
      queued: true,
      queuedId: 'q-e10-1',
    },
  });

  // 2. Transient pre-delivery steer rejection leaves X intact in the queue (must NOT mark X failed).
  await engine.handleHumanSendLifecycle({
    sessionId: childId,
    requestId: 'req-steer-transient',
    submissionId: originalRequestId,
    principalId: 'user-a',
    phase: 'failed',
    code: 'turn_not_active',
  });
  let inputs = store.listDelegationInputs(del.id);
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0]?.requestId, originalRequestId);
  assert.equal(inputs[0]?.state, 'delivered');
  assert.equal(inputs[0]?.queuedId, 'q-e10-1');

  // 3. sendNow steers with deterministic attempt ID S carrying stable submissionId X.
  await engine.handleHumanSendLifecycle({
    sessionId: childId,
    requestId: steerAttemptId,
    submissionId: originalRequestId,
    principalId: 'user-a',
    phase: 'dispatching',
    delivery: 'steer',
    textPreview: 'Please also verify edge case',
  });
  await engine.handleHumanSendLifecycle({
    sessionId: childId,
    requestId: steerAttemptId,
    submissionId: originalRequestId,
    principalId: 'user-a',
    phase: 'delivered',
    delivery: 'steer',
    receipt: {
      sessionId: childId,
      nativeId: 'e10-child',
      turnId: 'turn-T1',
      clientMessageId: steerAttemptId,
    },
  });

  // Must merge in-place onto single submission X (zero duplicate S input) with clientMessageId = S.
  inputs = store.listDelegationInputs(del.id);
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0]?.requestId, originalRequestId);
  assert.equal(inputs[0]?.clientMessageId, steerAttemptId);
  assert.equal(inputs[0]?.turnId, 'turn-T1');
  assert.equal(inputs[0]?.queuedId, undefined);
  assert.equal(consumed(inputs[0]!, childDetail), true);

  // 4. Child turn completes -> input X is consumed, delegation transitions to reviewing and fires 1 callback.
  await engine.handleEvent({
    cursor: 10,
    type: 'turn.completed',
    sessionId: childId,
    agent: 'codex',
    source: 'native',
    observedAt: '2026-12-27T05:40:05.000Z',
    turnId: 'turn-T1',
  });
  await engine.flushSupervisor(supId);

  assert.equal(store.listDelegationInputs(del.id).length, 0);
  assert.equal(store.requireDelegation(del.id).status, 'reviewing');
  assert.equal(reviewCallbacks, 1);
});
