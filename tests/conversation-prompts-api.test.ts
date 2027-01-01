import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  extractPromptCandidates,
  formatMentionEnvelope,
  formatPeerMessageEnvelope,
  historyLimits,
  type Adapter,
  type Detail,
  type Message,
  type NativeSession,
  type TurnSummary,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { createPierHistoryView } from '../packages/sdk/src/history-view.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

function buildMultiPageConversation(totalTurns: number) {
  const turns: TurnSummary[] = [];
  const messagesByTurn = new Map<string, Message[]>();
  const baseMs = Date.parse('2027-01-01T08:00:00Z');
  let humanExpected = 0;
  let syntheticExpected = 0;

  for (let i = 1; i <= totalTurns; i += 1) {
    const turnId = `turn-${i}`;
    const userAt = new Date(baseMs + i * 90_000).toISOString();
    const asstAt = new Date(baseMs + i * 90_000 + 25_000).toISOString();
    turns.push({ id: turnId, status: 'completed', startedAt: userAt, completedAt: asstAt });

    const msgs: Message[] = [];
    if (i % 6 === 0) {
      syntheticExpected += 1;
      msgs.push({
        id: `m-sys-${i}`,
        turnId,
        role: 'user',
        at: userAt,
        text: `<pier-task-events>\n- child=Worker-${i} | status=completed | digest="子任务 ${i} 已完成"\n</pier-task-events>\n\n[hint] 汇总进展。`,
      });
    } else if (i === 5) {
      syntheticExpected += 1;
      msgs.push({
        id: `m-peer-${i}`,
        turnId,
        role: 'user',
        at: userAt,
        text: formatPeerMessageEnvelope('请同步检查结果', {
          fromSessionId: 'codex.0123456789abcdef01234567.peer1',
          fromTitle: '上游协同会话',
          replyMode: 'none',
        }),
      });
    } else {
      humanExpected += 1;
      const baseText =
        i === 2
          ? formatMentionEnvelope('早期核心架构问题：如何优化跨分页加载与内存占用？', [
              {
                sessionId: 'codex.0123456789abcdef01234567.ref2',
                title: '架构文档',
                hasSummary: false,
              },
            ])
          : `第 ${i} 轮真实人类提问内容，验证轻量全量索引与跨分页精准跳转。`;
      msgs.push({
        id: `m-u-${i}`,
        turnId,
        role: 'user',
        at: userAt,
        text: baseText,
      });
      if (i === 2 || i === totalTurns) {
        msgs.push({
          id: `m-img-${i}`,
          turnId,
          role: 'user',
          at: userAt,
          text: 'screenshot.png',
          presentation: {
            kind: 'attachment',
            imageKey: `000000000000000000000000000000000000000000000000000000000000000${i % 10}`,
            name: 'screenshot.png',
          },
        });
      }
    }

    msgs.push(
      {
        id: `m-tool-${i}`,
        turnId,
        role: 'tool',
        at: asstAt,
        text: `GIANT_TOOL_PAYLOAD_MUST_NEVER_LEAK_${i}_${'X'.repeat(400)}`,
        presentation: {
          kind: 'tool',
          name: 'shell',
          status: 'completed',
        },
      },
      {
        id: `m-a-${i}`,
        turnId,
        role: 'assistant',
        phase: 'final_answer',
        at: asstAt,
        text: `GIANT_ASSISTANT_MARKDOWN_MUST_NEVER_LEAK_${i}_${'M'.repeat(400)}`,
      },
    );
    messagesByTurn.set(turnId, msgs);
  }

  return { turns, messagesByTurn, humanExpected, syntheticExpected };
}

