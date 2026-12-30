import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { Activity, Detail, Message, PierEvent, Session, TurnSummary } from '@ai-pier/core';
import type {
  PierPluginServerHost,
  PluginPostgresDatabaseContext,
  PluginSqlExecutor,
} from '@ai-pier/core/runtime';
import { callback } from '../src/callback-state.ts';
import { reviewOutput } from '../src/child-round.ts';
import { parseValidMatterTimestampMs } from '../src/delegation-precedence.ts';
import { RecursiveDelegationEngine } from '../src/engine.ts';
import { MemberAnomalyNotifier } from '../src/member-anomaly-notifier.ts';
import type { MatterMemoryEntry, MatterWorkspaceSnapshot } from '../src/model.ts';
import { PostgresMattersStore } from '../src/store-postgres.ts';
import { MattersStore, type MatterMemoryStore } from '../src/store.ts';
import type { MattersStoreLike } from '../src/store-types.ts';
import {
  compactWorkspaceSnapshot,
  WorkspaceSnapshotCache,
} from '../src/workspace-snapshot-cache.ts';

const T0 = '2026-12-30T17:00:00.000Z';
const T1 = '2026-12-30T17:10:00.000Z';
const T2 = '2026-12-30T18:30:00.000Z';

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
    schema: 'public',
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
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for condition');
}

function makeSession(
  id: string,
  title = id,
  state: Session['activity']['state'] = 'idle',
  updatedAt = T0,
): Session {
  return {
    id,
    nativeId: id,
    agent: 'claude',
    title,
    cwd: '/tmp/pier-track101-r2',
    activity: { state },
    updatedAt,
  };
}

