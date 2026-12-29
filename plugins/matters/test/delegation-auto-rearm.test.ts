import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { z } from 'zod';
import {
  formatPeerMessageEnvelope,
  type Detail,
  type PierEvent,
  type Receipt,
  type Session,
} from '@ai-pier/core';
import type {
  PierPluginServerHost,
  PluginPostgresDatabaseContext,
  PluginSqlExecutor,
} from '@ai-pier/core/plugin';
import { callback, delegationCloseReason } from '../src/callback-state.ts';
import { childRound } from '../src/child-round.ts';
import { prepareDelegationAutoRearm } from '../src/delegation-rearm.ts';
import { RecursiveDelegationEngine } from '../src/engine.ts';
import { MattersStore } from '../src/store.ts';
import { PostgresMattersStore } from '../src/store-postgres.ts';
import type { MattersStoreLike } from '../src/store-types.ts';

type StoreBackend = 'sqlite' | 'pglite';

// Exact baseline 2083aa18 strictObject callback_json schema for bidirectional compatibility assertions.
const legacyDeliverySchema = z.strictObject({
  requestId: z.uuid(),
  attempt: z.int().nonnegative(),
  phase: z.enum([
    'sending',
    'busy',
    'retry_wait',
    'unconfirmed',
    'delivered',
    'stopped',
    'supervisor_unavailable',
  ]),
  turnId: z.string().min(1).optional(),
  early: z
    .strictObject({
      type: z.enum(['turn.completed', 'turn.failed', 'turn.interrupted']),
      requestId: z.string().min(1).optional(),
      turnId: z.string().min(1).optional(),
    })
    .optional(),
  recoverableCode: z.string().min(1).optional(),
  resumeStatus: z.enum(['reviewing', 'waiting-approval']).optional(),
});
const legacyCallbackJsonSchema = z.union([
  legacyDeliverySchema.extend({ child: childRound.optional() }),
  z.strictObject({ child: childRound, deferredDelivery: legacyDeliverySchema.optional() }),
]);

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

interface RawDelegationCols {
  callback_json: string | null;
  close_reason: string | null;
  rearm_meta_json: string | null;
}

async function openStore(
  t: TestContext,
  backend: StoreBackend,
): Promise<{
  store: MattersStoreLike;
  readRawRow: (delegationId: string) => Promise<RawDelegationCols>;
}> {
  if (backend === 'sqlite') {
    const dir = await mkdtemp(join(tmpdir(), 'pier-rearm-sqlite-'));
    const store = new MattersStore(dir);
    t.after(async () => {
      store.close();
      await rm(dir, { recursive: true, force: true });
    });
    return {
      store,
      async readRawRow(delegationId: string) {
        const reader = new DatabaseSync(join(dir, 'matters.sqlite'), { readOnly: true });
        try {
          const row = reader
            .prepare(
              'SELECT callback_json, close_reason, rearm_meta_json FROM matter_delegations WHERE id = ?',
            )
            .get(delegationId) as RawDelegationCols | undefined;
          assert.ok(row, 'raw sqlite delegation row must exist');
          return row;
        } finally {
          reader.close();
        }
      },
    };
  }
  const pg = new PGlite();
  const store = new PostgresMattersStore(createPgliteContext(pg));
  await store.init();
  t.after(async () => {
    await store.close();
    await pg.close();
  });
  return {
    store,
    async readRawRow(delegationId: string) {
      const res = await pg.query<RawDelegationCols>(
        'SELECT callback_json, close_reason, rearm_meta_json FROM public.pier_matters_delegations WHERE id = $1',
        [delegationId],
      );
      assert.ok(res.rows[0], 'raw pglite delegation row must exist');
      return res.rows[0];
    },
  };
}

interface Harness {
  store: MattersStoreLike;
  engine: RecursiveDelegationEngine;
  matterId: string;
  delegationId: string;
  wakes: Array<{ supervisor: string; text: string; requestId: string }>;
  rearmLogs: Array<Record<string, unknown>>;
  cycleLogs: Array<Record<string, unknown>>;
  readRawRow: (delegationId: string) => Promise<RawDelegationCols>;
  setChildHistory: (
    turns: Array<{
      userText: string;
      replyId?: string;
      replyText?: string;
      turnId: string;
      sourceMessageId?: string;
    }>,
    state?: Session['activity']['state'],
  ) => void;
  emit: (
    event: Partial<PierEvent> & { type: PierEvent['type']; sessionId: string },
  ) => Promise<void>;
  simulateSend: (input: {
    sessionId?: string;
    text: string;
    isHumanSend: boolean;
    requestId?: string;
    deliver?: boolean;
    receipt?: Receipt;
    delivery?: 'start' | 'steer' | 'queue';
    withHumanLifecycle?: boolean;
    contributorFirst?: boolean;
    beforeDelivered?: () => Promise<void>;
  }) => Promise<{ requestId: string; hasHook: boolean }>;
  completeRoundOneAndAutoIdle: () => Promise<void>;
}