test('extractPromptCandidates classifies human, system envelope, cron, peer messages and counts images', () => {
  const messages: Message[] = [
    {
      id: 'p1',
      turnId: 't1',
      role: 'user',
      at: '2027-01-01T09:00:00Z',
      text: '请帮我排查线上延迟',
    },
    {
      id: 'p1-img',
      turnId: 't1',
      role: 'user',
      at: '2027-01-01T09:00:00Z',
      text: 'trace.png',
      presentation: { kind: 'attachment', name: 'trace.png' },
    },
    {
      id: 'p2',
      turnId: 't2',
      role: 'user',
      at: '2027-01-01T09:05:00Z',
      text: '<pier-worker-events>\n- title=Build | status=completed\n</pier-worker-events>',
    },
    {
      id: 'p3',
      turnId: 't3',
      role: 'user',
      at: '2027-01-01T09:10:00Z',
      text: '[定时唤醒 · 巡检任务]\n执行每日健康巡检',
    },
    {
      id: 'p4',
      turnId: 't4',
      role: 'user',
      at: '2027-01-01T09:15:00Z',
      text: formatPeerMessageEnvelope('同步下游测试结果', {
        fromSessionId: 'codex.0123456789abcdef01234567.src',
        fromTitle: '上游会话',
        replyMode: 'none',
      }),
    },
  ];

  const extracted = extractPromptCandidates(messages);
  assert.equal(extracted.length, 4);
  assert.equal(extracted[0]!.isSynthetic, false);
  assert.equal(extracted[0]!.imageCount, 1);
  assert.equal(extracted[0]!.preview, '请帮我排查线上延迟');
  assert.equal(extracted[1]!.isSynthetic, true);
  assert.equal(extracted[2]!.isSynthetic, true);
  assert.equal(extracted[3]!.isSynthetic, true);
  assert.equal(extracted[3]!.preview, '同步下游测试结果');
});

