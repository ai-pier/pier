import assert from 'node:assert/strict';
import test from 'node:test';
import {
  deduplicateProjectedUserInputs,
  reconcileProjectedDetailMetadata,
  reconcileStaleProvisionalUserMessages,
  type Detail,
  type Message,
  type TurnSummary,
} from '../src/index.ts';
import { selectConversation } from '../src/agent-view.ts';
import { applyLiveConversation } from '../src/live.ts';

const T0 = Date.UTC(2026, 11, 31, 14, 19, 21, 0); // 22:19:21+08:00
const iso = (ms: number) => new Date(ms).toISOString();

function makeDetail(
  messages: Message[],
  turns: TurnSummary[],
  steerableTurnId = 'pending-74bef5f6',
): Detail {
  return {
    session: {
      id: 'agy-app.test.session-1',
      nativeId: 'session-1',
      agent: 'agy-app',
      title: 'Mobile PWA Visibility Check',
      cwd: '/tmp/workspace',
      updatedAt: iso(T0 + 7 * 60_000),
      activity: {
        state: 'running',
        since: iso(T0 + 210),
        waiting: [
          {
            kind: 'task',
            count: 1,
            label: 'Watchdog tick: monitor background shards',
            since: iso(T0 + 135_000),
            id: 'session-1/task-23957',
          },
        ],
      },
    },
    access: { mode: 'reply' },
    acceptsImages: false,
    messages,
    turns,
    steerableTurnId,
  };
}

test('retires ghost trailing provisional user turns whose committed turns already replied and restores idle+waiting activity', () => {
  const peerAt = T0; // 14:19:21.000Z
  const peerPendingAt = T0 + 210; // 14:19:21.210Z
  const askAt = T0 + 226_000; // 14:23:07.000Z
  const askPendingAt = askAt + 1_008; // 14:23:08.008Z (whole-second JSONL truncation + RPC RTT)
  const askReplyAt = askAt + 14_000; // 14:23:21.000Z
  const wakeAt = askAt + 159_000; // 14:25:46.000Z
  const wakeReplyAt = wakeAt + 26_000; // 14:26:12.000Z

  const rawMessages: Message[] = [
    {
      id: 'turn-23949/step-23949',
      turnId: 'turn-23949',
      role: 'user',
      text: '<pier-peer-message replyMode="none">\n跨会话通知\n</pier-peer-message>\n\n补充已定位的直接原因，请并入故障记录。',
      at: iso(peerAt),
    },
    {
      id: 'turn-23949/step-23952',
      turnId: 'turn-23949',
      role: 'assistant',
      phase: 'final_answer',
      text: '已并入故障台账。',
      at: iso(peerAt + 19_000),
    },
    {
      id: 'turn-23959/step-23959',
      turnId: 'turn-23959',
      role: 'user',
      text: '目前你恢复执行了吗',
      at: iso(askAt),
    },
    {
      id: 'turn-23959/step-23962',
      turnId: 'turn-23959',
      role: 'assistant',
      phase: 'final_answer',
      text: '已经完全恢复正常执行了！当前任务均正常推进中。',
      at: iso(askReplyAt),
    },
    {
      id: 'turn-23963/step-23963',
      turnId: 'turn-23963',
      role: 'system',
      text: '后台任务唤醒',
      presentation: { kind: 'notice', title: '后台任务唤醒' },
      at: iso(wakeAt),
    },
    {
      id: 'turn-23963/step-23969',
      turnId: 'turn-23963',
      role: 'assistant',
      phase: 'final_answer',
      text: '后台回归任务持续推进中，等待收口。',
      at: iso(wakeReplyAt),
    },
    // Ghost provisional duplicates appended at the tail (exact :4477 v0.16.53 + agy-app@0.3.25 shape)
    {
      id: 'pending-1788b66f/user',
      turnId: 'pending-1788b66f',
      sourceMessageId: '7c742fa9-1c51-583c-a1fa-f127232073e6',
      role: 'user',
      text: '<pier-peer-message replyMode="none">\n跨会话通知\n</pier-peer-message>\n\n补充已定位的直接原因，请并入故障记录。',
      at: iso(peerPendingAt),
      provisional: true,
    },
    {
      id: 'pending-74bef5f6/user',
      turnId: 'pending-74bef5f6',
      sourceMessageId: 'ace331ec-d49a-49a7-bc60-e7531cdf3a13',
      role: 'user',
      text: '目前你恢复执行了吗',
      at: iso(askPendingAt),
      provisional: true,
    },
  ];

  const rawTurns: TurnSummary[] = [
    {
      id: 'turn-23949',
      status: 'completed',
      startedAt: iso(peerAt),
      completedAt: iso(peerAt + 19_000),
    },
    { id: 'turn-23959', status: 'completed', startedAt: iso(askAt), completedAt: iso(askReplyAt) },
    {
      id: 'turn-23963',
      status: 'completed',
      startedAt: iso(wakeAt),
      completedAt: iso(wakeReplyAt),
    },
    { id: 'pending-1788b66f', status: 'running', startedAt: iso(peerPendingAt) },
    { id: 'pending-74bef5f6', status: 'running', startedAt: iso(askPendingAt) },
  ];

  const detail = makeDetail(rawMessages, rawTurns);
  const projectedMessages = deduplicateProjectedUserInputs(rawMessages);
  const reconciled = reconcileProjectedDetailMetadata(detail, rawMessages, projectedMessages);

  assert.deepEqual(
    reconciled.messages.map((m) => m.id),
    [
      'turn-23949/step-23949',
      'turn-23949/step-23952',
      'turn-23959/step-23959',
      'turn-23959/step-23962',
      'turn-23963/step-23963',
      'turn-23963/step-23969',
    ],
  );
  assert.deepEqual(
    reconciled.turns?.map((t) => t.id),
    ['turn-23949', 'turn-23959', 'turn-23963'],
  );
  assert.equal(reconciled.steerableTurnId, undefined);
  assert.equal(reconciled.session.activity.state, 'idle');
  assert.equal(reconciled.session.activity.waiting?.length, 1);

  // applyLiveConversation produces the exact same clean metadata and conversation tail.
  const viaLive = applyLiveConversation(detail, undefined);
  assert.equal(viaLive.messages.length, 6);
  assert.equal(viaLive.turns?.length, 3);
  assert.equal(viaLive.session.activity.state, 'idle');

  const conv = selectConversation(reconciled, 10);
  assert.equal(conv.exchanges.at(-1)?.turnId, 'turn-23963');
  assert.equal(
    conv.exchanges.some((ex) => ex.turnId?.startsWith('pending-')),
    false,
  );
});

