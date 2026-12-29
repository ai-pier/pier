import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { Detail, PierEvent, Session, SessionTurnFailure } from '@ai-pier/core';
import type {
  PierPluginServerHost,
  PluginPostgresDatabaseContext,
  PluginSqlExecutor,
} from '@ai-pier/core/runtime';
import { RecursiveDelegationEngine } from '../src/engine.ts';
import { formatMatterCallbackEnvelope, parseMatterCallbackEnvelope } from '../src/model.ts';
import { COORDINATOR_WORKFLOW } from '../src/prompts.ts';
import { PostgresMattersStore } from '../src/store-postgres.ts';
import { MattersStore } from '../src/store.ts';
import type { MattersStoreLike } from '../src/store-types.ts';

const STAMP = '2026-12-30T01:10:00.000Z';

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

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 2500) {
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
): Session {
  return {
    id,
    nativeId: id,
    agent: 'codex',
    title,
    cwd: '/tmp/pier-anomaly-test',
    activity: { state },
    updatedAt: STAMP,
  };
}

test('managed delegation callbacks append concise single-line hints for failed, stall, and interrupted outcomes', () => {
  const failedText = formatMatterCallbackEnvelope([
    {
      delegationId: 'del-fail',
      childSessionId: 'child-1',
      childTitle: 'Worker A',
      matterId: 'm-1',
      matterTitle: 'Release Gate',
      goal: 'Run test suite',
      status: 'reviewing',
      autoRounds: 1,
      maxAutoRounds: 3,
      digest: '[执行失败] runtime error',
      lastChildActivity: 'failed',
    },
  ]);
  assert.match(
    failedText,
    /异常处置：子会话执行失败，可重试\/改派，或用 pier matter cancel <id> 取消并回收。/,
  );
  assert.doesNotMatch(failedText, /人工中断：/);

  const stallText = formatMatterCallbackEnvelope([
    {
      delegationId: 'del-stall',
      childSessionId: 'child-2',
      childTitle: 'Worker B',
      matterId: 'm-1',
      matterTitle: 'Release Gate',
      goal: 'Run long build',
      status: 'active',
      autoRounds: 0,
      maxAutoRounds: 3,
      digest: '已持续 15m 无实质进展',
      eventType: 'no_progress',
      stalledMs: 900_000,
      stallAlertCount: 1,
      stallEscalationAlerts: 2,
      lastChildActivity: 'running',
    },
  ]);
  assert.match(
    stallText,
    /no_progress 巡检告警：.*可重试\/改派，或用 pier matter cancel <id> 取消并回收/,
  );
  assert.doesNotMatch(stallText, /人工中断：/);

  const interruptedText = formatMatterCallbackEnvelope([
    {
      delegationId: 'del-int',
      childSessionId: 'child-3',
      childTitle: 'Worker C',
      matterId: 'm-1',
      matterTitle: 'Release Gate',
      goal: 'Explore refactor',
      status: 'reviewing',
      autoRounds: 1,
      maxAutoRounds: 3,
      digest: '[已中断] 本轮执行已中断',
      lastChildActivity: 'interrupted',
    },
  ]);
  assert.match(
    interruptedText,
    /人工中断：子会话已被人工中断，可静默留存或视需要与用户确认原因及关联会话处理，勿擅自重启。/,
  );
  assert.doesNotMatch(interruptedText, /异常处置：/);

  const cleanText = formatMatterCallbackEnvelope([
    {
      delegationId: 'del-ok',
      childSessionId: 'child-4',
      childTitle: 'Worker D',
      matterId: 'm-1',
      matterTitle: 'Release Gate',
      goal: 'Ship patch',
      status: 'reviewing',
      autoRounds: 1,
      maxAutoRounds: 3,
      digest: 'Done',
      lastChildActivity: 'idle',
      receipt: { outcome: 'ready', testStatus: 'passed' },
    },
  ]);
  assert.doesNotMatch(cleanText, /异常处置：|人工中断：|no_progress 巡检告警/);
});

test('COORDINATOR_WORKFLOW and SKILL.md document concise failure/stall and human-interrupt guidance', async () => {
  assert.match(
    COORDINATOR_WORKFLOW,
    /失败\/卡死.*重试.*改派.*取消回收.*人工中断.*仅感知状态.*不擅自重启/,
  );
  const skillPath = new URL('../skills/pier-matters/SKILL.md', import.meta.url);
  const skillDoc = await readFile(skillPath, 'utf8');
  assert.match(
    skillDoc,
    /failure\/stall events.*retry, reassign, or cancel\/reclaim.*human-interrupt events.*observe state only.*never auto-restart/,
  );
});

