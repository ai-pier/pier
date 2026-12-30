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
import type { HumanSendLifecycleEvent } from '@ai-pier/core/plugin';
import { createMatterAttentionProvider } from '../src/attention-provider.ts';
import { consumed } from '../src/child-round.ts';
import { RecursiveDelegationEngine } from '../src/engine.ts';
import { MemberAnomalyNotifier } from '../src/member-anomaly-notifier.ts';
import { parseMatterCallbackEnvelope } from '../src/model.ts';
import { PostgresMattersStore } from '../src/store-postgres.ts';
import { MattersStore } from '../src/store.ts';
import type { MattersStoreLike } from '../src/store-types.ts';
import {
  compactWorkspaceSnapshot,
  WorkspaceSnapshotCache,
} from '../src/workspace-snapshot-cache.ts';

const T0 = '2026-12-30T17:00:00.000Z';
const T1 = '2026-12-30T17:00:48.000Z';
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
    cwd: '/tmp/pier-track101-test',
    activity: { state },
    updatedAt,
  };
}

async function setupChildRoundFixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'pier-track101-round-'));
  const store = new MattersStore(dir);
  const matter = store.createMatter({ title: 'QA Nightly' });
  store.assignSession(matter.id, { sessionId: 'sup', role: 'coordinator' });
  store.assignSession(matter.id, { sessionId: 'child', role: 'member' });
  const del = store.createDelegation({
    matterId: matter.id,
    supervisorSessionId: 'sup',
    childSessionId: 'child',
    goal: 'Run long QA verification',
    maxAutoRounds: 5,
  });

  const child = makeSession('child', 'QA-1', 'idle', T0);
  const sup = makeSession('sup', 'Lead', 'idle', T0);
  let messages: Message[] = [];
  let turns: TurnSummary[] = [];
  let historyBefore: string | undefined;
  const sends: { sessionId: string; text: string; requestId: string }[] = [];

  const host: Partial<PierPluginServerHost> = {
    async listSessions() {
      return { sessions: [sup, child], issues: [] };
    },
    async readSession(): Promise<Detail> {
      return {
        session: { ...child },
        messages: [...messages],
        turns: [...turns],
        ...(historyBefore ? { history: { before: historyBefore } } : {}),
        acceptsImages: false,
        access: { mode: 'reply' },
      };
    },
    async sendSystemMessage(sessionId, text, requestId) {
      sends.push({ sessionId, text, requestId });
      return { nativeId: sessionId, turnId: `sup-turn-${sends.length}` };
    },
    emitPluginEvent() {},
    notifyWorkspaceChange() {},
    log() {},
  };

  const engine = new RecursiveDelegationEngine(store, host as PierPluginServerHost, {
    coalesceMs: 60_000,
  });
  let cursor = 0;

  t.after(async () => {
    engine.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  return {
    store,
    engine,
    delegationId: del.id,
    child,
    sends,
    setDetail(next: {
      messages: Message[];
      turns?: TurnSummary[];
      historyBefore?: string;
      updatedAt?: string;
      activity?: Activity;
    }) {
      messages = next.messages;
      turns = next.turns ?? [];
      historyBefore = next.historyBefore;
      if (next.updatedAt) child.updatedAt = next.updatedAt;
      if (next.activity) child.activity = next.activity;
    },
    async emit(
      type: PierEvent['type'],
      opts: { turnId?: string; requestId?: string; activity?: Activity; observedAt?: string } = {},
    ) {
      if (opts.activity) child.activity = opts.activity;
      await engine.handleEvent({
        type,
        source: opts.activity ? 'snapshot' : 'native',
        observedAt: opts.observedAt ?? T2,
        cursor: ++cursor,
        agent: 'claude',
        sessionId: 'child',
        turnId: opts.turnId,
        requestId: opts.requestId,
        activity: opts.activity,
      });
    },
    human(input: HumanSendLifecycleEvent) {
      return engine.handleHumanSendLifecycle(input);
    },
    current() {
      return store.requireDelegation(del.id);
    },
  };
}

// ---------------------------------------------------------------------------
// 1. P0: Multi-compaction slid-out input + tool-only silent ending
// ---------------------------------------------------------------------------

test('P0-1: 30+ compactions sliding a delivered start input out of window transitions active/running -> reviewing', async (t) => {
  const f = await setupChildRoundFixture(t);

  // Round 1 completes normally with a final answer
  f.setDetail({
    messages: [
      { id: 'u-1', role: 'user', turnId: 't-1', text: 'Start QA' },
      { id: 'a-1', role: 'assistant', turnId: 't-1', text: 'Round 1 complete', at: T0 },
    ],
    turns: [{ id: 't-1', status: 'completed', completedAt: T0 }],
    updatedAt: T0,
    activity: { state: 'idle' },
  });
  await f.emit('turn.started', { turnId: 't-1', observedAt: T0 });
  await f.emit('turn.completed', { turnId: 't-1', observedAt: T0 });
  await f.engine.flushSupervisor('sup');
  assert.equal(f.current().status, 'reviewing');
  assert.equal(f.current().autoRounds, 1);

  // Round 2 follow-up delivered via start (inputRev=2), persisted with updatedAt=T1
  await f.human({
    sessionId: 'child',
    requestId: 'req-r2',
    delivery: 'start',
    phase: 'dispatching',
    textPreview: 'Continue deep QA',
  });
  await f.human({
    sessionId: 'child',
    requestId: 'req-r2',
    delivery: 'start',
    phase: 'delivered',
    receipt: { nativeId: 'child', turnId: 't-2', clientMessageId: 'req-r2' },
  });
  // Backdate the persisted input's updated_at to T1 so the post-compaction window at T2 is strictly newer
  f.store.upsertDelegationInput(f.delegationId, {
    requestId: 'req-r2',
    state: 'delivered',
    delivery: 'start',
    turnId: 't-2',
    clientMessageId: 'req-r2',
    updatedAt: T1,
  });
  await f.emit('session.activity', { activity: { state: 'running' }, observedAt: T1 });
  assert.equal(f.current().status, 'active');
  assert.equal(f.current().lastChildActivity, 'running');

  // After 30+ compactions, t-2 is long gone from the default read window (history.before is set),
  // and the latest turn t-35 ended with commentary + tool_result (no trailing final_answer text).
  f.setDetail({
    historyBefore: 'cursor-before-t-33',
    turns: [
      { id: 't-34', status: 'completed', completedAt: '2026-12-30T18:20:00.000Z' },
      { id: 't-35', status: 'completed', completedAt: T2 },
    ],
    messages: [
      { id: 'u-35', role: 'user', turnId: 't-35', text: 'Compaction summary 35', at: T2 },
      {
        id: 'c-35',
        role: 'assistant',
        turnId: 't-35',
        phase: 'commentary',
        text: 'Writing final QA report to disk now.',
        at: T2,
      },
      { id: 'tool-35', role: 'tool', turnId: 't-35', text: 'write_file report.md OK', at: T2 },
    ],
    updatedAt: T2,
    activity: { state: 'idle' },
  });

  await f.emit('session.activity', { activity: { state: 'idle' }, observedAt: T2 });

  const after = f.current();
  assert.equal(after.status, 'reviewing', 'must transition from active/running to reviewing');
  assert.equal(after.lastChildActivity, 'idle');
  assert.equal(after.autoRounds, 2);
  assert.deepEqual(f.store.listDelegationInputs(f.delegationId), []);
  assert.match(after.lastSummary ?? '', /Writing final QA report to disk now/);

  await f.engine.flushSupervisor('sup');
  assert.equal(f.sends.length, 2);
  const parsed = parseMatterCallbackEnvelope(f.sends[1]!.text);
  assert.equal(parsed.items.length, 1);
  assert.match(f.sends[1]!.text, /Writing final QA report to disk now/);
  assert.doesNotMatch(f.sends[1]!.text, /Round 1 complete/);
});

test('P0-2: queued input is NEVER falsely treated as consumed when history.before is set', () => {
  const detail: Detail = {
    session: makeSession('child', 'QA-1', 'idle', T2),
    history: { before: 'cursor-older' },
    turns: [{ id: 't-35', status: 'completed', completedAt: T2 }],
    messages: [
      { id: 'u-35', role: 'user', turnId: 't-35', text: 'Other turn', at: T2 },
      { id: 'a-35', role: 'assistant', turnId: 't-35', text: 'Done', at: T2 },
    ],
    acceptsImages: false,
    access: { mode: 'reply' },
  };

  assert.equal(
    consumed(
      {
        requestId: 'req-q1',
        state: 'delivered',
        delivery: 'queue',
        queuedId: 'q-1',
        updatedAt: T1,
      },
      detail,
      { type: 'turn.completed', turnId: 't-35' },
    ),
    false,
    'queued inputs must remain blocked until their committed user message is observed',
  );
});

test('P0-3: fresh unconsumed delivered start input still blocks without history truncation or with stale window', () => {
  const baseDetail: Detail = {
    session: makeSession('child', 'QA-1', 'idle', T0),
    turns: [{ id: 't-1', status: 'completed', completedAt: T0 }],
    messages: [
      { id: 'u-1', role: 'user', turnId: 't-1', text: 'Round 1', at: T0 },
      { id: 'a-1', role: 'assistant', turnId: 't-1', text: 'Answer 1', at: T0 },
    ],
    acceptsImages: false,
    access: { mode: 'reply' },
  };

  // No history.before (untruncated window) -> must block even if window timestamp > updatedAt
  assert.equal(
    consumed(
      {
        requestId: 'req-new',
        state: 'delivered',
        delivery: 'start',
        turnId: 't-2',
        updatedAt: '2026-12-30T16:00:00.000Z',
      },
      baseDetail,
      { type: 'turn.completed', turnId: 't-1' },
    ),
    false,
  );

  // With history.before, but stale snapshot (T0 <= input.updatedAt T1) -> must block
  assert.equal(
    consumed(
      {
        requestId: 'req-new',
        state: 'delivered',
        delivery: 'start',
        turnId: 't-2',
        updatedAt: T1,
      },
      { ...baseDetail, history: { before: 'cursor-old' } },
      { type: 'turn.completed', turnId: 't-1' },
    ),
    false,
  );
});

test('P0-4: tool-only tail without commentary advances reviewing, and replayed idle without new turn does not replay', async (t) => {
  const f = await setupChildRoundFixture(t);

  // Round 1 completes with a normal final answer
  f.setDetail({
    messages: [
      { id: 'u-1', role: 'user', turnId: 't-1', text: 'Step 1', at: T0 },
      { id: 'a-1', role: 'assistant', turnId: 't-1', text: 'FIRST_ANSWER', at: T0 },
    ],
    turns: [{ id: 't-1', status: 'completed', completedAt: T0 }],
    updatedAt: T0,
    activity: { state: 'idle' },
  });
  await f.emit('turn.started', { turnId: 't-1', observedAt: T0 });
  await f.emit('turn.completed', { turnId: 't-1', observedAt: T0 });
  await f.engine.flushSupervisor('sup');
  assert.equal(f.current().autoRounds, 1);

  // Replaying idle with the exact same turn t-1 must NOT advance rounds
  await f.emit('session.activity', { activity: { state: 'idle' }, observedAt: T0 });
  assert.equal(f.current().autoRounds, 1);
  assert.equal(f.sends.length, 1);

  // Round 2 executes a new turn t-2 that ends purely with a tool call (no final_answer, no commentary)
  f.setDetail({
    messages: [
      { id: 'u-1', role: 'user', turnId: 't-1', text: 'Step 1', at: T0 },
      { id: 'a-1', role: 'assistant', turnId: 't-1', text: 'FIRST_ANSWER', at: T0 },
      { id: 'u-2', role: 'user', turnId: 't-2', text: 'Step 2', at: T1 },
      { id: 'tool-2', role: 'tool', turnId: 't-2', text: 'tests passed (42/42)', at: T2 },
    ],
    turns: [
      { id: 't-1', status: 'completed', completedAt: T0 },
      { id: 't-2', status: 'completed', completedAt: T2 },
    ],
    updatedAt: T2,
    activity: { state: 'idle' },
  });
  await f.emit('turn.started', { turnId: 't-2', observedAt: T1 });
  await f.emit('turn.completed', { turnId: 't-2', observedAt: T2 });
  assert.equal(f.current().status, 'reviewing');
  assert.equal(f.current().autoRounds, 2);
  assert.match(f.current().lastSummary ?? '', /\[工具调用收尾\].*tests passed/);

  await f.engine.flushSupervisor('sup');
  assert.equal(f.sends.length, 2);
  assert.match(f.sends[1]!.text, /工具调用收尾/);
  assert.doesNotMatch(f.sends[1]!.text, /FIRST_ANSWER/);

  // Replaying idle again on t-2 must NOT advance a 3rd round
  await f.emit('session.activity', { activity: { state: 'idle' }, observedAt: T2 });
  assert.equal(f.current().autoRounds, 2);
});

// ---------------------------------------------------------------------------
// 2. P1-1: MemberAnomalyNotifier 50-concurrent-member storm regression
// ---------------------------------------------------------------------------

test('P1-1: 50 concurrent unmanaged member failures across 2 matters coalesce into <= 2 listSessions and 1 batch per coordinator', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-track101-storm-'));
  const store = new MattersStore(dir);
  const m1 = store.createMatter({ title: 'Matter One' });
  const m2 = store.createMatter({ title: 'Matter Two' });
  store.assignSession(m1.id, { sessionId: 'lead-1', role: 'coordinator' });
  store.assignSession(m2.id, { sessionId: 'lead-2', role: 'coordinator' });

  const sessions: Session[] = [
    makeSession('lead-1', 'Lead 1', 'idle', T2),
    makeSession('lead-2', 'Lead 2', 'idle', T2),
  ];
  for (let i = 0; i < 50; i++) {
    const memberId = `member-${i}`;
    const matterId = i < 25 ? m1.id : m2.id;
    store.assignSession(matterId, { sessionId: memberId, role: 'member' });
    sessions.push(makeSession(memberId, `Member ${i}`, 'failed', T2));
  }

  let listSessionsCalls = 0;
  const sent: { sessionId: string; text: string }[] = [];
  const host: Partial<PierPluginServerHost> = {
    async listSessions() {
      listSessionsCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { sessions, issues: [] };
    },
    async sendSystemMessage(sessionId, text) {
      sent.push({ sessionId, text });
      return { nativeId: sessionId, turnId: `t-${sent.length}` };
    },
    log() {},
  };

  const notifier = new MemberAnomalyNotifier(store, host as PierPluginServerHost, {
    debounceMs: 25,
    maxPendingEntries: 128,
    getActivity: () => ({ state: 'idle' }),
    stopped: () => false,
  });

  t.after(async () => {
    notifier.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  // Fire 50 concurrent turn.failed events simultaneously
  await Promise.all(
    Array.from({ length: 50 }, (_, i) =>
      notifier.observe({
        type: 'turn.failed',
        source: 'native',
        observedAt: T2,
        cursor: i + 1,
        agent: 'codex',
        sessionId: `member-${i}`,
        turnId: `fail-${i}`,
        lastFailure: {
          kind: 'rate_limited',
          code: '429',
          detail: 'Rate limit exceeded',
          retryable: true,
        },
      }),
    ),
  );

  await waitFor(() => sent.length >= 2, 3000);
  // Give a brief settle window to verify no extra stray sends happen
  await new Promise((resolve) => setTimeout(resolve, 60));

  assert.ok(listSessionsCalls <= 2, `expected listSessionsCalls <= 2, got ${listSessionsCalls}`);
  assert.equal(sent.length, 2, `expected exactly 2 coordinator sends, got ${sent.length}`);
  const deliveredMembers = new Set<string>();
  let totalEventLines = 0;
  for (const msg of sent) {
    const matches = [...msg.text.matchAll(/sessionId=(member-\d+)/g)];
    totalEventLines += matches.length;
    for (const m of matches) deliveredMembers.add(m[1]!);
  }
  const avgBatchSize = totalEventLines / sent.length;
  assert.equal(deliveredMembers.size, 50, 'all 50 failed members must be reported');
  assert.ok(avgBatchSize >= 20, `expected avgBatchSize >> 1, got ${avgBatchSize}`);
});

// ---------------------------------------------------------------------------
// 3. P1-2 & P2-1: Compact SQL symmetry (SQLite + PGlite) + index + 10k bench
// ---------------------------------------------------------------------------

async function seedSymmetricSnapshotData(store: MattersStoreLike) {
  const m1 = await store.createMatter({ title: 'Core Matter' });
  const m2 = await store.createMatter({ title: 'Archived Matter' });
  await store.updateMatter(m2.id, { status: 'archived' });

  await store.upsertGlobalMemory({
    key: 'rule-active',
    title: 'Active Rule',
    content: 'Keep things clean',
  });
  await store.upsertGlobalMemory({
    key: 'rule-deleted',
    title: 'Deleted Rule',
    content: 'Old rule',
  });
  await store.deleteGlobalMemory('rule-deleted');

  await store.assignSession(m1.id, { sessionId: 'sup-1', role: 'coordinator' });
  await store.assignSession(m1.id, { sessionId: 'child-1', role: 'member' });
  await store.assignSession(m1.id, { sessionId: 'child-2', role: 'member' });
  await store.recordSessionDigest('child-1', 'Very long digest text that compact clears');

  // Open delegations
  const dOpen = await store.createDelegation({
    matterId: m1.id,
    supervisorSessionId: 'sup-1',
    childSessionId: 'child-1',
    goal: 'Active open task',
  });
  const dEscalated = await store.createDelegation({
    matterId: m1.id,
    supervisorSessionId: 'sup-1',
    childSessionId: 'child-2',
    goal: 'Needs human review',
  });
  await store.updateDelegation(dEscalated.id, {
    status: 'needs-human',
    lastSummary: 'Waiting on human',
  });

  // Multiple terminal delegations on the same (matterId, supervisorSessionId, childSessionId)
  // including a >200-char goal with Unicode/emoji and a worktree-managed terminal delegation
  const longGoal = `${'🚀'.repeat(10)} ${'long-goal-segment-'.repeat(18)}`;
  const dTermOld = await store.createDelegation({
    matterId: m1.id,
    supervisorSessionId: 'sup-1',
    childSessionId: 'child-1',
    goal: 'Older completed task',
  });
  await store.updateDelegation(dTermOld.id, { status: 'completed', lastSummary: 'Old summary' });

  const dTermWt = await store.createDelegation({
    matterId: m1.id,
    supervisorSessionId: 'sup-1',
    childSessionId: 'child-1',
    goal: 'Worktree managed completed task',
    worktreeManaged: true,
    worktreePath: '/tmp/wt-1',
    worktreeBranch: 'pier/wt-1',
    worktreeRepoRoot: '/tmp/repo',
  });
  await store.updateDelegation(dTermWt.id, { status: 'completed' });

  const dTermLatest = await store.createDelegation({
    matterId: m1.id,
    supervisorSessionId: 'sup-1',
    childSessionId: 'child-1',
    goal: longGoal,
  });
  await store.updateDelegation(dTermLatest.id, { status: 'cancelled' });

  return { m1, m2, dOpen, dEscalated, dTermOld, dTermWt, dTermLatest };
}

for (const backend of ['sqlite', 'pglite'] as const) {
  test(`P1-2 [${backend}]: SQL compactWorkspaceSnapshot() is byte-identical to compactWorkspaceSnapshot(workspaceSnapshot())`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), `pier-track101-compact-${backend}-`));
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

    await seedSymmetricSnapshotData(store);

    const full = await store.workspaceSnapshot();
    const expectedCompact = compactWorkspaceSnapshot(full);
    const sqlCompact = await store.compactWorkspaceSnapshot!();

    assert.equal(sqlCompact.globalMemoryCount, 1);
    assert.equal(full.globalMemoryCount, 1);
    assert.deepEqual(sqlCompact, expectedCompact);
    assert.equal(JSON.stringify(sqlCompact), JSON.stringify(expectedCompact));

    // Verify WorkspaceSnapshotCache cold `?compact=1` uses compactWorkspaceSnapshot() directly
    let fullCalls = 0;
    let compactCalls = 0;
    const origFull = store.workspaceSnapshot.bind(store);
    const origCompact = store.compactWorkspaceSnapshot!.bind(store);
    store.workspaceSnapshot = () => {
      fullCalls += 1;
      return origFull();
    };
    store.compactWorkspaceSnapshot = () => {
      compactCalls += 1;
      return origCompact();
    };

    const cache = new WorkspaceSnapshotCache(store, true);
    const adminCompact = await cache.getAdminResponse(true);
    assert.equal(compactCalls, 1, 'cold compact request must use SQL compact path');
    assert.equal(fullCalls, 0, 'cold compact request must NOT call full workspaceSnapshot()');

    // Warm cache hit
    const adminCompactWarm = await cache.getAdminResponse(true);
    assert.equal(adminCompactWarm.etag, adminCompact.etag);
    assert.equal(compactCalls, 1);
  });
}