test('chronologically repositions an unreconciled older provisional turn ahead of strictly newer committed replies while keeping fresh tail pending at the bottom', () => {
  const olderPendingAt = T0 + 10_000;
  const newerWakeAt = T0 + 180_000;
  const newerWakeReplyAt = T0 + 195_000;
  const newestPendingAt = T0 + 210_000;

  const rawMessages: Message[] = [
    {
      id: 'turn-10/u1',
      turnId: 'turn-10',
      role: 'user',
      text: '最早一轮',
      at: iso(T0),
    },
    {
      id: 'turn-10/a1',
      turnId: 'turn-10',
      role: 'assistant',
      phase: 'final_answer',
      text: '最早回复',
      at: iso(T0 + 5_000),
    },
    {
      id: 'turn-11/wake',
      turnId: 'turn-11',
      role: 'system',
      text: '后台任务唤醒',
      presentation: { kind: 'notice', title: '后台任务唤醒' },
      at: iso(newerWakeAt),
    },
    {
      id: 'turn-11/a2',
      turnId: 'turn-11',
      role: 'assistant',
      phase: 'final_answer',
      text: '最新后台任务完整回复',
      at: iso(newerWakeReplyAt),
    },
    {
      id: 'pending-older/user',
      turnId: 'pending-older',
      sourceMessageId: '11111111-1111-4111-8111-111111111111',
      role: 'user',
      text: '尚未落盘的早先消息',
      at: iso(olderPendingAt),
      provisional: true,
    },
    {
      id: 'pending-newest/user',
      turnId: 'pending-newest',
      sourceMessageId: '22222222-2222-4222-8222-222222222222',
      role: 'user',
      text: '刚刚新发的追问',
      at: iso(newestPendingAt),
      provisional: true,
    },
  ];
  const rawTurns: TurnSummary[] = [
    { id: 'turn-10', status: 'completed', startedAt: iso(T0), completedAt: iso(T0 + 5_000) },
    {
      id: 'turn-11',
      status: 'completed',
      startedAt: iso(newerWakeAt),
      completedAt: iso(newerWakeReplyAt),
    },
    { id: 'pending-older', status: 'running', startedAt: iso(olderPendingAt) },
    { id: 'pending-newest', status: 'running', startedAt: iso(newestPendingAt) },
  ];

  const projected = reconcileStaleProvisionalUserMessages(rawMessages);
  assert.deepEqual(
    projected.map((m) => m.id),
    [
      'turn-10/u1',
      'turn-10/a1',
      'pending-older/user',
      'turn-11/wake',
      'turn-11/a2',
      'pending-newest/user',
    ],
  );

  const reconciled = reconcileProjectedDetailMetadata(
    makeDetail(rawMessages, rawTurns, 'pending-newest'),
    rawMessages,
    projected,
  );
  assert.deepEqual(
    reconciled.turns?.map((t) => t.id),
    ['turn-10', 'pending-older', 'turn-11', 'pending-newest'],
  );
  // Surviving provisional keeps active running state intact.
  assert.equal(reconciled.session.activity.state, 'running');
});