async function createHarness(
  t: TestContext,
  backend: StoreBackend,
  options?: { maxAutoRounds?: number },
): Promise<Harness> {
  const { store, readRawRow } = await openStore(t, backend);
  const matter = await store.createMatter({ title: 'Track 85 Rearm Matter' });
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
    goal: 'Implement feature and pass review',
    doneWhen: ['Implement core logic', 'Pass independent review', 'Pass CI gates'],
    maxAutoRounds: options?.maxAutoRounds ?? 5,
  });

  const childState: {
    activity: Session['activity']['state'];
    messages: Detail['messages'];
    turns: NonNullable<Detail['turns']>;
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
  const rearmLogs: Array<Record<string, unknown>> = [];
  const cycleLogs: Array<Record<string, unknown>> = [];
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
        return {
          session: makeSession('child-a', childState.activity),
          acceptsImages: false,
          access: { mode: 'reply' },
          messages: childState.messages,
          turns: childState.turns,
        };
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
    log(level, name, fields) {
      if (name === 'pier.matters.delegation_auto_rearmed' && fields) {
        rearmLogs.push(fields);
      }
      if (name === 'pier.matters.delegation_auto_rearm_skipped_cycle' && fields) {
        cycleLogs.push(fields);
      }
      if (level === 'error' || name === 'pier.matters.engine_event_failed') {
        errors.push(name);
      }
    },
  };

  const engine = new RecursiveDelegationEngine(store, host as PierPluginServerHost, {
    coalesceMs: 60_000,
    transientRetryBaseMs: 60_000,
    transientRetryLimit: 1,
  });
  t.after(() => {
    engine.close();
    assert.deepEqual(errors, []);
  });

  await engine.markChildRunning(delegation.id, 'child-a');

  let cursor = 0;
  const setChildHistory: Harness['setChildHistory'] = (turns, state = 'idle') => {
    childState.activity = state;
    childState.updatedAt = new Date().toISOString();
    childState.messages = turns.flatMap((turn, idx) => [
      {
        id: `u-${idx + 1}`,
        turnId: turn.turnId,
        role: 'user' as const,
        text: turn.userText,
        ...(turn.sourceMessageId && { sourceMessageId: turn.sourceMessageId }),
      },
      ...(turn.replyId && turn.replyText
        ? [
            {
              id: turn.replyId,
              turnId: turn.turnId,
              role: 'assistant' as const,
              text: turn.replyText,
            },
          ]
        : []),
    ]);
    childState.turns = turns.map((turn) => ({ id: turn.turnId, status: 'completed' as const }));
  };

  const emit: Harness['emit'] = async (partial) => {
    await engine.handleEvent({
      cursor: ++cursor,
      agent: 'codex',
      source: 'native',
      observedAt: new Date().toISOString(),
      ...partial,
    });
  };

  const simulateSend: Harness['simulateSend'] = async ({
    sessionId = 'child-a',
    text,
    isHumanSend,
    requestId = randomUUID(),
    deliver = true,
    receipt = { nativeId: sessionId, turnId: 'child-turn-2' },
    delivery = 'start',
    withHumanLifecycle = isHumanSend,
    contributorFirst = false,
    beforeDelivered,
  }) => {
    const hook = await prepareDelegationAutoRearm({
      sessionId,
      matterId: matter.id,
      text,
      requestId,
      isHumanSend,
      store,
      engine,
    });
    if (withHumanLifecycle) {
      await engine.handleHumanSendLifecycle({
        sessionId,
        requestId,
        phase: 'dispatching',
        delivery,
        textPreview: text.slice(0, 240),
      });
    }
    if (beforeDelivered) await beforeDelivered();
    if (deliver) {
      if (contributorFirst) {
        if (hook) await hook();
        if (withHumanLifecycle) {
          await engine.handleHumanSendLifecycle({
            sessionId,
            requestId,
            phase: 'delivered',
            delivery,
            receipt,
          });
        }
      } else {
        if (withHumanLifecycle) {
          await engine.handleHumanSendLifecycle({
            sessionId,
            requestId,
            phase: 'delivered',
            delivery,
            receipt,
          });
        }
        if (hook) await hook();
      }
    } else if (withHumanLifecycle) {
      await engine.handleHumanSendLifecycle({
        sessionId,
        requestId,
        phase: 'failed',
        code: 'send_failed',
      });
    }
    return { requestId, hasHook: Boolean(hook) };
  };

  const completeRoundOneAndAutoIdle = async () => {
    setChildHistory(
      [
        {
          userText: 'Initial task',
          replyId: 'reply-1',
          replyText: 'Round 1 commit ready for review',
          turnId: 'child-turn-1',
        },
      ],
      'idle',
    );
    await emit({ type: 'turn.completed', sessionId: 'child-a', turnId: 'child-turn-1' });
    const reviewing = await store.requireDelegation(delegation.id);
    assert.equal(reviewing.status, 'reviewing');
    assert.equal(reviewing.pendingCallback, true);
    assert.equal(reviewing.autoRounds, 1);

    await engine.flushSupervisor('sup');
    assert.equal(wakes.length, 1);
    const afterWake = await store.requireDelegation(delegation.id);
    assert.equal(afterWake.status, 'reviewing');
    assert.equal(afterWake.pendingCallback, false);

    // Supervisor finishes its review turn after dispatching independent reviewer R without directly messaging child-a.
    await emit({
      type: 'turn.completed',
      sessionId: 'sup',
      turnId: 'sup-turn-1',
      requestId: wakes[0]!.requestId,
    });
    const closed = await store.requireDelegation(delegation.id);
    assert.equal(closed.status, 'completed');
    assert.equal(delegationCloseReason(closed), 'auto_idle');
    const binding = await store.getBinding('child-a');
    assert.equal(binding?.workState, 'done');
  };

  return {
    store,
    engine,
    matterId: matter.id,
    delegationId: delegation.id,
    wakes,
    rearmLogs,
    cycleLogs,
    readRawRow,
    setChildHistory,
    emit,
    simulateSend,
    completeRoundOneAndAutoIdle,
  };
}