test('GET /api/sessions/:id/prompts and aroundTurn history API enforce lightweight metadata, cache invalidation, share scope, and bounded windows', async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-prompts-api-'));
  const totalTurns = 36;
  const data = buildMultiPageConversation(totalTurns);
  const nativeId = 'prompts-long-session';
  const sessionMeta: NativeSession = {
    nativeId,
    title: '36 轮跨分页会话',
    cwd: join(dir, 'repo'),
    updatedAt: '2027-01-01T09:30:00Z',
    activity: { state: 'idle' },
  };

  let adapterReadCalls = 0;
  let adapterHistoryCalls = 0;
  let extraTurnCounter = 0;

  function sliceWindow(endExclusive: number, count: number) {
    const start = Math.max(0, endExclusive - count);
    const turns = data.turns.slice(start, endExclusive);
    const messages = turns.flatMap((turn) => data.messagesByTurn.get(turn.id) ?? []);
    return {
      turns,
      messages,
      history: start > 0 ? { before: `before:${start}` } : undefined,
    };
  }

  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [sessionMeta];
    },
    async lookup(id) {
      assert.equal(id, nativeId);
      return sessionMeta;
    },
    async read(id, options) {
      assert.equal(id, nativeId);
      adapterReadCalls += 1;
      const count = options?.recentTurns ?? historyLimits.recentTurns;
      const win = sliceWindow(data.turns.length, count);
      return {
        session: sessionMeta,
        access: { mode: 'reply' },
        ...win,
      };
    },
    async readHistory(id, options) {
      assert.equal(id, nativeId);
      adapterHistoryCalls += 1;
      const match = /^before:(\d+)$/.exec(options.before);
      assert.ok(match, `unexpected cursor ${options.before}`);
      const endExclusive = Number(match[1]);
      const win = sliceWindow(endExclusive, options.turns);
      return {
        source: { nativeId, cwd: sessionMeta.cwd },
        ...win,
      };
    },
    async send() {
      throw new Error('not used');
    },
  };

  const journal = new SendJournal(dir);
  const events = new EventStore(dir);
  const service = new PierService([{ adapter, source: 'test-src' }], () => true);
  const server = buildServer({ service, journal, events });
  const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  const client = new PierClient({ baseUrl, token: journal.token });
  const listed = await client.list();
  const sessionId = listed.sessions[0]!.id;

  // 1. Lightweight /prompts returns all 36 turns across multiple pages without leaking tool/assistant bodies.
  const firstPrompts = await client.readPrompts(sessionId);
  assert.equal(firstPrompts.sessionId, sessionId);
  assert.equal(firstPrompts.total, totalTurns);
  assert.equal(firstPrompts.humanCount, data.humanExpected);
  assert.equal(firstPrompts.syntheticCount, data.syntheticExpected);
  assert.equal(firstPrompts.prompts[0]!.seq, 1);
  assert.equal(firstPrompts.prompts[1]!.id, 'm-u-2');
  assert.equal(firstPrompts.prompts[1]!.turnId, 'turn-2');
  assert.equal(firstPrompts.prompts[1]!.imageCount, 1);
  assert.equal(firstPrompts.prompts[1]!.isSynthetic, false);
  assert.equal(
    firstPrompts.prompts[1]!.preview,
    '早期核心架构问题：如何优化跨分页加载与内存占用？',
  );
  const serialized = JSON.stringify(firstPrompts);
  assert.equal(serialized.includes('GIANT_TOOL_PAYLOAD_MUST_NEVER_LEAK'), false);
  assert.equal(serialized.includes('GIANT_ASSISTANT_MARKDOWN_MUST_NEVER_LEAK'), false);

  // 2. Repeated /prompts hits the daemon LRU cache with zero additional adapter reads.
  const readCountAfterFirst = adapterReadCalls;
  const historyCountAfterFirst = adapterHistoryCalls;
  const cachedPrompts = await client.readPrompts(sessionId);
  assert.equal(cachedPrompts.total, totalTurns);
  assert.equal(adapterReadCalls, readCountAfterFirst);
  assert.equal(adapterHistoryCalls, historyCountAfterFirst);

  // 3. After a new turn arrives and invalidation event fires, /prompts cache refreshes cleanly.
  extraTurnCounter += 1;
  const extraTurnId = `turn-${totalTurns + extraTurnCounter}`;
  data.turns.push({
    id: extraTurnId,
    status: 'completed',
    startedAt: '2027-01-01T10:00:00Z',
    completedAt: '2027-01-01T10:00:10Z',
  });
  data.messagesByTurn.set(extraTurnId, [
    {
      id: 'm-u-37',
      turnId: extraTurnId,
      role: 'user',
      at: '2027-01-01T10:00:00Z',
      text: '第 37 轮新增提问',
    },
    {
      id: 'm-a-37',
      turnId: extraTurnId,
      role: 'assistant',
      phase: 'final_answer',
      at: '2027-01-01T10:00:10Z',
      text: '收到第 37 轮',
    },
  ]);
  await events.publishHints(new Map([[sessionId, 'messages']]));
  const refreshedPrompts = await client.readPrompts(sessionId);
  assert.equal(refreshedPrompts.total, totalTurns + 1);
  assert.equal(refreshedPrompts.prompts.at(-1)!.id, 'm-u-37');

  // 4. Read-only share grant can access /prompts for its own session.
  const createdShare = await client.createSessionShare(sessionId, {
    password: 'share-password-123',
    mode: 'read-only',
  });
  const login = await new PierClient({ baseUrl }).loginShare(createdShare.id, 'share-password-123');
  const shareClient = new PierClient({ baseUrl, token: login.token });
  const sharedPrompts = await shareClient.readPrompts(sessionId);
  assert.equal(sharedPrompts.total, totalTurns + 1);

  // 5. Cross-page aroundTurn history loads a bounded window containing turn-2 without pulling all 37 turns.
  const aroundEarly = await client.readHistory(sessionId, {
    aroundTurn: 'turn-2',
    turns: 6,
    toolBodies: 'on-demand',
  });
  assert.equal(aroundEarly.sessionId, sessionId);
  assert.ok((aroundEarly.turns?.length ?? 0) <= 6);
  assert.ok(aroundEarly.messages.some((m) => m.id === 'm-u-2'));
  assert.equal(aroundEarly.history?.after, 'latest');

  // 6. aroundTurn on the newest turn returns head without detached `after` flag.
  const aroundLatest = await client.readHistory(sessionId, {
    aroundTurn: extraTurnId,
    turns: 6,
    toolBodies: 'on-demand',
  });
  assert.ok(aroundLatest.messages.some((m) => m.id === 'm-u-37'));
  assert.equal(aroundLatest.history?.after, undefined);

  // 7. Unknown turn returns 404, conflicting before+aroundTurn returns 400.
  await assert.rejects(
    () => client.readHistory(sessionId, { aroundTurn: 'turn-does-not-exist', turns: 6 }),
    (err: { status?: number; code?: string }) =>
      err.status === 404 && err.code === 'turn_not_found',
  );
  const badRes = await fetch(
    `${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/history?before=x&aroundTurn=turn-2&turns=6`,
    { headers: { Authorization: `Bearer ${journal.token}` } },
  );
  assert.equal(badRes.status, 400);

  // 8. SDK createPierHistoryView jumpAroundTurn switches into detached window and resetToLatest restores head.
  const headDetail = (await client.read(sessionId, {
    recentTurns: historyLimits.recentTurns,
    toolBodies: 'on-demand',
  })) as Detail;
  const view = createPierHistoryView((id, req) => client.readHistory(id, req), {
    turns: historyLimits.recentTurns,
    toolBodies: 'on-demand',
  });
  view.replaceHead(headDetail);
  assert.equal(view.getSnapshot().detached, false);
  const jumped = await view.jumpAroundTurn('turn-2');
  assert.equal(jumped, true);
  assert.equal(view.getSnapshot().detached, true);
  assert.ok(view.getSnapshot().page?.messages.some((m) => m.id === 'm-u-2'));
  assert.ok((view.getSnapshot().page?.turns?.length ?? 0) <= 6);
  // Head refresh while detached must not yank the user away from the historical turn.
  view.replaceHead({ ...headDetail, session: { ...headDetail.session, title: 'Updated' } });
  assert.equal(view.getSnapshot().detached, true);
  assert.ok(view.getSnapshot().page?.messages.some((m) => m.id === 'm-u-2'));
  // Resetting to latest restores the latest head immediately.
  view.resetToLatest();
  assert.equal(view.getSnapshot().detached, false);
  assert.ok(view.getSnapshot().page?.messages.some((m) => m.id === 'm-u-37'));
});

