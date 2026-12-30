import assert from 'node:assert/strict';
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
import { consumed } from '../src/child-round.ts';
import { RecursiveDelegationEngine } from '../src/engine.ts';
import { MemberAnomalyNotifier } from '../src/member-anomaly-notifier.ts';
import { loadCompactDelegationsPostgres } from '../src/store-compact-snapshot.ts';
import { PostgresMattersStore } from '../src/store-postgres.ts';
import { MattersStore } from '../src/store.ts';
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
    cwd: '/tmp/pier-track101-r1',
    activity: { state },
    updatedAt,
  };
}

async function createDualStore(t: TestContext, backend: 'sqlite' | 'pglite') {
  const dir = await mkdtemp(join(tmpdir(), `pier-r1-${backend}-`));
  let pg: PGlite | undefined;
  let store: MattersStoreLike;
  if (backend === 'sqlite') {
    store = new MattersStore(dir);
  } else {
    pg = new PGlite();
    const pgStore = new PostgresMattersStore(createPGliteContext(pg));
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
// 1. P0-1 & P0-2 & P1-1: child-round / child-reviews adversarial regressions
// ---------------------------------------------------------------------------

test('R1 P0-1: system messages, bare session.updatedAt, and untruncated turn-less snapshots NEVER falsely consume delivered inputs', () => {
  const detailWithSystemAndUpdatedAt: Detail = {
    session: makeSession('child', 'QA-1', 'idle', T2),
    history: { before: 'cursor-older' },
    turns: [{ id: 't-old', status: 'completed', completedAt: T1 }],
    messages: [
      { id: 'u-old', role: 'user', turnId: 't-old', text: 'Old prompt', at: T1 },
      { id: 'a-old', role: 'assistant', turnId: 't-old', text: 'Old answer', at: T1 },
      // A newer system message at T2 > T1 must NOT count as turn completion!
      { id: 'sys-1', role: 'system', turnId: 't-old', text: 'Context notice', at: T2 },
    ],
    acceptsImages: false,
    access: { mode: 'reply' },
  };
  assert.equal(
    consumed(
      {
        requestId: 'req-new',
        state: 'delivered',
        delivery: 'start',
        turnId: 't-new',
        updatedAt: T1,
      },
      detailWithSystemAndUpdatedAt,
      { type: 'session.activity' },
    ),
    false,
    'system message at T2 and session.updatedAt=T2 must NOT consume input delivered at T1',
  );

  // Turn-less history with session.updatedAt=T2 and history.before must also NOT consume without a real turn
  const detailNoTurns: Detail = {
    session: makeSession('child', 'QA-1', 'idle', T2),
    history: { before: 'cursor-older' },
    messages: [{ id: 'sys-2', role: 'system', text: 'Notice', at: T2 }],
    acceptsImages: false,
    access: { mode: 'reply' },
  };
  assert.equal(
    consumed(
      {
        requestId: 'req-new-2',
        state: 'delivered',
        delivery: 'start',
        turnId: 't-new-2',
        updatedAt: T1,
      },
      detailNoTurns,
      { type: 'session.activity' },
    ),
    false,
    'turn-less history with only system message / updatedAt must stay blocked',
  );

  // Untruncated turn-less history receiving bare session.activity snapshot must NOT consume
  const detailUntruncatedNoTurns: Detail = {
    session: makeSession('child', 'QA-1', 'idle', T2),
    messages: [{ id: 'a-1', role: 'assistant', text: 'Old answer', at: T0 }],
    acceptsImages: false,
    access: { mode: 'reply' },
  };
  assert.equal(
    consumed(
      {
        requestId: 'req-untrunc',
        state: 'delivered',
        delivery: 'start',
        turnId: 't-untrunc',
        updatedAt: T1,
      },
      detailUntruncatedNoTurns,
      { type: 'session.activity' },
    ),
    false,
    'bare session.activity snapshot on untruncated turn-less history must not consume new start input',
  );
});

for (const backend of ['sqlite', 'pglite'] as const) {
  test(`R1 P0-2 & P1-1 [${backend}]: monotonic replay blocks old t4 after t35, and tool-only rounds NEVER leak PRIOR_TEXT or OTHER_ANSWER`, async (t) => {
    const { store } = await createDualStore(t, backend);
    const matter = await store.createMatter({ title: 'R1 Round Isolation' });
    await store.assignSession(matter.id, { sessionId: 'sup', role: 'coordinator' });
    await store.assignSession(matter.id, { sessionId: 'child', role: 'member' });
    const del = await store.createDelegation({
      matterId: matter.id,
      supervisorSessionId: 'sup',
      childSessionId: 'child',
      goal: 'Strict turn isolation',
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

    // P1-1 Case A: First round ends tool-only, while history contains an older turn's PRIOR_TEXT
    turns = [
      { id: 't-prior', status: 'completed', completedAt: '2026-12-30T16:00:00.000Z' },
      { id: 't-1', status: 'completed', completedAt: T0 },
    ];
    messages = [
      {
        id: 'a-prior',
        turnId: 't-prior',
        role: 'assistant',
        text: 'PRIOR_TEXT',
        at: '2026-12-30T16:00:00.000Z',
      },
      { id: 'u-1', turnId: 't-1', role: 'user', text: 'Round 1 task', at: T0 },
      {
        id: 'c-1',
        turnId: 't-1',
        role: 'assistant',
        phase: 'commentary',
        text: 'Round 1 commentary summary',
        at: T0,
      },
      { id: 'tool-1', turnId: 't-1', role: 'tool', text: 'tool_1 ok', at: T0 },
    ];
    child.updatedAt = T0;
    await emit('turn.started', { turnId: 't-1', observedAt: T0 });
    await emit('turn.completed', { turnId: 't-1', observedAt: T0 });
    await engine.flushSupervisor('sup');

    assert.equal((await store.requireDelegation(del.id)).autoRounds, 1);
    assert.equal(sends.length, 1);
    assert.match(sends[0]!.text, /Round 1 commentary summary/);
    assert.doesNotMatch(
      sends[0]!.text,
      /PRIOR_TEXT/,
      'first tool-only round must NEVER leak PRIOR_TEXT',
    );

    // P1-1 Case B: Middle turn t-2 has OTHER_ANSWER, latest turn t-35 ends tool-only at T2
    turns = [
      { id: 't-2', status: 'completed', completedAt: T1 },
      { id: 't-35', status: 'completed', completedAt: T2 },
    ];
    messages = [
      { id: 'a-2', turnId: 't-2', role: 'assistant', text: 'OTHER_ANSWER', at: T1 },
      { id: 'u-35', turnId: 't-35', role: 'user', text: 'Final step', at: T2 },
      {
        id: 'c-35',
        turnId: 't-35',
        role: 'assistant',
        phase: 'commentary',
        text: 'Turn 35 tool summary',
        at: T2,
      },
      { id: 'tool-35', turnId: 't-35', role: 'tool', text: 'tool_35 ok', at: T2 },
    ];
    child.updatedAt = T2;
    await emit('session.activity', { activity: { state: 'idle' }, observedAt: T2 });
    await engine.flushSupervisor('sup');

    assert.equal((await store.requireDelegation(del.id)).autoRounds, 2);
    assert.equal(sends.length, 2);
    assert.match(sends[1]!.text, /Turn 35 tool summary/);
    assert.doesNotMatch(
      sends[1]!.text,
      /OTHER_ANSWER/,
      'tool-only turn 35 must NEVER borrow middle-round OTHER_ANSWER',
    );

    // P0-2: Replay an older historical turn t-4 (completed at T1 < T2) -> MUST be rejected with 0 duplicate callbacks!
    turns = [{ id: 't-4', status: 'completed', completedAt: T1 }];
    messages = [
      { id: 'u-4', turnId: 't-4', role: 'user', text: 'Old turn 4', at: T1 },
      {
        id: 'c-4',
        turnId: 't-4',
        role: 'assistant',
        phase: 'commentary',
        text: 'Old turn 4 commentary',
        at: T1,
      },
      { id: 'tool-4', turnId: 't-4', role: 'tool', text: 'tool_4 ok', at: T1 },
    ];
    child.updatedAt = T1;
    await emit('session.activity', { activity: { state: 'idle' }, observedAt: T2 });
    await engine.flushSupervisor('sup');

    assert.equal(
      (await store.requireDelegation(del.id)).autoRounds,
      2,
      'replaying older turn t-4 after t-35 must NOT advance autoRounds',
    );
    assert.equal(sends.length, 2, 'replaying older turn t-4 must produce 0 duplicate callbacks');
  });
}

// ---------------------------------------------------------------------------
// 2. P1-2, P1-3, P1-4: MemberAnomalyNotifier handover, LRU liveness, concurrency=1 / 0 deadlock
// ---------------------------------------------------------------------------

for (const backend of ['sqlite', 'pglite'] as const) {
  test(`R1 P1-2 [${backend}]: coordinator handover during batch-1 send routes batch-2 to NEW coordinator with 0 sends to demoted lead`, async (t) => {
    const { store } = await createDualStore(t, backend);
    const mA = await store.createMatter({ title: 'Matter A' });
    const mB = await store.createMatter({ title: 'Matter B' });
    await store.assignSession(mA.id, { sessionId: 'lead-a', role: 'coordinator' });
    await store.assignSession(mA.id, { sessionId: 'mem-a', role: 'member' });
    await store.assignSession(mB.id, { sessionId: 'lead-b-old', role: 'coordinator' });
    await store.assignSession(mB.id, { sessionId: 'mem-b', role: 'member' });

    const sessions = [
      makeSession('lead-a', 'Lead A', 'idle', T2),
      makeSession('lead-b-old', 'Lead B Old', 'idle', T2),
      makeSession('lead-b-new', 'Lead B New', 'idle', T2),
      makeSession('mem-a', 'Mem A', 'failed', T2),
      makeSession('mem-b', 'Mem B', 'failed', T2),
    ];

    const sent: { sessionId: string; text: string }[] = [];
    let handedOver = false;
    const host: Partial<PierPluginServerHost> = {
      async listSessions() {
        return { sessions, issues: [] };
      },
      async sendSystemMessage(sessionId, text) {
        if (sessionId === 'lead-a' && !handedOver) {
          handedOver = true;
          // Mid-batch handover of Matter B from lead-b-old -> lead-b-new while batch 1 is sending!
          await store.handoverCoordinator(mB.id, {
            fromSessionId: 'lead-b-old',
            toSessionId: 'lead-b-new',
          });
        }
        sent.push({ sessionId, text });
        return { nativeId: sessionId, turnId: `t-${sent.length}` };
      },
      log() {},
    };

    const notifier = new MemberAnomalyNotifier(store, host as PierPluginServerHost, {
      debounceMs: 20,
      getActivity: () => ({ state: 'idle' }),
      stopped: () => false,
    });
    t.after(() => notifier.close());

    await notifier.observe({
      type: 'turn.failed',
      source: 'native',
      observedAt: T2,
      cursor: 1,
      agent: 'codex',
      sessionId: 'mem-a',
      turnId: 'fa',
    });
    await notifier.observe({
      type: 'turn.failed',
      source: 'native',
      observedAt: T2,
      cursor: 2,
      agent: 'codex',
      sessionId: 'mem-b',
      turnId: 'fb',
    });

    await waitFor(() => sent.some((s) => s.sessionId === 'lead-b-new'));
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(
      sent.filter((s) => s.sessionId === 'lead-b-old').length,
      0,
      'demoted coordinator lead-b-old must receive 0 sends',
    );
    assert.equal(sent.filter((s) => s.sessionId === 'lead-a').length, 1);
    assert.equal(sent.filter((s) => s.sessionId === 'lead-b-new').length, 1);
    assert.match(sent.find((s) => s.sessionId === 'lead-b-new')!.text, /sessionId=mem-b/);
  });

  test(`R1 P1-3 & P1-4 [${backend}]: LRU refresh never orphans pending timer, and re-entrant onSupervisorIdle during send has concurrency=1 & 0 deadlock`, async (t) => {
    const { store } = await createDualStore(t, backend);

    // P1-3: Create 18 matters (> maxPendingEntries=16), refresh matter-0 before evictions
    const sessions: Session[] = [];
    const matterIds: string[] = [];
    for (let i = 0; i < 18; i++) {
      const m = await store.createMatter({ title: `M-${i}` });
      matterIds.push(m.id);
      await store.assignSession(m.id, { sessionId: `lead-${i}`, role: 'coordinator' });
      await store.assignSession(m.id, { sessionId: `mem-${i}`, role: 'member' });
      sessions.push(
        makeSession(`lead-${i}`, `Lead ${i}`, 'idle', T2),
        makeSession(`mem-${i}`, `Mem ${i}`, 'failed', T2),
      );
    }

    // Also add Matter X (idle lead) and Matter Y (initially busy lead -> deferred) for P1-4
    const mX = await store.createMatter({ title: 'Matter X' });
    const mY = await store.createMatter({ title: 'Matter Y' });
    await store.assignSession(mX.id, { sessionId: 'lead-x', role: 'coordinator' });
    await store.assignSession(mX.id, { sessionId: 'mem-x', role: 'member' });
    await store.assignSession(mY.id, { sessionId: 'lead-y', role: 'coordinator' });
    await store.assignSession(mY.id, { sessionId: 'mem-y', role: 'member' });
    sessions.push(
      makeSession('lead-x', 'Lead X', 'idle', T2),
      makeSession('mem-x', 'Mem X', 'failed', T2),
      makeSession('lead-y', 'Lead Y', 'running', T2),
      makeSession('mem-y', 'Mem Y', 'failed', T2),
    );

    const activity = new Map<string, Activity>([['lead-y', { state: 'running' }]]);
    let inFlightDeliveries = 0;
    let maxConcurrentDeliveries = 0;
    const sent: { sessionId: string; text: string }[] = [];
    let notifier!: MemberAnomalyNotifier;
    let triggeredReentrantIdle = false;

    const host: Partial<PierPluginServerHost> = {
      async listSessions() {
        inFlightDeliveries += 1;
        maxConcurrentDeliveries = Math.max(maxConcurrentDeliveries, inFlightDeliveries);
        try {
          await new Promise((r) => setTimeout(r, 5));
          return {
            sessions: sessions.map((s) => ({
              ...s,
              activity: activity.get(s.id) ?? s.activity,
            })),
            issues: [],
          };
        } finally {
          inFlightDeliveries -= 1;
        }
      },
      async sendSystemMessage(sessionId, text) {
        inFlightDeliveries += 1;
        maxConcurrentDeliveries = Math.max(maxConcurrentDeliveries, inFlightDeliveries);
        try {
          if (sessionId === 'lead-x' && !triggeredReentrantIdle) {
            triggeredReentrantIdle = true;
            // Re-entrantly await onSupervisorIdle('lead-y') INSIDE sendSystemMessage('lead-x')!
            // Must NOT deadlock!
            activity.set('lead-y', { state: 'idle' });
            await notifier.onSupervisorIdle('lead-y');
          }
          sent.push({ sessionId, text });
          return { nativeId: sessionId, turnId: `t-${sent.length}` };
        } finally {
          inFlightDeliveries -= 1;
        }
      },
      log() {},
    };

    notifier = new MemberAnomalyNotifier(store, host as PierPluginServerHost, {
      debounceMs: 25,
      maxPendingEntries: 16,
      getActivity: (id) => activity.get(id) ?? { state: 'idle' },
      stopped: () => false,
    });
    t.after(() => notifier.close());

    // Step A (P1-3): Fill 16 entries, refresh mem-0 so it moves to MRU, push mem-16 & mem-17 to evict mem-1 & mem-2
    for (let i = 0; i < 16; i++) {
      await notifier.observe({
        type: 'turn.failed',
        source: 'native',
        observedAt: T2,
        cursor: i + 1,
        agent: 'codex',
        sessionId: `mem-${i}`,
        turnId: `lru-${i}-a`,
      });
    }
    await notifier.observe({
      type: 'turn.failed',
      source: 'native',
      observedAt: T2,
      cursor: 100,
      agent: 'codex',
      sessionId: 'mem-0',
      turnId: 'lru-0-refresh',
    });
    for (const i of [16, 17]) {
      await notifier.observe({
        type: 'turn.failed',
        source: 'native',
        observedAt: T2,
        cursor: 100 + i,
        agent: 'codex',
        sessionId: `mem-${i}`,
        turnId: `lru-${i}-a`,
      });
    }

    await waitFor(() => sent.some((s) => s.sessionId === 'lead-0'));
    assert.ok(
      sent.some((s) => s.sessionId === 'lead-0' && s.text.includes('coalesced=2')),
      'refreshed mem-0 must retain its timer and flush with coalesced=2 after LRU eviction',
    );

    // Step B (P1-4): Defer mem-y (lead-y is running), then trigger mem-x whose send re-entrantly calls onSupervisorIdle('lead-y')
    await notifier.observe({
      type: 'turn.failed',
      source: 'native',
      observedAt: T2,
      cursor: 200,
      agent: 'codex',
      sessionId: 'mem-y',
      turnId: 'fy',
    });
    await waitFor(() => notifier.deferredCount() === 1);

    await notifier.observe({
      type: 'turn.failed',
      source: 'native',
      observedAt: T2,
      cursor: 201,
      agent: 'codex',
      sessionId: 'mem-x',
      turnId: 'fx',
    });

    await waitFor(() => sent.some((s) => s.sessionId === 'lead-y'));
    assert.equal(
      maxConcurrentDeliveries,
      1,
      `expected strict single-flight max concurrency === 1, got ${maxConcurrentDeliveries}`,
    );
    assert.equal(notifier.deferredCount(), 0);
  });
}

// ---------------------------------------------------------------------------
// 3. P1-5, P1-6, P1-7: SQL/JS exact parity (200 ties, sub-ms, 2026-02-30) + PG MVCC + 10k dual bench
// ---------------------------------------------------------------------------

for (const backend of ['sqlite', 'pglite'] as const) {
  test(`R1 P1-5 [${backend}]: byte-exact parity on 200 tied open rows, sub-ms (.0001Z vs .0009Z), and invalid calendar date (2026-02-30)`, async (t) => {
    const { dir, pg, store } = await createDualStore(t, backend);
    const matter = await store.createMatter({ title: 'Parity Edge Cases' });
    await store.assignSession(matter.id, { sessionId: 'sup', role: 'coordinator' });

    if (backend === 'sqlite') {
      const rawDb = new DatabaseSync(join(dir, 'matters.sqlite'));
      t.after(() => rawDb.close());
      rawDb.exec('BEGIN');
      const ins = rawDb.prepare(
        `INSERT INTO matter_delegations
          (id, matter_id, supervisor_session_id, child_session_id, goal, status,
           auto_rounds, max_auto_rounds, pending_callback, input_rev, dispatch_mode,
           worktree_managed, callback_revision, created_at, updated_at, completed_at)
         VALUES (?, ?, 'sup', ?, ?, ?, 1, 3, 0, 1, 'work', 0, 0, ?, ?, ?)`,
      );
      // 200 open delegations with IDENTICAL created_at & updated_at
      for (let i = 0; i < 200; i++) {
        const id = `open-${String((i * 37) % 200).padStart(3, '0')}`;
        ins.run(id, matter.id, `c-open-${i}`, `Open ${i}`, 'active', T0, T0, null);
      }
      // Sub-millisecond tie: .0001Z (id='sub-a') vs .0009Z (id='sub-b') -> JS truncates both to .000Z so 'sub-a' MUST win!
      ins.run(
        'sub-a',
        matter.id,
        'c-subms',
        'Sub-ms A',
        'completed',
        '2026-12-30T10:00:00.0001Z',
        '2026-12-30T10:00:00.0001Z',
        '2026-12-30T10:00:00.0001Z',
      );
      ins.run(
        'sub-b',
        matter.id,
        'c-subms',
        'Sub-ms B',
        'completed',
        '2026-12-30T10:00:00.0009Z',
        '2026-12-30T10:00:00.0009Z',
        '2026-12-30T10:00:00.0009Z',
      );
      // Invalid calendar date 2026-02-30 vs valid 2026-02-28 -> valid 'cal-valid' MUST win!
      ins.run(
        'cal-invalid',
        matter.id,
        'c-cal',
        'Overflow Feb 30',
        'completed',
        '2026-02-30T00:00:00.000Z',
        '2026-02-30T00:00:00.000Z',
        '2026-02-30T00:00:00.000Z',
      );
      ins.run(
        'cal-valid',
        matter.id,
        'c-cal',
        'Valid Feb 28',
        'completed',
        '2026-02-28T00:00:00.000Z',
        '2026-02-28T00:00:00.000Z',
        '2026-02-28T00:00:00.000Z',
      );
      rawDb.exec('COMMIT');
    } else {
      const values: string[] = [];
      for (let i = 0; i < 200; i++) {
        const id = `open-${String((i * 37) % 200).padStart(3, '0')}`;
        values.push(
          `('${id}', '${matter.id}', 'sup', 'c-open-${i}', 'Open ${i}', 'active', 1, 3, FALSE, 1, 'work', FALSE, 0, '${T0}', '${T0}', NULL)`,
        );
      }
      values.push(
        `('sub-a', '${matter.id}', 'sup', 'c-subms', 'Sub-ms A', 'completed', 1, 3, FALSE, 1, 'work', FALSE, 0, '2026-12-30T10:00:00.0001Z', '2026-12-30T10:00:00.0001Z', '2026-12-30T10:00:00.0001Z')`,
        `('sub-b', '${matter.id}', 'sup', 'c-subms', 'Sub-ms B', 'completed', 1, 3, FALSE, 1, 'work', FALSE, 0, '2026-12-30T10:00:00.0009Z', '2026-12-30T10:00:00.0009Z', '2026-12-30T10:00:00.0009Z')`,
        `('cal-invalid', '${matter.id}', 'sup', 'c-cal', 'Overflow Feb 30', 'completed', 1, 3, FALSE, 1, 'work', FALSE, 0, '2026-02-30T00:00:00.000Z', '2026-02-30T00:00:00.000Z', '2026-02-30T00:00:00.000Z')`,
        `('cal-valid', '${matter.id}', 'sup', 'c-cal', 'Valid Feb 28', 'completed', 1, 3, FALSE, 1, 'work', FALSE, 0, '2026-02-28T00:00:00.000Z', '2026-02-28T00:00:00.000Z', '2026-02-28T00:00:00.000Z')`,
      );
      await pg!.exec(
        `INSERT INTO "public"."pier_matters_delegations"
          (id, matter_id, supervisor_session_id, child_session_id, goal, status,
           auto_rounds, max_auto_rounds, pending_callback, input_rev, dispatch_mode,
           worktree_managed, callback_revision, created_at, updated_at, completed_at)
         VALUES ${values.join(', ')}`,
      );
    }

    const full = await store.workspaceSnapshot();
    const expected = compactWorkspaceSnapshot(full);
    const actual = await store.compactWorkspaceSnapshot!();

    assert.equal(actual.delegations.find((d) => d.childSessionId === 'c-subms')?.id, 'sub-a');
    assert.equal(actual.delegations.find((d) => d.childSessionId === 'c-cal')?.id, 'cal-valid');
    assert.deepEqual(actual, expected);
    assert.equal(JSON.stringify(actual), JSON.stringify(expected));
  });
}

test('R1 P1-6 [pglite]: compactWorkspaceSnapshot uses REPEATABLE READ READ ONLY single snapshot and never emits duplicate IDs', async (t) => {
  const pg = new PGlite();
  const baseCtx = createPGliteContext(pg);
  const txSqlLog: string[] = [];
  let inSnapshotTx = false;
  const wrappedCtx: PluginPostgresDatabaseContext = {
    ...baseCtx,
    transaction<T>(fn: (tx: PluginSqlExecutor) => Promise<T>): Promise<T> {
      return baseCtx.transaction(async (innerTx) => {
        const instrumentedTx: PluginSqlExecutor = {
          async query<Row extends Record<string, unknown> = Record<string, unknown>>(
            sql: string,
            params?: readonly unknown[],
          ) {
            if (inSnapshotTx) txSqlLog.push(sql);
            return innerTx.query<Row>(sql, params);
          },
        };
        return fn(instrumentedTx);
      });
    },
  };

  const store = new PostgresMattersStore(wrappedCtx);
  await store.init();
  t.after(async () => {
    await store.close();
    await pg.close();
  });

  const matter = await store.createMatter({ title: 'MVCC Matter' });
  const del = await store.createDelegation({
    matterId: matter.id,
    supervisorSessionId: 'sup',
    childSessionId: 'child-mvcc',
    goal: 'Single MVCC snapshot check',
  });

  // 1. Verify compactWorkspaceSnapshot runs all reads inside a REPEATABLE READ READ ONLY tx
  inSnapshotTx = true;
  const snap = await store.compactWorkspaceSnapshot();
  inSnapshotTx = false;
  assert.equal(snap.delegations.length, 1);
  assert.ok(
    txSqlLog.some((s) => s.includes('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')),
    'compactWorkspaceSnapshot must establish REPEATABLE READ READ ONLY snapshot',
  );

  // 2. Even if an active row transitions to completed between open & terminal queries outside a
  // REPEATABLE READ snapshot, loadCompactDelegationsPostgres strictly deduplicates by ID.
  let flipped = false;
  const flippingExecutor: PluginSqlExecutor = {
    async query<Row extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ) {
      const res = await baseCtx.query<Row>(sql, params);
      if (!flipped && sql.includes("WHERE status NOT IN ('completed', 'cancelled')")) {
        flipped = true;
        await baseCtx.query(
          `UPDATE "public"."pier_matters_delegations"
              SET status = 'completed', completed_at = $1, updated_at = $1
            WHERE id = $2`,
          [T2, del.id],
        );
      }
      return res;
    },
  };
  const deduped = await loadCompactDelegationsPostgres(flippingExecutor, {
    delegations: '"public"."pier_matters_delegations"',
  });
  assert.equal(flipped, true);
  assert.deepEqual(
    deduped.map((d) => d.id),
    [del.id],
    'mid-read active -> completed transition must never produce duplicate delegation IDs',
  );
});

test('R1 P1-7 [pglite]: 10,000 delegations cold ?compact=1 snapshot completes in < 50ms via generated BIGINT loose index scan', async (t) => {
  const { pg, store } = await createDualStore(t, 'pglite');
  const m1 = await store.createMatter({ title: 'PG Scale 1' });
  const m2 = await store.createMatter({ title: 'PG Scale 2' });
  for (let i = 0; i < 10; i++) {
    await store.upsertGlobalMemory({ key: `gm-${i}`, title: `GM ${i}`, content: 'x'.repeat(200) });
  }
  await store.assignSession(m1.id, { sessionId: 'sess-0', role: 'coordinator' });
  await store.assignSession(m2.id, { sessionId: 'sess-1', role: 'coordinator' });

  await pg!.exec(`
    INSERT INTO "public"."pier_matters_delegations"
      (id, matter_id, supervisor_session_id, child_session_id, goal, status,
       auto_rounds, max_auto_rounds, pending_callback, input_rev, dispatch_mode,
       worktree_managed, callback_revision, created_at, updated_at, completed_at)
    SELECT
      'pg-del-' || i,
      CASE WHEN i % 2 = 0 THEN '${m1.id}' ELSE '${m2.id}' END,
      CASE WHEN i % 2 = 0 THEN 'sess-0' ELSE 'sess-1' END,
      'sess-' || (2 + (i % 500)),
      'Task #' || i || ' detail payload',
      CASE WHEN i < 50 THEN 'active' ELSE 'completed' END,
      1, 3, FALSE, 1, 'work',
      (i >= 50 AND i < 80),
      0,
      to_char(TIMESTAMPTZ '2026-12-30T17:00:00Z' + (i || ' seconds')::interval, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      to_char(TIMESTAMPTZ '2026-12-30T17:00:00Z' + (i || ' seconds')::interval, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      CASE WHEN i < 50 THEN NULL ELSE to_char(TIMESTAMPTZ '2026-12-30T17:00:00Z' + (i || ' seconds')::interval, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END
    FROM generate_series(0, 9999) AS i;
  `);

  const cache = new WorkspaceSnapshotCache(store, true);
  // Warm connection & take 3 cold-cache readings (new cache each time) for stable median
  const coldSamples: number[] = [];
  let rowCount = 0;
  for (let run = 0; run < 3; run++) {
    const freshCache = new WorkspaceSnapshotCache(store, true);
    const t0 = performance.now();
    const res = await freshCache.getAdminResponse(true);
    coldSamples.push(performance.now() - t0);
    rowCount = (JSON.parse(res.json) as { delegations: unknown[] }).delegations.length;
  }
  await cache.getAdminResponse(true);
  const tWarm0 = performance.now();
  await cache.getAdminResponse(true);
  const warmMs = performance.now() - tWarm0;

  coldSamples.sort((a, b) => a - b);
  const medianColdMs = coldSamples[1]!;
  t.diagnostic(
    `PGlite 10k benchmark: coldCompact median=${medianColdMs.toFixed(2)}ms (samples=${coldSamples.map((x) => x.toFixed(2)).join(', ')}ms, rows=${rowCount}), warm=${warmMs.toFixed(2)}ms`,
  );
  assert.equal(rowCount, 580);
  assert.ok(
    medianColdMs < 50,
    `expected PGlite 10k cold compact median < 50ms, got ${medianColdMs.toFixed(2)}ms`,
  );
});