async function createBackendFixture(
  t: TestContext,
  backend: 'sqlite' | 'postgres',
  debounceMs = 25,
) {
  let store: MattersStoreLike;
  let sqliteDir: string | undefined;
  let pg: PGlite | undefined;

  if (backend === 'sqlite') {
    sqliteDir = await mkdtemp(join(tmpdir(), 'pier-member-anomaly-'));
    t.after(async () => {
      await store.close();
      await rm(sqliteDir!, { recursive: true, force: true });
    });
    store = new MattersStore(sqliteDir);
  } else {
    pg = new PGlite();
    t.after(async () => {
      await store.close();
      await pg!.close();
    });
    const pgStore = new PostgresMattersStore(createPGliteContext(pg));
    await pgStore.init();
    store = pgStore;
  }

  const sessions = new Map<string, Session>();
  const sentMessages: Array<{ sessionId: string; text: string; requestId: string }> = [];
  const logs: Array<{ level: string; message: string; meta?: Record<string, unknown> }> = [];

  const host: Partial<PierPluginServerHost> = {
    async listSessions() {
      return { sessions: [...sessions.values()], issues: [] };
    },
    async readSession(id) {
      const s = sessions.get(id) ?? makeSession(id);
      const detail: Detail = {
        session: s,
        messages: [],
        acceptsImages: false,
        access: { mode: 'reply' },
      };
      return detail;
    },
    async sendSystemMessage(sessionId, text, requestId) {
      sentMessages.push({ sessionId, text, requestId });
      return { nativeId: sessionId, turnId: `sys-${sentMessages.length}` };
    },
    emitPluginEvent() {},
    notifyWorkspaceChange() {},
    log(level, message, meta) {
      logs.push({ level, message, meta });
    },
  };

  const engine = new RecursiveDelegationEngine(store, host as PierPluginServerHost, {
    coalesceMs: 25,
    memberAnomalyDebounceMs: debounceMs,
  });
  t.after(() => engine.close());

  let cursor = 0;
  const emitEvent = async (
    type: PierEvent['type'],
    sessionId: string,
    extra: Partial<PierEvent> = {},
  ) => {
    await engine.handleEvent({
      type,
      source: 'native',
      observedAt: STAMP,
      cursor: ++cursor,
      agent: 'codex',
      sessionId,
      ...extra,
    });
  };

  const insertUnfocusedBinding = async (sessionId: string, matterId: string) => {
    const nowIso = new Date().toISOString();
    if (backend === 'sqlite') {
      const rawDb = new DatabaseSync(join(sqliteDir!, 'matters.sqlite'));
      rawDb
        .prepare(
          `INSERT INTO matter_sessions(session_id, matter_id, role, context_mode, work_state, focused, joined_at, updated_at)
           VALUES(?, ?, 'member', 'organize', 'active', 0, ?, ?)`,
        )
        .run(sessionId, matterId, nowIso, nowIso);
      rawDb.close();
    } else {
      await pg!.query(
        `INSERT INTO public.pier_matters_sessions(session_id, matter_id, role, context_mode, work_state, focused, joined_at, updated_at)
         VALUES($1, $2, 'member', 'organize', 'active', FALSE, $3, $4)`,
        [sessionId, matterId, nowIso, nowIso],
      );
    }
  };

  return {
    store,
    engine,
    sessions,
    sentMessages,
    logs,
    emitEvent,
    insertUnfocusedBinding,
  };
}