test('P2-1: needs-human query hits partial index without TEMP B-TREE and attention provider eliminates N+1 getMatter', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-track101-attn-'));
  const store = new MattersStore(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const m1 = store.createMatter({ title: 'Matter Alpha' });
  const m2 = store.createMatter({ title: 'Matter Beta' });

  // Bulk insert 2,000 terminal delegations + 5 needs-human delegations across 2 matters
  const rawDb = new DatabaseSync(join(dir, 'matters.sqlite'));
  t.after(() => rawDb.close());
  rawDb.exec('BEGIN');
  const insert = rawDb.prepare(
    `INSERT INTO matter_delegations
      (id, matter_id, supervisor_session_id, child_session_id, goal, status,
       auto_rounds, max_auto_rounds, pending_callback, input_rev, dispatch_mode,
       worktree_managed, callback_revision, created_at, updated_at, completed_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, 3, 0, 1, 'work', 0, 0, ?, ?, ?)`,
  );
  for (let i = 0; i < 2000; i++) {
    const ts = new Date(Date.parse(T0) + i * 1000).toISOString();
    insert.run(
      `term-${i}`,
      m1.id,
      'sup-1',
      `child-${i % 200}`,
      `Goal ${i}`,
      'completed',
      ts,
      ts,
      ts,
    );
  }
  for (let i = 0; i < 5; i++) {
    const ts = new Date(Date.parse(T2) + i * 1000).toISOString();
    insert.run(
      `nh-${i}`,
      i < 3 ? m1.id : m2.id,
      'sup-1',
      `child-nh-${i}`,
      `Blocked ${i}`,
      'needs-human',
      ts,
      ts,
      null,
    );
  }
  rawDb.exec('COMMIT');

  const eqp = rawDb
    .prepare(
      `EXPLAIN QUERY PLAN
       SELECT * FROM matter_delegations
        WHERE status = 'needs-human'
        ORDER BY updated_at DESC, created_at ASC, id ASC`,
    )
    .all() as Array<{ detail: string }>;
  const details = eqp.map((r) => r.detail).join(' | ');
  assert.match(
    details,
    /matter_delegations_needs_human_v2/,
    `expected partial needs-human index, got: ${details}`,
  );
  assert.doesNotMatch(details, /TEMP B-TREE/, `expected zero TEMP B-TREE, got: ${details}`);

  let getMatterCalls = 0;
  const origGetMatter = store.getMatter.bind(store);
  store.getMatter = (id: string) => {
    getMatterCalls += 1;
    return origGetMatter(id);
  };

  const provider = createMatterAttentionProvider({ authorizeResource: async () => true }, store);
  const items = await provider({ principal: { id: 'admin', role: 'admin' } });
  assert.equal(items.length, 5);
  assert.equal(
    getMatterCalls,
    2,
    'must deduplicate getMatter calls per unique matterId (2, not 5)',
  );
});