test('consecutive identical prompts: never drops a second same-text provisional send using the first turn reply', () => {
  const firstAt = T0;
  const firstReplyAt = T0 + 3_000;
  const secondAt = T0 + 4_500;

  // Case A: only turn-1 committed + replied, then user sends identical text again at T0 + 4.5s.
  const caseA: Message[] = [
    { id: 'turn-1/u', turnId: 'turn-1', role: 'user', text: '继续推进', at: iso(firstAt) },
    {
      id: 'turn-1/a',
      turnId: 'turn-1',
      role: 'assistant',
      phase: 'final_answer',
      text: '第一轮已完成',
      at: iso(firstReplyAt),
    },
    {
      id: 'pending-second/user',
      turnId: 'pending-second',
      sourceMessageId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      role: 'user',
      text: '继续推进',
      at: iso(secondAt),
      provisional: true,
    },
  ];
  const outA = deduplicateProjectedUserInputs(caseA);
  assert.deepEqual(
    outA.map((m) => m.id),
    ['turn-1/u', 'turn-1/a', 'pending-second/user'],
  );

  // Case B: both pending-first and pending-second present while only turn-1 landed -> retires only pending-first!
  const caseB: Message[] = [
    { id: 'turn-1/u', turnId: 'turn-1', role: 'user', text: '继续推进', at: iso(firstAt) },
    {
      id: 'turn-1/a',
      turnId: 'turn-1',
      role: 'assistant',
      phase: 'final_answer',
      text: '第一轮已完成',
      at: iso(firstReplyAt),
    },
    {
      id: 'pending-first/user',
      turnId: 'pending-first',
      sourceMessageId: '11111111-1111-4111-8111-111111111111',
      role: 'user',
      text: '继续推进',
      at: iso(firstAt + 400),
      provisional: true,
    },
    {
      id: 'pending-second/user',
      turnId: 'pending-second',
      sourceMessageId: '22222222-2222-4222-8222-222222222222',
      role: 'user',
      text: '继续推进',
      at: iso(secondAt),
      provisional: true,
    },
  ];
  const outB = deduplicateProjectedUserInputs(caseB);
  assert.deepEqual(
    outB.map((m) => m.id),
    ['turn-1/u', 'turn-1/a', 'pending-second/user'],
  );

  // Case C: committed turn carries UUID sourceMessageId belonging to send #1 -> send #2 even within 200ms is NEVER dropped.
  const caseC: Message[] = [
    {
      id: 'turn-1/u',
      turnId: 'turn-1',
      sourceMessageId: '11111111-1111-4111-8111-111111111111',
      role: 'user',
      text: '继续推进',
      at: iso(firstAt),
    },
    {
      id: 'turn-1/a',
      turnId: 'turn-1',
      role: 'assistant',
      phase: 'final_answer',
      text: '极速回复',
      at: iso(firstAt + 100),
    },
    {
      id: 'pending-second/user',
      turnId: 'pending-second',
      sourceMessageId: '22222222-2222-4222-8222-222222222222',
      role: 'user',
      text: '继续推进',
      at: iso(firstAt + 200),
      provisional: true,
    },
  ];
  const outC = deduplicateProjectedUserInputs(caseC);
  assert.deepEqual(
    outC.map((m) => m.id),
    ['turn-1/u', 'turn-1/a', 'pending-second/user'],
  );
});