for (const backend of ['sqlite', 'pglite'] as const) {
  test(`[${backend}] P1-7 bidirectional compat: callback_json stays 100% readable by legacy strictObject across auto_idle, rearm, and explicit close`, async (t) => {
    const h = await createHarness(t, backend);
    await h.completeRoundOneAndAutoIdle();

    const checkLegacyParse = async (expectedCloseReason: string | null) => {
      const raw = await h.readRawRow(h.delegationId);
      assert.equal(raw.close_reason, expectedCloseReason);
      if (raw.callback_json !== null) {
        const parsed = JSON.parse(raw.callback_json);
        assert.doesNotThrow(() => legacyCallbackJsonSchema.parse(parsed));
        assert.equal('closeReason' in parsed, false);
        assert.equal('lastRearmRequestId' in parsed, false);
      }
      return raw;
    };

    await checkLegacyParse('auto_idle');

    // Re-arm and verify callback_json still passes legacy strictObject while rearm_meta_json stores metadata
    const { requestId } = await h.simulateSend({
      text: 'Rework mentioning <pier-matter-events> in body text',
      isHumanSend: false,
    });
    const rearmedRaw = await checkLegacyParse(null);
    assert.ok(rearmedRaw.rearm_meta_json?.includes(requestId));

    // Explicit close and verify again
    await h.store.updateDelegation(h.delegationId, { status: 'completed' });
    await checkLegacyParse('explicit');
  });

  test(`[${backend}] incident repro + body reference to <pier-matter-events>: re-arms and wakes supervisor on round 2`, async (t) => {
    const h = await createHarness(t, backend);
    await h.completeRoundOneAndAutoIdle();

    // Top-level Matters callback envelope is ignored, while plain body mention still re-arms.
    const { hasHook: envelopeHook } = await h.simulateSend({
      text: '<pier-matter-events matterId="m1">system callback</pier-matter-events>',
      isHumanSend: false,
    });
    assert.equal(envelopeHook, false);
    assert.equal((await h.store.requireDelegation(h.delegationId)).status, 'completed');

    const reworkText = formatPeerMessageEnvelope(
      'Fix <pier-matter-events> parsing issue #1 and re-run tests',
      { fromSessionId: 'sup', replyMode: 'none' },
    );
    const { requestId } = await h.simulateSend({ text: reworkText, isHumanSend: false });

    const rearmed = await h.store.requireDelegation(h.delegationId);
    assert.equal(rearmed.status, 'active');
    assert.equal(rearmed.completedAt, undefined);
    assert.equal(rearmed.pendingCallback, false);
    assert.equal(delegationCloseReason(rearmed), undefined);
    assert.equal(callback(rearmed).child?.waiting, true);
    assert.equal(callback(rearmed).child?.last?.reply, 'reply-1');
    assert.equal((await h.store.getBinding('child-a'))?.workState, 'active');
    assert.equal(h.rearmLogs.length, 1);
    assert.equal(h.rearmLogs[0]?.previousStatus, 'completed');
    assert.equal(h.rearmLogs[0]?.senderKind, 'agent');
    assert.equal(h.rearmLogs[0]?.requestId, requestId);

    // Replay of the exact same requestId is strictly idempotent.
    const revBeforeReplay = callback(rearmed).revision;
    await h.simulateSend({ text: reworkText, isHumanSend: false, requestId });
    assert.equal(
      callback(await h.store.requireDelegation(h.delegationId)).revision,
      revBeforeReplay,
    );
    assert.equal(h.rearmLogs.length, 1);

    h.setChildHistory(
      [
        {
          userText: 'Initial task',
          replyId: 'reply-1',
          replyText: 'Round 1 commit ready for review',
          turnId: 'child-turn-1',
        },
        {
          userText: reworkText,
          replyId: 'reply-2',
          replyText: 'Round 2 rework commit landed and verified',
          turnId: 'child-turn-2',
        },
      ],
      'idle',
    );
    await h.emit({ type: 'turn.completed', sessionId: 'child-a', turnId: 'child-turn-2' });

    const round2 = await h.store.requireDelegation(h.delegationId);
    assert.equal(round2.status, 'reviewing');
    assert.equal(round2.pendingCallback, true);
    assert.equal(round2.autoRounds, 2);

    await h.engine.flushSupervisor('sup');
    assert.equal(h.wakes.length, 2);
    assert.match(h.wakes[1]!.text, /<pier-matter-events/);
    assert.match(h.wakes[1]!.text, /Round 2 rework commit landed and verified/);
  });

  test(`[${backend}] P1-1 history lag: new turnId with stale reply-1 never re-delivers reply-1 and delivers reply-2 via message.added even at inputRev=1`, async (t) => {
    // Subcase A: turn.completed arrives after re-arm while snapshot still only has reply-1
    const h = await createHarness(t, backend);
    await h.completeRoundOneAndAutoIdle();

    await h.simulateSend({ text: 'Fix bug #2', isHumanSend: false });
    assert.equal((await h.store.requireDelegation(h.delegationId)).inputRev, 1);

    // Snapshot lags: turn-2 user prompt committed, but assistant reply-2 is NOT written yet (still ends at reply-1)
    h.setChildHistory(
      [
        {
          userText: 'Initial task',
          replyId: 'reply-1',
          replyText: 'Round 1 commit ready for review',
          turnId: 'child-turn-1',
        },
        {
          userText: 'Fix bug #2',
          turnId: 'child-turn-2',
        },
      ],
      'idle',
    );
    await h.emit({ type: 'turn.completed', sessionId: 'child-a', turnId: 'child-turn-2' });

    // Must NOT promote stale reply-1 as round 2!
    const lagged = await h.store.requireDelegation(h.delegationId);
    assert.equal(lagged.status, 'active');
    assert.equal(lagged.pendingCallback, false);
    assert.equal(lagged.autoRounds, 1);
    assert.equal(h.wakes.length, 1);

    // Real reply-2 lands and snapshot emits message.added -> MUST trigger round 2 callback with reply-2
    h.setChildHistory(
      [
        {
          userText: 'Initial task',
          replyId: 'reply-1',
          replyText: 'Round 1 commit ready for review',
          turnId: 'child-turn-1',
        },
        {
          userText: 'Fix bug #2',
          replyId: 'reply-2',
          replyText: 'Real round 2 fix verified',
          turnId: 'child-turn-2',
        },
      ],
      'idle',
    );
    await h.emit({
      type: 'message.added',
      sessionId: 'child-a',
      source: 'snapshot',
      messageId: 'reply-2',
    });

    const settled = await h.store.requireDelegation(h.delegationId);
    assert.equal(settled.status, 'reviewing');
    assert.equal(settled.pendingCallback, true);
    assert.equal(settled.autoRounds, 2);
    await h.engine.flushSupervisor('sup');
    assert.equal(h.wakes.length, 2);
    assert.match(h.wakes[1]!.text, /Real round 2 fix verified/);

    // Subcase B: terminal arrives BEFORE onDelivered while history still lags at reply-1, then reply-2 arrives later
    const h2 = await createHarness(t, backend);
    await h2.completeRoundOneAndAutoIdle();
    await h2.simulateSend({
      text: 'Fast lagged rework',
      isHumanSend: false,
      beforeDelivered: async () => {
        h2.setChildHistory(
          [
            {
              userText: 'Initial task',
              replyId: 'reply-1',
              replyText: 'Round 1 commit ready for review',
              turnId: 'child-turn-1',
            },
            { userText: 'Fast lagged rework', turnId: 'child-turn-2' },
          ],
          'idle',
        );
        await h2.emit({ type: 'turn.completed', sessionId: 'child-a', turnId: 'child-turn-2' });
      },
    });
    assert.equal((await h2.store.requireDelegation(h2.delegationId)).status, 'active');
    assert.equal(h2.wakes.length, 1);

    h2.setChildHistory(
      [
        {
          userText: 'Initial task',
          replyId: 'reply-1',
          replyText: 'Round 1 commit ready for review',
          turnId: 'child-turn-1',
        },
        {
          userText: 'Fast lagged rework',
          replyId: 'reply-2',
          replyText: 'Delayed reply-2 after early terminal',
          turnId: 'child-turn-2',
        },
      ],
      'idle',
    );
    await h2.emit({
      type: 'message.added',
      sessionId: 'child-a',
      source: 'snapshot',
      messageId: 'reply-2',
    });
    assert.equal((await h2.store.requireDelegation(h2.delegationId)).status, 'reviewing');
    await h2.engine.flushSupervisor('sup');
    assert.equal(h2.wakes.length, 2);
    assert.match(h2.wakes[1]!.text, /Delayed reply-2 after early terminal/);
  });

  test(`[${backend}] P1-2 queued human cancellation and definitive drain failure atomically roll back to original completed(auto_idle) and member workState`, async (t) => {
    for (const failCode of ['queue_cancelled', 'permission_denied'] as const) {
      const h = await createHarness(t, backend);
      await h.completeRoundOneAndAutoIdle();
      const before = await h.store.requireDelegation(h.delegationId);
      const originalCompletedAt = before.completedAt;
      assert.ok(originalCompletedAt);
      assert.equal((await h.store.getBinding('child-a'))?.workState, 'done');

      const submissionId = randomUUID();
      await h.engine.handleHumanSendLifecycle({
        sessionId: 'child-a',
        requestId: submissionId,
        submissionId,
        phase: 'dispatching',
        delivery: 'queue',
        textPreview: 'Queued then failed',
      });
      await h.engine.handleHumanSendLifecycle({
        sessionId: 'child-a',
        requestId: submissionId,
        submissionId,
        phase: 'delivered',
        delivery: 'queue',
        receipt: { nativeId: 'child-a', queued: true, queuedId: `q-${failCode}` },
      });

      assert.equal((await h.store.requireDelegation(h.delegationId)).status, 'active');
      assert.equal((await h.store.getBinding('child-a'))?.workState, 'active');

      // Queue item is cancelled or definitively fails on drain -> MUST atomically roll back!
      await h.engine.handleHumanSendLifecycle({
        sessionId: 'child-a',
        requestId: randomUUID(),
        submissionId,
        phase: 'failed',
        code: failCode,
      });

      const restored = await h.store.requireDelegation(h.delegationId);
      assert.equal(restored.status, 'completed');
      assert.equal(delegationCloseReason(restored), 'auto_idle');
      assert.equal(restored.completedAt, originalCompletedAt);
      assert.equal((await h.store.getBinding('child-a'))?.workState, 'done');
    }
  });

  test(`[${backend}] P1-3 queued drain fast-completion without sourceMessageId AND reverse-order contributor/lifecycle idempotency`, async (t) => {
    // Subcase A: queued human follow-up finishes BEFORE drain ACK arrives, with NO sourceMessageId in history
    const q = await createHarness(t, backend);
    await q.completeRoundOneAndAutoIdle();
    const submissionId = randomUUID();
    await q.engine.handleHumanSendLifecycle({
      sessionId: 'child-a',
      requestId: submissionId,
      submissionId,
      phase: 'dispatching',
      delivery: 'queue',
      textPreview: 'Queued fast drain',
    });
    await q.engine.handleHumanSendLifecycle({
      sessionId: 'child-a',
      requestId: submissionId,
      submissionId,
      phase: 'delivered',
      delivery: 'queue',
      receipt: { nativeId: 'child-a', queued: true, queuedId: 'q-fast' },
    });

    const drainRequestId = randomUUID();
    await q.engine.handleHumanSendLifecycle({
      sessionId: 'child-a',
      requestId: drainRequestId,
      submissionId,
      phase: 'dispatching',
      delivery: 'start',
      textPreview: 'Queued fast drain',
    });

    // Child finishes turn-2 BEFORE drain ACK arrives, and history has NO sourceMessageId!
    q.setChildHistory(
      [
        {
          userText: 'Initial task',
          replyId: 'reply-1',
          replyText: 'Round 1 commit ready for review',
          turnId: 'child-turn-1',
        },
        {
          userText: 'Queued fast drain',
          replyId: 'reply-2',
          replyText: 'Fast drained turn without sourceMessageId',
          turnId: 'child-turn-2',
        },
      ],
      'idle',
    );
    await q.emit({ type: 'turn.completed', sessionId: 'child-a', turnId: 'child-turn-2' });
    // Still blocked by queued input until drain ACK provides turnId
    assert.equal((await q.store.requireDelegation(q.delegationId)).status, 'active');

    // Drain ACK arrives -> reconciles immediately and wakes supervisor!
    await q.engine.handleHumanSendLifecycle({
      sessionId: 'child-a',
      requestId: drainRequestId,
      submissionId,
      phase: 'delivered',
      receipt: { nativeId: 'child-a', turnId: 'child-turn-2' },
    });

    assert.equal((await q.store.requireDelegation(q.delegationId)).status, 'reviewing');
    await q.engine.flushSupervisor('sup');
    assert.equal(q.wakes.length, 2);
    assert.match(q.wakes[1]!.text, /Fast drained turn without sourceMessageId/);

    // Subcase B: reverse order — SendPromptContributor.onDelivered runs BEFORE handleHumanSendLifecycle(delivered)
    const rev = await createHarness(t, backend);
    await rev.completeRoundOneAndAutoIdle();
    const humanText = 'Reverse-order human follow-up';
    const { requestId } = await rev.simulateSend({
      text: humanText,
      isHumanSend: true,
      withHumanLifecycle: true,
      contributorFirst: true,
      receipt: { nativeId: 'child-a', turnId: 'child-turn-2' },
    });

    const rearmed = await rev.store.requireDelegation(rev.delegationId);
    assert.equal(rearmed.status, 'active');
    assert.equal(rev.rearmLogs.length, 1);
    const inputs = await rev.store.listDelegationInputs(rev.delegationId);
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0]?.requestId, requestId);
    assert.equal(inputs[0]?.state, 'delivered');
    assert.equal(inputs[0]?.turnId, 'child-turn-2');
    assert.equal(inputs[0]?.textPreview, humanText);
  });

  test(`[${backend}] P1-4 reverse delegation cycle prevents auto-rearm atomically without deadlock`, async (t) => {
    const h = await createHarness(t, backend);
    await h.completeRoundOneAndAutoIdle();

    // Reverse delegation: child-a now supervises sup!
    const reverse = await h.store.createDelegation({
      matterId: h.matterId,
      supervisorSessionId: 'child-a',
      childSessionId: 'sup',
      goal: 'Reverse subtask',
    });
    assert.equal(reverse.status, 'active');
    // Re-ensure sup is coordinator so only the cycle check is what blocks re-arm
    await h.store.assignSession(h.matterId, {
      sessionId: 'sup',
      role: 'coordinator',
      contextMode: 'collaborate',
    });

    await h.simulateSend({ text: 'Would create A<->B deadlock', isHumanSend: false });
    const after = await h.store.requireDelegation(h.delegationId);
    assert.equal(after.status, 'completed');
    assert.equal(delegationCloseReason(after), 'auto_idle');
    assert.equal(h.rearmLogs.length, 0);
    assert.equal(h.cycleLogs.length, 1);
  });

  test(`[${backend}] P1-5 demoted supervisor (role=member) never re-arms and never receives callbacks`, async (t) => {
    // Subcase A: demoted before follow-up send -> skips re-arm completely
    const a = await createHarness(t, backend);
    await a.completeRoundOneAndAutoIdle();
    await a.store.assignSession(a.matterId, {
      sessionId: 'sup',
      role: 'member',
      contextMode: 'collaborate',
    });
    await a.simulateSend({ text: 'Follow-up after supervisor demoted', isHumanSend: false });
    assert.equal((await a.store.requireDelegation(a.delegationId)).status, 'completed');
    assert.equal(a.rearmLogs.length, 0);

    // Subcase B: demoted AFTER re-arm while child is running -> CallbackDelivery refuses to wake demoted member
    const b = await createHarness(t, backend);
    await b.completeRoundOneAndAutoIdle();
    await b.simulateSend({ text: 'Rework before demotion', isHumanSend: false });
    assert.equal((await b.store.requireDelegation(b.delegationId)).status, 'active');

    await b.store.assignSession(b.matterId, {
      sessionId: 'sup',
      role: 'member',
      contextMode: 'collaborate',
    });
    b.setChildHistory(
      [
        {
          userText: 'Initial task',
          replyId: 'reply-1',
          replyText: 'Round 1 commit ready for review',
          turnId: 'child-turn-1',
        },
        {
          userText: 'Rework before demotion',
          replyId: 'reply-2',
          replyText: 'Round 2 done after supervisor demoted',
          turnId: 'child-turn-2',
        },
      ],
      'idle',
    );
    await b.emit({ type: 'turn.completed', sessionId: 'child-a', turnId: 'child-turn-2' });
    await b.engine.flushSupervisor('sup');
    // Must remain at 1 wake (only round 1 before demotion; round 2 never delivered to member!)
    assert.equal(b.wakes.length, 1);
  });

  test(`[${backend}] P1-6 reviewing round budget gate (agent & human) and precise generation protection`, async (t) => {
    // Subcase A: reviewing at maxAutoRounds (1/1) never re-arms on either agent or human send
    const capped = await createHarness(t, backend, { maxAutoRounds: 1 });
    capped.setChildHistory(
      [
        {
          userText: 'Initial task',
          replyId: 'reply-1',
          replyText: 'Round 1 output',
          turnId: 'child-turn-1',
        },
      ],
      'idle',
    );
    await capped.emit({ type: 'turn.completed', sessionId: 'child-a', turnId: 'child-turn-1' });
    await capped.engine.flushSupervisor('sup');
    assert.equal((await capped.store.requireDelegation(capped.delegationId)).status, 'reviewing');

    await capped.simulateSend({ text: 'Agent send over cap', isHumanSend: false });
    assert.equal((await capped.store.requireDelegation(capped.delegationId)).status, 'reviewing');
    await capped.simulateSend({
      text: 'Human send over cap',
      isHumanSend: true,
      withHumanLifecycle: true,
    });
    assert.equal((await capped.store.requireDelegation(capped.delegationId)).status, 'reviewing');
    assert.equal(capped.rearmLogs.length, 0);

    // Subcase B: stale idle during send (same generation) STILL re-arms reviewing -> active
    const sameGen = await createHarness(t, backend);
    sameGen.setChildHistory(
      [
        {
          userText: 'Initial task',
          replyId: 'reply-1',
          replyText: 'Round 1 output',
          turnId: 'child-turn-1',
        },
      ],
      'idle',
    );
    await sameGen.emit({ type: 'turn.completed', sessionId: 'child-a', turnId: 'child-turn-1' });
    // Even with pendingCallback=true on the same generation, an unrelated stale idle event must not block re-arm
    await sameGen.simulateSend({
      text: 'Rework before supervisor flush',
      isHumanSend: false,
      beforeDelivered: async () => {
        await sameGen.emit({
          type: 'session.activity',
          sessionId: 'child-a',
          activity: { state: 'idle' },
          previousState: 'running',
        });
      },
    });
    assert.equal((await sameGen.store.requireDelegation(sameGen.delegationId)).status, 'active');

    // Subcase C: genuine newer round completes BEFORE late onDelivered arrives -> MUST NOT overwrite back to active
    const newerGen = await createHarness(t, backend);
    newerGen.setChildHistory(
      [
        {
          userText: 'Initial task',
          replyId: 'reply-1',
          replyText: 'Round 1 output',
          turnId: 'child-turn-1',
        },
      ],
      'idle',
    );
    await newerGen.emit({ type: 'turn.completed', sessionId: 'child-a', turnId: 'child-turn-1' });
    await newerGen.engine.flushSupervisor('sup');

    await newerGen.simulateSend({
      text: 'Rework whose onDelivered arrives after round 2 already completed',
      isHumanSend: false,
      beforeDelivered: async () => {
        newerGen.setChildHistory(
          [
            {
              userText: 'Initial task',
              replyId: 'reply-1',
              replyText: 'Round 1 output',
              turnId: 'child-turn-1',
            },
            {
              userText: 'Rework',
              replyId: 'reply-2',
              replyText: 'Round 2 completed before late hook',
              turnId: 'child-turn-2',
            },
          ],
          'idle',
        );
        await newerGen.emit({
          type: 'turn.completed',
          sessionId: 'child-a',
          turnId: 'child-turn-2',
        });
      },
    });

    const preserved = await newerGen.store.requireDelegation(newerGen.delegationId);
    assert.equal(preserved.status, 'reviewing');
    assert.equal(preserved.pendingCallback, true);
    assert.equal(preserved.autoRounds, 2);
  });

  test(`[${backend}] explicit, paused-by-human, cancelled, failed delivery, send-back, and unassign upgrade boundaries never auto-rearm`, async (t) => {
    // 1. Explicit upgrade of auto_idle blocks both agent & human sends
    const exp = await createHarness(t, backend);
    await exp.completeRoundOneAndAutoIdle();
    await exp.store.updateDelegation(exp.delegationId, { status: 'completed' });
    await exp.simulateSend({ text: 'Agent after explicit', isHumanSend: false });
    await exp.simulateSend({
      text: 'Human after explicit',
      isHumanSend: true,
      withHumanLifecycle: true,
    });
    assert.equal((await exp.store.requireDelegation(exp.delegationId)).status, 'completed');
    assert.equal(
      delegationCloseReason(await exp.store.requireDelegation(exp.delegationId)),
      'explicit',
    );

    // 2. paused-by-human never auto-rearms while preserving human input tracking
    const paused = await createHarness(t, backend);
    await paused.store.transitionDelegation(paused.delegationId, {
      status: 'paused-by-human',
      pendingCallback: false,
    });
    await paused.simulateSend({ text: 'Agent while paused', isHumanSend: false });
    const { requestId: pausedReq } = await paused.simulateSend({
      text: 'Human while paused',
      isHumanSend: true,
      withHumanLifecycle: true,
    });
    assert.equal(
      (await paused.store.requireDelegation(paused.delegationId)).status,
      'paused-by-human',
    );
    assert.equal(
      (await paused.store.listDelegationInputs(paused.delegationId))[0]?.requestId,
      pausedReq,
    );

    // 3. Failed delivery (agent & human), cancelled, send-back
    const failed = await createHarness(t, backend);
    await failed.completeRoundOneAndAutoIdle();
    await failed.simulateSend({ text: 'Agent fail', isHumanSend: false, deliver: false });
    await failed.simulateSend({
      text: 'Human fail',
      isHumanSend: true,
      withHumanLifecycle: true,
      deliver: false,
    });
    assert.equal((await failed.store.requireDelegation(failed.delegationId)).status, 'completed');

    const sendBack = await createHarness(t, backend);
    await sendBack.completeRoundOneAndAutoIdle();
    const { hasHook } = await sendBack.simulateSend({
      text: formatPeerMessageEnvelope('Direct send-back', {
        fromSessionId: 'sup',
        replyMode: 'send-back',
      }),
      isHumanSend: false,
    });
    assert.equal(hasHook, false);
    assert.equal(
      (await sendBack.store.requireDelegation(sendBack.delegationId)).status,
      'completed',
    );

    // 4. Unassign upgrades existing auto_idle completed row to session_unassigned so re-binding never re-arms it
    const unassigned = await createHarness(t, backend);
    await unassigned.completeRoundOneAndAutoIdle();
    await unassigned.store.unassignSessionWithDetails('child-a');
    assert.equal(
      delegationCloseReason(await unassigned.store.requireDelegation(unassigned.delegationId)),
      'session_unassigned',
    );
    await unassigned.store.assignSession(unassigned.matterId, {
      sessionId: 'child-a',
      role: 'member',
      contextMode: 'collaborate',
    });
    await unassigned.simulateSend({ text: 'Message after unassign+rebind', isHumanSend: false });
    assert.equal(
      (await unassigned.store.requireDelegation(unassigned.delegationId)).status,
      'completed',
    );
    assert.equal(unassigned.rearmLogs.length, 0);
  });
}