test('500-turn long session reaches earliest turn via aroundTurn(turns=6 and turns=1) and reuses prompt anchor index', async () => {
  const totalTurns = 500;
  const data = buildMultiPageConversation(totalTurns);
  const nativeId = 'prompts-500-turn-session';
  const sessionMeta: NativeSession = {
    nativeId,
    title: '500 轮超长会话',
    cwd: '/workspace/long-session',
    updatedAt: '2027-01-01T12:00:00Z',
    activity: { state: 'idle' },
  };

  let historyCalls = 0;

  function sliceWindow(endExclusive: number, count: number) {
    const start = Math.max(0, endExclusive - count);
    const turns = data.turns.slice(start, endExclusive);
    const messages = turns.flatMap((turn) => data.messagesByTurn.get(turn.id) ?? []);
    return {
      turns,
      messages,
      history: start > 0 ? { before: `before:${start}` } : undefined,
    };
  }

  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [sessionMeta];
    },
    async lookup(id) {
      assert.equal(id, nativeId);
      return sessionMeta;
    },
    async read(_id, options) {
      const count = options?.recentTurns ?? historyLimits.recentTurns;
      return {
        session: sessionMeta,
        access: { mode: 'reply' },
        ...sliceWindow(data.turns.length, count),
      };
    },
    async readHistory(_id, options) {
      historyCalls += 1;
      const match = /^before:(\d+)$/.exec(options.before);
      assert.ok(match, `unexpected cursor ${options.before}`);
      const endExclusive = Number(match[1]);
      return {
        source: { nativeId, cwd: sessionMeta.cwd },
        ...sliceWindow(endExclusive, options.turns),
      };
    },
    async send() {
      throw new Error('not used');
    },
  };

  const service = new PierService([{ adapter, source: 'long-src' }], () => true);
  const sessionId = (await service.list()).sessions[0]!.id;

  // 1. Cold aroundTurn(turns=6) WITHOUT prior /prompts MUST reach turn-1 (>306 turns deep)
  //    and keep returned window bounded to <= 6 turns.
  const cold6 = await service.readHistory(sessionId, {
    aroundTurn: 'turn-1',
    turns: 6,
    toolBodies: 'on-demand',
  });
  assert.ok(cold6.messages.some((m) => m.id === 'm-u-1'));
  assert.ok((cold6.turns?.length ?? 0) <= 6);
  assert.equal(cold6.history?.before, undefined);
  assert.equal(cold6.history?.after, 'latest');

  // 2. Cold aroundTurn(turns=1) ALSO reaches turn-1 cleanly with a 1-turn window.
  const cold1 = await service.readHistory(sessionId, {
    aroundTurn: 'turn-1',
    turns: 1,
    toolBodies: 'on-demand',
  });
  assert.equal(cold1.turns?.length, 1);
  assert.equal(cold1.turns?.[0]?.id, 'turn-1');
  assert.ok(cold1.messages.some((m) => m.id === 'm-u-1'));

  // 3. Indexing /prompts records coarse page anchors so subsequent jump to turn-1
  //    completes in <= 4 narrow history reads instead of re-walking 500 turns.
  const prompts = await service.readPrompts(sessionId);
  assert.equal(prompts.total, totalTurns);
  assert.equal(prompts.prompts[0]!.turnId, 'turn-1');
  assert.equal(prompts.prompts[0]!.id, 'm-u-1');

  historyCalls = 0;
  const anchored = await service.readHistory(sessionId, {
    aroundTurn: 'turn-1',
    turns: 6,
    toolBodies: 'on-demand',
  });
  assert.ok(anchored.messages.some((m) => m.id === 'm-u-1'));
  assert.ok((anchored.turns?.length ?? 0) <= 6);
  assert.ok(
    historyCalls <= 4,
    `expected anchor-indexed jump in <=4 history calls, got ${historyCalls}`,
  );
});