test('image-bearing provisional turn never retires against a text-only committed turn, and real running turn preserves running activity', () => {
  const withImage: Message[] = [
    { id: 'turn-1/u', turnId: 'turn-1', role: 'user', text: '看下这张图', at: iso(T0) },
    {
      id: 'turn-1/a',
      turnId: 'turn-1',
      role: 'assistant',
      phase: 'final_answer',
      text: '收到',
      at: iso(T0 + 2_000),
    },
    {
      id: 'pending-img/user',
      turnId: 'pending-img',
      sourceMessageId: '33333333-3333-4333-8333-333333333333',
      role: 'user',
      text: '看下这张图',
      at: iso(T0 + 200),
      provisional: true,
    },
    {
      id: 'pending-img/image-0',
      turnId: 'pending-img',
      sourceMessageId: '33333333-3333-4333-8333-333333333333',
      role: 'user',
      text: 'shot.webp',
      at: iso(T0 + 200),
      provisional: true,
      presentation: { kind: 'attachment', name: 'shot.webp', mediaType: 'image/webp' },
    },
  ];
  assert.equal(deduplicateProjectedUserInputs(withImage).length, 4);

  // Real active turn running alongside an older ghost provisional -> ghost retires, real running turn stays active.
  const activeRealMessages: Message[] = [
    { id: 'turn-1/u', turnId: 'turn-1', role: 'user', text: '第一问', at: iso(T0) },
    {
      id: 'turn-1/a',
      turnId: 'turn-1',
      role: 'assistant',
      phase: 'final_answer',
      text: '第一答',
      at: iso(T0 + 3_000),
    },
    { id: 'turn-2/u', turnId: 'turn-2', role: 'user', text: '第二问正在跑', at: iso(T0 + 10_000) },
    {
      id: 'pending-ghost/user',
      turnId: 'pending-ghost',
      role: 'user',
      text: '第一问',
      at: iso(T0 + 200),
      provisional: true,
    },
  ];
  const activeRealTurns: TurnSummary[] = [
    { id: 'turn-1', status: 'completed', startedAt: iso(T0), completedAt: iso(T0 + 3_000) },
    { id: 'turn-2', status: 'running', startedAt: iso(T0 + 10_000) },
    { id: 'pending-ghost', status: 'running', startedAt: iso(T0 + 200) },
  ];
  const activeDetail = makeDetail(activeRealMessages, activeRealTurns, 'pending-ghost');
  const projected = deduplicateProjectedUserInputs(activeRealMessages);
  const reconciled = reconcileProjectedDetailMetadata(activeDetail, activeRealMessages, projected);
  assert.equal(reconciled.session.activity.state, 'running');
  assert.equal(reconciled.steerableTurnId, 'turn-2');
  assert.deepEqual(
    reconciled.turns?.map((t) => t.id),
    ['turn-1', 'turn-2'],
  );
});