for (const backend of ['sqlite', 'postgres'] as const) {
  test(`[${backend}] unmanaged active member turn.failed and turn.interrupted notify coordinator without restarting child`, async (t) => {
    const f = await createBackendFixture(t, backend, 20);
    const matter = await f.store.createMatter({ title: 'Core Parity' });
    await f.store.assignSession(matter.id, { sessionId: 'lead-1', role: 'coordinator' });
    await f.store.assignSession(matter.id, { sessionId: 'member-fail', role: 'member' });
    await f.store.assignSession(matter.id, { sessionId: 'member-int', role: 'member' });

    f.sessions.set('lead-1', makeSession('lead-1', 'Lead Coordinator'));
    f.sessions.set('member-fail', makeSession('member-fail', 'Unmanaged Worker A', 'failed'));
    f.sessions.set('member-int', makeSession('member-int', 'Unmanaged Worker B', 'interrupted'));

    const failure: SessionTurnFailure = {
      kind: 'unknown',
      code: 'tool_crash',
      detail: 'Subprocess exited with code 1 (Authorization: Bearer sk-secret-1234567890)',
      retryable: true,
      observedAt: STAMP,
      agent: 'codex',
    };
    await f.emitEvent('turn.failed', 'member-fail', { turnId: 'turn-f1', lastFailure: failure });
    await f.emitEvent('turn.interrupted', 'member-int', { turnId: 'turn-i1' });

    await waitFor(() => f.sentMessages.length >= 2);
    assert.equal(f.sentMessages.length, 2);
    assert.ok(f.sentMessages.every((m) => m.sessionId === 'lead-1'));
    assert.equal(
      f.sentMessages.filter((m) => m.sessionId === 'member-fail' || m.sessionId === 'member-int')
        .length,
      0,
      'must never send auto-restart messages to child sessions',
    );

    const failMsg = f.sentMessages.find((m) => m.text.includes('event=member_failed'));
    assert.ok(failMsg, 'expected member_failed event');
    assert.equal(parseMatterCallbackEnvelope(failMsg.text).isCallback, true);
    assert.match(failMsg.text, /sessionId=member-fail/);
    assert.match(failMsg.text, /matter=Core Parity/);
    assert.match(failMsg.text, /failureKind=unknown/);
    assert.doesNotMatch(failMsg.text, /sk-secret-1234567890/);
    assert.match(failMsg.text, /可排查原因或标记为 done\/archived 收尾/);

    const intMsg = f.sentMessages.find((m) => m.text.includes('event=member_interrupted'));
    assert.ok(intMsg, 'expected member_interrupted event');
    assert.equal(parseMatterCallbackEnvelope(intMsg.text).isCallback, true);
    assert.match(intMsg.text, /sessionId=member-int/);
    assert.match(intMsg.text, /已被人工中断/);
    assert.match(intMsg.text, /绝不自动重启该子会话/);
  });

  test(`[${backend}] strict guards: coordinator, done/archived, open delegation, dedupe, debounce coalescing, multi-matter isolation, zero cold-start replay, and close() cleanup`, async (t) => {
    const f = await createBackendFixture(t, backend, 40);
    const matterA = await f.store.createMatter({ title: 'Matter Alpha' });
    const matterB = await f.store.createMatter({ title: 'Matter Beta' });
    const matterNoLead = await f.store.createMatter({ title: 'No Lead Matter' });

    await f.store.assignSession(matterA.id, { sessionId: 'lead-a', role: 'coordinator' });
    await f.store.assignSession(matterB.id, { sessionId: 'lead-b', role: 'coordinator' });

    // Done & archived members
    await f.store.assignSession(matterA.id, { sessionId: 'member-done', role: 'member' });
    await f.store.updateSessionIndex('member-done', { matterId: matterA.id, workState: 'done' });
    await f.store.assignSession(matterA.id, { sessionId: 'member-archived', role: 'member' });
    await f.store.updateSessionIndex('member-archived', {
      matterId: matterA.id,
      workState: 'archived',
    });

    // Managed member with open delegation (must NOT emit member_failed / member_interrupted)
    await f.store.assignSession(matterA.id, { sessionId: 'member-managed', role: 'member' });
    await f.store.createDelegation({
      matterId: matterA.id,
      supervisorSessionId: 'lead-a',
      childSessionId: 'member-managed',
      goal: 'Managed work',
    });

    // Member in matter without active coordinator
    await f.store.assignSession(matterNoLead.id, { sessionId: 'member-orphan', role: 'member' });

    // Multi-matter member: focused active in Matter A, unfocused active in Matter B
    await f.store.assignSession(matterA.id, { sessionId: 'member-multi', role: 'member' });
    await f.insertUnfocusedBinding('member-multi', matterB.id);

    // Dedupe + debounce coalescing member
    await f.store.assignSession(matterA.id, { sessionId: 'member-burst', role: 'member' });

    for (const id of [
      'lead-a',
      'lead-b',
      'member-done',
      'member-archived',
      'member-managed',
      'member-orphan',
      'member-multi',
      'member-burst',
    ]) {
      f.sessions.set(id, makeSession(id));
    }

    // 1. Coordinator itself, done member, archived member, orphan member -> 0 reports
    await f.emitEvent('turn.failed', 'lead-a', { turnId: 't-lead' });
    await f.emitEvent('turn.interrupted', 'lead-a', { turnId: 't-lead-i' });
    await f.emitEvent('turn.failed', 'member-done', { turnId: 't-done' });
    await f.emitEvent('turn.interrupted', 'member-archived', { turnId: 't-arch' });
    await f.emitEvent('turn.failed', 'member-orphan', { turnId: 't-orphan' });

    // 2. Managed member with open delegation -> 0 member_* reports (only delegation callback)
    await f.emitEvent('turn.failed', 'member-managed', { turnId: 't-managed' });

    // 3. Cold-start replay via handleTerminalReplayEvent -> 0 member_* reports
    await f.engine.handleTerminalReplayEvent({
      type: 'turn.failed',
      source: 'native',
      observedAt: STAMP,
      cursor: 999,
      agent: 'codex',
      sessionId: 'member-burst',
      turnId: 't-cold-replay',
    });

    // 4. Multi-matter isolation -> only Matter A coordinator receives member-multi event, never Matter B
    await f.emitEvent('turn.failed', 'member-multi', { turnId: 't-multi-1' });

    // 5. Same (matterId, sessionId, kind, turnId) duplicate + debounce coalescing of 2 distinct turns
    await f.emitEvent('turn.failed', 'member-burst', { turnId: 't-burst-1' });
    await f.emitEvent('turn.failed', 'member-burst', { turnId: 't-burst-1' }); // exact duplicate -> dropped
    await f.emitEvent('turn.interrupted', 'member-burst', { turnId: 't-burst-2' }); // coalesced into 1

    // Wait for managed delegation callback to wake lead-a (which transitions lead-a to running).
    await waitFor(() => f.sentMessages.some((m) => m.text.includes('delegationId=')));
    // Once debounce expires while lead-a is busy, unmanaged anomaly notifications defer cleanly
    // until lead-a returns to idle.
    await new Promise((resolve) => setTimeout(resolve, 70));
    await f.emitEvent('turn.completed', 'lead-a', { turnId: 'lead-review-1' });

    await waitFor(() => f.sentMessages.filter((m) => m.text.includes('event=member_')).length >= 2);
    // Allow any stray timers to settle before asserting exact counts
    await new Promise((resolve) => setTimeout(resolve, 90));

    const memberEvents = f.sentMessages.filter((m) => m.text.includes('event=member_'));
    assert.equal(
      memberEvents.length,
      2,
      `expected exactly 2 member anomaly notifications, got ${memberEvents.length}`,
    );

    // Verify zero leaks to Matter B coordinator
    assert.equal(
      memberEvents.filter((m) => m.sessionId === 'lead-b').length,
      0,
      'unfocused Matter B binding must never notify Matter B coordinator',
    );
    // Verify multi-matter member notified only Matter A
    const multiEvent = memberEvents.find((m) => m.text.includes('sessionId=member-multi'));
    assert.ok(multiEvent);
    assert.equal(multiEvent.sessionId, 'lead-a');
    assert.match(multiEvent.text, /matter=Matter Alpha/);

    // Verify burst member coalesced 2 distinct turns into 1 notification (deduping the repeated turn-1)
    const burstEvent = memberEvents.find((m) => m.text.includes('sessionId=member-burst'));
    assert.ok(burstEvent);
    assert.equal(burstEvent.sessionId, 'lead-a');
    assert.match(burstEvent.text, /event=member_interrupted/);
    assert.match(burstEvent.text, /coalesced=2/);

    // Re-emitting exact already-seen turnId after flush must still be deduped (0 new sends)
    const countBeforeRepeat = f.sentMessages.filter((m) => m.text.includes('event=member_')).length;
    await f.emitEvent('turn.failed', 'member-multi', { turnId: 't-multi-1' });
    await new Promise((resolve) => setTimeout(resolve, 70));
    assert.equal(
      f.sentMessages.filter((m) => m.text.includes('event=member_')).length,
      countBeforeRepeat,
      'duplicate (matterId, sessionId, kind, turnId) after flush must be deduped',
    );

    // 6. close() clears all pending timers and prevents any late send
    await f.emitEvent('turn.failed', 'member-multi', { turnId: 't-after-close' });
    assert.equal(f.engine.hasMemberAnomalyTimers(), true);
    f.engine.close();
    assert.equal(f.engine.hasMemberAnomalyTimers(), false);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(
      f.sentMessages.filter((m) => m.text.includes('event=member_')).length,
      countBeforeRepeat,
      'close() must cancel pending debounce timers with zero late sends',
    );
  });
}