async function createDualStore(
  t: TestContext,
  backend: 'sqlite' | 'pglite',
  customMemoryStore?: MatterMemoryStore,
) {
  const dir = await mkdtemp(join(tmpdir(), `pier-r2-${backend}-`));
  let pg: PGlite | undefined;
  let store: MattersStoreLike;
  if (backend === 'sqlite') {
    store = new MattersStore(dir, customMemoryStore);
  } else {
    pg = new PGlite();
    const pgStore = new PostgresMattersStore(createPGliteContext(pg), customMemoryStore);
    await pgStore.init();
    store = pgStore;
  }
  t.after(async () => {
    await store.close();
    if (pg) await pg.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, pg, store };
}

// ---------------------------------------------------------------------------
// 1. R2 P0: Late turn.completed(t-4) & timestamp-less old turn after consecutive tool rounds
// ---------------------------------------------------------------------------

for (const backend of ['sqlite', 'pglite'] as const) {
  test(`R2 #1 [P0][${backend}]: consecutive tool rounds block late turn.completed(t-4), timestamp-less old turns, and already-reviewed t-1`, async (t) => {
    const { store } = await createDualStore(t, backend);
    const matter = await store.createMatter({ title: 'R2 Consecutive Tool Guard' });
    await store.assignSession(matter.id, { sessionId: 'sup', role: 'coordinator' });
    await store.assignSession(matter.id, { sessionId: 'child', role: 'member' });
    const del = await store.createDelegation({
      matterId: matter.id,
      supervisorSessionId: 'sup',
      childSessionId: 'child',
      goal: 'Consecutive tool-only rounds',
      maxAutoRounds: 5,
    });

    const child = makeSession('child', 'Worker', 'idle', T0);
    const sup = makeSession('sup', 'Lead', 'idle', T0);
    let messages: Message[] = [];
    let turns: TurnSummary[] = [];
    const sends: { sessionId: string; text: string }[] = [];

    const host: Partial<PierPluginServerHost> = {
      async listSessions() {
        return { sessions: [sup, child], issues: [] };
      },
      async readSession(): Promise<Detail> {
        return {
          session: { ...child },
          messages: [...messages],
          turns: [...turns],
          acceptsImages: false,
          access: { mode: 'reply' },
        };
      },
      async sendSystemMessage(sessionId, text) {
        sends.push({ sessionId, text });
        return { nativeId: sessionId, turnId: `sup-${sends.length}` };
      },
      emitPluginEvent() {},
      notifyWorkspaceChange() {},
      log() {},
    };

    const engine = new RecursiveDelegationEngine(store, host as PierPluginServerHost, {
      coalesceMs: 60_000,
    });
    t.after(() => engine.close());
    let cursor = 0;
    const emit = async (
      type: PierEvent['type'],
      opts: { turnId?: string; activity?: Activity; observedAt?: string } = {},
    ) => {
      if (opts.activity) child.activity = opts.activity;
      await engine.handleEvent({
        type,
        source: opts.activity ? 'snapshot' : 'native',
        observedAt: opts.observedAt ?? T2,
        cursor: ++cursor,
        agent: 'claude',
        sessionId: 'child',
        turnId: opts.turnId,
        activity: opts.activity,
      });
    };

    // Tool-only round 1 (t-1 at T0)
    turns = [{ id: 't-1', status: 'completed', completedAt: T0 }];
    messages = [
      { id: 'u-1', turnId: 't-1', role: 'user', text: 'Step 1', at: T0 },
      {
        id: 'c-1',
        turnId: 't-1',
        role: 'assistant',
        phase: 'commentary',
        text: 'ANCHORED_1',
        at: T0,
      },
      { id: 'tool-1', turnId: 't-1', role: 'tool', text: 'ok-1', at: T0 },
    ];
    await emit('turn.started', { turnId: 't-1', observedAt: T0 });
    await emit('turn.completed', { turnId: 't-1', observedAt: T0 });
    await engine.flushSupervisor('sup');
    assert.equal((await store.requireDelegation(del.id)).autoRounds, 1);
    assert.equal(sends.length, 1);

    // Tool-only round 2 (t-35 at T2)
    turns = [{ id: 't-35', status: 'completed', completedAt: T2 }];
    messages = [
      { id: 'u-35', turnId: 't-35', role: 'user', text: 'Step 35', at: T2 },
      {
        id: 'c-35',
        turnId: 't-35',
        role: 'assistant',
        phase: 'commentary',
        text: 'ANCHORED_35',
        at: T2,
      },
      { id: 'tool-35', turnId: 't-35', role: 'tool', text: 'ok-35', at: T2 },
    ];
    child.updatedAt = T2;
    await emit('turn.started', { turnId: 't-35', observedAt: T2 });
    await emit('turn.completed', { turnId: 't-35', observedAt: T2 });
    await engine.flushSupervisor('sup');
    assert.equal((await store.requireDelegation(del.id)).autoRounds, 2);
    assert.equal(sends.length, 2);
    assert.match(sends[1]!.text, /ANCHORED_35/);

    // Probe A: history STILL stays at t-35, late turn.completed(t-4) arrives -> MUST NOT advance!
    await emit('turn.completed', { turnId: 't-4', observedAt: T2 });
    await engine.flushSupervisor('sup');
    assert.equal((await store.requireDelegation(del.id)).autoRounds, 2);
    assert.equal(sends.length, 2, 'late turn.completed(t-4) must NOT resend ANCHORED_35');

    // Probe B: timestamp-less old turn t-4 replayed in snapshot -> MUST NOT advance!
    turns = [{ id: 't-4', status: 'completed' }];
    messages = [
      { id: 'u-4', turnId: 't-4', role: 'user', text: 'Old turn 4' },
      { id: 'c-4', turnId: 't-4', role: 'assistant', phase: 'commentary', text: 'STALE_4' },
      { id: 'tool-4', turnId: 't-4', role: 'tool', text: 'ok-4' },
    ];
    await emit('session.activity', { activity: { state: 'idle' }, observedAt: T2 });
    await engine.flushSupervisor('sup');
    assert.equal((await store.requireDelegation(del.id)).autoRounds, 2);
    assert.equal(sends.length, 2, 'timestamp-less old turn t-4 must NOT advance autoRounds');

    // Probe C: already-reviewed t-1 replayed without timestamps -> MUST NOT advance!
    turns = [{ id: 't-1', status: 'completed' }];
    messages = [
      { id: 'u-1', turnId: 't-1', role: 'user', text: 'Step 1' },
      { id: 'c-1', turnId: 't-1', role: 'assistant', phase: 'commentary', text: 'ANCHORED_1' },
      { id: 'tool-1', turnId: 't-1', role: 'tool', text: 'ok-1' },
    ];
    await emit('turn.completed', { turnId: 't-1', observedAt: T2 });
    await engine.flushSupervisor('sup');
    assert.equal((await store.requireDelegation(del.id)).autoRounds, 2);
    assert.equal(sends.length, 2, 'already-reviewed t-1 replay must be blocked');
  });

  // -------------------------------------------------------------------------
  // 2. R2 P1: Missing `turns` array + turnId-tagged & mixed tagged/untagged messages
  // -------------------------------------------------------------------------

  test(`R2 #2 [P1][${backend}]: missing detail.turns with turn-tagged and mixed messages NEVER leaks OTHER_ANSWER`, async (t) => {
    const { store } = await createDualStore(t, backend);
    const matter = await store.createMatter({ title: 'R2 TurnId Scoping' });
    await store.assignSession(matter.id, { sessionId: 'sup', role: 'coordinator' });
    await store.assignSession(matter.id, { sessionId: 'child', role: 'member' });
    await store.createDelegation({
      matterId: matter.id,
      supervisorSessionId: 'sup',
      childSessionId: 'child',
      goal: 'Tool scoping without turns array',
      maxAutoRounds: 5,
    });

    const child = makeSession('child', 'Worker', 'idle', T0);
    const sup = makeSession('sup', 'Lead', 'idle', T0);
    let messages: Message[] = [];
    const sends: { sessionId: string; text: string }[] = [];

    const host: Partial<PierPluginServerHost> = {
      async listSessions() {
        return { sessions: [sup, child], issues: [] };
      },
      async readSession(): Promise<Detail> {
        return {
          session: { ...child },
          messages: [...messages],
          // Intentionally omit `turns` array!
          acceptsImages: false,
          access: { mode: 'reply' },
        };
      },
      async sendSystemMessage(sessionId, text) {
        sends.push({ sessionId, text });
        return { nativeId: sessionId, turnId: `sup-${sends.length}` };
      },
      emitPluginEvent() {},
      notifyWorkspaceChange() {},
      log() {},
    };

    const engine = new RecursiveDelegationEngine(store, host as PierPluginServerHost, {
      coalesceMs: 60_000,
    });
    t.after(() => engine.close());
    let cursor = 0;
    const emit = async (
      type: PierEvent['type'],
      opts: { turnId?: string; activity?: Activity; observedAt?: string } = {},
    ) => {
      if (opts.activity) child.activity = opts.activity;
      await engine.handleEvent({
        type,
        source: opts.activity ? 'snapshot' : 'native',
        observedAt: opts.observedAt ?? T2,
        cursor: ++cursor,
        agent: 'claude',
        sessionId: 'child',
        turnId: opts.turnId,
        activity: opts.activity,
      });
    };

    // Case A: detail.turns missing, turn t-1 has OTHER_ANSWER, turn t-2 has commentary + tool (no u-2!)
    messages = [
      { id: 'u-1', turnId: 't-1', role: 'user', text: 'Round 1', at: T0 },
      { id: 'a-1', turnId: 't-1', role: 'assistant', text: 'OTHER_ANSWER', at: T0 },
      {
        id: 'c-2',
        turnId: 't-2',
        role: 'assistant',
        phase: 'commentary',
        text: 'T2_TOOL_SUMMARY',
        at: T1,
      },
      { id: 'tool-2', turnId: 't-2', role: 'tool', text: 'tool-2-ok', at: T1 },
    ];
    child.updatedAt = T1;
    await emit('turn.started', { turnId: 't-2', observedAt: T1 });
    await emit('turn.completed', { turnId: 't-2', observedAt: T1 });
    await engine.flushSupervisor('sup');
    assert.equal(sends.length, 1);
    assert.match(sends[0]!.text, /T2_TOOL_SUMMARY/);
    assert.doesNotMatch(sends[0]!.text, /OTHER_ANSWER/);

    // Case B: Mixed tagged (t-2 OTHER_ANSWER) + untagged commentary + tagged tool (t-3)
    messages = [
      { id: 'a-2', turnId: 't-2', role: 'assistant', text: 'OTHER_ANSWER', at: T1 },
      { id: 'c-3', role: 'assistant', phase: 'commentary', text: 'MIXED_T3_COMMENTARY', at: T2 },
      { id: 'tool-3', turnId: 't-3', role: 'tool', text: 'tool-3-ok', at: T2 },
    ];
    child.updatedAt = T2;
    await emit('turn.started', { turnId: 't-3', observedAt: T2 });
    await emit('turn.completed', { turnId: 't-3', observedAt: T2 });
    await engine.flushSupervisor('sup');
    assert.equal(sends.length, 2);
    assert.match(sends[1]!.text, /MIXED_T3_COMMENTARY/);
    assert.doesNotMatch(sends[1]!.text, /OTHER_ANSWER/);
  });

  // -------------------------------------------------------------------------
  // 3. R2 P1: First bucket pre-send coordinator re-verification
  // -------------------------------------------------------------------------

  test(`R2 #3 [P1][${backend}]: first batch also re-verifies active coordinator when handover occurs during second matter read`, async (t) => {
    const { store } = await createDualStore(t, backend);
    const mA = await store.createMatter({ title: 'First Matter' });
    const mB = await store.createMatter({ title: 'Second Matter' });
    await store.assignSession(mA.id, { sessionId: 'lead-a-old', role: 'coordinator' });
    await store.assignSession(mA.id, { sessionId: 'mem-a', role: 'member' });
    await store.assignSession(mB.id, { sessionId: 'lead-b', role: 'coordinator' });
    await store.assignSession(mB.id, { sessionId: 'mem-b', role: 'member' });

    const sessions = [
      makeSession('lead-a-old', 'Lead A Old', 'idle', T2),
      makeSession('lead-a-new', 'Lead A New', 'idle', T2),
      makeSession('lead-b', 'Lead B', 'idle', T2),
      makeSession('mem-a', 'Mem A', 'failed', T2),
      makeSession('mem-b', 'Mem B', 'failed', T2),
    ];

    // Synchronize both `observe()` calls so `mem-a` and `mem-b` land in the exact same
    // millisecond debounce window (strictly ordered `[mem-a, mem-b]`) even on async PGlite,
    // then trigger handover of mA during the store read of mB BEFORE batch #1 sends!
    let listSessionsDone = false;
    let handedOver = false;
    let releaseObserveA!: () => void;
    const observeAGate = new Promise<void>((resolve) => {
      releaseObserveA = resolve;
    });
    let heldObserveA = false;
    const origListBindings = store.listBindings.bind(store);
    store.listBindings = async (matterId?: string) => {
      const res = await origListBindings(matterId);
      if (!listSessionsDone && matterId === mA.id && !heldObserveA) {
        heldObserveA = true;
        await observeAGate;
      } else if (!listSessionsDone && matterId === mB.id && heldObserveA) {
        releaseObserveA();
      }
      return res;
    };
    const origGetBinding = store.getBinding.bind(store);
    store.getBinding = async (sessionId: string, matterId?: string) => {
      const res = await origGetBinding(sessionId, matterId);
      if (listSessionsDone && !handedOver && sessionId === 'mem-b' && matterId === mB.id) {
        handedOver = true;
        await store.handoverCoordinator(mA.id, {
          fromSessionId: 'lead-a-old',
          toSessionId: 'lead-a-new',
        });
      }
      return res;
    };

    const sent: { sessionId: string; text: string }[] = [];
    const host: Partial<PierPluginServerHost> = {
      async listSessions() {
        listSessionsDone = true;
        return { sessions, issues: [] };
      },
      async sendSystemMessage(sessionId, text) {
        sent.push({ sessionId, text });
        return { nativeId: sessionId, turnId: `t-${sent.length}` };
      },
      log() {},
    };

    const notifier = new MemberAnomalyNotifier(store, host as PierPluginServerHost, {
      debounceMs: 80,
      getActivity: () => ({ state: 'idle' }),
      stopped: () => false,
    });
    t.after(() => notifier.close());

    await Promise.all([
      notifier.observe({
        type: 'turn.failed',
        source: 'native',
        observedAt: T2,
        cursor: 1,
        agent: 'codex',
        sessionId: 'mem-a',
        turnId: 'fa',
      }),
      notifier.observe({
        type: 'turn.failed',
        source: 'native',
        observedAt: T2,
        cursor: 2,
        agent: 'codex',
        sessionId: 'mem-b',
        turnId: 'fb',
      }),
    ]);

    await waitFor(() => sent.some((s) => s.sessionId === 'lead-a-new'));
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(handedOver, true, 'handover must have fired during mB read before batch #1 send');
    assert.equal(
      sent.filter((s) => s.sessionId === 'lead-a-old').length,
      0,
      'demoted first-batch coordinator lead-a-old must receive 0 sends',
    );
    assert.equal(sent.filter((s) => s.sessionId === 'lead-a-new').length, 1);
    assert.equal(sent.filter((s) => s.sessionId === 'lead-b').length, 1);
  });

  // -------------------------------------------------------------------------
  // 5. R2 P1: Custom injected memoryStore parity (cold compact / full / warm compact = 1 / 1 / 1)
  // -------------------------------------------------------------------------

  test(`R2 #5 [P1][${backend}]: injected custom memoryStore returns identical counts across cold compact, full, and warm compact (1 / 1 / 1)`, async (t) => {
    const countsByMatter: Record<string, number> = {};
    const customMemory: MatterMemoryStore = {
      list: (): MatterMemoryEntry[] => [],
      upsert: () => {
        throw new Error('not needed');
      },
      remove: () => false,
      countByMatter: () => ({ ...countsByMatter }),
    };

    const { store } = await createDualStore(t, backend, customMemory);
    const matter = await store.createMatter({ title: 'Custom Memory Matter' });
    countsByMatter[matter.id] = 1;

    const cache = new WorkspaceSnapshotCache(store, true);

    // 1. Cold compact
    const coldCompactRes = await cache.getAdminResponse(true);
    const coldCompact = JSON.parse(coldCompactRes.json) as MatterWorkspaceSnapshot;
    assert.equal(
      coldCompact.memoryCounts[matter.id],
      1,
      'cold compact must honor custom memoryStore',
    );

    // 2. Full
    const fullRes = await cache.getAdminResponse(false);
    const full = JSON.parse(fullRes.json) as MatterWorkspaceSnapshot;
    assert.equal(full.memoryCounts[matter.id], 1, 'full snapshot must honor custom memoryStore');

    // 3. Warm compact
    const warmCompactRes = await cache.getAdminResponse(true);
    const warmCompact = JSON.parse(warmCompactRes.json) as MatterWorkspaceSnapshot;
    assert.equal(
      warmCompact.memoryCounts[matter.id],
      1,
      'warm compact must honor custom memoryStore',
    );
  });

  // -------------------------------------------------------------------------
  // 6. R3 P0: In-flight turn.started(t-36) + late turn.completed(t-4) -> turn.completed(t-36)
  // -------------------------------------------------------------------------

  test(`R3 #1 [P0][${backend}]: late turn.completed(t-4) after turn.started(t-36) never consumes child.start or resends ANCHORED_35`, async (t) => {
    const { store } = await createDualStore(t, backend);
    const matter = await store.createMatter({ title: 'R3 In-Flight Start Guard' });
    await store.assignSession(matter.id, { sessionId: 'sup', role: 'coordinator' });
    await store.assignSession(matter.id, { sessionId: 'child', role: 'member' });
    const del = await store.createDelegation({
      matterId: matter.id,
      supervisorSessionId: 'sup',
      childSessionId: 'child',
      goal: 'Protect in-flight t-36 from late t-4',
      maxAutoRounds: 5,
    });

    const child = makeSession('child', 'Worker', 'idle', T0);
    const sup = makeSession('sup', 'Lead', 'idle', T0);
    let messages: Message[] = [];
    let turns: TurnSummary[] = [];
    const sends: { sessionId: string; text: string }[] = [];

    const host: Partial<PierPluginServerHost> = {
      async listSessions() {
        return { sessions: [sup, child], issues: [] };
      },
      async readSession(): Promise<Detail> {
        return {
          session: { ...child },
          messages: [...messages],
          turns: [...turns],
          acceptsImages: false,
          access: { mode: 'reply' },
        };
      },
      async sendSystemMessage(sessionId, text) {
        sends.push({ sessionId, text });
        return { nativeId: sessionId, turnId: `sup-${sends.length}` };
      },
      emitPluginEvent() {},
      notifyWorkspaceChange() {},
      log() {},
    };

    const engine = new RecursiveDelegationEngine(store, host as PierPluginServerHost, {
      coalesceMs: 60_000,
    });
    t.after(() => engine.close());
    let cursor = 0;
    const emit = async (
      type: PierEvent['type'],
      opts: { turnId?: string; activity?: Activity; observedAt?: string } = {},
    ) => {
      if (opts.activity) child.activity = opts.activity;
      await engine.handleEvent({
        type,
        source: opts.activity ? 'snapshot' : 'native',
        observedAt: opts.observedAt ?? T2,
        cursor: ++cursor,
        agent: 'claude',
        sessionId: 'child',
        turnId: opts.turnId,
        activity: opts.activity,
      });
    };

    // Tool-only round 1 (t-2 -> ANCHORED_2)
    turns = [{ id: 't-2', status: 'completed', completedAt: T0 }];
    messages = [
      { id: 'u-2', turnId: 't-2', role: 'user', text: 'Step 2', at: T0 },
      {
        id: 'c-2',
        turnId: 't-2',
        role: 'assistant',
        phase: 'commentary',
        text: 'ANCHORED_2',
        at: T0,
      },
      { id: 'tool-2', turnId: 't-2', role: 'tool', text: 'ok-2', at: T0 },
    ];
    await emit('turn.started', { turnId: 't-2', observedAt: T0 });
    await emit('turn.completed', { turnId: 't-2', observedAt: T0 });
    await engine.flushSupervisor('sup');
    assert.equal((await store.requireDelegation(del.id)).autoRounds, 1);

    // Tool-only round 2 (t-35 -> ANCHORED_35)
    turns = [{ id: 't-35', status: 'completed', completedAt: T1 }];
    messages = [
      { id: 'u-35', turnId: 't-35', role: 'user', text: 'Step 35', at: T1 },
      {
        id: 'c-35',
        turnId: 't-35',
        role: 'assistant',
        phase: 'commentary',
        text: 'ANCHORED_35',
        at: T1,
      },
      { id: 'tool-35', turnId: 't-35', role: 'tool', text: 'ok-35', at: T1 },
    ];
    child.updatedAt = T1;
    await emit('turn.started', { turnId: 't-35', observedAt: T1 });
    await emit('turn.completed', { turnId: 't-35', observedAt: T1 });
    await engine.flushSupervisor('sup');
    assert.equal((await store.requireDelegation(del.id)).autoRounds, 2);

    // Start round 3 (t-36): child.start = { turnId: 't-36' }, history still parked at t-35
    await emit('turn.started', { turnId: 't-36', observedAt: T2 });
    assert.equal((await store.requireDelegation(del.id)).autoRounds, 2);
    assert.equal((await store.requireDelegation(del.id)).status, 'active');

    // Late turn.completed(t-4) arrives while t-36 is in flight -> MUST be rejected & keep child.start!
    await emit('turn.completed', { turnId: 't-4', observedAt: T2 });
    await engine.flushSupervisor('sup');
    assert.equal(
      (await store.requireDelegation(del.id)).autoRounds,
      2,
      'after late(t-4), autoRounds must remain 2',
    );
    assert.equal((await store.requireDelegation(del.id)).status, 'active');
    assert.equal(sends.length, 2);

    // Real turn.completed(t-36) arrives with ANCHORED_36 -> advances 2 -> 3 cleanly!
    const T3 = '2026-12-30T18:35:00.000Z';
    turns = [{ id: 't-36', status: 'completed', completedAt: T3 }];
    messages = [
      { id: 'u-36', turnId: 't-36', role: 'user', text: 'Step 36', at: T3 },
      {
        id: 'c-36',
        turnId: 't-36',
        role: 'assistant',
        phase: 'commentary',
        text: 'ANCHORED_36',
        at: T3,
      },
      { id: 'tool-36', turnId: 't-36', role: 'tool', text: 'ok-36', at: T3 },
    ];
    child.updatedAt = T3;
    await emit('turn.completed', { turnId: 't-36', observedAt: T3 });
    await engine.flushSupervisor('sup');
    assert.equal((await store.requireDelegation(del.id)).autoRounds, 3);
    assert.equal(sends.length, 3);
    assert.match(sends[0]!.text, /ANCHORED_2/);
    assert.match(sends[1]!.text, /ANCHORED_35/);
    assert.match(sends[2]!.text, /ANCHORED_36/);
    assert.equal(
      sends.filter((s) => s.text.includes('ANCHORED_35')).length,
      1,
      'ANCHORED_35 must appear exactly once',
    );
  });

  // -------------------------------------------------------------------------
  // 7. R3 P1: Missing/empty detail.turns + old tagged t-1 (OTHER_ANSWER) + untagged t-35 tail
  // -------------------------------------------------------------------------

  test(`R3 #2 [P1][${backend}]: missing or empty detail.turns with old tagged t-1 and untagged t-35 tail uses event turnId and NEVER leaks OTHER_ANSWER`, async (t) => {
    for (const turnsMode of ['undefined', 'empty'] as const) {
      const { store } = await createDualStore(t, backend);
      const matter = await store.createMatter({ title: `R3 Mixed Tail (${turnsMode})` });
      await store.assignSession(matter.id, { sessionId: 'sup', role: 'coordinator' });
      await store.assignSession(matter.id, { sessionId: 'child', role: 'member' });
      await store.createDelegation({
        matterId: matter.id,
        supervisorSessionId: 'sup',
        childSessionId: 'child',
        goal: 'Extract untagged t-35 summary cleanly',
        maxAutoRounds: 5,
      });

      const child = makeSession('child', 'Worker', 'idle', T2);
      const sup = makeSession('sup', 'Lead', 'idle', T2);
      const messages: Message[] = [
        { id: 'u-1', turnId: 't-1', role: 'user', text: 'Old round', at: T0 },
        { id: 'a-1', turnId: 't-1', role: 'assistant', text: 'OTHER_ANSWER', at: T0 },
        // Current turn t-35 messages are untagged (no turnId), while events carry turnId='t-35'
        { id: 'c-35', role: 'assistant', phase: 'commentary', text: 'ANCHORED_35', at: T2 },
        { id: 'tool-35', role: 'tool', text: 'tool-35-ok', at: T2 },
      ];
      const sends: { sessionId: string; text: string }[] = [];

      const host: Partial<PierPluginServerHost> = {
        async listSessions() {
          return { sessions: [sup, child], issues: [] };
        },
        async readSession(): Promise<Detail> {
          return {
            session: { ...child },
            messages: [...messages],
            ...(turnsMode === 'empty' ? { turns: [] } : {}),
            acceptsImages: false,
            access: { mode: 'reply' },
          };
        },
        async sendSystemMessage(sessionId, text) {
          sends.push({ sessionId, text });
          return { nativeId: sessionId, turnId: `sup-${sends.length}` };
        },
        emitPluginEvent() {},
        notifyWorkspaceChange() {},
        log() {},
      };

      const engine = new RecursiveDelegationEngine(store, host as PierPluginServerHost, {
        coalesceMs: 60_000,
      });
      t.after(() => engine.close());

      await engine.handleEvent({
        type: 'turn.started',
        source: 'native',
        observedAt: T2,
        cursor: 1,
        agent: 'claude',
        sessionId: 'child',
        turnId: 't-35',
      });
      await engine.handleEvent({
        type: 'turn.completed',
        source: 'native',
        observedAt: T2,
        cursor: 2,
        agent: 'claude',
        sessionId: 'child',
        turnId: 't-35',
      });
      await engine.flushSupervisor('sup');

      assert.equal(sends.length, 1, `turnsMode=${turnsMode} must emit 1 callback`);
      assert.match(
        sends[0]!.text,
        /ANCHORED_35/,
        `turnsMode=${turnsMode} must include ANCHORED_35`,
      );
      assert.doesNotMatch(
        sends[0]!.text,
        /OTHER_ANSWER/,
        `turnsMode=${turnsMode} must NEVER leak OTHER_ANSWER`,
      );
    }
  });

  // -------------------------------------------------------------------------
  // 8. R4 P0: First dispatch (!child.last, autoRounds=0) enforces in-flight child.start identity
  // -------------------------------------------------------------------------

  test(`R4 #1 [P0][${backend}]: first dispatch (!child.last) blocks mismatched requestId/turnId and only settles on exact (t-36, r36)`, async (t) => {
    const { store } = await createDualStore(t, backend);
    const matter = await store.createMatter({ title: 'R4 First Dispatch Guard' });
    await store.assignSession(matter.id, { sessionId: 'sup', role: 'coordinator' });
    await store.assignSession(matter.id, { sessionId: 'child', role: 'member' });
    const del = await store.createDelegation({
      matterId: matter.id,
      supervisorSessionId: 'sup',
      childSessionId: 'child',
      goal: 'Guard round-1 in-flight start',
      maxAutoRounds: 5,
    });

    const child = makeSession('child', 'Worker', 'idle', T2);
    const sup = makeSession('sup', 'Lead', 'idle', T2);
    const turns: TurnSummary[] = [{ id: 't-36', status: 'completed', completedAt: T2 }];
    const messages: Message[] = [
      { id: 'u-36', turnId: 't-36', role: 'user', text: 'First round', at: T2 },
      {
        id: 'c-36',
        turnId: 't-36',
        role: 'assistant',
        phase: 'commentary',
        text: 'ANCHORED_36',
        at: T2,
      },
      { id: 'tool-36', turnId: 't-36', role: 'tool', text: 'ok-36', at: T2 },
    ];
    const detail: Detail = {
      session: { ...child },
      messages: [...messages],
      turns: [...turns],
      acceptsImages: false,
      access: { mode: 'reply' },
    };
    const sends: { sessionId: string; text: string }[] = [];

    // Direct reviewOutput unit assertions across idle / failed / interrupted on `!last`
    for (const state of ['idle', 'failed', 'interrupted'] as const) {
      assert.equal(
        reviewOutput(
          state,
          detail,
          { start: { turnId: 't-36', requestId: 'r36' } },
          { type: 'turn.completed', turnId: 't-36', requestId: 'r4' },
        ),
        undefined,
        `state=${state} must reject mismatched requestId on round 1`,
      );
      assert.equal(
        reviewOutput(
          state,
          detail,
          { start: { turnId: 't-36', requestId: 'r36' } },
          { type: 'turn.completed', turnId: 't-4' },
        ),
        undefined,
        `state=${state} must reject mismatched turnId on round 1`,
      );
    }

    const host: Partial<PierPluginServerHost> = {
      async listSessions() {
        return { sessions: [sup, child], issues: [] };
      },
      async readSession(): Promise<Detail> {
        return {
          session: { ...child },
          messages: [...messages],
          turns: [...turns],
          acceptsImages: false,
          access: { mode: 'reply' },
        };
      },
      async sendSystemMessage(sessionId, text) {
        sends.push({ sessionId, text });
        return { nativeId: sessionId, turnId: `sup-${sends.length}` };
      },
      emitPluginEvent() {},
      notifyWorkspaceChange() {},
      log() {},
    };

    const engine = new RecursiveDelegationEngine(store, host as PierPluginServerHost, {
      coalesceMs: 60_000,
    });
    t.after(() => engine.close());
    let cursor = 0;
    const emit = async (
      type: PierEvent['type'],
      opts: { turnId?: string; requestId?: string } = {},
    ) => {
      await engine.handleEvent({
        type,
        source: 'native',
        observedAt: T2,
        cursor: ++cursor,
        agent: 'claude',
        sessionId: 'child',
        turnId: opts.turnId,
        requestId: opts.requestId,
      });
    };

    // 1. First dispatch starts (t-36, r36) -> autoRounds=0, child.start={t-36, r36}
    await emit('turn.started', { turnId: 't-36', requestId: 'r36' });
    let cur = await store.requireDelegation(del.id);
    assert.equal(cur.autoRounds, 0);
    assert.deepEqual(callback(cur).child?.start, { turnId: 't-36', requestId: 'r36' });

    // 2. Mismatched requestId: completed(t-36, r4) -> MUST stay 0 and keep child.start intact
    await emit('turn.completed', { turnId: 't-36', requestId: 'r4' });
    await engine.flushSupervisor('sup');
    cur = await store.requireDelegation(del.id);
    assert.equal(cur.autoRounds, 0);
    assert.deepEqual(callback(cur).child?.start, { turnId: 't-36', requestId: 'r36' });
    assert.equal(sends.length, 0);

    // 3. Late mismatched turnId: completed(t-4) -> MUST stay 0 and keep child.start intact
    await emit('turn.completed', { turnId: 't-4' });
    await engine.flushSupervisor('sup');
    cur = await store.requireDelegation(del.id);
    assert.equal(cur.autoRounds, 0);
    assert.deepEqual(callback(cur).child?.start, { turnId: 't-36', requestId: 'r36' });
    assert.equal(sends.length, 0);

    // 4. Matching completed(t-36, r36) -> advances 0 -> 1, clears child.start, emits ANCHORED_36 once
    await emit('turn.completed', { turnId: 't-36', requestId: 'r36' });
    await engine.flushSupervisor('sup');
    cur = await store.requireDelegation(del.id);
    assert.equal(cur.autoRounds, 1);
    assert.equal(callback(cur).child?.start, undefined);
    assert.equal(sends.length, 1);
    assert.match(sends[0]!.text, /ANCHORED_36/);
  });
}

// ---------------------------------------------------------------------------
// 4. R2 P1: TZ=Asia/Shanghai naive ISO timestamp parity (JS === SQLite === PGlite) + narrowed PG exception
// ---------------------------------------------------------------------------

test('R2 #4 [P1]: under TZ=Asia/Shanghai, timezone-less ISO timestamps resolve identically across JS, SQLite, and PGlite, and narrowed PG exception handles 2026-02-30', async (t) => {
  // Verify in a dedicated child process started with TZ=Asia/Shanghai so V8 local TZ is genuinely UTC+8
  const probeScript = `
    import assert from 'node:assert/strict';
    import { mkdtempSync, rmSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    import { DatabaseSync } from 'node:sqlite';
    import { PGlite } from '@electric-sql/pglite';
    import { parseValidMatterTimestampMs } from './plugins/matters/src/delegation-precedence.ts';
    import { MattersStore } from './plugins/matters/src/store.ts';
    import { PostgresMattersStore } from './plugins/matters/src/store-postgres.ts';
    import { compactWorkspaceSnapshot } from './plugins/matters/src/workspace-snapshot-cache.ts';

    // Prove process really runs with TZ=Asia/Shanghai (raw Date.parse treats naive datetime as UTC+8 -> 22:00 UTC prev day)
    assert.equal(new Date('2026-01-01T06:00:00').getUTCHours(), 22);
    // parseValidMatterTimestampMs must be TZ-independent (UTC) so 06:00 > 00:00Z!
    assert.ok(
      parseValidMatterTimestampMs('2026-01-01T06:00:00') >
      parseValidMatterTimestampMs('2026-01-01T00:00:00Z'),
    );

    const dir = mkdtempSync(join(tmpdir(), 'pier-r2-tz-'));
    const sqlite = new MattersStore(dir);
    const pg = new PGlite();
    const makeExec = (r) => ({
      async query(sql, params) {
        const res = await r.query(sql, params ? [...params] : undefined);
        return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
      },
    });
    const pgStore = new PostgresMattersStore({
      driver: 'postgres',
      schema: 'public',
      async ping() { return true; },
      ...makeExec(pg),
      transaction: (fn) => pg.transaction((tx) => fn(makeExec(tx))),
    });
    await pgStore.init();

    try {
      const mSql = sqlite.createMatter({ title: 'TZ Matter' });
      const rawDb = new DatabaseSync(join(dir, 'matters.sqlite'));
      rawDb.prepare(
        \`INSERT INTO matter_delegations
          (id, matter_id, supervisor_session_id, child_session_id, goal, status,
           auto_rounds, max_auto_rounds, pending_callback, input_rev, dispatch_mode,
           worktree_managed, callback_revision, created_at, updated_at, completed_at)
         VALUES
          ('local', ?, 'sup', 'c-tz', 'Naive local', 'completed', 1, 3, 0, 1, 'work', 0, 0, '2026-01-01T06:00:00', '2026-01-01T06:00:00', '2026-01-01T06:00:00'),
          ('utc', ?, 'sup', 'c-tz', 'Explicit UTC', 'completed', 1, 3, 0, 1, 'work', 0, 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')\`,
      ).run(mSql.id, mSql.id);
      rawDb.close();

      const mPg = await pgStore.createMatter({ title: 'TZ Matter' });
      await pg.exec(\`
        INSERT INTO "public"."pier_matters_delegations"
          (id, matter_id, supervisor_session_id, child_session_id, goal, status,
           auto_rounds, max_auto_rounds, pending_callback, input_rev, dispatch_mode,
           worktree_managed, callback_revision, created_at, updated_at, completed_at)
        VALUES
          ('local', '\${mPg.id}', 'sup', 'c-tz', 'Naive local', 'completed', 1, 3, FALSE, 1, 'work', FALSE, 0, '2026-01-01T06:00:00', '2026-01-01T06:00:00', '2026-01-01T06:00:00'),
          ('utc', '\${mPg.id}', 'sup', 'c-tz', 'Explicit UTC', 'completed', 1, 3, FALSE, 1, 'work', FALSE, 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
          ('bad-cal', '\${mPg.id}', 'sup', 'c-cal', 'Bad Feb 30', 'completed', 1, 3, FALSE, 1, 'work', FALSE, 0, '2026-02-30T00:00:00Z', '2026-02-30T00:00:00Z', '2026-02-30T00:00:00Z'),
          ('ok-cal', '\${mPg.id}', 'sup', 'c-cal', 'Valid Feb 28', 'completed', 1, 3, FALSE, 1, 'work', FALSE, 0, '2026-02-28T00:00:00Z', '2026-02-28T00:00:00Z', '2026-02-28T00:00:00Z')
      \`);

      const jsSqlite = compactWorkspaceSnapshot(sqlite.workspaceSnapshot());
      const sqlSqlite = sqlite.compactWorkspaceSnapshot();
      const jsPg = compactWorkspaceSnapshot(await pgStore.workspaceSnapshot());
      const sqlPg = await pgStore.compactWorkspaceSnapshot();

      assert.equal(jsSqlite.delegations.find((d) => d.childSessionId === 'c-tz')?.id, 'local');
      assert.equal(sqlSqlite.delegations.find((d) => d.childSessionId === 'c-tz')?.id, 'local');
      assert.equal(jsPg.delegations.find((d) => d.childSessionId === 'c-tz')?.id, 'local');
      assert.equal(sqlPg.delegations.find((d) => d.childSessionId === 'c-tz')?.id, 'local');
      assert.equal(sqlPg.delegations.find((d) => d.childSessionId === 'c-cal')?.id, 'ok-cal');
      assert.equal(JSON.stringify(sqlSqlite), JSON.stringify(jsSqlite));
      assert.equal(JSON.stringify(sqlPg), JSON.stringify(jsPg));
    } finally {
      sqlite.close();
      await pgStore.close();
      await pg.close();
      rmSync(dir, { recursive: true, force: true });
    }
  `;

  execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], {
    cwd: process.cwd(),
    env: { ...process.env, TZ: 'Asia/Shanghai' },
    stdio: 'pipe',
  });
  // Sanity check in current process too
  assert.ok(
    parseValidMatterTimestampMs('2026-01-01T06:00:00') ===
      parseValidMatterTimestampMs('2026-01-01T06:00:00Z'),
  );
  t.diagnostic(
    'Verified TZ=Asia/Shanghai JS === SQLite === PGlite parity and narrowed PG exception',
  );
});