test('drained multi-user batch sharing a trailing turn reply retires stale provisional turns and fails closed on non-user boundaries or unreplied batches', () => {
  const t27 = T0 - 20 * 60_000; // 21:59:33
  const t28 = T0 - 10 * 60_000; // 22:09:15
  const t29 = t28 + 13_000; // 22:09:28
  const t30 = T0 - 3 * 60_000; // 22:15:55
  const replyAt = T0 - 47_000; // 22:18:34

  // Positive: turn-23927/28/29 pure user inputs drained together into turn-23930's shared reply.
  const drainedBatch: Message[] = [
    {
      id: 'turn-23927/step-23927',
      turnId: 'turn-23927',
      sourceMessageId: 'step-23927',
      role: 'user',
      text: '有进展了吗',
      at: iso(t27),
    },
    {
      id: 'turn-23928/step-23928',
      turnId: 'turn-23928',
      sourceMessageId: 'step-23928',
      role: 'user',
      text: '<pier-peer-message replyMode="none">\n跨会话通知\n</pier-peer-message>\n\n分片 1 已回报。',
      at: iso(t28),
    },
    {
      id: 'turn-23929/step-23929',
      turnId: 'turn-23929',
      sourceMessageId: 'step-23929',
      role: 'user',
      text: '顺便看下日志',
      at: iso(t29),
    },
    {
      id: 'turn-23930/step-23930',
      turnId: 'turn-23930',
      sourceMessageId: 'step-23930',
      role: 'user',
      text: '最后汇总一下',
      at: iso(t30),
    },
    {
      id: 'turn-23930/step-23931',
      turnId: 'turn-23930',
      role: 'assistant',
      presentation: { kind: 'reasoning' },
      text: '检查四条排队输入',
      at: iso(replyAt - 10_000),
    },
    {
      id: 'turn-23930/step-23948',
      turnId: 'turn-23930',
      role: 'assistant',
      phase: 'final_answer',
      text: '已汇总回复前面全部四条输入。',
      at: iso(replyAt),
    },
    {
      id: 'pending-23927/user',
      turnId: 'pending-23927',
      sourceMessageId: 'efcaa010-1111-4111-8111-111111111111',
      role: 'user',
      text: '有进展了吗',
      at: iso(t27 + 400),
      provisional: true,
    },
    {
      id: 'pending-23929/user',
      turnId: 'pending-23929',
      sourceMessageId: 'efcaa010-2222-4222-8222-222222222222',
      role: 'user',
      text: '顺便看下日志',
      at: iso(t29 + 300),
      provisional: true,
    },
  ];
  const projectedBatch = deduplicateProjectedUserInputs(drainedBatch);
  assert.deepEqual(
    projectedBatch.map((m) => m.id),
    [
      'turn-23927/step-23927',
      'turn-23928/step-23928',
      'turn-23929/step-23929',
      'turn-23930/step-23930',
      'turn-23930/step-23931',
      'turn-23930/step-23948',
    ],
  );

  // Negative 1: unreplied consecutive user turns -> neither provisional retires.
  const unrepliedBatch: Message[] = [
    { id: 'turn-1/u', turnId: 'turn-1', role: 'user', text: '排队一', at: iso(T0) },
    { id: 'turn-2/u', turnId: 'turn-2', role: 'user', text: '排队二', at: iso(T0 + 2_000) },
    {
      id: 'pending-1/user',
      turnId: 'pending-1',
      sourceMessageId: 'aaaaaaaa-1111-4111-8111-111111111111',
      role: 'user',
      text: '排队一',
      at: iso(T0 + 200),
      provisional: true,
    },
    {
      id: 'pending-2/user',
      turnId: 'pending-2',
      sourceMessageId: 'aaaaaaaa-2222-4222-8222-222222222222',
      role: 'user',
      text: '排队二',
      at: iso(T0 + 2_200),
      provisional: true,
    },
  ];
  assert.equal(deduplicateProjectedUserInputs(unrepliedBatch).length, 4);

  // Negative 2: system wakeup intervening between user-only turn and later assistant reply -> fail-closed.
  const systemIntervened: Message[] = [
    { id: 'turn-10/u', turnId: 'turn-10', role: 'user', text: '先记一下', at: iso(T0) },
    {
      id: 'turn-11/wake',
      turnId: 'turn-11',
      role: 'system',
      presentation: { kind: 'notice', title: '后台任务唤醒' },
      text: '后台任务唤醒',
      at: iso(T0 + 3_000),
    },
    {
      id: 'turn-11/a',
      turnId: 'turn-11',
      role: 'assistant',
      phase: 'final_answer',
      text: '后台任务回报',
      at: iso(T0 + 5_000),
    },
    {
      id: 'pending-10/user',
      turnId: 'pending-10',
      sourceMessageId: 'bbbbbbbb-1111-4111-8111-111111111111',
      role: 'user',
      text: '先记一下',
      at: iso(T0 + 200),
      provisional: true,
    },
  ];
  const projectedIntervened = deduplicateProjectedUserInputs(systemIntervened);
  assert.ok(
    projectedIntervened.some((m) => m.id === 'pending-10/user'),
    'Must not cross a system wakeup notice to retire an earlier user-only turn',
  );

  // Negative 3: new identical prompt sent AFTER a drained batch's shared reply must NEVER be retired.
  const postBatchSameText: Message[] = [
    { id: 'turn-1/u', turnId: 'turn-1', role: 'user', text: '继续', at: iso(T0) },
    { id: 'turn-2/u', turnId: 'turn-2', role: 'user', text: '附带检查', at: iso(T0 + 1_000) },
    {
      id: 'turn-2/a',
      turnId: 'turn-2',
      role: 'assistant',
      phase: 'final_answer',
      text: '已合并处理',
      at: iso(T0 + 3_000),
    },
    {
      id: 'pending-new/user',
      turnId: 'pending-new',
      sourceMessageId: 'cccccccc-1111-4111-8111-111111111111',
      role: 'user',
      text: '继续',
      at: iso(T0 + 4_500),
      provisional: true,
    },
  ];
  assert.deepEqual(
    deduplicateProjectedUserInputs(postBatchSameText).map((m) => m.id),
    ['turn-1/u', 'turn-2/u', 'turn-2/a', 'pending-new/user'],
  );
});