test('P1-2 benchmark: 10,000 delegations cold ?compact=1 snapshot stays well under full scan latency', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-track101-bench10k-'));
  const store = new MattersStore(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const m1 = store.createMatter({ title: 'Scale Matter 1' });
  const m2 = store.createMatter({ title: 'Scale Matter 2' });
  for (let i = 0; i < 10; i++) {
    store.upsertGlobalMemory({ key: `gm-${i}`, title: `GM ${i}`, content: 'x'.repeat(200) });
  }
  for (let i = 0; i < 200; i++) {
    store.assignSession(i % 2 === 0 ? m1.id : m2.id, {
      sessionId: `sess-${i}`,
      role: i < 2 ? 'coordinator' : 'member',
    });
  }

  const rawDb = new DatabaseSync(join(dir, 'matters.sqlite'));
  t.after(() => rawDb.close());
  rawDb.exec('BEGIN');
  const insert = rawDb.prepare(
    `INSERT INTO matter_delegations
      (id, matter_id, supervisor_session_id, child_session_id, goal, status,
       auto_rounds, max_auto_rounds, last_summary, callback_json, pending_callback,
       input_rev, dispatch_mode, worktree_managed, callback_revision,
       created_at, updated_at, completed_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, 3, ?, ?, 0, 1, 'work', ?, 1, ?, ?, ?)`,
  );
  const bigSummary = 'Summary payload '.repeat(25);
  const bigCallback = JSON.stringify({
    child: { last: { state: 'idle', reply: 'r-1', updatedAt: T0 } },
  });
  for (let i = 0; i < 10_000; i++) {
    const matterId = i % 2 === 0 ? m1.id : m2.id;
    const childId = `sess-${2 + (i % 500)}`;
    const status = i < 50 ? 'active' : 'completed';
    const wt = i >= 50 && i < 80 ? 1 : 0;
    const ts = new Date(Date.parse(T0) + i * 1000).toISOString();
    insert.run(
      `del-${i}`,
      matterId,
      i % 2 === 0 ? 'sess-0' : 'sess-1',
      childId,
      `Task #${i}: ${'detail '.repeat(10)}`,
      status,
      bigSummary,
      bigCallback,
      wt,
      ts,
      ts,
      status === 'completed' ? ts : null,
    );
  }
  rawDb.exec('COMMIT');

  // Measure full scan vs SQL compact cold snapshot
  const tFullStart = performance.now();
  const full = store.workspaceSnapshot();
  const fullMs = performance.now() - tFullStart;

  const cache = new WorkspaceSnapshotCache(store, true);
  const tCompactStart = performance.now();
  const compactRes = await cache.getAdminResponse(true);
  const coldCompactMs = performance.now() - tCompactStart;

  const tWarmStart = performance.now();
  await cache.getAdminResponse(true);
  const warmCompactMs = performance.now() - tWarmStart;

  const parsedCompact = JSON.parse(compactRes.json) as { delegations: unknown[] };
  const memCompact = compactWorkspaceSnapshot(full);
  assert.equal(parsedCompact.delegations.length, memCompact.delegations.length);

  // Report metrics cleanly via test diagnostic
  t.diagnostic(
    `10k benchmark: full=${fullMs.toFixed(2)}ms (10000 rows), coldCompact=${coldCompactMs.toFixed(2)}ms (${parsedCompact.delegations.length} rows), warmCompact=${warmCompactMs.toFixed(2)}ms`,
  );
  assert.ok(
    coldCompactMs < fullMs,
    `expected coldCompact (${coldCompactMs.toFixed(2)}ms) < full (${fullMs.toFixed(2)}ms)`,
  );
});