test('GET /api/sessions/:id/prompts keeps adapter.read cursor compatible with adapter.readHistory when adapter differentiates proseOnly revisions', async () => {
  const data = buildMultiPageConversation(30);
  const nativeId = 'prose-cursor-strict-session';
  const sessionMeta: NativeSession = {
    nativeId,
    title: '严格游标一致性大历史会话',
    cwd: '/tmp/pier-strict-cursor',
    updatedAt: '2027-01-01T10:00:00Z',
    activity: { state: 'idle' },
  };

  function sliceWindow(endExclusive: number, count: number, proseOnly: boolean) {
    const start = Math.max(0, endExclusive - count);
    const turns = data.turns.slice(start, endExclusive);
    const messages = turns.flatMap((turn) => data.messagesByTurn.get(turn.id) ?? []);
    const prefix = proseOnly ? 'prose:' : 'full:';
    return {
      turns,
      messages,
      history: start > 0 ? { before: `${prefix}${start}` } : undefined,
    };
  }

  const adapter: Adapter = {
    agent: 'agy-app',
    async list() {
      return [sessionMeta];
    },
    async lookup() {
      return sessionMeta;
    },
    async read(_id, options) {
      const count = options?.recentTurns ?? historyLimits.recentTurns;
      return {
        session: sessionMeta,
        access: { mode: 'reply' },
        ...sliceWindow(data.turns.length, count, Boolean(options?.proseOnly)),
      };
    },
    async readHistory(_id, options) {
      if (options.before.startsWith('prose:')) {
        throw new Error('历史游标不属于这段会话。');
      }
      const match = /^full:(\d+)$/.exec(options.before);
      assert.ok(match, `unexpected cursor ${options.before}`);
      return {
        source: { nativeId, cwd: sessionMeta.cwd },
        ...sliceWindow(Number(match[1]), options.turns, false),
      };
    },
    async send() {
      throw new Error('not used');
    },
  };

  const service = new PierService([{ adapter, source: 'strict-cursor-src' }], () => true);
  const sessionId = (await service.list()).sessions[0]!.id;
  const prompts = await service.readPrompts(sessionId);
  assert.equal(prompts.total, 30);
  assert.equal(prompts.prompts[0]!.turnId, 'turn-1');
  assert.equal(prompts.prompts[29]!.turnId, 'turn-30');
});
